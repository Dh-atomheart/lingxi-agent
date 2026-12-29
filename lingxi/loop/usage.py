"""One token-usage shape across every provider wire.

Providers report prompt caching, reasoning and billing in different places:

* Anthropic Messages: ``input_tokens`` EXCLUDES ``cache_read_input_tokens`` and
  ``cache_creation_input_tokens``; total prompt = the sum of all three.
* OpenAI Chat Completions: ``prompt_tokens`` INCLUDES the cached subset,
  reported as ``prompt_tokens_details.cached_tokens`` (and, where explicit
  caching exists, ``cache_write_tokens``).
* DeepSeek: ``prompt_cache_hit_tokens`` / ``prompt_cache_miss_tokens`` split
  the prompt; ``prompt_tokens`` still includes both.
* OpenCode Console adds an ``opencode.tokens`` breakdown and provider-reported
  ``cost`` / ``list_cost`` / ``allowance`` fields inside the same usage object.

The loop speaks one canonical shape::

    {"in": total prompt tokens, "out": output tokens,
     "cache_read": read-from-cache tokens (subset of in),
     "cache_write": written-to-cache tokens (subset of in),
     "reasoning": reasoning tokens (subset of out)}

Optional keys are present only when the provider reported that measurement, so
an unreported cache is never shown as a real zero. Billing facts, when the
provider supplies them, are carried as ``cost`` (actually charged USD),
``list_cost`` (same usage at list price), ``allowance`` (subscription quota
consumed, in USD) and ``billing_source``. Pricing is attached later by
``lingxi.ops.pricing.annotate_usage``; this module has no pricing dependency.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, Mapping):
        return obj.get(key, default)
    try:
        value = getattr(obj, key)
    except (AttributeError, TypeError):
        extra = getattr(obj, "model_extra", None)
        return extra.get(key, default) if isinstance(extra, Mapping) else default
    return default if value is None else value


def _int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return max(number, 0)


def _float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number) or number < 0:
        return None
    return number


def _looks_openai(usage: Any) -> bool:
    return (_get(usage, "prompt_tokens") is not None
            or _get(usage, "completion_tokens") is not None
            or _get(usage, "prompt_tokens_details") is not None)


def normalize_usage(raw: Any) -> dict:
    """Return the canonical usage dict from any provider response usage.

    Already-normalized objects produced by the OpenAI adapter carry their
    canonical dict under ``_lingxi_usage``; returning a copy prevents callers
    from accidentally summing cache tokens twice.
    """
    if raw is None:
        return {"in": 0, "out": 0}
    cached = _get(raw, "_lingxi_usage")
    if isinstance(cached, Mapping):
        return {key: value for key, value in cached.items() if value is not None}

    openai_wire = _looks_openai(raw)
    if openai_wire:
        total_in = _int(_get(raw, "prompt_tokens"))
        out = _int(_get(raw, "completion_tokens"))
    else:
        raw_in = _int(_get(raw, "input_tokens"))
        out = _int(_get(raw, "output_tokens"))
        total_in = raw_in

    details = (_get(raw, "prompt_tokens_details")
               or _get(raw, "input_tokens_details"))
    out_details = (_get(raw, "completion_tokens_details")
                   or _get(raw, "output_tokens_details"))

    # Standard OpenAI-compatible and Anthropic-shaped cache fields.
    cache_read = _int(_get(details, "cached_tokens"))
    if cache_read is None:
        cache_read = _int(_get(raw, "cached_tokens"))
    if cache_read is None:
        cache_read = _int(_get(raw, "prompt_cache_hit_tokens"))
    if cache_read is None:
        cache_read = _int(_get(raw, "cache_read_input_tokens"))

    cache_write = _int(_get(details, "cache_write_tokens"))
    if cache_write is None:
        cache_write = _int(_get(details, "cache_creation_input_tokens"))
    if cache_write is None:
        cache_write = _int(_get(raw, "cache_creation_input_tokens"))

    cache_write_1h = _int(_get(raw, "cache_write_1h"))
    # Anthropic / Kimi Messages: cache_creation breaks the write down by TTL.
    creation = _get(raw, "cache_creation")
    if cache_write_1h is None:
        cache_write_1h = _int(_get(creation, "ephemeral_1h_input_tokens"))
        if cache_write_1h is None:
            if isinstance(creation, Mapping):
                cache_write_1h = _int(creation.get("1h"))
            else:
                cache_write_1h = _int(_get(creation, "1h"))
    cache_write_5m = _int(_get(creation, "ephemeral_5m_input_tokens"))

    reasoning = _int(_get(out_details, "reasoning_tokens"))
    if reasoning is None:
        reasoning = _int(_get(out_details, "thinking_tokens"))
    if reasoning is None:
        reasoning = _int(_get(raw, "reasoning_tokens"))
    if reasoning is None:
        reasoning = _int(_get(raw, "thinking_tokens"))

    # Anthropic convention: total prompt includes the cached pieces. Only add
    # them when a cache field was actually reported.
    if not openai_wire and total_in is not None and (cache_read is not None or cache_write is not None):
        total_in = total_in + (cache_read or 0) + (cache_write or 0)

    # DeepSeek's older SDKs surface only the hit/miss split; use it when the
    # standard prompt count is absent.
    hit = _int(_get(raw, "prompt_cache_hit_tokens"))
    miss = _int(_get(raw, "prompt_cache_miss_tokens"))
    if hit is not None or miss is not None:
        split_total = (hit or 0) + (miss or 0)
        if total_in in (None, 0) or (split_total > total_in):
            total_in = split_total
        if cache_read is None:
            cache_read = hit

    # OpenCode Console's own breakdown is authoritative for its gateway. It
    # separates uncached input from cache read/write and splits writes by TTL.
    opencode = _get(raw, "opencode")
    oc_tokens = _get(opencode, "tokens")
    if isinstance(oc_tokens, Mapping) or oc_tokens is not None:
        oc_in = _int(_get(oc_tokens, "input"))
        oc_out = _int(_get(oc_tokens, "output"))
        oc_read = _int(_get(oc_tokens, "cache_read"))
        oc_5m = _int(_get(oc_tokens, "cache_write_5m"))
        oc_1h = _int(_get(oc_tokens, "cache_write_1h"))
        if oc_read is not None:
            cache_read = oc_read
        if oc_5m is not None or oc_1h is not None:
            cache_write_5m = oc_5m
            cache_write_1h = oc_1h
            cache_write = (oc_5m or 0) + (oc_1h or 0)
        if oc_out is not None:
            out = oc_out
        if oc_in is not None and (oc_read is not None or oc_5m is not None or oc_1h is not None):
            total_in = oc_in + (oc_read or 0) + (oc_5m or 0) + (oc_1h or 0)
        oc_reasoning = _int(_get(oc_tokens, "reasoning"))
        if oc_reasoning is not None:
            reasoning = oc_reasoning

    usage: dict[str, Any] = {"in": total_in or 0, "out": out or 0}
    if cache_read is not None:
        usage["cache_read"] = cache_read
    if cache_write is not None:
        usage["cache_write"] = cache_write
    if cache_write_5m is not None:
        usage["cache_write_5m"] = cache_write_5m
    if cache_write_1h is not None:
        usage["cache_write_1h"] = cache_write_1h
    if reasoning is not None:
        usage["reasoning"] = reasoning

    cost = _float(_get(raw, "cost"))
    if cost is not None:
        usage["cost"] = cost
    list_cost = _float(_get(opencode, "list_cost"))
    if list_cost is None:
        list_cost = _float(_get(raw, "list_cost"))
    if list_cost is not None:
        usage["list_cost"] = list_cost
    allowance = _float(_get(opencode, "allowance"))
    if allowance is not None:
        usage["allowance"] = allowance
    source = _get(opencode, "billing_source")
    if isinstance(source, str) and source:
        usage["billing_source"] = source
    return usage


@dataclass(frozen=True)
class UsageInspection:
    """What is wrong with a provider's usage report, and can it price?

    ``blocking`` means a number the cost formula actually depends on is
    unusable.  ``warnings`` means a breakdown is inconsistent while the
    billable totals are still usable (for example reasoning > output by two
    tokens, observed from OpenCode Go).  A warning is not permission to invent
    a corrected value; raw fields stay as reported.
    """

    blocking: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()

    @property
    def priceable(self) -> bool:
        return not self.blocking

    @property
    def messages(self) -> list[str]:
        return [*self.blocking, *self.warnings]


def inspect_usage(usage: Any) -> UsageInspection:
    """Classify usage problems by whether pricing actually depends on them."""
    if not isinstance(usage, Mapping):
        return UsageInspection(blocking=("usage is not an object",))
    blocking: list[str] = []
    warnings: list[str] = []
    ints: dict[str, int] = {}
    for key in ("in", "out", "cache_read", "cache_write", "cache_write_5m",
                "cache_write_1h", "reasoning"):
        value = usage.get(key)
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            message = f"{key} is not a non-negative integer"
            # The three total/cache buckets are the cost formula's inputs.
            (warnings if key in ("reasoning", "cache_write_5m") else blocking).append(message)
        else:
            ints[key] = value
    if "in" not in ints or "out" not in ints:
        blocking.append("total input/output tokens are missing")
        return UsageInspection(tuple(blocking), tuple(warnings))
    cached = ints.get("cache_read", 0) + ints.get("cache_write", 0)
    if cached > ints["in"]:
        blocking.append("cache read/write exceeds total input")
    long = ints.get("cache_write_1h", 0)
    if long > ints.get("cache_write", 0):
        blocking.append("1h cache write exceeds total cache write")
    if ints.get("reasoning", 0) > ints["out"]:
        warnings.append("reasoning exceeds output tokens")
    return UsageInspection(tuple(blocking), tuple(warnings))


def usage_problems(usage: Any) -> list[str]:
    """Flat message view kept for callers that only display the issues."""
    return inspect_usage(usage).messages
