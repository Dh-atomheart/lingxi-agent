"""Single-instance lock for the daemon (Windows msvcrt / POSIX flock)."""

from __future__ import annotations

import errno
import os
import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import TracebackType
from typing import Self


class AlreadyRunning(RuntimeError):
    """Raised when entering InstanceLock while another instance holds it."""


class ShutdownRequested(RuntimeError):
    """A new unit of work was refused after draining began."""


@dataclass
class _Lease:
    kind: str
    cancel: threading.Event | None


class WorkLease:
    """An active-unit receipt; release is idempotent."""

    def __init__(self, coordinator: LifecycleCoordinator, token: str,
                 cancel: threading.Event | None = None) -> None:
        self._coordinator = coordinator
        self._token: str | None = token
        self.cancel = cancel

    def release(self) -> None:
        token, self._token = self._token, None
        if token is not None:
            self._coordinator._release(token)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        self.release()


class LifecycleCoordinator:
    """One process-wide account of work that must finish before exit.

    A lease covers a complete side-effecting unit, including delivery after a
    model turn.  Draining refuses new leases; it never pretends a blocking
    provider or tool can be forcibly stopped.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._changed = threading.Condition(self._lock)
        self._leases: dict[str, _Lease] = {}
        self._draining = False

    @property
    def draining(self) -> bool:
        with self._lock:
            return self._draining

    def begin_drain(self) -> None:
        with self._changed:
            self._draining = True
            self._changed.notify_all()

    def reject_new(self) -> None:
        """Refuse future leases without altering already-running work."""
        with self._changed:
            self._draining = True
            self._changed.notify_all()

    def active(self) -> dict[str, int]:
        with self._lock:
            counts: dict[str, int] = {}
            for lease in self._leases.values():
                counts[lease.kind] = counts.get(lease.kind, 0) + 1
            return counts

    def active_count(self) -> int:
        with self._lock:
            return len(self._leases)

    def acquire(self, kind: str, cancel: threading.Event | None = None) -> WorkLease:
        with self._lock:
            if self._draining:
                raise ShutdownRequested("the application is shutting down")
            token = uuid.uuid4().hex
            self._leases[token] = _Lease(kind, cancel)
            return WorkLease(self, token, cancel)

    @contextmanager
    def work(self, kind: str, cancel: threading.Event | None = None) -> Iterator[WorkLease]:
        lease = self.acquire(kind, cancel)
        try:
            yield lease
        finally:
            lease.release()

    def _release(self, token: str) -> None:
        with self._changed:
            if self._leases.pop(token, None) is not None:
                self._changed.notify_all()

    def cancel_active(self) -> int:
        with self._lock:
            events = [lease.cancel for lease in self._leases.values() if lease.cancel]
        for event in events:
            event.set()
        return len(events)

    def wait_idle(self, timeout: float | None = None) -> bool:
        deadline = None if timeout is None else time.monotonic() + max(0.0, timeout)
        with self._changed:
            while self._leases:
                if deadline is None:
                    self._changed.wait()
                    continue
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._changed.wait(timeout=remaining)
            return True


class InstanceLock:
    """A non-blocking per-process file lock held by an open descriptor."""

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)
        self._fd: int | None = None

    @property
    def locked(self) -> bool:
        return self._fd is not None

    def acquire(self) -> bool:
        if self._fd is not None:
            return True
        self.path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_RDWR | os.O_CREAT
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        fd = os.open(self.path, flags, 0o600)
        try:
            if os.name == "nt":
                if os.fstat(fd).st_size == 0:
                    os.write(fd, b"\0")
                os.lseek(fd, 0, os.SEEK_SET)
                import msvcrt

                try:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                except OSError as exc:
                    if (
                        exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK)
                        or getattr(exc, "winerror", None) in (33, 36)
                    ):
                        os.close(fd)
                        return False
                    raise
            else:
                import fcntl

                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError as exc:
                    if exc.errno in (errno.EACCES, errno.EAGAIN):
                        os.close(fd)
                        return False
                    raise
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        self._fd = fd
        return True

    def release(self) -> None:
        fd = self._fd
        if fd is None:
            return
        self._fd = None
        try:
            if os.name == "nt":
                import msvcrt

                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
            else:
                import fcntl

                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

    def __enter__(self) -> Self:
        if not self.acquire():
            raise AlreadyRunning(f"daemon lock already held: {self.path}")
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        self.release()
        return False


__all__ = [
    "AlreadyRunning", "InstanceLock", "LifecycleCoordinator",
    "ShutdownRequested", "WorkLease",
]
