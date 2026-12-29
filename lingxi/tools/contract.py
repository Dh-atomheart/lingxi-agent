"""The tool contract: declarations, execution context, and results.

`Tool` is the model-facing declaration plus the callable that runs it.
`ToolContext` is the per-call capability handed to a handler. `ToolOutput`
is what a handler returns, before the registry normalises it into the
single tool_result the model sees.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class Attachment:
    """Bytes a tool produced that are worth SHOWING — a screenshot, a chart.

    Kept as raw bytes plus a media type rather than a path: the loop has to put
    them into the model's message as base64, and a gateway has to upload them.
    A path would work for neither.
    """

    data: bytes
    media_type: str = "image/png"
    name: str = ""

    @property
    def size(self) -> int:
        return len(self.data)


@dataclass
class ToolOutput:
    """What a tool returns: model text, optional images, and its own verdict.

    `text` is what the model reads. `images` are shown to a vision model and
    to a gateway. `ok`/`error` are the tool's verdict; `None` means a legacy
    string tool did not say (the old text fallback still applies only to
    those). `error_code` is a stable kind for UI/tests, `details` is for UI
    and audit and is never sent to the model.
    """

    text: str = ""
    images: list[Attachment] = field(default_factory=list)
    ok: bool | None = None
    error: str | None = None
    error_code: str | None = None
    retryable: bool = False
    outcome_unknown: bool = False
    details: dict = field(default_factory=dict)

    def __str__(self) -> str:          # keep old string-shaped code honest
        return self.text

    def __len__(self) -> int:
        return len(self.text)

    def __contains__(self, item) -> bool:
        return item in self.text

    def __eq__(self, other) -> bool:
        if isinstance(other, ToolOutput):
            return (self.text, self.images, self.ok, self.error, self.error_code,
                    self.retryable, self.outcome_unknown, self.details) == (
                        other.text, other.images, other.ok, other.error, other.error_code,
                        other.retryable, other.outcome_unknown, other.details)
        if isinstance(other, str):
            return self.text == other
        return NotImplemented

    def __getattr__(self, name):
        """Anything a string can do, the text can do.

        Tools used to return `str`; a screen of older code (and older tests)
        still calls .strip(), .split(), .startswith() on what a tool returned.
        Delegating means those keep working, and `images` is simply one more
        thing the caller may look at.
        """
        if name.startswith("__") or name in {"images", "text"}:
            raise AttributeError(name)
        return getattr(self.text, name)


def as_output(value: Any) -> ToolOutput:
    if isinstance(value, ToolOutput):
        return value
    if value is None:
        return ToolOutput(text="")
    return ToolOutput(text=str(value))


def succeeded(text: str = "", *, images: list[Attachment] | None = None,
              details: dict | None = None) -> ToolOutput:
    """A result whose tool already knows the call succeeded."""
    return ToolOutput(text=text, images=list(images or []), ok=True,
                      details=dict(details or {}))


def failed(text: str, *, error: str | None = None,
           images: list[Attachment] | None = None, error_code: str | None = None,
           retryable: bool = False, outcome_unknown: bool = False,
           details: dict | None = None) -> ToolOutput:
    """A result whose tool already knows the call failed.

    `text` is what the model reads; `error` is the short detail recorded for
    people and traces (it defaults to the same text)."""
    return ToolOutput(text=text, images=list(images or []), ok=False,
                      error=error if error is not None else text,
                      error_code=error_code, retryable=retryable,
                      outcome_unknown=outcome_unknown,
                      details=dict(details or {}))


@dataclass
class Tool:
    name: str
    description: str
    input_schema: dict[str, Any]
    fn: Callable[..., Any]
    # Legacy progress hook: the function accepts `_notify(kind, event)`.
    wants_notify: bool = False
    # New-style handlers accept `(args: dict, ctx: ToolContext)`.
    wants_context: bool = False
    group: str = "core"
    exposure: str = "direct"             # direct | deferred | hidden
    aliases: tuple[str, ...] = ()
    read_only: bool | Callable[[dict], bool] = False
    destructive: bool | Callable[[dict], bool] = False
    concurrency_safe: bool | Callable[[dict], bool] = False
    open_world: bool = False
    timeout_s: float | None = None
    max_result_chars: int | None = None
    validate: Callable[[dict, ToolContext], str | None] | None = None
    guidance: str = ""
    summarize: Callable[[dict], str] | None = None
    validate_args: bool = True

    def to_api(self) -> dict[str, Any]:
        """The shape the Messages API expects in its `tools=` parameter."""
        return {
            "name": self.name,
            "description": self.description,
            "input_schema": self.input_schema,
        }


def _noop_notify(kind: str, event: dict) -> None:
    return None


@dataclass
class ToolContext:
    """Per-call capabilities. Tools never own a session or a registry."""

    call_id: str = ""
    session_id: str = ""
    turn_id: str = ""
    iteration: int = 0
    home: Path | None = None
    notify: Callable[[str, dict], None] = _noop_notify
    cancel: threading.Event | None = None
    deadline: float | None = None
    activate: Callable[[Iterable[str]], None] | None = None

    @property
    def cancelled(self) -> bool:
        return bool(self.cancel is not None and self.cancel.is_set())
