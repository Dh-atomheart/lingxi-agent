"""Price quotes are conditional, versioned, and never turn unknown into zero."""

from __future__ import annotations

import pytest

from lingxi.ops import pricing


@pytest.fixture(autouse=True)
def bundled_rates(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})


def test_quote_carries_breakdown_and_price_book():
    quote = pricing.cost_quote(
        "anthropic", "claude-sonnet-5",
        {"in": 1_000_000, "out": 100_000, "cache_read": 800_000, "cache_write": 100_000})
    assert quote["amount"] == pytest.approx(1.61)
    assert quote["price_book"] == pricing.BUNDLED_PRICE_BOOK
    assert quote["breakdown"] == {
        "input": pytest.approx(0.2),
        "cache_read": pytest.approx(0.16),
        "cache_write_short": pytest.approx(0.25),
        "cache_write_long": 0.0,
        "output": pytest.approx(1.0),
    }
    assert sum(quote["breakdown"].values()) == pytest.approx(quote["amount"])
    assert quote["no_cache_amount"] == pytest.approx(3.0)
    assert quote["cache_savings"] == pytest.approx(1.39)


def test_unknown_model_has_no_quote_not_a_provider_average():
    assert pricing.cost_quote("kimi", "some-future-model", {"in": 1000, "out": 10}) is None
    assert pricing.list_cost_strict("kimi", "some-future-model", {"in": 1000, "out": 10}) is None


def test_unknown_cache_price_is_not_silently_the_input_price():
    # gpt-4.1-mini has a cache-read discount but no cache-write rate in the book.
    assert pricing.cost_quote("openai", "gpt-4.1-mini",
                              {"in": 100_000, "out": 10, "cache_write": 100_000}) is None


def test_usage_that_contradicts_itself_is_not_priced():
    assert pricing.cost_quote("anthropic", "claude-sonnet-5",
                              {"in": 100, "out": 10, "cache_read": 200}) is None
    quote = pricing.cost_quote("anthropic", "claude-sonnet-5",
                               {"in": 100, "out": 10, "reasoning": 20})
    assert quote is not None
    assert quote["warnings"] == ["reasoning exceeds output tokens"]
    assert quote["amount"] == pytest.approx(0.0003)


def test_standard_rate_is_refused_above_its_published_threshold():
    small = pricing.cost_quote("gemini", "gemini-3.1-pro-preview",
                                {"in": 200_000, "out": 10})
    big = pricing.cost_quote("gemini", "gemini-3.1-pro-preview",
                             {"in": 200_001, "out": 10})
    assert small is not None and big is None


def test_attempt_row_keeps_provider_amount_when_our_table_is_unknown():
    row = {"provider": "newco", "model": "new-model", "in": 10, "out": 2,
           "ledger": "attempts", "list_cost_usd": 0.42, "cost_usd": 0.4}
    got = pricing.row_cost_details(row)
    assert got["list"] == 0.42 and got["billed"] == 0.4
    assert got["list_source"] == "provider_reported" and got["coverage"] == "provider_reported"


def test_attempt_with_unknown_price_is_not_in_known_dollar_total():
    row = {"provider": "newco", "model": "new-model", "in": 10, "out": 2,
           "ledger": "attempts", "ts": "2026-12-29T00:00:00Z"}
    assert pricing.row_cost_details(row)["list"] is None
    got = pricing.summarize_rows([row])
    assert got["unpriced_calls"] == 1 and got["priced_calls"] == 0
    assert got["total_cost"] == 0 and got["effective_cost"] == 0
    assert got["calls"] == 1 and got["total_in"] == 10


def test_provider_reported_zero_still_counts_as_a_known_zero():
    row = {"provider": "go", "model": "free", "in": 10, "out": 2,
           "ledger": "attempts", "cost_usd": 0.0, "list_cost_usd": 0.0}
    got = pricing.row_cost_details(row)
    assert got["list"] == 0.0 and got["billed"] == 0.0
    assert got["coverage"] == "provider_reported"


def test_untrusted_catalog_numbers_are_rejected_before_pricing():
    for bad in (float("nan"), float("inf"), -1.0, True):
        with pytest.raises(ValueError):
            pricing.remember_price("m", 1.0, bad, provider="p")


def test_summary_reports_net_cache_savings_only_for_priced_reported_rows(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    row = {"ledger": "attempts", "provider": "anthropic", "model": "claude-sonnet-5",
           "in": 1_000_000, "out": 100_000, "cache_read": 800_000,
           "cache_write": 100_000, "ts": "2026-12-29T00:00:00Z"}
    got = pricing.summarize_rows([row])
    assert got["cache_priced_calls"] == 1
    assert got["cache_savings"] == pytest.approx(1.39)


def test_unreported_cache_is_not_counted_as_a_saving():
    row = {"ledger": "attempts", "provider": "anthropic", "model": "claude-sonnet-5",
           "in": 1000, "out": 100, "ts": "2026-12-29T00:00:00Z"}
    got = pricing.summarize_rows([row])
    assert got["cache_priced_calls"] == 0 and got["cache_savings"] == 0
