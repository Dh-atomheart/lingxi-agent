"""The model-facing shape of a tool result, with one output budget.

Big results are stored under the agent home and the model gets a preview and
the path. Every cut states how much was omitted. Error results are text-only
so a provider never rejects an error tool_result that also carries an image.
"""

from __future__ import annotations

import base64
import re
from datetime import UTC, datetime
from pathlib import Path

from lingxi.tools.contract import Attachment, ToolOutput

MAX_TOOL_RESULT_CHARS = 12_000
PREVIEW_CHARS = 2_000
TAIL_CHARS = 500
_SAFE = re.compile(r"[^A-Za-z0-9_.-]+")


def _safe(value: str, fallback: str) -> str:
    return _SAFE.sub("_", str(value or "")).strip("._")[:80] or fallback


def fit_tool_result(output: ToolOutput, *, home: Path | None, turn_id: str = "",
                    call_id: str = "", limit: int | None = None
                    ) -> tuple[str, str | None, int]:
    """Return (model text, relative output file or None, original chars)."""
    text = output.text
    original = len(text)
    cap = limit or MAX_TOOL_RESULT_CHARS
    if original <= cap:
        return text, None, original

    preview = text[:PREVIEW_CHARS]
    if original > PREVIEW_CHARS + TAIL_CHARS:
        omitted = original - PREVIEW_CHARS - TAIL_CHARS
        preview += (f"\n\n[... {omitted:,} characters omitted ...]\n\n"
                    + text[-TAIL_CHARS:])
    else:
        omitted = original - PREVIEW_CHARS
        preview += f"\n\n[... {omitted:,} characters omitted ...]"

    relative = None
    if home is not None:
        relative = (f"tool-output/{datetime.now(UTC):%Y-%m-%d}/"
                    f"{_safe(turn_id, 'turn')}/{_safe(call_id, 'call')}.txt")
        path = Path(home) / relative
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        except OSError:
            relative = None
    if relative:
        preview += (f"\n\n[Full output: {original:,} characters, saved at "
                    f"{relative}. Read it from the workspace or ask with a narrower request.]")
    else:
        preview += (f"\n\n[Full output was {original:,} characters; it could not be "
                    "saved, so only this preview is available.]")
    return preview, relative, original


def tool_result_block(call_id: str, text: str, images: list[Attachment],
                      *, is_error: bool = False,
                      image_policy: str = "send",
                      supported_image_types: tuple[str, ...] | None = None) -> dict:
    """The tool_result the model reads, bounded by the model's image policy."""
    if is_error:
        if images and "[image omitted" not in text:
            text = f"{text}\n\n[image omitted because the tool failed]"
        return {"type": "tool_result", "tool_use_id": call_id, "content": text,
                "is_error": True}
    if images and image_policy == "placeholder":
        text = (text + "\n\n[image omitted: the selected model does not declare "
                "image input]")
        images = []
    elif images and supported_image_types:
        allowed = {str(item).lower() for item in supported_image_types}
        kept = [image for image in images if image.media_type.lower() in allowed]
        omitted = len(images) - len(kept)
        if omitted:
            text = (text + f"\n\n[{omitted} image(s) omitted: unsupported image "
                    "type for the selected model]")
        images = kept
    if not images:
        return {"type": "tool_result", "tool_use_id": call_id, "content": text}
    blocks: list[dict] = [{"type": "text",
                           "text": text or "(the tool returned an image)"}]
    blocks += [
        {"type": "image",
         "source": {"type": "base64", "media_type": image.media_type,
                    "data": base64.b64encode(image.data).decode()}}
        for image in images
    ]
    return {"type": "tool_result", "tool_use_id": call_id, "content": blocks}
