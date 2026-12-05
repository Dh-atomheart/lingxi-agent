"""Tool registry — the 'Agentic Tools' box on the whiteboard.

A tool is three things: a name+description the model reads, a JSON schema for
its arguments, and a Python function that runs. That's it. (Registry pattern
adapted from launch-agentic-rag's app/agents/tools/registry.py.)
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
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
    """What a tool returns: text for the model, and optionally images.

    Every tool still returns a plain string; this is the richer shape a tool
    that has pictures to show opts into. `as_output` is the one place that
    normalises between them, so nothing downstream has to ask which it got.
    """

    text: str = ""
    images: list[Attachment] = field(default_factory=list)

    def __str__(self) -> str:          # keep old string-shaped code honest
        return self.text

    def __len__(self) -> int:
        return len(self.text)

    def __contains__(self, item) -> bool:
        return item in self.text

    def __eq__(self, other) -> bool:
        if isinstance(other, ToolOutput):
            return (self.text, self.images) == (other.text, other.images)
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


@dataclass
class Tool:
    name: str
    description: str
    input_schema: dict[str, Any]
    # Tools return a string the model observes — or a ToolOutput when they also
    # have an image to show. `execute` normalises both to ToolOutput.
    fn: Callable[..., Any]
    # A long-running tool can opt in to STREAM progress while it works: set
    # wants_notify=True and accept a `_notify(kind, event)` keyword. The loop's
    # observer is passed through, so gateways/traces see inside the tool
    # (delegate_task uses this to relay pi's live events). The underscore keeps
    # it out of the model-facing schema — the model never supplies it.
    wants_notify: bool = False

    def to_api(self) -> dict[str, Any]:
        """The shape the Messages API expects in its `tools=` parameter."""
        return {
            "name": self.name,
            "description": self.description,
            "input_schema": self.input_schema,
        }


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        self._tools[tool.name] = tool

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def schemas(self) -> list[dict[str, Any]]:
        return [t.to_api() for t in self._tools.values()]

    def execute(self, name: str, args: dict[str, Any], notify=None) -> ToolOutput:
        """Run one tool call safely: the model observes errors as text instead
        of crashing the loop (execute_tool_safely pattern)."""
        tool = self._tools.get(name)
        if tool is None:
            return ToolOutput(text=f"Error: unknown tool '{name}'")
        try:
            if tool.wants_notify:
                return as_output(tool.fn(**args, _notify=notify or (lambda kind, ev: None)))
            return as_output(tool.fn(**args))
        except Exception as exc:  # surface, don't crash — the model can retry
            return ToolOutput(text=f"Error running {name}: {exc}")
