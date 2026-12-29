"""Describe what a provider can safely do about prompt caching.

This is a policy object, not an assumption that every chat endpoint caches.
Only providers with an explicit registry capability produce a plan.  A provider
without policy evidence may still cache internally; that is reported as
unknown provider behaviour and is not represented as a controllable cache.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from hashlib import sha256

from lingxi.loop import data_policy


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
