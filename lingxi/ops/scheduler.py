"""`schedule_task` — the agent's own recurring runs, in-app.

Before this file the only automation was a system cron line calling
`lingxi brief`: a separate process each time, its own SQLite connection, its own
MCP subprocesses, and the result printed to a terminal nobody was looking at.

WHY NOT A SCHEDULING LIBRARY. APScheduler and croniter are the usual answers,
and both were considered:

  * croniter parses cron strings — but a cron string is a worse interface for
    an agent than "每天 7:30", and we still need the runner, the delivery and
    the idempotency that make up the actual feature.
  * APScheduler brings its own thread pool, job store and lifecycle, which
    would then own things (one agent, one SQLite connection, one MCP bridge)
    that this codebase already owns carefully.

The scheduling part is a wall clock and a `next_run_at` column. What is NOT
trivial is the part below: never running the same task twice, never silently
losing a result, and never stacking a backlog after the laptop wakes up.

THE RULES THAT MATTER
  * Advance BEFORE running. `next_run_at` moves forward and commits first; a
    crash mid-turn then costs one skipped run, not an infinite loop on reboot.
    The claim is one write-serialized SQLite transaction plus a unique row in
    `scheduled_executions` per (task, due slot), so two processes racing for
    the same slot have one winner and a stale worker cannot finalize a newer
    claim.
  * Never catch up. A task that should have run while the lid was shut runs
    once when it wakes, then continues from now — five missed hours do not
    become five turns billed to the person's key.
  * Every result is written to the outbox even when delivery fails, so "the
    bot was down" is visible instead of silent.
  * Delivery is best effort and says so. A channel that is not running is
    reported, not retried forever.

Schedules are stored canonically: `hourly`, `every:<minutes>`, `daily:HH:MM`,
`weekdays:HH:MM`. `parse_schedule` accepts the human spellings below.
"""

from __future__ import annotations

import os
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

from lingxi.daemon.lifecycle import ShutdownRequested

SCHEMA = """
CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id INTEGER PRIMARY KEY,
    prompt TEXT NOT NULL,
    schedule TEXT NOT NULL,            -- canonical form, see parse_schedule
    deliver TEXT DEFAULT '',           -- '' = outbox only
    expires_at TEXT DEFAULT '',        -- '' = never; a task for two weeks sets it
    enabled INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')),
    last_run_at TEXT,
    next_run_at TEXT NOT NULL,
    failures INTEGER DEFAULT 0,
    last_error TEXT DEFAULT '',
    missed INTEGER DEFAULT 0,          -- 迟到太久、跳过没跑的次数
    last_missed_at TEXT,
    last_delivered_at TEXT,
    last_delivery_error TEXT DEFAULT '',  -- 投递失败要说出来，不能静默
    claim_token TEXT DEFAULT '',          -- token of the newest claimed slot
    claimed_at TEXT DEFAULT ''            -- when that claim was committed
);
CREATE INDEX IF NOT EXISTS scheduled_tasks_due
    ON scheduled_tasks (enabled, next_run_at);

-- One durable row per (task, due slot). PRIMARY KEY is the idempotency fence:
-- every claim token is unique and only the token on scheduled_tasks may finalize.
CREATE TABLE IF NOT EXISTS scheduled_executions (
    task_id INTEGER NOT NULL,
    due_at TEXT NOT NULL,                  -- the task's next_run_at when claimed
    claim_token TEXT NOT NULL,             -- fencing token for this attempt
    owner TEXT NOT NULL DEFAULT '',        -- process/thread that claimed it
    state TEXT NOT NULL DEFAULT 'claimed', -- claimed/succeeded/failed/interrupted/missed
    claimed_at TEXT NOT NULL DEFAULT '',
    lease_expires_at TEXT NOT NULL DEFAULT '',
    finished_at TEXT,
    error TEXT NOT NULL DEFAULT '',
    delivery_state TEXT NOT NULL DEFAULT '',
    delivery_error TEXT NOT NULL DEFAULT '',
    delivered_at TEXT,
    PRIMARY KEY (task_id, due_at)
);
CREATE INDEX IF NOT EXISTS scheduled_executions_live
    ON scheduled_executions (state, lease_expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_executions_token
    ON scheduled_executions (claim_token);
"""

TICK_SECONDS = 30
MAX_FAILURES = 5
CLAIM_LEASE_SECONDS = 300
CLAIM_HEARTBEAT_SECONDS = 60
DEFAULT_STOP_TIMEOUT = 5.0

# Human spellings → canonical. Chinese aliases included on purpose: this is the
# interface a Chinese owner will type, and "每天" is shorter than "daily".
DAILY = ("daily", "每天", "每日", "every day", "everyday")
WEEKDAYS = ("weekdays", "工作日", "每个工作日")
HOURLY = ("hourly", "每小时", "every hour")


@dataclass
class Task:
    id: int
    prompt: str
    schedule: str
    deliver: str
    expires_at: str
    enabled: bool
    last_run_at: str | None
    next_run_at: str
    failures: int
    last_error: str
    missed: int = 0
    last_missed_at: str | None = None
    last_delivered_at: str | None = None
    last_delivery_error: str = ""
    claim_token: str = ""
    claimed_at: str = ""

    @property
    def describe(self) -> str:
        return f"#{self.id} [{self.schedule}] {self.prompt[:60]}"


# ---- schedule grammar -----------------------------------------------------
def parse_schedule(text: str) -> str:
    """A human schedule → the canonical form stored in the database.

    Accepted: hourly / every hour / 每小时 · every 30m · every 2h ·
              daily 07:30 / 每天 07:30 · weekdays 09:00 / 工作日 09:00
    """
    raw = " ".join((text or "").strip().split())
    if not raw:
        raise ValueError("a schedule is required, e.g. '每天 07:30' or 'every 2h'")
    low = raw.lower()

    if low in HOURLY:
        return "hourly"

    if low.startswith("every "):
        amount = low[len("every "):].strip()
        return f"every:{_minutes(amount)}"
    if low.startswith("每") and low.endswith(("分钟", "分", "小时")):
        body = low[1:]
        if body.endswith("小时"):
            return f"every:{_minutes(body[:-2] + 'h')}"
        return f"every:{_minutes(body.rstrip('分钟'))}"

    for word in WEEKDAYS:
        if low.startswith(word):
            return f"weekdays:{_clock(raw[len(word):], raw)}"
    for word in DAILY:
        if low.startswith(word):
            return f"daily:{_clock(raw[len(word):], raw)}"

    raise ValueError(
        f"could not read the schedule '{text}'. Try: 每天 07:30, 工作日 09:00, "
        "每小时, every 30m, every 2h")


def _minutes(amount: str) -> int:
    """'30m' / '30' / '2h' → minutes, with a floor of one minute."""
    amount = amount.strip()
    unit = amount[-1:] if amount else ""
    if unit in ("h", "时"):
        number, factor = amount[:-1], 60
    else:
        number, factor = amount.rstrip("m"), 1
    try:
        value = int(float(number))
    except ValueError:
        raise ValueError(f"could not read '{amount}' as a duration (try 30m or 2h)") from None
    if value < 1:
        raise ValueError("a schedule shorter than a minute is not supported")
    return value * factor


def _clock(rest: str, original: str) -> str:
    """'7:30' / '07:30' / ' 7点30' → 'HH:MM'."""
    text = rest.strip().replace("：", ":").replace("点", ":")
    if not text:
        raise ValueError(f"a time is required, e.g. '每天 07:30' (got '{original}')")
    parts = [p for p in text.split(":") if p.strip()]
    try:
        hour = int(parts[0])
        minute = int(parts[1]) if len(parts) > 1 else 0
    except (ValueError, IndexError):
        raise ValueError(f"could not read '{rest}' as a time (try 07:30)") from None
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError(f"'{rest}' is not a time of day")
    return f"{hour:02d}:{minute:02d}"


def next_run(schedule: str, after: datetime) -> datetime:
    """When this schedule next comes due, strictly after `after`."""
    kind, _, value = schedule.partition(":")
    if kind == "hourly":
        top = after.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
        return top
    if kind == "every":
        return after + timedelta(minutes=int(value))
    if kind in ("daily", "weekdays"):
        hour, minute = (int(x) for x in value.split(":"))
        candidate = after.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if candidate <= after:
            candidate += timedelta(days=1)
        if kind == "weekdays":
            while candidate.weekday() >= 5:          # Sat, Sun
                candidate += timedelta(days=1)
        return candidate
    raise ValueError(f"unknown schedule '{schedule}'")


# ---- storage --------------------------------------------------------------
def ensure_schema(conn: sqlite3.Connection) -> None:
    # Row access is by name below; a caller that opened its own connection gets
    # it set here rather than failing on a tuple somewhere deep in the tick.
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    # A table created before `expires_at` existed still has to work.
    columns = {row[1] for row in conn.execute("PRAGMA table_info(scheduled_tasks)")}
    if "expires_at" not in columns:
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN expires_at TEXT DEFAULT ''")
    if "missed" not in columns:
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN missed INTEGER DEFAULT 0")
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN last_missed_at TEXT")
    if "last_delivery_error" not in columns:
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN last_delivered_at TEXT")
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN last_delivery_error TEXT DEFAULT ''")
    if "claim_token" not in columns:
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN claim_token TEXT DEFAULT ''")
    if "claimed_at" not in columns:
        conn.execute("ALTER TABLE scheduled_tasks ADD COLUMN claimed_at TEXT DEFAULT ''")
    conn.commit()


def add(conn: sqlite3.Connection, prompt: str, schedule: str, deliver: str = "",
        until: str = "", now: datetime | None = None) -> Task:
    ensure_schema(conn)
    prompt = (prompt or "").strip()
    if not prompt:
        raise ValueError("a task needs a prompt — what should Lingxi do?")
    canonical = parse_schedule(schedule)
    now = now or datetime.now()
    due = next_run(canonical, now).isoformat(sep=" ", timespec="seconds")
    cur = conn.execute(
        "INSERT INTO scheduled_tasks (prompt, schedule, deliver, expires_at, next_run_at) "
        "VALUES (?,?,?,?,?)",
        (prompt, canonical, (deliver or "").strip(), _end_of_day(until), due))
    conn.commit()
    return get(conn, int(cur.lastrowid))


def get(conn: sqlite3.Connection, task_id: int) -> Task | None:
    row = conn.execute("SELECT * FROM scheduled_tasks WHERE id = ?", (task_id,)).fetchone()
    return _task(row) if row else None


def tasks(conn: sqlite3.Connection) -> list[Task]:
    ensure_schema(conn)
    return [_task(row) for row in
            conn.execute("SELECT * FROM scheduled_tasks ORDER BY id")]


def remove(conn: sqlite3.Connection, task_id: int) -> bool:
    ensure_schema(conn)
    cur = conn.execute("DELETE FROM scheduled_tasks WHERE id = ?", (task_id,))
    conn.execute("DELETE FROM scheduled_executions WHERE task_id = ?", (task_id,))
    conn.commit()
    return cur.rowcount > 0


def run_soon(conn: sqlite3.Connection, task_id: int, now: datetime | None = None) -> bool:
    """Make a task due on the next tick (≤30s) — "run now" without a second runner."""
    ensure_schema(conn)
    stamp = (now or datetime.now()).isoformat(sep=" ", timespec="seconds")
    cur = conn.execute("UPDATE scheduled_tasks SET next_run_at = ?, enabled = 1 "
                       "WHERE id = ?", (stamp, task_id))
    conn.commit()
    return cur.rowcount > 0


def set_enabled(conn: sqlite3.Connection, task_id: int, enabled: bool) -> bool:
    cur = conn.execute("UPDATE scheduled_tasks SET enabled = ? WHERE id = ?",
                       (1 if enabled else 0, task_id))
    conn.commit()
    return cur.rowcount > 0


def _end_of_day(until: str) -> str:
    """"2026-12-05" → that day's last second; "" stays "" (never expires)."""
    text = (until or "").strip()
    if not text:
        return ""
    try:
        # Wall-clock on purpose: "每天 07:30" means the clock in this room,
        # and every other comparison in this module is naive local time.
        day = datetime.strptime(text, "%Y-%m-%d")  # noqa: DTZ007
    except ValueError:
        raise ValueError(f"could not read '{until}' as a date (try 2026-12-05)") from None
    return (day + timedelta(days=1) - timedelta(seconds=1)).isoformat(sep=" ", timespec="seconds")


def _task(row) -> Task:
    keys = row.keys()
    return Task(id=row["id"], prompt=row["prompt"], schedule=row["schedule"],
                deliver=row["deliver"] or "",
                expires_at=(row["expires_at"] or "") if "expires_at" in keys else "",
                enabled=bool(row["enabled"]),
                last_run_at=row["last_run_at"], next_run_at=row["next_run_at"],
                failures=row["failures"] or 0, last_error=row["last_error"] or "",
                missed=(row["missed"] or 0) if "missed" in keys else 0,
                last_missed_at=(row["last_missed_at"] if "last_missed_at" in keys else None),
                last_delivered_at=(row["last_delivered_at"]
                                   if "last_delivered_at" in keys else None),
                last_delivery_error=((row["last_delivery_error"] or "")
                                     if "last_delivery_error" in keys else ""),
                claim_token=(row["claim_token"] or "") if "claim_token" in keys else "",
                claimed_at=(row["claimed_at"] or "") if "claimed_at" in keys else "")


# ---- 迟到多久就不跑了 -----------------------------------------------------
# 一个"每天 8:30"的任务，10 点开机时再跑没有意义：它要的是 8:30 那个时间窗。
# 窗口按调度类型算，不是一个常数——每天一次和每两小时一次，宽容度不该一样。
GRACE = {"daily": 30, "weekdays": 30, "hourly": 20}


def grace_minutes(schedule: str) -> int:
    """这个调度允许迟到多少分钟。超过就跳过，不算一次运行。"""
    kind, _, value = schedule.partition(":")
    if kind in GRACE:
        return GRACE[kind]
    if kind == "every":
        return max(5, int(value) // 2)
    return 30


def _late_minutes(schedule_next: str, now: datetime) -> float:
    try:
        planned = datetime.fromisoformat(schedule_next)
    except (TypeError, ValueError):
        return 0.0
    return (now - planned).total_seconds() / 60.0


# ---- the tick -------------------------------------------------------------
def _stamp(when: datetime) -> str:
    return when.isoformat(sep=" ", timespec="seconds")


def _new_token() -> str:
    return uuid.uuid4().hex


def _owner() -> str:
    return f"pid={os.getpid()};thread={threading.get_ident()}"


class _ClaimCancelled(Exception):
    pass


def _begin_write(conn: sqlite3.Connection) -> None:
    """Take SQLite's writer lock before reading what we are about to claim.

    A pending implicit transaction has to be committed first: SQLite refuses
    to upgrade an already-open write transaction to BEGIN IMMEDIATE.
    """
    if conn.in_transaction:
        conn.commit()
    conn.execute("BEGIN IMMEDIATE")


def _rollback_savepoint(conn: sqlite3.Connection) -> None:
    conn.execute("ROLLBACK TO SAVEPOINT scheduler_claim")
    conn.execute("RELEASE SAVEPOINT scheduler_claim")


def _reap_expired(conn: sqlite3.Connection, stamp: str) -> int:
    """Record abandoned claims as interrupted. Their slots are never re-run."""
    cur = conn.execute(
        "UPDATE scheduled_executions SET state = 'interrupted', error = ?, "
        "finished_at = ? WHERE state = 'claimed' "
        "AND (lease_expires_at = '' OR lease_expires_at <= ?)",
        ("claim lease expired or was abandoned", stamp, stamp))
    return cur.rowcount


def reap_expired_claims(conn: sqlite3.Connection, now: datetime | None = None) -> int:
    """Mark expired claims interrupted and return how many were reaped.

    This is deliberately separate from any replay: a crashed worker's slot is
    already consumed, so the next tick only claims a later slot.
    """
    now = now or datetime.now()
    ensure_schema(conn)
    _begin_write(conn)
    try:
        reaped = _reap_expired(conn, _stamp(now))
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return reaped


def _interrupt_claim(conn: sqlite3.Connection, task_id: int, token: str,
                     reason: str, now: datetime | None = None) -> bool:
    stamp = _stamp(now or datetime.now())
    _begin_write(conn)
    try:
        cur = conn.execute(
            "UPDATE scheduled_executions SET state = 'interrupted', error = ?, "
            "finished_at = ? WHERE task_id = ? AND claim_token = ? AND state = 'claimed'",
            ((reason or "interrupted")[:500], stamp, task_id, token))
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return cur.rowcount == 1


def _token_is_current(conn: sqlite3.Connection, task_id: int, token: str,
                      states: tuple[str, ...]) -> bool:
    row = conn.execute(
        "SELECT e.state, t.claim_token AS current_token "
        "FROM scheduled_executions e JOIN scheduled_tasks t ON t.id = e.task_id "
        "WHERE e.task_id = ? AND e.claim_token = ?", (task_id, token)).fetchone()
    return (row is not None
            and (row["current_token"] or "") == token
            and row["state"] in states)


def claim_due(conn: sqlite3.Connection, now: datetime | None = None,
              should_stop=None) -> list[Task]:
    """Claim due tasks atomically and advance their next slot before running.

    One BEGIN IMMEDIATE transaction covers reaping expired claims, the CAS on
    (enabled, next_run_at), the unique execution-row insert, and the advance.
    Every claimed task carries a fresh `claim_token`; credential checks in the
    record_* functions use it so a stale worker cannot overwrite a newer claim.
    `should_stop` may cancel the claim before commit (used by Scheduler.stop);
    it never leaves half-claimed rows behind.
    """
    now = now or datetime.now()
    ensure_schema(conn)
    stamp = _stamp(now)
    lease = _stamp(now + timedelta(seconds=CLAIM_LEASE_SECONDS))
    owner = _owner()
    claimed: list[Task] = []
    _begin_write(conn)
    try:
        _reap_expired(conn, stamp)
        # A task scheduled for two weeks stops on its own; leaving it "enabled"
        # would keep it in the list looking like it is still going to run.
        conn.execute("UPDATE scheduled_tasks SET enabled = 0 "
                     "WHERE enabled = 1 AND expires_at <> '' AND expires_at <= ?", (stamp,))
        rows = conn.execute(
            "SELECT * FROM scheduled_tasks WHERE enabled = 1 AND next_run_at <= ? "
            "ORDER BY next_run_at", (stamp,)).fetchall()
        for row in rows:
            if should_stop is not None and should_stop():
                raise _ClaimCancelled
            task = _task(row)
            slot = task.next_run_at
            ahead = _stamp(next_run(task.schedule, now))
            late = _late_minutes(slot, now)
            conn.execute("SAVEPOINT scheduler_claim")
            try:
                already_journaled = conn.execute(
                    "SELECT 1 FROM scheduled_executions WHERE task_id = ? AND due_at = ?",
                    (task.id, slot)).fetchone()
                if already_journaled is not None:
                    # A same-second "run now" can point next_run_at at a slot
                    # already in the journal. Move past it without running it
                    # again, and without losing the token of the live claim.
                    conn.execute(
                        "UPDATE scheduled_tasks SET next_run_at = ? "
                        "WHERE id = ? AND enabled = 1 AND next_run_at = ?",
                        (ahead, task.id, slot))
                    conn.execute("RELEASE SAVEPOINT scheduler_claim")
                    continue
                if late > grace_minutes(task.schedule):
                    # 错过了就是错过了：推向下一个时点，只记一笔，不跑。
                    # 08:30 的任务在 10:20 开机时跑出来的东西，既不是 08:30 的结果，
                    # 还会和 13:00 那一轮重复。
                    cur = conn.execute(
                        "UPDATE scheduled_tasks SET next_run_at = ?, missed = missed + 1, "
                        "last_missed_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?",
                        (ahead, stamp, task.id, slot))
                    if cur.rowcount != 1:
                        _rollback_savepoint(conn)
                        continue
                    try:
                        conn.execute(
                            "INSERT INTO scheduled_executions "
                            "(task_id, due_at, claim_token, owner, state, claimed_at, "
                            "lease_expires_at, finished_at, error) "
                            "VALUES (?,?,?,?, 'missed', ?,?,?,?)",
                            (task.id, slot, _new_token(), owner, stamp, lease, stamp,
                             "outside the grace window"))
                    except sqlite3.IntegrityError:
                        _rollback_savepoint(conn)
                        continue
                    # A later skipped slot supersedes any older live claim.
                    conn.execute(
                        "UPDATE scheduled_executions SET state = 'interrupted', error = ?, "
                        "finished_at = ? WHERE task_id = ? AND state = 'claimed'",
                        ("superseded by a newer slot", stamp, task.id))
                    conn.execute("RELEASE SAVEPOINT scheduler_claim")
                    continue

                token = _new_token()
                cur = conn.execute(
                    "UPDATE scheduled_tasks SET next_run_at = ?, last_run_at = ?, "
                    "claim_token = ?, claimed_at = ? "
                    "WHERE id = ? AND enabled = 1 AND next_run_at = ?",
                    (ahead, stamp, token, stamp, task.id, slot))
                if cur.rowcount != 1:
                    _rollback_savepoint(conn)
                    continue
                try:
                    conn.execute(
                        "INSERT INTO scheduled_executions "
                        "(task_id, due_at, claim_token, owner, state, claimed_at, "
                        "lease_expires_at) VALUES (?,?,?,?, 'claimed', ?, ?)",
                        (task.id, slot, token, owner, stamp, lease))
                except sqlite3.IntegrityError:
                    # The same (task, slot) is already journaled: never run it twice.
                    _rollback_savepoint(conn)
                    continue
                # Only the token on the task row may finalize. A newer claim
                # fences every older live claim for the same task.
                conn.execute(
                    "UPDATE scheduled_executions SET state = 'interrupted', error = ?, "
                    "finished_at = ? WHERE task_id = ? AND state = 'claimed' "
                    "AND claim_token <> ?",
                    ("superseded by a newer claim", stamp, task.id, token))
                conn.execute("RELEASE SAVEPOINT scheduler_claim")
                task.claim_token = token
                task.claimed_at = stamp
                claimed.append(task)
            except _ClaimCancelled:
                raise
            except BaseException:
                conn.rollback()
                raise
        if should_stop is not None and should_stop():
            raise _ClaimCancelled
        conn.commit()
        return claimed
    except _ClaimCancelled:
        conn.rollback()
        return []
    except BaseException:
        conn.rollback()
        raise


def record_failure(conn: sqlite3.Connection, task_id: int, error: str,
                   token: str | None = None) -> bool:
    """Record a failed attempt. With a token, only the current claim may write."""
    if token is None:
        conn.execute(
            "UPDATE scheduled_tasks SET failures = failures + 1, last_error = ? WHERE id = ?",
            (error[:500], task_id))
        # A task that has failed MAX_FAILURES times in a row stops: a broken prompt
        # billed every hour is worse than a silent gap someone will notice.
        conn.execute("UPDATE scheduled_tasks SET enabled = 0 WHERE id = ? AND failures >= ?",
                     (task_id, MAX_FAILURES))
        conn.commit()
        return True
    stamp = _stamp(datetime.now())
    _begin_write(conn)
    try:
        if not _token_is_current(conn, task_id, token, ("claimed",)):
            conn.rollback()
            return False
        conn.execute(
            "UPDATE scheduled_executions SET state = 'failed', error = ?, finished_at = ? "
            "WHERE task_id = ? AND claim_token = ? AND state = 'claimed'",
            (error[:500], stamp, task_id, token))
        conn.execute(
            "UPDATE scheduled_tasks SET failures = failures + 1, last_error = ? "
            "WHERE id = ? AND claim_token = ?", (error[:500], task_id, token))
        conn.execute("UPDATE scheduled_tasks SET enabled = 0 WHERE id = ? AND failures >= ?",
                     (task_id, MAX_FAILURES))
        conn.commit()
        return True
    except BaseException:
        conn.rollback()
        raise


def record_delivery(conn: sqlite3.Connection, task_id: int, ok: bool, note: str,
                    now: datetime | None = None, token: str | None = None) -> bool:
    """记下这次投递的结果，并把它写进带 token 的那次执行记录。

    之前只看异常，于是「发送器返回失败」被悄悄吞掉——用户在 Discord 里什么
    也没收到，日志里也什么都没有。失败必须落在任务行上，才看得到。
    """
    stamp = _stamp(now or datetime.now())
    if token is None:
        if ok:
            conn.execute("UPDATE scheduled_tasks SET last_delivered_at = ?, "
                         "last_delivery_error = '' WHERE id = ?", (stamp, task_id))
        else:
            conn.execute("UPDATE scheduled_tasks SET last_delivery_error = ? WHERE id = ?",
                         ((note or "delivery failed")[:500], task_id))
        conn.commit()
        return True
    _begin_write(conn)
    try:
        if not _token_is_current(conn, task_id, token, ("claimed", "succeeded")):
            conn.rollback()
            return False
        error = "" if ok else (note or "delivery failed")[:500]
        if ok:
            conn.execute("UPDATE scheduled_tasks SET last_delivered_at = ?, "
                         "last_delivery_error = '' WHERE id = ? AND claim_token = ?",
                         (stamp, task_id, token))
            conn.execute(
                "UPDATE scheduled_executions SET delivery_state = 'delivered', "
                "delivery_error = '', delivered_at = ? WHERE task_id = ? AND claim_token = ?",
                (stamp, task_id, token))
        else:
            conn.execute("UPDATE scheduled_tasks SET last_delivery_error = ? "
                         "WHERE id = ? AND claim_token = ?", (error, task_id, token))
            conn.execute(
                "UPDATE scheduled_executions SET delivery_state = 'failed', "
                "delivery_error = ? WHERE task_id = ? AND claim_token = ?",
                (error, task_id, token))
        conn.commit()
        return True
    except BaseException:
        conn.rollback()
        raise


def record_success(conn: sqlite3.Connection, task_id: int,
                   token: str | None = None) -> bool:
    """Record a successful attempt. With a token, only the current claim may write."""
    if token is None:
        conn.execute("UPDATE scheduled_tasks SET failures = 0, last_error = '' WHERE id = ?",
                     (task_id,))
        conn.commit()
        return True
    stamp = _stamp(datetime.now())
    _begin_write(conn)
    try:
        if not _token_is_current(conn, task_id, token, ("claimed",)):
            conn.rollback()
            return False
        conn.execute(
            "UPDATE scheduled_executions SET state = 'succeeded', error = '', "
            "finished_at = ? WHERE task_id = ? AND claim_token = ? AND state = 'claimed'",
            (stamp, task_id, token))
        conn.execute(
            "UPDATE scheduled_tasks SET failures = 0, last_error = '' "
            "WHERE id = ? AND claim_token = ?", (task_id, token))
        conn.commit()
        return True
    except BaseException:
        conn.rollback()
        raise


def run_due(conn: sqlite3.Connection, runner, deliver=None,
            now: datetime | None = None, logger=print,
            should_stop=None) -> list[dict]:
    """Run every due task once. Returns what happened, for tests and the CLI."""
    outcomes: list[dict] = []
    if should_stop is not None and should_stop():
        return outcomes
    for task in claim_due(conn, now, should_stop=should_stop):
        token = task.claim_token
        if should_stop is not None and should_stop():
            _interrupt_claim(conn, task.id, token, "scheduler stopped before execution")
            continue
        logger(f"(schedule) #{task.id} running: {task.prompt[:60]}")
        try:
            result = runner.respond_sync(task.prompt, session_id=f"schedule:{task.id}")
        except Exception as exc:                       # noqa: BLE001 — one task must not stop the rest
            record_failure(conn, task.id, f"{type(exc).__name__}: {exc}", token=token)
            outcomes.append({"task": task, "ok": False, "error": str(exc)})
            logger(f"(schedule) #{task.id} failed: {exc}")
            continue
        if not record_success(conn, task.id, token=token):
            logger(f"(schedule) #{task.id} result dropped: the claim is no longer current")
            outcomes.append({"task": task, "ok": False,
                             "error": "the claim is no longer current"})
            continue
        delivered = ""
        if deliver is not None:
            try:
                outcome = deliver(task, result.reply or "", getattr(result, "images", []))
                # A deliverer may say (ok, note) or just a note; both are welcome.
                sent, delivered = outcome if isinstance(outcome, tuple) else (True, str(outcome))
                if not record_delivery(conn, task.id, sent, delivered, token=token):
                    logger(f"(schedule) #{task.id} delivery record dropped: "
                           "the claim is no longer current")
                else:
                    if not sent:
                        logger(f"(schedule) #{task.id} 投递失败: {delivered}")
                    # Only when it actually arrived: recording a failed push would let
                    # the next turn speak as if the person had seen it.
                    if sent and record_in_session(conn, task, result.reply or "",
                                                  task.deliver, token=token):
                        delivered += " · recorded in that conversation"
            except Exception as exc:                   # noqa: BLE001 — delivery is best effort
                delivered = f"delivery failed: {exc}"
                try:
                    record_delivery(conn, task.id, False, delivered, token=token)
                except Exception:
                    pass
                logger(f"(schedule) #{task.id} {delivered}")
        outcomes.append({"task": task, "ok": True, "reply": result.reply,
                         "delivered": delivered})
    return outcomes


def _database_path(conn: sqlite3.Connection) -> str:
    try:
        rows = conn.execute("PRAGMA database_list").fetchall()
    except sqlite3.Error:
        return ""
    for row in rows:
        if len(row) >= 3 and row[1] == "main":
            return str(row[2] or "")
    return ""


def _renew_leases(conn: sqlite3.Connection, owner: str,
                  now: datetime | None = None) -> int:
    """Keep this scheduler thread's live claims fresh during a long turn."""
    moment = now or datetime.now()
    expiry = _stamp(moment + timedelta(seconds=CLAIM_LEASE_SECONDS))
    cur = conn.execute(
        "UPDATE scheduled_executions SET lease_expires_at = ? "
        "WHERE state = 'claimed' AND owner = ?", (expiry, owner))
    return cur.rowcount


def _heartbeat_loop(path: str, owner: str, stop: threading.Event,
                    interval: float, logger=print) -> None:
    """Renew running claims; a second scheduler must not reap live work."""
    conn = sqlite3.connect(path, timeout=10)
    try:
        conn.execute("PRAGMA busy_timeout=10000")
        while not stop.wait(max(0.01, float(interval))):
            try:
                _begin_write(conn)
                _renew_leases(conn, owner)
                conn.commit()
            except Exception as exc:              # noqa: BLE001 — retry after busy DB
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
                logger(f"(schedule) lease heartbeat failed: {type(exc).__name__}: {exc}")
    finally:
        conn.close()


class Scheduler(threading.Thread):
    """A daemon thread that runs due tasks for as long as Lingxi is up.

    Takes a connection OR a factory. A SQLite connection belongs to the thread
    that opened it, and the dashboard opened its own on the main thread — so the
    dashboard passes `lambda: connect(home)` and the thread opens its own.

    `stop()` signals the thread, cancels a claim that has not committed yet, and
    joins it for up to `timeout` seconds. A runner already in progress is not
    cancelled (the runner contract is unchanged); the thread finishes that tick
    and then exits without claiming another slot. `wait_idle()` lets a caller
    wait for the in-flight tick on its own schedule.
    """

    def __init__(self, conn, runner, deliver=None,
                 tick: float = TICK_SECONDS, logger=print,
                 coordinator=None, heartbeat: float = CLAIM_HEARTBEAT_SECONDS) -> None:
        super().__init__(daemon=True, name="lingxi-scheduler")
        self._source = conn
        self._conn = None
        self._runner = runner
        self._deliver = deliver
        self._tick = tick
        # NOT `_stop`: Thread._stop() is an internal method, and shadowing it
        # makes join() raise `'Event' object is not callable`.
        self._stopped = threading.Event()
        self._logger = logger
        self.coordinator = coordinator
        self._heartbeat_seconds = heartbeat
        self._state = threading.Condition()
        self._active = False

    @property
    def active(self) -> bool:
        """Whether a tick is currently claiming or running tasks."""
        with self._state:
            return self._active

    def _set_active(self, active: bool) -> None:
        with self._state:
            self._active = active
            if not active:
                self._state.notify_all()

    def wait_idle(self, timeout: float | None = None) -> bool:
        """Wait until no tick is active. Returns False if the timeout elapsed.

        A running scheduler may start another tick after this returns; combine
        it with stop() when the goal is to drain the current tick before shutdown.
        """
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._state:
            while self._active:
                if deadline is None:
                    self._state.wait()
                    continue
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._state.wait(remaining)
            return True

    def stop(self, timeout: float | None = DEFAULT_STOP_TIMEOUT) -> bool:
        """Stop claiming new slots and join for up to `timeout` seconds.

        Returns True if the thread is still active when the wait ends (for
        example an arbitrary runner is still blocked); False when it has exited
        or was never started. The stop flag is set either way, so after the
        current tick the thread exits without another claim.
        """
        self._stopped.set()
        if not self.is_alive():
            return False
        if threading.current_thread() is self:
            # Called from the runner's own thread: joining self is an error.
            return True
        self.join(timeout)
        return self.is_alive()

    def connection(self) -> sqlite3.Connection:
        if callable(self._source):
            if self._conn is None:
                self._conn = self._source()
            return self._conn
        return self._source

    def run(self) -> None:
        conn = self.connection()
        heartbeat_stop = threading.Event()
        heartbeat_thread = None
        try:
            path = _database_path(conn)
            if path:
                heartbeat_thread = threading.Thread(
                    target=_heartbeat_loop,
                    args=(path, _owner(), heartbeat_stop, self._heartbeat_seconds,
                          self._logger),
                    daemon=True, name="lingxi-schedule-heartbeat")
                heartbeat_thread.start()
            self._logger(f"(schedule) running {len(tasks(conn))} task(s), "
                         f"checking every {self._tick:.0f}s")
            while not self._stopped.wait(self._tick):
                if self._stopped.is_set():
                    break
                lease = None
                if self.coordinator is not None:
                    try:
                        lease = self.coordinator.acquire("scheduler")
                    except ShutdownRequested:
                        break
                self._set_active(True)
                try:
                    if not self._stopped.is_set():
                        should_stop = self._stopped.is_set
                        if lease is not None and lease.cancel is not None:
                            should_stop = lambda lease=lease: (
                                self._stopped.is_set() or lease.cancel.is_set())
                        run_due(conn, self._runner, self._deliver, logger=self._logger,
                                should_stop=should_stop)
                except Exception as exc:               # noqa: BLE001 — a bad tick must not kill the thread
                    self._logger(f"(schedule) tick failed: {type(exc).__name__}: {exc}")
                finally:
                    self._set_active(False)
                    if lease is not None:
                        lease.release()
        finally:
            heartbeat_stop.set()
            if heartbeat_thread is not None:
                heartbeat_thread.join(timeout=2)
            self._set_active(False)


def session_for(target: str) -> str:
    """The conversation a delivered result belongs in, or "".

    `discord:<guild>:<channel>` names a conversation; `discord:<channel>` names
    only a mailbox. The difference matters: a pushed message the bot cannot see
    (Discord does not echo a bot's own messages back over the gateway) leaves the
    conversation with no record of it, so a follow-up question the next morning
    arrives with no idea what was reported.
    """
    prefix, _, rest = (target or "").partition(":")
    if prefix.strip().lower() != "discord":
        return ""
    parts = [part for part in rest.split(":") if part]
    return f"discord:{parts[0]}:{parts[1]}" if len(parts) >= 2 else ""


def record_in_session(conn: sqlite3.Connection, task: Task, text: str, target: str,
                      token: str | None = None) -> bool:
    """Write a delivered result into that conversation's own history.

    With a token, the insert only happens while that claim is still the task's
    current one, so a stale worker cannot append to a newer attempt's history.
    """
    session = session_for(target)
    if not session or not (text or "").strip():
        return False
    content = f"（定时任务 #{task.id} 汇报）\n{text}"
    if token is not None:
        cur = conn.execute(
            "INSERT INTO chat_log (role, content, session_id, source) "
            "SELECT ?, ?, ?, ? WHERE EXISTS "
            "(SELECT 1 FROM scheduled_tasks WHERE id = ? AND claim_token = ?)",
            ("assistant", content, session, "schedule", task.id, token))
        if cur.rowcount != 1:
            conn.rollback()
            return False
        conn.commit()
        return True
    conn.execute(
        "INSERT INTO chat_log (role, content, session_id, source) VALUES (?,?,?,?)",
        ("assistant", content, session, "schedule"))
    conn.commit()
    return True


def outbox_path(home: Path, task: Task, when: datetime | None = None,
                execution_id: str | None = None) -> Path:
    when = when or datetime.now()
    folder = Path(home) / "outbox"
    folder.mkdir(parents=True, exist_ok=True)
    token = execution_id if execution_id is not None else getattr(task, "claim_token", "")
    suffix = f"-{token}" if token else ""
    return folder / f"scheduled-{when:%Y%m%d-%H%M%S}-task{task.id}{suffix}.md"


def write_outbox(home: Path, task: Task, text: str,
                 execution_id: str | None = None) -> Path:
    """The result always lands on disk, delivered or not.

    A scheduled turn runs while nobody is watching; if delivery fails, the text
    still has to exist somewhere a person can find it.
    """
    path = outbox_path(home, task, execution_id=execution_id)
    path.write_text(f"# task #{task.id} · {task.schedule}\n\n{task.prompt}\n\n---\n\n{text}\n",
                    encoding="utf-8")
    return path
