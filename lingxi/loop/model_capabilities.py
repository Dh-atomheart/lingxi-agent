"""What a model can actually do in Lingxi's main loop, with honest unknowns.

Catalog metadata is evidence, not decoration: a model known to be non-chat or
unable to call tools must not be offered for the loop. A model the provider
does not describe stays unknown and selectable (with a warning) rather than
being guessed capable or incapable from its name alone.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# Match whole tokens in common model ids:
# text-embedding-3-large, tts-1, whisper-1, gpt-4o-audio-preview,
# gpt-image-1, dall-e-3, omni-moderation-latest, sora-2, rerank-1.
_NON_CHAT = re.compile(
    r"(?:^|[/_.-])(?:embed(?:ding)?s?|tts|whisper|speech|transcrib(?:e|ing|tion)|"
    r"audio|realtime|image|dall-?e|moderation|rerank(?:ing)?|video|sora)(?:$|[/_.-])",
    re.IGNORECASE,
)
_RESPONSES_ONLY = re.compile(r"^gpt-5\.6(?:$|[-.])", re.IGNORECASE)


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
                   input_modalities: tuple[str, ...] = ()) -> ModelCapability:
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
    input_modalities = tuple(str(item) for item in input_modalities if isinstance(item, str))
    if not model:
        return ModelCapability()
    if _NON_CHAT.search(model):
        return ModelCapability(
            chat=False, tools=False, reasoning=reasoning,
            reason="This is not a chat model (embedding/audio/image/video/etc.).",
            source="known", blocked_for_main=True, context_window=context_window,
            max_output_tokens=max_output_tokens, input_modalities=input_modalities)
    if provider == "openai" and _RESPONSES_ONLY.match(model):
        return ModelCapability(
            chat=True, tools=None, reasoning=True,
            reason=("Requires OpenAI Responses API; the current Chat Completions "
                    "adapter cannot send tool calls for gpt-5.6 models."),
            source="known", blocked_for_main=True)
    has_catalog = tools is not None or reasoning is not None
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
    )


def blocking_reason(provider: str, model: str, slot: str = "main",
                    *, tools: bool | None = None,
                    reasoning: bool | None = None) -> str:
    """Convenience for callers that only need the refusal sentence."""
    return classify_model(provider, model, tools=tools, reasoning=reasoning).block_reason(slot)
