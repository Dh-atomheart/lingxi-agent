"""DETERMINISTIC EVAL — daemon-owned persistent runs and resumable events."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from http.client import HTTPConnection

import pytest

from lingxi.daemon.runs import RunError, RunManager
from lingxi.daemon.server import make_server

TOKEN = "runs-eval-token"


def _wait(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError("condition not reached")


def _echo_runner(blocker: threading.Event | None = None, calls: list | None = None):
    def run(message, emit):
        if calls is not None:
            calls.append(message)
        emit("gate", {"decision": "keep", "reason": "looks relevant"})
        if blocker is not None:
            blocker.wait(timeout=5)
        emit("token", {"text": "hello "})
        emit("token", {"text": message})
        emit("done", {"reply": f"echo: {message}", "iterations": 1})
    return run


def test_submit_is_idempotent_and_rejects_changed_payload(tmp_path):
    calls: list[str] = []
    manager = RunManager(tmp_path, runner=_echo_runner(calls=calls)).start()
    try:
        run, created = manager.submit("hello", "key-1", "dashboard")
        assert created is True and run["status"] == "queued"
        again, created_again = manager.submit("hello", "key-1")
        assert created_again is False and again["id"] == run["id"]
        with pytest.raises(RunError) as conflict:
            manager.submit("different", "key-1")
        assert conflict.value.status == 409
        for bad_message, bad_key in (("", "k"), ("   ", "k"), ("x", ""), ("x" * 100_001, "k"), (1, "k")):
            with pytest.raises(RunError) as bad:
                manager.submit(bad_message, bad_key)
            assert bad.value.status == 400
        assert _wait(lambda: manager.get(run["id"])["status"] == "done")
        assert manager.get(run["id"])["final"]["reply"] == "echo: hello"
        assert calls == ["hello"]
    finally:
        manager.stop()


def test_events_are_ordered_reconnectable_and_final_result_is_kept(tmp_path, monkeypatch):
    manager = RunManager(tmp_path, runner=_echo_runner()).start()
    try:
        run, _ = manager.submit("world", "key-order")
        done = _wait(lambda: manager.get(run["id"]) if manager.get(run["id"])["status"] == "done" else None)
        assert done["final"] == {"reply": "echo: world", "iterations": 1}
        run_view, events = manager.events_after(run["id"], 0)
        assert run_view["status"] == "done"
        assert [e["seq"] for e in events] == list(range(1, len(events) + 1))
        assert [e["kind"] for e in events] == ["gate", "token", "token", "done"]
        assert all(isinstance(e.get("created_at"), str) and e["created_at"] for e in events), (
            "events_after must expose the persisted created_at timestamp")
        assert events[0]["decision"] == "keep" and events[2]["text"] == "world"
        reconnect, tail = manager.events_after(run["id"], after=2)
        assert reconnect["id"] == run["id"]
        assert [e["kind"] for e in tail] == ["token", "done"]
        again, waited = manager.wait_events(run["id"], after=len(events), wait_seconds=3)
        assert again["terminal"] is True and waited == []
        assert manager.get("run_not_a_valid_id") is None
        assert manager.events_after("run_0000000000000000", 0) == (None, [])
    finally:
        manager.stop()


def test_run_session_id_is_persisted_and_returned(tmp_path):
    manager = RunManager(tmp_path, runner=_echo_runner()).start()
    try:
        run, created = manager.submit("hello", "key-session", "dashboard", session_id="sess-42")
        assert created is True
        assert run["session_id"] == "sess-42"
        done = _wait(lambda: manager.get(run["id"]) if manager.get(run["id"])["status"] == "done" else None)
        assert done["session_id"] == "sess-42"
        listed = manager.list(limit=1)[0]
        assert listed["session_id"] == "sess-42"
        with manager._lock:
            row = manager._db.execute(
                "SELECT session_id FROM runs WHERE id=?", (run["id"],)).fetchone()
        assert row[0] == "sess-42", "session_id must be stored in the runs table, not only in memory"
        plain, _ = manager.submit("other", "key-no-session")
        assert plain["session_id"] == "default", "legacy submissions resolve once at submit"
        for bad in ("x" * 201, "bad\nsession", "   "):
            with pytest.raises(RunError) as invalid:
                manager.submit("other", "key-invalid-session", session_id=bad)
            assert invalid.value.status == 400
    finally:
        manager.stop()


def test_run_session_id_is_part_of_idempotency_and_events(tmp_path):
    manager = RunManager(tmp_path, runner=_echo_runner()).start()
    try:
        first, created = manager.submit(
            "hello", "key-session-fingerprint", "dashboard", session_id="sess-A"
        )
        assert created is True
        same, created_again = manager.submit(
            "hello", "key-session-fingerprint", "dashboard", session_id="sess-A"
        )
        assert same["id"] == first["id"] and created_again is False
        with pytest.raises(RunError) as conflict:
            manager.submit("hello", "key-session-fingerprint", "dashboard", session_id="sess-B")
        assert conflict.value.status == 409 and "session" in conflict.value.message
        done = _wait(
            lambda: manager.get(first["id"]) if manager.get(first["id"])["status"] == "done" else None
        )
        assert done["session_id"] == "sess-A"
        _run, events = manager.events_after(first["id"], 0)
        assert events and all(event.get("session_id") == "sess-A" for event in events)
    finally:
        manager.stop()


def test_queued_runs_keep_their_submit_sessions_in_order(tmp_path):
    calls = []
    started = threading.Event()
    release = threading.Event()

    def runner(message, emit, session_id):
        calls.append((message, session_id))
        if message == "first":
            started.set()
            assert release.wait(timeout=5)
        emit("done", {"reply": message, "session_id": "runner-must-not-route"})

    manager = RunManager(tmp_path, runner=runner).start()
    try:
        first, _ = manager.submit("first", "key-first", "dashboard", session_id="sess-A")
        assert started.wait(timeout=5)
        second, _ = manager.submit("second", "key-second", "dashboard", session_id="sess-B")
        release.set()
        _wait(lambda: manager.get(first["id"])["status"] == "done")
        _wait(lambda: manager.get(second["id"])["status"] == "done")
        assert calls == [("first", "sess-A"), ("second", "sess-B")]
        for run_id, session in ((first["id"], "sess-A"), (second["id"], "sess-B")):
            assert manager.get(run_id)["session_id"] == session
            _run, events = manager.events_after(run_id, 0)
            assert events and all(event.get("session_id") == session for event in events)
    finally:
        release.set()
        manager.stop()


def test_workers_survive_runner_failure_and_record_error(tmp_path):
    calls: list[str] = []

    def flaky(message, emit):
        calls.append(message)
        if message == "boom":
            raise RuntimeError("model exploded")
        emit("done", {"reply": "ok"})

    manager = RunManager(tmp_path, runner=flaky).start()
    try:
        bad, _ = manager.submit("boom", "key-boom")
        failed = _wait(lambda: manager.get(bad["id"]) if manager.get(bad["id"])["status"] == "error" else None)
        assert "RuntimeError: model exploded" in failed["error"]
        _run, events = manager.events_after(bad["id"], 0)
        assert events[-1]["kind"] == "run_error" and "model exploded" in events[-1]["error"]
        good, _ = manager.submit("fine", "key-fine")
        done = _wait(lambda: manager.get(good["id"]) if manager.get(good["id"])["status"] == "done" else None)
        assert done["final"] == {"reply": "ok"}
        assert calls == ["boom", "fine"]
    finally:
        manager.stop()


def test_cancel_finishes_a_queued_run_and_lets_an_inflight_answer_complete(tmp_path):
    blocker = threading.Event()
    manager = RunManager(tmp_path, runner=_echo_runner(blocker)).start()
    try:
        first, _ = manager.submit("first", "key-first")
        assert _wait(lambda: manager.get(first["id"])["status"] == "running")
        second, _ = manager.submit("second", "key-second")
        cancelled = manager.cancel(second["id"])
        assert cancelled["status"] == "cancelled" and cancelled["finished_at"]
        _run, events = manager.events_after(second["id"], 0)
        assert [e["kind"] for e in events] == ["run_cancelled"]
        flagged = manager.cancel(first["id"])
        assert flagged["status"] == "running" and flagged["cancel_requested"] is True
        assert manager.cancel("run_0000000000000000") is None
        blocker.set()
        finished = _wait(lambda: manager.get(first["id"]) if manager.get(first["id"])["status"] == "done" else None)
        assert finished["final"]["reply"] == "echo: first"
        assert finished["cancel_requested"] is True
        _run, events = manager.events_after(first["id"], 0)
        assert events[-1]["kind"] == "done"
        assert [e["kind"] for e in events[:3]] == ["gate", "token", "token"]
    finally:
        blocker.set()
        manager.stop()


def test_restart_marks_unfinished_runs_interrupted_and_never_retries(tmp_path):
    calls: list[str] = []
    first = RunManager(tmp_path / "home", runner=_echo_runner(calls=calls))
    queued, _ = first.submit("queued before crash", "key-queued")
    running, _ = first.submit("running at crash", "key-running")
    with first._lock:
        first._db.execute("UPDATE runs SET status='running', started_at='2026-12-20T00:00:00Z' WHERE id=?", (running["id"],))
        first._db.commit()
    first.close()
    assert calls == []

    second = RunManager(tmp_path / "home", runner=_echo_runner(calls=calls)).start()
    try:
        for run_id in (queued["id"], running["id"]):
            got = second.get(run_id)
            assert got["status"] == "interrupted" and got["finished_at"]
            assert "not retried" in got["error"]
            _r, events = second.events_after(run_id, 0)
            assert events[-1]["kind"] == "run_interrupted"
        time.sleep(0.1)
        assert calls == [], "recovery must never re-execute an interrupted turn"
        fresh, created = second.submit("queued before crash", "key-queued-2")
        assert created and fresh["id"] != queued["id"]
        assert _wait(lambda: second.get(fresh["id"])["status"] == "done")
        assert calls == ["queued before crash"]
        assert second.get(fresh["id"])["final"]["reply"] == "echo: queued before crash"
    finally:
        second.stop()


def test_cancel_reaches_a_runner_that_accepts_the_control(tmp_path):
    started = threading.Event()
    observed = threading.Event()

    def runner(message, emit, control=None):
        started.set()
        observed.set() if control.cancel.wait(5) else None
        raise InterruptedError("cancelled by the person")

    manager = RunManager(tmp_path, runner=runner).start()
    try:
        run, _ = manager.submit("stop me", "key-control-cancel")
        assert started.wait(3)
        flagged = manager.cancel(run["id"])
        assert flagged["cancel_requested"] is True
        assert observed.wait(3)
        finished = _wait(lambda: manager.get(run["id"])
                         if manager.get(run["id"])["status"] == "cancelled" else None)
        assert finished["final"] is None
        _view, events = manager.events_after(run["id"], 0)
        assert [event["kind"] for event in events] == ["run_cancelled"]
    finally:
        manager.stop()


def test_a_complete_answer_is_not_terminal_until_its_event_is_committed(tmp_path):
    emitted = threading.Event()
    release = threading.Event()

    def runner(message, emit):
        emit("done", {"reply": "already complete", "iterations": 1})
        emitted.set()
        release.wait(5)

    home = tmp_path / "home"
    manager = RunManager(home, runner=runner).start()
    try:
        run, _ = manager.submit("answer", "key-completion-checkpoint")
        assert emitted.wait(3)
        external = sqlite3.connect(home / "daemon_runs.db")
        try:
            row = external.execute(
                "SELECT status, completion_json FROM runs WHERE id=?", (run["id"],)
            ).fetchone()
            kinds = [r[0] for r in external.execute(
                "SELECT kind FROM run_events WHERE run_id=? ORDER BY seq", (run["id"],)
            ).fetchall()]
        finally:
            external.close()
        assert row[0] == "running" and row[1]
        assert "done" not in kinds, "no terminal event before the terminal row"
        release.set()
        finished = _wait(lambda: manager.get(run["id"])
                         if manager.get(run["id"])["status"] == "done" else None)
        assert finished["final"]["reply"] == "already complete"
        _view, events = manager.events_after(run["id"], 0)
        assert [event["kind"] for event in events] == ["done"]
    finally:
        release.set()
        manager.stop()


def test_control_complete_is_a_durable_answer_without_a_done_event(tmp_path):
    def runner(message, emit, control=None):
        control.complete({"reply": "from the app callback", "iterations": 2})

    manager = RunManager(tmp_path, runner=runner).start()
    try:
        run, _ = manager.submit("finish", "key-control-complete")
        finished = _wait(lambda: manager.get(run["id"])
                         if manager.get(run["id"])["status"] == "done" else None)
        assert finished["final"]["reply"] == "from the app callback"
        _view, events = manager.events_after(run["id"], 0)
        assert [event["kind"] for event in events] == ["done"]
    finally:
        manager.stop()


def test_a_post_answer_hook_failure_is_a_warning_not_a_lost_success(tmp_path):
    def runner(message, emit):
        emit("done", {"reply": "kept", "iterations": 1})
        raise RuntimeError("receipt bookkeeping failed")

    manager = RunManager(tmp_path, runner=runner).start()
    try:
        run, _ = manager.submit("finish", "key-warning-after-done")
        finished = _wait(lambda: manager.get(run["id"])
                         if manager.get(run["id"])["status"] == "done" else None)
        assert finished["final"]["reply"] == "kept"
        _view, events = manager.events_after(run["id"], 0)
        assert [event["kind"] for event in events] == ["run_warning", "done"]
        assert "bookkeeping failed" in events[0]["error"]
    finally:
        manager.stop()


def test_a_complete_checkpoint_survives_a_real_process_kill(tmp_path):
    home = tmp_path / "crash-home"
    script = """
import sys, time
from lingxi.daemon.runs import RunManager
def runner(message, emit, control=None):
    emit("done", {"reply": "survived the crash", "iterations": 1})
    while True:
        time.sleep(1)
manager = RunManager(sys.argv[1], runner=runner).start()
manager.submit("answer once", "crash-checkpoint-key")
while True:
    time.sleep(1)
"""
    process = subprocess.Popen(
        [sys.executable, "-c", script, str(home)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        db_path = home / "daemon_runs.db"

        def checkpoint_saved():
            if not db_path.exists():
                return None
            try:
                connection = sqlite3.connect(db_path, timeout=0.05)
                try:
                    row = connection.execute(
                        "SELECT id, completion_json FROM runs").fetchone()
                finally:
                    connection.close()
                return row if row and row[1] else None
            except sqlite3.Error:
                return None

        row = _wait(checkpoint_saved, timeout=10)
        run_id = row[0]
        process.kill()
        process.wait(timeout=10)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)

    recovered = RunManager(home, runner=_echo_runner())
    try:
        got = recovered.get(run_id)
        assert got["status"] == "done", "a complete answer must not become interrupted"
        assert got["final"] == {"reply": "survived the crash", "iterations": 1}
        _view, events = recovered.events_after(run_id, 0)
        assert [event["kind"] for event in events] == ["done"]
    finally:
        recovered.close()


def test_message_text_is_not_persisted_in_the_run_database(tmp_path):
    marker = "private-message-marker-7f12ac"
    manager = RunManager(tmp_path, runner=_echo_runner())
    run, _ = manager.submit(marker, "key-private")
    with manager._lock:
        row = manager._db.execute("SELECT * FROM runs WHERE id=?", (run["id"],)).fetchone()
        columns = list(row.keys())
    manager.close()
    raw = (tmp_path / "daemon_runs.db").read_bytes()
    assert marker.encode() not in raw
    assert "message" not in columns
    assert "message_hash" in columns and "idempotency_key" in columns


# -- HTTP surface ---------------------------------------------------------

def _api(port, method, path, payload=None, token=TOKEN):
    conn = HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        headers = {"Accept": "application/json"}
        body = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if token is not None:
            headers["X-Lingxi-Token"] = token
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        raw = response.read().decode("utf-8")
        return response.status, json.loads(raw)
    finally:
        conn.close()


@pytest.fixture
def run_api(tmp_path):
    manager = RunManager(tmp_path / "home", runner=_echo_runner()).start()
    server, info = make_server(token=TOKEN, port=0, run_manager=manager)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield info.port, manager
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        manager.stop()


def test_run_http_api_requires_auth_and_is_idempotent(run_api):
    port, _manager = run_api
    assert _api(port, "GET", "/api/v1/runs", token=None)[0] == 401
    assert _api(port, "POST", "/api/v1/runs", {"message": "x"}, token="wrong")[0] == 401
    status, created = _api(port, "POST", "/api/v1/runs", {"message": "hello", "idempotency_key": "api-key"})
    assert status == 201 and created["created"] is True
    run_id = created["run"]["id"]
    status, again = _api(port, "POST", "/api/v1/runs", {"message": "hello", "idempotency_key": "api-key"})
    assert status == 200 and again["created"] is False and again["run"]["id"] == run_id
    assert _api(port, "POST", "/api/v1/runs", {"message": "other", "idempotency_key": "api-key"})[0] == 409
    assert _api(port, "POST", "/api/v1/runs", {"message": "", "idempotency_key": "x"})[0] == 400
    for bad_session in (False, 0, [], {}):
        assert _api(port, "POST", "/api/v1/runs", {
            "message": "hello", "idempotency_key": f"bad-session-{type(bad_session).__name__}",
            "session_id": bad_session})[0] == 400
    assert _api(port, "GET", "/api/v1/runs/run_0000000000000000")[0] == 404
    status, listing = _api(port, "GET", "/api/v1/runs?limit=5")
    assert status == 200 and listing["runs"][0]["id"] == run_id


def test_run_http_events_support_reconnect_wait_and_cancel(run_api):
    port, _manager = run_api
    _s, created = _api(port, "POST", "/api/v1/runs", {"message": "hello", "idempotency_key": "api-events"})
    run_id = created["run"]["id"]
    collected: list[dict] = []
    after = 0
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        status, batch = _api(port, "GET", f"/api/v1/runs/{run_id}/events?after={after}&wait=1&timeout=1")
        assert status == 200 and batch["run"]["id"] == run_id
        collected.extend(batch["events"])
        after = batch["last_seq"]
        if batch["run"]["terminal"]:
            break
    assert [e["seq"] for e in collected] == list(range(1, len(collected) + 1))
    assert [e["kind"] for e in collected] == ["gate", "token", "token", "done"]
    assert batch["run"]["final"]["reply"] == "echo: hello"
    status, detail = _api(port, "GET", f"/api/v1/runs/{run_id}")
    assert status == 200 and detail["run"]["status"] == "done"
    status, cancel = _api(port, "POST", f"/api/v1/runs/{run_id}/cancel", {})
    assert status == 200 and cancel["run"]["status"] == "done"
    assert _api(port, "GET", f"/api/v1/runs/{run_id}/events?after=x")[0] == 400
    assert _api(port, "GET", "/api/v1/runs/run_0000000000000000/events")[0] == 404
    assert _api(port, "POST", "/api/v1/runs/run_0000000000000000/cancel", {})[0] == 404
    assert _api(port, "POST", f"/api/v1/runs/{run_id}/unknown", {})[0] == 404
    assert _api(port, "POST", "/api/v1/runs", {"message": "x"})[0] == 400


def test_runs_are_unavailable_without_a_manager(tmp_path):
    server, info = make_server(token=TOKEN, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # Auth still comes first; with a token but no manager it fails closed.
        assert _api(info.port, "GET", "/api/v1/runs", token=None)[0] == 401
        assert _api(info.port, "GET", "/api/v1/runs", token=TOKEN)[0] == 503
        assert _api(info.port, "POST", "/api/v1/runs", {"message": "x", "idempotency_key": "k"})[0] == 503
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_legacy_chat_stream_runs_durably_when_the_sse_client_disappears(tmp_path):
    blocker = threading.Event()
    calls: list[str] = []
    manager = RunManager(tmp_path / "home", runner=_echo_runner(blocker, calls)).start()
    server, info = make_server(token=TOKEN, port=0, run_manager=manager)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = HTTPConnection("127.0.0.1", info.port, timeout=10)
    try:
        body = json.dumps({"message": "keep going after I close"}).encode("utf-8")
        conn.request(
            "POST", "/api/chat/stream", body=body,
            headers={
                "Content-Type": "application/json", "X-Lingxi-Token": TOKEN,
                "Idempotency-Key": "legacy-close-1",
            },
        )
        response = conn.getresponse()
        assert response.status == 200
        assert response.getheader("Content-Type") == "text/event-stream"
        first = response.fp.readline()
        while first and not first.startswith(b"data:"):
            first = response.fp.readline()
        assert json.loads(first[5:].decode("utf-8"))["kind"] == "gate"
        conn.close()  # the window/stream goes away while the run is mid-turn
        assert _wait(lambda: manager.count_active() == 1)
        run_id = manager.list(limit=1)[0]["id"]
        assert manager.get(run_id)["status"] == "running"
        blocker.set()
        done = _wait(lambda: manager.get(run_id) if manager.get(run_id)["status"] == "done" else None)
        assert done["final"]["reply"] == "echo: keep going after I close"
        _run_view, events = manager.events_after(run_id, 0)
        assert [e["kind"] for e in events] == ["gate", "token", "token", "done"]
        assert calls == ["keep going after I close"]
        # Retrying the same logical request with the same key does not run twice.
        same, created = manager.submit("keep going after I close", "legacy-close-1", "dashboard")
        assert created is False and same["id"] == run_id and calls == ["keep going after I close"]
    finally:
        blocker.set()
        try:
            conn.close()
        except Exception:
            pass
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        manager.stop()


def test_shutdown_is_deferred_while_a_run_is_active_then_stops_when_idle(tmp_path):
    blocker = threading.Event()
    manager = RunManager(tmp_path / "home", runner=_echo_runner(blocker)).start()
    server, info = make_server(token=TOKEN, port=0, run_manager=manager)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        status, created = _api(info.port, "POST", "/api/v1/runs", {"message": "finish me", "idempotency_key": "defer-1"})
        assert status == 201
        run_id = created["run"]["id"]
        assert _wait(lambda: manager.get(run_id)["status"] == "running")
        status, reply = _api(info.port, "POST", "/api/v1/shutdown", {})
        assert status == 202
        assert reply == {"ok": True, "stopping": False, "deferred": True,
                         "active_runs": 1, "active": {},
                         "draining": True, "cancel_requested": False}
        status, again = _api(info.port, "POST", "/api/v1/shutdown", {})
        assert status == 202 and again["active_runs"] == 1
        assert sum(t.name == "lingxi-idle-shutdown" for t in threading.enumerate()) == 1
        assert thread.is_alive(), "active turn must survive the window-close request"
        with pytest.raises(RunError) as stopping:
            manager.submit("late", "defer-late")
        assert stopping.value.status == 503
        blocker.set()
        assert _wait(lambda: manager.get(run_id)["status"] == "done")
        thread.join(timeout=6)
        assert not thread.is_alive(), "daemon shuts itself down once the active run is idle"
        assert manager.get(run_id)["final"]["reply"] == "echo: finish me"
    finally:
        blocker.set()
        server.server_close()
        manager.stop()


def test_draining_counts_every_work_source_and_refuses_new_attachments(tmp_path):
    from lingxi.daemon.discovery import discovery_path, read_discovery
    from lingxi.daemon.lifecycle import LifecycleCoordinator

    home = tmp_path / "home"
    home.mkdir()
    coordinator = LifecycleCoordinator()
    blocker = threading.Event()
    started = threading.Event()

    def runner(message, emit, control=None):
        started.set()
        blocker.wait(5)
        emit("done", {"reply": "finished before exit", "iterations": 1})

    manager = RunManager(home, runner=runner, coordinator=coordinator).start()
    server, info = make_server(token=TOKEN, port=0, run_manager=manager)
    server.home = str(home)
    server.coordinator = coordinator
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    gateway_lease = coordinator.acquire("gateway")
    try:
        status, created = _api(
            info.port, "POST", "/api/v1/runs",
            {"message": "finish me", "idempotency_key": "drain-all"})
        assert status == 201
        run_id = created["run"]["id"]
        assert started.wait(3)
        status, reply = _api(info.port, "POST", "/api/v1/shutdown", {})
        assert status == 202
        assert reply["active"] == {"gateway": 1, "run": 1}
        assert read_discovery(discovery_path(home)).state == "draining"
        status, refused = _api(info.port, "GET", "/")
        assert status == 503 and refused["error"] == "draining"
        with pytest.raises(RunError) as stopping:
            manager.submit("late", "drain-late")
        assert stopping.value.status == 503

        blocker.set()
        assert _wait(lambda: manager.get(run_id)["status"] == "done")
        assert thread.is_alive(), "gateway delivery is still owned work"
        gateway_lease.release()
        thread.join(timeout=6)
        assert not thread.is_alive()
    finally:
        blocker.set()
        gateway_lease.release()
        server.server_close()
        manager.stop()


def test_stop_while_worker_running_defers_db_close_until_done(tmp_path):
    blocker = threading.Event()
    manager = RunManager(tmp_path / "home", runner=_echo_runner(blocker)).start()
    run, _ = manager.submit("finish after stop", "stop-race")
    assert _wait(lambda: manager.get(run["id"])["status"] == "running")
    manager.stop(timeout=0.15)  # returns while the synchronous turn is blocked
    assert manager._closed is False
    blocker.set()
    assert _wait(lambda: manager._closed is True, timeout=5)
    check = sqlite3.connect(tmp_path / "home" / "daemon_runs.db")
    try:
        row = check.execute("SELECT status, final_json FROM runs WHERE id=?", (run["id"],)).fetchone()
        kinds = [r[0] for r in check.execute("SELECT kind FROM run_events WHERE run_id=? ORDER BY seq", (run["id"],)).fetchall()]
    finally:
        check.close()
    assert row[0] == "done" and "finish after stop" in row[1]
    assert kinds == ["gate", "token", "token", "done"]
    manager.close()


def test_stop_never_starts_already_queued_work(tmp_path):
    blocker = threading.Event()
    calls: list[str] = []
    manager = RunManager(tmp_path / "home", runner=_echo_runner(blocker, calls)).start()
    first, _ = manager.submit("first", "stop-q-1")
    assert _wait(lambda: manager.get(first["id"])["status"] == "running")
    second, _ = manager.submit("second", "stop-q-2")
    assert manager.get(second["id"])["status"] == "queued"
    manager.stop(timeout=0.15)
    blocker.set()
    assert _wait(lambda: manager._closed is True, timeout=5)
    check = sqlite3.connect(tmp_path / "home" / "daemon_runs.db")
    try:
        first_row = check.execute("SELECT status FROM runs WHERE id=?", (first["id"],)).fetchone()
        second_row = check.execute("SELECT status, error FROM runs WHERE id=?", (second["id"],)).fetchone()
        second_events = [r[0] for r in check.execute(
            "SELECT kind FROM run_events WHERE run_id=? ORDER BY seq", (second["id"],)
        ).fetchall()]
    finally:
        check.close()
    assert calls == ["first"], "queued work must not start after stop()"
    assert first_row[0] == "done"
    assert second_row[0] == "interrupted" and "not retried" in second_row[1]
    assert second_events == ["run_interrupted"]
    manager.close()


@pytest.mark.skipif(os.name != "nt", reason="Windows DACL is Windows-only")
def test_run_database_files_get_private_dacl(tmp_path):
    manager = RunManager(tmp_path / "shared" / "home", runner=_echo_runner()).start()
    try:
        run, _ = manager.submit("acl", "key-acl")
        assert _wait(lambda: manager.get(run["id"])["status"] == "done")
        for name in ("daemon_runs.db", "daemon_runs.db-wal", "daemon_runs.db-shm"):
            path = tmp_path / "shared" / "home" / name
            assert path.exists(), name
            out = subprocess.run(
                ["icacls", str(path)], capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=15, creationflags=0x08000000, check=False,
            )
            assert out.returncode == 0, out.stderr
            acl = out.stdout.lower()
            for broad in ("authenticated users", "builtin\\users", "everyone", "s-1-5-11", "s-1-1-0"):
                assert broad not in acl, (name, acl)
    finally:
        manager.stop()


def test_legacy_stream_rejects_malformed_inputs_and_runs_surface_limits(tmp_path):
    manager = RunManager(tmp_path / "home", runner=_echo_runner()).start()
    server, info = make_server(token=TOKEN, port=0, run_manager=manager)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        def raw(body, content_type="application/json"):
            conn = HTTPConnection("127.0.0.1", info.port, timeout=10)
            try:
                conn.request(
                    "POST", "/api/chat/stream", body=body,
                    headers={"Content-Type": content_type, "X-Lingxi-Token": TOKEN},
                )
                return conn.getresponse()
            finally:
                conn.close()

        for bad in (b'{"message":123}', b"{not json", b"[]"):
            response = raw(bad)
            assert response.status == 400, bad
            response.read()
        response = raw(b'{"message":""}')
        assert response.status == 200
        assert b'"error": "empty message"' in response.read()

        # 100k CJK characters fit the character limit and the byte allowance.
        big = "你" * 100_000
        status, created = _api(info.port, "POST", "/api/v1/runs", {"message": big, "idempotency_key": "big-cjk"})
        assert status == 201, created
        # Active-run cap is a fail-closed guard against unbounded queueing.
        blocker = threading.Event()
        capped = RunManager(tmp_path / "cap", runner=_echo_runner(blocker)).start()
        try:
            for index in range(16):
                capped.submit("m", f"cap-{index}")
            with pytest.raises(RunError) as full:
                capped.submit("m", "cap-over")
            assert full.value.status == 429
        finally:
            blocker.set()
            capped.stop()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        manager.stop()


def test_retention_prunes_oldest_terminal_runs_and_their_events(tmp_path, monkeypatch):
    from lingxi.daemon import runs as runs_module

    monkeypatch.setattr(runs_module, "MAX_RETAINED_RUNS", 2)
    calls: list[str] = []
    manager = RunManager(tmp_path / "home", runner=_echo_runner(calls=calls)).start()
    ids = []
    try:
        for index in range(4):
            run, _ = manager.submit(f"m{index}", f"retention-{index}")
            ids.append(run["id"])
            assert _wait(lambda rid=run["id"]: manager.get(rid)["status"] == "done")
        with pytest.raises(RunError) as pruned_error:
            manager.submit("m0", "retention-0")
        assert pruned_error.value.status == 409
        with pytest.raises(RunError) as changed_error:
            manager.submit("different message", "retention-0")
        assert changed_error.value.status == 409
        assert calls == ["m0", "m1", "m2", "m3"], "pruned keys must never execute again"
        check = sqlite3.connect(tmp_path / "home" / "daemon_runs.db")
        try:
            kept = [row[0] for row in check.execute("SELECT id FROM runs ORDER BY created_at, id")]
            old_events = check.execute(
                "SELECT COUNT(*) FROM run_events WHERE run_id=?", (ids[0],)
            ).fetchone()[0]
            kept_events = check.execute(
                "SELECT COUNT(*) FROM run_events WHERE run_id=?", (ids[-1],)
            ).fetchone()[0]
        finally:
            check.close()
    finally:
        manager.stop(timeout=2)
        manager.close()
    assert calls == ["m0", "m1", "m2", "m3"]
    assert ids[0] not in kept and ids[1] not in kept
    assert kept == ids[2:] or set(kept) == set(ids[2:])
    assert old_events == 0 and kept_events > 0
