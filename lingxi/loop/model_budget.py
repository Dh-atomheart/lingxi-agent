"""Pre-dispatch ceilings for one assistant turn.

The check is deliberately conservative and opt-in: setting
``LINGXI_TURN_BUDGET_USD`` makes a call refuse when the maximum known cost of
the next request could cross the ceiling.  Unpriced or unsettled earlier
attempts block another call under a budget because their contribution cannot
be proved.  Without the setting, this module adds no cost behaviour.
"""

from __future__ import annotations

import json
import math
import os
from typing import Any

from lingxi.ops import usage_ledger


class BudgetExceeded(RuntimeError):
    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.user_message = message


class ContextWindowExceeded(BudgetExceeded):
    """Estimated prompt + reserved output cannot fit the model's known window."""


def limit_usd() -> float | None:
    raw = os.getenv("LINGXI_TURN_BUDGET_USD", "").strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if math.isfinite(value) and value > 0 else None


def estimate_prompt_tokens(request: dict) -> int:
    """A deliberately pessimistic local estimate, not a tokenizer claim.

    Actual provider-reported usage remains the billing source.  This estimate
    only decides whether trying a request could cross a user-set ceiling.
    Non-ASCII text is charged one token per code point; ASCII text three
    characters per token, which leaves margin for JSON, code and punctuation.
    Image payloads are over-counted (safe for a ceiling) rather than treated
    as their encoded length in a pricing claim.
    """
    body = {k: v for k, v in request.items()
            if k in ("system", "messages", "tools", "tool_choice")}
    text = json.dumps(body, ensure_ascii=False, default=str)
    ascii_chars = sum(1 for c in text if ord(c) < 128)
    other = len(text) - ascii_chars
    return 128 + math.ceil(ascii_chars / 3) + other


def _spent_usd(home, turn_id: str) -> tuple[float, bool]:
    """Known effective spend this turn, and whether every part is known."""
    from lingxi.ops import pricing

    local = [a for a in usage_ledger.read_attempts(home) if a.get("turn_id") == turn_id]
    spent = 0.0
    known = True
    for a in local:
        if not a.get("finished") or not isinstance(a.get("usage"), dict):
            known = False
            continue
        usage = a["usage"]
        billed = usage.get("cost")
        allowance = usage.get("allowance")
        source = usage.get("billing_source")
        if allowance is not None and source in ("go", "go-plus"):
            spent += float(allowance)
            continue
        if billed is not None:
            spent += float(billed)
            continue
        quote = pricing.cost_quote(a.get("provider") or "", a.get("response_model")
                                   or a.get("model") or "", usage)
        if quote is None:
            known = False
        else:
            spent += float(quote["amount"])
    return spent, known


def check_before_request(home, *, provider: str, model: str, request: dict[str, Any]) -> None:
    """Raise BudgetExceeded before dispatch when the configured ceiling is at risk."""
    limit = limit_usd()
    if limit is None or not usage_ledger.current_turn_id():
        return
    from lingxi.ops import pricing

    spent, known = _spent_usd(home, usage_ledger.current_turn_id())
    if not known:
        raise BudgetExceeded(
            "This turn has an unpriced or unsettled model call; a new call "
            "could exceed LINGXI_TURN_BUDGET_USD. Resolve the cost or raise the budget.")
    max_tokens = request.get("max_tokens")
    if not isinstance(max_tokens, int) or isinstance(max_tokens, bool) or max_tokens <= 0:
        raise BudgetExceeded(
            "Cannot enforce LINGXI_TURN_BUDGET_USD without a positive max_tokens.")
    quote = pricing.cost_quote(
        provider, model, {"in": estimate_prompt_tokens(request), "out": max_tokens})
    if quote is None:
        raise BudgetExceeded(
            "No complete price quote for this model, so LINGXI_TURN_BUDGET_USD "
            "cannot be enforced before sending.")
    if spent + quote["amount"] > limit:
        raise BudgetExceeded(
            f"This call could raise the turn to ${spent + quote['amount']:.6f}, "
            f"above the ${limit:.4f} turn budget. Lower max_tokens or raise the budget.")


def check_context_window(*, provider: str, model: str, request: dict[str, Any],
                         home=None) -> None:
    """Refuse a request whose prompt and output reserve cannot fit.

    This only fires when the model catalog declares a positive window.  An
    unknown window is not guessed, and actual provider-reported usage remains
    the billing source.  Text is charged pessimistically; an image is reserved
    at a fixed number of tokens rather than for its base64 length.  The loop
    uses this same estimator to build its projection.
    """
    from lingxi.ops import pricing

    window = pricing.context_window_for(model, provider)
    if home is not None:
        try:
            from lingxi.ops.catalog import profile_for

            declared = profile_for(provider, model, home=home).context_window
            if isinstance(declared, int) and not isinstance(declared, bool) and declared > 0:
                window = declared
        except Exception:
            pass
    if not isinstance(window, int) or window <= 0:
        return
    max_tokens = request.get("max_tokens")
    harmless_output = (max_tokens if isinstance(max_tokens, int)
                       and not isinstance(max_tokens, bool) and max_tokens > 0 else 0)
    from lingxi.loop.context_window import estimate_context_tokens

    estimated = estimate_context_tokens(
        request.get("system") if isinstance(request.get("system"), str) else "",
        request.get("messages") if isinstance(request.get("messages"), list) else [],
        request.get("tools") if isinstance(request.get("tools"), list) else [])
    estimated += harmless_output
    if estimated > window:
        raise ContextWindowExceeded(
            f"Estimated prompt plus reserved output is {estimated} tokens, "
            f"above the known {window}-token window for {provider}:{model}. "
            "Shorten the context or lower max_tokens.")
