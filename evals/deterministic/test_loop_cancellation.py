"""Cancellation is a dispatch gate, not a terminal status guessed afterwards."""

from __future__ import annotations

import threading

import pytest

from evals.helpers import ScriptedClient, response, text_block, tool_block
from lingxi.loop.agent import run_loop
from lingxi.tools.registry import Tool, ToolRegistry


class _Recording(ScriptedClient):
    def __init__(self, script):
        super().__init__(script)
        self.calls: list[dict] = []

    def _create(self, **kwargs):
        self.calls.append(kwargs)
        item = self._script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


def test_stop_between_tools_leaves_paired_results_but_starts_no_new_call():
    cancel = threading.Event()
    executed: list[str] = []
    registry = ToolRegistry()

    def first(args, ctx):
        executed.append("first")
        ctx.cancel.set()
        return "first result"

    def second(args, ctx):
        executed.append("second")
        return "should not happen"

    for name, fn in (("first", first), ("second", second)):
        registry.register(Tool(
            name, name, {"type": "object", "properties": {}},
            fn=fn, wants_context=True))
    client = _Recording([response([
        tool_block("first", {}, "tu_1"),
        tool_block("second", {}, "tu_2"),
    ], "tool_use")])
    messages = [{"role": "user", "content": "do both"}]

    with pytest.raises(InterruptedError):
        run_loop(client, "model", "system", messages, registry, cancel=cancel)

    assert executed == ["first"], "the second call must never reach its handler"
    assert len(client.calls) == 1, "no model retry or follow-up after Stop"
    results = messages[-1]["content"]
    assert [block["tool_use_id"] for block in results] == ["tu_1", "tu_2"]
    assert not results[0].get("is_error", False)
    assert results[1].get("is_error") is True
    assert "cancelled before it ran" in results[1]["content"]


def test_a_cancelled_turn_makes_no_model_call_at_all():
    cancel = threading.Event()
    cancel.set()
    client = _Recording([response([text_block("must not be sent")])])
    with pytest.raises(InterruptedError):
        run_loop(client, "model", "system",
                 [{"role": "user", "content": "hi"}], ToolRegistry(), cancel=cancel)
    assert client.calls == []
