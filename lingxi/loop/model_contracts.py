"""Small, SDK-free contracts between model callers and provider adapters.

The loop historically spoke Anthropic's response shape directly.  That made
provider failures, token accounting, and token budgets properties of whatever
SDK happened to return.  These types give those facts one vocabulary without
adding a model framework: adapters may still use the official SDKs, while the
runtime records what happened and decides what may happen next.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class ErrorInfo:
    """A provider error in the terms a caller can act on."""

    kind: str
    retryable: bool
    status: int | None = None


def _status(exc: BaseException) -> int | None:
    for name in ("status_code", "status"):
        value = getattr(exc, name, None)
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


def classify_error(exc: BaseException) -> ErrorInfo:
    """Map SDK-specific exceptions to one small set of failure categories.

    This deliberately does not guess from arbitrary prose.  It uses a status
    when the transport supplied one, then the exception type, and only then a
    few stable, provider-published error codes.  Unknown errors are not
    retryable by default: an unknown failure may already have produced a
    charge or side effect.
    """
    status = _status(exc)
    text = str(getattr(exc, "message", "") or exc)
    low = text.lower()
    if status in (401, 403):
        return ErrorInfo("auth", False, status)
    if status == 402:
        return ErrorInfo("quota", False, status)
    if status == 404:
        return ErrorInfo("model_not_found", False, status)
    if status == 408:
        return ErrorInfo("timeout", True, status)
    if status == 413:
        return ErrorInfo("context_length", False, status)
    if status == 429:
        if any(mark in low for mark in
               ("insufficient_quota", "quota exceeded", "usage limit", "out of budget",
                "billing")):
            return ErrorInfo("quota", False, status)
        return ErrorInfo("rate_limit", True, status)
    if status in (400, 422):
        if any(mark in low for mark in
               ("context length", "context_length", "maximum context", "too many tokens",
                "context window", "prompt is too long", "input is too long")):
            return ErrorInfo("context_length", False, status)
        return ErrorInfo("invalid_request", False, status)
    if status is not None and 500 <= status:
        return ErrorInfo("upstream", True, status)
    name = type(exc).__name__.lower()
    if "timeout" in name or isinstance(exc, TimeoutError):
        return ErrorInfo("timeout", True, status)
    # InterruptedError subclasses OSError but represents a caller's stop, not
    # a network failure.  Never retry a cancellation as a transport fault.
    if isinstance(exc, InterruptedError):
        return ErrorInfo("cancelled", False, status)
    if isinstance(exc, (ConnectionError, OSError)):
        return ErrorInfo("transport", True, status)
    # httpx raises RemoteProtocolError when the peer drops a chunked response
    # between chunks.  That is a transport close, not a malformed response
    # supplied by the model: retrying is safe while no text was committed (the
    # loop enforces that separately).  Other malformed JSON/protocol errors
    # still fail closed below.
    if ("remoteprotocol" in name or "apiconnection" in name
            or "connecterror" in name or "networkerror" in name
            or "transporterror" in name or "readerror" in name
            or "writeerror" in name or "closeerror" in name
            or "incompletestream" in name
            or "incomplete chunked read" in low or (
            "peer closed connection" in low and "complete message body" in low)):
        return ErrorInfo("transport", True, status)
    if "cancel" in name or "abort" in name:
        return ErrorInfo("cancelled", False, status)
    if "protocol" in name or "jsondecode" in name:
        return ErrorInfo("protocol", False, status)
    if status is not None and 400 <= status < 500:
        return ErrorInfo("invalid_request", False, status)
    return ErrorInfo("unknown", False, status)


def response_identity(response: Any) -> tuple[str | None, str | None]:
    """(provider response id, concrete response model), when the wire reports them."""
    ident = getattr(response, "id", None)
    model = getattr(response, "model", None)
    return (str(ident) if ident else None, str(model) if model else None)
