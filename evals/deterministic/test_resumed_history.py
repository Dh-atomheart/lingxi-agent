"""A resumed conversation is loaded before its first model call."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from evals.helpers import ScriptedClient, make_lingxi
from lingxi.loop.agent import LoopResult


def _seed(app, session_id: str) -> None:
    app.conn.execute(
        "INSERT INTO chat_log(role,content,session_id,source,meta) "
        "VALUES('user','earlier question',?, 'dashboard',NULL)", (session_id,))
    app.conn.execute(
        "INSERT INTO chat_log(role,content,session_id,source,meta) "
        "VALUES('assistant','earlier answer',?, 'dashboard',NULL)", (session_id,))
    app.conn.commit()


def test_the_dashboard_reloads_its_resumed_id_before_the_first_turn(tmp_path, monkeypatch):
    from lingxi.ops import dashboard

    session_id = "s-resumed-dashboard"
    app = make_lingxi(tmp_path / "home", client=ScriptedClient([]), graph_workflows=False)
    _seed(app, session_id)
    # This is what a freshly constructed agent looks like after resume:
    # the id is known, but its working history has not been loaded.
    app.session.session_id = session_id
    seen: list[list[dict]] = []

    def fake_run(**kwargs):
        seen.append(kwargs["messages"])
        return LoopResult(reply="new answer")

    monkeypatch.setattr("lingxi.app.run_loop", fake_run)
    monkeypatch.setattr(app.memory, "maybe_consolidate", lambda **_: None)
    monkeypatch.setattr(app.memory, "export_markdown", lambda: None)
    monkeypatch.setattr(dashboard, "get_agent", lambda: app)
    emitted = []
    dashboard.chat_stream(
        "new question", lambda kind, event: emitted.append((kind, event)),
        session_id=session_id)

    assert len(seen) == 1
    rendered = str(seen[0])
    assert "earlier question" in rendered and "earlier answer" in rendered
    assert "new question" in rendered
    assert "new answer" in str(app.session.history)
    assert emitted[-1][0] == "done" and "error" not in emitted[-1][1]


def test_a_gateway_agent_loads_history_on_its_first_turn(tmp_path):
    from lingxi.gateway.runner import GatewayAgentRunner

    session_id = "telegram:restart"
    home = tmp_path / "home"
    setup = make_lingxi(home, client=ScriptedClient([]), graph_workflows=False)
    _seed(setup, session_id)
    setup.close()
    observed: list[list[dict]] = []

    class Agent:
        def __init__(self):
            self.agent = make_lingxi(home, client=ScriptedClient([]), graph_workflows=False)
            self.session = self.agent.session
            self.conn = self.agent.conn

        def respond(self, text, **kwargs):
            observed.append([dict(message) for message in self.session.history])
            return SimpleNamespace(reply="continued")

        def close(self):
            self.agent.close()

    runner = GatewayAgentRunner(Agent, session_id="telegram", source="telegram")
    try:
        runner.respond_sync("next", session_id=session_id)
    finally:
        runner.close()
    assert len(observed) == 1
    assert "earlier question" in str(observed[0])
    assert "earlier answer" in str(observed[0])


def test_browser_agent_creation_loads_its_resumed_history(tmp_path, monkeypatch):
    import lingxi.ops.browser_agent as browser

    session_id = "s-restart"
    app = make_lingxi(tmp_path / "home", client=ScriptedClient([]), graph_workflows=False)
    _seed(app, session_id)
    monkeypatch.setattr(browser, "load_settings", lambda: app.settings)
    monkeypatch.setattr(browser, "_agent", None)
    monkeypatch.setattr(browser, "_dashboard_session", None)
    got = browser.get_agent()
    try:
        assert got.session.session_id == session_id
        assert "earlier question" in str(got.session.history)
        assert "earlier answer" in str(got.session.history)
    finally:
        got.close()


def test_the_completion_checkpoint_waits_for_the_chat_row(tmp_path, monkeypatch):
    app = make_lingxi(
        tmp_path / "home",
        client=ScriptedClient([]),
        model="test-model", graph_workflows=False,
    )
    replies = iter(["first answer", "durable answer"])
    monkeypatch.setattr(
        "lingxi.app.run_loop",
        lambda **kwargs: LoopResult(reply=next(replies), tool_calls=[], iterations=1),
    )
    completed: list[str] = []
    real_add = app.session.add_exchange

    def unavailable(*args, **kwargs):
        raise RuntimeError("chat store unavailable")

    monkeypatch.setattr(app.session, "add_exchange", unavailable)
    with pytest.raises(RuntimeError, match="chat store unavailable"):
        app.respond("first question", on_final=lambda result: completed.append(result.reply))
    assert completed == [], "a run cannot complete before its answer is stored"

    monkeypatch.setattr(app.session, "add_exchange", real_add)

    def after_store(result):
        rows = app.conn.execute(
            "SELECT content FROM chat_log WHERE role='assistant' ORDER BY id").fetchall()
        completed.append((result.reply, [row["content"] for row in rows]))

    result = app.respond("second question", on_final=after_store)
    assert completed == [("durable answer", ["durable answer"])]
    assert result.reply == "durable answer"
