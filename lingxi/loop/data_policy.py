"""Evidence-based data-handling policy for model endpoints.

Absence is not consent.  A provider row without verified policy facts stays
``unknown``; that does not block a person from choosing the provider for a
call they explicitly request, but it does not enable automatic cross-provider
fallback or explicit prompt-cache storage.  The fields describe published or
configured facts, never a legal conclusion inferred from a country or brand.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True)
class DataPolicy:
    region: str | None = None
    retention: str | None = None
    training: bool | None = None
    zero_data_retention: bool | None = None
    prompt_cache: str | None = None
    auto_fallback: bool | None = None
    source: str = ""
    checked_at: str = ""

    def allows_automatic_fallback(self) -> bool:
        return self.auto_fallback is True

    def allows_explicit_prompt_cache(self) -> bool:
        return self.prompt_cache in ("short", "long", "optional", "provider_default")

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_mapping(cls, value: Any) -> DataPolicy:
        if not isinstance(value, dict):
            return cls()
        cache = value.get("prompt_cache")
        if cache not in (None, "short", "long", "optional", "provider_default", "off", "unknown"):
            cache = None
        return cls(
            region=value.get("region") if isinstance(value.get("region"), str) else None,
            retention=(value.get("retention")
                       if isinstance(value.get("retention"), str) else None),
            training=value.get("training") if isinstance(value.get("training"), bool) else None,
            zero_data_retention=(value.get("zero_data_retention")
                                 if isinstance(value.get("zero_data_retention"), bool) else None),
            prompt_cache=cache,
            auto_fallback=(value.get("auto_fallback")
                           if isinstance(value.get("auto_fallback"), bool) else None),
            source=str(value.get("source") or "")[:300],
            checked_at=str(value.get("checked_at") or "")[:64],
        )


def policy_for(provider_name: str) -> DataPolicy:
    """Policy facts curated on the provider row; unknown by default."""
    from lingxi.loop.models import REGISTRY

    row = REGISTRY.get(provider_name)
    return DataPolicy.from_mapping(row.get("data_policy") if isinstance(row, dict) else None)


def may_cache_explicitly(provider_name: str) -> bool:
    return policy_for(provider_name).allows_explicit_prompt_cache()


def may_auto_fallback(provider_name: str) -> bool:
    return policy_for(provider_name).allows_automatic_fallback()
