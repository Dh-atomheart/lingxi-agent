"""Local desktop daemon: a loopback-only, token-protected dashboard server.

The ordinary dashboard is an unauthenticated local tool.  The daemon reuses
its handlers and static frontend, but adds explicit authentication, discovery
and single-instance lifecycle so a desktop shell can talk to it safely.

Submodules stay lazy at package import: auth/discovery/lifecycle depend only
on the standard library, while server/runtime pull in the dashboard.
"""

from __future__ import annotations

__all__ = ["auth", "cli", "discovery", "lifecycle", "protocol", "runtime", "server"]
