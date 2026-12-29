"""Describe what a provider can safely do about prompt caching.

This is a policy object, not an assumption that every chat endpoint caches.
Only providers with an explicit registry capability produce a plan.  A provider
without policy evidence may still cache internally; that is reported as
unknown provider behaviour and is not represented as a controllable cache.
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from hashlib import sha256
from typing import Any

from lingxi.loop import data_policy

_SESSION: ContextVar[str] = ContextVar("lingxi_prompt_cache_session", default="")


@dataclass(frozen=True)
class CachePlan:
    mode: str                 # none | implicit | explicit | unknown
    targets: tuple[str, ...] = ()
    ttl: str | None = None
    key: str | None = None
    reason: str = ""

    def as_dict(self) -> dict:
        return {**asdict(self), "targets": list(self.targets)}


def session_key(session_id: str) -> str:
    """A stable 32-hex prompt-cache key scoped to one conversation."""
    if not session_id:
        return ""
    return sha256(("lingxi:" + session_id).encode("utf-8")).hexdigest()[:32]


def plan_for(provider_name: str, *, session_id: str = "", requested: str = "auto") -> CachePlan:
    """Decide the cache mode without sending any wire markers yet."""
    if requested == "off":
        return CachePlan("none", reason="caller turned cache hints off")
    session_id = session_id or _SESSION.get()
    from lingxi.loop.models import REGISTRY

    row = REGISTRY.get(provider_name)
    declared = row.get("prompt_cache") if isinstance(row, dict) else None
    declared = declared if declared in ("implicit", "explicit") else "unknown"
    if declared == "explicit":
        if not data_policy.may_cache_explicitly(provider_name):
            return CachePlan("none", reason="provider data policy does not approve explicit cache storage")
        return CachePlan("explicit", ("tools", "system", "message_tail"),
                         ttl="short", key=session_key(session_id) or None,
                         reason="provider supports explicit cache breakpoints")
    if declared == "implicit":
        return CachePlan("implicit", key=session_key(session_id) or None,
                         reason="provider controls automatic prefix caching")
    return CachePlan("unknown", reason="provider cache behaviour is not verified")


@contextmanager
def session_scope(session_id: str):
    """Expose the current conversation id to request builders."""
    token = _SESSION.set(str(session_id or ""))
    try:
        yield
    finally:
        _SESSION.reset(token)


def apply_request_hints(request: dict[str, Any], provider_name: str) -> dict[str, Any]:
    """Apply only the wire hints implemented for this provider.

    OpenAI Chat Completions accepts a request-level cache key; Gemini and
    DeepSeek use provider-controlled prefix caching and must not receive this
    OpenAI-only field.
    """
    hinted = apply_anthropic_hints(request, provider_name)
    if provider_name != "openai":
        return hinted
    plan = plan_for(provider_name)
    if plan.mode != "implicit" or not plan.key or "prompt_cache_key" in hinted:
        return hinted
    return {**hinted, "prompt_cache_key": plan.key}


def apply_anthropic_hints(request: dict[str, Any], provider_name: str) -> dict[str, Any]:
    """Place one cache breakpoint on the last tool, the stable prefix we know.

    The current system prompt still contains a minute clock and per-turn
    memory, so marking the whole system/message tail would pay a cache write
    for a prefix that is about to change.  Tool declarations are the one
    stable block today.  The input dict is not mutated; adapters may still
    send their own explicit markers later when context epochs exist.
    """
    plan = plan_for(provider_name)
    if plan.mode != "explicit" or "tools" not in plan.targets:
        return request
    tools = request.get("tools")
    if not isinstance(tools, list) or not tools:
        return request
    last = tools[-1]
    if not isinstance(last, dict) or "cache_control" in last:
        return request
    copied = dict(last)
    copied["cache_control"] = {"type": "ephemeral"}
    return {**request, "tools": [*tools[:-1], copied]}
