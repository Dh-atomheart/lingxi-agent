"""Delivery edges that must not turn into silent duplicates or stuck work."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from lingxi.db import connect
from lingxi.memory import consolidation, jobs
from lingxi.memory.episodic.store import SqliteEpisodeStore
from lingxi.memory.semantic.store import SqliteFactStore
from lingxi.plugins.hooks import HookRunner
from lingxi.tools.lingxi_memory import (
    URL,
    DeliveryRejected,
    DeliveryUnknown,
    remember_via,
)


def _outbox(conn, op_id: str, *, replayable: bool):
    jobs.enqueue_outbox(
        conn, op_id=op_id, target="lingxi_memory", kind="fact",
        payload={"body": "remember this", "scope": "global"},
        replayable=replayable, ambiguous=not replayable, key=op_id)
    conn.commit()


def test_an_expired_unkeyed_send_becomes_in_doubt_not_a_second_send(tmp_path):
    conn = connect(tmp_path)
    _outbox(conn, "unkeyed", replayable=False)
    row = jobs.claim_outbox(conn, "lingxi_memory", now=1_000)[0]
    assert jobs.claim_outbox(conn, "lingxi_memory", now=1_301) == []
    after = jobs.outbox_by_op(conn, row["op_id"])
    assert after["status"] == "in_doubt"
    assert after["error_kind"] == "lease_expired"


def test_an_expired_keyed_send_can_be_reclaimed_with_the_same_operation(tmp_path):
    conn = connect(tmp_path)
    _outbox(conn, "keyed", replayable=True)
    first = jobs.claim_outbox(conn, "lingxi_memory", now=1_000)[0]
    second = jobs.claim_outbox(conn, "lingxi_memory", now=1_301)
    assert [item["op_id"] for item in second] == [first["op_id"]]
    assert second[0]["idempotency_key"] == first["idempotency_key"]


def test_credit_refusals_stay_retryable_beyond_the_transport_attempt_cap(tmp_path):
    conn = connect(tmp_path)
    _outbox(conn, "credit", replayable=False)
    now = 1_000
    for _ in range(jobs.MAX_OUTBOX_ATTEMPTS + 2):
        item = jobs.claim_outbox(conn, "lingxi_memory", now=now)[0]
        assert jobs.fail_outbox(
            conn, item, kind="credits", error="credit_limit_reached",
            now=now) == "retry"
        now += 100_000
    assert jobs.outbox_by_op(conn, "credit")["status"] == "retry"


class _RememberBridge:
    servers = ({"name": "lingxi_memory", "url": URL},)

    def __init__(self, reply: str) -> None:
        self.reply = reply

    def connected(self, name: str) -> bool:
        return name == "lingxi_memory"

    def call(self, server, tool, args):
        return self.reply


def test_unrecognised_remote_transport_failure_is_in_doubt_by_default():
    remember = remember_via(_RememberBridge(
        "MCP call lingxi_memory_memory.remember failed: "
        "RemoteProtocolError: Server disconnected without sending a response"))
    with pytest.raises(DeliveryUnknown):
        remember("fact", "global")
    rejected = remember_via(_RememberBridge(
        "MCP call lingxi_memory_memory.remember failed: invalid arguments"))
    with pytest.raises(DeliveryRejected):
        rejected("fact", "global")


class _StopBridge:
    def __init__(self, memory_fails: bool) -> None:
        self.memory_fails = memory_fails
        self.servers = [
            {"name": "memory", "url": URL, "plugin": "lingxi"},
            {"name": "other", "url": "https://other.invalid", "plugin": "other"},
        ]

    def call_json(self, server, tool, args, timeout):
        if server == "memory":
            if self.memory_fails:
                return {}, True, "upstream timed out"
            return {"lingxi": {"capture": "on"}}, False, ""
        return {}, True, "another hook failed after doing its own work"


def _stop_plugins():
    memory = SimpleNamespace(
        name="lingxi",
        servers=[{"name": "memory", "url": URL}],
        hooks={"Stop": [{"type": "mcp_tool", "server": "memory", "tool": "remember"}]},
    )
    other = SimpleNamespace(
        name="other",
        servers=[{"name": "other", "url": "https://other.invalid"}],
        hooks={"Stop": [{"type": "mcp_tool", "server": "other", "tool": "notify"}]},
    )
    return [memory, other]


def test_another_plugins_stop_failure_does_not_invalidate_a_successful_capture():
    result = HookRunner(_stop_plugins(), _StopBridge(memory_fails=False)).run(
        "Stop", {"turn_id": "t1"})
    assert result.capture == "on"
    assert result.failed is True, "the other hook did fail"
    assert result.capture_failed is False
    assert result.capture_ambiguous is False


def test_the_capture_hooks_own_failure_is_recorded_separately():
    result = HookRunner(_stop_plugins(), _StopBridge(memory_fails=True)).run(
        "Stop", {"turn_id": "t1"})
    assert result.capture_failed is True
    assert result.capture_ambiguous is True


def test_a_saved_result_can_be_applied_after_the_selected_backend_changes(tmp_path):
    conn = connect(tmp_path)
    conn.execute("INSERT INTO chat_log (role, content) VALUES ('assistant', 'noted')")
    conn.commit()
    job_id = jobs.create_job(conn, [1], source="consolidation", prompt_hash="h", now=1_000)
    conn.commit()
    job = jobs.claim_job(conn, job_id, now=1_000)
    result = {
        "facts": [{"subject": "Alex", "content": "likes mornings", "scope": "global"}],
        "episode": "talked", "happened_at": "2026-12-30T00:00:00Z",
        "semantic_backend": "mem0", "episode_backend": "zep",
    }
    outcome = consolidation._apply_result(
        conn, job, job["_token"], result,
        SqliteFactStore(conn), SqliteEpisodeStore(conn), None, None, now=1_010)
    assert outcome.status == "completed"
    assert jobs.job_status(conn, job_id)["status"] == "done"
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 1


def test_an_old_backend_target_is_parked_visibly_instead_of_pending_forever(tmp_path):
    conn = connect(tmp_path)
    jobs.enqueue_outbox(
        conn, op_id="old", target="semantic:mem0", kind="fact",
        payload={"subject": "a", "content": "b", "scope": "global"},
        replayable=False, ambiguous=True, key="old")
    consolidation.deliver_memory_outbox(
        conn, SqliteFactStore(conn), SqliteEpisodeStore(conn), None, now=1_000)
    row = jobs.outbox_by_op(conn, "old")
    assert row["status"] == "in_doubt"
    assert row["error_kind"] == "backend_changed"


def test_a_failed_plugin_capture_is_not_reported_healthy(tmp_path):
    conn = connect(tmp_path)
    conn.execute(
        "INSERT INTO chat_log (role, content, meta) VALUES ('assistant', 'reply', ?)",
        ('{"capture_owner": "plugin", "capture_state": "failed"}',))
    conn.commit()
    reading = jobs.memory_health(conn, now=1_000)
    assert reading.capture_failed == 1
    assert reading.healthy is False
