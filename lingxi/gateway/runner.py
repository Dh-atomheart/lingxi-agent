"""One thread-owned Lingxi per asynchronous message gateway.

Telegram and Discord are async clients, while Lingxi is deliberately synchronous
and owns a SQLite connection.  A single-worker executor gives each gateway one
stable owner thread: the event loop stays responsive, turns remain serialized,
and SQLite is created, used, and closed on the same thread.
"""

from __future__ import annotations

import asyncio
import os
import threading
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from lingxi.daemon.lifecycle import ShutdownRequested

GATEWAY_ERROR_REPLY = "Lingxi couldn't process that message. Check the dashboard terminal."


def split_message(text: str, limit: int) -> list[str]:
    """Cut a reply into chat-app-sized pieces.

    Discord rejects anything over 2000 characters with a 400, so a long answer
    used to fail the whole send: the person got NOTHING and the dashboard showed
    the gateway as errored. Split on paragraph, then line, then hard cut — the
    reader sees a few messages instead of silence.
    """
    text = text or ""
    if limit <= 0 or len(text) <= limit:
        return [text]
    parts: list[str] = []
    rest = text
    while len(rest) > limit:
        window = rest[:limit]
        cut = window.rfind(chr(10) * 2)
        if cut < limit // 2:
            cut = window.rfind(chr(10))
        if cut < limit // 2:
            cut = limit
        parts.append(rest[:cut].rstrip(chr(10)))
        rest = rest[cut:].lstrip(chr(10))
    if rest:
        parts.append(rest)
    return parts


def safe_exception(exc: Exception) -> str:
    """Concise local diagnostic with configured credentials redacted."""
    message = str(exc) or "no details"
    secret_names = ("_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD")
    secrets = {
        value for name, value in os.environ.items()
        if value and len(value) >= 4 and name.upper().endswith(secret_names)
    }
    for secret in sorted(secrets, key=len, reverse=True):
        message = message.replace(secret, "***")
    return f"{type(exc).__name__}: {message[:500]}"


class GatewayAgentRunner:
    """Run every turn for one gateway on one dedicated worker thread."""

    def __init__(self, agent_factory: Callable[[], Any], *, session_id: str,
                 source: str, observer: Callable[[str, dict], None] | None = None,
                 coordinator: Any = None) -> None:
        self.source = source
        self._session_id = session_id
        self._observer = observer
        self.coordinator = coordinator
        self._agent_factory = agent_factory
        self._agent: Any | None = None
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix=f"{source}-agent")
        self._state_lock = threading.Lock()
        self._last_error: str | None = None
        self._closed = False

    @property
    def error_status(self) -> str | None:
        with self._state_lock:
            return self._last_error

    def record_error(self, exc: Exception, *, action: str) -> str:
        detail = safe_exception(exc)
        with self._state_lock:
            self._last_error = (
                f"{action} failed ({type(exc).__name__}) — see dashboard terminal"
            )
        return detail

    def clear_error(self) -> None:
        with self._state_lock:
            self._last_error = None

    def _respond(self, text: str, session_id: str | None = None,
                 cancel: threading.Event | None = None):
        try:
            initial = self._agent is None
            if self._agent is None:
                self._agent = self._agent_factory()
            target_session = session_id or self._session_id
            session = self._agent.session
            if initial or (session_id and session.session_id != session_id):
                # One agent, many conversations: a channel switch reloads that
                # conversation's tail instead of opening a second agent (a
                # second agent would be a second SQLite connection and a second
                # MCP bridge — one `uvx windows-mcp` per channel).
                # The first turn after a process restart must load its stored
                # conversation too; assigning an id alone leaves it blind.
                if hasattr(session, "switch"):
                    session.switch(target_session)
                else:
                    session.session_id = target_session
            result = self._agent.respond(
                text, observer=self._observer, source=self.source,
                **({"cancel": cancel} if cancel is not None else {})
            )
        except Exception as exc:
            self.record_error(exc, action="message handling")
            raise
        self.clear_error()
        return result

    def respond_sync(self, text: str, session_id: str | None = None, *,
                     _lease=None):
        """One turn from a SYNCHRONOUS transport.

        飞书的事件回调、微信的长轮询，都在自己的线程里，没有事件循环可
        以 await。仍然是那一个 worker 线程：SQLite 的连接只有它一个主人。
        """
        with self._state_lock:
            if self._closed:
                raise RuntimeError(f"{self.source} gateway runner is closed")
        lease = _lease
        owned = False
        if lease is None and self.coordinator is not None:
            lease = self.coordinator.acquire("gateway")
            owned = True
        try:
            return self._executor.submit(
                self._respond, text, session_id,
                lease.cancel if lease is not None else None).result()
        finally:
            if owned and lease is not None:
                lease.release()

    async def respond(self, text: str, session_id: str | None = None, *,
                      _lease=None):
        with self._state_lock:
            if self._closed:
                raise RuntimeError(f"{self.source} gateway runner is closed")
        loop = asyncio.get_running_loop()
        lease = _lease
        owned = False
        if lease is None and self.coordinator is not None:
            lease = self.coordinator.acquire("gateway")
            owned = True
        try:
            return await loop.run_in_executor(
                self._executor, self._respond, text, session_id,
                lease.cancel if lease is not None else None)
        finally:
            if owned and lease is not None:
                lease.release()

    def begin_turn_lease(self):
        """Acquire the lease that covers a complete gateway turn and delivery."""
        return (self.coordinator.acquire("gateway")
                if self.coordinator is not None else None)

    def _close_agent(self) -> None:
        if self._agent is None:
            return
        agent, self._agent = self._agent, None
        try:
            agent.close()
        finally:
            connection = getattr(agent, "conn", None)
            if connection is not None:
                connection.close()

    def close(self) -> None:
        """Close owned resources on their worker, then retire that worker."""
        with self._state_lock:
            if self._closed:
                return
            self._closed = True
        try:
            self._executor.submit(self._close_agent).result(timeout=15)
        finally:
            self._executor.shutdown(wait=True, cancel_futures=True)


async def run_gateway_turn(
    runner: GatewayAgentRunner,
    text: str,
    send: Callable[[str], Awaitable[Any]],
    *,
    send_images: Callable[[list], Awaitable[Any]] | None = None,
    session_id: str | None = None,
    logger: Callable[[str], None] = print,
):
    """Run one agent turn, deliver it, and expose failures without secrets."""
    logger(f"you › {text}")
    try:
        lease = (runner.begin_turn_lease()
                 if hasattr(runner, "begin_turn_lease") else None)
    except ShutdownRequested:
        logger(f"({runner.source}) ignored: Lingxi is shutting down")
        return None
    try:
        try:
            result = await runner.respond(
                text, session_id=session_id,
                **({"_lease": lease} if lease is not None else {}))
        except ShutdownRequested:
            logger(f"({runner.source}) ignored: Lingxi is shutting down")
            return None
        except Exception as exc:
            if runner.coordinator is not None and runner.coordinator.draining:
                logger(f"({runner.source}) interrupted while shutting down")
                return None
            logger(f"({runner.source}) message handling failed: {safe_exception(exc)}")
            try:
                await send(GATEWAY_ERROR_REPLY)
            except Exception as send_exc:
                detail = runner.record_error(send_exc, action="error reply delivery")
                logger(f"({runner.source}) error reply delivery failed: {detail}")
            return None

        logger(f"lingxi › {result.reply}")
        try:
            await send(result.reply or "(no reply)")
        except Exception as exc:
            detail = runner.record_error(exc, action="reply delivery")
            logger(f"({runner.source}) reply delivery failed: {detail}")
            return None
        # Pictures a tool produced during the turn (a screenshot, a chart). Sent
        # after the text: a caption plus the photo reads better in every chat app
        # than a photo with the answer missing. A failed upload is a log line, not
        # a failed turn — the person already got the words.
        images = getattr(result, "images", None) or []
        if images and send_images is not None:
            try:
                await send_images(images)
            except Exception as exc:
                logger(f"({runner.source}) image delivery failed: {safe_exception(exc)}")
        runner.clear_error()
        return result
    finally:
        if lease is not None:
            lease.release()


def run_gateway_turn_sync(
    runner: GatewayAgentRunner,
    text: str,
    send: Callable[[str], Any],
    *,
    session_id: str | None = None,
    logger: Callable[[str], None] = print,
):
    """`run_gateway_turn` for a transport with no event loop (飞书 / 微信).

    Same three promises: the failure never takes the gateway down, the person is
    told, and the console gets a line that names the action without naming a
    secret.
    """
    logger(f"you › {text}")
    try:
        lease = (runner.begin_turn_lease()
                 if hasattr(runner, "begin_turn_lease") else None)
    except ShutdownRequested:
        logger(f"({runner.source}) ignored: Lingxi is shutting down")
        return None
    try:
        try:
            result = runner.respond_sync(
                text, session_id=session_id,
                **({"_lease": lease} if lease is not None else {}))
        except ShutdownRequested:
            logger(f"({runner.source}) ignored: Lingxi is shutting down")
            return None
        except Exception as exc:
            if runner.coordinator is not None and runner.coordinator.draining:
                logger(f"({runner.source}) interrupted while shutting down")
                return None
            logger(f"({runner.source}) message handling failed: {safe_exception(exc)}")
            try:
                send(GATEWAY_ERROR_REPLY)
            except Exception as send_exc:
                detail = runner.record_error(send_exc, action="error reply delivery")
                logger(f"({runner.source}) error reply delivery failed: {detail}")
            return None

        logger(f"lingxi › {result.reply}")
        try:
            send(result.reply or "(no reply)")
        except Exception as exc:
            detail = runner.record_error(exc, action="reply delivery")
            logger(f"({runner.source}) reply delivery failed: {detail}")
            return None
        runner.clear_error()
        return result
    finally:
        if lease is not None:
            lease.release()
