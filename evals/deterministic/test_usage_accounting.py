"""Offline accounting checks: provider usage → cache-aware ledger and receipts.

Every fake below is shaped from a real provider response observed or documented
on 2026-12-22. No API keys and no network are used.
"""

from __future__ import annotations

import json
import sqlite3
from types import SimpleNamespace

import pytest

from lingxi.config import Settings
from lingxi.db import connect
from lingxi.loop.models import OpenAICompatClient, _OpenAIStream
from lingxi.loop.usage import normalize_usage
from lingxi.ops import pricing, receipt, telemetry
from lingxi.ops.tracing import Tracer


def _openai_usage(**over):
    base = {
        "prompt_tokens": 2275, "completion_tokens": 8, "total_tokens": 2283,
        "prompt_tokens_details": SimpleNamespace(cached_tokens=2132, cache_write_tokens=None),
        "completion_tokens_details": SimpleNamespace(reasoning_tokens=8),
        "cost": 0.0,
        "opencode": SimpleNamespace(
            billing_source="go", list_cost=0.00006529, allowance=0.00003918,
            tokens=SimpleNamespace(input=143, output=8, reasoning=8,
                                   cache_read=2132, cache_write_5m=0, cache_write_1h=0)),
    }
    base.update(over)
    return SimpleNamespace(**base)


def test_openai_usage_keeps_cache_split_and_billing_without_double_counting():
    got = normalize_usage(_openai_usage())
    assert got == {
        "in": 2275, "out": 8, "cache_read": 2132,
        "cache_write": 0, "cache_write_5m": 0, "cache_write_1h": 0,
        "reasoning": 8, "cost": 0.0, "list_cost": 0.00006529,
        "allowance": 0.00003918, "billing_source": "go",
    }
    # The adapted object follows Anthropic's convention (uncached input), and
    # normalizing it again must return the same canonical totals, not add cache
    # reads a second time.
    assert got["in"] == 143 + 2132


def test_anthropic_cache_tokens_are_subsets_of_canonical_total_input():
    raw = SimpleNamespace(
        input_tokens=100, output_tokens=40,
        cache_read_input_tokens=800, cache_creation_input_tokens=300,
        cache_creation=SimpleNamespace(ephemeral_5m_input_tokens=300,
                                       ephemeral_1h_input_tokens=0),
        output_tokens_details=SimpleNamespace(thinking_tokens=12),
    )
    assert normalize_usage(raw) == {
        "in": 1200, "out": 40, "cache_read": 800, "cache_write": 300,
        "cache_write_5m": 300, "cache_write_1h": 0, "reasoning": 12,
    }


def test_deepseek_hit_miss_fields_are_understood():
    raw = {
        "prompt_tokens": 1000, "completion_tokens": 50,
        "prompt_cache_hit_tokens": 700, "prompt_cache_miss_tokens": 300,
    }
    assert normalize_usage(raw) == {
        "in": 1000, "out": 50, "cache_read": 700,
    }
    # A provider that only reports hit/miss still produces a total.
    only_split = {"prompt_cache_hit_tokens": 400, "prompt_cache_miss_tokens": 100}
    got = normalize_usage(only_split)
    assert got["in"] == 500 and got["cache_read"] == 400


def test_openai_adapter_passes_full_usage_through_create_and_stream():
    client = OpenAICompatClient.__new__(OpenAICompatClient)  # no network / __init__
    raw = _openai_usage()
    choice = SimpleNamespace(message=SimpleNamespace(content="OK", tool_calls=None))
    resp = SimpleNamespace(choices=[choice], usage=raw)
    client._call = lambda kwargs, **extra: resp
    parsed = client._create(model="deepseek-v4.1-flash",
                            messages=[{"role": "user", "content": "hi"}], max_tokens=8)
    assert parsed.usage.input_tokens == 143      # Anthropic convention: uncached
    assert normalize_usage(parsed.usage)["in"] == 2275
    assert normalize_usage(parsed.usage)["cache_read"] == 2132
    assert normalize_usage(parsed.usage)["list_cost"] == 0.00006529

    stream = _OpenAIStream(client, {})
    stream._usage = raw
    final = stream.get_final_message()
    assert normalize_usage(final.usage) == normalize_usage(raw)


def test_cache_aware_pricing_matches_anthropic_list_rates(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    usage = {"in": 1_000_000, "out": 100_000, "cache_read": 800_000,
             "cache_write": 100_000}
    pricing.annotate_usage("anthropic", "claude-sonnet-5", usage)
    # 100k uncached * $2 + 800k read * $0.20 + 100k write * $2.50 + 100k out * $10
    assert usage["cost"] == pytest.approx(1.61)
    assert usage["list_cost"] == pytest.approx(1.61)
    assert usage["cost_estimated"] is True
    # Without cache reporting, the old full-input estimate still works.
    plain = {"in": 1_000_000, "out": 0}
    assert pricing.list_cost("anthropic", "claude-sonnet-5", plain) == pytest.approx(2.0)


def test_provider_reported_billing_wins_over_estimates(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    # OpenCode Go: $0 charged on the subscription, list value and allowance both
    # reported. The receipt/ledger must preserve all three, not replace list
    # with the list estimate or show 0 as list value.
    raw = normalize_usage(_openai_usage())
    usage = dict(raw)
    pricing.annotate_usage("opencode_go", "deepseek-v4.1-flash", usage,
                           ts="2026-12-22T08:00:00Z")
    assert usage["cost"] == 0.0 and usage["cost_reported"] is True
    assert usage["list_cost"] == pytest.approx(0.00006529)
    assert usage["list_reported"] is True
    assert usage["allowance"] == pytest.approx(0.00003918)
    r = receipt.build([("llm", {"usage": usage, "context": {"messages": 2, "chars": 900,
                                                            "accounting": "estimated"}})],
                      turn_id="t_1", model="deepseek-v4.1-flash", provider="opencode_go",
                      default_model="deepseek-v4.1-flash")
    assert r["model"]["usd"] == pytest.approx(0.00006529)
    assert r["model"]["estimate"] is False
    assert r["model"]["billed_usd"] == 0.0
    assert r["model"]["allowance_usd"] == pytest.approx(0.00003918)
    assert r["model"]["billing_source"] == "go"
    assert r["model"]["cache_read"] == 2132 and r["model"]["reasoning"] == 8
    assert r["model"]["context"]["tokens"] == 2275


def test_deepseek_peak_multiplier_doubles_the_estimate(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    usage = {"in": 1_000_000, "out": 1_000_000}
    off_peak = pricing.list_cost("deepseek", "deepseek-v4.1-flash", usage,
                                 ts="2026-12-22T05:00:00Z")
    peak = pricing.list_cost("deepseek", "deepseek-v4.1-flash", usage,
                             ts="2026-12-22T07:00:00Z")
    assert off_peak == pytest.approx(0.75)
    assert peak == pytest.approx(1.5)


def test_live_catalog_rates_are_provider_scoped_and_carry_context(monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    pricing.remember_price("deepseek-v4.1-flash", 0.12, 0.48, provider="opencode_zen",
                           cache_read=0.0024, context_window=1_000_000)
    pricing.remember_price("deepseek-v4.1-flash", 0.15, 0.60, provider="opencode_go",
                           cache_read=0.003, context_window=1_000_000)
    assert pricing.price_for("opencode_zen", "deepseek-v4.1-flash") == (0.12, 0.48)
    assert pricing.price_for("opencode_go", "deepseek-v4.1-flash") == (0.15, 0.60)
    assert pricing.context_window_for("deepseek-v4.1-flash", "opencode_go") == 1_000_000
    usage = {"in": 1000, "out": 100, "cache_read": 800}
    cost = pricing.list_cost("opencode_go", "deepseek-v4.1-flash", usage)
    # 200 uncached * .15 + 800 cached * .003 + 100 out * .60 per million
    assert cost == pytest.approx(0.0000924)


def test_tracer_ledger_stores_cache_and_provider_facts_only(tmp_path, monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    settings = Settings(home=tmp_path, provider="opencode_go", model="deepseek-v4.1-flash")
    (tmp_path / "traces").mkdir()
    tracer = Tracer(settings)
    usage = normalize_usage(_openai_usage())
    # Unannotated raw usage: the tracer still annotates it before writing.
    tracer.event("llm", {"model": "deepseek-v4.1-flash", "usage": usage,
                         "stop_reason": "end_turn"})
    row = json.loads((tmp_path / "usage.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert row["in"] == 2275 and row["out"] == 8
    assert row["cache_read"] == 2132 and row["reasoning"] == 8
    assert row["cost_usd"] == 0.0
    assert row["list_cost_usd"] == pytest.approx(0.00006529)
    assert row["allowance_usd"] == pytest.approx(0.00003918)
    assert row["billing_source"] == "go"
    # A computed list estimate is NOT frozen into the ledger.
    direct = Settings(home=tmp_path / "direct", provider="anthropic", model="claude-sonnet-5")
    direct.ensure_home()
    Tracer(direct).event("llm", {"model": "claude-sonnet-5",
                                 "usage": {"in": 1_000_000, "out": 0}})
    row2 = json.loads((direct.home / "usage.jsonl").read_text(encoding="utf-8").splitlines()[0])
    assert "list_cost_usd" not in row2 and "cost_usd" not in row2
    assert pricing.row_cost_details(row2)["list"] == pytest.approx(2.0)


def test_usage_summary_separates_list_billed_allowance_and_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    rows = [
        {"ts": "2026-12-22T08:00:00Z", "provider": "opencode_go", "model": "deepseek-v4.1-flash",
         "kind": "loop", "in": 1000, "out": 100, "cache_read": 800,
         "cost_usd": 0.0, "list_cost_usd": 0.0003, "allowance_usd": 0.00018,
         "billing_source": "go"},
        {"ts": "2026-12-22T08:00:01Z", "provider": "opencode_go", "model": "deepseek-v4.1-flash",
         "kind": "gate", "in": 500, "out": 5},
    ]
    (tmp_path / "usage.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n",
                                           encoding="utf-8")
    got = pricing.usage_summary(tmp_path)
    assert got["calls"] == 2
    assert got["total_in"] == 1500 and got["total_out"] == 105
    assert got["total_cache_read"] == 800 and got["cache_reported_calls"] == 1
    assert got["cache_input_tokens"] == 1000
    assert got["cache_hit_pct"] == 80.0
    assert got["total_allowance"] == pytest.approx(0.00018)
    assert got["allowance_calls"] == 1
    assert got["billed_calls"] == 1 and got["total_billed"] == 0.0
    assert got["total_cost"] > got["total_billed"]
    # effective: first row uses plan allowance, second (old row) its estimate.
    assert got["effective_cost"] == pytest.approx(
        0.00018 + pricing.row_cost_details(rows[1])["list"])


def test_session_snapshot_joins_turns_to_ledger_and_ignores_other_sessions(tmp_path, monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    home = tmp_path / "home"
    home.mkdir()
    conn = connect(home)
    meta = {"turn_id": "t_abc", "latency_ms": 1500, "iterations": 3,
            "tools": [{"tool": "search_web", "status": "ok"}],
            "receipt": {"model": {"id": "deepseek-v4.1-flash",
                                  "calls": [{"kind": "gate", "n": 1},
                                            {"kind": "loop", "n": 2},
                                            {"kind": "consolidation", "n": 1}],
                                  "context": {"tokens": 900, "chars": 2000,
                                              "accounting": "estimated",
                                              "layers": {"system": 500, "chat": 100}}},
                        "total_usd": 0.0}}
    conn.execute("INSERT INTO chat_log(role, content, session_id, meta) VALUES('assistant', 'hi', 's1', ?)",
                 (json.dumps(meta),))
    conn.execute("INSERT INTO chat_log(role, content, session_id, meta) VALUES('assistant', 'other', 's2', ?)",
                 (json.dumps({"turn_id": "t_other", "iterations": 9}),))
    conn.commit()
    ledger = [
        {"ts": "2026-12-22T08:00:00Z", "provider": "opencode_go", "model": "deepseek-v4.1-flash",
         "kind": "loop", "turn_id": "t_abc", "in": 1000, "out": 100, "cache_read": 800,
         "cost_usd": 0.0, "list_cost_usd": 0.0003, "allowance_usd": 0.00018,
         "billing_source": "go"},
        {"ts": "2026-12-22T08:00:01Z", "provider": "opencode_go", "model": "deepseek-v4.1-flash",
         "kind": "gate", "turn_id": "t_abc", "in": 500, "out": 5},
        {"ts": "2026-12-22T08:00:02Z", "provider": "opencode_go", "model": "deepseek-v4.1-flash",
         "kind": "loop", "turn_id": "t_other", "in": 9999, "out": 999},
    ]
    (home / "usage.jsonl").write_text("\n".join(json.dumps(r) for r in ledger) + "\n",
                                       encoding="utf-8")
    snap = telemetry.session_snapshot(conn, home, "s1")
    assert snap["turns"] == 1 and snap["steps"] == 2 and snap["tool_calls"] == 1
    assert snap["calls"] == 2 and snap["total_in"] == 1500 and snap["total_out"] == 105
    assert snap["cache_hit_pct"] == 80.0
    assert snap["last_context"]["tokens"] == 900
    assert snap["last_latency_ms"] == 1500
    assert snap["effective_cost"] == pytest.approx(
        0.00018 + pricing.row_cost_details(ledger[1])["list"])


def test_app_turn_annotates_live_events_and_saves_receipt(tmp_path):
    from evals.helpers import make_lingxi, text_block

    raw = _openai_usage()
    response = SimpleNamespace(stop_reason="end_turn",
                               usage=SimpleNamespace(
                                   input_tokens=143, output_tokens=8,
                                   cache_read_input_tokens=2132,
                                   cache_creation_input_tokens=0,
                                   _lingxi_usage=normalize_usage(raw)),
                               content=[text_block("OK")])
    client = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: response))
    app = make_lingxi(tmp_path, client=client, provider="opencode_go",
                      model="deepseek-v4.1-flash", small_model="deepseek-v4.1-flash")
    seen = []
    result = app.respond("hi", observer=lambda kind, ev: seen.append((kind, ev)))
    assert result.reply == "OK"
    # The receipt is saved on the assistant row and carries the rich fields.
    row = app.conn.execute("SELECT meta FROM chat_log WHERE role='assistant' ORDER BY id DESC").fetchone()
    meta = json.loads(row["meta"])
    m = meta["receipt"]["model"]
    n_llm = sum(1 for kind, _ in seen if kind == "llm")
    assert n_llm >= 1
    assert m["cache_read"] == 2132 * n_llm and m["reasoning"] == 8 * n_llm
    assert m["billed_usd"] == 0.0 and m["estimate"] is False
    assert m["context"]["tokens"] == 2275
    assert m["allowance_usd"] == pytest.approx(0.00003918 * n_llm)


def test_live_opencode_catalog_teaches_prices_cache_peak_and_context(monkeypatch):
    import io
    import urllib.request

    from lingxi.ops import catalog

    monkeypatch.setattr(pricing, "_rate_cache", {})
    catalog._models_cache.clear()
    monkeypatch.setenv("LINGXI_PROVIDER", "opencode_go")
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "fake-key-for-tests")
    monkeypatch.delenv("LINGXI_MODEL", raising=False)
    monkeypatch.delenv("LINGXI_SMALL_MODEL", raising=False)
    payload = {"data": [{
        "id": "deepseek-v4.1-flash", "limit": {"context": 1000000},
        "capabilities": {"tools": {"supported": True}, "reasoning": {"supported": True}},
        "cost": {"text": {"input": {"price": 0.15, "cache": {"read": 0.003}},
                          "output": {"price": 0.60}},
                 "multipliers": [{"when": {"utc_days": {"in": ["tue"]},
                                            "utc_hours": {"gte": "06:00", "lt": "10:00"}},
                                   "factor": 2}]},
    }, {
        "id": "free-model", "limit": {"context": 200000},
        "cost": {"text": {"input": {"price": 0, "cache": {"read": 0}},
                          "output": {"price": 0}}},
    }]}

    class Body(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    seen = {}

    def fake_urlopen(req, timeout=10):
        seen["url"] = req.full_url
        return Body(json.dumps(payload).encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    got = catalog.list_models(use_cache=False)
    assert seen["url"] == "https://opencode.ai/zen/go/v1/models"
    assert got["listed"] is True
    by_id = {m["id"]: m for m in got["models"]}
    assert by_id["deepseek-v4.1-flash"]["price_in"] == 0.15
    assert by_id["deepseek-v4.1-flash"]["price_cache_read"] == 0.003
    assert by_id["deepseek-v4.1-flash"]["context"] == 1_000_000
    assert by_id["deepseek-v4.1-flash"]["tools"] is True
    assert by_id["free-model"]["free"] is True
    usage = {"in": 1000, "out": 100, "cache_read": 800}
    off = pricing.list_cost("opencode_go", "deepseek-v4.1-flash", usage,
                            ts="2026-12-22T05:00:00Z")
    peak = pricing.list_cost("opencode_go", "deepseek-v4.1-flash", usage,
                             ts="2026-12-22T07:00:00Z")
    assert off == pytest.approx(0.0000924)
    assert peak == pytest.approx(0.0001848)
    assert pricing.context_window_for("deepseek-v4.1-flash", "opencode_go") == 1_000_000
    catalog._models_cache.clear()
