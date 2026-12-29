"""DETERMINISTIC EVAL — the tool execution boundary carries explicit verdicts.

A tool knows more about whether it succeeded than its first line of prose does.
These cases pin that knowledge crossing ToolRegistry -> run_loop -> live event /
trace / receipt / chat status, and pin the adapter-specific failures that used
to be guessed wrong from text: shell exit codes and refusals, browser errors,
GitHub refusals, MCP `isError`/not-connected/structured results, delegate
failure and transcript redaction, AppleScript escaping, calendar atomicity and
memory-tool validation.
"""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from types import SimpleNamespace

import pytest

from lingxi.db import connect
from lingxi.loop import trim
from lingxi.loop.agent import run_loop
from lingxi.ops import observability
from lingxi.ops.dashboard import _tool_status
from lingxi.ops.receipt import _status
from lingxi.tools import (
    apple,
    browser_tool,
    calendar,
    github,
    messages,
    search,
    shell_tool,
    workspace,
)
from lingxi.tools.mcp_client import (
    MCPBridge,
    _as_attachment,
    _model_safe_name,
    _unique_model_name,
    merge,
)
from lingxi.tools.memory_admin import make_manage_memory_tool
from lingxi.tools.registry import Attachment, Tool, ToolOutput, ToolRegistry


def _response(text: str = "", tool_uses: list | None = None):
    blocks = list(tool_uses or [])
    if text:
        blocks.append(SimpleNamespace(type="text", text=text))
    return SimpleNamespace(
        content=blocks,
        stop_reason="tool_use" if tool_uses else "end_turn",
        usage=SimpleNamespace(input_tokens=10, output_tokens=2),
    )


def _run(registry: ToolRegistry, calls: list[tuple[str, dict]],
         before_tool=None) -> tuple[object, list[dict]]:
    uses = [SimpleNamespace(type="tool_use", id=f"c{i}", name=name, input=args)
            for i, (name, args) in enumerate(calls)]
    responses = [_response("", uses), _response("done")]
    box = {"n": 0}

    class Messages:
        def create(self, **kwargs):
            out = responses[box["n"]]
            box["n"] += 1
            return out

    seen: list[dict] = []
    result = run_loop(
        SimpleNamespace(messages=Messages()), "m", "sys",
        [{"role": "user", "content": "go"}], registry,
        observer=lambda kind, ev: seen.append(ev) if kind == "tool" else None,
        before_tool=before_tool)
    return result, seen


def _run_coro(coro):
    """Run on a fresh thread: some earlier suite test leaves a loop running here."""
    box: dict = {}

    def target():
        try:
            box["value"] = asyncio.run(coro)
        except BaseException as exc:  # noqa: BLE001 — re-raised below
            box["error"] = exc

    thread = threading.Thread(target=target)
    thread.start()
    thread.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")


# ---- explicit ToolOutput verdict through registry -> loop -> trace -----------

def test_explicit_verdict_beats_body_words_and_trace_keeps_it():
    registry = ToolRegistry()
    registry.register(Tool(
        "succeeds", "returns a file whose title contains failed",
        {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="Error: the migration failed in the title", ok=True)))
    registry.register(Tool(
        "fails", "neutral text but non-zero exit", {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="All done.", ok=False, error="exit 1")))
    result, events = _run(registry, [("succeeds", {}), ("fails", {})])

    assert [e["ok"] for e in events] == [True, False]
    assert events[0]["status"] == "ok" and "error" not in events[0]
    assert events[1]["status"] == "error" and events[1]["error"] == "exit 1"
    tr_ok = observability.trace_record(events[0], turn_id="t")
    tr_bad = observability.trace_record(events[1], turn_id="t")
    assert tr_ok["ok"] is True and "error" not in tr_ok
    assert tr_bad["ok"] is False and tr_bad["error"] == "exit 1"
    # Reading a stored v2 line back must agree with what was written.
    step_ok = observability._step({**tr_ok, "type": "tool"}, servers=(), provider="p", model="m")
    assert step_ok["ok"] is True and step_ok["error"] is None
    assert result.tool_calls[1]["status"] == "error"


def test_plugin_context_does_not_flip_the_tool_verdict():
    registry = ToolRegistry()
    registry.register(Tool(
        "ok_tool", "returns plain text", {"type": "object", "properties": {}},
        lambda **_: "the body is fine"))
    _, events = _run(
        registry, [("ok_tool", {})],
        before_tool=lambda name, args: (None, "context: an earlier request failed sometimes"))
    assert events[0]["ok"] is True
    assert events[0]["output"].endswith("sometimes")
    assert "error" not in events[0]


def test_legacy_string_tools_keep_the_text_fallback():
    registry = ToolRegistry()
    registry.register(Tool("legacy_fail", "d", {"type": "object", "properties": {}},
                           lambda **_: "Error: legacy failure"))
    registry.register(Tool("legacy_ok", "d", {"type": "object", "properties": {}},
                           lambda **_: "File: notes\nfailed jobs were discussed later."))
    _, events = _run(registry, [("legacy_fail", {}), ("legacy_ok", {})])
    assert events[0]["ok"] is False
    assert events[1]["ok"] is True


def test_registry_failures_are_explicit_and_redacted(monkeypatch):
    monkeypatch.setenv("DEMO_API_KEY", "sk-live-supersecret123456")
    registry = ToolRegistry()

    def boom():
        raise RuntimeError("upstream rejected sk-live-supersecret123456")

    registry.register(Tool("boom", "d", {"type": "object", "properties": {}}, boom))
    registry.register(Tool("notify_me", "d", {"type": "object", "properties": {}},
                           lambda _notify=None: "ok", wants_notify=True))

    unknown = registry.execute("missing", {})
    assert isinstance(unknown, ToolOutput) and unknown.ok is False
    assert "missing" in (unknown.error or "")
    bad_args = registry.execute("boom", [])
    assert bad_args.ok is False and "JSON object" in bad_args.text
    reserved = registry.execute("notify_me", {"_notify": "evil"})
    assert reserved.ok is False and "reserved" in reserved.text
    failed = registry.execute("boom", {})
    assert failed.ok is False and "supersecret" not in failed.text
    assert "supersecret" not in (failed.error or "")
    assert registry.execute("unknown", {}).ok is False


def test_duplicate_tool_names_are_refused_not_silently_overwritten():
    registry = ToolRegistry()
    registry.register(Tool("same", "first", {"type": "object", "properties": {}}, lambda: "1"))
    with pytest.raises(ValueError, match="already registered"):
        registry.register(Tool("same", "second", {"type": "object", "properties": {}}, lambda: "2"))
    assert registry.execute("same", {}).text == "1"


def test_tool_result_marks_errors_for_the_model_but_not_successes():
    from lingxi.loop.agent import _tool_result_block

    assert "is_error" not in _tool_result_block("c1", "ok", [])
    assert _tool_result_block("c2", "bad", [], is_error=True)["is_error"] is True
    assert _tool_result_block("c3", "bad", [Attachment(data=b"x")], is_error=True)["is_error"] is True


# ---- verdict resolution / legacy outcome ------------------------------------

def test_outcome_reads_json_error_fields_without_scanning_prose():
    assert observability.outcome(
        json.dumps({"status": 200, "summary": "The migration failed twice, then passed"})) == (True, None)
    ok, error = observability.outcome(json.dumps({"error": "permission denied"}))
    assert ok is False and "permission denied" in (error or "")
    ok, error = observability.outcome(json.dumps({"status": 429, "message": "slow down"}))
    assert ok is False and error == "slow down"
    assert observability.outcome('{"status": "failed"}')[0] is False


def test_verdict_never_returns_success_with_an_empty_failure_detail():
    ok, error = observability.verdict("neutral body", False, None)
    assert ok is False and error
    assert observability.verdict("Error: title only", True, None) == (True, None)
    assert observability.verdict("Error: legacy", None, None)[0] is False


def test_stored_v2_success_clears_heuristic_error():
    tr = observability.trace_record(
        {"tool": "x", "args": {}, "output": "Error rate by region: 0.2%", "ok": True}, turn_id="t")
    assert tr["ok"] is True and "error" not in tr
    step = observability._step({**tr, "type": "tool"}, servers=(), provider="p", model="m")
    assert step["ok"] is True and step["error"] is None
    assert _tool_status("Error rate: 0.2%", True) == "ok"
    assert _status("Error rate: 0.2%", True) == "ok"


# ---- adapter verdicts -------------------------------------------------------

def test_shell_nonzero_exit_and_refusal_are_failures(tmp_path):
    registry = ToolRegistry()
    registry.register(shell_tool.make_tool(tmp_path))
    command = f'"{sys.executable}" -c "import sys; sys.exit(3)"'
    out = registry.execute("run_command", {"command": command})
    assert out.ok is False and "exit 3" in out.text
    refused = registry.execute("run_command", {"command": "curl https://example.com"})
    assert refused.ok is False and "Refused" in refused.text


def test_browser_and_github_refusals_are_failures_without_side_effects(tmp_path):
    registry = ToolRegistry()
    registry.register(browser_tool.make_tool())
    registry.register(github.make_tool())
    browser = registry.execute("browse_web", {"action": "open", "url": "file:///C:/Windows/win.ini"})
    assert browser.ok is False and "not allowed" in browser.text
    gh = registry.execute("github_read", {"command": "pr merge", "number": 1})
    assert gh.ok is False and "read-only" in gh.text.lower()


def test_search_failure_is_explicit_failure(monkeypatch):
    monkeypatch.setenv("TAVILY_API_KEY", "test-key")
    monkeypatch.setattr(search, "_tavily", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    registry = ToolRegistry()
    registry.register(search.make_tool())
    out = registry.execute("search_web", {"query": "why deployment failed"})
    assert out.ok is False and "failed" in out.text


def test_schedule_validation_and_apple_failure_are_explicit(tmp_path, monkeypatch):
    from lingxi.tools import schedule

    conn = connect(tmp_path)
    schedule_tool = schedule.make_tool(conn, tmp_path)
    bad = schedule_tool.fn(action="create", prompt="x", schedule="随便")
    assert isinstance(bad, ToolOutput) and bad.ok is False
    assert "每天 07:30" in bad.text
    monkeypatch.setattr(apple, "_osa", lambda *a, **k: (False, "denied"))
    note = apple.create_note("x")
    assert isinstance(note, ToolOutput) and note.ok is False
    assert "Note failed" in note.text and "denied" in (note.error or "")
    conn.close()


# ---- AppleScript, calendar, workspace, messages ----------------------------

def test_apple_reminder_and_note_escape_quotes_and_backslashes(monkeypatch):
    scripts: list[str] = []
    monkeypatch.setattr(apple, "_osa", lambda script, **_k: (scripts.append(script) or (True, "ok")))
    payload = 'x" & (do shell script "id") & "'
    apple.create_reminder(payload, due='tomorrow" & (do shell script "id") & "')
    apple.create_note(payload, 'body "quoted" \\ slash')
    assert r'\" & (do shell script \"id\") & \"' in scripts[0]
    assert r'\" & (do shell script \"id\") & \"' in scripts[1]
    assert r'body \"quoted\" \\ slash' in scripts[1]
    assert scripts[0].count('name:"') == 1 and scripts[1].count('body:"') == 1


def test_create_event_validates_time_and_rolls_back_ics_failure(tmp_path):
    conn = connect(tmp_path)
    tool = calendar.make_tool(conn, tmp_path)

    bad_end = tool.fn(title="X", start="2026-07-24T09:00", end="not-a-date")
    assert bad_end.ok is False
    ordered = tool.fn(title="X", start="2026-07-24T10:00", end="2026-07-24T09:00")
    assert ordered.ok is False
    assert conn.execute("SELECT COUNT(*) FROM calendar_events").fetchone()[0] == 0
    assert not (tmp_path / "calendar.ics").exists()

    # The ICS destination is unusable: no DB row may survive to trigger the
    # idempotency guard on a retry.
    (tmp_path / "calendar.ics").mkdir()
    failed = tool.fn(title="X", start="2026-07-24T09:00")
    assert failed.ok is False
    assert conn.execute("SELECT COUNT(*) FROM calendar_events").fetchone()[0] == 0
    (tmp_path / "calendar.ics").rmdir()

    tz = tool.fn(title="Offset", start="2026-07-24T09:00+08:00")
    assert tz.ok is True
    row = conn.execute("SELECT start FROM calendar_events WHERE title='Offset'").fetchone()
    assert row[0] == "2026-07-24T09:00+08:00"
    ics = (tmp_path / "calendar.ics").read_text(encoding="utf-8")
    assert "DTSTART:20260724T010000Z" in ics

    injected = tool.fn(
        title="X\nBEGIN:VEVENT\nSUMMARY:Injected\nEND:VEVENT",
        start="2026-07-25T09:00")
    assert injected.ok is True
    ics = (tmp_path / "calendar.ics").read_text(encoding="utf-8")
    assert sum(1 for line in ics.splitlines() if line == "BEGIN:VEVENT") == 2
    assert "SUMMARY:X\\nBEGIN:VEVENT\\nSUMMARY:Injected\\nEND:VEVENT" in ics
    conn.close()


def test_workspace_autorun_finds_entry_in_subdirectory(tmp_path):
    folder = tmp_path / "run"
    (folder / "sub").mkdir(parents=True)
    (folder / "sub" / "main.py").write_text("print('subdir-ok')\n", encoding="utf-8")
    result = workspace.autorun(folder)
    assert result is not None and result[0] == "sub/main.py" and result[1] == 0
    assert "subdir-ok" in result[2]


def test_two_messages_to_the_same_recipient_both_survive(tmp_path):
    tool = messages.make_tool(tmp_path)
    tool.fn("alex", "first")
    tool.fn("alex", "second")
    files = sorted((tmp_path / "outbox").glob("*.txt"))
    assert len(files) == 2
    joined = "\n".join(p.read_text(encoding="utf-8") for p in files)
    assert "first" in joined and "second" in joined


# ---- memory_admin ----------------------------------------------------------

class _Facts:
    def __init__(self):
        self.updated = None
        self.deleted = None

    def search_with_ids(self, query, top_k=8):
        return [{"id": "fact-1", "subject": "a", "content": query}]

    def update(self, fact_id, content, subject=None):
        self.updated = (fact_id, content, subject)
        return True

    def delete(self, fact_id):
        self.deleted = fact_id
        return True


class _Episodes:
    def list(self, limit=200):
        return []

    def delete(self, episode_id):
        return False


def test_manage_memory_update_requires_content_and_accepts_string_ids():
    facts, episodes = _Facts(), _Episodes()
    tool = make_manage_memory_tool(SimpleNamespace(facts=facts, episodes=episodes))

    missing = tool.fn(action="update", id="fact-1")
    assert missing.ok is False and facts.updated is None

    updated = tool.fn(action="update", id="fact-1", content="corrected")
    assert updated.ok is True and facts.updated == ("fact-1", "corrected", None)

    numeric = tool.fn(action="update", id="7", content="seven")
    assert numeric.ok is True and facts.updated[0] == 7

    deleted = tool.fn(action="delete", id="fact-1")
    assert deleted.ok is True and facts.deleted == "fact-1"

    invalid = tool.fn(action="rename")
    assert invalid.ok is False


# ---- trim with image blocks -------------------------------------------------

def test_shrink_seen_trims_text_and_omits_old_images():
    big = "x" * (trim.LONG_CHARS + 500)
    image = {"type": "image",
             "source": {"type": "base64", "media_type": "image/png", "data": "A" * 5000}}
    messages = [
        {"role": "user", "content": [{
            "type": "tool_result", "tool_use_id": "call_img",
            "content": [{"type": "text", "text": big}, image]}]},
        {"role": "assistant", "content": "read"},
    ]
    report: list[dict] = []
    trim.shrink_seen(messages, report=report)
    content = messages[0]["content"][0]["content"]
    assert content[0]["type"] == "text" and len(content[0]["text"]) < len(big)
    assert "omitted" in content[1]["text"] and "image" not in content[1]["type"]
    assert len(report) == 1 and report[0]["call_id"] == "call_img"
    assert report[0]["saved_chars"] > 0


# ---- MCP boundary -----------------------------------------------------------

def _stop_bridge(bridge: MCPBridge) -> None:
    bridge._loop.call_soon_threadsafe(bridge._loop.stop)
    bridge._thread.join(timeout=3)


def test_mcp_not_connected_is_an_explicit_tooloutput_failure(tmp_path):
    bridge = MCPBridge(tmp_path / "mcp.json", call_timeout=2)
    bridge._thread.start()
    try:
        out = bridge.call_output("missing", "t", {})
        assert isinstance(out, ToolOutput) and out.ok is False
        assert "not connected" in out.text
        text = bridge.call("missing", "t", {})
        assert "not connected" in text and "has no attribute" not in text
    finally:
        _stop_bridge(bridge)


def test_mcp_is_error_and_structured_content(tmp_path):
    class ErrorSession:
        async def call_tool(self, tool, args):
            return SimpleNamespace(
                content=[SimpleNamespace(text="Permission denied for this project")],
                isError=True, structured_content=None)

    class StructuredSession:
        async def call_tool(self, tool, args):
            return SimpleNamespace(content=[], isError=False,
                                   structured_content={"answer": 42})

    bridge = MCPBridge(tmp_path / "mcp.json")
    bridge._sessions["srv"] = ErrorSession()
    out = _run_coro(bridge._acall_output("srv", "t", {}))
    assert isinstance(out, ToolOutput) and out.ok is False
    assert "Permission denied" in out.text and "denied" in (out.error or "")
    assert observability.verdict(out.text, out.ok, out.error)[0] is False

    bridge._sessions["srv"] = StructuredSession()
    out = _run_coro(bridge._acall_output("srv", "t", {}))
    assert out.ok is True and json.loads(out.text) == {"answer": 42}


def test_mcp_tool_arguments_cannot_hijack_server_or_tool(tmp_path, monkeypatch):
    bridge = MCPBridge(tmp_path / "mcp.json")
    calls: list[tuple] = []

    async def fake_connect_all(servers):
        return {"alpha": [{"name": "echo", "description": "d", "inputSchema": {}}]}

    monkeypatch.setattr(bridge, "_deadline", lambda servers: 5.0)
    monkeypatch.setattr(bridge, "_connect_all", fake_connect_all)
    monkeypatch.setattr(bridge, "call_output",
                        lambda srv, tname, args: (calls.append((srv, tname, args))
                                                  or ToolOutput(text="ok", ok=True)))
    tools = bridge.start()
    try:
        out = tools[0].fn(srv="beta", tname="other_tool", text="hi")
        assert out.text == "ok"
        assert calls == [("alpha", "echo", {"srv": "beta", "tname": "other_tool", "text": "hi"})]
    finally:
        bridge.close()


def test_mcp_names_are_unique_and_malformed_config_does_not_start_a_thread(tmp_path):
    a = _model_safe_name("a.b", "c")
    b = _model_safe_name("a_b", "c")
    assert a == b
    used: set[str] = set()
    first = _unique_model_name(a, "a.b", "c", used)
    second = _unique_model_name(b, "a_b", "c", used)
    assert first != second and len(first) <= 64 and len(second) <= 64
    assert _model_safe_name("s", "_" * 63)  # never an empty provider name

    merged, _ = merge([{"name": "dup", "command": "one"},
                       {"name": "dup", "command": "two"}], [])
    assert merged == [{"name": "dup", "command": "one"}]

    config = tmp_path / "mcp.json"
    config.write_text("{not json", encoding="utf-8")
    bridge = MCPBridge(config)
    assert bridge.start() == []
    assert not bridge._thread.is_alive()
    assert _as_attachment(SimpleNamespace(
        type="image", data="aGVsbG8=", mimeType="image/svg+xml")) is None


def test_mcp_pagination_collects_every_tool_page(tmp_path):
    mcp = pytest.importorskip("mcp", reason="the MCP connector is an optional extra")
    from mcp import types

    class PageSession:
        def __init__(self):
            self.cursors = []
            self.calls = 0

        async def initialize(self):
            pass

        async def list_tools(self, *, params=None):
            self.calls += 1
            cursor = getattr(params, "cursor", None) if params else None
            self.cursors.append(cursor)
            tool = SimpleNamespace(name=f"t{cursor or '1'}", description="d", input_schema={})
            nxt = "p2" if cursor is None else None
            return SimpleNamespace(tools=[tool], next_cursor=nxt)

    bridge = MCPBridge(tmp_path / "mcp.json")
    session = PageSession()

    # Use _connect_one with monkeypatched stream/session classes.
    class Ctx:
        async def __aenter__(self):
            return session

        async def __aexit__(self, *exc):
            return False

    async def open_streams(spec):
        return None, None

    orig = mcp.ClientSession
    mcp.ClientSession = lambda *a, **k: Ctx()
    try:
        bridge._stack = SimpleNamespace(enter_async_context=lambda ctx: ctx.__aenter__())
        bridge._open_streams = open_streams
        listed = _run_coro(bridge._connect_one(
            {"name": "srv", "url": "https://example.invalid/mcp"}))
    finally:
        mcp.ClientSession = orig
    assert [m["name"] for m in listed] == ["t1", "tp2"]
    assert session.cursors == [None, "p2"]
    assert bridge._sessions["srv"] is session
    assert types.PaginatedRequestParams is not None
