"""Cache mode comes from declared provider capability and data policy."""

from __future__ import annotations

from lingxi.loop import prompt_cache


def test_explicit_cache_waits_for_data_policy_permission(monkeypatch):
    from lingxi.loop import models

    monkeypatch.setitem(models.REGISTRY, "demo", {"prompt_cache": "explicit"})
    plan = prompt_cache.plan_for("demo", session_id="thread-1")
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


def test_anthropic_cache_marker_only_marks_the_stable_tool_prefix(monkeypatch):
    from lingxi.loop import models

    monkeypatch.setitem(models.REGISTRY, "demo", {
        "prompt_cache": "explicit",
        "data_policy": {"prompt_cache": "short", "source": "contract",
                        "checked_at": "2026-12-29"}})
    tools = [{"name": "a", "description": "a", "input_schema": {}},
             {"name": "b", "description": "b", "input_schema": {}}]
    request = {"tools": tools, "system": "dynamic", "messages": [{"role": "user", "content": "x"}]}
    got = prompt_cache.apply_anthropic_hints(request, "demo")
    assert "cache_control" not in tools[-1], "caller data is copied, not mutated"
    assert "cache_control" in got["tools"][-1]
    assert got["system"] == "dynamic"
    assert got["messages"] == request["messages"], "dynamic message tail is not marked yet"
    assert prompt_cache.apply_anthropic_hints(got, "demo") == got


def test_openai_gets_only_a_stable_session_cache_key():
    session = prompt_cache.session_scope("conversation-42")
    with session:
        request = prompt_cache.apply_request_hints({"model": "gpt-5.5"}, "openai")
        again = prompt_cache.apply_request_hints({"model": "gpt-5.5"}, "openai")
    assert request["prompt_cache_key"] == again["prompt_cache_key"]
    assert len(request["prompt_cache_key"]) == 32
    assert "prompt_cache_key" not in prompt_cache.apply_request_hints({}, "gemini")
    assert "prompt_cache_key" not in prompt_cache.apply_request_hints({}, "openai")


def test_openai_adapter_accepts_the_optional_cache_key_without_changing_body():
    from lingxi.loop.models import OpenAICompatClient

    client = OpenAICompatClient.__new__(OpenAICompatClient)
    plain = client._to_openai(model="m", messages=[{"role": "user", "content": "hi"}], max_tokens=8)
    hinted = client._to_openai(model="m", messages=[{"role": "user", "content": "hi"}],
                               max_tokens=8, prompt_cache_key="abc")
    assert "prompt_cache_key" not in plain
    assert hinted["prompt_cache_key"] == "abc"
    assert hinted["messages"] == plain["messages"]
