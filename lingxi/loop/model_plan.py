"""Turn-time model plan: what this model's capabilities mean for one call."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from lingxi.loop.context_window import IMAGE_TOKEN_RESERVE, MAX_IMAGES_PER_REQUEST
from lingxi.loop.model_capabilities import ModelCapability

LEGACY_TOOL_RESULT_CHARS = 12_000
LEGACY_TRIM_LONG_CHARS = 4_000
LEGACY_TRIM_KEEP_CHARS = 2_000
DEFAULT_IMAGE_TYPES = ("image/png", "image/jpeg", "image/gif", "image/webp")


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


@dataclass(frozen=True)
class ModelPlan:
    provider: str
    model: str
    profile: ModelCapability
    window_tokens: int | None
    window_source: str
    effective_max_tokens: int
    input_budget_tokens: int | None
    tool_result_chars: int
    trim_long_chars: int
    trim_keep_chars: int
    history_turns: int
    image_policy: Literal["send", "placeholder", "unknown_optimistic"]
    supported_image_types: tuple[str, ...]
    adaptive: bool
    image_token_reserve: int = IMAGE_TOKEN_RESERVE
    max_images: int = MAX_IMAGES_PER_REQUEST

    def to_trace(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "model": self.model,
            "context_window": self.window_tokens,
            "window_source": self.window_source,
            "effective_max_tokens": self.effective_max_tokens,
            "input_budget_tokens": self.input_budget_tokens,
            "tool_result_chars": self.tool_result_chars,
            "trim_long_chars": self.trim_long_chars,
            "trim_keep_chars": self.trim_keep_chars,
            "history_turns": self.history_turns,
            "image_policy": self.image_policy,
            "supports_images": self.profile.supports_images,
            "capability_sources": dict(self.profile.field_sources),
            "observed_at": self.profile.observed_at,
            "adaptive": self.adaptive,
            "image_token_reserve": self.image_token_reserve,
            "max_images": self.max_images,
        }


def make_model_plan(profile: ModelCapability, settings, *, provider: str = "",
                    model: str = "") -> ModelPlan:
    """Turn a capability profile and user ceiling into concrete budgets."""
    window = (profile.context_window
              if isinstance(profile.context_window, int)
              and not isinstance(profile.context_window, bool)
              and profile.context_window > 0 else None)
    requested = getattr(settings, "max_tokens", 8192)
    effective = max(1, int(requested) if isinstance(requested, int) else 8192)
    if isinstance(profile.max_output_tokens, int) and profile.max_output_tokens > 0:
        effective = min(effective, profile.max_output_tokens)
    if window is not None:
        effective = min(effective, max(1, window // 4))
    adaptive = bool(getattr(settings, "adaptive_context", True))

    if window is None or not adaptive:
        history = getattr(settings, "history_turns", 12)
        tool_chars = LEGACY_TOOL_RESULT_CHARS
        long_chars = LEGACY_TRIM_LONG_CHARS
        keep_chars = LEGACY_TRIM_KEEP_CHARS
        input_budget = None
        source = "unknown" if window is None else "registry"
    else:
        safety = min(8192, max(512, int(window * 0.03)))
        input_budget = max(1024, window - effective - safety)
        scale = input_budget / 112_000
        base_history = getattr(settings, "history_turns", 12)
        history = _clamp(round(base_history * scale), 2, 200)
        tool_chars = _clamp(round(LEGACY_TOOL_RESULT_CHARS * scale), 3000, 80_000)
        long_chars = _clamp(round(LEGACY_TRIM_LONG_CHARS * scale), 1000, 32_000)
        long_chars = min(long_chars, max(1000, tool_chars // 2))
        keep_chars = _clamp(round(LEGACY_TRIM_KEEP_CHARS * scale), 500, 16_000)
        keep_chars = min(keep_chars, max(500, long_chars // 2))
        source = next((src for field, src in (profile.field_sources or {}).items()
                       if field == "context_window" and src), "catalog")

    images = profile.supports_images
    if images is True:
        policy = "send"
        supported = tuple(t for t in profile.input_media_types
                          if str(t).lower().startswith("image/")) or DEFAULT_IMAGE_TYPES
    elif images is False:
        policy = "placeholder"
        supported = ()
    else:
        policy = "unknown_optimistic"
        supported = tuple(t for t in profile.input_media_types
                          if str(t).lower().startswith("image/")) or DEFAULT_IMAGE_TYPES

    return ModelPlan(
        provider=provider or "",
        model=model or "",
        profile=profile,
        window_tokens=window,
        window_source=source,
        effective_max_tokens=effective,
        input_budget_tokens=input_budget,
        tool_result_chars=tool_chars,
        trim_long_chars=long_chars,
        trim_keep_chars=keep_chars,
        history_turns=history,
        image_policy=policy,
        supported_image_types=supported,
        adaptive=adaptive,
    )


def resolve_model_plan(provider: str, model: str, settings,
                       *, home: Path | None = None) -> ModelPlan:
    from lingxi.ops.catalog import profile_for

    profile = profile_for(provider, model, home=home or getattr(settings, "home", None))
    return make_model_plan(profile, settings, provider=provider, model=model)


def legacy_plan(provider: str = "", model: str = "") -> ModelPlan:
    """The pre-adaptive defaults, used by direct run_loop callers without settings."""
    from lingxi.loop.model_capabilities import classify_model

    return make_model_plan(classify_model(provider, model), _LegacySettings(),
                           provider=provider, model=model)


class _LegacySettings:
    max_tokens = 8192
    history_turns = 12
    adaptive_context = False
