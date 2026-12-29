"""Regression fixture from the real desktop OpenCode Go incident, 2026-12-29.

The provider reported reasoning=8194 with output=8192.  That breakdown is
inconsistent, but the total input/output/cache counts and the provider's money
facts are still usable.  Dropping the whole call hid real cost and cache use.
"""

from __future__ import annotations

from pathlib import Path

from lingxi.ops import pricing, usage_ledger

TURN = "t_fixture_desktop"


def _record(home: Path, purpose: str, usage: dict, *, at: str, streamed: bool=False):
    with usage_ledger.turn_scope(TURN):
        started = usage_ledger.begin_attempt(
            home, provider="opencode_go", model="deepseek-v4.1-flash",
            endpoint="https://opencode.ai/zen/go/v1", credential_ref="env:X",
            wire="openai_chat", streamed=streamed, purpose=purpose, ts=at)
        usage_ledger.finish_attempt(
            home, started, status="success", duration_ms=100, usage=usage,
            response_model="deepseek-v4.1-flash")


def _fixture(home: Path) -> None:
    _record(home, "gate",
            {"in": 292, "out": 66, "reasoning": 49, "cache_read": 0, "cache_write": 0,
             "cost": 0.0, "list_cost": 0.0001668, "allowance": 0.00010008,
             "billing_source": "go"}, at="2026-12-29T06:58:10.998Z")
    _record(home, "loop",
            {"in": 15020, "out": 211, "reasoning": 62, "cache_read": 0, "cache_write": 0,
             "cost": 0.0, "list_cost": 0.0047592, "allowance": 0.00285552,
             "billing_source": "go"}, at="2026-12-29T06:58:14.536Z", streamed=True)
    _record(home, "loop",
            {"in": 19532, "out": 8192, "reasoning": 8194, "cache_read": 14848,
             "cache_write": 0, "cost": 0.0, "list_cost": 0.01132469,
             "allowance": 0.00679481, "billing_source": "go"},
            at="2026-12-29T06:58:59.040Z", streamed=True)


def test_actual_incident_usage_is_warning_not_whole_row_loss(tmp_path):
    _fixture(tmp_path)
    attempts = usage_ledger.read_attempts(tmp_path)
    assert len(attempts) == 3
    assert attempts[2]["usage_issues"] == ["reasoning exceeds output tokens"]
    assert attempts[2]["usage_priceable"] is True
    assert attempts[2]["usage_warnings"] == ["reasoning exceeds output tokens"]
    summary = usage_ledger.attempt_summary(tmp_path)
    assert summary["usage_invalid"] == 0 and summary["usage_warnings"] == 1
    assert len(usage_ledger.spend_rows(tmp_path)) == 3
    assert len([r for r in pricing.read_ledger(tmp_path) if r.get("ledger") == "attempts"]) == 3


def test_actual_incident_costs_and_cache_are_in_all_summaries(tmp_path, monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    _fixture(tmp_path)
    summary = pricing.summarize_rows(pricing.read_ledger(tmp_path))
    assert summary["calls"] == 3
    assert summary["total_in"] == 34844 and summary["total_out"] == 8469
    assert summary["total_reasoning"] == 8305
    assert summary["total_cache_read"] == 14848
    assert summary["total_cost"] == 0.016251
    assert summary["total_allowance"] == 0.00975
    assert summary["total_billed"] == 0.0
    assert summary["priced_calls"] == 3 and summary["unpriced_calls"] == 0
    assert summary["cache_priced_calls"] == 3
    assert summary["cache_hit_pct"] == 42.6
    assert summary["cache_savings"] > 0


def test_blocking_usage_with_provider_money_is_not_dropped(tmp_path):
    _record(tmp_path, "loop",
            {"in": 100, "out": 10, "cache_read": 200, "cost": 0.012,
             "list_cost": 0.02, "allowance": 0.01, "billing_source": "go"},
            at="2026-12-29T07:00:00Z")
    row = usage_ledger.spend_rows(tmp_path)[0]
    details = pricing.row_cost_details(row)
    assert details["list"] == 0.02 and details["billed"] == 0.012
    assert details["coverage"] == "provider_reported"
    summary = pricing.summarize_rows([row])
    assert summary["calls"] == 1 and summary["priced_calls"] == 1
    assert usage_ledger.attempt_summary(tmp_path)["usage_invalid"] == 1


def test_blocking_usage_without_money_stays_visible_as_unpriced(tmp_path, monkeypatch):
    monkeypatch.setattr(pricing, "_rate_cache", {})
    _record(tmp_path, "loop",
            {"in": 100, "out": 10, "cache_read": 200},
            at="2026-12-29T07:00:00Z")
    summary = pricing.summarize_rows(usage_ledger.spend_rows(tmp_path))
    assert summary["calls"] == 1 and summary["unpriced_calls"] == 1
    assert summary["priced_calls"] == 0 and summary["total_cost"] == 0
    assert summary["total_in"] == 100 and summary["total_out"] == 10


def test_persisted_tool_status_uses_explicit_outcome_not_body_words(tmp_path):
    import json

    from evals.helpers import ScriptedClient, make_lingxi, response, text_block, tool_block
    from lingxi.tools.registry import Tool

    class Client(ScriptedClient):
        pass

    gate = response([text_block('{"retrieve": false, "query": "", "reason": "file work"}')])
    step = response([tool_block("inspect_report", {}, "call1")], "tool_use")
    done = response([text_block("Checked.")])
    app = make_lingxi(tmp_path / "home", client=Client([gate, step, done]))
    app.tools.register(Tool(
        name="inspect_report", description="read a file",
        input_schema={"type": "object", "properties": {}},
        fn=lambda **_: "File: notes.md\nfailed jobs were discussed in the report."))
    app.respond("Inspect notes.md read-only.")
    row = app.conn.execute(
        "SELECT meta FROM chat_log WHERE role='assistant' ORDER BY id DESC LIMIT 1").fetchone()
    meta = json.loads(row["meta"])
    assert meta["tools"] == [{"tool": "inspect_report", "status": "ok"}]
    assert meta["receipt"]["tools"] == [
        {"tool": "inspect_report", "provider": "", "usd": None, "status": "ok"}]


def test_receipt_tool_status_trusts_explicit_verdict():
    from lingxi.ops.receipt import _status

    assert _status("File: report.md\nfailed builds happened elsewhere", True) == "ok"
    assert _status("File: report.md", False) == "error"
    assert _status("Error: legacy output") == "error"


def test_dashboard_done_payload_trusts_explicit_tool_verdict():
    from lingxi.ops.dashboard import _tool_status

    assert _tool_status("File: report.md\nfailed builds happened elsewhere", True) == "ok"
    assert _tool_status("File: report.md\nerror occurred elsewhere", True) == "ok"
    assert _tool_status("File: report.md", False) == "error"
    assert _tool_status("Error: legacy output") == "error"
