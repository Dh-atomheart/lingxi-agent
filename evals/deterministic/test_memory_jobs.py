"""Module 4: durable consolidation, bounded retries, and honest delivery."""

from __future__ import annotations

import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from evals.helpers import response, text_block
from lingxi.db import connect
from lingxi.memory import consolidation, jobs
from lingxi.memory.consolidation import run_consolidation
from lingxi.memory.episodic.store import SqliteEpisodeStore
from lingxi.memory.health import render_health
from lingxi.memory.jobs import create_job, memory_health, outbox_by_op
from lingxi.memory.semantic.store import SqliteFactStore


class FakeModel:
    def __init__(self, replies=(), failures=0):
        self.replies = list(replies)
        self.failures = failures
        self.calls = 0
        self.messages = SimpleNamespace(create=self.create)

    def create(self, **_kwargs):
        self.calls += 1
        if self.failures:
            self.failures -= 1
            raise RuntimeError("rate limited")
        if self.replies:
            return self.replies.pop(0)
        raise AssertionError("the saved model output must be reused")


def _fixture(tmp_path, client, remember=None):
    conn = connect(tmp_path)
    conn.execute("INSERT INTO chat_log (role, content) VALUES ('user', 'remember this')")
    conn.execute("INSERT INTO chat_log (role, content) VALUES ('assistant', 'noted')")
    conn.commit()
    return (conn, client, "small", 1, SqliteFactStore(conn),
            SqliteEpisodeStore(conn), remember)


DISTILLED = response([text_block(json.dumps({
    "facts": [{"subject": "Alex", "content": "Alex likes mornings."}],
    "episode": "Talked about mornings.",
}))])


def test_failure_is_tagged_and_backoff_blocks_an_immediate_retry(tmp_path):
    client = FakeModel([DISTILLED], failures=1)
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client)
    first = run_consolidation(conn, client, model, every, facts, episodes, remember,
                              now=1_000)
    assert first.status == "failed" and first.error_kind == "model_error"
    assert first.next_attempt_at and first.job_id
    assert first.next_attempt_at > "1970-01-01T00:16:40Z"
    assert conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0] == 2
    health = memory_health(conn, now=1_001)
    assert health.retrying_jobs == 1 and health.last_error

    waiting = run_consolidation(conn, client, model, every, facts, episodes, remember,
                                now=1_001)
    assert waiting.status == "deferred" and waiting.next_attempt_at
    assert client.calls == 1
    done = run_consolidation(conn, client, model, every, facts, episodes, remember,
                             now=1_035)
    assert done.status == "completed" and client.calls == 2
    assert facts.search_with_ids("mornings")[0]["content"] == "Alex likes mornings."


def test_clean_batch_is_not_due_not_failure(tmp_path):
    conn = connect(tmp_path)
    facts, episodes = SqliteFactStore(conn), SqliteEpisodeStore(conn)
    outcome = run_consolidation(conn, FakeModel(), "small", 3, facts, episodes, now=1_000)
    assert outcome.status == "not_due" and not outcome.error_kind
    assert memory_health(conn, now=1_000).retrying_jobs == 0


def test_invalid_model_output_is_saved_and_retried_not_marked_done(tmp_path):
    client = FakeModel([response([text_block("I am not JSON")])])
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client)
    outcome = run_consolidation(conn, client, model, every, facts, episodes, remember,
                                now=1_000)
    assert outcome.status == "failed" and outcome.error_kind == "invalid_output"
    job = conn.execute("SELECT * FROM memory_jobs").fetchone()
    assert job["raw_output"] == "I am not JSON"
    assert job["status"] == "retry" and job["next_attempt_at"] > "1970-01-01T00:16:40Z"
    assert conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0] == 2


def test_saved_model_output_survives_an_apply_crash(tmp_path, monkeypatch):
    client = FakeModel([DISTILLED])
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client)
    real_apply = consolidation._apply_result
    monkeypatch.setattr(consolidation, "_apply_result",
                        lambda *_args, **_kwargs: (_ for _ in ()).throw(
                            RuntimeError("process died after saving output")))
    with pytest.raises(RuntimeError, match="process died"):
        run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_000)
    job = conn.execute("SELECT * FROM memory_jobs").fetchone()
    assert job["result_json"] and job["raw_output"]
    assert job["status"] == "running"
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0] == 2

    monkeypatch.setattr(consolidation, "_apply_result", real_apply)
    done = run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_301)
    assert done.status == "completed" and client.calls == 1
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 1
    assert conn.execute("SELECT COUNT(*) FROM episodes").fetchone()[0] == 1
    assert conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0] == 0


def test_episode_failure_rolls_back_facts_and_closure(tmp_path, monkeypatch):
    client = FakeModel([DISTILLED])
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client)
    real_add = episodes.add

    def fail_episode(*_args, **_kwargs):
        raise RuntimeError("episode write failed")

    monkeypatch.setattr(episodes, "add", fail_episode)
    with pytest.raises(RuntimeError, match="episode write"):
        run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_000)
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM memory_outbox").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0] == 2

    monkeypatch.setattr(episodes, "add", real_add)
    done = run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_301)
    assert done.status == "completed" and client.calls == 1
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 1
    assert conn.execute("SELECT COUNT(*) FROM episodes").fetchone()[0] == 1


class Remote:
    """Accept first, then lose the reply; replay must use the same key."""

    def __init__(self, *, idempotent: bool, lose_reply: bool = True):
        self.calls = 0
        self.keys = []
        self.memories = {}
        if idempotent:
            self.supports_idempotency = True
        self.ambiguous_failures = True
        self.lose_reply = lose_reply

    def __call__(self, body, scope, **kwargs):
        self.calls += 1
        key = kwargs.get("idempotency_key") or f"unkeyed-{self.calls}"
        self.keys.append(key)
        self.memories.setdefault(key, {"body": body, "scope": scope})
        if self.lose_reply:
            self.lose_reply = False
            raise TimeoutError("reply lost")
        return f"mem-{len(self.memories)}"


def test_replayable_remote_is_retried_with_one_key_and_one_effect(tmp_path):
    remote = Remote(idempotent=True)
    client = FakeModel([DISTILLED])
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client, remote)
    first = run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_000)
    assert first.status == "deferred" and remote.calls == 1
    second = run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_001)
    assert second.status == "not_due"
    assert remote.calls == 2 and len(set(remote.keys)) == 1
    assert len(remote.memories) == 1
    assert facts.unsynced() == []


def test_ambiguous_unkeyed_remote_is_in_doubt_and_never_resent(tmp_path):
    remote = Remote(idempotent=False)
    client = FakeModel([DISTILLED])
    conn, client, model, every, facts, episodes, remember = _fixture(tmp_path, client, remote)
    first = run_consolidation(conn, client, model, every, facts, episodes, remember, now=1_000)
    assert first.status == "in_doubt" and remote.calls == 1
    row = conn.execute("SELECT * FROM memory_outbox").fetchone()
    assert row["status"] == "in_doubt"
    reading = memory_health(conn, now=2_000)
    assert reading.in_doubt_outbox == 1 and not reading.healthy
    assert "in doubt" in render_health(reading)
    run_consolidation(conn, client, model, every, facts, episodes, remember, now=2_000)
    assert remote.calls == 1
    assert outbox_by_op(conn, row["op_id"])["status"] == "in_doubt"


def test_old_data_is_preserved_and_new_tables_migrate(tmp_path):
    old = sqlite3.connect(tmp_path / "state.db")
    old.execute(
        "CREATE TABLE facts (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, content TEXT NOT NULL, "
        "source TEXT DEFAULT 'user', created_at TEXT DEFAULT (datetime('now')))")
    old.execute("INSERT INTO facts (subject, content) VALUES ('acme', 'Acme cut its price.')")
    old.commit()
    old.close()
    conn = connect(tmp_path)
    tables = {row[0] for row in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"facts", "memory_jobs", "memory_outbox"} <= tables
    row = conn.execute("SELECT subject, synced, scope, op_id FROM facts").fetchone()
    assert tuple(row) == ("acme", 1, "global", None)
    connect(tmp_path)  # a second additive migration is a no-op


def test_two_connections_cannot_claim_the_same_job(tmp_path):
    one, two = connect(tmp_path, check_same_thread=False), connect(
        tmp_path, check_same_thread=False)
    one.execute("INSERT INTO chat_log (role, content) VALUES ('user', 'x')")
    one.commit()
    job_id = create_job(one, [1], source="test", prompt_hash="p", now=1_000)
    one.commit()
    barrier = threading.Barrier(2)

    def claim(conn):
        barrier.wait()
        return jobs.claim_job(conn, job_id, now=1_000)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(claim, [one, two]))
    assert sum(result is not None for result in results) == 1
    assert jobs.claim_job(one, job_id, now=1_030) is None
    assert jobs.claim_job(one, job_id, now=1_301)["id"] == job_id


def test_health_is_exposed_by_health_cli_and_dashboard(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    monkeypatch.setenv("LINGXI_PROVIDER", "anthropic")
    monkeypatch.delenv("LINGXI_BASE_URL", raising=False)
    monkeypatch.delenv("LINGXI_API_KEY", raising=False)
    from lingxi.memory import health as health_api
    from lingxi.memory.health import cli_main
    from lingxi.ops.dashboard import collect

    conn = connect(tmp_path)
    assert health_api.health(conn).healthy is True
    assert cli_main() in (0, 1)
    assert "Consolidation jobs:" in capsys.readouterr().out
    data = collect()
    assert {"healthy", "pending_outbox", "in_doubt_outbox", "last_error"} <= set(
        data["memory_health"])
