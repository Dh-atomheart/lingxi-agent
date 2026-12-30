"""DETERMINISTIC EVAL — atomic scheduled-task claims, journal and fencing.

The failure this prevents: two Lingxi processes both select the same due row,
both run the task, and both bill the same slot. SQLite's write lock now makes
the claim atomic, and `scheduled_executions` remembers every (task, slot) so a
crash can never silently replay it.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from lingxi.ops import scheduler


@pytest.fixture
def db_path(tmp_path):
    path = tmp_path / "state.db"
    conn = sqlite3.connect(path)
    scheduler.ensure_schema(conn)
    scheduler.add(conn, "报到", "hourly", now=datetime(2026, 11, 18, 9, 0))
    conn.close()
    return path


def _journal(path):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute(
            "SELECT task_id, due_at, state, claim_token, error, delivery_state "
            "FROM scheduled_executions ORDER BY due_at").fetchall()
    finally:
        conn.close()


def test_a_scheduler_tick_holds_one_coordinator_lease(db_path):
    from lingxi.daemon.lifecycle import LifecycleCoordinator

    coordinator = LifecycleCoordinator()
    started = threading.Event()
    release = threading.Event()
    conn = sqlite3.connect(db_path)
    try:
        task_id = scheduler.add(
            conn, "lease check", "every 2m", now=datetime.now()).id
        assert scheduler.run_soon(conn, task_id, now=datetime.now())
    finally:
        conn.close()

    class Runner:
        def respond_sync(self, prompt, session_id=None):
            started.set()
            release.wait(3)
            return SimpleNamespace(reply="done", images=[])

    thread = scheduler.Scheduler(
        lambda: sqlite3.connect(db_path, timeout=10), Runner(),
        tick=0.02, logger=lambda *_: None, coordinator=coordinator)
    thread.start()
    try:
        assert started.wait(3)
        assert coordinator.active() == {"scheduler": 1}
        coordinator.begin_drain()
        assert coordinator.active_count() == 1
        release.set()
        assert coordinator.wait_idle(3)
        thread.join(timeout=3)
        assert not thread.is_alive(), "no new tick is admitted while draining"
    finally:
        release.set()
        thread.stop(timeout=1)


def test_heartbeat_stops_a_long_live_turn_from_being_reaped(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler, "CLAIM_LEASE_SECONDS", 1.0)
    started = threading.Event()
    release = threading.Event()
    db_file = tmp_path / "long-task.db"
    initial = datetime.now()
    conn = sqlite3.connect(db_file)
    try:
        scheduler.ensure_schema(conn)
        task_id = scheduler.add(
            conn, "long task", "every 2m", now=initial).id
        assert scheduler.run_soon(conn, task_id, now=initial)
    finally:
        conn.close()

    class Runner:
        def respond_sync(self, prompt, session_id=None):
            started.set()
            release.wait(5)
            return SimpleNamespace(reply="done", images=[])

    thread = scheduler.Scheduler(
        lambda: sqlite3.connect(db_file, timeout=10), Runner(),
        tick=0.02, heartbeat=0.03, logger=lambda *_: None)
    thread.start()
    try:
        assert started.wait(3)
        cutoff = initial + timedelta(seconds=1.05)
        deadline = initial + timedelta(seconds=5)
        # The initial claim expires at initial+1s. Once a heartbeat has renewed
        # it past the cutoff, another process must leave the live claim alone.
        while True:
            other = sqlite3.connect(db_file)
            try:
                lease = other.execute(
                    "SELECT lease_expires_at FROM scheduled_executions "
                    "WHERE task_id=? AND state='claimed'", (task_id,)).fetchone()
            finally:
                other.close()
            if lease and datetime.fromisoformat(lease[0]) > cutoff:
                break
            assert datetime.now() < deadline, "heartbeat did not renew"
            time.sleep(0.02)

        other = sqlite3.connect(db_file)
        try:
            assert scheduler.claim_due(other, cutoff) == []
            state = other.execute(
                "SELECT state FROM scheduled_executions WHERE task_id=? "
                "ORDER BY due_at DESC LIMIT 1", (task_id,)).fetchone()[0]
            assert state == "claimed", "another tick must not reap a heartbeat claim"
        finally:
            other.close()
    finally:
        release.set()
        thread.stop(timeout=3)
    conn = sqlite3.connect(db_file)
    try:
        assert conn.execute(
            "SELECT state FROM scheduled_executions WHERE task_id=?",
            (task_id,)).fetchone()[0] == "succeeded"
    finally:
        conn.close()


def test_two_connections_racing_for_one_slot_have_exactly_one_winner(db_path):
    now = datetime(2026, 11, 18, 10, 0)
    barrier = threading.Barrier(2, timeout=10)
    results: list[list[int] | None] = [None, None]
    failures: list[BaseException] = []

    def worker(index: int) -> None:
        conn = sqlite3.connect(db_path, timeout=10)
        try:
            conn.execute("PRAGMA busy_timeout=10000")
            barrier.wait()
            results[index] = [task.id for task in scheduler.claim_due(conn, now)]
        except BaseException as exc:
            failures.append(exc)
        finally:
            conn.close()

    threads = [threading.Thread(target=worker, args=(index,)) for index in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)

    assert not failures
    assert all(not thread.is_alive() for thread in threads)
    assert sorted(results, key=len) == [[], [1]], "the same slot must have one winner"
    rows = _journal(db_path)
    assert len(rows) == 1
    assert rows[0]["due_at"] == "2026-11-18 10:00:00"
    assert rows[0]["state"] == "claimed"

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    task = scheduler.get(conn, 1)
    conn.close()
    assert task.next_run_at == "2026-11-18 11:00:00"
    assert task.claim_token == rows[0]["claim_token"]


def test_two_real_processes_racing_for_one_slot_have_exactly_one_winner(db_path, tmp_path):
    remote_script = """
import json, os, sqlite3, sys
from datetime import datetime
from lingxi.ops import scheduler
db, go, stamp = sys.argv[1:4]
conn = sqlite3.connect(db)
scheduler.ensure_schema(conn)
print("ready", flush=True)
while not os.path.exists(go):
    pass
claimed = scheduler.claim_due(conn, datetime.fromisoformat(stamp))
print(json.dumps([task.id for task in claimed]), flush=True)
conn.close()
"""
    repo_root = Path(__file__).resolve().parents[2]
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join(
        part for part in (str(repo_root), env.get("PYTHONPATH", "")) if part)
    go = tmp_path / "go"
    processes = [
        subprocess.Popen(
            [sys.executable, "-c", remote_script, str(db_path), str(go),
             "2026-11-18 10:00:00"],
            cwd=repo_root, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            encoding="utf-8")
        for _ in range(2)
    ]
    outputs = []
    try:
        for process in processes:
            assert process.stdout.readline().strip() == "ready"
        go.write_text("go", encoding="utf-8")
        outputs = [process.communicate(timeout=30) for process in processes]
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)

    for process, (_, stderr) in zip(processes, outputs):
        assert process.returncode == 0, stderr
    claimed = [json.loads(output.strip().splitlines()[-1]) for output, _ in outputs]
    assert sorted(claimed, key=len) == [[], [1]], "two processes must not both win"
    rows = _journal(db_path)
    assert len(rows) == 1 and rows[0]["state"] == "claimed"


def test_an_aborted_claim_leaves_the_slot_for_the_next_tick(db_path):
    conn = sqlite3.connect(db_path)
    now = datetime(2026, 11, 18, 10, 0)
    assert scheduler.claim_due(conn, now, should_stop=lambda: True) == []
    assert conn.execute("SELECT COUNT(*) FROM scheduled_executions").fetchone()[0] == 0
    assert scheduler.get(conn, 1).next_run_at == "2026-11-18 10:00:00"

    claimed = scheduler.claim_due(conn, now)
    assert [task.id for task in claimed] == [1], "an uncommitted claim is not a slot"
    conn.close()


def test_a_committed_claim_is_interrupted_after_its_lease_and_never_replayed(db_path):
    first = sqlite3.connect(db_path)
    assert [t.id for t in scheduler.claim_due(first, datetime(2026, 11, 18, 10, 0))] == [1]
    first.close()

    second = sqlite3.connect(db_path)
    # Before the lease expires the dead worker's slot is still just claimed.
    assert scheduler.claim_due(second, datetime(2026, 11, 18, 10, 4)) == []
    assert _journal(db_path)[0]["state"] == "claimed"

    # After it expires the claim is recorded interrupted; the crashed slot is
    # not run again. The next hourly slot is still claimable automatically.
    assert scheduler.claim_due(second, datetime(2026, 11, 18, 10, 6)) == []
    rows = _journal(db_path)
    assert len(rows) == 1 and rows[0]["state"] == "interrupted"
    assert "expired" in rows[0]["error"]

    assert [t.id for t in scheduler.claim_due(second, datetime(2026, 11, 18, 11, 0))] == [1]
    assert [row["state"] for row in _journal(db_path)] == ["interrupted", "claimed"]
    second.close()


def test_a_stale_token_cannot_finalize_or_record_delivery(db_path):
    conn = sqlite3.connect(db_path)
    first = scheduler.claim_due(conn, datetime(2026, 11, 18, 10, 0))[0]
    token1 = first.claim_token
    second = scheduler.claim_due(conn, datetime(2026, 11, 18, 11, 0))[0]
    token2 = second.claim_token
    assert token1 and token2 and token1 != token2

    row = conn.execute(
        "SELECT state FROM scheduled_executions WHERE claim_token = ?", (token1,)).fetchone()
    assert row[0] == "interrupted", "a newer claim fences the old one"
    assert not scheduler.record_failure(conn, 1, "old worker", token=token1)
    assert not scheduler.record_success(conn, 1, token=token1)
    assert not scheduler.record_delivery(conn, 1, True, "old delivery", token=token1)
    task = scheduler.get(conn, 1)
    assert task.failures == 0 and task.last_error == "" and task.last_delivered_at is None

    assert scheduler.record_success(conn, 1, token=token2)
    assert scheduler.record_delivery(conn, 1, True, "current delivery", token=token2)
    task = scheduler.get(conn, 1)
    assert task.last_delivered_at is not None and task.last_delivery_error == ""
    row = conn.execute(
        "SELECT state, delivery_state FROM scheduled_executions WHERE claim_token = ?",
        (token2,)).fetchone()
    assert tuple(row) == ("succeeded", "delivered")
    conn.close()


def test_the_same_slot_cannot_be_claimed_twice_even_if_next_run_is_rewound(db_path):
    conn = sqlite3.connect(db_path)
    now = datetime(2026, 11, 18, 10, 0)
    first = scheduler.claim_due(conn, now)[0]
    conn.execute("UPDATE scheduled_tasks SET next_run_at = '2026-11-18 10:00:00' WHERE id = 1")
    conn.commit()

    assert scheduler.claim_due(conn, now) == [], "the unique slot row rejects a duplicate"
    assert len(_journal(db_path)) == 1
    task = scheduler.get(conn, 1)
    assert task.next_run_at == "2026-11-18 11:00:00", "the task must not stay stuck due"
    assert task.claim_token == first.claim_token
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(
            "INSERT INTO scheduled_executions (task_id, due_at, claim_token, owner) "
            "VALUES (1, '2026-11-18 10:00:00', 'duplicate', 'test')")
    conn.rollback()
    conn.close()


def test_outbox_names_include_the_execution_id_without_breaking_old_calls(db_path, tmp_path):
    conn = sqlite3.connect(db_path)
    first = scheduler.claim_due(conn, datetime(2026, 11, 18, 10, 0))[0]
    when = datetime(2026, 11, 18, 10, 0)
    first_path = scheduler.outbox_path(tmp_path, first, when=when)
    second = scheduler.claim_due(conn, datetime(2026, 11, 18, 11, 0))[0]
    second_path = scheduler.outbox_path(tmp_path, second, when=when)
    conn.close()

    assert first_path != second_path
    assert first.claim_token in first_path.name and second.claim_token in second_path.name
    legacy = scheduler.Task(
        id=1, prompt="", schedule="", deliver="", expires_at="", enabled=True,
        last_run_at=None, next_run_at="", failures=0, last_error="")
    assert scheduler.outbox_path(tmp_path, legacy, when=when).name == \
        "scheduled-20261118-100000-task1.md"


def test_stop_is_joinable_and_no_new_slot_is_claimed_afterwards(tmp_path):
    path = tmp_path / "state.db"
    setup = sqlite3.connect(path)
    scheduler.ensure_schema(setup)
    first = scheduler.add(setup, "阻塞中的任务", "hourly", now=datetime.now())
    scheduler.run_soon(setup, first.id, now=datetime.now())
    setup.close()

    started = threading.Event()
    release = threading.Event()

    class BlockingRunner:
        def respond_sync(self, text, session_id=None):
            started.set()
            assert release.wait(timeout=10)
            return SimpleNamespace(reply="done", images=[])

    thread = scheduler.Scheduler(
        lambda: sqlite3.connect(path, check_same_thread=True), BlockingRunner(),
        tick=0.01, logger=lambda _message: None)
    thread.start()
    try:
        assert started.wait(timeout=10), "the tick never reached the runner"
        setup = sqlite3.connect(path)
        second = scheduler.add(setup, "停止后也不该被领取", "hourly", now=datetime.now())
        scheduler.run_soon(setup, second.id, now=datetime.now())
        setup.close()

        assert thread.stop(timeout=0.05) is True, "a blocking runner is still active"
        assert thread.wait_idle(timeout=0.05) is False
        release.set()
        thread.join(timeout=10)
    finally:
        release.set()
        if thread.is_alive():
            thread.join(timeout=10)

    assert not thread.is_alive()
    assert thread.wait_idle(timeout=0) is True
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        "SELECT task_id, state FROM scheduled_executions ORDER BY task_id").fetchall()
    assert [tuple(row) for row in rows] == [(first.id, "succeeded")], (
        "the second due task was never claimed")
    assert scheduler.get(conn, second.id).claim_token == ""
    conn.close()
