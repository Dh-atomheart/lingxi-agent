"""Where a configured provider URL is allowed to send credentials.

This is not a sandbox for a hostile local process: a program that can edit the
environment can also read the key.  It prevents the much more common accident
where a leftover URL or a redirect pairs one provider's credential with a
different origin, and it refuses plaintext transport outside loopback.
"""

from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlsplit

_LOOPBACK = {"localhost", "127.0.0.1", "::1"}
_SECRET_QUERY = re.compile(
    r"(api[-_]?key|token|secret|password|signature|credential)", re.IGNORECASE)


class EndpointPolicyError(ValueError):
    """A configured endpoint may not receive this provider's credential."""


def validate_endpoint(value: str | None, *, field: str = "base URL") -> str | None:
    """Return a canonical-enough URL or raise with the reason it is refused."""
    if value is None or not str(value).strip():
        return None
    raw = str(value).strip()
    if any(ch.isspace() for ch in raw):
        raise EndpointPolicyError(f"{field} must not contain spaces or line breaks")
    try:
        parts = urlsplit(raw)
        port = parts.port          # touch it: a malformed port raises here
    except ValueError as exc:
        raise EndpointPolicyError(f"{field} is not a valid URL: {exc}") from exc
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise EndpointPolicyError(f"{field} must use https (or http on loopback)")
    if not parts.hostname:
        raise EndpointPolicyError(f"{field} has no host")
    if parts.username is not None or parts.password is not None:
        raise EndpointPolicyError(f"{field} must not contain a username or password")
    host = parts.hostname.lower()
    if scheme == "http" and host not in _LOOPBACK:
        raise EndpointPolicyError(
            f"{field} uses plaintext http for a non-loopback host; use https")
    for name, _ in parse_qsl(parts.query, keep_blank_values=True):
        if _SECRET_QUERY.search(name):
            raise EndpointPolicyError(
                f"{field} must not put a credential in the query string")
    if parts.fragment:
        raise EndpointPolicyError(f"{field} must not contain a fragment")
    # Keep the provider's path and harmless query intact.  Only normalise the
    # scheme/host and trailing slash, which no SDK semantics depend on.
    netloc = f"[{host}]" if ":" in host and not host.startswith("[") else host
    if port is not None and not ((scheme == "https" and port == 443)
                                 or (scheme == "http" and port == 80)):
        netloc = f"{netloc}:{port}"
    query = f"?{parts.query}" if parts.query else ""
    return f"{scheme}://{netloc}{parts.path.rstrip('/')}{query}"


def approval_of(endpoint: str | None) -> dict:
    """A small record to display before using a non-default endpoint.

    The actual user confirmation lives in configuration/UI; this helper keeps
    the identity clear and makes it impossible to mistake a URL string for an
    approval grant.
    """
    from urllib.parse import urlsplit

    if not endpoint:
        return {"kind": "sdk-default", "origin": ""}
    p = urlsplit(endpoint)
    origin = f"{p.scheme}://{p.netloc}"
    return {"kind": "configured", "origin": origin}
