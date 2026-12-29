"""Old tool results, cut once the model has read them.

The loop re-sends the whole conversation on every call, so a large tool
result rides along on every iteration after the one that produced it. On
2026-10-05 one treg research turn made 8 calls in 8 iterations (Reddit and X
searches, YouTube comments) and sent 626.5k tokens in for 8.4k out: the model
cost $1.334 and treg $0.007. Most of those tokens were search and comment JSON
the model had already read.

`shrink_seen` is a `trim` step for run_loop (lingxi/loop/agent.py). Before each
call after the first, every tool result except the newest message's is one
the model has already read; a result longer than LONG_CHARS keeps its first
KEEP_CHARS characters and a note saying how long it was. The newest results
are never touched: the model has not read them yet. The trace keeps every
output whole (lingxi/ops/tracing.py), so nothing is lost to the person.

Results older than the latest iteration are the only ones cut, so a provider
that caches a prompt's prefix loses at most the part after the result cut in
this call, and each result is cut once: a cut result is shorter than
LONG_CHARS and is never cut again.
"""

from __future__ import annotations

import json
from collections.abc import Callable

# A result this long or shorter is left whole: a calendar answer or a memory
# fact costs less than the note that would replace it.
LONG_CHARS = 4000
# What a cut result keeps: its opening, which for search JSON holds the first
# few hits and their fields.
KEEP_CHARS = 2000
NOTE = ("\n\n[Cut from {total:,} characters after you read it. The whole output is in "
        "this turn's trace. Results you have read are cut before each later call, so "
        "write down what you need from a result before you call the next tool.]")

Trim = Callable[..., None]


def shrink_seen(messages: list[dict], report: list[dict] | None = None, *,
                long_chars: int = LONG_CHARS, keep_chars: int = KEEP_CHARS) -> None:
    """Cut each long tool result the model has already read, in place.
    When `report` is provided, append an explicit trim record for each cut."""
    for message in messages[:-1]:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_result":
                continue
            text = block.get("content")
            if isinstance(text, str) and len(text) > long_chars:
                before = len(text)
                block["content"] = text[:keep_chars] + NOTE.format(total=before)
                if report is not None:
                    report.append({
                        "reason": "shrink_seen",
                        "call_id": str(block.get("tool_use_id") or ""),
                        "iteration": None,
                        "before_chars": before,
                        "after_chars": len(block["content"]),
                        "saved_chars": before - len(block["content"]),
                        "target": "messages",
                    })
            elif isinstance(text, list):
                # A result with images is a list of blocks: text + base64.
                # Trimming only strings left the whole page and every old
                # screenshot in the prompt for every later iteration.
                before_text = json.dumps(text, ensure_ascii=False, default=str)
                changed = False
                for part in text:
                    if not isinstance(part, dict):
                        continue
                    if part.get("type") == "text":
                        body = part.get("text")
                        if isinstance(body, str) and len(body) > long_chars:
                            part["text"] = body[:keep_chars] + NOTE.format(total=len(body))
                            changed = True
                    elif part.get("type") == "image":
                        part.clear()
                        part.update({"type": "text",
                                     "text": "[an image from an earlier tool result was omitted]"})
                        changed = True
                if changed:
                    after_text = json.dumps(text, ensure_ascii=False, default=str)
                    if report is not None:
                        report.append({
                            "reason": "shrink_seen",
                            "call_id": str(block.get("tool_use_id") or ""),
                            "iteration": None,
                            "before_chars": len(before_text),
                            "after_chars": len(after_text),
                            "saved_chars": max(0, len(before_text) - len(after_text)),
                            "target": "messages",
                        })


def chain(*steps: Trim) -> Trim:
    """One `trim` that runs `steps` in order. app.py runs reports.shrink_read
    first, so an earlier report becomes its digest rather than its first
    KEEP_CHARS characters."""
    def run(messages: list[dict], report: list[dict] | None = None) -> None:
        for step in steps:
            try:
                step(messages, report=report)
            except TypeError as exc:
                # A caller's old single-argument step still trims; it just
                # cannot report what it cut.
                if "report" not in str(exc):
                    raise
                step(messages)
    return run


def bounded(long_chars: int, keep_chars: int) -> Trim:
    """A shrink_seen step with model-plan budgets instead of module defaults."""
    long_chars = max(1, int(long_chars))
    keep_chars = max(1, min(int(keep_chars), long_chars))

    def run(messages: list[dict], report: list[dict] | None = None) -> None:
        shrink_seen(messages, report, long_chars=long_chars, keep_chars=keep_chars)

    return run
