"""DETERMINISTIC EVAL — P0 live RunFlow events, context layers, trim reporting & run_id."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace

from lingxi.daemon.runs import RunManager
from lingxi.loop import trim
from lingxi.loop.agent import _measure_context, run_loop
from lingxi.memory import reports
from lingxi.ops import observability
from lingxi.ops.tracing import Tracer, metered
from lingxi.tools.registry import Tool, ToolRegistry


def _fake_response(text: str = "ok", tool_uses: list | None = None, in_tok: int = 120, out_tok: int = 18):
    blocks = list(tool_uses or [])
    if text:
        blocks.append(SimpleNamespace(type="text", text=text))
    return SimpleNamespace(
        content=blocks,
        stop_reason="tool_use" if tool_uses else "end_turn",
        usage=SimpleNamespace(input_tokens=in_tok, output_tokens=out_tok),
    )


def test_llm_start_and_tool_start_order_and_no_raw_args():
    calls = [
        _fake_response(
            text="",
            tool_uses=[SimpleNamespace(type="tool_use", id="c1", name="echo", input={"secret": "sk-live-12345"})],
        ),
        _fake_response(text="done"),
    ]
    idx = {"n": 0}

    class FakeMessages:
        def create(self, **kwargs):
            r = calls[idx["n"]]
            idx["n"] += 1
            return r

    client = SimpleNamespace(messages=FakeMessages())
    tools = ToolRegistry()
    tools.register(
        Tool(
            name="echo",
            description="echo text",
            input_schema={"type": "object", "properties": {"secret": {"type": "string"}}},
            fn=lambda secret="": "ok",
        )
    )
    events: list[tuple[str, dict]] = []
    res = run_loop(
        client=client,
        model="test-model",
        system="sys prompt\nRelevant memory:\nfact one",
        messages=[{"role": "user", "content": "hi"}],
        tools=tools,
        observer=lambda k, ev: events.append((k, ev)),
    )
    assert res.reply == "done"
    kinds = [k for k, _ in events]
    assert kinds == ["llm_start", "llm", "tool_start", "tool", "llm_start", "llm"]

    tool_start = next(ev for k, ev in events if k == "tool_start")
    assert tool_start["tool"] == "echo"
    assert tool_start["call_id"] == "c1"
    assert "args" not in tool_start, "tool_start must never leak raw unredacted args"
    assert "sk-live-12345" not in json.dumps(tool_start)

    llm_start = next(ev for k, ev in events if k == "llm_start")
    ctx = llm_start["context"]
    assert ctx["accounting"] == "estimated"
    assert ctx["messages"] == 1
    assert ctx["layers"]["memory"] > 0
    assert ctx["layers"]["tools"] > 0
    assert ctx["layers"]["chat"] > 0


def test_measure_context_matches_exact_char_formula():
    system = "hello system"
    messages = [{"role": "user", "content": "hi"}]
    ctx = _measure_context(system, messages, [{"name": "t"}])
    expected_chars = len(system) + len(json.dumps(messages[0], ensure_ascii=False, default=str))
    assert ctx["messages"] == 1
    assert ctx["chars"] == expected_chars
    assert ctx["accounting"] == "estimated"
    assert ctx["layers"]["system"] == len(system)
    assert ctx["layers"]["chat"] == expected_chars - len(system)
    assert ctx["unit"] == "chars"
    assert ctx["layers_total_chars"] == sum(ctx["layers"].values())
    assert ctx["layers_total_chars"] == ctx["chars"] + ctx["layers"]["tools"]
    assert ctx["window"] is None, "an undeclared model window must stay None, never a guessed default"
    assert ctx["window_source"] is None


def test_measure_context_window_only_from_explicit_declaration():
    unknown = _measure_context("sys", [{"role": "user", "content": "hi"}])
    assert unknown["window"] is None and unknown["window_source"] is None
    declared = _measure_context("sys", [{"role": "user", "content": "hi"}],
                                model_window=200000, window_source="registry")
    assert declared["window"] == 200000
    assert declared["window_source"] == "registry"
    assert declared["unit"] == "chars" and declared["accounting"] == "estimated"
    provider = _measure_context("sys", [{"role": "user", "content": "hi"}],
                                model_window=128000, window_source="provider")
    assert provider["window"] == 128000 and provider["window_source"] == "provider"
    invalid = _measure_context("sys", [{"role": "user", "content": "hi"}], model_window=0)
    assert invalid["window"] is None and invalid["window_source"] is None


def test_shrink_seen_records_explicit_trim_reason():
    big = "x" * (trim.LONG_CHARS + 500)
    messages = [
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "call_1", "content": big}]},
        {"role": "assistant", "content": "read it"},
    ]
    report: list[dict] = []
    trim.shrink_seen(messages, report=report)
    assert len(report) == 1
    assert report[0]["reason"] == "shrink_seen"
    assert report[0]["call_id"] == "call_1"
    assert report[0]["before_chars"] == len(big)
    assert report[0]["after_chars"] < report[0]["before_chars"]


def test_chain_reports_shrink_read_with_real_call_id_and_sizes():
    body = (f"{reports.MARKER}\n# Title\n\n## Summary\n- Point.\n\n## Findings\n"
            + "row\n" * 1000)
    whole = json.dumps({"memory": {"id": "rep-1", "kind": "semantic", "body": body}})
    messages = [
        {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "call_report", "content": whole}]},
        {"role": "user", "content": "newest"},
    ]
    records: list[dict] = []
    trim.chain(reports.shrink_read, trim.shrink_seen)(messages, report=records)
    assert len(records) == 1
    assert records[0]["reason"] == "shrink_read"
    assert records[0]["call_id"] == "call_report"
    assert records[0]["before_chars"] == len(whole)
    assert records[0]["after_chars"] == len(messages[0]["content"][0]["content"])
    assert records[0]["after_chars"] < records[0]["before_chars"]


def test_long_tool_result_is_trim_reported_only_on_llm_start():
    big = "x" * (trim.LONG_CHARS + 500)
    calls = [
        _fake_response(text="", tool_uses=[SimpleNamespace(
            type="tool_use", id="call_big", name="echo", input={})]),
        _fake_response(text="", tool_uses=[SimpleNamespace(
            type="tool_use", id="call_short", name="echo", input={})]),
        _fake_response(text="done"),
    ]
    outputs = iter([big, "second"])
    idx = {"n": 0}

    class FakeMessages:
        def create(self, **kwargs):
            response = calls[idx["n"]]
            idx["n"] += 1
            return response

    tools = ToolRegistry()
    tools.register(Tool(
        name="echo", description="echo text",
        input_schema={"type": "object", "properties": {}},
        fn=lambda **_: next(outputs),
    ))
    events: list[tuple[str, dict]] = []
    result = run_loop(
        client=SimpleNamespace(messages=FakeMessages()),
        model="test-model",
        system="sys prompt",
        messages=[{"role": "user", "content": "hi"}],
        tools=tools,
        observer=lambda kind, ev: events.append((kind, ev)),
        trim=trim.chain(reports.shrink_read, trim.shrink_seen),
    )
    assert result.reply == "done"
    starts = [ev for kind, ev in events if kind == "llm_start"]
    assert len(starts) == 3
    assert "trimmed" not in starts[0] and "trimmed" not in starts[1]
    assert [s["cache_epoch"] for s in starts] == [1, 1, 2]
    expected_after = len(big[:trim.KEEP_CHARS] + trim.NOTE.format(total=len(big)))
    assert starts[2]["trimmed"] == [{
        "reason": "shrink_seen",
        "call_id": "call_big",
        "before_chars": len(big),
        "after_chars": expected_after,
        "saved_chars": len(big) - expected_after,
        "iteration": 3,
        "target": "messages",
    }]
    llms = [ev for kind, ev in events if kind == "llm"]
    assert len(llms) == 3
    assert all("trimmed" not in ev for ev in llms), (
        "the completion event must not repeat trim records")
    assert [ev["cache_epoch"] for ev in llms] == [1, 1, 2]


def test_metered_llm_event_keeps_call_kind_when_kind_is_overwritten():
    seen: list[tuple[str, dict]] = []
    client = SimpleNamespace(messages=SimpleNamespace(
        create=lambda **kwargs: _fake_response("ok")))
    metered(client, "gate", lambda kind, ev: seen.append((kind, ev))).messages.create(
        model="small-model", max_tokens=10,
        messages=[{"role": "user", "content": "hi"}])
    kind, event = seen[0]
    assert kind == "llm"
    assert event["kind"] == "gate"
    assert event["call_kind"] == "gate"
    assert {**event, "kind": "llm"}["call_kind"] == "gate"


def test_live_tool_event_and_trace_share_explicit_outcome():
    registry = ToolRegistry()
    registry.register(Tool(
        name="read_like", description="returns a file body",
        input_schema={"type": "object", "properties": {}},
        fn=lambda **_: "File: demo.py\nprint('ok')"))
    call = SimpleNamespace(type="tool_use", id="tu_ok", name="read_like", input={})
    count = {"n": 0}
    def create(**kw):
        n = count["n"]; count["n"] += 1
        return (_fake_response(text="done") if n else
                _fake_response(text="", tool_uses=[call]))
    client = SimpleNamespace(messages=SimpleNamespace(create=create))
    seen = []
    run_loop(client, "m", "s", [{"role": "user", "content": "go"}], registry,
             observer=lambda kind, ev: seen.append(ev) if kind == "tool" else None)
    ev = seen[0]
    assert ev["ok"] is True and ev["status"] == "ok" and "error" not in ev
    tr = observability.trace_record(ev, turn_id="t")
    assert tr["ok"] is True and not tr.get("error")


def test_tool_exception_is_explicitly_failed_in_live_and_trace():
    registry = ToolRegistry()
    registry.register(Tool(
        name="bad", description="fails", input_schema={"type": "object", "properties": {}},
        fn=lambda **_: (_ for _ in ()).throw(RuntimeError("broken"))))
    call = SimpleNamespace(type="tool_use", id="tu_bad", name="bad", input={})
    count = {"n": 0}
    def create(**kw):
        n = count["n"]; count["n"] += 1
        return (_fake_response(text="done") if n else
                _fake_response(text="", tool_uses=[call]))
    client = SimpleNamespace(messages=SimpleNamespace(create=create))
    seen = []
    run_loop(client, "m", "s", [{"role": "user", "content": "go"}], registry,
             observer=lambda kind, ev: seen.append(ev) if kind == "tool" else None)
    ev = seen[0]
    assert ev["ok"] is False and ev["status"] == "error" and "broken" in ev["error"]
    assert observability.trace_record(ev, turn_id="t")["ok"] is False


def test_measure_context_counts_both_memory_markers_and_explicit_memory():
    base = "system"
    retrieved = "remembered fact"
    skills = "skill instructions"
    tail = f"\nRelevant memory:\n{retrieved}\nRelevant skill instructions:\n{skills}"
    system = base + tail
    ctx = _measure_context(system, [], [{"name": "t"}])
    assert ctx["layers"]["memory"] == len(tail)
    assert ctx["layers"]["system"] == len(base)
    assert ctx["layers"]["system"] + ctx["layers"]["memory"] == len(system)

    research = "research context " * 5
    ctx = _measure_context(base + research, [], memory_chars=len(research))
    assert ctx["layers"]["memory"] == len(research)
    assert ctx["layers"]["system"] == len(base)
    ctx = _measure_context("short", [], memory_chars=10_000)
    assert ctx["layers"]["memory"] == len("short")
    assert ctx["layers"]["system"] == 0


def test_run_loop_memory_chars_splits_memory_from_system_layers():
    base = "sys prompt"
    research = "research notes " * 20
    system = base + research
    message = {"role": "user", "content": "hi"}
    events: list[tuple[str, dict]] = []
    result = run_loop(
        client=SimpleNamespace(messages=SimpleNamespace(
            create=lambda **kwargs: _fake_response("ok"))),
        model="test-model",
        system=system,
        messages=[message],
        tools=ToolRegistry(),
        observer=lambda kind, ev: events.append((kind, ev)),
        memory_chars=len(research),
    )
    assert result.reply == "ok"
    expected_chars = len(system) + len(json.dumps(message, ensure_ascii=False, default=str))
    for kind in ("llm_start", "llm"):
        ctx = next(ev for k, ev in events if k == kind)["context"]
        assert ctx["layers"]["memory"] == len(research)
        assert ctx["layers"]["system"] == len(base)
        assert ctx["chars"] == expected_chars


def test_tracer_skips_live_only_start_events(tmp_path):
    (tmp_path / "traces").mkdir(parents=True, exist_ok=True)
    settings = SimpleNamespace(home=tmp_path, provider="test", model="m1", otel_endpoint="")
    tracer = Tracer(settings)
    with tracer.turn("hello"):
        tracer.event("llm_start", {"iteration": 1})
        tracer.event("tool_start", {"tool": "echo", "call_id": "c1"})
        tracer.event("llm", {"iteration": 1, "usage": {"in": 10, "out": 5}, "duration_ms": 50, "ttft_ms": 12})
    trace_files = list((tmp_path / "traces").glob("*.jsonl"))
    assert len(trace_files) == 1
    lines = [json.loads(line) for line in trace_files[0].read_text(encoding="utf-8").splitlines() if line.strip()]
    types = [r["type"] for r in lines]
    assert "llm_start" not in types
    assert "tool_start" not in types
    assert "llm" in types


def test_tracer_never_records_raw_subagent_prompt_text(tmp_path):
    """subagent_start/end are either live-only or a redacted summary; the
    delegate events themselves never carry task text."""
    (tmp_path / "traces").mkdir(parents=True, exist_ok=True)
    settings = SimpleNamespace(home=tmp_path, provider="test", model="m1", otel_endpoint="")
    tracer = Tracer(settings)
    with tracer.turn("hello"):
        tracer.event("subagent_start", {"agent": "pi", "parent_call_id": "c1", "model": "m1", "slug": "delegate-x"})
        tracer.event("subagent_end", {"agent": "pi", "parent_call_id": "c1", "status": "done", "duration_ms": 5})
    lines = [json.loads(line) for f in (tmp_path / "traces").glob("*.jsonl")
             for line in f.read_text(encoding="utf-8").splitlines() if line.strip()]
    for record in lines:
        if record["type"] in ("subagent_start", "subagent_end"):
            assert not {"task", "prompt", "args", "output"} & set(record)
            assert "SECRET-PROMPT" not in json.dumps(record)


def test_observability_step_forwards_ttft_and_context():
    step = observability._step(
        {
            "type": "llm",
            "ts": "2026-12-21T10:00:00Z",
            "model": "m1",
            "usage": {"in": 100, "out": 20},
            "duration_ms": 420,
            "ttft_ms": 95,
            "context": {"messages": 2, "chars": 900, "layers": {"system": 400, "chat": 500}},
        },
        servers={},
        provider="test",
        model="m1",
    )
    assert step is not None
    assert step["duration_ms"] == 420
    assert step["ttft_ms"] == 95
    assert step["context"]["chars"] == 900


def test_daemon_run_manager_stamps_run_id_on_events(tmp_path):
    def runner(msg, emit):
        emit("llm_start", {"iteration": 1})
        emit("done", {"reply": f"echo:{msg}"})

    mgr = RunManager(tmp_path, runner=runner).start()
    try:
        run, created = mgr.submit("hello", "k-runid-1")
        assert created is True
        run_id = run["id"]
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            cur = mgr.get(run_id)
            if cur and cur["status"] == "done":
                break
            time.sleep(0.02)
        final_run, events = mgr.events_after(run_id, 0)
        assert events
        for ev in events:
            assert ev.get("run_id") == run_id
            assert isinstance(ev.get("created_at"), str) and ev["created_at"]
        assert final_run["session_id"] == "" or isinstance(final_run["session_id"], str)
    finally:
        mgr.close()


def test_delegate_tool_emits_attributed_subagent_pair(tmp_path, monkeypatch):
    """The pi subagent events share the outer tool_start call id and iteration."""
    from evals.helpers import ScriptedClient, response, text_block, tool_block
    from lingxi.config import Settings
    from lingxi.tools import experimental

    monkeypatch.setenv("LINGXI_WORKSPACE", str(tmp_path / "ws"))
    monkeypatch.setattr(experimental, "_PI_JSON_MODE", None)
    monkeypatch.setattr(experimental.shutil, "which", lambda _: "/fake/bin/pi")
    seen = {}

    def fake_run(argv, **kwargs):
        seen["argv"] = argv
        return SimpleNamespace(stdout="Done. Created hello.py.", stderr="", returncode=0)

    monkeypatch.setattr(experimental.subprocess, "run", fake_run)
    tool = experimental.make_delegate_tool(
        Settings(home=tmp_path / "home", provider="anthropic", model="test-model"))
    tools = ToolRegistry()
    tools.register(tool)
    client = ScriptedClient([
        response([tool_block("delegate_task", {"task": "create hello.py", "cwd": str(tmp_path)})], "tool_use"),
        response([text_block("pi handled it.")]),
    ])
    events: list[tuple[str, dict]] = []
    result = run_loop(
        client=client, model="test-model", system="sys",
        messages=[{"role": "user", "content": "delegate"}],
        tools=tools, observer=lambda kind, ev: events.append((kind, ev)),
    )
    assert result.reply == "pi handled it."
    tool_start = next(ev for kind, ev in events if kind == "tool_start")
    starts = [ev for kind, ev in events if kind == "subagent_start"]
    ends = [ev for kind, ev in events if kind == "subagent_end"]
    assert len(starts) == 1 and len(ends) == 1
    for ev in (starts[0], ends[0]):
        assert ev["parent_call_id"] == tool_start["call_id"]
        assert ev["iteration"] == 1
        assert ev["agent"] == "pi"
    assert starts[0]["model"] == "test-model"
    assert starts[0]["slug"].startswith("delegate-")
    assert "create hello.py" not in json.dumps(starts[0])
    assert ends[0]["status"] == "done"
    assert isinstance(ends[0]["duration_ms"], int) and ends[0]["duration_ms"] >= 0
    assert ends[0]["error"] is None
    # Ordering: start before tool completion, end paired before the loop's done.
    kinds = [kind for kind, _ in events]
    assert kinds.index("tool_start") < kinds.index("subagent_start") < kinds.index("subagent_end")
