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
from urllib.parse import urlsplit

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


def normalize_origin(value: object, *, allow_trailing_slash: bool = False) -> str | None:
    """One canonical ``scheme://host[:port]`` origin, or None if malformed.

    An Origin header never ends in ``/``; a configured origin may, so startup
    parsing opts in to accepting one trailing slash. Default ports are dropped
    and scheme/host are lowercased, the same shape a browser serializes.
    """
    if not isinstance(value, str) or not value or value != value.strip():
        return None
    if any(ord(ch) < 33 or ord(ch) == 127 for ch in value) or "\\" in value:
        return None
    if allow_trailing_slash and value.endswith("/"):
        value = value[:-1]
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if (scheme not in ("http", "https") or not parsed.netloc or parsed.path
            or parsed.query or parsed.fragment or parsed.username is not None
            or parsed.password is not None):
        return None
    host = parsed.hostname
    if not host or any(ch.isspace() or ch in "/\\@#%*" for ch in host):
        return None
    host_part = f"[{host}]" if ":" in host else host
    default = 443 if scheme == "https" else 80
    if port is not None and port != default:
        host_part += f":{port}"
    return f"{scheme}://{host_part}"


def _clean_extra_origins(extra_origins: object) -> tuple[str, ...]:
    """Only well-formed, already canonical extra origins ever widen the gate."""
    if extra_origins is None or isinstance(extra_origins, (str, bytes)):
        return ()
    try:
        values = tuple(extra_origins)
    except TypeError:
        return ()
    cleaned = []
    for value in values:
        normalized = normalize_origin(value)
        if normalized is not None:
            cleaned.append(normalized)
    return tuple(dict.fromkeys(cleaned))


def allowed_hosts(port: int, extra_origins: object = ()) -> frozenset[str]:
    """The closed set of Host header values for a server on ``port``.

    Loopback forms are always present. Extra full origins are only for an
    explicitly configured non-loopback dashboard behind its own auth proxy;
    daemon callers pass none and keep the loopback-only set.
    """
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return frozenset()
    suffix = str(port)
    hosts = {
        f"127.0.0.1:{suffix}",
        f"localhost:{suffix}",
        f"[::1]:{suffix}",
    }
    for origin in _clean_extra_origins(extra_origins):
        hosts.add(origin.split("://", 1)[1])
    return frozenset(hosts)


def allowed_origins(port: int, extra_origins: object = ()) -> frozenset[str]:
    """Loopback origins for ``port`` plus any explicitly configured origins."""
    local_hosts = allowed_hosts(port)
    if not local_hosts:
        return frozenset()
    origins = {f"http://{host}" for host in local_hosts}
    origins.update(_clean_extra_origins(extra_origins))
    return frozenset(origins)


def host_allowed(headers: object, port: int, extra_origins: object = ()) -> bool:
    """True only for exactly one clean Host header in the loopback allowlist."""
    values = _header_values(headers, "Host")
    if values is None or len(values) != 1:
        return False
    host = values[0]
    if not isinstance(host, str):
        return False
    if host != host.strip() or any(ch in host for ch in "\r\n\t /@\\"):
        return False
    return host.lower() in allowed_hosts(port, extra_origins)


def origin_allowed(origin: str | None, port: int, extra_origins: object = ()) -> bool:
    """No Origin (CLI) is fine; a present Origin must be this loopback origin."""
    if origin is None:
        return True
    normalized = normalize_origin(origin)
    return normalized is not None and normalized in allowed_origins(port, extra_origins)


def origin_matches_host(origin: str | None, host: object, port: int,
                        extra_origins: object = ()) -> bool:
    """Require one allowed Origin to name the same host as the request Host.

    Missing Origin is the CLI/script case. A present origin that is allowed for
    another configured host is refused: these dashboard requests are not a
    cross-origin API.
    """
    if not isinstance(host, str) or not host or host != host.strip():
        return False
    allowed = allowed_hosts(port, extra_origins)
    if host.lower() not in allowed:
        return False
    if origin is None:
        return True
    normalized = normalize_origin(origin)
    return (normalized is not None and normalized in allowed_origins(port, extra_origins)
            and normalized.split("://", 1)[1] == host.lower())


def _origin_header_allowed(headers: object, port: int, extra_origins: object = ()) -> bool:
    values = _header_values(headers, "Origin")
    if values is None:
        return False
    if not values:
        return True
    if len(values) != 1 or not isinstance(values[0], str):
        return False
    return origin_allowed(values[0], port, extra_origins)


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
