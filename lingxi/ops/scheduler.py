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

import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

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
    last_delivery_error TEXT DEFAULT ''   -- 投递失败要说出来，不能静默
);
CREATE INDEX IF NOT EXISTS scheduled_tasks_due
    ON scheduled_tasks (enabled, next_run_at);
"""

TICK_SECONDS = 30
MAX_FAILURES = 5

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
    cur = conn.execute("DELETE FROM scheduled_tasks WHERE id = ?", (task_id,))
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
                                     if "last_delivery_error" in keys else ""))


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
def claim_due(conn: sqlite3.Connection, now: datetime | None = None) -> list[Task]:
    """Tasks that are due, with their next slot ALREADY advanced and committed.

    Claiming before running is what makes this safe: a crash mid-turn costs one
    skipped run instead of a task that fires again on every reboot. Advancing
    from `now` (not from the missed slot) is what stops a laptop that slept for
    five hours from running five turns.
    """
    now = now or datetime.now()
    ensure_schema(conn)
    stamp = now.isoformat(sep=" ", timespec="seconds")
    # A task scheduled for two weeks stops on its own; leaving it "enabled" would
    # keep it in the list looking like it is still going to run.
    conn.execute("UPDATE scheduled_tasks SET enabled = 0 "
                 "WHERE enabled = 1 AND expires_at <> '' AND expires_at <= ?", (stamp,))
    rows = conn.execute(
        "SELECT * FROM scheduled_tasks WHERE enabled = 1 AND next_run_at <= ? "
        "ORDER BY next_run_at", (stamp,)).fetchall()
    claimed: list[Task] = []
    for row in rows:
        task = _task(row)
        ahead = next_run(task.schedule, now).isoformat(sep=" ", timespec="seconds")
        late = _late_minutes(task.next_run_at, now)
        if late > grace_minutes(task.schedule):
            # 错过了就是错过了：推向下一个时点，只记一笔，不跑。
            # 08:30 的任务在 10:20 开机时跑出来的东西，既不是 08:30 的结果，
            # 还会和 13:00 那一轮重复。
            conn.execute(
                "UPDATE scheduled_tasks SET next_run_at = ?, missed = missed + 1, "
                "last_missed_at = ? WHERE id = ?", (ahead, stamp, task.id))
            continue
        conn.execute(
            "UPDATE scheduled_tasks SET next_run_at = ?, last_run_at = ? WHERE id = ?",
            (ahead, stamp, task.id))
        claimed.append(task)
    conn.commit()
    return claimed


def record_failure(conn: sqlite3.Connection, task_id: int, error: str) -> None:
    conn.execute(
        "UPDATE scheduled_tasks SET failures = failures + 1, last_error = ? WHERE id = ?",
        (error[:500], task_id))
    # A task that has failed MAX_FAILURES times in a row stops: a broken prompt
    # billed every hour is worse than a silent gap someone will notice.
    conn.execute("UPDATE scheduled_tasks SET enabled = 0 WHERE id = ? AND failures >= ?",
                 (task_id, MAX_FAILURES))
    conn.commit()


def record_delivery(conn: sqlite3.Connection, task_id: int, ok: bool, note: str,
                    now: datetime | None = None) -> None:
    """记下这次投递的结果。

    之前只看异常，于是「发送器返回失败」被悄悄吞掉——用户在 Discord 里什么
    也没收到，日志里也什么都没有。失败必须落在任务行上，才看得到。
    """
    stamp = (now or datetime.now()).isoformat(sep=" ", timespec="seconds")
    if ok:
        conn.execute("UPDATE scheduled_tasks SET last_delivered_at = ?, "
                     "last_delivery_error = '' WHERE id = ?", (stamp, task_id))
    else:
        conn.execute("UPDATE scheduled_tasks SET last_delivery_error = ? WHERE id = ?",
                     ((note or "delivery failed")[:500], task_id))
    conn.commit()


def record_success(conn: sqlite3.Connection, task_id: int) -> None:
    conn.execute("UPDATE scheduled_tasks SET failures = 0, last_error = '' WHERE id = ?",
                 (task_id,))
    conn.commit()


def run_due(conn: sqlite3.Connection, runner, deliver=None,
            now: datetime | None = None, logger=print) -> list[dict]:
    """Run every due task once. Returns what happened, for tests and the CLI."""
    outcomes: list[dict] = []
    for task in claim_due(conn, now):
        logger(f"(schedule) #{task.id} running: {task.prompt[:60]}")
        try:
            result = runner.respond_sync(task.prompt, session_id=f"schedule:{task.id}")
        except Exception as exc:                       # noqa: BLE001 — one task must not stop the rest
            record_failure(conn, task.id, f"{type(exc).__name__}: {exc}")
            outcomes.append({"task": task, "ok": False, "error": str(exc)})
            logger(f"(schedule) #{task.id} failed: {exc}")
            continue
        record_success(conn, task.id)
        delivered = ""
        if deliver is not None:
            try:
                outcome = deliver(task, result.reply or "", getattr(result, "images", []))
                # A deliverer may say (ok, note) or just a note; both are welcome.
                sent, delivered = outcome if isinstance(outcome, tuple) else (True, str(outcome))
                record_delivery(conn, task.id, sent, delivered)
                if not sent:
                    logger(f"(schedule) #{task.id} 投递失败: {delivered}")
                # Only when it actually arrived: recording a failed push would let
                # the next turn speak as if the person had seen it.
                if sent and record_in_session(conn, task, result.reply or "", task.deliver):
                    delivered += " · recorded in that conversation"
            except Exception as exc:                   # noqa: BLE001 — delivery is best effort
                delivered = f"delivery failed: {exc}"
                logger(f"(schedule) #{task.id} {delivered}")
        outcomes.append({"task": task, "ok": True, "reply": result.reply,
                         "delivered": delivered})
    return outcomes


class Scheduler(threading.Thread):
    """A daemon thread that runs due tasks for as long as Lingxi is up.

    Takes a connection OR a factory. A SQLite connection belongs to the thread
    that opened it, and the dashboard opened its own on the main thread — so the
    dashboard passes `lambda: connect(home)` and the thread opens its own.
    """

    def __init__(self, conn, runner, deliver=None,
                 tick: float = TICK_SECONDS, logger=print) -> None:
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

    def stop(self) -> None:
        self._stopped.set()

    def connection(self) -> sqlite3.Connection:
        if callable(self._source):
            if self._conn is None:
                self._conn = self._source()
            return self._conn
        return self._source

    def run(self) -> None:
        conn = self.connection()
        self._logger(f"(schedule) running {len(tasks(conn))} task(s), "
                     f"checking every {self._tick:.0f}s")
        while not self._stopped.wait(self._tick):
            try:
                run_due(conn, self._runner, self._deliver, logger=self._logger)
            except Exception as exc:                   # noqa: BLE001 — a bad tick must not kill the thread
                self._logger(f"(schedule) tick failed: {type(exc).__name__}: {exc}")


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


def record_in_session(conn: sqlite3.Connection, task: Task, text: str, target: str) -> bool:
    """Write a delivered result into that conversation's own history."""
    session = session_for(target)
    if not session or not (text or "").strip():
        return False
    conn.execute(
        "INSERT INTO chat_log (role, content, session_id, source) VALUES (?,?,?,?)",
        ("assistant", f"（定时任务 #{task.id} 汇报）\n{text}", session, "schedule"))
    conn.commit()
    return True


def outbox_path(home: Path, task: Task, when: datetime | None = None) -> Path:
    when = when or datetime.now()
    folder = Path(home) / "outbox"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"scheduled-{when:%Y%m%d-%H%M%S}-task{task.id}.md"


def write_outbox(home: Path, task: Task, text: str) -> Path:
    """The result always lands on disk, delivered or not.

    A scheduled turn runs while nobody is watching; if delivery fails, the text
    still has to exist somewhere a person can find it.
    """
    path = outbox_path(home, task)
    path.write_text(f"# task #{task.id} · {task.schedule}\n\n{task.prompt}\n\n---\n\n{text}\n",
                    encoding="utf-8")
    return path
