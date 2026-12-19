"""Request authentication for the local daemon (pure, fail-closed helpers).

The daemon listens only on loopback, but loopback still accepts connections
from every local process and from a browser via DNS rebinding or cross-site
POSTs.  Every request therefore passes three checks in order: the Host header
must name this exact loopback port, a present Origin must be one of the three
loopback origins, and protected routes need the per-process token.

Public surface is deliberately tiny: GET /api/health, the static dashboard
shell at GET / (served verbatim, never with a token in it) and safe GET
/static/* files need no token.  The desktop bootstrap receives its token in a
URL fragment, which browsers never send to a server, and keeps it for reloads
in sessionStorage.  Ambiguous shapes are never treated as public.
"""

from __future__ import annotations

import hmac
import re
import secrets

from lingxi.daemon.protocol import (
    AUTH_SCHEME,
    AUTHORIZATION_HEADER,
    HEALTH_PATH,
    TOKEN_HEADER,
)

PUBLIC_GET_PATHS = frozenset({HEALTH_PATH, "/"})

_BAD_TARGET_CHARS = re.compile(r"[\x00-\x1f\x7f\\]")


def new_token() -> str:
    """Return a fresh 256-bit URL-safe bearer token."""
    return secrets.token_urlsafe(32)


def token_matches(expected: object, supplied: object) -> bool:
    """Constant-time token comparison; empty or non-string values never match."""
    if not isinstance(expected, str) or not isinstance(supplied, str):
        return False
    if not expected or not supplied:
        return False
    try:
        return hmac.compare_digest(expected.encode("utf-8"), supplied.encode("utf-8"))
    except (UnicodeError, TypeError):
        return False


def _header_values(headers: object, name: str) -> list[object] | None:
    """All values for one header, case-insensitively; None if headers are unusable."""
    if headers is None:
        return []
    try:
        items = headers.items()
    except Exception:
        return None
    wanted = name.lower()
    values: list[object] = []
    try:
        for key, value in items:
            if isinstance(key, str) and key.lower() == wanted:
                values.append(value)
    except Exception:
        return None
    return values


def _clean_token_value(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    # HTTP OWS is SP/HTAB only. str.strip() also eats vertical-tab and other
    # Unicode whitespace, which could quietly turn a malformed header into a
    # matching token; anything else non-printable must fail below.
    value = value.strip(" \t")
    if not value:
        return None
    if any(ch.isspace() or ord(ch) < 33 or ord(ch) == 127 for ch in value):
        return None
    return value


def extract_token(headers: object) -> str | None:
    """Extract one unambiguous token from X-Lingxi-Token or Authorization: Bearer.

    Two credential headers are accepted only when both are valid and identical;
    duplicates or malformed values fail closed.
    """
    x_values = _header_values(headers, TOKEN_HEADER)
    auth_values = _header_values(headers, AUTHORIZATION_HEADER)
    if x_values is None or auth_values is None:
        return None

    token: str | None = None
    if x_values:
        if len(x_values) != 1:
            return None
        token = _clean_token_value(x_values[0])
        if token is None:
            return None

    if auth_values:
        if len(auth_values) != 1 or not isinstance(auth_values[0], str):
            return None
        parts = auth_values[0].strip(" \t").split(None, 1)
        if len(parts) != 2 or parts[0].lower() != AUTH_SCHEME.lower():
            return None
        bearer = _clean_token_value(parts[1])
        if bearer is None:
            return None
        if token is not None and not token_matches(token, bearer):
            return None
        token = bearer

    return token


def allowed_hosts(port: int) -> frozenset[str]:
    """The closed set of Host header values for a server on loopback ``port``."""
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return frozenset()
    suffix = str(port)
    return frozenset({
        f"127.0.0.1:{suffix}",
        f"localhost:{suffix}",
        f"[::1]:{suffix}",
    })


def host_allowed(headers: object, port: int) -> bool:
    """True only for exactly one clean Host header in the loopback allowlist."""
    values = _header_values(headers, "Host")
    if values is None or len(values) != 1:
        return False
    host = values[0]
    if not isinstance(host, str):
        return False
    if host != host.strip() or any(ch in host for ch in "\r\n\t /@\\"):
        return False
    return host.lower() in allowed_hosts(port)


def origin_allowed(origin: str | None, port: int) -> bool:
    """No Origin (CLI) is fine; a present Origin must be this loopback origin."""
    if origin is None:
        return True
    if not isinstance(origin, str) or not origin or origin != origin.strip():
        return False
    if any(ord(ch) < 33 or ord(ch) == 127 for ch in origin):
        return False
    expected = {
        f"http://{host}" for host in allowed_hosts(port)
    }
    return origin.lower() in expected


def _origin_header_allowed(headers: object, port: int) -> bool:
    values = _header_values(headers, "Origin")
    if values is None:
        return False
    if not values:
        return True
    if len(values) != 1 or not isinstance(values[0], str):
        return False
    return origin_allowed(values[0], port)


def _target_path(path: str) -> str | None:
    """Return the path of an origin-form request target, or None if malformed."""
    if not isinstance(path, str) or not path.startswith("/"):
        return None
    if _BAD_TARGET_CHARS.search(path):
        return None
    return path.split("?", 1)[0]


def _safe_public_static(path_only: str) -> bool:
    """Only clean GET /static/<relative file> shapes may skip authentication."""
    if not path_only.startswith("/static/"):
        return False
    rel = path_only[len("/static/"):]
    if not rel or rel.startswith("/") or rel.endswith("/"):
        return False
    if any(ch in rel for ch in "%#"):
        return False
    segments = rel.split("/")
    return not any(segment in ("", ".", "..") for segment in segments)


def _public_allowlist(public_paths: object) -> frozenset[str]:
    if isinstance(public_paths, str):
        return frozenset({public_paths})
    try:
        return frozenset(p for p in public_paths if isinstance(p, str))
    except Exception:
        return frozenset()


def _credential_header_present(headers: object) -> bool:
    for name in (TOKEN_HEADER, AUTHORIZATION_HEADER):
        values = _header_values(headers, name)
        if values is None or bool(values):
            return True
    return False


def authorize(
    method: str,
    path: str,
    headers: object,
    token: str,
    port: int,
    public_paths: object = PUBLIC_GET_PATHS,
) -> tuple[int, str, str] | None:
    """Return None when a request may proceed, else ``(status, code, message)``.

    Host and Origin are checked before the token, including on public routes.
    Unknown or malformed shapes are left on the token-required side of the gate.
    """
    if not host_allowed(headers, port):
        return 403, "host_not_allowed", "Host is not allowed"
    if not _origin_header_allowed(headers, port):
        return 403, "origin_not_allowed", "Origin is not allowed"
    if not isinstance(token, str) or not token:
        return 401, "unauthorized", "Authentication required"
    if not isinstance(method, str):
        return 400, "bad_request", "Malformed request"
    path_only = _target_path(path)
    if path_only is None:
        return 400, "bad_request", "Malformed request target"
    method_upper = method.upper()

    if method_upper == "GET":
        if path_only in _public_allowlist(public_paths):
            return None
        if _safe_public_static(path_only):
            return None

    supplied = extract_token(headers)
    if _credential_header_present(headers) and token_matches(token, supplied):
        return None
    return 401, "unauthorized", "Authentication required"
