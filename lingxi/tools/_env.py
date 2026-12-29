"""Shared env-stripping helper for delegate subprocesses.

pi (via delegate_task) and autorun (via workspace.autorun) both spawn
subprocesses that can read the full parent environment. A host application
that holds a secret the delegate has no business seeing can name it via
LINGXI_DELEGATE_ENV_DENY (comma-separated) to have it stripped from every
delegated subprocess.
"""

from __future__ import annotations

import os
import re

_DELEGATE_ENV_DENY_VAR = "LINGXI_DELEGATE_ENV_DENY"
_SECRET_NAME = re.compile(
    r"(?:^|_)(?:API_)?KEY(?:_|$)|TOKEN|SECRET|PASSWORD|CREDENTIAL", re.IGNORECASE)


def delegate_env_denylist() -> frozenset:
    """Names of env vars to strip, read from LINGXI_DELEGATE_ENV_DENY.

    Read at call time rather than import time, so a host application can set
    the policy after importing lingxi, and so the value cannot go stale in a
    long-running process.

    Note: env var names are matched exactly (case-sensitive) against the keys
    in os.environ. On Windows, environment variable names are case-insensitive
    at the OS level, but dict operations on the copy returned by
    delegate_env() are case-sensitive. Callers on Windows should ensure the
    names in LINGXI_DELEGATE_ENV_DENY match the casing used by the host
    application when setting the variable.
    """
    raw = os.getenv(_DELEGATE_ENV_DENY_VAR, "")
    return frozenset(name.strip() for name in raw.split(",") if name.strip())


def delegate_env() -> dict[str, str]:
    """Return a copy of os.environ with delegate-dangerous vars stripped.

    LINGXI_DELEGATE_ENV_DENY itself is deliberately NOT stripped: propagating it
    means a nested lingxi invocation inside the delegate inherits the same
    policy instead of silently losing it.
    """
    env = os.environ.copy()
    for key in sorted(set(delegate_env_denylist()) | {
            name for name in env if _SECRET_NAME.search(name)}):
        env.pop(key, None)
    # Keep the explicit policy for nested delegates; it is a policy, not a key.
    if _DELEGATE_ENV_DENY_VAR in os.environ:
        env[_DELEGATE_ENV_DENY_VAR] = os.environ[_DELEGATE_ENV_DENY_VAR]
    return env
