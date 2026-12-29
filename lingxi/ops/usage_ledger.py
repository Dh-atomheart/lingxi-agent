"""Attempt-level model usage, built for auditing rather than chart polish.

One model *call* can contain several HTTP attempts: a streaming request may
fail before yielding, a retry arrives, or a provider needs a parameter retry.
The old ``usage.jsonl`` row represented a successful response, so those other
attempts and their costs could vanish.  This module records the lifecycle:
an ``attempt_started`` row is on disk *before* the request leaves, and the
``attempt_finished`` row carries whatever usage the provider actually
reported.  Missing usage is recorded as missing, never as zero.

Legacy rows stay where they are.  ``pricing.read_ledger`` adds projected
attempts to its view without rewriting or deduplicating user data.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

SCHEMA_VERSION = 2
LEDGER_NAME = "model-attempts.jsonl"
_LOCK = threading.RLock()
_CALL: ContextVar[_CallState | None] = ContextVar("lingxi_model_call", default=None)
_TURN: ContextVar[str] = ContextVar("lingxi_model_turn", default="")
_CACHE_EPOCH: ContextVar[int | None] = ContextVar("lingxi_cache_epoch", default=None)


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


def safe_endpoint(value: str | None) -> str:
    """Keep the endpoint useful for identification, never its secrets."""
    if not value:
        return ""
    try:
        parts = urlsplit(value)
    except ValueError:
        return ""
    host = (parts.hostname or "").lower()
    if not parts.scheme or not host:
        return ""
    netloc = host if parts.port is None else f"{host}:{parts.port}"
    return f"{parts.scheme.lower()}://{netloc}{parts.path.rstrip('/')}"


class _CallState:
    def __init__(self, purpose: str, call_id: str) -> None:
        self.purpose = purpose
        self.call_id = call_id
        self.attempts = 0


@contextmanager
def model_call(purpose: str = "model", call_id: str | None = None):
    """Group all attempts made for one logical model decision."""
    existing = _CALL.get()
    if existing is not None:
        yield existing
        return
    state = _CallState(purpose, call_id or new_id("call"))
    token = _CALL.set(state)
    try:
        yield state
    finally:
        _CALL.reset(token)


@contextmanager
def turn_scope(turn_id: str):
    """Make the turn id available to calls made deep inside tools too."""
    token = _TURN.set(turn_id)
    try:
        yield
    finally:
        _TURN.reset(token)


def current_call_id() -> str:
    state = _CALL.get()
    return state.call_id if state is not None else ""


def current_turn_id() -> str:
    return _TURN.get()


@contextmanager
def cache_epoch_scope(epoch: int | None):
    """Stamp attempts made under one immutable prompt-prefix epoch.

    A trim opens a new epoch: earlier attempts and later ones are deliberately
    not cache-equivalent.  The scope is metadata, not a request cache key.
    """
    token = _CACHE_EPOCH.set(epoch)
    try:
        yield
    finally:
        _CACHE_EPOCH.reset(token)


def _ledger_path(home: Path) -> Path:
    return home / LEDGER_NAME


@contextmanager
def _file_lock(path: Path):
    """Serialise appends across processes using only the standard library."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if os.name == "nt":
            import msvcrt
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            if os.name == "nt":
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _append(home: Path, record: dict) -> None:
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
    path = _ledger_path(home)
    with _LOCK, _file_lock(path), path.open("a", encoding="utf-8") as fh:
        fh.write(line)
        fh.flush()
        try:
            os.fsync(fh.fileno())
        except OSError:
            # The write is already flushed; some filesystems cannot fsync.
            pass


def begin_attempt(
    home: Path,
    *,
    provider: str,
    model: str,
    endpoint: str = "",
    credential_ref: str = "",
    wire: str = "",
    streamed: bool = False,
    purpose: str | None = None,
    ts: str | None = None,
) -> dict:
    """Persist an intent before a provider request.  Raises if it cannot."""
    with model_call(purpose or "model") as state:
        state.attempts += 1
        started_at = ts or now_iso()
        record = {
            "schema": SCHEMA_VERSION,
            "event": "attempt_started",
            "attempt_id": new_id("att"),
            "call_id": state.call_id,
            "attempt": state.attempts,
            "ts": started_at,
            "started_at": started_at,
            "turn_id": _TURN.get(),
            "purpose": state.purpose,
            "cache_epoch": _CACHE_EPOCH.get(),
            "provider": provider,
            "model": model,
            "endpoint": safe_endpoint(endpoint),
            "credential_ref": credential_ref,
            "wire": wire,
            "streamed": bool(streamed),
        }
        _append(home, record)
        return record


def finish_attempt(
    home: Path,
    started: dict,
    *,
    status: str,
    duration_ms: int,
    usage: dict | None = None,
    error_kind: str = "",
    http_status: int | None = None,
    response_model: str | None = None,
    response_id: str | None = None,
    stop_reason: str | None = None,
    output_committed: bool = False,
    first_token_ms: int | None = None,
) -> dict:
    """Close an attempt.  Failure to write leaves the start row as evidence."""
    issues: list[str] = []
    warnings: list[str] = []
    priceable = True
    if isinstance(usage, dict):
        from lingxi.loop.usage import inspect_usage

        inspection = inspect_usage(usage)
        issues = inspection.messages
        warnings = list(inspection.warnings)
        priceable = inspection.priceable
    record = {
        "schema": SCHEMA_VERSION,
        "event": "attempt_finished",
        "attempt_id": started["attempt_id"],
        "call_id": started["call_id"],
        "ts": now_iso(),
        "status": status,
        "duration_ms": max(0, int(duration_ms)),
        "usage": usage,
        "usage_source": "provider" if usage is not None else "unavailable",
        "usage_issues": issues,
        "usage_warnings": warnings,
        "usage_priceable": priceable,
        "error_kind": error_kind,
        "http_status": http_status,
        "response_model": response_model,
        "response_id": response_id,
        "stop_reason": stop_reason,
        "output_committed": bool(output_committed),
        "first_token_ms": first_token_ms,
    }
    try:
        _append(home, record)
    except OSError:
        # A post-dispatch write failure must not crash a finished answer.  The
        # started row remains unresolved and will be shown as such.
        return {**record, "write_failed": True}
    return record


def read_events(home: Path) -> list[dict]:
    rows: list[dict] = []
    try:
        with _ledger_path(home).open("r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row, dict) and row.get("schema") == SCHEMA_VERSION:
                    rows.append(row)
    except OSError:
        pass
    return rows


def read_attempts(home: Path) -> list[dict]:
    """One merged view per attempt; a start without finish stays unresolved."""
    found: dict[str, dict] = {}
    order: list[str] = []
    for event in read_events(home):
        aid = event.get("attempt_id")
        if not isinstance(aid, str) or not aid:
            continue
        row = found.get(aid)
        if row is None:
            row = {"attempt_id": aid}
            found[aid] = row
            order.append(aid)
        row.update({k: v for k, v in event.items()
                    if k not in ("schema", "event", "attempt_id")})
        if event.get("event") == "attempt_started":
            row["started"] = True
        elif event.get("event") == "attempt_finished":
            row["finished"] = True
    out = []
    for aid in order:
        row = found[aid]
        if row.get("started") and not row.get("finished"):
            row["status"] = "unresolved"
        out.append(row)
    return out


def spend_rows(home: Path) -> list[dict]:
    """Project finished, usage-bearing attempts into the legacy row shape.

    This is what the existing summariser can read without pretending that an
    attempt without usage spent zero tokens.  Such attempts stay visible in
    ``read_attempts`` and are counted separately by the new summary.
    """
    from lingxi.loop.usage import inspect_usage

    rows: list[dict] = []
    for a in read_attempts(home):
        if not a.get("finished") or not isinstance(a.get("usage"), dict):
            continue
        usage = a["usage"]
        inspection = inspect_usage(usage)
        row = {
            "ts": a.get("started_at") or a.get("ts") or "",
            "provider": a.get("provider") or "?",
            "model": a.get("response_model") or a.get("model") or "?",
            "kind": a.get("purpose") or "model",
            "turn_id": a.get("turn_id") or "",
            "in": int(usage.get("in") or 0),
            "out": int(usage.get("out") or 0),
            "attempt_id": a.get("attempt_id"),
            "call_id": a.get("call_id"),
            "ledger": "attempts",
            "usage_priceable": inspection.priceable,
            "usage_warnings": list(inspection.warnings),
        }
        for key in ("cache_read", "cache_write", "cache_write_1h", "cache_write_5m",
                    "reasoning"):
            if usage.get(key) is not None:
                row[key] = int(usage[key])
        if usage.get("cost") is not None:
            row["cost_usd"] = float(usage["cost"])
        if usage.get("list_cost") is not None:
            row["list_cost_usd"] = float(usage["list_cost"])
        if usage.get("allowance") is not None:
            row["allowance_usd"] = float(usage["allowance"])
        if isinstance(usage.get("billing_source"), str) and usage["billing_source"]:
            row["billing_source"] = usage["billing_source"]
        rows.append(row)
    return rows


def attempt_summary(home: Path) -> dict[str, Any]:
    """Small honest coverage summary for the dashboard and tests."""
    from lingxi.loop.usage import inspect_usage

    rows = read_attempts(home)
    usage_known = sum(1 for r in rows if r.get("finished") and isinstance(r.get("usage"), dict))
    inspections = [inspect_usage(r["usage"]) for r in rows
                   if r.get("finished") and isinstance(r.get("usage"), dict)]
    return {
        "attempts": len(rows),
        "finished": sum(1 for r in rows if r.get("finished")),
        "unresolved": sum(1 for r in rows if r.get("status") == "unresolved"),
        "usage_known": usage_known,
        "usage_unavailable": sum(
            1 for r in rows
            if r.get("finished") and not isinstance(r.get("usage"), dict)),
        "usage_invalid": sum(
            1 for item in inspections if not item.priceable),
        "usage_warnings": sum(
            1 for item in inspections if item.warnings),
    }
