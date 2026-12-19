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
from lingxi.daemon.discovery import DaemonInfo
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
        self._send_json(
            200,
            {
                "ok": True,
                "app": APP_ID,
                "protocol": PROTOCOL_VERSION,
                "pid": info.pid,
                "version": info.version,
                "started_at": info.started_at,
            },
        )

    def _serve_meta(self) -> None:
        info = self.server.info
        self._send_json(
            200,
            {
                "app": APP_ID,
                "protocol": PROTOCOL_VERSION,
                "pid": info.pid,
                "version": info.version,
                "started_at": info.started_at,
            },
        )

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
        super().do_GET()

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
            if length:
                self.rfile.read(length)
            self._send_json(200, {"ok": True, "stopping": True})
            try:
                self.wfile.flush()
            except OSError:
                pass
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if self.path.split("?", 1)[0] == BOOTSTRAP_PATH:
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
        super().do_POST()


def make_server(
    token: str | None = None,
    port: int = 0,
    host: str = "127.0.0.1",
) -> tuple[DaemonHTTPServer, DaemonInfo]:
    """Bind a loopback daemon server and return it with its discovery info."""
    if host not in _LOOPBACK_BIND_HOSTS:
        raise ValueError("daemon server binds loopback hosts only")
    if token is None:
        token = new_token()
    if not isinstance(token, str) or not token:
        raise ValueError("daemon token must be a non-empty string")
    server = DaemonHTTPServer((host, int(port)), DaemonHandler, token=token)
    return server, server.info


__all__ = ["DaemonHTTPServer", "DaemonHandler", "make_server"]
