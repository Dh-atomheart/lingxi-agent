"""The one bounded retry policy for model calls.

The wrapper records attempts, this module decides whether another dispatch is
allowed and how long it should wait.  Neither retry nor backoff belongs in a
provider SDK or in two layers at once.
"""

from __future__ import annotations

import os
import random
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

MAX_RETRY_WAIT = 30.0
BASE_RETRY_WAIT = 1.0
# Long agent turns use many sequential provider calls.  Three fast retries
# exhaust in about a second, which is shorter than a normal network blip; five
# attempts with 1/2/4/8s backoff ride out that class of outage while remaining
# strictly finite and bounded.
DEFAULT_MAX_ATTEMPTS = 5
_CALLER_OWNS_RETRIES: ContextVar[bool] = ContextVar(
    "lingxi_caller_owns_model_retries", default=False)


class ModelRecoveryFailed(RuntimeError):
    """The finite recovery budget was spent, with a person-readable reason."""

    def __init__(self, message: str, *, attempts: int, waited: float,
                 kind: str = "") -> None:
        super().__init__(message)
        self.user_message = message
        self.attempts = attempts
        self.waited = waited
        self.kind = kind


@dataclass(frozen=True)
class RetryDecision:
    wait: float | None
    source: str
    server_seconds: float | None = None


def max_attempts() -> int:
    """Total actual dispatches for one logical model decision."""
    try:
        return max(1, int(os.getenv("LINGXI_LLM_MAX_ATTEMPTS",
                                    str(DEFAULT_MAX_ATTEMPTS))))
    except ValueError:
        return DEFAULT_MAX_ATTEMPTS


def retry_after_seconds(exc: BaseException) -> float | None:
    """Read Retry-After as seconds or an HTTP date, without trusting it."""
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    try:
        raw = headers.get("retry-after") or headers.get("Retry-After")
    except Exception:
        raw = None
    if raw is None:
        return None
    text = str(raw).strip()
    try:
        return max(0.0, float(text))
    except ValueError:
        try:
            at = parsedate_to_datetime(text)
            if at.tzinfo is None:
                at = at.replace(tzinfo=UTC)
            return max(0.0, (at - datetime.now(UTC)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def retry_delay(exc: BaseException, attempts_made: int, *,
                rng=random.random) -> RetryDecision:
    """The wait before the next dispatch, or a stop when the wait is too long."""
    server = retry_after_seconds(exc)
    if server is not None and server > MAX_RETRY_WAIT:
        return RetryDecision(None, "retry_after_too_long", server)
    exponent = max(0, attempts_made - 1)
    ceiling = min(MAX_RETRY_WAIT, BASE_RETRY_WAIT * (2 ** exponent))
    backoff = ceiling * (0.5 + 0.5 * max(0.0, min(1.0, float(rng()))))
    # When the server supplies a delay it is the schedule; when it does not,
    # back off locally.  The server value is never shortened.
    wait = server if server is not None else backoff
    source = "retry_after" if server is not None else "backoff"
    return RetryDecision(min(MAX_RETRY_WAIT, wait), source, server)


def recovery_message(kind: str, *, attempts: int, waited: float,
                     server_seconds: float | None = None) -> str:
    """One plain sentence after the bounded policy has stopped."""
    waited_text = f"{waited:.1f}s"
    if kind == "rate_limit":
        lead = (f"The provider was still rate limited after {attempts} "
                f"attempts (waited {waited_text}).")
    elif kind in {"upstream", "timeout", "transport"}:
        lead = (f"The model provider was still unavailable after {attempts} "
                f"attempts (waited {waited_text}).")
    else:
        lead = (f"The model call failed after {attempts} attempts "
                f"(waited {waited_text}).")
    if kind == "retry_after_too_long" and server_seconds is not None:
        return (f"The provider asked to wait {server_seconds:g}s before retrying, "
                f"longer than the {MAX_RETRY_WAIT:g}s automatic wait limit. "
                "Retry after that time or switch models.")
    return lead + " Retry later or switch models."


@contextmanager
def caller_owns_retries():
    """Tell ManagedClient this caller owns the shared retry budget.

    Without this scope the managed client retains its own finite retry for
    small one-shot callers.  The loop enters the scope so a retry cannot be
    counted and slept twice.
    """
    token = _CALLER_OWNS_RETRIES.set(True)
    try:
        yield
    finally:
        _CALLER_OWNS_RETRIES.reset(token)


def retries_owned_by_caller() -> bool:
    return _CALLER_OWNS_RETRIES.get()


def error_info(exc: BaseException) -> Any:
    """Late import keeps this policy module free of model-provider imports."""
    from lingxi.loop.model_contracts import classify_error

    return classify_error(exc)
