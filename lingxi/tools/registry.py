"""Tool registry — the single execution boundary for tool calls.

A tool is a declaration the model reads plus a Python handler. The registry
resolves aliases, validates arguments, enforces the gate, catches failures as
tool results, and keeps the visible loadout separate from the full catalog.
"""

from __future__ import annotations

import dataclasses
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any

from lingxi.tools.contract import (
    Attachment,
    Tool,
    ToolContext,
    ToolOutput,
    _noop_notify,
    as_output,
    failed,
    succeeded,
)
from lingxi.tools.schema import validate_arguments

__all__ = [
    "Attachment", "Tool", "ToolContext", "ToolOutput", "ToolRegistry",
    "ToolSnapshot", "as_output", "failed", "succeeded",
]


@dataclass
class _Alias:
    name: str
    target: str
    map_args: Callable[[dict[str, Any]], dict[str, Any]]


@dataclass(frozen=True)
class ToolSnapshot:
    """The declarations and executable tools locked for one model step."""

    tools: dict[str, Tool]
    aliases: dict[str, _Alias]
    declarations: list[dict[str, Any]]

    def has(self, name: str) -> bool:
        if name in self.tools:
            return True
        alias = self.aliases.get(name)
        return alias is not None and alias.target in self.tools


def _flag(value, args: dict[str, Any]) -> bool:
    """Resolve a boolean-or-predicate metadata field, fail-closed."""
    if isinstance(value, bool):
        return value
    if callable(value):
        try:
            return bool(value(args))
        except Exception:
            return False
    return False


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}
        self._aliases: dict[str, _Alias] = {}
        self._active_deferred: set[str] = set()
        # MCP servers publish and withdraw tools from their own event-loop
        # thread. A turn snapshots the registry at its start, so a ready server
        # can add its declarations without half-updating that snapshot.
        self._lock = threading.RLock()
        # build_registry/app set these for calls that do not pass a context.
        self.session_id = ""
        self.home = None

    def register(self, tool: Tool) -> None:
        if not tool.name:
            raise ValueError("a tool needs a non-empty name")
        with self._lock:
            if tool.name in self._tools or tool.name in self._aliases:
                raise ValueError(f"tool name already registered: {tool.name}")
            for alias in tool.aliases:
                if alias in self._tools or alias in self._aliases:
                    raise ValueError(f"tool alias already registered: {alias}")
            self._tools[tool.name] = tool
            for alias in tool.aliases:
                self._aliases[alias] = _Alias(alias, tool.name, lambda args: args)

    def unregister(self, name: str) -> None:
        """Withdraw a dynamically published tool (an MCP server going down)."""
        with self._lock:
            tool = self._tools.pop(name, None)
            if tool is None:
                return
            self._active_deferred.discard(name)
            for alias, entry in list(self._aliases.items()):
                if entry.target == name:
                    self._aliases.pop(alias, None)

    def alias(self, name: str, target: str,
              map_args: Callable[[dict[str, Any]], dict[str, Any]] | None = None) -> None:
        """Register a legacy name. It is executable but never offered to the model."""
        if not name or name == target:
            raise ValueError(f"invalid alias: {name!r} -> {target!r}")
        if name in self._tools or name in self._aliases:
            raise ValueError(f"tool alias already registered: {name}")
        if target not in self._tools:
            raise ValueError(f"alias target is not registered: {target}")
        self._aliases[name] = _Alias(name, target, map_args or (lambda args: args))

    def _alias(self, name: str) -> _Alias | None:
        return self._aliases.get(name)

    def get(self, name: str) -> Tool | None:
        with self._lock:
            tool = self._tools.get(name)
            if tool is not None:
                return tool
            alias = self._aliases.get(name)
            return self._tools.get(alias.target) if alias is not None else None

    def names(self, *, include_hidden: bool = False) -> list[str]:
        with self._lock:
            return [name for name, tool in self._tools.items()
                    if include_hidden or tool.exposure != "hidden"]

    def has_deferred(self) -> bool:
        with self._lock:
            return any(tool.exposure == "deferred" for tool in self._tools.values())

    def activate(self, names: Iterable[str]) -> list[str]:
        """Activate deferred tools for the next model step; returns accepted names."""
        with self._lock:
            accepted: list[str] = []
            for name in names:
                tool = self.get(name)
                if tool is not None and tool.exposure == "deferred":
                    self._active_deferred.add(tool.name)
                    accepted.append(tool.name)
            return accepted

    def begin_turn(self) -> None:
        """Clear short-lived activations at the start of a model turn."""
        with self._lock:
            self._active_deferred.clear()

    def clear_activations(self) -> None:
        with self._lock:
            self._active_deferred.clear()

    def visible_tools(self) -> list[Tool]:
        with self._lock:
            return [tool for tool in self._tools.values()
                    if tool.exposure == "direct"
                    or (tool.exposure == "deferred" and tool.name in self._active_deferred)]

    def schemas(self, snapshot: ToolSnapshot | None = None) -> list[dict[str, Any]]:
        if snapshot is not None:
            return list(snapshot.declarations)
        with self._lock:
            return [tool.to_api() for tool in self.visible_tools()]

    def guidance(self) -> str:
        """Short usage rules of the currently visible tools, in stable order."""
        with self._lock:
            return "".join(tool.guidance for tool in self.visible_tools() if tool.guidance)

    def snapshot(self) -> ToolSnapshot:
        with self._lock:
            tools = {tool.name: tool for tool in self.visible_tools()}
            aliases = {name: alias for name, alias in self._aliases.items()
                       if alias.target in tools}
            declarations = [tool.to_api() for tool in tools.values()]
            return ToolSnapshot(tools=tools, aliases=aliases, declarations=declarations)

    def is_read_only(self, name: str, args: dict[str, Any]) -> bool:
        tool = self.get(name)
        return bool(tool is not None and _flag(tool.read_only, args))

    def is_destructive(self, name: str, args: dict[str, Any]) -> bool:
        tool = self.get(name)
        return bool(tool is not None and _flag(tool.destructive, args))

    def _resolve(self, name: str, args: dict[str, Any],
                 snapshot: ToolSnapshot | None) -> tuple[Tool | None, dict[str, Any], str, str]:
        """(tool, mapped args, canonical name, error text)."""
        alias = self._aliases.get(name)
        canonical = alias.target if alias is not None else name
        if snapshot is not None:
            if not snapshot.has(name):
                return None, args, canonical, f"Tool '{name}' is not available in this step."
            if canonical not in snapshot.tools:
                return None, args, canonical, f"Tool '{name}' is not available in this step."
            tool = snapshot.tools[canonical]
        else:
            tool = self._tools.get(canonical)
        if tool is None:
            return None, args, canonical, f"Error: unknown tool '{name}'"
        mapped = args
        if alias is not None:
            try:
                mapped = alias.map_args(dict(args))
            except Exception as exc:
                return (None, args, canonical,
                        f"Invalid legacy arguments for '{name}': {type(exc).__name__}: {exc}")
            if not isinstance(mapped, dict):
                return None, args, canonical, f"Invalid legacy arguments for '{name}'"
        return tool, mapped, canonical, ""

    def execute(self, name: str, args: dict[str, Any], notify=None, *,
                context: ToolContext | None = None,
                snapshot: ToolSnapshot | None = None) -> ToolOutput:
        """Run one tool call safely.

        Every expected failure — bad arguments, a failed validation, a handler
        exception — becomes a ToolOutput the model can read and correct.
        """
        tool, mapped, _canonical, error = self._resolve(name, args, snapshot)
        if tool is None:
            return failed(error, error=error, error_code="unavailable")
        if not isinstance(mapped, dict):
            text = f"Error running {name}: tool arguments must be a JSON object"
            return failed(text, error=text, error_code="invalid_arguments")

        if tool.validate_args:
            problem = validate_arguments(tool.input_schema, mapped)
            if problem:
                text = f"Invalid arguments for {name}: {problem}"
                return failed(text, error=problem, error_code="invalid_arguments")

        ctx = context or ToolContext(
            session_id=self.session_id,
            home=self.home,
            notify=notify or _noop_notify,
        )
        if context is None and notify is not None:
            ctx.notify = notify
        if ctx.cancelled:
            text = f"Tool '{name}' was cancelled before it ran."
            return failed(text, error=text, error_code="cancelled")
        if tool.validate is not None:
            try:
                problem = tool.validate(mapped, ctx)
            except Exception as exc:
                text = f"Invalid arguments for {name}: {type(exc).__name__}: {exc}"
                return failed(text, error=text, error_code="invalid_arguments")
            if problem:
                text = f"Invalid arguments for {name}: {problem}"
                return failed(text, error=problem, error_code="invalid_arguments")

        reserved = ("_notify", "ctx") if tool.wants_context else ("_notify",)
        if tool.wants_notify or tool.wants_context:
            for key in reserved:
                if key in mapped:
                    text = f"Error running {name}: '{key}' is reserved for the runtime"
                    return failed(text, error=text, error_code="invalid_arguments")
        try:
            if tool.wants_context:
                result = tool.fn(mapped, ctx)
            elif tool.wants_notify:
                result = tool.fn(**mapped, _notify=ctx.notify or _noop_notify)
            else:
                result = tool.fn(**mapped)
            return as_output(result)
        except Exception as exc:  # surface, don't crash — the model can retry
            # An exception can echo a credential (a bad request URL, an env
            # value, a provider message). Redact before it reaches the model
            # or the transcript, exactly as model-call errors already are.
            try:
                from lingxi.ops.redaction import redact

                detail = redact(str(exc))
            except Exception:
                detail = str(exc)
            text = f"Error running {name}: {detail}"
            return failed(text, error=text, error_code="internal")


def tool_with_risk(tool: Tool, **changes) -> Tool:
    """Copy a Tool with metadata changes (small helper used by catalog builders)."""
    return dataclasses.replace(tool, **changes)
