"""Attempt accounting: write ahead, close on failure, never turn unknown into zero."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from lingxi.loop.model_runtime import ManagedClient
from lingxi.ops import pricing, usage_ledger


def _usage(inp: int, out: int) -> SimpleNamespace:
    return SimpleNamespace(input_tokens=inp, output_tokens=out)


def _client(home, inner, *, streamed=False):
    return ManagedClient(
        inner, home=home, provider="test-provider", model="requested",
        endpoint="https://example.test/v1?key=must-not-be-saved",
        credential_ref="env:TEST_KEY", wire="test_wire")


def test_a_successful_call_is_one_closed_attempt_with_real_usage(tmp_path):
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: SimpleNamespace(
        id="resp_1", model="actual-model", content=[], stop_reason="end_turn",
        usage=_usage(1200, 30))))
    client = _client(tmp_path, inner)
    with usage_ledger.turn_scope("t_test"):
        response = client.messages.create(model="requested", max_tokens=10)
    assert response._lingxi_attempt_id.startswith("att_")
    attempts = usage_ledger.read_attempts(tmp_path)
    assert len(attempts) == 1
    a = attempts[0]
    assert a["finished"] and a["status"] == "success"
    assert a["purpose"] == "model"
    assert a["turn_id"] == "t_test"
    assert a["usage"]["in"] == 1200 and a["usage"]["out"] == 30
    assert a["response_model"] == "actual-model"
    assert a["response_id"] == "resp_1"
    # Query strings can carry keys. Only scheme/host/path reach the ledger.
    assert "must-not-be-saved" not in json.dumps(a)
    assert a["endpoint"] == "https://example.test/v1"


def test_a_failed_call_is_closed_as_error_not_missing(tmp_path):
    class Refused(Exception):
        status_code = 401
        message = "no"

    def create(**kw):
        raise Refused()

    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(create=create)))
    with pytest.raises(Refused):
        client.messages.create(model="requested", max_tokens=10)
    a = usage_ledger.read_attempts(tmp_path)[0]
    assert a["finished"] and a["status"] == "error"
    assert a["error_kind"] == "auth" and a["http_status"] == 401
    assert a["usage"] is None and a["usage_source"] == "unavailable"
    # No usage row was invented for the spend summary.
    assert usage_ledger.spend_rows(tmp_path) == []


def test_stream_failure_after_text_is_recorded_and_never_replayed(tmp_path):
    calls = []

    class BrokenStream:
        def __enter__(self):
            return self

        @property
        def text_stream(self):
            yield "hello"
            raise ConnectionError("gone")

        def get_final_message(self):
            raise AssertionError("not reached")

        def __exit__(self, *exc):
            return False

    def stream(**kw):
        calls.append("stream")
        return BrokenStream()

    def create(**kw):
        calls.append("create")
        raise AssertionError("the caller must not silently replay")

    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(
        stream=stream, create=create)))
    with pytest.raises(ConnectionError), client.messages.stream(model="requested") as s:
        list(s.text_stream)
    assert calls == ["stream"]
    a = usage_ledger.read_attempts(tmp_path)[0]
    assert a["finished"] and a["status"] == "error"
    assert a["output_committed"] is True
    assert a["usage"] is None


def test_stream_success_records_usage_and_keeps_attempt_id(tmp_path):
    class Stream:
        def __enter__(self):
            return self

        @property
        def text_stream(self):
            yield "ok"

        def get_final_message(self):
            return SimpleNamespace(content=[], stop_reason="end_turn", usage=_usage(5, 1),
                                   id="resp_2", model="actual")

        def __exit__(self, *exc):
            return False

    inner = SimpleNamespace(messages=SimpleNamespace(stream=lambda **kw: Stream()))
    client = _client(tmp_path, inner)
    with client.messages.stream(model="requested") as s:
        assert list(s.text_stream) == ["ok"]
        msg = s.get_final_message()
    assert msg._lingxi_attempt_id
    a = usage_ledger.read_attempts(tmp_path)[0]
    assert a["status"] == "success" and a["usage"]["in"] == 5 and a["output_committed"]


def test_attempts_group_under_one_logical_call(tmp_path):
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: SimpleNamespace(
        content=[], stop_reason="end_turn", usage=_usage(1, 1))))
    client = _client(tmp_path, inner)
    with usage_ledger.model_call("loop"):
        client.messages.create(model="requested")
        client.messages.create(model="requested")
    rows = usage_ledger.read_attempts(tmp_path)
    assert [r["attempt"] for r in rows] == [1, 2]
    assert rows[0]["call_id"] == rows[1]["call_id"]
    assert rows[0]["purpose"] == rows[1]["purpose"] == "loop"


def test_unresolved_attempt_is_visible(tmp_path):
    usage_ledger.begin_attempt(tmp_path, provider="p", model="m")
    summary = usage_ledger.attempt_summary(tmp_path)
    assert summary["attempts"] == 1 and summary["unresolved"] == 1
    assert summary["usage_known"] == 0
    assert usage_ledger.read_attempts(tmp_path)[0]["status"] == "unresolved"


def test_summary_reads_legacy_plus_attempts_without_overwriting_legacy(tmp_path):
    # A legacy row and one managed attempt are both visible.
    (tmp_path / "usage.jsonl").write_text(
        json.dumps({"provider": "p", "model": "m", "kind": "loop", "in": 10, "out": 2}) + "\n",
        encoding="utf-8")
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: SimpleNamespace(
        content=[], stop_reason="end_turn", usage=_usage(20, 3))))
    _client(tmp_path, inner).messages.create(model="requested")
    rows = pricing.read_ledger(tmp_path)
    assert len(rows) == 2
    assert sum(r["in"] for r in rows) == 30
    assert (tmp_path / "usage.jsonl").read_text(encoding="utf-8").count("\n") == 1


def test_retryable_failures_are_distinct_attempts_and_stop_at_the_budget(
        tmp_path, monkeypatch):
    class Busy(Exception):
        status_code = 429
        response = SimpleNamespace(headers={"retry-after": "0"})

    calls = []

    def create(**kw):
        calls.append(1)
        raise Busy("busy")

    monkeypatch.setenv("LINGXI_LLM_MAX_ATTEMPTS", "3")
    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(create=create)))
    with pytest.raises(Busy):
        client.messages.create(model="requested")
    rows = usage_ledger.read_attempts(tmp_path)
    assert calls == [1, 1, 1]
    assert [r["attempt"] for r in rows] == [1, 2, 3]
    assert len({r["call_id"] for r in rows}) == 1
    assert all(r["status"] == "error" and r["error_kind"] == "rate_limit" for r in rows)


def test_a_non_retryable_failure_is_not_retried(tmp_path, monkeypatch):
    class Refused(Exception):
        status_code = 401

    calls = []

    def create(**kw):
        calls.append(1)
        raise Refused("no")

    monkeypatch.setenv("LINGXI_LLM_MAX_ATTEMPTS", "3")
    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(create=create)))
    with pytest.raises(Refused):
        client.messages.create(model="requested")
    assert calls == [1] and len(usage_ledger.read_attempts(tmp_path)) == 1


def test_loop_will_not_fallback_after_the_reader_has_seen_text(tmp_path):
    from lingxi.loop.agent import run_loop
    from lingxi.tools.registry import ToolRegistry

    class BrokenStream:
        def __enter__(self):
            return self

        @property
        def text_stream(self):
            yield "already shown"
            raise ConnectionError("mid-stream")

        def __exit__(self, *exc):
            return False

    def create(**kw):
        raise AssertionError("must not repeat visible output")

    client = _client(tmp_path, SimpleNamespace(messages=SimpleNamespace(
        create=create, stream=lambda **kw: BrokenStream())))
    seen = []
    with pytest.raises(ConnectionError):
        run_loop(client, model="requested", system="", messages=[],
                 tools=ToolRegistry(), stream=True,
                 observer=lambda kind, ev: seen.append((kind, ev)))
    assert [kind for kind, _ in seen].count("text") == 1
    assert usage_ledger.read_attempts(tmp_path)[0]["output_committed"] is True


def test_trim_epoch_reaches_the_attempt_row(tmp_path):
    inner = SimpleNamespace(messages=SimpleNamespace(create=lambda **kw: SimpleNamespace(
        content=[], stop_reason="end_turn", usage=_usage(1, 1))))
    with usage_ledger.cache_epoch_scope(4):
        _client(tmp_path, inner).messages.create(model="requested")
    assert usage_ledger.read_attempts(tmp_path)[0]["cache_epoch"] == 4
