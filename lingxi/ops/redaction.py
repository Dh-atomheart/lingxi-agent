"""One place that keeps credentials out of messages, logs and catalog errors."""

from __future__ import annotations

import os
import re

_SECRET_NAME = re.compile(r"(_API_KEY|_KEY|_TOKEN|_SECRET|_PASSWORD)$", re.IGNORECASE)
_SECRET_VALUE = re.compile(
    r"(?i)(bearer|api[-_ ]?key|x-api-key)(\s*[:=]?\s*)[A-Za-z0-9._\-]{6,}")


def redact(text: str, *, extra: tuple[str, ...] = ()) -> str:
    value = str(text or "")
    candidates = [secret for secret in extra if secret and len(secret) >= 6]
    for name, secret in os.environ.items():
        if secret and len(secret) >= 6 and _SECRET_NAME.search(name):
            candidates.append(secret)
    for secret in sorted(set(candidates), key=len, reverse=True):
        value = value.replace(secret, "***")
    return _SECRET_VALUE.sub(r"\1\2***", value)


class Secret:
    """A credential that cannot leak through ordinary formatting."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __bool__(self) -> bool:
        return bool(self._value)

    def __str__(self) -> str:
        return "<redacted>"

    __repr__ = __str__
