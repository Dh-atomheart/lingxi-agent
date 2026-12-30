"""Durable consolidation jobs, remote outbox, and memory health.

SQLite is the local coordinator even when semantic facts live in a hosted
store. A model call or a network write is never allowed to hold a SQLite
transaction open. Instead a job records the model output, then one transaction
applies local effects and queues delivery. The outbox carries a stable
operation key across retries.

Delivery is only retried automatically when the target can make the operation
idempotent (or a definite rejection proves nothing was accepted). A timeout
from an unkeyed target is ``in_doubt``: it is kept visible, but never resent by
this process because that could duplicate a write the server already accepted.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime

JOB_RETRYABLE = ("queued", "retry", "running")
OUTBOX_OPEN = ("pending", "retry", "sending")
MAX_JOB_ATTEMPTS = 6
MAX_OUTBOX_ATTEMPTS = 8
JOB_BACKOFF_BASE = 30
JOB_BACKOFF_CAP = 3600
OUTBOX_BACKOFF_BASE = 30
OUTBOX_BACKOFF_CAP = 3600
LEASE_SECONDS = 300


class DeliveryRejected(RuntimeError):
    """The target definitely did not accept the operation."""


class DeliveryUnknown(RuntimeError):
    """The request may have reached the target; never resend without a key."""


def _epoch(now: float | datetime | None = None) -> float:
    if now is None:
        return time.time()
    if isinstance(now, datetime):
        return now.timestamp() if now.tzinfo else now.replace(tzinfo=UTC).timestamp()
    return float(now)


def utc(now: float | datetime | None = None) -> str:
    return datetime.fromtimestamp(_epoch(now), UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(12)}"


def backoff(attempt: int, base: int, cap: int) -> int:
    """Bounded exponential delay; attempt 1 waits zero seconds."""
    if attempt <= 1:
        return 0
    return min(cap, base * (2 ** min(attempt - 2, 20)))


def next_at(attempt: int, now: float | None, *, base: int, cap: int) -> str:
    return utc(_epoch(now) + backoff(attempt, base, cap))


@dataclass
class ConsolidationOutcome:
    """A tagged result. `not_due` can never be mistaken for a failure."""

    status: str
    job_id: str | None = None
    facts: list[dict] = field(default_factory=list)
    error_kind: str = ""
    error: str = ""
    next_attempt_at: str | None = None
    capture_pending: int = 0

    @property
    def ok(self) -> bool:
        return self.status in ("not_due", "completed", "no_facts")

    @property
    def needs_attention(self) -> bool:
        return self.status in ("failed", "deferred", "in_doubt")

    def as_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True)
class MemoryHealth:
    """Operator-facing state of consolidation and remote delivery."""

    pending_messages: int = 0
    active_jobs: int = 0
    retrying_jobs: int = 0
    dead_jobs: int = 0
    legacy_unsynced_facts: int = 0
    pending_outbox: int = 0
    in_doubt_outbox: int = 0
    dead_outbox: int = 0
    oldest_job_age_seconds: int = 0
    last_error: str = ""
    last_error_kind: str = ""
    last_error_at: str = ""
    healthy: bool = True
    delivered: int = 0
    capture_pending: int = 0
    capture_failed: int = 0
    capture_in_doubt: int = 0

    def as_dict(self) -> dict:
        return asdict(self)

    def summary(self) -> str:
        if self.healthy:
            return "Memory storage and delivery are healthy."
        parts = []
        if self.retrying_jobs:
            parts.append(f"{self.retrying_jobs} consolidation job(s) retrying")
        if self.dead_jobs:
            parts.append(f"{self.dead_jobs} consolidation job(s) stopped")
        if self.in_doubt_outbox:
            parts.append(f"{self.in_doubt_outbox} write(s) in doubt")
        if self.dead_outbox:
            parts.append(f"{self.dead_outbox} delivery(ies) stopped")
        if self.capture_in_doubt:
            parts.append(f"{self.capture_in_doubt} plugin capture(s) in doubt")
        if self.capture_pending:
            parts.append(f"{self.capture_pending} plugin capture(s) pending")
        if parts:
            return "; ".join(parts) + "."
        if self.legacy_unsynced_facts or self.pending_outbox:
            return "Memory writes are waiting to be delivered."
        return "Memory needs attention."


def _count(conn: sqlite3.Connection, sql: str, args: tuple = ()) -> int:
    return int(conn.execute(sql, args).fetchone()[0])


def memory_health(conn: sqlite3.Connection, now: float | None = None) -> MemoryHealth:
    """Read health without changing state or performing network work."""
    current = _epoch(now)
    job_error = conn.execute(
        "SELECT error_kind, error_text, updated_at FROM memory_jobs "
        "WHERE error_text != '' ORDER BY updated_at DESC LIMIT 1"
    ).fetchone()
    outbox_error = conn.execute(
        "SELECT error_kind, error_text, updated_at FROM memory_outbox "
        "WHERE error_text != '' ORDER BY updated_at DESC LIMIT 1"
    ).fetchone()
    errors = [row for row in (job_error, outbox_error) if row is not None]
    latest_error = max(errors, key=lambda row: str(row["updated_at"]), default=None)
    oldest = conn.execute(
        "SELECT MIN(created_at) FROM memory_jobs WHERE status IN ('queued','retry','running','applied')"
    ).fetchone()[0]
    age = 0
    if oldest:
        try:
            stamp = datetime.strptime(oldest, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
            age = max(0, int(current - stamp.timestamp()))
        except ValueError:
            pass
    captures = {"pending": 0, "failed": 0, "in_doubt": 0}
    for meta_row in conn.execute(
        "SELECT meta, consolidated FROM chat_log "
        "WHERE role='assistant' AND meta LIKE '%capture_owner%'"
    ).fetchall():
        try:
            meta = json.loads(meta_row["meta"] or "{}")
        except (TypeError, ValueError):
            continue
        state = meta.get("capture_state")
        if state in captures and (state == "in_doubt" or not meta_row["consolidated"]):
            captures[state] += 1
    health = MemoryHealth(
        pending_messages=_count(conn, "SELECT COUNT(*) FROM chat_log WHERE consolidated = 0"),
        active_jobs=_count(
            conn, "SELECT COUNT(*) FROM memory_jobs WHERE status IN ('queued','running','applied')"),
        retrying_jobs=_count(conn, "SELECT COUNT(*) FROM memory_jobs WHERE status = 'retry'"),
        dead_jobs=_count(conn, "SELECT COUNT(*) FROM memory_jobs WHERE status = 'dead'"),
        legacy_unsynced_facts=_count(
            conn, "SELECT COUNT(*) FROM facts WHERE synced = 0 AND op_id IS NULL"),
        pending_outbox=_count(
            conn, "SELECT COUNT(*) FROM memory_outbox WHERE status IN ('pending','retry','sending')"),
        in_doubt_outbox=_count(
            conn, "SELECT COUNT(*) FROM memory_outbox WHERE status = 'in_doubt'"),
        dead_outbox=_count(conn, "SELECT COUNT(*) FROM memory_outbox WHERE status = 'dead'"),
        oldest_job_age_seconds=age,
        last_error=str(latest_error["error_text"] or "") if latest_error else "",
        last_error_kind=str(latest_error["error_kind"] or "") if latest_error else "",
        last_error_at=str(latest_error["updated_at"] or "") if latest_error else "",
        delivered=_count(conn, "SELECT COUNT(*) FROM memory_outbox WHERE status = 'sent'"),
        capture_pending=captures["pending"],
        capture_failed=captures["failed"],
        capture_in_doubt=captures["in_doubt"],
    )
    healthy = not any((health.retrying_jobs, health.dead_jobs, health.in_doubt_outbox,
                       health.dead_outbox, health.legacy_unsynced_facts,
                       health.capture_pending, health.capture_failed,
                       health.capture_in_doubt))
    return MemoryHealth(**{**health.as_dict(), "healthy": healthy})


def create_job(
    conn: sqlite3.Connection,
    chat_ids: list[int],
    *,
    source: str,
    prompt_hash: str,
    request: dict | None = None,
    now: float | None = None,
) -> str:
    """Insert one job for an exact batch. Caller owns the transaction."""
    job_id = new_id("memjob")
    stamp = utc(now)
    key = f"{min(chat_ids)}:{max(chat_ids)}:{len(chat_ids)}:{prompt_hash}"
    conn.execute(
        "INSERT OR IGNORE INTO memory_jobs "
        "(id, idempotency_key, status, chat_ids, source, prompt_hash, request_json, "
        " attempts, created_at, updated_at) VALUES (?,?,'queued',?,?,?,?,0,?,?)",
        (job_id, key, json.dumps(chat_ids), source, prompt_hash,
         json.dumps(request or {}, ensure_ascii=False), stamp, stamp),
    )
    row = conn.execute(
        "SELECT id FROM memory_jobs WHERE idempotency_key = ?", (key,)
    ).fetchone()
    return str(row[0]) if row else job_id


def claim_job(conn: sqlite3.Connection, job_id: str, *, now: float | None = None) -> dict | None:
    """Claim a queued/retry job, or take over an expired lease."""
    current = utc(now)
    token = secrets.token_hex(16)
    lease = utc(_epoch(now) + LEASE_SECONDS)
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT * FROM memory_jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            conn.rollback()
            return None
        due = row["next_attempt_at"] is None or str(row["next_attempt_at"]) <= current
        expired = row["status"] == "running" and str(row["lease_until"] or "") <= current
        if not ((row["status"] in ("queued", "retry") and due) or expired):
            conn.rollback()
            return None
        conn.execute(
            "UPDATE memory_jobs SET status='running', attempts=attempts+1, "
            "lease_until=?, claim_token=?, next_attempt_at=NULL, updated_at=? WHERE id=?",
            (lease, token, current, job_id),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    claimed = dict(conn.execute("SELECT * FROM memory_jobs WHERE id = ?", (job_id,)).fetchone())
    claimed["_token"] = token
    return claimed


def job_for_retry(conn: sqlite3.Connection, now: float | None = None) -> dict | None:
    """Return the first open job whose retry time is due, if any."""
    current = utc(now)
    row = conn.execute(
        "SELECT * FROM memory_jobs WHERE "
        "(status IN ('queued','retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) "
        "OR (status='running' AND lease_until <= ?) "
        "ORDER BY created_at, id LIMIT 1",
        (current, current),
    ).fetchone()
    return dict(row) if row else None


def job_for_batch(conn: sqlite3.Connection, chat_ids: list[int], *, prompt_hash: str) -> dict | None:
    """Find the durable job already owning this exact batch, open or finished."""
    key = f"{min(chat_ids)}:{max(chat_ids)}:{len(chat_ids)}:{prompt_hash}"
    row = conn.execute(
        "SELECT * FROM memory_jobs WHERE idempotency_key = ?", (key,)
    ).fetchone()
    return dict(row) if row else None


def save_job_result(
    conn: sqlite3.Connection,
    job_id: str,
    token: str,
    raw_output: str,
    result: dict,
    *,
    now: float | None = None,
) -> bool:
    with conn:
        cur = conn.execute(
            "UPDATE memory_jobs SET raw_output=?, result_json=?, updated_at=? "
            "WHERE id=? AND status='running' AND claim_token=?",
            (raw_output, json.dumps(result, ensure_ascii=False), utc(now), job_id, token),
        )
        return cur.rowcount > 0


def fail_job(
    conn: sqlite3.Connection,
    job_id: str,
    token: str,
    *,
    kind: str,
    error: str,
    raw_output: str | None = None,
    now: float | None = None,
) -> str | None:
    """Record a model/extraction failure and schedule the next bounded attempt."""
    with conn:
        row = conn.execute(
            "SELECT attempts FROM memory_jobs WHERE id=? AND status='running' AND claim_token=?",
            (job_id, token),
        ).fetchone()
        if row is None:
            return None
        attempts = int(row["attempts"])
        if attempts >= MAX_JOB_ATTEMPTS:
            conn.execute(
                "UPDATE memory_jobs SET status='dead', error_kind=?, error_text=?, "
                "raw_output=COALESCE(?, raw_output), "
                "next_attempt_at=NULL, lease_until=NULL, updated_at=? WHERE id=?",
                (kind, error[:1000], raw_output, utc(now), job_id),
            )
            return None
        retry = next_at(attempts + 1, now, base=JOB_BACKOFF_BASE, cap=JOB_BACKOFF_CAP)
        conn.execute(
            "UPDATE memory_jobs SET status='retry', error_kind=?, error_text=?, "
            "raw_output=COALESCE(?, raw_output), "
            "next_attempt_at=?, lease_until=NULL, claim_token='', updated_at=? WHERE id=?",
            (kind, error[:1000], raw_output, retry, utc(now), job_id),
        )
        return retry


def job_status(conn: sqlite3.Connection, job_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM memory_jobs WHERE id=?", (job_id,)).fetchone()
    return dict(row) if row else None


def enqueue_outbox(
    conn: sqlite3.Connection,
    *,
    op_id: str,
    target: str,
    kind: str,
    payload: dict,
    replayable: bool = False,
    ambiguous: bool = False,
    key: str | None = None,
    now: float | None = None,
) -> str:
    """Insert one idempotent intent. Caller owns the surrounding transaction."""
    stamp = utc(now)
    conn.execute(
        "INSERT OR IGNORE INTO memory_outbox "
        "(op_id, target, kind, payload, idempotency_key, replayable, ambiguous, "
        " status, attempts, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'pending',0,?,?)",
        (op_id, target, kind, json.dumps(payload, ensure_ascii=False), key or op_id,
         int(replayable), int(ambiguous), stamp, stamp),
    )
    return op_id


def claim_outbox(
    conn: sqlite3.Connection,
    target: str,
    *,
    now: float | None = None,
    limit: int = 1,
) -> list[dict]:
    """Lease ready rows for one target. The claim increments attempts."""
    current = utc(now)
    lease = utc(_epoch(now) + LEASE_SECONDS)
    claimed: list[dict] = []
    conn.execute("BEGIN IMMEDIATE")
    try:
        # A sender owns the operation until its lease expires. For a target
        # without a replay key, an expired lease cannot prove the far side did
        # not commit it, so never call the sender again: park it visibly.
        conn.execute(
            "UPDATE memory_outbox SET status='in_doubt', error_kind='lease_expired', "
            "error_text=?, lease_until=NULL, claim_token='', updated_at=? "
            "WHERE status='sending' AND lease_until <= ? AND replayable=0",
            ("the sender lease expired without a confirmed acknowledgement",
             current, current))
        rows = conn.execute(
            "SELECT * FROM memory_outbox WHERE target=? AND "
            "((status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) "
            " OR (status='sending' AND lease_until <= ?)) "
            "ORDER BY rowid LIMIT ?",
            (target, current, current, limit),
        ).fetchall()
        for row in rows:
            token = secrets.token_hex(16)
            conn.execute(
                "UPDATE memory_outbox SET status='sending', attempts=attempts+1, "
                "lease_until=?, claim_token=?, updated_at=? WHERE op_id=?",
                (lease, token, current, row["op_id"]),
            )
            item = dict(row)
            item["attempts"] = int(item["attempts"]) + 1
            item["claim_token"] = token
            claimed.append(item)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return claimed


def complete_outbox(
    conn: sqlite3.Connection,
    item: dict,
    *,
    remote_id: str | None,
    now: float | None = None,
) -> bool:
    stamp = utc(now)
    with conn:
        row = conn.execute(
            "SELECT * FROM memory_outbox WHERE op_id=? AND status='sending' AND claim_token=?",
            (item["op_id"], item["claim_token"]),
        ).fetchone()
        if row is None:
            return False
        conn.execute(
            "UPDATE memory_outbox SET status='sent', remote_id=?, error_kind='', error_text='', "
            "lease_until=NULL, claim_token='', completed_at=?, updated_at=? WHERE op_id=?",
            (None if remote_id is None else str(remote_id), stamp, stamp, item["op_id"]),
        )
        if row["kind"] in ("legacy_fact", "fact"):
            payload = json.loads(row["payload"])
            fact_id = payload.get("fact_id")
            if fact_id is not None:
                conn.execute("UPDATE facts SET synced=1 WHERE id=?", (fact_id,))
        return True


def fail_outbox(
    conn: sqlite3.Connection,
    item: dict,
    *,
    kind: str,
    error: str,
    ambiguous: bool = False,
    now: float | None = None,
) -> str:
    """Record one delivery failure. Returns the resulting status."""
    stamp = utc(now)
    with conn:
        row = conn.execute(
            "SELECT * FROM memory_outbox WHERE op_id=? AND status='sending' AND claim_token=?",
            (item["op_id"], item["claim_token"]),
        ).fetchone()
        if row is None:
            return "lost_claim"
        attempts = int(row["attempts"])
        replayable = bool(row["replayable"])
        may_duplicate = ambiguous
        if kind == "credits":
            # A monthly allowance is not eight transport failures. Keep the
            # intent pending so the next refresh can actually send it.
            status = "retry"
        elif not replayable and may_duplicate:
            status = "in_doubt"
        elif attempts >= MAX_OUTBOX_ATTEMPTS:
            status = "dead"
        else:
            status = "retry"
        retry = None
        if status == "retry":
            retry = next_at(attempts, now, base=OUTBOX_BACKOFF_BASE, cap=OUTBOX_BACKOFF_CAP)
        conn.execute(
            "UPDATE memory_outbox SET status=?, error_kind=?, error_text=?, "
            "next_attempt_at=?, lease_until=NULL, claim_token='', updated_at=? WHERE op_id=?",
            (status, kind, error[:1000], retry, stamp, item["op_id"]),
        )
        return status


def outbox_by_op(conn: sqlite3.Connection, op_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM memory_outbox WHERE op_id=?", (op_id,)).fetchone()
    return dict(row) if row else None


def deliver_outbox(
    conn: sqlite3.Connection,
    senders: dict[str, Callable[[dict, dict], str | None]],
    *,
    now: float | None = None,
    limit: int = 100,
) -> list[dict]:
    """Claim and deliver ready intents for the supplied targets.

    A sender receives (payload, row) and returns the target's id. It may raise
    DeliveryRejected or DeliveryUnknown. With a replayable row, even an unknown
    failure is retried with the same key.
    """
    results: list[dict] = []
    for target, sender in senders.items():
        for _ in range(limit):
            rows = claim_outbox(conn, target, now=now, limit=1)
            if not rows:
                break
            item = rows[0]
            payload = json.loads(item["payload"])
            status = None
            try:
                remote_id = sender(payload, item)
            except DeliveryRejected as exc:
                kind = "credits" if getattr(exc, "retry_later", False) else "rejected"
                status = fail_outbox(conn, item, kind=kind, error=str(exc), now=now)
            except DeliveryUnknown as exc:
                status = fail_outbox(
                    conn, item, kind="unknown", error=str(exc), ambiguous=True, now=now)
            except TimeoutError as exc:
                status = fail_outbox(
                    conn, item, kind="timeout", error=str(exc), ambiguous=True, now=now)
            except ConnectionError as exc:
                status = fail_outbox(
                    conn, item, kind="connection", error=str(exc), ambiguous=True, now=now)
            except Exception as exc:
                status = fail_outbox(
                    conn, item, kind=type(exc).__name__, error=str(exc),
                    ambiguous=bool(item["ambiguous"]), now=now)
            else:
                ok = complete_outbox(conn, item, remote_id=remote_id, now=now)
                status = "sent" if ok else "lost_claim"
            results.append({"op_id": item["op_id"], "status": status})
            if status != "sent":
                # A failed endpoint costs one request per run, not one timeout
                # per queued fact. The remaining rows keep their stable keys.
                break
    return results
