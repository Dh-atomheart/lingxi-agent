"""Discovery file and process liveness helpers for the daemon.

The discovery file is written atomically into the Lingxi home with private
permissions.  It contains the bearer token by design, so helpers never print
it and the dataclass keeps it out of repr().
"""

from __future__ import annotations

import json
import math
import os
import re
import secrets
import subprocess
from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

from lingxi.daemon.auth import token_matches
from lingxi.daemon.protocol import DISCOVERY_FILENAME, PROTOCOL_VERSION

_REQUIRED_FIELDS = ("pid", "port", "protocol", "token", "started_at")
_WINDOWS_NO_WINDOW = 0x08000000


@lru_cache(maxsize=1)
def _windows_user_sid() -> str:
    """Current user's SID, for an explicit private DACL on daemon.json."""
    try:
        result = subprocess.run(
            ["whoami", "/user", "/fo", "csv", "/nh"],
            capture_output=True, timeout=15, creationflags=_WINDOWS_NO_WINDOW,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PermissionError("cannot resolve the current Windows user") from exc
    match = re.search(rb"S-\d-\d+(?:-\d+)+", result.stdout)
    if result.returncode != 0 or match is None:
        raise PermissionError("cannot resolve the current Windows user")
    return match.group(0).decode("ascii")


def _harden_windows_acl(path: Path) -> None:
    """Replace inherited ACEs with current user, SYSTEM and Administrators.

    ``chmod`` on Windows only changes the read-only bit, so the discovery file
    (which carries the bearer token) would otherwise inherit whatever ACL the
    home directory has. If Windows cannot apply the private DACL, writing the
    token fails closed rather than leaving it readable by other local users.
    """
    sid = _windows_user_sid()
    try:
        result = subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r",
             f"*{sid}:(F)", "*S-1-5-18:(F)", "*S-1-5-32-544:(F)"],
            capture_output=True, timeout=15, creationflags=_WINDOWS_NO_WINDOW,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise PermissionError("cannot protect daemon discovery permissions") from exc
    if result.returncode != 0:
        raise PermissionError("cannot protect daemon discovery permissions")


@dataclass
class DaemonInfo:
    """Discovery record, with read-only mapping access for dict-style callers."""

    pid: int
    port: int
    protocol: int
    token: str = field(repr=False)
    started_at: str | int | float
    home: str | None = None
    version: str | None = None
    state: str = "ready"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def keys(self) -> list[str]:
        return list(self.to_dict())

    def items(self) -> list[tuple[str, Any]]:
        return list(self.to_dict().items())

    def values(self) -> list[Any]:
        return list(self.to_dict().values())

    def __contains__(self, key: object) -> bool:
        return isinstance(key, str) and key in self.to_dict()


def discovery_path(home: str | os.PathLike[str]) -> Path:
    return Path(home) / DISCOVERY_FILENAME


def _valid_pid(value: object) -> bool:
    return not isinstance(value, bool) and isinstance(value, int) and value > 0


def _valid_port(value: object) -> bool:
    return not isinstance(value, bool) and isinstance(value, int) and 1 <= value <= 65535


def _valid_started_at(value: object) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, bool):
        return False
    return isinstance(value, (int, float)) and math.isfinite(value)


def _coerce_payload(info: object) -> dict[str, Any]:
    if isinstance(info, DaemonInfo):
        data: Mapping[str, Any] = info.to_dict()
    elif isinstance(info, Mapping):
        data = info
    else:
        raise TypeError("daemon info must be a DaemonInfo or mapping")
    for name in _REQUIRED_FIELDS:
        if name not in data:
            raise ValueError(f"daemon info is missing {name!r}")
    if not _valid_pid(data["pid"]):
        raise ValueError("invalid pid")
    if not _valid_port(data["port"]):
        raise ValueError("invalid port")
    if isinstance(data["protocol"], bool) or not isinstance(data["protocol"], int):
        raise TypeError("invalid protocol")
    token = data["token"]
    if not isinstance(token, str) or not token:
        raise ValueError("invalid token")
    started_at = data["started_at"]
    if isinstance(started_at, datetime):
        started_at = started_at.isoformat()
    if not _valid_started_at(started_at):
        raise ValueError("invalid started_at")
    payload: dict[str, Any] = {
        "pid": data["pid"],
        "port": data["port"],
        "protocol": data["protocol"],
        "token": token,
        "started_at": started_at,
    }
    state = data.get("state", "ready")
    if state not in ("ready", "draining"):
        raise ValueError("invalid state")
    payload["state"] = state
    for optional in ("home", "version"):
        value = data.get(optional)
        if value is not None:
            if optional == "home" and isinstance(value, os.PathLike):
                payload[optional] = os.fspath(value)
                continue
            if not isinstance(value, str):
                raise ValueError(f"invalid {optional}")
            payload[optional] = value
    return payload


def write_discovery(path: str | os.PathLike[str], info: object) -> None:
    """Atomically write the discovery JSON with mode 0600 on POSIX."""
    target = Path(path)
    payload = _coerce_payload(info)
    text = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(
        f".{target.name}.{os.getpid()}.{secrets.token_hex(8)}.tmp"
    )
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    fd = os.open(temp, flags, 0o600)
    try:
        if os.name == "nt":
            _harden_windows_acl(temp)
        else:
            try:
                os.chmod(temp, 0o600)
            except OSError:
                pass
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            fd = -1
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def read_discovery(path: str | os.PathLike[str]) -> DaemonInfo | None:
    """Read a valid discovery record, or None for missing, corrupt or partial files."""
    try:
        raw = Path(path).read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, UnicodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    if any(name not in data for name in _REQUIRED_FIELDS):
        return None
    if not _valid_pid(data["pid"]) or not _valid_port(data["port"]):
        return None
    if isinstance(data["protocol"], bool) or not isinstance(data["protocol"], int):
        return None
    if not isinstance(data["token"], str) or not data["token"]:
        return None
    if not _valid_started_at(data["started_at"]):
        return None
    home = data.get("home")
    version = data.get("version")
    state = data.get("state", "ready")
    if home is not None and not isinstance(home, str):
        return None
    if version is not None and not isinstance(version, str):
        return None
    if state not in ("ready", "draining"):
        return None
    try:
        return DaemonInfo(
            pid=data["pid"],
            port=data["port"],
            protocol=data["protocol"],
            token=data["token"],
            started_at=data["started_at"],
            home=home,
            version=version,
            state=state,
        )
    except (TypeError, ValueError):
        return None


def remove_discovery(path: str | os.PathLike[str], token: str | None = None) -> bool:
    """Remove the file; with ``token``, only when its token still matches."""
    target = Path(path)
    if token is not None:
        info = read_discovery(target)
        if info is None:
            return False
        if not isinstance(token, str) or not token:
            return False
        if not token_matches(info.token, token):
            return False
    try:
        target.unlink()
        return True
    except FileNotFoundError:
        return False


def pid_alive(pid: int) -> bool:
    """Return whether ``pid`` names a live process without signalling it."""
    if not _valid_pid(pid):
        return False
    if pid == os.getpid():
        return True
    if os.name == "nt":
        return _pid_alive_windows(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _pid_alive_windows(pid: int) -> bool:
    # os.kill(pid, 0) on Windows calls TerminateProcess; never use it as a probe.
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        open_process.restype = wintypes.HANDLE
        wait = kernel32.WaitForSingleObject
        wait.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        wait.restype = wintypes.DWORD
        close = kernel32.CloseHandle
        close.argtypes = (wintypes.HANDLE,)
        close.restype = wintypes.BOOL

        synchronize = 0x00100000
        query_limited = 0x1000
        handle = open_process(synchronize | query_limited, False, pid)
        if not handle:
            error = ctypes.get_last_error()
            # Access denied means the process exists but belongs to someone else.
            return error == 5
        try:
            result = wait(handle, 0)
            return result == 0x102  # WAIT_TIMEOUT: still running
        finally:
            close(handle)
    except Exception:
        return False


__all__ = [
    "PROTOCOL_VERSION",
    "DaemonInfo",
    "discovery_path",
    "pid_alive",
    "read_discovery",
    "remove_discovery",
    "write_discovery",
]
