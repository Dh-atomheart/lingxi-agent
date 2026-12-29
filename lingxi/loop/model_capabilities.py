"""What a model can actually do in Lingxi's main loop, with honest unknowns.

Catalog metadata is evidence, not decoration: a model known to be non-chat or
unable to call tools must not be offered for the loop. A model the provider
does not describe stays unknown and selectable (with a warning) rather than
being guessed capable or incapable from its name alone.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

# Match whole tokens in common model ids:
# text-embedding-3-large, tts-1, whisper-1, gpt-4o-audio-preview,
# gpt-image-1, dall-e-3, omni-moderation-latest, sora-2, rerank-1.
_NON_CHAT = re.compile(
    r"(?:^|[/_.-])(?:embed(?:ding)?s?|tts|whisper|speech|transcrib(?:e|ing|tion)|"
    r"audio|realtime|image|dall-?e|moderation|rerank(?:ing)?|video|sora)(?:$|[/_.-])",
    re.IGNORECASE,
)
_RESPONSES_ONLY = re.compile(r"^gpt-5\.6(?:$|[-.])", re.IGNORECASE)


def normalize_modalities(raw) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """(coarse modalities, concrete input MIME types).

    Provider catalogs mix names: OpenRouter says "image", while OpenCode Go
    publishes "image/jpeg", "image/png". Both mean the same capability.
    """
    modalities: list[str] = []
    media: list[str] = []
    for item in raw or ():
        if not isinstance(item, str):
            continue
        value = item.strip().lower()
        if not value:
            continue
        if value.startswith("image"):
            kind = "image"
        elif value.startswith("audio"):
            kind = "audio"
        elif value.startswith("video"):
            kind = "video"
        elif value == "text":
            kind = "text"
        elif value == "file" or value.startswith("application/"):
            kind = "file"
        else:
            kind = value.split("/", 1)[0]
        if kind not in modalities:
            modalities.append(kind)
        if "/" in value and value not in media:
            media.append(value)
    return tuple(modalities), tuple(media)


@dataclass(frozen=True)
class ModelCapability:
    """Observed/declared abilities; None means the source did not say."""

    chat: bool | None = None
    tools: bool | None = None
    reasoning: bool | None = None
    reason: str = ""
    source: str = "unknown"          # catalog | known | unknown
    blocked_for_main: bool = False
    context_window: int | None = None
    max_output_tokens: int | None = None
    input_modalities: tuple[str, ...] = ()
    input_media_types: tuple[str, ...] = ()
    field_sources: dict[str, str] = field(default_factory=dict)
    observed_at: str | None = None

    @property
    def supports_images(self) -> bool | None:
        if "image" in self.input_modalities or self.input_media_types:
            return True
        if self.input_modalities:
            return False
        return None

    def block_reason(self, slot: str = "main") -> str:
        """Why this model cannot fill ``slot`` (main/gate), or "" if allowed."""
        if self.chat is False:
            return self.reason or "This is not a chat model."
        if self.tools is False:
            return self.reason or (
                "This model does not support tool calling; Lingxi's loop needs tools.")
        if slot == "main" and self.blocked_for_main:
            return self.reason or (
                "This model cannot run the main loop on the current wire protocol.")
        return ""


def classify_model(provider: str, model: str, *, tools: bool | None = None,
                   reasoning: bool | None = None,
                   context_window: int | None = None,
                   max_output_tokens: int | None = None,
                   input_modalities: tuple[str, ...] = (),
                   input_media_types: tuple[str, ...] = (),
                   field_sources: dict[str, str] | None = None,
                   observed_at: str | None = None) -> ModelCapability:
    """Combine provider-declared metadata with only the static rules we know.

    Unknown stays unknown: a model name with none of the known non-chat tokens
    and no provider capability metadata is allowed to be selected after the
    UI warns that it is unverified.
    """
    model = str(model or "").strip()
    provider = str(provider or "").strip().lower()
    context_window = (context_window if isinstance(context_window, int)
                      and not isinstance(context_window, bool) and context_window > 0 else None)
    max_output_tokens = (max_output_tokens if isinstance(max_output_tokens, int)
                         and not isinstance(max_output_tokens, bool) and max_output_tokens > 0 else None)
    input_modalities, media = normalize_modalities(
        (*input_modalities, *input_media_types))
    if not model:
        return ModelCapability()
    if _NON_CHAT.search(model):
        return ModelCapability(
            chat=False, tools=False, reasoning=reasoning,
            reason="This is not a chat model (embedding/audio/image/video/etc.).",
            source="known", blocked_for_main=True, context_window=context_window,
            max_output_tokens=max_output_tokens, input_modalities=input_modalities,
            input_media_types=media, field_sources=dict(field_sources or {}),
            observed_at=observed_at)
    if provider == "openai" and _RESPONSES_ONLY.match(model):
        return ModelCapability(
            chat=True, tools=None, reasoning=True,
            reason=("Requires OpenAI Responses API; the current Chat Completions "
                    "adapter cannot send tool calls for gpt-5.6 models."),
            source="known", blocked_for_main=True, field_sources=dict(field_sources or {}),
            observed_at=observed_at)
    has_catalog = (tools is not None or reasoning is not None
                   or context_window is not None or max_output_tokens is not None
                   or bool(input_modalities))
    blocked = tools is False
    reason = ""
    if blocked:
        reason = ("The provider's catalog says this model does not support tool "
                  "calling; Lingxi's main loop needs tools.")
    return ModelCapability(
        chat=None, tools=tools, reasoning=reasoning, reason=reason,
        source="catalog" if has_catalog else "unknown",
        blocked_for_main=blocked,
        context_window=context_window, max_output_tokens=max_output_tokens,
        input_modalities=input_modalities,
        input_media_types=media, field_sources=dict(field_sources or {}),
        observed_at=observed_at,
    )


def blocking_reason(provider: str, model: str, slot: str = "main",
                    *, tools: bool | None = None,
                    reasoning: bool | None = None) -> str:
    """Convenience for callers that only need the refusal sentence."""
    return classify_model(provider, model, tools=tools, reasoning=reasoning).block_reason(slot)
