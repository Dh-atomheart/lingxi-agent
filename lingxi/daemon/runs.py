"""Durable daemon-owned runs: queue, SQLite event log, idempotency, recovery.

HTTP request threads only submit and observe. One worker owns execution, so a
closed window or dropped SSE stream cannot cancel a turn. A daemon restart
never re-executes an interrupted run (no duplicate model calls or side
effects); it records the truth as ``interrupted`` for the user to inspect or
submit again with a new idempotency key.
"""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import queue
import re
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from lingxi.daemon.lifecycle import ShutdownRequested

TERMINAL_STATES = frozenset({"done", "error", "cancelled", "interrupted"})
_ID = re.compile(r"^run_[0-9a-f]{16,32}$")
MAX_MESSAGE_CHARS = 100_000
MAX_IDEMPOTENCY_KEY = 128
LEGACY_SESSION_ID = "default"
MAX_ACTIVE_RUNS = 16
# Keep recent terminal history bounded; active/queued runs are never pruned.
MAX_RETAINED_RUNS = 500


@dataclass
class RunControl:
    """The one run's handle into real work: cancellation and completion.

    ``cancel`` is checked at dispatch boundaries, never used to pretend an
    already-started side effect was rolled back.  ``complete`` durably records
    that a final answer exists before post-answer bookkeeping runs.
    """

    run_id: str
    session_id: str
    cancel: threading.Event
    _checkpoint: Callable[[dict[str, Any]], None]

    @property
    def cancelled(self) -> bool:
        return self.cancel.is_set()

    def complete(self, payload: dict[str, Any]) -> None:
        self._checkpoint(dict(payload))


class RunError(Exception):
    """A caller-facing validation/conflict error with an HTTP status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _utc() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _message_hash(message: str, session_id: str = "") -> str:
    """Fingerprint the request, including the session fixed at submit time."""
    payload = json.dumps(
        {"message": message, "session_id": session_id},
        ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _accepts_session(runner: Callable[..., Any]) -> bool:
    """Whether a runner can take a third `session_id` argument. Older two-arg
    runners (and eval fakes) keep working untouched."""
    try:
        params = list(inspect.signature(runner).parameters.values())
    except (TypeError, ValueError):
        return False
    names = {p.name for p in params}
    if "session_id" in names:
        return True
    # A three-argument runner may instead have declared the optional control
    # handle positionally.  It is not a session runner just because it has
    # three positional parameters.
    if "control" in names and not any(p.kind == p.VAR_POSITIONAL for p in params):
        return False
    if any(p.kind == p.VAR_POSITIONAL for p in params):
        return True
    positional = [p for p in params
                  if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
    return len(positional) >= 3


def _accepts_control(runner: Callable[..., Any]) -> bool:
    """Whether a runner takes the optional ``control=`` keyword."""
    try:
        params = inspect.signature(runner).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(p.name == "control" for p in params)


class RunManager:
    """One worker, one SQLite file, long-pollable append-only events."""

    def __init__(
        self,
        home: str | Path,
        runner: Callable[[str, Callable[[str, dict[str, Any]], None]], None] | None = None,
        *,
        db_path: str | Path | None = None,
        coordinator: Any = None,
    ) -> None:
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.db_path = Path(db_path) if db_path is not None else self.home / "daemon_runs.db"
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._db = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=10.0)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=NORMAL")
        self._db.execute("PRAGMA busy_timeout=10000")
        self._init_schema()
        self._secure_db_files()
        self._queue: queue.Queue[str | None] = queue.Queue()
        self._messages: dict[str, str] = {}
        self._controls: dict[str, RunControl] = {}
        self._stopping = False
        self._started = False
        self._accepting = True
        self._closed = False
        self._deferred_close = False
        self._worker: threading.Thread | None = None
        self.coordinator = coordinator
        self.runner = runner or self._default_runner()
        self._runner_accepts_session = _accepts_session(self.runner)
        self._runner_accepts_control = _accepts_control(self.runner)
        self._recover_on_open()

    def _secure_db_files(self) -> None:
        """Run history can contain conversation text; keep its files private."""
        paths = [self.db_path, Path(str(self.db_path) + "-wal"), Path(str(self.db_path) + "-shm")]
        for path in paths:
            if not path.exists():
                continue
            if os.name == "nt":
                from lingxi.daemon.discovery import _harden_windows_acl

                _harden_windows_acl(path)
            else:
                os.chmod(path, 0o600)

    @staticmethod
    def _default_runner() -> Callable[[str, Callable[[str, dict[str, Any]], None]], None]:
        from lingxi.ops import dashboard

        return dashboard.chat_stream

    def _init_schema(self) -> None:
        with self._lock:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    message_hash TEXT NOT NULL,
                    source TEXT NOT NULL,
                    status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    started_at TEXT,
                    finished_at TEXT,
                    cancel_requested INTEGER NOT NULL DEFAULT 0,
                    error TEXT,
                    final_json TEXT,
                    session_id TEXT NOT NULL DEFAULT '',
                    completion_json TEXT
                );
                CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at DESC);
                CREATE TABLE IF NOT EXISTS run_events (
                    run_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (run_id, seq)
                );
                CREATE TABLE IF NOT EXISTS idempotency_tombstones (
                    idempotency_key TEXT PRIMARY KEY,
                    message_hash TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    pruned_at TEXT NOT NULL
                );
                """
            )
            # Idempotent additive migration for databases created before
            # session_id existed (SQLite has no ADD COLUMN IF NOT EXISTS).
            cols = {row[1] for row in self._db.execute("PRAGMA table_info(runs)").fetchall()}
            if "session_id" not in cols:
                self._db.execute("ALTER TABLE runs ADD COLUMN session_id TEXT DEFAULT ''")
            if "completion_json" not in cols:
                self._db.execute("ALTER TABLE runs ADD COLUMN completion_json TEXT")
            self._db.commit()
            self._prune_retained_locked()

    def _recover_on_open(self) -> None:
        """Publish a complete checkpoint, otherwise record an interruption.

        Recovery never re-executes a turn: a completed final answer may be
        promoted to success, while work with an unknown side effect is visible
        as interrupted.  Both outcomes use one transaction for row + event.
        """
        with self._lock:
            rows = self._db.execute(
                "SELECT id, session_id FROM runs WHERE status IN ('queued','running')"
            ).fetchall()
            for row in rows:
                completion = self._completion_locked(row["id"])
                if completion is not None:
                    self._terminal_locked(
                        row["id"], "done", event_kind="done",
                        final=completion["final"], event_payload=completion["event"])
                else:
                    self._terminal_locked(
                        row["id"], "interrupted", event_kind="run_interrupted",
                        event_payload={
                            "run_id": row["id"],
                            "error": "daemon restarted before this run finished; it was not retried",
                        },
                        error="daemon restarted before run finished; not retried")

    # -- worker lifecycle -------------------------------------------------
    def start(self) -> RunManager:
        with self._lock:
            if self._started and self._worker is not None and self._worker.is_alive():
                return self
            self._stopping = False
            self._accepting = True
            self._started = True
            self._worker = threading.Thread(target=self._work, name="lingxi-run-worker", daemon=True)
            self._worker.start()
        return self

    def stop(self, timeout: float = 5.0) -> None:
        self.begin_drain()
        with self._lock:
            worker = self._worker
        if worker is not None and worker.is_alive():
            worker.join(timeout=timeout)
        with self._lock:
            if worker is not None and worker.is_alive():
                # A synchronous turn is still running. Keep SQLite open; the
                # worker writes its terminal events and closes it on exit.
                self._deferred_close = True
                return
            self._worker = None
        self.close()

    def begin_drain(self, *, cancel: bool = False) -> dict[str, int]:
        """Stop intake and queue, optionally signal active turns to unwind.

        Active calls that already crossed their dispatch boundary may finish
        and are allowed to commit.  A forced drain only sets the same tokens
        used by Stop; it never marks a still-running turn terminal.
        """
        with self._lock:
            already = self._stopping
            self._stopping = True
            self._accepting = False
            worker = self._worker
            queued = self._db.execute(
                "SELECT id FROM runs WHERE status='queued'").fetchall()
            for queued_row in queued:
                run_id = queued_row["id"]
                self._terminal_locked(
                    run_id, "interrupted", event_kind="run_interrupted",
                    event_payload={
                        "run_id": run_id,
                        "error": "daemon stopping before this run started; not retried",
                    },
                    error="daemon stopping before run started; not retried")
            if cancel:
                for run_id, control in list(self._controls.items()):
                    control.cancel.set()
                self._db.execute(
                    "UPDATE runs SET cancel_requested=1 WHERE status='running'")
                self._db.commit()
                if self.coordinator is not None:
                    self.coordinator.cancel_active()
            self._cond.notify_all()
        if already:
            return {"active": self.count_active(), "cancelled_active": 0}
        if worker is not None and worker.is_alive():
            self._queue.put(None)
        return {"active": self.count_active(), "cancelled_active": 0}

    def cancel_active(self) -> int:
        """Signal every currently running turn; return how many were signalled."""
        with self._lock:
            controls = list(self._controls.items())
            for run_id, control in controls:
                control.cancel.set()
            self._db.execute(
                "UPDATE runs SET cancel_requested=1 WHERE status='running'")
            self._db.commit()
            return sum(1 for _, control in controls if control.cancel.is_set())

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._db.close()
            except sqlite3.Error:
                pass

    def stop_accepting(self) -> None:
        with self._lock:
            self._accepting = False

    def _work(self) -> None:
        try:
            while True:
                run_id = self._queue.get()
                if run_id is None:
                    return
                with self._lock:
                    row = self._run_row(run_id)
                    if row is None or row["status"] != "queued" or row["cancel_requested"]:
                        continue
                    if self._stopping:
                        # Never start queued work after a stop was requested;
                        # the user can resubmit deliberately after restart.
                        self._messages.pop(run_id, None)
                        self._terminal_locked(
                            run_id, "interrupted", event_kind="run_interrupted",
                            event_payload={
                                "run_id": run_id,
                                "error": "daemon stopping before this run started; not retried",
                            },
                            error="daemon stopping before run started; not retried",
                        )
                        continue
                    message = self._messages.pop(run_id, None)
                    if message is None:
                        self._terminal_locked(
                            run_id, "interrupted", event_kind="run_interrupted",
                            event_payload={
                                "run_id": run_id,
                                "error": "run payload no longer available in memory",
                            },
                            error="run payload no longer available in memory")
                        continue
                    self._db.execute(
                        "UPDATE runs SET status='running', started_at=? WHERE id=?",
                        (_utc(), run_id),
                    )
                    self._db.commit()
                    self._cond.notify_all()
                lease = None
                control = self._controls.get(run_id)
                if self.coordinator is not None:
                    try:
                        lease = self.coordinator.acquire(
                            "run", control.cancel if control is not None else None)
                    except ShutdownRequested:
                        with self._lock:
                            self._terminal_locked(
                                run_id, "interrupted", event_kind="run_interrupted",
                                event_payload={
                                    "run_id": run_id,
                                    "error": "daemon draining before this run started; not retried",
                                },
                                error="daemon draining before run started; not retried")
                        continue
                try:
                    self._execute(run_id, message, row["session_id"] or "")
                finally:
                    if lease is not None:
                        lease.release()
        finally:
            with self._lock:
                if self._deferred_close and not self._closed:
                    self._deferred_close = False
                    self._closed = True
                    try:
                        self._db.close()
                    except sqlite3.Error:
                        pass

    def _execute(self, run_id: str, message: str, session_id: str = "") -> None:
        control = self._controls.get(run_id)
        if control is None:
            control = RunControl(
                run_id, session_id, threading.Event(),
                lambda payload: self._checkpoint_completion(run_id, payload))
            with self._lock:
                self._controls[run_id] = control

        def emit(kind: str, ev: dict[str, Any]) -> None:
            payload = dict(ev) if isinstance(ev, dict) else {"value": ev}
            event_payload = {**payload, "run_id": run_id} if "run_id" not in payload else payload
            event_kind = str(kind)
            with self._lock:
                row = self._run_row(run_id)
                if row is None or row["status"] in TERMINAL_STATES:
                    return
                if event_kind == "done":
                    # Stage the final answer durably.  No terminal event is
                    # visible until the row and that event commit together.
                    self._checkpoint_locked(run_id, payload, event_payload)
                    return
                self._append_event_locked(run_id, event_kind, event_payload)
                self._db.commit()
                self._cond.notify_all()

        try:
            if self._runner_accepts_control and self._runner_accepts_session:
                self.runner(message, emit, session_id, control=control)
            elif self._runner_accepts_control:
                self.runner(message, emit, control=control)
            elif self._runner_accepts_session:
                self.runner(message, emit, session_id)
            else:
                self.runner(message, emit)
            with self._lock:
                row = self._run_row(run_id)
                if row is None:
                    return
                completion = self._completion_locked(run_id)
                if completion is not None:
                    self._finish_completion_locked(run_id, completion)
                elif row["cancel_requested"]:
                    self._terminal_locked(
                        run_id, "cancelled", event_kind="run_cancelled",
                        event_payload={"run_id": run_id,
                                       "note": "cancel requested before the turn completed"})
                else:
                    text = "runner ended without a done event"
                    self._terminal_locked(
                        run_id, "error", event_kind="run_error",
                        event_payload={"run_id": run_id, "error": text}, error=text)
        except BaseException as exc:  # noqa: BLE001 - persist the failure, never kill the worker
            with self._lock:
                row = self._run_row(run_id)
                if row is None or row["status"] in TERMINAL_STATES:
                    return
                completion = self._completion_locked(run_id)
                if completion is not None:
                    # The final answer exists. A failure in post-answer
                    # bookkeeping is a warning, not a lost or inverted answer.
                    warning = f"{type(exc).__name__}: {exc}"
                    self._append_event_locked(
                        run_id, "run_warning",
                        {"run_id": run_id, "error": warning,
                         "note": "failure after the final answer; the answer is kept"})
                    self._finish_completion_locked(run_id, completion)
                elif row["cancel_requested"]:
                    self._terminal_locked(
                        run_id, "cancelled", event_kind="run_cancelled",
                        event_payload={"run_id": run_id,
                                       "note": "cancelled while work was in progress"})
                else:
                    text = f"{type(exc).__name__}: {exc}"
                    self._terminal_locked(
                        run_id, "error", event_kind="run_error",
                        event_payload={"run_id": run_id, "error": text}, error=text)

    # -- public API -------------------------------------------------------
    def submit(self, message: object, idempotency_key: object, source: object = "dashboard",
               session_id: object = "") -> tuple[dict[str, Any], bool]:
        if not isinstance(message, str) or not message.strip():
            raise RunError(400, "message must be a non-empty string")
        if len(message) > MAX_MESSAGE_CHARS:
            raise RunError(400, f"message is longer than {MAX_MESSAGE_CHARS} characters")
        if not isinstance(idempotency_key, str) or not idempotency_key.strip() or len(idempotency_key) > MAX_IDEMPOTENCY_KEY:
            raise RunError(400, f"idempotency_key must be a non-empty string of at most {MAX_IDEMPOTENCY_KEY} characters")
        key = idempotency_key.strip()
        if not isinstance(source, str) or not source.strip():
            source = "dashboard"
        source = source.strip()[:32]
        if session_id is None or session_id == "":
            # Legacy callers without a session get one deterministic identity,
            # fixed here at submit time and persisted with the run. The worker
            # never consults ambient/current UI session state.
            session = LEGACY_SESSION_ID
        elif (not isinstance(session_id, str) or not session_id.strip()
              or len(session_id.strip()) > 200
              or any(ord(ch) < 32 for ch in session_id)):
            raise RunError(400, "session_id must be a non-empty string of at most 200 characters")
        else:
            session = session_id.strip()
        digest = _message_hash(message, session)
        with self._lock:
            if self._closed or not self._accepting:
                raise RunError(503, "run service is stopping")
            existing = self._db.execute("SELECT * FROM runs WHERE idempotency_key=?", (key,)).fetchone()
            if existing is not None:
                if existing["message_hash"] != digest or (existing["session_id"] or "") != session:
                    raise RunError(
                        409,
                        "idempotency_key was already used for a different message or session",
                    )
                return self._public_run(existing), False
            pruned = self._db.execute(
                "SELECT run_id FROM idempotency_tombstones WHERE idempotency_key=?", (key,)
            ).fetchone()
            if pruned is not None:
                # The original terminal run aged out of retained history. Its
                # key must never submit again: callers get 409 instead of a
                # duplicate model/tool execution; use a fresh key to retry.
                raise RunError(409, "idempotency_key belonged to a pruned run; use a new key to submit again")
            if self.count_active() >= MAX_ACTIVE_RUNS:
                raise RunError(429, "too many active runs; wait for one to finish")
            run_id = "run_" + secrets.token_hex(10)
            now = _utc()
            self._db.execute(
                "INSERT INTO runs(id,idempotency_key,message_hash,source,status,created_at,session_id) "
                "VALUES(?,?,?,?,?,?,?)",
                (run_id, key, digest, source, "queued", now, session),
            )
            self._messages[run_id] = message
            self._controls[run_id] = RunControl(
                run_id, session, threading.Event(),
                lambda payload, rid=run_id: self._checkpoint_completion(rid, payload))
            self._db.commit()
            self._cond.notify_all()
            row = self._run_row(run_id)
            if self._started and not self._stopping:
                self._queue.put(run_id)
            return self._public_run(row), True

    def get(self, run_id: str) -> dict[str, Any] | None:
        if not isinstance(run_id, str) or not _ID.match(run_id):
            return None
        with self._lock:
            row = self._run_row(run_id)
            return self._public_run(row) if row is not None else None

    def list(self, limit: int = 20, status: str | None = None) -> list[dict[str, Any]]:
        limit = min(max(int(limit), 1), 100)
        with self._lock:
            if status:
                rows = self._db.execute(
                    "SELECT * FROM runs WHERE status=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                    (status, limit),
                ).fetchall()
            else:
                rows = self._db.execute(
                    "SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?", (limit,)
                ).fetchall()
            return [self._public_run(r) for r in rows]

    def cancel(self, run_id: str) -> dict[str, Any] | None:
        if not isinstance(run_id, str) or not _ID.match(run_id):
            return None
        with self._lock:
            row = self._run_row(run_id)
            if row is None:
                return None
            if row["status"] in TERMINAL_STATES:
                return self._public_run(row)
            control = self._controls.get(run_id)
            if control is not None:
                control.cancel.set()
            self._db.execute("UPDATE runs SET cancel_requested=1 WHERE id=?", (run_id,))
            self._db.commit()
            row = self._run_row(run_id)
            if row["status"] == "queued":
                # Never started: it is safe to finish immediately. The worker
                # will skip it when it reaches the queue head.
                self._messages.pop(run_id, None)
                self._terminal_locked(
                    run_id, "cancelled", event_kind="run_cancelled",
                    event_payload={"run_id": run_id, "note": "cancelled before start"})
            self._cond.notify_all()
            return self._public_run(self._run_row(run_id))

    def count_active(self) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued','running')"
            ).fetchone()
            return int(row["n"])

    def last_seq(self, run_id: str) -> int:
        with self._lock:
            row = self._db.execute(
                "SELECT COALESCE(MAX(seq), 0) AS n FROM run_events WHERE run_id=?", (run_id,)
            ).fetchone()
            return int(row["n"])

    def wait_for_idle(self, timeout: float | None = None) -> bool:
        """Block until no queued/running rows remain; False on timeout."""
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._cond:
            while True:
                row = self._db.execute(
                    "SELECT COUNT(*) AS n FROM runs WHERE status IN ('queued','running')"
                ).fetchone()
                if int(row["n"]) == 0:
                    return True
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return False
                    self._cond.wait(timeout=min(remaining, 1.0))
                else:
                    self._cond.wait(timeout=1.0)

    def events_after(self, run_id: str, after: int = 0) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        with self._lock:
            run = self.get(run_id)
            if run is None:
                return None, []
            rows = self._db.execute(
                "SELECT seq, kind, payload, created_at FROM run_events "
                "WHERE run_id=? AND seq>? ORDER BY seq",
                (run_id, max(0, int(after))),
            ).fetchall()
            events = []
            for row in rows:
                try:
                    ev = json.loads(row["payload"])
                    if not isinstance(ev, dict):
                        ev = {"value": ev}
                except (TypeError, ValueError):
                    ev = {"raw": row["payload"]}
                ev["kind"] = row["kind"]
                ev["seq"] = row["seq"]
                ev["created_at"] = row["created_at"]
                events.append(ev)
            return run, events

    def wait_events(
        self, run_id: str, after: int = 0, wait_seconds: float = 0.0
    ) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        deadline = time.monotonic() + max(0.0, min(float(wait_seconds), 25.0))
        with self._cond:
            run, events = self.events_after(run_id, after)
            if run is None:
                return None, []
            while not events and run["status"] not in TERMINAL_STATES:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(timeout=min(remaining, 1.0))
                run, events = self.events_after(run_id, after)
                if run is None:
                    return None, []
            return run, events

    # -- storage helpers --------------------------------------------------
    def _run_row(self, run_id: str) -> sqlite3.Row | None:
        return self._db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()

    def _append_event_locked(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        owner = self._db.execute(
            "SELECT session_id FROM runs WHERE id=?", (run_id,)
        ).fetchone()
        if owner is not None and owner["session_id"]:
            # Never trust a runner-supplied label for the routing key.
            payload = {**payload, "session_id": owner["session_id"]}
        row = self._db.execute(
            "SELECT COALESCE(MAX(seq), 0) AS n FROM run_events WHERE run_id=?", (run_id,)
        ).fetchone()
        seq = int(row["n"]) + 1
        self._db.execute(
            "INSERT INTO run_events(run_id, seq, kind, payload, created_at) VALUES(?,?,?,?,?)",
            (run_id, seq, kind, json.dumps(payload, ensure_ascii=False, default=str), _utc()),
        )
        return seq

    def _completion_locked(self, run_id: str) -> dict[str, Any] | None:
        row = self._run_row(run_id)
        if row is None:
            return None
        try:
            value = json.loads(row["completion_json"]) if row["completion_json"] else None
        except (TypeError, ValueError):
            return None
        if not isinstance(value, dict) or not isinstance(value.get("final"), dict):
            return None
        event = value.get("event")
        if not isinstance(event, dict):
            event = {"run_id": run_id, **value["final"]}
        return {"final": value["final"], "event": event}

    def _checkpoint_locked(self, run_id: str, final: dict[str, Any],
                           event: dict[str, Any] | None = None) -> bool:
        """Persist a complete final answer without declaring the run terminal."""
        row = self._run_row(run_id)
        if row is None or row["status"] in TERMINAL_STATES:
            return False
        event_payload = event if event is not None else {
            "run_id": run_id, **final}
        record = {"final": final, "event": event_payload}
        self._db.execute(
            "UPDATE runs SET completion_json=? WHERE id=? AND status NOT IN "
            "('done','error','cancelled','interrupted')",
            (json.dumps(record, ensure_ascii=False, default=str), run_id),
        )
        self._db.commit()
        return True

    def _checkpoint_completion(self, run_id: str, payload: dict[str, Any]) -> None:
        with self._lock:
            self._checkpoint_locked(
                run_id, payload, {"run_id": run_id, **payload})
            self._cond.notify_all()

    def _finish_completion_locked(self, run_id: str, completion: dict[str, Any]) -> bool:
        final = completion["final"]
        status = "done"
        error = None
        if final.get("error") and "reply" not in final:
            status = "error"
            error = str(final.get("error"))
        return self._terminal_locked(
            run_id, status, event_kind="done", final=final,
            event_payload=completion["event"], error=error)

    def _terminal_locked(
        self, run_id: str, status: str, *, event_kind: str | None = None,
        event_payload: dict[str, Any] | None = None,
        error: str | None = None, final: dict[str, Any] | None = None,
    ) -> bool:
        """Write one terminal state and its terminal event in one transaction."""
        row = self._run_row(run_id)
        if row is None or row["status"] in TERMINAL_STATES:
            return False
        try:
            if event_kind is not None:
                self._append_event_locked(
                    run_id, event_kind, event_payload or {"run_id": run_id})
            cursor = self._db.execute(
                "UPDATE runs SET status=?, finished_at=?, error=?, final_json=? "
                "WHERE id=? AND status NOT IN ('done','error','cancelled','interrupted')",
                (status, _utc(), error,
                 json.dumps(final, ensure_ascii=False, default=str) if final is not None else None,
                 run_id),
            )
            if cursor.rowcount != 1:
                self._db.rollback()
                return False
            self._db.commit()
        except Exception:
            self._db.rollback()
            raise
        self._messages.pop(run_id, None)
        self._controls.pop(run_id, None)
        self._cond.notify_all()
        self._prune_retained_locked()
        return True

    def _prune_retained_locked(self) -> None:
        """Bound terminal history and its events; never touch active work."""
        rows = self._db.execute(
            "SELECT id FROM runs WHERE status IN ('done','error','cancelled','interrupted') "
            "ORDER BY COALESCE(finished_at, created_at) DESC, rowid DESC"
        ).fetchall()
        stale = [row["id"] for row in rows[MAX_RETAINED_RUNS:]]
        if not stale:
            return
        for start in range(0, len(stale), 400):
            chunk = stale[start:start + 400]
            marks = ",".join("?" for _ in chunk)
            self._db.execute(
                "INSERT OR REPLACE INTO idempotency_tombstones"
                "(idempotency_key,message_hash,run_id,status,pruned_at) "
                f"SELECT idempotency_key,message_hash,id,status,? FROM runs WHERE id IN ({marks})",
                [_utc(), *chunk],
            )
            self._db.execute(f"DELETE FROM run_events WHERE run_id IN ({marks})", chunk)
            self._db.execute(f"DELETE FROM runs WHERE id IN ({marks})", chunk)
        self._db.commit()

    def _public_run(self, row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        item = dict(row)
        try:
            final = json.loads(item.pop("final_json")) if item.get("final_json") else None
        except (TypeError, ValueError):
            final = None
        item["cancel_requested"] = bool(item.get("cancel_requested"))
        return {
            "id": item["id"], "status": item["status"], "source": item["source"],
            "session_id": item.get("session_id") or "",
            "created_at": item["created_at"], "started_at": item["started_at"],
            "finished_at": item["finished_at"], "cancel_requested": item["cancel_requested"],
            "error": item["error"], "final": final,
            "terminal": item["status"] in TERMINAL_STATES,
        }
