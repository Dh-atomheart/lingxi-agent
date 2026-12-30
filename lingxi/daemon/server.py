"""Authenticated loopback HTTP server for the desktop daemon.

DaemonHandler subclasses the dashboard handler and delegates all business
routing to it.  Authentication runs before the parent dispatch, so rejected
requests never touch collect(), the agent, settings or any other handler.
"""

from __future__ import annotations

import html
import json
import os
import secrets
import threading
import time
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from typing import Any
from urllib.parse import parse_qsl

from lingxi import __version__ as LINGXI_VERSION
from lingxi.daemon import auth
from lingxi.daemon.auth import new_token
from lingxi.daemon.discovery import DaemonInfo, discovery_path, write_discovery
from lingxi.daemon.protocol import (
    APP_ID,
    BOOTSTRAP_PARAM,
    BOOTSTRAP_PATH,
    DAEMON_TOKEN_META,
    HEALTH_PATH,
    META_PATH,
    PROTOCOL_VERSION,
    SHUTDOWN_PATH,
)
from lingxi.ops import dashboard

_LOOPBACK_BIND_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
RUNS_PATH = "/api/v1/runs"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


class DaemonHTTPServer(dashboard.ThreadingHTTPServer):
    """Threaded dashboard server carrying the per-process daemon identity."""

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[BaseHTTPRequestHandler] | None = None,
        *,
        token: str | None = None,
        started_at: str | None = None,
        protocol: int = PROTOCOL_VERSION,
        home: str | os.PathLike[str] | None = None,
        version: str | None = None,
    ) -> None:
        handler = RequestHandlerClass or DaemonHandler
        super().__init__(server_address, handler)
        self.token = token if token is not None else new_token()
        self.port = int(self.server_address[1])
        self.protocol = protocol
        self.started_at = started_at or _now_iso()
        self.version = version or LINGXI_VERSION
        self.home = str(home) if home is not None else None
        # One unused, short-lived bootstrap nonce. The shell exchanges it for
        # the document's meta token exactly once, so the long-lived bearer is
        # never in a URL, browser history, Referer or log.
        self._bootstrap_lock = threading.Lock()
        self._bootstrap_nonce: str | None = None
        self._bootstrap_expires = 0.0
        self.run_manager = None
        self.coordinator = None
        self._shutdown_lock = threading.Lock()
        self._idle_watch_started = False
        self.info = DaemonInfo(
            pid=os.getpid(),
            port=self.port,
            protocol=self.protocol,
            token=self.token,
            started_at=self.started_at,
            home=self.home,
            version=self.version,
        )

    def issue_bootstrap_nonce(self, ttl_seconds: float = 90.0) -> str:
        nonce = secrets.token_urlsafe(32)
        with self._bootstrap_lock:
            self._bootstrap_nonce = nonce
            self._bootstrap_expires = time.monotonic() + ttl_seconds
        return nonce

    def consume_bootstrap_nonce(self, nonce: object) -> bool:
        with self._bootstrap_lock:
            expected = self._bootstrap_nonce
            if (
                isinstance(nonce, str)
                and expected is not None
                and time.monotonic() <= self._bootstrap_expires
                and auth.token_matches(expected, nonce)
            ):
                self._bootstrap_nonce = None
                self._bootstrap_expires = 0.0
                return True
            return False


class DaemonHandler(dashboard.Handler):
    """Dashboard handler with auth, health/meta; the static root stays plain."""

    server_version = "lingxi"
    sys_version = ""

    def version_string(self) -> str:
        return "lingxi"

    def log_message(self, *args: Any) -> None:
        pass

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        no_store: bool = False,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if no_store:
            self.send_header("Cache-Control", "no-store")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._send_bytes(
            status,
            body,
            "application/json; charset=utf-8",
            no_store=True,
            headers={"X-Content-Type-Options": "nosniff"},
        )

    def _reject(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"ok": False, "error": code, "message": message})

    def _read_json(self, max_bytes: int = 262_144) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except (TypeError, ValueError):
            return None
        if length < 0 or length > max_bytes:
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeError, ValueError):
            return None
        return payload if isinstance(payload, dict) else None

    def _authorized(self, method: str) -> bool:
        try:
            gate = auth.authorize(
                method,
                self.path,
                self.headers,
                self.server.token,
                self.server.port,
            )
        except Exception:
            gate = (403, "forbidden", "Request denied")
        if gate is None:
            return True
        status, code, message = gate
        self._reject(status, code, message)
        return False

    def _serve_health(self) -> None:
        info = self.server.info
        draining = bool(getattr(self.server.coordinator, "draining", False))
        self._send_json(
            200,
            {
                "ok": True,
                "app": APP_ID,
                "protocol": PROTOCOL_VERSION,
                "pid": info.pid,
                "version": info.version,
                "started_at": info.started_at,
                "draining": draining,
            },
        )

    def _serve_meta(self) -> None:
        info = self.server.info
        draining = bool(getattr(self.server.coordinator, "draining", False))
        self._send_json(
            200,
            {
                "app": APP_ID,
                "protocol": PROTOCOL_VERSION,
                "pid": info.pid,
                "version": info.version,
                "started_at": info.started_at,
                "state": "draining" if draining else info.state,
            },
        )

    def _mark_draining(self) -> None:
        server = self.server
        with server._shutdown_lock:
            server.info.state = "draining"
            home = getattr(server, "home", None)
            if home:
                try:
                    write_discovery(discovery_path(home), server.info)
                except OSError:
                    pass

    def do_GET(self) -> None:  # noqa: N802 -- http.server naming
        if not self._authorized("GET"):
            return
        path_only = self.path.split("?", 1)[0]
        if path_only == HEALTH_PATH:
            self._serve_health()
            return
        if path_only == META_PATH:
            self._serve_meta()
            return
        if path_only == "/":
            if (bool(getattr(self.server.coordinator, "draining", False))
                    or self.server.info.state == "draining"):
                self._reject(503, "draining", "Lingxi is finishing its current work")
                return
            # Normally the public shell is byte-identical to the static file.
            # A valid one-time bootstrap nonce injects the token meta once;
            # the URL/history only ever hold that spent nonce, never the token.
            try:
                page = (dashboard.STATIC / "index.html").read_bytes()
            except OSError:
                self._reject(500, "internal_error", "Dashboard page unavailable")
                return
            query = self.path.split("?", 1)[1] if "?" in self.path else ""
            try:
                values = [
                    value for key, value in parse_qsl(query, keep_blank_values=True)
                    if key == BOOTSTRAP_PARAM
                ]
            except Exception:
                values = []
            if len(values) == 1 and self.server.consume_bootstrap_nonce(values[0]):
                text = page.decode("utf-8")
                meta = (
                    f'<meta name="{DAEMON_TOKEN_META}" '
                    f'content="{html.escape(self.server.token, quote=True)}">'
                )
                head_at = text.lower().find("<head>")
                if head_at >= 0:
                    insert_at = head_at + len("<head>")
                    text = text[:insert_at] + meta + text[insert_at:]
                    page = text.encode("utf-8")
            self._send_bytes(
                200,
                page,
                "text/html; charset=utf-8",
                no_store=True,
                headers={
                    "Referrer-Policy": "no-referrer",
                    "X-Content-Type-Options": "nosniff",
                },
            )
            return
        if path_only == RUNS_PATH or path_only.startswith(RUNS_PATH + "/"):
            self._serve_runs_get(path_only)
            return
        super().do_GET()

    def _serve_runs_get(self, path_only: str) -> None:
        manager = getattr(self.server, "run_manager", None)
        if manager is None:
            self._reject(503, "unavailable", "Run service is not available")
            return
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        try:
            params = dict(parse_qsl(query, keep_blank_values=True))
        except Exception:
            self._reject(400, "bad_request", "Malformed query")
            return
        tail = path_only[len(RUNS_PATH):].strip("/")
        if not tail:
            try:
                limit = int(params.get("limit", "20"))
            except ValueError:
                self._reject(400, "bad_request", "limit must be an integer")
                return
            status = params.get("status") or None
            self._send_json(200, {"ok": True, "runs": manager.list(limit=limit, status=status)})
            return
        parts = tail.split("/")
        run_id = parts[0]
        if len(parts) == 1:
            run = manager.get(run_id)
            if run is None:
                self._reject(404, "not_found", "No such run")
                return
            self._send_json(200, {"ok": True, "run": run})
            return
        if len(parts) == 2 and parts[1] == "events":
            try:
                after = max(0, int(params.get("after", "0")))
            except ValueError:
                self._reject(400, "bad_request", "after must be an integer")
                return
            wait_seconds = 0.0
            if params.get("wait") == "1":
                try:
                    wait_seconds = float(params.get("timeout", "25"))
                except ValueError:
                    self._reject(400, "bad_request", "timeout must be a number")
                    return
                wait_seconds = max(0.0, min(wait_seconds, 25.0))
            run, events = manager.wait_events(run_id, after=after, wait_seconds=wait_seconds)
            if run is None:
                self._reject(404, "not_found", "No such run")
                return
            last_seq = events[-1]["seq"] if events else after
            self._send_json(200, {"ok": True, "run": run, "events": events, "last_seq": last_seq})
            return
        self._reject(404, "not_found", "No such run route")

    def do_POST(self) -> None:  # noqa: N802 -- http.server naming
        if not self._authorized("POST"):
            return
        if self.path.split("?", 1)[0] == SHUTDOWN_PATH:
            # An authenticated local client (the desktop shell that owns this
            # daemon) can ask for an orderly exit. This control route never
            # reaches the parent's settings or chat handlers.
            try:
                length = int(self.headers.get("Content-Length", "0") or "0")
            except (TypeError, ValueError):
                length = -1
            if length < 0 or length > 1024:
                self._reject(400, "bad_request", "Malformed request")
                return
            payload: dict[str, Any] = {}
            if length:
                try:
                    parsed = json.loads(self.rfile.read(length).decode("utf-8"))
                except (UnicodeError, ValueError):
                    parsed = {}
                if isinstance(parsed, dict):
                    payload = parsed
            cancel_active = payload.get("cancel") is True
            manager = getattr(self.server, "run_manager", None)
            coordinator = getattr(self.server, "coordinator", None)
            with self.server._shutdown_lock:
                if coordinator is not None:
                    coordinator.begin_drain()
                self.server.info.state = "draining"
                home = getattr(self.server, "home", None)
                if home:
                    try:
                        write_discovery(discovery_path(home), self.server.info)
                    except OSError:
                        pass
                if manager is not None:
                    manager.begin_drain(cancel=cancel_active)
                if coordinator is not None and cancel_active:
                    coordinator.cancel_active()

            active = manager.count_active() if manager is not None else 0
            active_by_kind = (coordinator.active() if coordinator is not None else {})
            active_total = (coordinator.active_count()
                            if coordinator is not None else active)
            if active_total > 0:
                # The daemon owns the whole drain.  The desktop gets the
                # category counts and waits; it never guesses from run rows.
                self._send_json(
                    202,
                    {"ok": True, "stopping": False, "deferred": True,
                     "active_runs": active, "active": active_by_kind,
                     "draining": True, "cancel_requested": cancel_active},
                )
                try:
                    self.wfile.flush()
                except OSError:
                    pass

                with self.server._shutdown_lock:
                    start_watcher = not self.server._idle_watch_started
                    self.server._idle_watch_started = True
                if start_watcher:
                    def _stop_when_idle() -> None:
                        try:
                            if coordinator is not None:
                                coordinator.wait_idle()
                            elif manager is not None:
                                manager.wait_for_idle()
                        finally:
                            self.server.shutdown()

                    threading.Thread(target=_stop_when_idle, daemon=True, name="lingxi-idle-shutdown").start()
                return
            self._send_json(200, {"ok": True, "stopping": True, "draining": True})
            try:
                self.wfile.flush()
            except OSError:
                pass
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if self.path.split("?", 1)[0] == BOOTSTRAP_PATH:
            if (bool(getattr(self.server.coordinator, "draining", False))
                    or self.server.info.state == "draining"):
                self._reject(503, "draining", "Lingxi is finishing its current work")
                return
            try:
                length = int(self.headers.get("Content-Length", "0") or "0")
            except (TypeError, ValueError):
                length = -1
            if length < 0 or length > 1024:
                self._reject(400, "bad_request", "Malformed request")
                return
            if length:
                self.rfile.read(length)
            self._send_json(
                200,
                {"ok": True, "nonce": self.server.issue_bootstrap_nonce(), "expires_in": 90},
            )
            return
        path_only = self.path.split("?", 1)[0]
        if path_only == "/api/query":
            # The browser dashboard exposes a read-only SQL console; the
            # daemon's desktop surface does not need arbitrary schema queries.
            # Keep this route fail-closed here (never reaches the parent).
            self._reject(403, "sql_console_disabled", "SQL console is disabled in daemon mode")
            return
        if path_only == RUNS_PATH or path_only.startswith(RUNS_PATH + "/"):
            self._serve_runs_post(path_only)
            return
        if path_only == "/api/workbench":
            # Parent dispatch implements the closed-set workbench RPC; auth
            # (Host/Origin/token) has already passed above.
            self._serve_workbench()
            return
        if path_only == "/api/chat/stream":
            manager = getattr(self.server, "run_manager", None)
            if manager is not None:
                self._serve_legacy_chat_stream(manager)
                return
        super().do_POST()

    def _serve_legacy_chat_stream(self, manager: Any) -> None:
        """Keep the existing dashboard contract while executing as a durable run.

        The SSE connection is only a reader: if the window disappears the run
        worker keeps going and its complete event log stays in SQLite. A retry
        with the same Idempotency-Key returns the original run.
        """
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except (TypeError, ValueError):
            length = -1
        if length < 0 or length > 1_000_000:
            self._reject(400, "bad_request", "Malformed request body")
            return
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeError, ValueError):
            payload = None
        if not isinstance(payload, dict) or (
            "message" in payload and not isinstance(payload.get("message"), str)
        ):
            self._reject(400, "bad_request", "message must be a string")
            return
        message = (payload.get("message") or "").strip()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        def write(kind: str, ev: dict[str, Any]) -> bool:
            try:
                self.wfile.write(
                    f"data: {json.dumps({'kind': kind, **ev}, default=str)}\n\n".encode()
                )
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                return False

        if not message:
            write("done", {"error": "empty message"})
            return
        key = (self.headers.get("Idempotency-Key") or "").strip()
        if not key or len(key) > 128:
            key = "legacy-" + secrets.token_hex(12)
        from lingxi.daemon.runs import RunError

        try:
            run, _created = manager.submit(message, key, "dashboard",
                                           payload.get("session_id") or "")
        except RunError as exc:
            write("done", {"error": exc.message})
            return
        run_id = run["id"]
        after = 0
        saw_done = False
        while True:
            current, events = manager.wait_events(run_id, after=after, wait_seconds=25.0)
            if current is None:
                write("done", {"error": "run disappeared"})
                return
            for event in events:
                after = int(event.get("seq", after))
                kind = str(event.pop("kind", "token"))
                event.pop("seq", None)
                if kind == "done":
                    saw_done = True
                    if not write("done", event):
                        return
                elif kind in ("run_error", "run_cancelled", "run_interrupted"):
                    if not saw_done and not write("done", {"error": event.get("error") or kind}):
                        return
                    saw_done = True
                elif not write(kind, event):
                    return
            if current["terminal"] and after >= manager.last_seq(run_id):
                if not saw_done:
                    write("done", {"error": current.get("error") or "run ended"})
                return

    def _serve_runs_post(self, path_only: str) -> None:
        manager = getattr(self.server, "run_manager", None)
        if manager is None:
            self._reject(503, "unavailable", "Run service is not available")
            return
        payload = self._read_json(max_bytes=1_000_000)
        if payload is None:
            self._reject(400, "bad_request", "Expected a JSON object body")
            return
        if path_only == RUNS_PATH:
            from lingxi.daemon.runs import RunError

            try:
                run, created = manager.submit(
                    payload.get("message"), payload.get("idempotency_key"),
                    payload.get("source", "dashboard"), payload.get("session_id") or ""
                )
            except RunError as exc:
                code = {400: "bad_request", 409: "conflict", 429: "too_many_runs", 503: "unavailable"}.get(
                    exc.status, "bad_request"
                )
                self._reject(exc.status, code, exc.message)
                return
            status = 201 if created else 200
            self._send_json(status, {"ok": True, "created": created, "run": run})
            return
        tail = path_only[len(RUNS_PATH):].strip("/")
        parts = tail.split("/")
        if len(parts) == 2 and parts[1] == "cancel":
            run = manager.cancel(parts[0])
            if run is None:
                self._reject(404, "not_found", "No such run")
                return
            self._send_json(200, {"ok": True, "run": run})
            return
        self._reject(404, "not_found", "No such run route")


def make_server(
    token: str | None = None,
    port: int = 0,
    host: str = "127.0.0.1",
    run_manager: Any = None,
) -> tuple[DaemonHTTPServer, DaemonInfo]:
    """Bind a loopback daemon server and return it with its discovery info."""
    if host not in _LOOPBACK_BIND_HOSTS:
        raise ValueError("daemon server binds loopback hosts only")
    if token is None:
        token = new_token()
    if not isinstance(token, str) or not token:
        raise ValueError("daemon token must be a non-empty string")
    server = DaemonHTTPServer((host, int(port)), DaemonHandler, token=token)
    server.run_manager = run_manager
    return server, server.info


__all__ = ["DaemonHTTPServer", "DaemonHandler", "make_server"]
