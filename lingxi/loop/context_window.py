"""The prompt a model sees, fitted to its declared context window.

The conversation in ``messages`` is the turn's record.  It is not the prompt.
A prompt is a projection of that record with a measured size.  This module
builds that projection without mutating the record, then removes or shortens
the least useful parts first.  Every removal names what was lost.

The estimate is local and deliberately conservative.  It is not a provider
tokenizer or a bill.  The same estimator is used by preflight and by the
runtime's window guard, so they cannot disagree about what fits.
"""

from __future__ import annotations

import copy
import json
import math
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from lingxi.loop.model_budget import ContextWindowExceeded

IMAGE_TOKEN_RESERVE = 4_096
MAX_IMAGES_PER_REQUEST = 3
MIN_TEXT_CHARS = 200


@dataclass
class FitResult:
    """One model-ready view and the changes that produced it."""

    messages: list[dict]
    actions: list[dict] = field(default_factory=list)
    estimate_before: int = 0
    estimate_after: int = 0
    budget_tokens: int | None = None

    @property
    def changed(self) -> bool:
        return bool(self.actions)


def _is_image_block(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    kind = value.get("type")
    if not isinstance(kind, str) or kind not in {
            "image", "image_url", "input_image"}:
        return False
    return any(key in value for key in ("source", "image_url", "data"))


def _block_get(block: Any, key: str, default: Any = None) -> Any:
    """Read provider-native blocks and plain message dictionaries alike."""
    if isinstance(block, dict):
        return block.get(key, default)
    return getattr(block, key, default)


def _count_images(value: Any) -> int:
    if _is_image_block(value):
        return 1
    if isinstance(value, dict):
        return sum(_count_images(item) for item in value.values())
    if isinstance(value, list):
        return sum(_count_images(item) for item in value)
    return 0


def _without_image_payloads(value: Any) -> Any:
    """Replace image blocks with size-free markers for text accounting."""
    if _is_image_block(value):
        return {"type": "image", "omitted_for_estimate": True}
    if isinstance(value, dict):
        return {key: _without_image_payloads(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_without_image_payloads(item) for item in value]
    return value


def _text_tokens(text: str) -> int:
    ascii_chars = sum(1 for char in text if ord(char) < 128)
    other = len(text) - ascii_chars
    return math.ceil(ascii_chars / 3) + other


def estimate_context_tokens(system: str, messages: list[dict],
                            tools: list[dict] | None = None, *,
                            image_tokens: int = IMAGE_TOKEN_RESERVE) -> int:
    """Estimate the prompt without charging an image for its base64 length.

    Text is charged pessimistically (three ASCII characters per token, one
    non-ASCII code point per token), plus a fixed request overhead.  Each
    image is reserved at ``image_tokens``.  Provider-reported usage remains
    the billing fact; this value only chooses the local projection.
    """
    safe = {
        "system": system,
        "messages": _without_image_payloads(messages),
        "tools": _without_image_payloads(tools or []),
    }
    text = json.dumps(safe, ensure_ascii=False, default=str)
    return 128 + _text_tokens(text) + _count_images(messages) * max(0, int(image_tokens))


def _action(reason: str, iteration: int | None, before: int, after: int,
            **fields: Any) -> dict:
    record = {
        "reason": reason,
        "iteration": iteration,
        "estimated_tokens_before": before,
        "estimated_tokens_after": after,
        "saved_tokens": max(0, before - after),
        "target": "messages",
    }
    record.update(fields)
    return record


def _replace_with_text(block: dict, text: str) -> None:
    block.clear()
    block.update({"type": "text", "text": text})


def _walk_images(value: Any, found: list[tuple[list, int, dict]]) -> None:
    if isinstance(value, list):
        for index, item in enumerate(value):
            if _is_image_block(item):
                found.append((value, index, item))
            else:
                _walk_images(item, found)
    elif isinstance(value, dict):
        for item in value.values():
            _walk_images(item, found)


def _image_refs(messages: list[dict]) -> list[tuple[list, int, dict]]:
    found: list[tuple[list, int, dict]] = []
    _walk_images(messages, found)
    return found


def _cap_images(view: list[dict], limit: int, plan, iteration: int,
                actions: list[dict]) -> int:
    """Keep the newest images, in place, and measure the saving."""
    refs = _image_refs(view)
    limit = max(0, int(limit))
    if len(refs) <= limit:
        return 0
    before = estimate_context_tokens(system="", messages=view, tools=[],
                                     image_tokens=plan.image_token_reserve)
    omit = len(refs) - limit
    for container, index, _block in refs[:omit]:
        container[index] = {
            "type": "text",
            "text": ("[an image was omitted from this request: only the newest "
                     f"{limit} image(s) are kept to bound the context budget]"),
        }
    after = estimate_context_tokens(system="", messages=view, tools=[],
                                    image_tokens=plan.image_token_reserve)
    actions.append(_action("image_limit", iteration, before, after,
                           omitted_images=omit))
    return omit


def _omit_read_images(view: list[dict], plan, iteration: int,
                      actions: list[dict]) -> None:
    """Every image outside the newest message has already been seen once."""
    if len(view) < 2:
        return
    before = estimate_context_tokens("", view, [],
                                     image_tokens=plan.image_token_reserve)
    omitted = 0
    for message in view[:-1]:
        for container, index, _block in _image_refs([message]):
            container[index] = {
                "type": "text",
                "text": ("[an image from an earlier tool result was omitted; it "
                         "was already shown once and is not resent on this call]"),
            }
            omitted += 1
    if omitted:
        after = estimate_context_tokens("", view, [],
                                        image_tokens=plan.image_token_reserve)
        actions.append(_action("read_image_omit", iteration, before, after,
                               omitted_images=omitted))


def _has_tool_result(message: dict) -> bool:
    content = message.get("content")
    return isinstance(content, list) and any(
        _block_get(block, "type") == "tool_result"
        for block in content)


def _history_unit_ends(messages: list[dict], limit: int) -> list[int]:
    """End offsets of whole prior turns; a tool pair never falls between units."""
    starts = [index for index in range(limit)
              if isinstance(messages[index], dict)
              and messages[index].get("role") == "user"
              and not _has_tool_result(messages[index])]
    bounds = sorted({0, limit, *starts})
    return bounds[1:]


def _tool_results(message: dict) -> list[dict]:
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [block for block in content
            if _block_get(block, "type") == "tool_result"]


def _tool_uses(message: dict) -> list[dict]:
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [block for block in content
            if _block_get(block, "type") == "tool_use"]


def _text_parts(content: Any) -> list[str]:
    if isinstance(content, str):
        return [content]
    if not isinstance(content, list):
        return []
    return [str(_block_get(part, "text") or "") for part in content
            if _block_get(part, "type") == "text"]


def _text_length(content: Any) -> int:
    return sum(len(part) for part in _text_parts(content))


def _clip(text: str, target: int, *, unseen: bool = False,
          total: int | None = None) -> str:
    """Keep the beginning and the tail, where saved-output pointers live."""
    total = total if total is not None else len(text)
    if len(text) <= target:
        return text
    note = (f"\n\n[Trimmed from {total:,} characters; part omitted to fit the "
            "context budget. If a saved-output path was shown, the full result "
            "remains there.]\n\n")
    if target - len(note) < 80:
        note = f"\n...[trimmed from {total:,} characters]...\n"
    room = target - len(note)
    if room <= 0:
        return text[:target]
    head = room * 2 // 3
    tail = room - head
    return text[:head] + note + (text[-tail:] if tail else "")


def _run_trim(view: list[dict], trim: Callable[..., None], iteration: int | None,
              actions: list[dict]) -> None:
    """Run callers' old character trimmer on the projection, never the record."""
    records: list[dict] = []
    before = sum(len(json.dumps(message, ensure_ascii=False, default=str))
                 for message in view)
    try:
        trim(view, report=records)
    except TypeError as exc:
        if "report" not in str(exc):
            raise
        trim(view)
    after = sum(len(json.dumps(message, ensure_ascii=False, default=str))
                for message in view)
    if not records and after < before:
        records.append({"reason": "trim", "before_chars": before, "after_chars": after})
    for record in records:
        record.setdefault("target", "messages")
        if not isinstance(record.get("saved_chars"), int):
            old, new = record.get("before_chars"), record.get("after_chars")
            record["saved_chars"] = (max(0, old - new)
                                     if isinstance(old, int) and isinstance(new, int) else 0)
        if iteration is not None and record.get("iteration") is None:
            record["iteration"] = iteration
        actions.append(record)


def _drop_old_history(view: list[dict], system: str, tools: list[dict], budget: int,
                      plan, current_start: int, iteration: int | None,
                      actions: list[dict]) -> int:
    """Drop the oldest complete prior turns until the prompt fits again."""
    removed = 0
    while estimate_context_tokens(system, view, tools,
                                  image_tokens=plan.image_token_reserve) > budget:
        ends = _history_unit_ends(view, current_start)
        if not ends:
            break
        take = ends[0]
        before = estimate_context_tokens(system, view, tools,
                                         image_tokens=plan.image_token_reserve)
        del view[:take]
        current_start -= take
        removed += take
        after = estimate_context_tokens(system, view, tools,
                                        image_tokens=plan.image_token_reserve)
        actions.append(_action("context_budget", iteration, before, after,
                               removed_messages=take, removed_total=removed,
                               budget_tokens=budget, target="messages"))
    return current_start


def _shrink_old_current_results(view: list[dict], system: str, tools: list[dict],
                                budget: int, plan, current_start: int,
                                iteration: int | None, actions: list[dict]) -> None:
    """Shorten already-read current-turn results before touching the newest one."""
    last_index = len(view) - 1
    for index in range(current_start + 1, last_index):
        if estimate_context_tokens(system, view, tools,
                                   image_tokens=plan.image_token_reserve) <= budget:
            break
        message = view[index]
        if not isinstance(message, dict):
            continue
        for block in _tool_results(message):
            if estimate_context_tokens(system, view, tools,
                                       image_tokens=plan.image_token_reserve) <= budget:
                break
            content = block.get("content")
            current = _text_length(content)
            if current <= MIN_TEXT_CHARS:
                continue
            target = max(MIN_TEXT_CHARS, min(current // 2, plan.trim_keep_chars))
            if target >= current:
                continue
            before = estimate_context_tokens(system, view, tools,
                                             image_tokens=plan.image_token_reserve)
            if isinstance(content, list):
                text = "\n".join(_text_parts(content)).strip()
                block["content"] = _clip(text, target, total=current)
            else:
                block["content"] = _clip(str(content), target, total=current)
            after = estimate_context_tokens(system, view, tools,
                                            image_tokens=plan.image_token_reserve)
            actions.append(_action("current_result_shrink", iteration, before, after,
                                   call_id=str(block.get("tool_use_id") or ""),
                                   before_chars=current,
                                   after_chars=_text_length(block.get("content"))))


def _collapse_pair(assistant: dict, result_message: dict) -> None:
    """Replace one completed tool exchange without leaving an orphan id."""
    calls = []
    for block in _tool_uses(assistant):
        calls.append(str(_block_get(block, "name") or "tool"))
    outcomes = []
    for block in _tool_results(result_message):
        text = "\n".join(_text_parts(block.get("content"))).strip()
        outcomes.append(text[:160])
    original = "\n".join(_text_parts(assistant.get("content"))).strip()
    keep = (" " + original[:120]) if original else ""
    assistant["content"] = [{
        "type": "text",
        "text": ("[Context budget: this earlier assistant turn called "
                 + ", ".join(calls) + " and its raw call/result were removed."
                 + keep + "]"),
    }]
    result_message["content"] = [{
        "type": "text",
        "text": ("[Context budget: earlier tool result omitted; remembered outcome: "
                 + " | ".join(outcomes) + "]"),
    }]


def _collapse_old_exchanges(view: list[dict], system: str, tools: list[dict],
                            budget: int, plan, current_start: int,
                            iteration: int | None, actions: list[dict]) -> None:
    """Collapse old tool pairs only after their plain-text shrink was not enough."""
    index = current_start + 1
    while index + 1 < len(view) - 1:
        if estimate_context_tokens(system, view, tools,
                                   image_tokens=plan.image_token_reserve) <= budget:
            break
        assistant, result_message = view[index], view[index + 1]
        if (isinstance(assistant, dict) and isinstance(result_message, dict)
                and assistant.get("role") == "assistant"
                and result_message.get("role") == "user"
                and _tool_uses(assistant) and _tool_results(result_message)):
            before = estimate_context_tokens(system, view, tools,
                                             image_tokens=plan.image_token_reserve)
            _collapse_pair(assistant, result_message)
            after = estimate_context_tokens(system, view, tools,
                                            image_tokens=plan.image_token_reserve)
            actions.append(_action("current_exchange_collapse", iteration, before, after))
            index += 2
            continue
        index += 1


def _shrink_newest(view: list[dict], system: str, tools: list[dict], budget: int,
                   plan, iteration: int | None, actions: list[dict]) -> None:
    """Last reclaimable tier: shorten or omit what the model has not read yet."""
    if not view:
        return
    message = view[-1]
    if not isinstance(message, dict):
        return
    blocks = _tool_results(message)
    if not blocks:
        return

    # Images are useful, so drop the oldest remaining ones one at a time.
    while estimate_context_tokens(system, view, tools,
                                  image_tokens=plan.image_token_reserve) > budget:
        refs = _image_refs(view)
        if not refs:
            break
        before = estimate_context_tokens(system, view, tools,
                                         image_tokens=plan.image_token_reserve)
        container, index, _block = refs[0]
        container[index] = {
            "type": "text",
            "text": ("[an image in the newest tool result was omitted because this "
                     "model's remaining context budget could not hold it; it was "
                     "not shown to you]"),
        }
        after = estimate_context_tokens(system, view, tools,
                                        image_tokens=plan.image_token_reserve)
        actions.append(_action("image_budget", iteration, before, after))

    while estimate_context_tokens(system, view, tools,
                                  image_tokens=plan.image_token_reserve) > budget:
        changed = False
        for block in blocks:
            content = block.get("content")
            if isinstance(content, list):
                text = "\n".join(_text_parts(content)).strip()
                block["content"] = text
                content = text
            if not isinstance(content, str):
                continue
            current = len(content)
            if current <= MIN_TEXT_CHARS:
                continue
            target = max(MIN_TEXT_CHARS, current // 2)
            before = estimate_context_tokens(system, view, tools,
                                             image_tokens=plan.image_token_reserve)
            block["content"] = _clip(content, target, unseen=True)
            after = estimate_context_tokens(system, view, tools,
                                            image_tokens=plan.image_token_reserve)
            actions.append(_action("unseen_result_shrink", iteration, before, after,
                                   call_id=str(block.get("tool_use_id") or ""),
                                   before_chars=current,
                                   after_chars=_text_length(block.get("content"))))
            changed = True
            if after <= budget:
                return
        if not changed:
            break


def fit_context(messages: list[dict], system: str, tools: list[dict] | None,
                plan, *, current_start: int, iteration: int | None = None,
                budget_tokens: int | None = None, trim: Callable[..., None] | None = None
                ) -> FitResult:
    """Build one bounded model view. The caller's list is never mutated.

    ``budget_tokens`` overrides the plan's normal input budget for reactive
    overflow recovery.  ``current_start`` is the index of the current human
    request; history before it is removable, current-turn work is not.
    """
    view = copy.deepcopy(messages)
    tools = tools or []
    actions: list[dict] = []
    before = estimate_context_tokens(system, view, tools,
                                     image_tokens=plan.image_token_reserve)
    if trim is not None and (iteration or 0) > 1:
        _run_trim(view, trim, iteration, actions)
    _omit_read_images(view, plan, iteration, actions)
    _cap_images(view, plan.max_images, plan, iteration, actions)

    budget = budget_tokens if isinstance(budget_tokens, int) else plan.input_budget_tokens
    if isinstance(budget, bool) or not isinstance(budget, int) or budget <= 0:
        after = estimate_context_tokens(system, view, tools,
                                        image_tokens=plan.image_token_reserve)
        return FitResult(view, actions, before, after, None)

    current_start = max(0, min(current_start, len(view)))
    current_start = _drop_old_history(view, system, tools, budget, plan,
                                      current_start, iteration, actions)
    _shrink_old_current_results(view, system, tools, budget, plan, current_start,
                                iteration, actions)
    _collapse_old_exchanges(view, system, tools, budget, plan, current_start,
                            iteration, actions)
    _shrink_newest(view, system, tools, budget, plan, iteration, actions)
    after = estimate_context_tokens(system, view, tools,
                                    image_tokens=plan.image_token_reserve)
    if after > budget:
        raise ContextWindowExceeded(
            f"Estimated prompt is {after:,} tokens after removing old history, "
            f"shortening old results and omitting images, but this request's "
            f"budget is {budget:,} tokens. The remaining system prompt, tool "
            "schemas and current message are too large; shorten the current "
            "message or choose a model with a larger context window.")
    return FitResult(view, actions, before, after, budget)
