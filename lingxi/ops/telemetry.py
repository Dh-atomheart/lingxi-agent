"""Session-scoped token, cache and cost snapshots for the desktop chat.

The permanent ledger is keyed by call and ``turn_id``; ``chat_log.meta`` maps
each completed assistant turn to its ``turn_id`` and session. Joining those two
local files gives a session the same numbers the turn cards already show,
without a second accounting store. A turn in progress is not in ``chat_log``
yet, so the snapshot only counts COMPLETED turns; the live bar adds the
in-flight run's events on top and swaps to the completed snapshot on ``done``.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from lingxi.ops import pricing


def _meta(raw) -> dict:
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def session_snapshot(conn: sqlite3.Connection, home: Path, session_id: str) -> dict:
    """Totals for one conversation over its COMPLETED assistant turns."""
    session_id = session_id if isinstance(session_id, str) and session_id else "default"
    try:
        rows = conn.execute(
            "SELECT meta FROM chat_log WHERE session_id=? AND role='assistant' ORDER BY id",
            (session_id,),
        ).fetchall()
    except sqlite3.Error:
        rows = []
    turn_ids: set[str] = set()
    turns = steps = tool_calls = 0
    latencies: list[int | float] = []
    last_context = None
    last_model = ""
    last_turn_id = ""
    for row in rows:
        # sqlite3.Row and dict both support ["meta"].
        meta = _meta(row["meta"] if not isinstance(row, dict) else row.get("meta"))
        if not meta:
            continue
        turns += 1
        latency = meta.get("latency_ms")
        if isinstance(latency, int | float) and not isinstance(latency, bool):
            latencies.append(latency)
        tools = meta.get("tools")
        if isinstance(tools, list):
            tool_calls += len(tools)
        tid = meta.get("turn_id")
        if isinstance(tid, str) and tid:
            turn_ids.add(tid)
            last_turn_id = tid
        receipt = meta.get("receipt") if isinstance(meta.get("receipt"), dict) else {}
        model = receipt.get("model") if isinstance(receipt.get("model"), dict) else {}
        calls = model.get("calls") if isinstance(model.get("calls"), list) else None
        counted = False
        if calls is not None:
            for call in calls:
                if not isinstance(call, dict) or call.get("kind") not in ("loop", "final", "quick"):
                    continue
                try:
                    n = int(call.get("n") or 0)
                except (TypeError, ValueError):
                    n = 0
                if n > 0:
                    steps += n
                    counted = True
        if not counted and isinstance(meta.get("iterations"), int | float):
            steps += max(int(meta["iterations"]), 0)
        if isinstance(model.get("id"), str) and model["id"]:
            last_model = model["id"]
        elif isinstance(meta.get("model"), str) and meta["model"]:
            last_model = meta["model"]
        ctx = model.get("context")
        if isinstance(ctx, dict):
            last_context = ctx

    ledger = [row for row in pricing.read_ledger(home)
              if isinstance(row.get("turn_id"), str) and row["turn_id"] in turn_ids]
    summary = pricing.summarize_rows(ledger)
    return {
        **summary,
        "session_id": session_id,
        "turns": turns,
        "steps": steps,
        "tool_calls": tool_calls,
        "last_latency_ms": latencies[-1] if latencies else None,
        "avg_latency_ms": (round(sum(latencies) / len(latencies), 1) if latencies else None),
        "last_model": last_model,
        "last_turn_id": last_turn_id,
        "last_context": last_context,
    }
