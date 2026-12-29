"""Pricing — what a call cost, in dollars a human can feel.

The tracer writes a permanent ledger (``.lingxi-agent/usage.jsonl``): one line
per API call with provider, model, token counts, the turn's ``turn_id`` and a
``kind`` ("loop", "subagent", "gate", "consolidation", "report", "triage",
"quick", …). It normally does NOT store a price: prices change, tokens don't,
so cost is derived HERE at read time from the current tables — fixing a rate
also fixes every historical chart. The one exception is a **provider-reported**
cost/list cost/plan allowance: those are facts about the call and are stored as
returned, never guessed.

Rate layers, checked in order by :func:`rate_for`:

  * ``_rate_cache`` — rates learned from a live catalog (OpenRouter reports
    per-model prices, cache prices and context length; OpenCode reports the
    same, plus peak-hour multipliers for DeepSeek models).
  * ``MODEL_PRICING`` / ``CACHE_PRICING`` — checked per-model list rates for
    endpoints without a listable pricing catalog, fact-checked against each
    vendor's official pricing page on 2026-12-22.
  * ``PRICING`` — a provider-level fallback, deliberately rough, labelled
    "est" in the UI.

Canonical usage has ``in`` = TOTAL prompt tokens (including cache reads and
writes), ``out`` = output tokens, and optional cache/reasoning subsets. See
``lingxi.loop.usage``. The cost formula bills the uncached remainder at the
input rate, cache reads at the cache-read rate, and cache writes at the
write rate. When a provider reports its charge, that figure wins.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from lingxi.loop.models import REGISTRY

# Rough $/million tokens (in, out) for a provider-level estimate. Per-model
# tables below win; a live catalog wins over both.
PRICING = {name: tuple(row["price"]) for name, row in REGISTRY.items()}


@dataclass(frozen=True)
class ModelRate:
    """USD per million tokens, plus any time-based multipliers from a catalog."""

    input: float
    output: float
    cache_read: float | None = None
    cache_write: float | None = None       # short/default TTL write rate
    cache_write_long: float | None = None  # 1h TTL (or provider's long window)
    multipliers: tuple = ()
    context_window: int | None = None
    source: str = "table"


# Per-model list prices in USD per million tokens. Fact-checked 2026-12-22
# against each vendor's official pricing documentation:
#   Anthropic  https://platform.claude.com/docs/en/build-with-claude/prompt-caching
#   OpenAI     https://developers.openai.com/api/docs/pricing
#   Google     https://ai.google.dev/gemini-api/docs/pricing
#   DeepSeek   https://api-docs.deepseek.com/quick_start/pricing
#   Moonshot   https://platform.moonshot.ai/docs/pricing/chat
#   MiniMax    https://platform.minimax.io/docs/pricing
#   xAI        https://docs.x.ai/developers/pricing
#   Z.AI       https://docs.z.ai/guides/overview/pricing
# Standard (short-context / off-peak) rates are used here; provider-reported
# charges and live catalog rates take precedence whenever they exist.
MODEL_PRICING = {
    # Anthropic
    "claude-opus-4-8": (5.0, 25.0),
    "claude-fable-5": (10.0, 50.0),
    "claude-sonnet-5": (2.0, 10.0),
    "claude-haiku-4-5-20251001": (1.0, 5.0),
    # OpenAI — chat-latest is the non-reasoning ChatGPT model (5/30)
    "gpt-5.6-sol": (5.0, 30.0),
    "gpt-5.3-chat-latest": (5.0, 30.0),
    "gpt-5.5": (5.0, 30.0),
    "gpt-4.1-mini": (0.40, 1.60),
    # Google Gemini — standard paid tier, <=200k prompt for Pro
    "gemini-3.1-pro-preview": (2.0, 12.0),
    "gemini-3.5-flash": (1.5, 9.0),
    "gemini-3.1-flash-lite": (0.25, 1.5),
    # Moonshot Kimi
    "kimi-k3": (3.0, 15.0),
    "kimi-k3.1-pro": (2.0, 10.0),
    "kimi-k2.7-code-highspeed": (1.9, 8.0),
    "kimi-k2.7": (0.95, 4.0),
    "kimi-k2.6": (0.95, 4.0),
    # xAI Grok — <200k prompt standard rates
    "grok-4.5": (2.0, 6.0),
    "grok-4.3": (1.25, 2.5),
    # DeepSeek — off-peak; peak hours are 2x (see _PEAK_RULE)
    "deepseek-v4.1-flash": (0.15, 0.60),
    "deepseek-flash": (0.15, 0.60),
    "deepseek-v4-flash": (0.15, 0.60),
    "deepseek-v4-pro": (0.66, 1.98),
    "deepseek-v4-flash-free": (0.0, 0.0),
    "deepseek-v4.1-flash-free": (0.0, 0.0),
    # MiniMax, Z.AI — standard tier
    "MiniMax-M3": (0.30, 1.20),
    "glm-5.2": (1.4, 4.4),
}

# (cache_read, cache_write_short, cache_write_1h) USD / million tokens.
CACHE_PRICING = {
    # Anthropic: 0.1x read, 1.25x 5-minute write, 2x 1-hour write.
    "claude-opus-4-8": (0.50, 6.25, 10.0),
    "claude-fable-5": (1.0, 12.5, 20.0),
    "claude-sonnet-5": (0.20, 2.50, 4.0),
    "claude-haiku-4-5-20251001": (0.10, 1.25, 2.0),
    # OpenAI: cached input + explicit 30-minute write (long window not parsed).
    "gpt-5.6-sol": (0.50, 6.25, None),
    "gpt-5.3-chat-latest": (0.50, None, None),
    "gpt-5.5": (0.50, None, None),
    "gpt-4.1-mini": (0.10, None, None),
    # Gemini implicit caching read price.
    "gemini-3.1-pro-preview": (0.20, None, None),
    "gemini-3.5-flash": (0.15, None, None),
    "gemini-3.1-flash-lite": (0.025, None, None),
    # Kimi K3: cached read 1/10 of input; writes billed by TTL.
    "kimi-k3": (0.30, 3.0, 6.0),
    "kimi-k3.1-pro": (0.20, 2.0, 4.0),
    "kimi-k2.7-code-highspeed": (0.38, None, None),
    "kimi-k2.7": (0.19, None, None),
    "kimi-k2.6": (0.16, None, None),
    # xAI cached input.
    "grok-4.5": (0.30, None, None),
    "grok-4.3": (0.20, None, None),
    # DeepSeek cache hit (off-peak).
    "deepseek-v4.1-flash": (0.003, None, None),
    "deepseek-flash": (0.003, None, None),
    "deepseek-v4-flash": (0.003, None, None),
    "deepseek-v4-pro": (0.022, None, None),
    "deepseek-v4-flash-free": (0.0, None, None),
    "deepseek-v4.1-flash-free": (0.0, None, None),
    "MiniMax-M3": (0.06, None, None),
    "glm-5.2": (0.26, None, None),
}

# Context windows are only listed where an official page states them or a
# provider's live catalog reports them. Unknown stays None (never guessed).
MODEL_CONTEXT = {
    "deepseek-v4.1-flash": 1_000_000,
    "deepseek-flash": 1_000_000,
    "deepseek-v4-flash": 1_000_000,
    "deepseek-v4-pro": 1_000_000,
    "kimi-k3": 1_048_576,
    "kimi-k3.1-pro": 1_048_576,
    "kimi-k2.7-code-highspeed": 262_144,
    "kimi-k2.7": 262_144,
    "kimi-k2.6": 262_144,
    "MiniMax-M3": 1_000_000,
}

# Knowledge cutoff (YYYY-MM) per model. None = not published; kept in sync
# with MODEL_PRICING (evals/deterministic/test_providers.py).
MODEL_CUTOFF = {
    "claude-opus-4-8": "2026-01",
    "claude-fable-5": "2026-01",
    "claude-sonnet-5": "2026-01",
    "claude-haiku-4-5-20251001": "2025-02",
    "gpt-5.6-sol": "2026-02",
    "gpt-5.3-chat-latest": "2025-08",
    "gpt-5.5": None,
    "gpt-4.1-mini": None,
    "gemini-3.1-pro-preview": "2025-01",
    "gemini-3.5-flash": "2025-01",
    "gemini-3.1-flash-lite": None,
    "kimi-k3": "2026-01",
    "kimi-k3.1-pro": None,
    "kimi-k2.7-code-highspeed": None,
    "kimi-k2.7": None,
    "kimi-k2.6": None,
    "grok-4.5": "2026-02",
    "grok-4.3": "2025-12",
    "deepseek-v4.1-flash": "2025-05",
    "deepseek-flash": "2025-05",
    "deepseek-v4-flash": "2026-04",
    "deepseek-v4-pro": None,
    "deepseek-v4-flash-free": "2026-04",
    "deepseek-v4.1-flash-free": "2025-05",
    "MiniMax-M3": None,
    "glm-5.2": None,
}

# DeepSeek's published peak windows (UTC, weekdays; Chinese public holidays are
# off-peak and are not known here — an estimate can overstate those days).
_PEAK_RULE = {
    "when": {
        "utc_days": {"in": ["mon", "tue", "wed", "thu", "fri"]},
        "any": [
            {"all": [{"utc_hours": {"gte": "01:00"}}, {"utc_hours": {"lt": "04:00"}}]},
            {"all": [{"utc_hours": {"gte": "06:00"}}, {"utc_hours": {"lt": "10:00"}}]},
        ],
    },
    "factor": 2,
}

# provider -> model prefix ("" = any) -> default multipliers when no live rate.
_STATIC_MULTIPLIERS = {
    "deepseek": ("", (_PEAK_RULE,)),
    "opencode_go": ("deepseek", (_PEAK_RULE,)),
}

# Filled from the live catalog: (provider or "*", model) -> ModelRate.
_rate_cache: dict[tuple[str, str], ModelRate] = {}


def _number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number >= 0 else None


def _count(value: Any) -> int:
    number = _number(value)
    return int(number) if number is not None else 0


def _priced(value: Any, fallback: float) -> float:
    number = _number(value)
    return fallback if number is None else number


def remember_price(model: str, price_in: float, price_out: float, *,
                   provider: str = "", cache_read: float | None = None,
                   cache_write: float | None = None,
                   cache_write_1h: float | None = None,
                   cache_write_long: float | None = None,
                   multipliers: list | tuple | None = None,
                   context_window: int | None = None,
                   source: str = "catalog") -> None:
    """Record exact per-model rates learned from a live catalog fetch.

    Process-lifetime only: the ledger stores tokens (and provider-reported
    billing facts), so a restart simply refreshes from the catalog again.
    """
    key = (provider or "*", model)
    old = _rate_cache.get(key)
    long_rate = cache_write_long if cache_write_long is not None else cache_write_1h
    _rate_cache[key] = ModelRate(
        input=float(price_in), output=float(price_out),
        cache_read=cache_read if cache_read is not None else (old.cache_read if old else None),
        cache_write=cache_write if cache_write is not None else (old.cache_write if old else None),
        cache_write_long=long_rate if long_rate is not None else (old.cache_write_long if old else None),
        multipliers=tuple(multipliers) if multipliers is not None else (old.multipliers if old else ()),
        context_window=context_window if context_window is not None else (old.context_window if old else None),
        source=source,
    )


def remember_context_window(model: str, window: int | None, *, provider: str = "") -> None:
    """Keep a provider-reported context window without inventing a price."""
    if not isinstance(window, int) or isinstance(window, bool) or window <= 0:
        return
    key = (provider or "*", model)
    old = _rate_cache.get(key)
    if old is not None:
        _rate_cache[key] = ModelRate(**{**old.__dict__, "context_window": window})
    else:
        # No price was learned; leave a metadata-only entry distinguishable
        # from a priced rate by its source. rate_for treats it as unknown price.
        _rate_cache[key] = ModelRate(input=float("nan"), output=float("nan"),
                                     context_window=window, source="context-only")


def _with_static_multipliers(provider: str, model: str, rate: ModelRate) -> ModelRate:
    if rate.multipliers:
        return rate
    rule = _STATIC_MULTIPLIERS.get(provider)
    if rule and model.startswith(rule[0]):
        return ModelRate(**{**rate.__dict__, "multipliers": rule[1]})
    return rate


def rate_for(provider: str, model: str) -> ModelRate:
    """The richest rate known for one provider/model pair."""
    if model.endswith(":free"):
        return ModelRate(input=0.0, output=0.0, cache_read=0.0,
                         cache_write=0.0, cache_write_long=0.0,
                         context_window=MODEL_CONTEXT.get(model), source="free")
    live = _rate_cache.get((provider, model))
    if live is not None and live.source != "context-only":
        return live
    generic = _rate_cache.get(("*", model))
    if generic is not None and generic.source != "context-only":
        return _with_static_multipliers(provider, model, generic)
    if model in MODEL_PRICING:
        pin, pout = MODEL_PRICING[model]
        cache_read, cache_write, cache_long = CACHE_PRICING.get(model, (None, None, None))
        return _with_static_multipliers(provider, model, ModelRate(
            input=pin, output=pout, cache_read=cache_read, cache_write=cache_write,
            cache_write_long=cache_long, context_window=MODEL_CONTEXT.get(model),
            source="table"))
    pin, pout = PRICING.get(provider, (3.0, 15.0))
    return _with_static_multipliers(provider, model, ModelRate(
        input=pin, output=pout, context_window=MODEL_CONTEXT.get(model),
        source="provider-fallback"))


def price_for(provider: str, model: str) -> tuple[float, float]:
    """$/M tokens (in, out) for one call, without time-of-day multipliers."""
    rate = rate_for(provider, model)
    return (rate.input, rate.output)


def context_window_for(model: str, provider: str = "") -> int | None:
    """An explicitly declared or live-catalog context window, else None."""
    if not model:
        return None
    if provider:
        live = _rate_cache.get((provider, model))
        if live is not None and live.context_window:
            return live.context_window
    live = _rate_cache.get(("*", model))
    if live is not None and live.context_window:
        return live.context_window
    for (_prov, name), rate in _rate_cache.items():
        if name == model and rate.context_window:
            return rate.context_window
    return MODEL_CONTEXT.get(model)


def cutoff_for(model: str) -> str | None:
    return MODEL_CUTOFF.get(model)


def _as_utc(value: Any) -> datetime:
    if isinstance(value, datetime):
        out = value
    elif isinstance(value, str) and value:
        try:
            out = datetime.fromisoformat(value)
        except ValueError:
            out = datetime.now(UTC)
    else:
        out = datetime.now(UTC)
    if out.tzinfo is None:
        out = out.replace(tzinfo=UTC)
    return out.astimezone(UTC)


def _when_matches(when: Any, now: datetime) -> bool:
    if not isinstance(when, dict):
        return False
    if "utc_days" in when:
        days = when.get("utc_days") or {}
        allowed = days.get("in") if isinstance(days, dict) else None
        if isinstance(allowed, list) and now.strftime("%a").lower()[:3] not in allowed:
            return False
    if "utc_hours" in when:
        hours = when.get("utc_hours") or {}
        clock = now.strftime("%H:%M")
        if isinstance(hours, dict):
            if isinstance(hours.get("gte"), str) and clock < hours["gte"]:
                return False
            if isinstance(hours.get("lt"), str) and clock >= hours["lt"]:
                return False
    if ("all" in when and isinstance(when["all"], list)
            and not all(_when_matches(part, now) for part in when["all"])):
        return False
    if "any" in when and isinstance(when["any"], list):
        return any(_when_matches(part, now) for part in when["any"])
    return True


def _multiplier(multipliers: tuple | list, ts: Any = None) -> float:
    if not multipliers:
        return 1.0
    now = _as_utc(ts)
    factor = 1.0
    for rule in multipliers:
        if not isinstance(rule, dict):
            continue
        if _when_matches(rule.get("when"), now):
            try:
                factor *= float(rule.get("factor", 1))
            except (TypeError, ValueError):
                pass
    return factor


def _computed_list_cost(provider: str, model: str, usage: dict, ts: Any = None) -> float:
    """List-price cost for one call from its canonical token counts."""
    rate = rate_for(provider, model)
    factor = _multiplier(rate.multipliers, ts)
    pin, pout = rate.input * factor, rate.output * factor
    total_in = _count(usage.get("in"))
    out = _count(usage.get("out"))
    read = _count(usage.get("cache_read"))
    write = _count(usage.get("cache_write"))
    # Tolerate an inconsistent provider row: subsets cannot exceed the prompt.
    read = min(read, total_in)
    write = min(write, max(total_in - read, 0))
    write_long = min(_count(usage.get("cache_write_1h")), write)
    write_short = write - write_long
    uncached = max(total_in - read - write, 0)
    read_rate = _priced(rate.cache_read, pin) * factor
    write_rate = _priced(rate.cache_write, pin) * factor
    long_rate = _priced(rate.cache_write_long, write_rate / factor if factor else pin) * factor
    cost = (uncached * pin + read * read_rate + write_short * write_rate
            + write_long * long_rate + out * pout) / 1_000_000
    return round(cost, 8)


def list_cost(provider: str, model: str, usage: dict, ts: Any = None) -> float:
    """The list-price cost: provider-reported list cost when present, else the
    cache-aware estimate from canonical usage."""
    usage = usage if isinstance(usage, dict) else {}
    reported = _number(usage.get("list_cost"))
    if reported is not None:
        return round(reported, 8)
    return _computed_list_cost(provider, model, usage, ts)


def annotate_usage(provider: str, model: str, usage: dict, ts: Any = None) -> dict:
    """Attach pricing facts to one canonical usage dict, in place.

    Sets ``list_cost``/``list_reported`` and ``cost``/``cost_reported``/
    ``cost_estimated``. ``cost`` is the provider's actual charge when it
    reported one; otherwise it is the estimated list cost. ``list_cost`` is
    always the list-price value (reported by OpenCode or computed here).
    """
    if not isinstance(usage, dict):
        return usage
    raw_cost = _number(usage.get("cost"))
    raw_list = _number(usage.get("list_cost"))
    computed = _computed_list_cost(provider, model, usage, ts)
    list_val = computed if raw_list is None else raw_list
    cost_val = list_val if raw_cost is None else raw_cost
    usage["list_cost"] = round(list_val, 8)
    usage["list_reported"] = raw_list is not None
    usage["cost"] = round(cost_val, 8)
    usage["cost_reported"] = raw_cost is not None
    usage["cost_estimated"] = raw_cost is None
    usage["rate_source"] = rate_for(provider, model).source
    return usage


def row_cost_details(row: dict) -> dict:
    """List, provider-billed, plan-allowance and effective USD for one ledger
    row. Effective = subscription allowance consumed for Go plans, else the
    provider-reported actual charge, else the list-price estimate."""
    provider, model = str(row.get("provider") or ""), str(row.get("model") or "")
    usage = {"in": row.get("in") or 0, "out": row.get("out") or 0}
    for key in ("cache_read", "cache_write", "cache_write_1h"):
        if row.get(key) is not None:
            usage[key] = row.get(key)
    stored_list = _number(row.get("list_cost_usd"))
    listed = stored_list if stored_list is not None else _computed_list_cost(provider, model, usage, row.get("ts"))
    billed = _number(row.get("cost_usd"))
    allowance = _number(row.get("allowance_usd"))
    source = str(row.get("billing_source") or "")
    if allowance is not None and source in ("go", "go-plus"):
        effective = allowance
    elif billed is not None:
        effective = billed
    else:
        effective = listed
    return {"list": listed, "billed": billed, "allowance": allowance,
            "effective": effective, "billing_source": source,
            "list_reported": stored_list is not None}


def _int_or_none(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return max(int(value), 0)
    except (TypeError, ValueError, OverflowError):
        return None


def _public_row(row: dict) -> dict:
    """Copy only the scalar accounting facts a summary needs from a row."""
    out = {"ts": row.get("ts") or "", "provider": row.get("provider") or "?",
           "model": row.get("model") or "?", "kind": row.get("kind") or ""}
    for key in ("in", "out", "cache_read", "cache_write", "cache_write_1h", "reasoning"):
        value = _int_or_none(row.get(key))
        if value is not None:
            out[key] = value
    return out


def read_ledger(home: Path) -> list[dict]:
    """Read legacy rows plus projected managed attempts.

    ``usage.jsonl`` is never rewritten: it is the permanent historical log.
    Calls made through the managed model client live in
    ``model-attempts.jsonl`` as start/finish events; finished attempts with a
    reported usage project into exactly the row shape below.  An attempt
    without usage is deliberately not projected as zero tokens.
    """
    rows: list[dict] = []
    try:
        with (home / "usage.jsonl").open("r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row, dict):
                    rows.append(row)
    except OSError:
        pass
    try:
        from lingxi.ops.usage_ledger import spend_rows

        rows.extend(spend_rows(home))
    except OSError:
        pass
    return rows


def summarize_rows(rows: list[dict]) -> dict:
    """All-time or filtered ledger summary. Both list price and provider-billed
    facts are kept separate; nothing is counted twice."""
    total_in = total_out = cache_read = cache_write = cache_long = reasoning_sum = 0
    cache_input = 0
    cache_calls = 0
    list_sum = billed_sum = allowance_sum = effective_sum = 0.0
    billed_calls = allowance_calls = 0
    by_day: dict[str, dict] = {}
    by_provider: dict[str, dict] = {}

    def bucket(table: dict, key: str, extra: dict | None = None) -> dict:
        b = table.get(key)
        if b is None:
            b = {**(extra or {"key": key}), "calls": 0, "in": 0, "out": 0,
                 "cache_read": 0, "cache_write": 0, "reasoning": 0,
                 "cost": 0.0, "billed": 0.0, "allowance": 0.0, "effective": 0.0}
            table[key] = b
        return b

    for row in rows:
        r = row if isinstance(row, dict) else {}
        n_in, n_out = _count(r.get("in")), _count(r.get("out"))
        n_read, n_write = _count(r.get("cache_read")), _count(r.get("cache_write"))
        n_long, n_reason = _count(r.get("cache_write_1h")), _count(r.get("reasoning"))
        total_in += n_in
        total_out += n_out
        cache_read += n_read
        cache_write += n_write
        cache_long += n_long
        reasoning_sum += n_reason
        reported_cache = ("cache_read" in r and r.get("cache_read") is not None) or (
            "cache_write" in r and r.get("cache_write") is not None)
        if reported_cache:
            cache_calls += 1
            cache_input += n_in
        details = row_cost_details(r)
        listed, billed, allowance = details["list"], details["billed"], details["allowance"]
        effective = details["effective"]
        list_sum += listed
        effective_sum += effective
        if billed is not None:
            billed_sum += billed
            billed_calls += 1
        if allowance is not None:
            allowance_sum += allowance
            allowance_calls += 1
        day = str(r.get("ts") or "")[:10] or "unknown"
        provider = str(r.get("provider") or "?")
        for b in (bucket(by_day, day, {"date": day}),
                  bucket(by_provider, provider, {"provider": provider})):
            b["calls"] += 1
            b["in"] += n_in
            b["out"] += n_out
            b["cache_read"] += n_read
            b["cache_write"] += n_write
            b["reasoning"] += n_reason
            b["cost"] += listed
            b["billed"] += billed if billed is not None else 0.0
            b["allowance"] += allowance if allowance is not None else 0.0
            b["effective"] += effective

    def rounded(bucket_row: dict) -> dict:
        return {**bucket_row, **{k: round(bucket_row[k], 6)
                                 for k in ("cost", "billed", "allowance", "effective")}}

    days = sorted(by_day.values(), key=lambda b: b["date"], reverse=True)[:30]
    providers = sorted(by_provider.values(), key=lambda b: (-b["cost"], -b["calls"], b["provider"]))
    hit = round(cache_read / cache_input * 100, 1) if cache_calls and cache_input else None
    return {
        "calls": len(rows),
        "total_in": total_in,
        "total_out": total_out,
        "total_tokens": total_in + total_out,
        "total_cache_read": cache_read,
        "total_cache_write": cache_write,
        "total_cache_write_1h": cache_long,
        "total_reasoning": reasoning_sum,
        "cache_reported_calls": cache_calls,
        "cache_input_tokens": cache_input,
        "cache_hit_pct": hit,
        "total_cost": round(list_sum, 6),
        "total_billed": round(billed_sum, 6),
        "billed_calls": billed_calls,
        "total_allowance": round(allowance_sum, 6),
        "allowance_calls": allowance_calls,
        "effective_cost": round(effective_sum, 6),
        "by_day": [rounded(b) for b in days],
        "by_provider": [rounded(b) for b in providers],
    }


def usage_summary(home: Path) -> dict:
    """Read the PERMANENT spend ledger → all-time tokens, cache, and costs.
    Cost is derived from tokens with the cache-aware rate tables; provider
    reported billing facts are preserved separately. Survives demo resets."""
    return summarize_rows(read_ledger(home))
