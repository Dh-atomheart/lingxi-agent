"""A configured turn ceiling is checked before dispatch, not after the bill."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from lingxi.loop.model_budget import BudgetExceeded
from lingxi.loop.model_runtime import ManagedClient
from lingxi.ops import usage_ledger


def _client(home, inner, *, provider="anthropic", model="claude-sonnet-5"):
    return ManagedClient(inner, home=home, provider=provider, model=model,
                         endpoint="https://example.test", credential_ref="env:TEST_KEY",
                         wire="test")


def test_budget_refuses_before_the_provider_is_called(tmp_path, monkeypatch):
    calls = []
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: calls.append(kw)))
    monkeypatch.setenv("LINGXI_TURN_BUDGET_USD", "0.000001")
    with usage_ledger.turn_scope("t_budget"), pytest.raises(BudgetExceeded):
        _client(tmp_path, inner).messages.create(model="claude-sonnet-5",
                                                system="x", messages=[{"role": "user", "content": "hi"}],
                                                max_tokens=1000)
    assert calls == []
    assert usage_ledger.read_attempts(tmp_path) == []


def test_budget_refuses_unknown_prices_instead_of_guessing(tmp_path, monkeypatch):
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: None))
    monkeypatch.setenv("LINGXI_TURN_BUDGET_USD", "100")
    with usage_ledger.turn_scope("t_budget"), pytest.raises(BudgetExceeded, match="price quote"):
        _client(tmp_path, inner, provider="newco", model="new-model").messages.create(
            model="new-model", messages=[{"role": "user", "content": "hi"}], max_tokens=10)


def test_an_unsettled_attempt_blocks_the_next_call_under_a_budget(tmp_path, monkeypatch):
    class Refused(Exception):
        status_code = 503

    calls = []

    def create(**kw):
        calls.append(1)
        if len(calls) == 1:
            raise Refused("down")

    monkeypatch.setenv("LINGXI_TURN_BUDGET_USD", "100")
    monkeypatch.setenv("LINGXI_LLM_MAX_ATTEMPTS", "1")
    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(create=create)))
    with usage_ledger.turn_scope("t_budget"):
        with pytest.raises(Refused):
            client.messages.create(model="claude-sonnet-5",
                                   messages=[{"role": "user", "content": "hi"}],
                                   max_tokens=10)
        with pytest.raises(BudgetExceeded, match="unsettled"):
            client.messages.create(model="claude-sonnet-5",
                                   messages=[{"role": "user", "content": "hi"}],
                                   max_tokens=10)
    assert calls == [1], "the second must be refused before another provider request"


def test_without_a_budget_no_cost_behaviour_is_added(tmp_path):
    called = []
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: (
        called.append(1) or SimpleNamespace(
            content=[], stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=1, output_tokens=1)))))
    _client(tmp_path, inner, provider="newco", model="new-model").messages.create(
        model="new-model", messages=[], max_tokens=2)
    assert called == [1]


def test_known_context_window_is_enforced_before_dispatch(tmp_path, monkeypatch):
    from lingxi.loop.model_budget import ContextWindowExceeded
    from lingxi.ops import pricing

    monkeypatch.setattr(pricing, "_rate_cache", {})
    pricing.remember_context_window("tiny-model", 100, provider="p")
    calls = []
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: calls.append(kw)))
    with pytest.raises(ContextWindowExceeded):
        _client(tmp_path, inner, provider="p", model="tiny-model").messages.create(
            model="tiny-model", messages=[{"role": "user", "content": "x" * 700}],
            max_tokens=20)
    assert calls == []


def test_unknown_context_window_is_not_guessed(tmp_path):
    called = []
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: (
        called.append(1) or SimpleNamespace(content=[], stop_reason="end_turn",
                                            usage=SimpleNamespace(input_tokens=1,
                                                                  output_tokens=1)))))
    _client(tmp_path, inner, provider="p", model="unknown-window").messages.create(
        model="unknown-window", messages=[{"role": "user", "content": "x" * 10_000}],
        max_tokens=2)
    assert called == [1]
