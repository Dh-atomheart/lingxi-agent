"""What is installed, and what is enabled (spec 021).

    <home>/plugins/installed.json      {"plugins": {"lingxi@lingxi-memory": {...}}}
    <home>/plugins/.store/<digest>/    one immutable plugin release
    <home>/plugins/.plans/<id>.json    one unconsumed release preview
    <home>/plugins/installs/...        pre-release legacy installs (still readable)

A plugin release is copied into a private folder, hashed there, and only then
moved to its content-addressed name. Activation switches the installed record
to that immutable generation. Nothing deletes or rewrites an older generation,
so a running session keeps the code and skill text it started with.

Reading these files opens nothing and connects nothing, so `lingxi connections`
and the first-run question can ask "is the Lingxi plugin installed?" freely.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import threading
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

from lingxi.plugins import manifest
from lingxi.plugins.manifest import Plugin

DIR = "plugins"
INSTALLED = "installed.json"
RELEASES = ".store"
PLANS = ".plans"
TEMP = ".tmp"
LOCK = ".lock"
PLAN_TTL = 24 * 60 * 60

# A plugin's or a marketplace's name becomes a folder name under
# <home>/plugins, so it may hold only these characters and may not start with
# a dot: "../../x" in somebody's catalog is a name too.
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_DIGEST = re.compile(r"^[0-9a-f]{64}$")
# VCS and dependency trees are not installable content. This is checked while
# listing, hashing and copying, so all three see the same set of files.
IGNORED = frozenset({".git", "node_modules"})


class UnsafePath(ValueError):
    """A name or a recorded path that would reach outside <home>/plugins."""


class IntegrityError(ValueError):
    """Installed or staged bytes do not match the digest that names them."""


def folder(home: Path) -> Path:
    return Path(home) / DIR


def valid_name(name: str) -> bool:
    return isinstance(name, str) and bool(_NAME.match(name)) and name not in (".", "..")


def valid_digest(value: object) -> bool:
    return isinstance(value, str) and bool(_DIGEST.match(value))


def inside(home: Path, relative: str) -> Path:
    """<home>/plugins/<relative>, or UnsafePath when it resolves elsewhere.

    Checked before every read, copy and delete, because a recorded path is an
    input and a stale folder is still somebody's data.
    """
    root = folder(home).resolve()
    target = (folder(home) / str(relative)).resolve()
    if not relative or root not in target.parents:
        raise UnsafePath(f"'{relative}' is not a folder inside {root}")
    return target


def release_path(home: Path, digest: str) -> Path:
    if not valid_digest(digest):
        raise IntegrityError("a release digest is 64 lowercase hex characters")
    return inside(home, f"{RELEASES}/{digest}")


def release_relative(digest: str) -> str:
    if not valid_digest(digest):
        raise IntegrityError("a release digest is 64 lowercase hex characters")
    return f"{RELEASES}/{digest}"


# --- small cross-process lock ----------------------------------------------------

_lock_guard = threading.Lock()
_home_locks: dict[str, threading.RLock] = {}


def _home_lock(home: Path) -> threading.RLock:
    key = str(folder(home).resolve())
    with _lock_guard:
        return _home_locks.setdefault(key, threading.RLock())


@contextlib.contextmanager
def locked(home: Path, timeout: float = 15.0):
    """Serialize read-modify-write of the install metadata across processes.

    POSIX uses flock; Windows uses msvcrt byte-range locking. Both are in the
    standard library. The per-home RLock also serializes threads that would
    otherwise both pass a process-wide advisory lock.
    """
    thread_lock = _home_lock(home)
    with thread_lock:
        path = folder(home) / LOCK
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
        if os.fstat(fd).st_size == 0:
            os.write(fd, b"\0")
        deadline = time.monotonic() + timeout
        try:
            if os.name == "nt":
                import msvcrt

                while True:
                    try:
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError("timed out waiting for the plugin store lock") from None
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                while True:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError("timed out waiting for the plugin store lock") from None
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


# --- durable small files ---------------------------------------------------------

def atomic_write(path: Path, text: str) -> None:
    """Replace one file without exposing a half-written version to readers."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as out:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
        # The directory entry is what survives a power loss on POSIX. Windows
        # does not expose a directory fsync through Python, so the file fsync
        # and atomic replace are the strongest portable guarantee.
        if os.name != "nt":
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read(home: Path) -> dict:
    """{key: record} for every installed plugin, enabled or not."""
    try:
        data = json.loads((folder(home) / INSTALLED).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    plugins = data.get("plugins") if isinstance(data, dict) else None
    return plugins if isinstance(plugins, dict) else {}


def write(home: Path, plugins: dict) -> None:
    path = folder(home) / INSTALLED
    atomic_write(path, json.dumps({"plugins": plugins}, indent=2) + "\n")


# --- content-addressed plugin releases ------------------------------------------

def release_files(root: Path) -> list[tuple[str, Path]]:
    """Every installable regular file, in a stable order, with its relative name.

    Symlinks and special files are refused rather than followed. The same walk
    feeds the digest and the copy, so ignored `.git` or `node_modules` trees
    cannot be hashed but omitted (or copied but unreviewed).
    """
    root = Path(root)
    if not root.is_dir():
        raise IntegrityError(f"{root} is not a plugin folder")
    files: list[tuple[str, Path]] = []
    for directory, dirnames, filenames in os.walk(root, followlinks=False):
        here = Path(directory)
        kept = []
        for name in sorted(dirnames):
            if name in IGNORED:
                continue
            candidate = here / name
            if candidate.is_symlink():
                raise IntegrityError(f"{candidate.relative_to(root)} is a link, not plugin content")
            kept.append(name)
        dirnames[:] = kept
        for name in sorted(filenames):
            if name in IGNORED:
                continue
            candidate = here / name
            try:
                mode = candidate.lstat().st_mode
            except OSError as exc:
                raise IntegrityError(f"cannot read {candidate.relative_to(root)}: {exc}") from exc
            if stat.S_ISLNK(mode):
                raise IntegrityError(f"{candidate.relative_to(root)} is a link, not plugin content")
            if not stat.S_ISREG(mode):
                raise IntegrityError(f"{candidate.relative_to(root)} is not a regular file")
            files.append((candidate.relative_to(root).as_posix(), candidate))
    files.sort(key=lambda item: item[0])
    return files


def release_digest(root: Path) -> str:
    """Full SHA-256 of the complete installable tree.

    Each path and its byte count are length-prefixed, then every byte is read.
    A file changing while it is hashed is refused rather than represented as a
    clean snapshot.
    """
    digest = hashlib.sha256(b"lingxi-plugin-release-v1\0")
    for relative, path in release_files(root):
        name = relative.encode("utf-8")
        try:
            with path.open("rb") as source:
                before = os.fstat(source.fileno())
                if not stat.S_ISREG(before.st_mode):
                    raise IntegrityError(f"{relative} is no longer a regular file")
                digest.update(len(name).to_bytes(8, "big") + name)
                digest.update(before.st_size.to_bytes(8, "big"))
                # Executable bits are installable behaviour too (a plugin may
                # ship a helper program). They are therefore inside consent.
                digest.update((stat.S_IMODE(before.st_mode) & 0o777).to_bytes(4, "big"))
                remaining = before.st_size
                while remaining:
                    chunk = source.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise IntegrityError(f"{relative} changed while it was being hashed")
                    digest.update(chunk)
                    remaining -= len(chunk)
                after = os.fstat(source.fileno())
                if after.st_size != before.st_size or after.st_mtime_ns != before.st_mtime_ns:
                    raise IntegrityError(f"{relative} changed while it was being hashed")
        except OSError as exc:
            raise IntegrityError(f"cannot read {relative}: {exc}") from exc
    return digest.hexdigest()


def _copy_files(source: Path, destination: Path) -> None:
    """Copy the files returned by `release_files`; never rewrite the source."""
    destination.mkdir(parents=True, exist_ok=True)
    for relative, path in release_files(source):
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        with path.open("rb") as reader, target.open("wb") as writer:
            shutil.copyfileobj(reader, writer, length=1024 * 1024)
        shutil.copystat(path, target)


def verify_release(home: Path, digest: str) -> Path:
    """The named release, or IntegrityError if its bytes no longer match."""
    if not valid_digest(digest):
        raise IntegrityError("a release digest is 64 lowercase hex characters")
    path = release_path(home, digest)
    if not path.is_dir():
        raise IntegrityError(f"the installed release {digest[:12]} is missing")
    actual = release_digest(path)
    if actual != digest:
        raise IntegrityError(
            f"the installed release {digest[:12]} changed on disk (found {actual[:12]})")
    return path


def stage_release(home: Path, source: Path) -> tuple[str, Path]:
    """Copy `source` into a private snapshot, then name it by its full digest.

    The snapshot exists and has been hashed before its name or preview is
    returned. A source swapped after that point can change only the source;
    activation reads this generation, never the source again.
    """
    temporary_root = folder(home) / TEMP
    temporary_root.mkdir(parents=True, exist_ok=True)
    temporary = temporary_root / f"release-{uuid.uuid4().hex}"
    try:
        _copy_files(Path(source), temporary)
        digest = release_digest(temporary)
        destination = folder(home) / RELEASES / digest
        destination.parent.mkdir(parents=True, exist_ok=True)
        with locked(home):
            if destination.exists():
                verify_release(home, digest)
                shutil.rmtree(temporary, ignore_errors=True)
            else:
                try:
                    os.replace(temporary, destination)
                except OSError:
                    # Another process may have installed the same digest
                    # between the check and the rename. Verify its copy rather
                    # than replacing it.
                    if not destination.exists():
                        raise
                    if release_digest(destination) != digest:
                        raise IntegrityError(f"release {digest[:12]} was written incorrectly")
                    shutil.rmtree(temporary, ignore_errors=True)
                else:
                    if os.name != "nt":
                        os.chmod(destination, 0o755)
        if release_digest(destination) != digest:
            raise IntegrityError(f"release {digest[:12]} changed while it was staged")
        return digest, destination
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise


# --- one-preview, one-activation plans -------------------------------------------

def _plan_path(home: Path, plan_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{16}", str(plan_id)):
        raise IntegrityError("invalid plugin plan id")
    return inside(home, f"{PLANS}/{plan_id}.json")


def save_plan(home: Path, plan: dict) -> str:
    plan = dict(plan)
    plan.setdefault("id", secrets.token_hex(8))
    plan.setdefault("created_at", int(time.time()))
    plan["digest"] = plan.get("digest", "")
    if not valid_digest(plan["digest"]):
        raise IntegrityError("a plan must name a complete release digest")
    path = _plan_path(home, plan["id"])
    atomic_write(path, json.dumps(plan, indent=2, sort_keys=True) + "\n")
    return plan["id"]


def read_plan(home: Path, plan_id: str) -> dict | None:
    try:
        data = json.loads(_plan_path(home, plan_id).read_text(encoding="utf-8"))
    except (OSError, ValueError, IntegrityError):
        return None
    return data if isinstance(data, dict) else None


def delete_plan(home: Path, plan_id: str) -> None:
    try:
        _plan_path(home, plan_id).unlink()
    except (FileNotFoundError, OSError, IntegrityError):
        pass


def pending_plans(home: Path, max_age: int | None = PLAN_TTL) -> list[dict]:
    directory = folder(home) / PLANS
    if not directory.is_dir():
        return []
    now = time.time()
    plans = []
    for path in sorted(directory.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not valid_digest(data.get("digest")):
            continue
        if max_age is not None and now - float(data.get("created_at") or 0) > max_age:
            continue
        plans.append(data)
    return plans


def token_for(plan: dict) -> str:
    return f"{plan['id']}:{plan['digest']}"


# --- installed records and verification -----------------------------------------

def load_plugin(home: Path, record: dict) -> tuple[Plugin | None, str | None]:
    """(plugin, why-not) with a full byte check for content-addressed installs.

    A record written before releases existed has no expected digest. It remains
    readable and is adopted as a generation on its next update; only a record
    with a digest can be called verified at load.
    """
    if not isinstance(record, dict):
        return None, "the installed record is not an object"
    try:
        path = inside(home, str(record.get("path", "")))
    except UnsafePath as exc:
        return None, str(exc)
    digest = record.get("digest")
    if digest:
        if not valid_digest(digest):
            return None, "the installed record has an invalid digest"
        try:
            if path != release_path(home, digest):
                raise IntegrityError("the recorded path is not this release's folder")
            verify_release(home, digest)
        except (OSError, IntegrityError, UnsafePath) as exc:
            return None, str(exc)
    try:
        plugin = manifest.load(path)
    except (OSError, ValueError) as exc:
        return None, str(exc)
    if plugin is None:
        return None, "its folder has no plugin manifest"
    if digest:
        try:
            # The files parsed above must still be the files that were named by
            # the approved digest. This closes the verify-then-open window.
            if release_digest(path) != digest:
                return None, "the installed release changed while it was being read"
        except IntegrityError as exc:
            return None, str(exc)
    if not digest:
        try:
            digest = release_digest(path)
        except IntegrityError as exc:
            return None, str(exc)
    plugin.digest = digest
    plugin.manifest_digest = str(record.get("manifest_digest") or "")
    return plugin, None


def enabled(home: Path) -> list[Plugin]:
    """Every enabled plugin whose verified folder loads, in install order."""
    out = []
    for record in read(home).values():
        if not isinstance(record, dict) or not record.get("enabled", True):
            continue
        plugin, _problem = load_plugin(home, record)
        if plugin is not None:
            out.append(plugin)
    return out


def servers(home: Path, plugins: list[Plugin] | None = None) -> list[dict]:
    """The MCP servers every enabled plugin brings, in `mcp.json`'s shape."""
    return [server for plugin in (enabled(home) if plugins is None else plugins)
            for server in plugin.servers]


def install_id(home: Path) -> str:
    """A random id for this install, made once."""
    path = folder(home) / "install_id"
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        value = ""
    if not value:
        value = secrets.token_hex(8)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value + "\n", encoding="utf-8")
    return value


CAPTURE = "capture.json"


def capture_told(home: Path) -> str | None:
    try:
        data = json.loads((folder(home) / CAPTURE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    state = data.get("state") if isinstance(data, dict) else None
    return state if isinstance(state, str) else None


def save_capture_told(home: Path, state: str) -> None:
    path = folder(home) / CAPTURE
    body = json.dumps({"state": state, "at": datetime.now(UTC).isoformat(timespec="seconds")})
    atomic_write(path, body)
