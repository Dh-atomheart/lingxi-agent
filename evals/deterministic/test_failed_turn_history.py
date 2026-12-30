"""A failed long turn keeps its prompt and compact tool trail in history."""

from __future__ import annotations

import json

import pytest

from evals.helpers import ScriptedClient, make_lingxi
from lingxi.loop.model_retry import ModelRecoveryFailed


def test_a_terminal_model_failure_records_the_turn_and_its_tool_trail(tmp_path, monkeypatch):
    app = make_lingxi(
        tmp_path / "home", client=ScriptedClient([]),
        model="test-model", graph_workflows=False,
    )
    app.session.start_new("failed-long-turn")

    def fail_with_tool(user_message, notify, stream, *, cancel=None, side_context=None):
        notify("tool", {
            "tool": "run_command", "args": {"command": "python build.py"},
            "output": "created preview/index.html", "call_id": "c1", "ok": True,
        })
        raise ModelRecoveryFailed(
            "The provider was still unavailable after 5 attempts. Retry later.",
            attempts=5, waited=12.0, kind="transport")

    monkeypatch.setattr(app, "_run_full_turn", fail_with_tool)
    with pytest.raises(ModelRecoveryFailed):
        app.respond("build a site", source="dashboard")

    rows = app.conn.execute(
        "SELECT role, content, meta, consolidated FROM chat_log WHERE session_id=? ORDER BY id",
        ("failed-long-turn",),
    ).fetchall()
    assert [row["role"] for row in rows] == ["user", "assistant"]
    assert rows[0]["content"] == "build a site"
    assert "本轮未能完成" in rows[1]["content"]
    assert "still unavailable after 5 attempts" in rows[1]["content"]
    assert "run_command" in rows[1]["content"] and "created preview/index.html" in rows[1]["content"]
    meta = json.loads(rows[1]["meta"])
    assert meta["failed"] is True
    assert all(row["consolidated"] == 1 for row in rows), "an error turn must not become memory"
    assert app.session.history[-2:] == [
        {"role": "user", "content": "build a site"},
        {"role": "assistant", "content": rows[1]["content"]},
    ]
