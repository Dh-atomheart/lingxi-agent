"""DETERMINISTIC EVAL — tool contract, schema validation, aliases and discovery."""

from __future__ import annotations

import json

from evals.helpers import ScriptedClient, make_lingxi
from lingxi.loop.tool_results import fit_tool_result, tool_result_block
from lingxi.tools.discovery import make_tool_search_tool
from lingxi.tools.registry import Tool, ToolContext, ToolOutput, ToolRegistry


def _clean_lingxi(tmp_path, **overrides):
    overrides.setdefault("experimental", False)
    overrides.setdefault("apple_tools", False)
    overrides.setdefault("shell_tool", False)
    overrides.setdefault("browser_tool", False)
    overrides.setdefault("gh_tool", False)
    overrides.setdefault("authoring_tools", False)
    return make_lingxi(tmp_path, client=ScriptedClient([]), **overrides)


def test_default_registry_is_six_core_tools_and_aliases_are_hidden(tmp_path):
    app = _clean_lingxi(tmp_path)
    schemas = app.tools.schemas()
    names = [s["name"] for s in schemas]
    assert names == ["calendar", "save_note", "send_message", "search_web",
                     "schedule_task", "manage_memory"]
    assert "create_event" not in names and "list_events" not in names
    assert "update_soul" not in names and "create_skill" not in names
    assert len(json.dumps(schemas, ensure_ascii=False, separators=(",", ":"))) <= 5000

    # Old names still run and reach the same artifact.
    created = app.tools.execute(
        "create_event", {"title": "Legacy", "start": "2026-07-14T09:00"})
    assert created.ok is True
    assert app.conn.execute("SELECT COUNT(*) FROM calendar_events WHERE title='Legacy'").fetchone()[0] == 1
    listed = app.tools.execute("list_events", {})
    assert listed.ok is True and "Legacy" in listed.text


def test_authoring_tools_are_opt_in(tmp_path, monkeypatch):
    app = _clean_lingxi(tmp_path / "off")
    assert app.tools.get("update_soul") is None
    assert app.tools.get("create_skill") is None
    monkeypatch.setenv("LINGXI_AUTHORING_TOOLS", "1")
    app_on = make_lingxi(
        tmp_path / "on", client=ScriptedClient([]),
        apple_tools=False, experimental=False, shell_tool=False,
        browser_tool=False, gh_tool=False, authoring_tools=True)
    names = {s["name"] for s in app_on.tools.schemas()}
    assert {"update_soul", "create_skill"} <= names


def test_schema_and_semantic_validation_happen_before_the_handler():
    calls = []
    registry = ToolRegistry()
    registry.register(Tool(
        name="strict", description="d",
        input_schema={
            "type": "object",
            "properties": {
                "flag": {"type": "boolean"},
                "count": {"type": "integer", "minimum": 1},
                "name": {"type": "string"},
            },
            "required": ["name"],
            "additionalProperties": False,
        },
        fn=lambda **kw: calls.append(kw) or "ok",
        validate=lambda args, ctx: "name must not be empty" if not args["name"].strip() else None,
    ))
    bool_string = registry.execute("strict", {"name": "x", "flag": "false"})
    assert bool_string.ok is False and bool_string.error_code == "invalid_arguments"
    extra = registry.execute("strict", {"name": "x", "extra": 1})
    assert extra.ok is False and extra.error_code == "invalid_arguments"
    bad_count = registry.execute("strict", {"name": "x", "count": 0})
    assert bad_count.ok is False and bad_count.error_code == "invalid_arguments"
    empty = registry.execute("strict", {"name": " "})
    assert empty.ok is False and "name must not be empty" in empty.text
    assert calls == []
    ok = registry.execute("strict", {"name": "x", "flag": True})
    assert ok.text == "ok" and calls == [{"name": "x", "flag": True}]


def test_deferred_tool_requires_tool_search_and_per_turn_activation():
    registry = ToolRegistry()
    registry.register(Tool(
        "core", "core tool", {"type": "object", "properties": {}},
        lambda: "core", group="core"))
    registry.register(Tool(
        "remote_echo", "remote connector echo", {"type": "object", "properties": {}},
        lambda: "remote", exposure="deferred", group="mcp:demo"))
    registry.register(make_tool_search_tool(registry))

    before = registry.snapshot()
    assert [s["name"] for s in before.declarations] == ["core", "tool_search"]
    assert registry.execute("remote_echo", {}, snapshot=before).error_code == "unavailable"

    ctx = ToolContext(activate=registry.activate, notify=lambda kind, ev: None)
    found = registry.execute("tool_search", {"query": "remote echo"}, context=ctx)
    assert found.ok is True and "remote_echo" in found.text
    after = registry.snapshot()
    assert "remote_echo" in [s["name"] for s in after.declarations]
    assert registry.execute("remote_echo", {}, snapshot=after).text == "remote"
    registry.begin_turn()
    assert "remote_echo" not in [s["name"] for s in registry.snapshot().declarations]


def test_output_budget_spills_full_text_and_keeps_a_model_preview(tmp_path):
    full = "0123456789" * 2000
    shown, path, chars = fit_tool_result(
        ToolOutput(text=full), home=tmp_path, turn_id="turn-1", call_id="call-1")
    assert chars == len(full) and len(shown) < len(full)
    assert path and "omitted" in shown and path in shown
    assert (tmp_path / path).read_text(encoding="utf-8") == full
    small, no_path, count = fit_tool_result(
        ToolOutput(text="ok"), home=tmp_path, turn_id="turn-1", call_id="call-2")
    assert small == "ok" and no_path is None and count == 2


def test_error_result_is_text_only_even_when_a_tool_attached_an_image():
    from lingxi.tools.contract import Attachment

    block = tool_result_block("call-1", "failed", [Attachment(data=b"png")], is_error=True)
    assert block["is_error"] is True
    assert isinstance(block["content"], str) and "image omitted" in block["content"]


def test_unknown_and_cancelled_calls_are_structured_results():
    import threading

    registry = ToolRegistry()
    unknown = registry.execute("missing", {})
    assert unknown.ok is False and unknown.error_code == "unavailable"

    called = []
    registry.register(Tool("t", "d", {"type": "object", "properties": {}},
                           lambda: called.append(True) or "ok"))
    cancel = threading.Event()
    cancel.set()
    out = registry.execute("t", {}, context=ToolContext(cancel=cancel))
    assert out.ok is False and out.error_code == "cancelled"
    assert called == []
