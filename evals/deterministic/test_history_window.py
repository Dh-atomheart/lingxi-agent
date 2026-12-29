"""DETERMINISTIC EVAL — working memory is a bounded sliding window.

the maintainer's insight while testing Telegram: its one always-on session accumulated
history forever, and every turn resent the whole thing (unbounded context ->
cost/latency climb -> eventual context-limit break). Working memory must be a
fixed window; older turns live in state.db + consolidation, not the prompt."""

from __future__ import annotations

from evals.helpers import ScriptedClient, make_lingxi, response, text_block


def _gate_skip():
    return response([text_block('{"retrieve": false, "query": "", "reason": "t"}')])


def test_prompt_history_is_windowed(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_HISTORY_TURNS", "3")   # keep only last 3 turns
    sent = []

    class Recorder(ScriptedClient):
        def _create(self, **kwargs):
            # snapshot the message count NOW — run_loop mutates the same list
            # (appends the assistant reply) after this call returns
            sent.append(list(kwargs.get("messages", [])))
            return self._script.pop(0)

    # 5 turns; each turn = gate call (skip) + one loop call
    script = []
    for _ in range(5):
        script += [_gate_skip(), response([text_block("ok")])]
    app = make_lingxi(tmp_path / "home", client=Recorder(script))
    for i in range(5):
        app.respond(f"message number {i}")

    # the LAST loop call's messages: at most 3 turns * 2 rows + the new user
    # message = 7, and it must NOT contain the oldest turns
    last = sent[-1]
    assert len(last) <= 3 * 2 + 1, f"window not applied: {len(last)} messages"
    text_blob = " ".join(str(m.get("content", "")) for m in last)
    assert "message number 0" not in text_blob
    assert "message number 4" in text_blob   # the newest turn is present


def test_default_window_is_generous_but_finite(tmp_path, monkeypatch):
    monkeypatch.delenv("LINGXI_HISTORY_TURNS", raising=False)
    app = make_lingxi(tmp_path / "home", client=ScriptedClient([]))
    assert app.settings.history_turns == 12


def test_a_known_window_selects_history_by_budget_not_by_turn_count(tmp_path, monkeypatch):
    from lingxi.loop.model_capabilities import classify_model
    from lingxi.loop.model_plan import make_model_plan

    monkeypatch.setenv("LINGXI_HISTORY_TURNS", "2")
    sent = []

    class Recorder(ScriptedClient):
        def _create(self, **kwargs):
            sent.append(list(kwargs.get("messages", [])))
            return self._script.pop(0)

    script = []
    for _ in range(4):
        script += [_gate_skip(), response([text_block("ok")])]
    app = make_lingxi(tmp_path / "home", client=Recorder(script))
    cap = classify_model("test", "model", context_window=200_000,
                         max_output_tokens=4000, tools=True,
                         input_modalities=("text",))
    monkeypatch.setattr(
        "lingxi.loop.model_plan.resolve_model_plan",
        lambda provider, model, settings, home=None: make_model_plan(
            cap, settings, provider=provider, model=model))
    for index in range(4):
        app.respond(f"message number {index}")

    blob = " ".join(str(m.get("content", "")) for m in sent[-1])
    assert "message number 0" in blob
    assert "message number 3" in blob

    old_session = app.session.session_id
    app.session.start_new("fresh-session")
    app.session.switch(old_session)
    assert len(app.session.history) == 8, "reopening keeps the candidates for the token window"
