"""Cache mode comes from declared provider capability and data policy."""

from __future__ import annotations

from lingxi.loop import prompt_cache


def test_explicit_cache_waits_for_data_policy_permission():
    plan = prompt_cache.plan_for("anthropic", session_id="thread-1")
    assert plan.mode == "none" and "data policy" in plan.reason


def test_explicit_cache_uses_stable_session_scoped_key(monkeypatch):
    row = {"prompt_cache": "explicit",
           "data_policy": {"prompt_cache": "short", "source": "contract",
                           "checked_at": "2026-12-29"}}
    from lingxi.loop import models

    monkeypatch.setitem(models.REGISTRY, "demo", row)
    one = prompt_cache.plan_for("demo", session_id="conversation-a")
    two = prompt_cache.plan_for("demo", session_id="conversation-a")
    other = prompt_cache.plan_for("demo", session_id="conversation-b")
    assert one.mode == "explicit" and one.ttl == "short"
    assert one.key == two.key and one.key != other.key
    assert len(one.key) == 32


def test_implicit_and_unknown_and_off_are_distinct():
    assert prompt_cache.plan_for("openai").mode == "implicit"
    assert prompt_cache.plan_for("openrouter").mode == "unknown"
    assert prompt_cache.plan_for("openai", requested="off").mode == "none"


def test_a_missing_or_unknown_key_does_not_create_a_cache_key():
    assert prompt_cache.session_key("") == ""
    assert prompt_cache.plan_for("openai", session_id="").key is None
