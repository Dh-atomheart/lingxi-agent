"""DETERMINISTIC EVAL — working-memory assembly is pure string logic.

Regression net for a live bug found on the dashboard: the agent had the date
but not the time, so it asked the user "what time is it?" before scheduling
something "in 30 minutes." The system prompt must carry a real clock.
"""

from __future__ import annotations

import re

from lingxi.config import load_settings
from lingxi.runtime.session import Session


def test_system_prompt_includes_current_time():
    settings = load_settings()
    settings.ensure_home()
    system = Session(settings, memory=None).build_system("what should I do in 30 minutes?")
    # a HH:MM clock must be present — not just a date — so the model never has
    # to ask the user for the time (the live bug).
    assert re.search(r"\b\d{2}:\d{2}\b", system), "system prompt is missing a HH:MM time"
    assert "Right now it is" in system


def test_session_tags_history_with_its_session_id():
    # sessions are just a session_id label; a fresh Session carries the default.
    settings = load_settings()
    assert Session(settings, memory=None).session_id == "default"
    s = Session(settings, memory=None)
    s.start_new("s-test")
    assert s.session_id == "s-test" and s.history == []


def test_system_prompt_includes_own_model_identity():
    """Live bug on the dashboard (K3 launch day): asked "what's ur model", the
    agent said it had no idea what it was running on. The system prompt must
    name the model + provider so the agent can answer honestly."""
    settings = load_settings()
    settings.ensure_home()
    settings.provider, settings.model = "kimi", "kimi-k3"
    system = Session(settings, memory=None).build_system("what model are you?")
    assert "kimi-k3" in system and "'kimi' provider" in system


def test_app_keeps_the_minute_clock_out_of_the_cacheable_system_prefix(tmp_path):
    from evals.helpers import ScriptedClient, make_lingxi, response, text_block

    seen = []

    class Client(ScriptedClient):
        def _create(self, **kwargs):
            seen.append({**kwargs, "messages": list(kwargs.get("messages", []))})
            return super()._create(**kwargs)

    gate_skip = response([text_block('{"retrieve": false, "query": "", "reason": "t"}')])
    app = make_lingxi(tmp_path / "home", client=Client([gate_skip, response([text_block("ok")])]))
    app.respond("hello")
    call = seen[-1]
    assert "Right now it is" not in call["system"]
    assert "Right now it is" in call["messages"][-1]["content"]
    assert "<runtime_clock>" in call["messages"][-1]["content"]


def test_retrieved_memory_is_volatile_tail_context_not_system_prefix(tmp_path):
    from lingxi.config import Settings
    from lingxi.runtime.session import Session

    class Memory:
        def gated_retrieve(self, message, notify=None):
            return "alice likes tea"

        def matching_skills(self, message):
            return "meeting-prep instructions"

    session = Session(Settings(home=tmp_path), memory=Memory())
    stable, runtime = session.build_system("what does alice like?", split_runtime=True)
    assert "alice likes tea" not in stable
    assert "meeting-prep instructions" not in stable
    assert "Relevant memory" in runtime and "alice likes tea" in runtime
    assert "Relevant skill instructions" in runtime
