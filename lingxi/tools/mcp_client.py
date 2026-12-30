"""MCP connector — plug any Model Context Protocol server into Lingxi's tools.

Lingxi's loop is synchronous; the MCP SDK is async. The bridge below runs one
asyncio event loop on a daemon thread, holds every server's session on that loop
via a single AsyncExitStack (anyio requires the stack be entered/exited on the
same task), and lets the sync loop call tools via run_coroutine_threadsafe.

Config: LINGXI_HOME/mcp.json — two transports, picked by which key is present.

  stdio: the client launches the server as a local subprocess.
  {"servers": [{"name": "fs", "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
                "env": {}}]}

  Streamable HTTP: the server is already running, somewhere else.
  {"servers": [{"name": "lingxi_memory", "url": "https://host/mcp",
                "auth_env": "LINGXI_MEMORY_API_KEY"}]}

A remote server is authorised one of two ways, and naming both is refused:

  "auth_env": "VAR"   a long-lived key, held in an environment variable
  "oauth": true       the browser flow — no key to issue, none to hand over

`auth_env` names an environment variable, and never holds the credential
itself: mcp.json is a config file people paste into bug reports, and a
bearer token in one is a leaked credential. The variable's value is sent as
`Authorization: Bearer <value>`.

`oauth` signs in through the server's own page on first use and keeps the
result under LINGXI_HOME/mcp-auth/. Nothing has to be issued out of band, which
is what makes a remote server installable by someone who does not know us.
See mcp_oauth.py.

Streamable HTTP is the MCP spec's transport for remote servers. The older
HTTP+SSE transport is deprecated and is deliberately not supported here.

Each server's tools register as `<server>_<tool>` on the ToolRegistry. A server
that fails to connect is skipped with a warning — Lingxi still starts.

A remote server keeps each session in its own memory, so a server that
restarts (a redeploy) forgets every session it had and answers the next call
with HTTP 404 "Session not found". The MCP spec says the client must then
start a new session, and the bridge does: it opens a new session and sends
the call once more (`_acall`).
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import concurrent.futures
import contextvars
import hashlib
import json
import logging
import os
import re
import threading
import time
from collections.abc import Callable
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

from lingxi import __version__
from lingxi.tools.registry import Attachment, Tool, ToolOutput

# The name every server sees in `initialize`. Lingxi Memory labels a write's
# Origin from it (`lingxi` for any name containing "lingxi"); a client that sends
# no name of its own is filed under the SDK's default and shows up as `web`.
CLIENT_NAME = "lingxi-agent"

log = logging.getLogger(__name__)

# The stack of the server task currently opening a transport. A context
# manager entered by that task must be exited by that task; the owner task sets
# this variable, and the transport helpers read it without a shared bridge
# instance stack. The default keeps the old direct `_connect_one` seam usable.
_CONNECT_STACK: contextvars.ContextVar[AsyncExitStack | None] = contextvars.ContextVar(
    "lingxi_mcp_connect_stack", default=None)


@dataclass
class CloseReport:
    """What happened when the bridge tried to release every server."""

    clean: bool = True
    errors: list[str] = field(default_factory=list)
    timed_out: list[str] = field(default_factory=list)
    states: dict[str, str] = field(default_factory=dict)

    def describe(self) -> str:
        if self.clean:
            return "MCP servers closed cleanly."
        parts = []
        if self.timed_out:
            parts.append("timed out: " + ", ".join(self.timed_out))
        parts.extend(self.errors)
        return "MCP shutdown problems: " + "; ".join(parts)


@dataclass
class _Generation:
    number: int
    stack: AsyncExitStack
    session: object
    metas: list[dict]
    tools: list = field(default_factory=list)
    closed: bool = False


def _session_expired(exc: BaseException) -> bool:
    """Whether a failed call means the server no longer knows our session.

    A Streamable HTTP server answers a request for a session it does not hold
    with HTTP 404. The SDK hands that back as an error whose message is the
    server's own, "Session not found", or, when the 404 carries no JSON-RPC
    body, its stand-in "Session terminated". Nothing else is a reason to start
    over: a tool's own error must reach the model as it is.
    """
    text = str(exc).strip().lower()
    # Only an exact transport-level sentence means our session is gone. A tool
    # error that merely mentions "session not found" in a longer explanation
    # must be returned to the model, not replayed against a new session.
    return bool(re.fullmatch(
        r"(?:[a-z_]*error:\s*)?(?:session not found|session terminated)", text))


def _model_safe_name(server: str, tool: str) -> str:
    """`<server>_<tool>`, reduced to what a model provider will accept.

    Tool names reach Anthropic and OpenAI under `^[a-zA-Z0-9_-]{1,64}$`. MCP
    itself places no such limit, and dotted names are a common convention --
    lingxi-memory publishes `memory.remember`, `memory.recall` and four more --
    so a server whose names are perfectly legal MCP produced a request the
    provider rejected, on the first turn, before the model saw anything.

    Only the name the model reads is rewritten. The name sent back to the
    server is the original, so this cannot break dispatch.
    """
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", f"{server}_{tool}")
    if len(safe) <= 64:
        return safe or "tool"
    # Keep the tail: the tool's own name is what disambiguates, and the
    # server prefix is the part a reader can afford to lose.
    return safe[-64:].lstrip("_") or "tool"


def _unique_model_name(base: str, server: str, tool: str, used: set[str]) -> str:
    """A legal, unique model-facing name; collisions get a stable hash suffix."""
    if base and base not in used:
        used.add(base)
        return base
    digest = hashlib.sha1(f"{server}\0{tool}".encode()).hexdigest()[:6]
    suffix = "_" + digest
    stem = (base or "tool")[:64 - len(suffix)].rstrip("_") or "tool"
    name = stem + suffix
    n = 2
    while name in used:
        tail = f"_{digest}{n}"
        name = (base or "tool")[:64 - len(tail)].rstrip("_") + tail
        n += 1
    used.add(name)
    return name


def merge(config_servers: list[dict], plugin_servers: list[dict]) -> tuple[list[dict], list[tuple[str, str]]]:
    """mcp.json's servers, then each plugin server mcp.json does not already
    have (spec 021). A plugin server at a URL mcp.json names is the same
    server, and is left out without a word. A plugin server with an id
    mcp.json names is a different server under a taken name: mcp.json wins,
    and the skipped one is returned so `lingxi plugin list` can say so. Two
    plugins naming one id are resolved the same way: the first one wins."""
    merged: list[dict] = []
    names: set[str] = set()
    for spec in config_servers:
        if not isinstance(spec, dict) or not spec.get("name"):
            continue
        if spec["name"] in names:
            continue  # duplicate id in mcp.json: keep the first, don't double-dispatch
        merged.append(spec)
        names.add(spec["name"])
    urls = {str(s.get("url", "")).rstrip("/") for s in merged if s.get("url")}
    skipped: list[tuple[str, str]] = []
    for spec in plugin_servers:
        url = str(spec.get("url", "")).rstrip("/")
        if url and url in urls:
            continue
        if spec.get("name") in names:
            skipped.append((str(spec.get("plugin", "")), str(spec["name"])))
            continue
        merged.append(spec)
        names.add(spec["name"])
        if url:
            urls.add(url)
    return merged, skipped


def _auth_hint(spec: dict, auth_dir: Path) -> str:
    """What to tell someone whose remote server would not connect.

    The SDK reports a rejected HTTP request as a generic "Server returned an
    error response" with no status on the exception, so a 401 and a 500 are
    indistinguishable by the time we see it. Name what the caller can actually
    check rather than inventing a cause — and name the right thing: an `oauth`
    server has no `auth_env`, so pointing its user at one sends them to a
    setting their config does not contain.
    """
    if spec.get("oauth"):
        return (
            f"  {spec['url']} — sign-in did not complete. Run lingxi again to use a token "
            f"that was saved, or delete {auth_dir} to start over"
        )
    return (
        f"  {spec['url']} — if the server requires auth, check that "
        f"{spec.get('auth_env') or 'auth_env'} holds a current credential"
    )


def _as_attachment(block) -> Attachment | None:
    """An MCP image content block → bytes the loop or a gateway can use.

    A server is free to send anything, so a block we cannot decode becomes one
    more "[non-text content]" rather than an exception in the middle of a turn.
    """
    if getattr(block, "type", "") != "image":
        return None
    raw = getattr(block, "data", None)
    if not raw:
        return None
    media_type = getattr(block, "mimeType", "") or "image/png"
    if media_type not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
        return None
    try:
        data = base64.b64decode(raw, validate=True)
    except (ValueError, TypeError, binascii.Error):
        return None
    if not data:
        return None
    return Attachment(data=data, media_type=media_type)


class _ServerActor:
    """The one task that owns one server's connection generation.

    Entering and leaving an anyio context manager is task-scoped. This actor
    opens every transport/session on its own task, runs calls as child tasks,
    and exits the stack in its `finally`. No caller ever closes another task's
    stack, and a reconnect opens a new generation before retiring the old one.
    """

    def __init__(self, bridge: MCPBridge, spec: dict):
        self.bridge = bridge
        self.spec = spec
        self.name = str(spec["name"])
        self.state = "validating"
        self.detail = ""
        self.generation = 0
        self.current: _Generation | None = None
        self._task: asyncio.Task | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queue: asyncio.Queue | None = None
        self._call_tasks: set[asyncio.Task] = set()
        self._settled_async: asyncio.Future | None = None
        self._finished_async: asyncio.Future | None = None
        self._settled_thread = threading.Event()
        self._closing = False
        self._published: str = ""
        self.errors: list[str] = []

    def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue()
        self._settled_async = self._loop.create_future()
        self._finished_async = self._loop.create_future()
        self._task = asyncio.create_task(self._run(), name=f"mcp:{self.name}")

    async def wait_settled(self) -> bool:
        if self._settled_async is not None:
            return await asyncio.shield(self._settled_async)
        return False

    async def wait_finished(self) -> CloseReport:
        if self._finished_async is None:
            return CloseReport(clean=True, states={self.name: self.state})
        return await asyncio.shield(self._finished_async)

    def request_close(self) -> None:
        # Cancel the owner itself, not a stack operation in a helper task.
        # `_run` catches the cancellation and releases its contexts in place.
        self._closing = True
        if self._task is not None and not self._task.done():
            self._task.cancel()

    def _mark_settled(self, ready: bool) -> None:
        self._settled_thread.set()
        if self._settled_async is not None and not self._settled_async.done():
            self._settled_async.set_result(bool(ready))

    def _transition(self, state: str, detail: str = "") -> None:
        if self.state == state and self.detail == detail:
            return
        self.state, self.detail = state, detail
        self.bridge._notify_state(self.name, state, detail)

    def _publish(self, tools: list) -> None:
        signature = json.dumps(
            [tool.to_api() for tool in tools], sort_keys=True, default=str, ensure_ascii=False)
        if signature == self._published:
            return
        for attempt in range(2):
            try:
                self.bridge._notify_tools(self.name, list(tools))
            except Exception as exc:
                if attempt == 0:
                    continue
                # Do not record this catalogue as delivered. The error is
                # visible, and the next change/retry will publish it again.
                self._record_error(
                    f"{self.name}: tool listener failed: {type(exc).__name__}: {exc}")
                return
            self._published = signature
            return

    def _record_error(self, message: str) -> None:
        self.errors.append(message)
        log.warning(message)

    async def _close_generation(self, generation: _Generation | None) -> list[str]:
        if generation is None or generation.closed:
            return []
        errors = []
        try:
            await generation.stack.aclose()
            generation.closed = True
        except BaseException as exc:
            text = f"{self.name}: connection cleanup failed: {type(exc).__name__}: {exc}"
            errors.append(text)
            self._record_error(text)
        self.bridge._unregister_generation(self.name, generation.session)
        return errors

    async def _open(self) -> _Generation:
        stack = AsyncExitStack()
        timeout = self.bridge._server_timeout(self.spec)
        try:
            # This timeout cancels the owner task itself, never a helper task
            # that entered the stack. The partial stack is unwound below, also
            # in this task.
            async with asyncio.timeout(timeout):
                session, metas = await self.bridge._open_generation(self.spec, stack)
            self.generation += 1
            return _Generation(self.generation, stack, session, metas)
        except BaseException:
            try:
                await stack.aclose()
            except BaseException as cleanup:
                self._record_error(
                    f"{self.name}: cleanup after a failed connect failed: "
                    f"{type(cleanup).__name__}: {cleanup}")
            raise

    def _installed(self, generation: _Generation) -> None:
        self.current = generation
        self.bridge._register_generation(self.name, self.spec, generation)
        generation.tools = self.bridge._build_tools(self.name, generation.metas)
        self._transition("ready")
        self._publish(generation.tools)

    def _failed(self, exc: BaseException, *, had_token: bool) -> None:
        was_timeout = isinstance(exc, TimeoutError)
        state = ("auth_required" if was_timeout and self.spec.get("oauth")
                 else "timed_out" if was_timeout else "failed")
        if was_timeout:
            detail = f"did not connect within {self.bridge._server_timeout(self.spec):g}s"
            print(f"MCP server '{self.name}' timed out: {detail}")
        else:
            detail = str(exc) or type(exc).__name__
            print(f"MCP server '{self.name}' failed to connect: {exc}")
        if self.spec.get("url") and not isinstance(exc, (ValueError, TimeoutError)):
            print(_auth_hint(self.spec, self.bridge.config_path.parent / "mcp-auth"))
        self._publish([])
        self._transition(state, detail)

    async def _initial_connect(self) -> bool:
        had_token = self.bridge._token_exists(self.spec)
        error: BaseException | None = None
        for attempt in (0, 1):
            try:
                generation = await self._open()
            except BaseException as exc:
                if isinstance(exc, asyncio.CancelledError) or self._closing:
                    raise
                error = exc
                # OAuth completes in the browser after the request that
                # triggered it may already have failed. Retry once only when
                # a token appeared that was not there before the attempt.
                if (attempt == 0 and not had_token and self.bridge._token_exists(self.spec)
                        and not self._closing):
                    print(f"  signed in — reconnecting to '{self.name}'")
                    had_token = True
                    continue
                break
            self._installed(generation)
            return True
        if error is not None:
            self._failed(error, had_token=had_token)
        else:
            self._transition("failed", "connection attempt ended without a session")
        return False

    async def _replace_generation(self, failed: _Generation | None,
                                  requester: asyncio.Task | None = None) -> _Generation:
        if failed is not None and self.current is not failed:
            return self.current
        old = self.current
        self._transition("reconnecting")
        # A reconnect is a barrier for concurrent calls on the old transport.
        # Cancel those calls explicitly and wait for their tasks before closing
        # the stack; only the call that noticed the expired session survives
        # to retry on the replacement. The owner task stays the sole stack
        # owner, so every exit still happens where its enter happened.
        others = [task for task in list(self._call_tasks)
                  if task is not requester and not task.done()]
        for task in others:
            task.cancel()
        if others:
            await asyncio.gather(*others, return_exceptions=True)
        # A stack's anyio cancel scopes are ordered on the owner task. Closing
        # the expired generation before opening another keeps that order LIFO;
        # two live generations in one task cannot be retired out of order.
        if old is not None:
            errors = await self._close_generation(old)
            self.current = None
            if errors:
                self._publish([])
                self._transition(
                    "failed", "the old connection could not be cleaned up: "
                    + "; ".join(errors[:2]))
                raise RuntimeError(
                    f"MCP server '{self.name}' reconnect refused: old connection cleanup failed")
        try:
            generation = await self._open()
        except BaseException as exc:
            self._publish([])
            detail = str(exc) or type(exc).__name__
            self._transition("timed_out" if isinstance(exc, TimeoutError) else "failed", detail)
            raise RuntimeError(f"MCP server '{self.name}' reconnect failed: {detail}") from exc
        self._installed(generation)
        return generation

    async def _call_task(self, tool: str, args: dict, deadline: float, timeout: float,
                         future: asyncio.Future) -> None:
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("the call deadline passed before it could run")
            generation = self.current
            if generation is None or self.state != "ready":
                raise RuntimeError(f"MCP server '{self.name}' is not ready ({self.state})")
            try:
                async with asyncio.timeout(remaining):
                    try:
                        result = await generation.session.call_tool(tool, args)
                    except Exception as exc:
                        if not _session_expired(exc):
                            raise
                        generation = await self._request_reconnect(generation)
                        result = await generation.session.call_tool(tool, args)
            except TimeoutError:
                raise TimeoutError(
                    f"MCP call {self.name}_{tool} timed out after "
                    f"{timeout:g}s") from None
            if not future.done():
                future.set_result(result)
        except BaseException as exc:
            if not future.done():
                future.set_exception(exc)

    async def _request_reconnect(self, failed: _Generation) -> _Generation:
        if self._queue is None or self._loop is None:
            raise RuntimeError("the MCP owner task is not running")
        future = self._loop.create_future()
        await self._queue.put((
            "reconnect", failed, future, asyncio.current_task()))
        return await future

    async def _run(self) -> None:
        self._transition("connecting")
        try:
            ready = await self._initial_connect()
            self._mark_settled(ready)
            while not self._closing:
                command = await self._queue.get()
                if command[0] == "call":
                    _, tool, args, deadline, timeout, future = command
                    task = asyncio.create_task(
                        self._call_task(tool, args, deadline, timeout, future),
                        name=f"mcp-call:{self.name}:{tool}")
                    self._call_tasks.add(task)
                    task.add_done_callback(self._call_tasks.discard)
                elif command[0] == "reconnect":
                    _, failed, future, requester = command
                    try:
                        generation = await self._replace_generation(failed, requester)
                    except BaseException as exc:
                        if not future.done():
                            future.set_exception(exc)
                    else:
                        if not future.done():
                            future.set_result(generation)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            self._record_error(f"{self.name}: owner task failed: {type(exc).__name__}: {exc}")
            self._mark_settled(False)
        finally:
            self._closing = True
            for task in list(self._call_tasks):
                task.cancel()
            if self._call_tasks:
                await asyncio.gather(*self._call_tasks, return_exceptions=True)
            await self._close_generation(self.current)
            self.current = None
            self._publish([])
            if self.errors:
                self._transition("closed_with_errors", "; ".join(self.errors))
            else:
                self._transition("closed")
            report = CloseReport(
                clean=not self.errors, errors=list(self.errors), states={self.name: self.state})
            if not self._settled_thread.is_set():
                self._mark_settled(False)
            if self._finished_async is not None and not self._finished_async.done():
                self._finished_async.set_result(report)

    async def request_call(self, tool: str, args: dict, timeout: float):
        if self._queue is None or self._closing:
            raise RuntimeError(f"MCP server '{self.name}' is closed")
        future = self._loop.create_future()
        await self._queue.put(("call", tool, args, time.monotonic() + timeout, timeout, future))
        return await future

    async def request_reconnect(self) -> None:
        if self._queue is None or self._closing:
            raise RuntimeError(f"MCP server '{self.name}' is closed")
        future = self._loop.create_future()
        await self._queue.put(("reconnect", None, future, None))
        await future


class MCPBridge:
    def __init__(self, config_path: Path, timeout: float = 30.0,
                 call_timeout: float | None = None, skip=None, extra_servers=(),
                 on_tools: Callable[[str, list], None] | None = None,
                 on_state: Callable[[str, str, str], None] | None = None,
                 on_config_error: Callable[[str], None] | None = None):
        self.config_path = config_path
        # Spec 021: the servers installed plugins bring, in mcp.json's shape.
        # They join mcp.json's own (merge below), and `servers` keeps the
        # merged list, so Lingxi Memory is found whichever file named it.
        self._extra = [dict(s) for s in extra_servers]
        self.servers: list[dict] = []
        # Plugin servers left out because mcp.json names the same id:
        # (plugin, server id), for `lingxi plugin list`.
        self.skipped: list[tuple[str, str]] = []
        # A predicate on an mcp.json entry: True leaves that server unconnected.
        # Lingxi Memory's "off" choice uses it (spec 020); other servers are not
        # touched.
        self._skip = skip
        self.timeout = timeout
        # How long one tool call may take, apart from how long connecting may
        # take. 30 seconds was both until 2026-10-02, when two treg product
        # extractions on a remote server took longer: the agent gave up at 30s
        # with an empty "failed:", treg finished anyway and charged for both,
        # and neither the model nor the person saw the result or the cost.
        self.call_timeout = call_timeout if call_timeout is not None else float(
            os.environ.get("LINGXI_MCP_CALL_TIMEOUT", "120"))
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, daemon=True)
        self._stack: AsyncExitStack | None = None
        self._legacy_owner = None
        self._legacy_stop: asyncio.Event | None = None
        self._sessions: dict = {}
        # Each server's mcp.json entry, kept so an expired session can be
        # opened again the way the first one was.
        self._specs: dict[str, dict] = {}
        # One lock per server, so calls that all find the session expired
        # open one new session between them, not one each. Every call runs on
        # the bridge's one event loop, which makes an asyncio.Lock enough.
        self._reopening: dict[str, asyncio.Lock] = {}
        # Background controller state. `start()` keeps its old blocking
        # contract for callers/tests; the harness uses `start_background()` and
        # consumes tools through these callbacks as each server becomes ready.
        self._actors: dict[str, _ServerActor] = {}
        self._availability: dict[str, tuple[str, str]] = {}
        self._prepared: list[dict] = []
        self._config_errors: list[str] = []
        self._start_lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._listener_lock = threading.RLock()
        self._tools_listeners: list[Callable[[str, list], None]] = []
        self._state_listeners: list[Callable[[str, str, str], None]] = []
        if on_tools is not None:
            self._tools_listeners.append(on_tools)
        if on_state is not None:
            self._state_listeners.append(on_state)
        self._on_config_error = on_config_error
        self._started = False
        self._close_report: CloseReport | None = None
        self._tools_lock = threading.RLock()
        self._tool_owners: dict[str, str] = {}

    # --- callbacks -----------------------------------------------------------

    def add_tools_listener(self, callback: Callable[[str, list], None]) -> None:
        with self._listener_lock:
            self._tools_listeners.append(callback)

    def add_state_listener(self, callback: Callable[[str, str, str], None]) -> None:
        with self._listener_lock:
            self._state_listeners.append(callback)

    def _notify_tools(self, server: str, tools: list) -> None:
        with self._listener_lock:
            listeners = list(self._tools_listeners)
        errors = []
        for callback in listeners:
            try:
                callback(server, tools)
            except Exception as exc:
                errors.append(f"{type(exc).__name__}: {exc}")
        if errors:
            raise RuntimeError("MCP tool listener failed for "
                               f"{server}: {'; '.join(errors)}")

    def _notify_state(self, server: str, state: str, detail: str) -> None:
        with self._listener_lock:
            listeners = list(self._state_listeners)
        for callback in listeners:
            try:
                callback(server, state, detail)
            except Exception as exc:
                log.warning("MCP state listener failed for %s: %s", server, exc)

    def _config_error(self, message: str) -> None:
        self._config_errors.append(message)
        print(message)
        if self._on_config_error is not None:
            try:
                self._on_config_error(message)
            except Exception:
                log.exception("MCP config-error listener failed")

    # --- config: the document is one parse, each server is its own boundary ---

    def _read_entries(self) -> tuple[list[tuple[dict, str]], list[str]]:
        """Read mcp.json and each mcp.d/*.json independently.

        A malformed legacy document cannot be partially parsed, so its error is
        reported and the plugin servers, fragments and local tools still run.
        A malformed fragment costs only that fragment.
        """
        entries: list[tuple[dict, str]] = []
        errors: list[str] = []
        if self.config_path.exists():
            try:
                data = json.loads(self.config_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                errors.append(f"MCP config {self.config_path} is unreadable: {exc}")
            else:
                raw = data.get("servers") if isinstance(data, dict) else None
                if not isinstance(raw, list):
                    errors.append(f"MCP config {self.config_path}: 'servers' must be a list")
                else:
                    entries.extend((spec, str(self.config_path)) for spec in raw)
        fragments = self.config_path.parent / "mcp.d"
        if fragments.is_dir():
            for path in sorted(fragments.glob("*.json")):
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    errors.append(f"MCP server fragment {path} is unreadable: {exc}")
                    continue
                if isinstance(data, list):
                    raw = data
                elif isinstance(data, dict) and isinstance(data.get("servers"), list):
                    raw = data["servers"]
                elif isinstance(data, dict) and data.get("name"):
                    raw = [data]
                else:
                    errors.append(f"MCP server fragment {path} does not name a server or list one")
                    continue
                entries.extend((spec, str(path)) for spec in raw)
        return entries, errors

    @staticmethod
    def _validate_spec(spec: object) -> str | None:
        if not isinstance(spec, dict):
            return "a server entry must be a JSON object"
        name = spec.get("name")
        if not isinstance(name, str) or not name.strip():
            return "a server needs a non-empty name"
        has_url = "url" in spec and spec.get("url") not in (None, "")
        has_command = "command" in spec and spec.get("command") not in (None, "")
        if has_url and has_command:
            return f"{name}: names both 'url' and 'command' — pick one transport"
        if not has_url and not has_command:
            return f"{name}: names neither 'url' nor 'command'"
        if has_url:
            url = spec.get("url")
            try:
                parsed = urlparse(url) if isinstance(url, str) else None
            except ValueError:
                parsed = None
            if parsed is None or parsed.scheme not in ("http", "https") or not parsed.netloc:
                return f"{name}: 'url' is not an http(s) address"
            if spec.get("auth_env") and spec.get("oauth"):
                return f"{name}: names both 'auth_env' and 'oauth' — pick one"
            for key in ("headers",):
                value = spec.get(key)
                if value is not None and not isinstance(value, dict):
                    return f"{name}: '{key}' must be an object"
        else:
            if not isinstance(spec.get("command"), str):
                return f"{name}: 'command' must be a string"
            args = spec.get("args")
            if args is not None and (not isinstance(args, list)
                                     or not all(isinstance(arg, str) for arg in args)):
                return f"{name}: 'args' must be a list of strings"
            if spec.get("env") is not None and not isinstance(spec.get("env"), dict):
                return f"{name}: 'env' must be an object"
        auth_env = spec.get("auth_env")
        if auth_env is not None and (not isinstance(auth_env, str) or not auth_env):
            return f"{name}: 'auth_env' must be a variable name"
        if spec.get("oauth") not in (None, False, True):
            return f"{name}: 'oauth' must be true or false"
        for key in ("startup_timeout_sec", "tool_timeout_sec", "connect_timeout_sec"):
            value = spec.get(key)
            if value is not None and (isinstance(value, bool)
                                      or not isinstance(value, (int, float)) or value <= 0):
                return f"{name}: '{key}' must be a positive number"
        return None

    def _server_timeout(self, spec: dict) -> float:
        for key in ("startup_timeout_sec", "connect_timeout_sec"):
            value = spec.get(key)
            if value is not None:
                return float(value)
        if spec.get("oauth") and not self._token_exists(spec):
            from lingxi.tools.mcp_oauth import SIGN_IN_TIMEOUT

            return SIGN_IN_TIMEOUT + 60.0
        return float(self.timeout)

    def _server_call_timeout(self, server: str) -> float:
        actor = self._actors.get(server)
        spec = actor.spec if actor is not None else self._specs.get(server, {})
        value = spec.get("tool_timeout_sec")
        return float(value) if value is not None else float(self.call_timeout)

    def _prepare_servers(self) -> list[dict]:
        from lingxi.tools.treg import resolve

        entries, errors = self._read_entries()
        extras = [(spec, "installed plugin") for spec in self._extra]
        config_valid: list[dict] = []
        extra_valid: list[dict] = []
        sources = [(spec, source, config_valid) for spec, source in entries]
        sources += [(spec, source, extra_valid) for spec, source in extras]
        for spec, source, destination in sources:
            name = spec.get("name") if isinstance(spec, dict) else None
            problem = self._validate_spec(spec)
            if problem:
                if isinstance(name, str) and name:
                    self._availability[name] = ("failed", problem)
                    self._notify_state(name, "failed", problem)
                message = f"MCP config {source}: {problem}"
                errors.append(message)
                continue
            destination.append(dict(spec))
        merged, self.skipped = merge(config_valid, extra_valid)
        self.servers = merged
        connectable: list[dict] = []
        for spec in merged:
            name = str(spec["name"])
            if self._skip is not None:
                try:
                    skipped = bool(self._skip(spec))
                except Exception as exc:
                    problem = f"{name}: skip decision failed: {type(exc).__name__}: {exc}"
                    self._availability[name] = ("failed", problem)
                    errors.append(problem)
                    continue
                if skipped:
                    self._availability[name] = ("disabled", "left unconnected by settings")
                    continue
            try:
                resolved = resolve([spec])[0]
            except Exception as exc:
                problem = f"{name}: credential override failed: {type(exc).__name__}: {exc}"
                self._availability[name] = ("failed", problem)
                errors.append(problem)
                continue
            problem = self._validate_spec(resolved)
            if problem:
                self._availability[name] = ("failed", problem)
                errors.append(problem)
                continue
            connectable.append(resolved)
        self._prepared = connectable
        for message in errors:
            self._config_error(message)
        return connectable

    def _start_thread(self) -> None:
        if not self._thread.is_alive():
            self._thread.start()

    async def _activate(self) -> None:
        """Launch owner tasks without awaiting any server handshake."""
        for spec in self._prepared:
            actor = _ServerActor(self, spec)
            self._actors[str(spec["name"])] = actor
            actor.start()

    def start_background(self) -> MCPBridge:
        """Start every server independently and return without a handshake wait."""
        with self._start_lock:
            if self._started:
                return self
            self.servers, self.skipped = [], []
            self._prepared = self._prepare_servers()
            self._start_thread()
            if self._prepared:
                asyncio.run_coroutine_threadsafe(self._activate(), self._loop).result(10)
            self._started = True
            return self

    async def _wait_initial(self) -> None:
        if self._actors:
            await asyncio.gather(*(actor.wait_settled() for actor in self._actors.values()))

    def _registration(self, name: str, spec: dict, generation: _Generation) -> None:
        self._specs[name] = spec
        self._sessions[name] = generation.session

    def _register_generation(self, name: str, spec: dict, generation: _Generation) -> None:
        self._registration(name, spec, generation)

    def _unregister_generation(self, name: str, session) -> None:
        if self._sessions.get(name) is session:
            self._sessions.pop(name, None)

    def _register_session(self, name: str, spec: dict, generation: _Generation) -> None:
        self._registration(name, spec, generation)

    def _unregister_session(self, name: str, session) -> None:
        self._unregister_generation(name, session)

    def _build_tools(self, server: str, metas: list[dict]) -> list[Tool]:
        tools: list[Tool] = []
        with self._tools_lock:
            for name, owner in list(self._tool_owners.items()):
                if owner == server:
                    self._tool_owners.pop(name, None)
            used_names = set(self._tool_owners)

            def bind(server_name: str, tool_name: str):
                def call(**kw):
                    return self.call_output(server_name, tool_name, kw)
                return call

            for meta in metas:
                base = _model_safe_name(server, meta["name"])
                name = _unique_model_name(base, server, meta["name"], used_names)
                self._tool_owners[name] = server
                tools.append(Tool(
                    name=name,
                    description=f"[MCP:{server}] {meta.get('description', '') or ''}",
                    input_schema=meta.get("inputSchema") or {"type": "object", "properties": {}},
                    fn=bind(server, meta["name"]),
                    group=f"mcp:{server}",
                    exposure=("direct"
                              if str(self._specs.get(server, {}).get("exposure", "")).lower()
                              == "direct" else "deferred"),
                    validate_args=False,
                ))
        return tools

    def tools(self, server: str | None = None) -> list[Tool]:
        if server is not None:
            actor = self._actors.get(server)
            return list(actor.current.tools) if actor and actor.current else []
        return [tool for actor in list(self._actors.values())
                if actor.current is not None for tool in actor.current.tools]

    def states(self) -> dict[str, str]:
        states = {name: state for name, (state, _detail) in self._availability.items()}
        states.update({name: actor.state for name, actor in list(self._actors.items())})
        return states

    def state(self, server: str) -> str:
        return self.states().get(server, "unknown")

    def start(self) -> list[Tool]:
        """Connect configured servers and return their tools.

        This is the historical blocking API used by the CLI and by tests that
        replace `_connect_all`. The harness uses `start_background()`, whose
        per-server owner tasks do not share this stack. Keeping the two paths
        separate preserves the old extension seam without blocking startup.
        """
        try:
            data = (json.loads(self.config_path.read_text(encoding="utf-8"))
                    if self.config_path.exists() else {})
        except (OSError, ValueError) as exc:
            print(f"MCP config {self.config_path} is unreadable: {exc}")
            return []
        raw_servers = data.get("servers", []) if isinstance(data, dict) else []
        if not isinstance(raw_servers, list):
            print(f"MCP config {self.config_path}: 'servers' must be a list")
            return []
        servers, self.skipped = merge(raw_servers, self._extra)
        if self._skip is not None:
            servers = [s for s in servers if not self._skip(s)]
        self.servers = servers
        from lingxi.tools.treg import resolve

        servers = resolve(servers)
        # Imports of the optional `mcp` package happen before the loop thread
        # starts so two threads cannot race its first import.
        deadline = self._deadline(servers)
        self._thread.start()
        connected: concurrent.futures.Future = concurrent.futures.Future()
        self._legacy_owner = asyncio.run_coroutine_threadsafe(
            self._legacy_session(servers, connected), self._loop)
        try:
            listed = connected.result(deadline)
        except concurrent.futures.TimeoutError:
            self._legacy_owner.cancel()
            print(f"MCP servers did not connect within {deadline:g}s; skipping them")
            self.close()
            return []
        except Exception as exc:
            print(f"MCP tools unavailable: {exc}")
            self.close()
            return []
        tools: list[Tool] = []
        used_names: set[str] = set()

        def bind(srv: str, tname: str):
            def call(**kw):
                return self.call_output(srv, tname, kw)
            return call

        for srv, metas in listed.items():
            for meta in metas:
                base = _model_safe_name(srv, meta["name"])
                tools.append(Tool(
                    name=_unique_model_name(base, srv, meta["name"], used_names),
                    description=f"[MCP:{srv}] {meta.get('description', '') or ''}",
                    input_schema=meta.get("inputSchema") or {"type": "object", "properties": {}},
                    fn=bind(srv, meta["name"]),
                    group=f"mcp:{srv}",
                    exposure=("direct"
                              if str(self._specs.get(srv, {}).get("exposure", "")).lower()
                              == "direct" else "deferred"),
                    validate_args=False,
                ))
        return tools

    def wait_ready(self, server: str, timeout: float | None = None) -> bool:
        actor = self._actors.get(server)
        if actor is None:
            return False
        budget = self._server_timeout(actor.spec) + 2.0 if timeout is None else timeout
        try:
            return bool(asyncio.run_coroutine_threadsafe(
                actor.wait_settled(), self._loop).result(budget)) and actor.state == "ready"
        except (concurrent.futures.TimeoutError, RuntimeError):
            return False

    def reconnect(self, server: str, timeout: float | None = None) -> bool:
        actor = self._actors.get(server)
        if actor is None:
            return False
        budget = self._server_timeout(actor.spec) + 2.0 if timeout is None else timeout
        try:
            asyncio.run_coroutine_threadsafe(actor.request_reconnect(), self._loop).result(budget)
            return actor.state == "ready"
        except Exception:
            return False


    def _deadline(self, servers: list[dict]) -> float:
        """How long to wait for every server to connect.

        Normally twice the per-call timeout. But a server configured for oauth
        with no token yet is about to open a browser and wait for a person to
        read a consent screen, and that is minutes. Waiting the ordinary amount
        means giving up while the browser is still open — which looks like a
        broken server and leaves the sign-in half-finished.

        The margin over SIGN_IN_TIMEOUT matters: expiring first would mean the
        callback is still patiently listening on a connection nobody is holding
        any more.
        """
        from lingxi.tools.mcp_oauth import SIGN_IN_TIMEOUT

        if any(s.get("oauth") and not self._token_exists(s) for s in servers):
            return SIGN_IN_TIMEOUT + 60.0
        return self.timeout * 2

    async def _open_streams(self, spec: dict):
        """Connect one server and return its (read, write) streams.

        The transport is chosen by the config's shape rather than by a
        `transport` field: a server entry either names a local command or a
        remote url, and one that somehow names both is a mistake worth
        refusing rather than resolving by precedence.
        """
        from mcp import StdioServerParameters
        from mcp.client.stdio import stdio_client

        stack = _CONNECT_STACK.get() or self._stack
        if stack is None:
            raise RuntimeError("an MCP transport needs a connection owner's stack")
        url = spec.get("url")
        if url and spec.get("command"):
            raise ValueError("server has both 'url' and 'command' — pick one transport")

        if not url:
            params = StdioServerParameters(
                command=spec["command"], args=spec.get("args", []), env=spec.get("env") or None
            )
            return await stack.enter_async_context(stdio_client(params))

        from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

        headers = {}
        auth = None
        auth_env = spec.get("auth_env")
        use_oauth = bool(spec.get("oauth"))

        if auth_env and use_oauth:
            # Same reasoning as command-vs-url above: two credentials named,
            # no stated precedence, so refusing beats picking one silently.
            raise ValueError("server names both 'auth_env' and 'oauth' — pick one")

        if isinstance(spec.get("headers"), dict):
            # Spec 021: a plugin server that brings its own static header,
            # the way Claude Code's .mcp.json allows. It signs in no other way.
            headers.update({str(k): str(v) for k, v in spec["headers"].items()})

        if auth_env:
            token = os.environ.get(auth_env)
            if not token:
                # Fail here rather than connecting anonymously: the server
                # would answer 401 and the tools would simply be missing,
                # which reads as "the server is down" instead of "you did
                # not export the key".
                raise ValueError(f"{auth_env} is not set (named by 'auth_env' in mcp.json)")
            headers["Authorization"] = f"Bearer {token}"
        elif use_oauth:
            from lingxi.tools.mcp_oauth import build_provider

            # An httpx auth flow, not a header: the SDK drives the 401, the
            # discovery and the refresh itself, so this is handed to the
            # client once and never thought about again.
            auth = build_provider(url, spec["name"], self.config_path.parent)

        # create_mcp_http_client applies the SDK's own timeouts and
        # follow_redirects; a header or an auth flow are the two supported ways
        # to authenticate this transport. Because we build the client rather
        # than letting the transport build one, we own its lifecycle — hence
        # entering it on the stack ourselves.
        client = await stack.enter_async_context(
            create_mcp_http_client(headers=headers, auth=auth)
        )
        return await stack.enter_async_context(
            streamable_http_client(url, http_client=client)
        )

    def _token_exists(self, spec: dict) -> bool:
        """Whether a sign-in has already produced a token for this server.

        Read from disk rather than remembered, because the token is written by
        the SDK's auth flow on a different task than this one.
        """
        if not spec.get("oauth"):
            return False
        from lingxi.tools.mcp_oauth import FileTokenStorage

        storage = FileTokenStorage(self.config_path.parent, spec["name"], spec.get("url"))
        return storage._path.exists() and storage.matches()

    async def _open_generation(self, spec: dict, stack: AsyncExitStack):
        """Open transport, session and tool catalogue on `stack`'s owner task.

        The caller is the server actor. This method never schedules its
        contexts on a helper task: the context variable tells `_open_streams`
        which stack belongs to that owner. It also deliberately returns the
        session and metadata instead of publishing anything; publication waits
        until the handshake and complete tool listing succeed.
        """
        from mcp import ClientSession, types

        token = _CONNECT_STACK.set(stack)
        try:
            read, write = await self._open_streams(spec)
            info = types.Implementation(name=CLIENT_NAME, version=__version__)
            session = await stack.enter_async_context(
                ClientSession(read, write, client_info=info))
            await session.initialize()
            tools = []
            cursor = None
            seen_cursors: set[str] = set()
            while True:
                if cursor is None:
                    page = await session.list_tools()
                else:
                    try:
                        page = await session.list_tools(
                            params=types.PaginatedRequestParams(cursor=cursor))
                    except TypeError:
                        break
                tools.extend(page.tools)
                next_cursor = (getattr(page, "next_cursor", None)
                               or getattr(page, "nextCursor", None))
                if not next_cursor or next_cursor in seen_cursors:
                    break
                seen_cursors.add(next_cursor)
                cursor = next_cursor
            return session, [
                {
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": (getattr(tool, "input_schema", None)
                                    or getattr(tool, "inputSchema", None)),
                }
                for tool in tools
            ]
        finally:
            _CONNECT_STACK.reset(token)

    async def _connect_one(self, spec: dict) -> list[dict]:
        """Open one server's session and return its tool metadata."""
        from mcp import ClientSession, types

        name = spec["name"]
        self._specs[name] = spec
        stack = _CONNECT_STACK.get() or self._stack
        read, write = await self._open_streams(spec)
        info = types.Implementation(name=CLIENT_NAME, version=__version__)
        session = await stack.enter_async_context(
            ClientSession(read, write, client_info=info))
        await session.initialize()
        tools = []
        cursor = None
        seen_cursors: set[str] = set()
        while True:
            if cursor is None:
                page = await session.list_tools()
            else:
                try:
                    page = await session.list_tools(
                        params=types.PaginatedRequestParams(cursor=cursor))
                except TypeError:
                    break  # an older SDK that does not paginate
            tools.extend(page.tools)
            next_cursor = (getattr(page, "next_cursor", None)
                           or getattr(page, "nextCursor", None))
            if not next_cursor or next_cursor in seen_cursors:
                break
            seen_cursors.add(next_cursor)
            cursor = next_cursor
        # Mark connected only after the handshake and the tool listing worked:
        # a half-open session must not enable remember_via/search_via.
        self._sessions[name] = session
        # `input_schema` in the SDK's 2.x line; it was `inputSchema` in 1.x.
        # getattr covers both so a user on either pin gets a working connector
        # rather than an AttributeError reported as "failed to connect".
        return [
            {
                "name": t.name,
                "description": t.description,
                "inputSchema": getattr(t, "input_schema", None) or getattr(t, "inputSchema", None),
            }
            for t in tools
        ]

    async def _connect_all(self, servers) -> dict:
        self._stack = AsyncExitStack()
        listed: dict = {}
        for spec in servers:
            name = spec["name"]
            had_token = self._token_exists(spec)
            try:
                listed[name] = await self._connect_one(spec)
            except Exception as first_exc:  # one bad server shouldn't stop the rest
                # Bound to a name of our own: Python unbinds an `except … as`
                # variable at the end of the block, so the retry below cannot
                # reassign it.
                error = first_exc
                # A first sign-in spends human time in the browser — longer
                # than the connection that triggered it is willing to wait. By
                # the time the token is written the attempt has already failed,
                # so the very run that signs you in is the one that appears not
                # to work. Retry once, and only when a token exists now that
                # did not before: that condition is true exactly after a
                # sign-in, and false for every other failure.
                if not had_token and self._token_exists(spec):
                    print(f"  signed in — reconnecting to '{name}'")
                    try:
                        listed[name] = await self._connect_one(spec)
                        continue
                    except Exception as retry_exc:
                        error = retry_exc

                print(f"MCP server '{name}' failed to connect: {error}")
                # ValueError is this module's own config refusal above; it
                # already says exactly what is wrong, and adding an auth hint
                # to it would point at the wrong thing.
                if spec.get("url") and not isinstance(error, ValueError):
                    print(_auth_hint(spec, self.config_path.parent / "mcp-auth"))
        return listed

    async def _legacy_session(self, servers, connected: concurrent.futures.Future) -> None:
        """Own the blocking-API stack for its whole life, not just connect.

        `start()` retains the old `_connect_all` seam, but keeping a coroutine
        alive is what lets the same task that entered each anyio context also
        exit it when `close()` asks. A future task never touches this stack.
        """
        self._legacy_stop = asyncio.Event()
        try:
            try:
                listed = await self._connect_all(servers)
            except BaseException as exc:
                if not connected.done():
                    connected.set_exception(exc)
                return
            if not connected.done():
                connected.set_result(listed)
            await self._legacy_stop.wait()
        finally:
            if self._stack is not None:
                try:
                    await self._stack.aclose()
                finally:
                    self._stack = None

    def connected(self, server: str) -> bool:
        """Whether `server` has a live session (it connected at start)."""
        return server in self._sessions

    def call(self, server: str, tool: str, args: dict) -> str:
        if server in self._actors:
            return self.call_output(server, tool, args).text
        try:
            fut = asyncio.run_coroutine_threadsafe(self._acall(server, tool, args), self._loop)
            return fut.result(self.call_timeout)
        except concurrent.futures.TimeoutError:
            fut.cancel()
            # Said in full, because the bare exception prints as nothing: the
            # server may still finish the call, and a paid one may be charged.
            return (f"MCP call {server}_{tool} timed out after "
                    f"{self.call_timeout:g}s. The server may still finish it, "
                    "and a paid call may still be charged.")
        except Exception as exc:
            return f"MCP call {server}_{tool} failed: {exc}"

    def call_output(self, server: str, tool: str, args: dict) -> ToolOutput:
        """`call`, but keeping any images the server returned.

        This is what a registered MCP tool uses: the model should be able to
        SEE a screenshot, not read the words "[non-text content]".
        """
        if server in self._actors:
            timeout = self._server_call_timeout(server)
            try:
                result = self._actor_raw_call(server, tool, args, timeout)
            except concurrent.futures.TimeoutError:
                text = (f"MCP call {server}_{tool} timed out after "
                        f"{timeout:g}s. The server may still finish it, "
                        "and a paid call may still be charged.")
                return ToolOutput(text=text, ok=False, error=text)
            except TimeoutError as exc:
                text = str(exc)
                if not text.startswith("MCP call "):
                    text = (f"MCP call {server}_{tool} timed out after "
                            f"{timeout:g}s. The server may still finish it, "
                            "and a paid call may still be charged.")
                return ToolOutput(text=text, ok=False, error=text)
            except Exception as exc:
                text = f"MCP call {server}_{tool} failed: {exc}"
                return ToolOutput(text=text, ok=False, error=text)
            return self._result_output(result)
        try:
            fut = asyncio.run_coroutine_threadsafe(
                self._acall_output(server, tool, args), self._loop)
            return fut.result(self.call_timeout)
        except concurrent.futures.TimeoutError:
            fut.cancel()
            text = (f"MCP call {server}_{tool} timed out after "
                    f"{self.call_timeout:g}s. The server may still finish it, "
                    "and a paid call may still be charged.")
            return ToolOutput(text=text, ok=False, error=text)
        except Exception as exc:
            text = f"MCP call {server}_{tool} failed: {exc}"
            return ToolOutput(text=text, ok=False, error=text)

    def call_json(self, server: str, tool: str, args: dict,
                  timeout: float) -> tuple[dict | None, bool, str]:
        """One call for a hook (spec 021): (the result as JSON, whether it
        failed, its text). A hook needs the tool's own answer and its
        `isError`, which `call` flattens into text for the model, and it
        waits `timeout` seconds rather than a paid tool's two minutes."""
        if server in self._actors:
            try:
                result = self._actor_raw_call(server, tool, args, timeout)
            except concurrent.futures.TimeoutError:
                return None, True, f"timed out after {timeout:g}s"
            except TimeoutError:
                return None, True, f"timed out after {timeout:g}s"
            except Exception as exc:
                return None, True, str(exc) or type(exc).__name__
        elif server not in self._sessions:
            return None, True, f"MCP server '{server}' is not connected."
        else:
            fut = asyncio.run_coroutine_threadsafe(
                self._acall_raw(server, tool, args), self._loop)
            try:
                result = fut.result(timeout)
            except concurrent.futures.TimeoutError:
                fut.cancel()
                return None, True, f"timed out after {timeout:g}s"
            except Exception as exc:
                return None, True, str(exc) or type(exc).__name__
        return self._call_json_result(result)

    def _actor_raw_call(self, server: str, tool: str, args: dict, timeout: float):
        actor = self._actors[server]
        try:
            future = asyncio.run_coroutine_threadsafe(
                actor.request_call(tool, args, timeout), self._loop)
            # The actor enforces the tool deadline. Give its owner task a short
            # scheduling margin so a clean timeout message wins this race.
            return future.result(timeout + 2.0)
        except concurrent.futures.TimeoutError:
            future.cancel()
            raise

    @staticmethod
    def _call_json_result(result):
        text = "\n".join(getattr(b, "text", None) or "" for b in result.content)
        failed = bool(getattr(result, "is_error", None) or getattr(result, "isError", False))
        data = getattr(result, "structured_content", None) or getattr(result, "structuredContent", None)
        if not isinstance(data, dict):
            try:
                data = json.loads(text) if text.strip() else {}
            except ValueError:
                data = None
        return (data if isinstance(data, dict) else None), failed, text

    async def _acall_raw(self, server: str, tool: str, args: dict):
        """The tool's own result, with the same one retry `_acall` makes
        when the server forgot the session."""
        session = self._sessions[server]
        try:
            return await session.call_tool(tool, args)
        except Exception as exc:
            if not _session_expired(exc):
                raise
            session = await self._reopen(server, session)
            return await session.call_tool(tool, args)

    async def _acall(self, server: str, tool: str, args: dict) -> str:
        """The text of a call. `call()` and every existing caller keep this
        contract; images travel through `_acall_output` instead."""
        return (await self._acall_output(server, tool, args)).text

    async def _acall_output(self, server: str, tool: str, args: dict) -> ToolOutput:
        session = self._sessions.get(server)
        if session is None:
            text = f"MCP server '{server}' is not connected."
            return ToolOutput(text=text, ok=False, error=text)
        try:
            result = await session.call_tool(tool, args)
        except Exception as exc:
            # A remote memory server was redeployed during a research turn,
            # forgot the agent's session, and answered every later call
            # "Session not found". The agent kept sending the dead session's
            # id until its container restarted, so no search ran and no fact
            # or report reached Lingxi Memory. The server refused the call
            # before running it, so sending it again cannot run it twice.
            if not _session_expired(exc):
                raise
            log.info("MCP server '%s' no longer knows this session (%s); "
                     "opening a new one", server, exc)
            session = await self._reopen(server, session)
            result = await session.call_tool(tool, args)
        return self._result_output(result)

    @staticmethod
    def _result_output(result) -> ToolOutput:
        parts: list[str] = []
        images: list[Attachment] = []
        for block in result.content:
            text_part = getattr(block, "text", None)
            if text_part is not None:
                parts.append(text_part)
                continue
            image = _as_attachment(block)
            if image is not None:
                images.append(image)
                # Say it in the text too: a transcript read later, or a
                # provider that cannot take images, still learns a picture
                # was there — and how big it was.
                parts.append(f"[image {image.media_type}, {image.size} bytes]")
            else:
                parts.append("[non-text content]")
        text = chr(10).join(parts)
        if not text:
            structured = (getattr(result, "structured_content", None)
                          or getattr(result, "structuredContent", None))
            if structured is not None:
                text = json.dumps(structured, ensure_ascii=False, default=str)
        is_error = bool(getattr(result, "is_error", None)
                        or getattr(result, "isError", False))
        text = text or "(no output)"
        return ToolOutput(text=text, images=images,
                          ok=not is_error,
                          error=text if is_error else None)

    async def _reopen(self, server: str, expired):
        """A new session for `server`, opened once however many calls ask.

        The first call to find `expired` dead opens the new session; a call
        that was waiting on the lock finds it already replaced and uses it.
        The expired session's streams stay on the exit stack and close with
        the bridge: closing them here would exit their task group from a
        different task than the one that entered it, which anyio refuses.
        """
        lock = self._reopening.setdefault(server, asyncio.Lock())
        async with lock:
            current = self._sessions.get(server)
            if current is not None and current is not expired:
                return current
            await self._connect_one(self._specs[server])
            return self._sessions[server]

    async def _shutdown(self, timeout: float) -> CloseReport:
        for actor in list(self._actors.values()):
            actor.request_close()
        reports = [actor.wait_finished() for actor in self._actors.values()]
        if reports:
            tasks = [asyncio.ensure_future(report) for report in reports]
            done, pending = await asyncio.wait(tasks, timeout=timeout)
            for task in done:
                task.result()
            for task in pending:
                task.cancel()
        report = CloseReport(states=self.states())
        for actor in self._actors.values():
            if actor.state not in ("closed", "closed_with_errors"):
                report.timed_out.append(actor.name)
            report.errors.extend(actor.errors)
            report.states[actor.name] = actor.state
        report.errors = list(dict.fromkeys(report.errors))
        report.clean = not report.errors and not report.timed_out
        return report

    def close(self, timeout: float = 10.0) -> CloseReport:
        """Ask every owner task to release its generation, and report failures.

        The caller task never enters or exits another task's AsyncExitStack.
        A timeout is returned as a timeout, not swallowed; the loop is left
        running in that case so the owner tasks can still finish cleanup.
        """
        with self._close_lock:
            if (self._close_report is not None
                    and (self._close_report.clean or not self._close_report.timed_out)):
                return self._close_report
            if self._started and not self._loop.is_running():
                report = CloseReport(
                    clean=False,
                    errors=["MCP loop stopped before shutdown could run"],
                    states=self.states())
                self._close_report = report
                return report
            if not self._actors:
                errors = []
                timed_out: list[str] = []
                owner = self._legacy_owner
                if owner is not None:
                    if not owner.done():
                        if self._legacy_stop is not None:
                            self._loop.call_soon_threadsafe(self._legacy_stop.set)
                        else:
                            owner.cancel()
                    try:
                        owner.result(timeout)
                    except concurrent.futures.TimeoutError:
                        # The loop is still executing the owner's own stack
                        # cleanup. Stopping it here would freeze the very
                        # release we are waiting for.
                        errors.append(
                            f"MCP legacy bridge cleanup did not finish in {timeout:g}s")
                        timed_out.append("legacy")
                    except Exception as exc:
                        errors.append(
                            f"MCP legacy bridge close failed: {type(exc).__name__}: {exc}")
                elif self._stack is not None:
                    # A caller that bypassed start() owns this stack itself; the
                    # bridge must not enter/exit it from another task.
                    errors.append(
                        "MCP legacy stack has no owning task; close it where it was entered")
                if self._thread.is_alive() and not timed_out:
                    self._loop.call_soon_threadsafe(self._loop.stop)
                    self._thread.join(timeout=5)
                    if self._thread.is_alive():
                        errors.append("MCP loop thread did not stop")
                report = CloseReport(
                    clean=not errors and not timed_out, errors=errors,
                    timed_out=timed_out, states=self.states())
                self._close_report = report
                return report
            try:
                report = asyncio.run_coroutine_threadsafe(
                    self._shutdown(timeout), self._loop).result(timeout + 3.0)
            except Exception as exc:
                report = CloseReport(
                    clean=False,
                    errors=[f"MCP shutdown request failed: {type(exc).__name__}: {exc}"],
                    states=self.states())
            # Stop the loop only after every stack owner has finished. A loop
            # stopped under a still-closing owner would strand its subprocess.
            if not report.timed_out:
                self._loop.call_soon_threadsafe(self._loop.stop)
                self._thread.join(timeout=5)
                if self._thread.is_alive():
                    report.timed_out.append("loop thread")
                    report.clean = False
            self._close_report = report
            return report
