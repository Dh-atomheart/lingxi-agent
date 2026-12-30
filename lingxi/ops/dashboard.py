"""Dashboard — every pillar on one local page. Zero new dependencies.

    make dashboard        # → http://localhost:7777

One stdlib HTTP server reading the files Lingxi already writes:
  loop + harness   traces/*.jsonl   (turns, gate decisions, tool calls, tokens)
  memory           state.db         (facts, episodes, chat log, consolidation)
  tools            state.db + calendar.ics + outbox/
  eval             eval_report.json (written by `make gate`)

The overview mirrors the architecture diagram — every box is clickable and
opens that section's live data. The chat dock is a real gateway: type (or speak)
a message and watch the same harness (gate, loop, tools, memory) that the CLI/
voice/telegram gateways drive light up in the browser as it runs.

The frontend is plain static files (static/index.html + style.css + app.js)
served as-is — no build step, no framework. This file is just the server + API.
Bound to 127.0.0.1 unless LINGXI_DASHBOARD_HOST says otherwise. A non-loopback
bind requires LINGXI_DASHBOARD_ALLOWED_ORIGINS and should sit behind an
authenticating TLS reverse proxy; every request is checked against that closed
Host/Origin set before a route reads or writes anything.
"""

from __future__ import annotations

import html
import ipaddress
import json
import os
import re
import shutil
import threading
import time
from dataclasses import asdict
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from lingxi import lang
from lingxi.config import load_settings
from lingxi.daemon import auth as request_auth
from lingxi.db import connect
from lingxi.integrations import (
    apply_channel_disabled,
    apply_integration,
    apply_provider,
    apply_provider_disabled,
    list_connections,
    list_providers,
    test_integration,
)
from lingxi.key_locations import model_key_locations
from lingxi.loop.agent import error_text
from lingxi.loop.models import models_for
from lingxi.memory import tool_note
from lingxi.memory_choice import card as memory_choice_card
from lingxi.ops import browser_agent, commands, compare_history, telemetry
from lingxi.ops.arena import (
    compare_clear,
    compare_delete_run,
    compare_regrade,
    compare_stream,
    history_response,
)
from lingxi.ops.browser_agent import agent_lock, dash_session, get_agent, maybe_rotate_session
from lingxi.ops.catalog import list_models
from lingxi.ops.pricing import price_for, usage_summary
from lingxi.ops.settings_api import apply_settings, pin_action, settings_info
from lingxi.ops.sidechat import SideChatError, load_fork
from lingxi.ops.tracing import TraceEncodingError, iter_trace_lines
from lingxi.tools import presets, treg

PORT = 7777
# The frontend lives in its own files (static/index.html + style.css + app.js),
# served as-is by this stdlib server — no build step, no framework. Edit those
# to change the UI; edit this file to change the server/API.
STATIC = Path(__file__).resolve().parent / "static"


def _clean_session_id(value) -> str:
    """An explicit session id (e.g. a side:<parent>:<short> fork) or ""."""
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if not value or len(value) > 200 or any(ord(ch) < 32 for ch in value):
        return ""
    return value


def chat(message: str, session_id: str | None = None, *, side: bool = False) -> dict:
    """One turn, one JSON result — the non-streaming door to the same room.

    The dashboard itself uses /api/chat/stream; this exists for scripts and for
    `curl`. It deliberately does NOT reimplement the turn: it drives chat_stream
    and keeps the final "done" payload, because the two used to be separate
    copies of the same 25 lines and had already drifted (the streaming one
    reported which model answered, this one didn't). One implementation means
    they cannot disagree again.
    """
    final: dict = {}

    def collect_done(kind: str, ev: dict) -> None:
        if kind == "done":
            final.update(ev)

    sid = _clean_session_id(session_id)
    if sid:
        if side:
            chat_stream(message, collect_done, session_id=sid, side=True)
        else:
            chat_stream(message, collect_done, session_id=sid)
    else:
        # Keep the historical two-argument call for normal turns (a number of
        # tests and callers monkeypatch chat_stream with that signature).
        chat_stream(message, collect_done)
    return final


def chat_stream(message: str, emit, session_id: str | None = None, *,
                control=None, side: bool = False) -> None:
    """Run one turn, calling emit(kind, event) for every harness event AS it
    happens — gate decision, tool calls, and the reply text token by token —
    so the browser can show thinking stream in (like the CLI/voice do). Ends
    with a 'done' event carrying the final structured result.

    A leading slash calls a graph workflow BY NAME instead of running a turn.
    Both doors end in the same 'done' event, so the chat renders the answer the
    same way whether the harness routed it or you named the shape yourself."""
    sid = _clean_session_id(session_id)
    is_side = bool(side or (sid and sid.startswith("side:")))
    command = None if is_side else commands.parse(message)
    if command is not None:
        _run_command(command, emit)
        return

    events: list[dict] = []
    done_telemetry = None

    def observer(kind, ev):
        if kind in ("gate", "consolidation", "route", "triage", "slot", "report"):
            events.append({"kind": kind, **ev})
        emit(kind, ev)

    with agent_lock:
        agent = get_agent()
        snapshot = None
        if side or (sid and sid.startswith("side:")):
            if not sid:
                emit("done", {
                    "error": "A Side Chat turn needs its stored side session id.",
                    "errorCode": "sidechat_snapshot_missing",
                })
                return
            try:
                snapshot = load_fork(agent.settings.home, sid)
            except SideChatError as exc:
                emit("done", {"error": exc.message, "errorCode": exc.code})
                return
        # An explicit session_id (Side Chat's side:<parent>:<short>) runs on
        # its own chat_log thread and working memory, then puts the parent's
        # live session and history back. Normal calls (no session_id) never
        # take this branch and behave exactly as before.
        previous = None
        if sid:
            # Reload even when the id matches the live session: after a process
            # restart the dashboard reuses the resumed id, but the fresh
            # Session has an empty history until switch() reads chat_log.
            if sid != agent.session.session_id:
                previous = (agent.session.session_id, agent.session.history)
            agent.session.switch(sid)
        else:
            maybe_rotate_session(agent)
        side_error = None
        try:
            start = datetime.now(UTC)
            def _final(result):
                if control is not None:
                    control.complete({
                        "reply": result.reply,
                        "iterations": result.iterations,
                        "truncated": bool(getattr(result, "truncated", False)),
                    })

            extra = ({"cancel": getattr(control, "cancel", None), "on_final": _final}
                     if control is not None else {})
            if snapshot is not None:
                extra["side_context"] = snapshot
            result = agent.respond(
                message, observer=observer, source="dashboard", stream=True,
                **extra)
            latency_ms = int((datetime.now(UTC) - start).total_seconds() * 1000)
        except SideChatError as exc:
            side_error = exc
        finally:
            if previous is not None:
                agent.session.session_id = previous[0]
                agent.session.history = previous[1]
                agent.tools.session_id = previous[0]
            try:
                done_telemetry = telemetry.session_snapshot(
                    agent.conn, agent.settings.home, agent.session.session_id)
            except Exception:
                done_telemetry = None
        if side_error is not None:
            emit("done", {"error": side_error.message, "errorCode": side_error.code})
            return

    gate = next((e for e in events if e["kind"] == "gate"), None)
    cons = next((e for e in events if e["kind"] == "consolidation"), None)
    route = next((e for e in events if e["kind"] == "route"), None)
    triage = next((e for e in events if e["kind"] == "triage"), None)
    slot = next((e for e in events if e["kind"] == "slot"), None)
    report = next((e for e in events if e["kind"] == "report"), None)
    quick = bool(route) and route.get("target") == "quick_reply"
    emit("done", {
        "reply": result.reply,
        "gate": {"decision": gate["decision"], "reason": gate.get("reason")} if gate else None,
        "graph": ({"workflow": route.get("workflow", "triage"),
                   "route": "quick" if quick else "full",
                   "reason": (triage or {}).get("reason", "")} if route else None),
        # Spec 009 A: the Lingxi Memory searches run before a research turn come
        # first, as the cards they were while the turn streamed.
        "tools": [{"tool": c["tool"], "args": c["args"], "output": c["output"],
                   "status": ("denied" if c.get("denied")
                              else _tool_status(c["output"], c.get("ok"))),
                   "summary": (c["output"] or "").split(". ")[0][:120],
                   **({"read_first": True} if c.get("read_first") else {})}
                  for c in [*getattr(result, "read_first", []), *result.tool_calls]],
        # ... and what they found: the turn's Used list
        "used": getattr(result, "used", []),
        "consolidation": ({"new_facts": cons["new_facts"], "kept": cons.get("kept", [])}
                          if cons else None),
        # Spec 005: how many retrieved memories Jev let into the prompt.
        "slot": ({"kept": sum(1 for v in slot["verdicts"] if v["kept"]),
                  "total": len(slot["verdicts"])} if slot else None),
        # Spec 007: the research report this turn saved to Lingxi Memory, for
        # the chat's card. Also sent as its own `report` event, before this one.
        "report": ({k: v for k, v in report.items() if k != "kind"} if report else None),
        "iterations": result.iterations,
        "latency_ms": latency_ms,
        # which brain answered — shown per card; a quick graph turn was the small model
        "model": agent.settings.small_model if quick else agent.settings.model,
        # Spec 011: the turn's receipt, the same object the chat log keeps in
        # meta.receipt, so a reopened thread draws the same line
        "receipt": getattr(result, "receipt", None),
        # Spec 021: the lines a plugin's hooks asked to show the person
        "notices": getattr(result, "notices", []),
        # Completed session totals for the below-composer telemetry bar. The
        # frontend swaps its in-flight estimate for this exact snapshot now,
        # without waiting for the next 5-second /api/data refresh.
        "telemetry": done_telemetry,
        **({"side_context": result.side_context}
           if getattr(result, "side_context", None) is not None else {}),
    })


def _sse_event(kind: str, ev: dict) -> str:
    """One SSE frame whose envelope kind cannot be overwritten by the payload.

    Harness events such as `llm_start` and the final `llm` call carry their
    own payload `kind` (loop/final). The browser dispatches on the outer kind,
    so the envelope must be spread last."""
    payload = dict(ev) if isinstance(ev, dict) else {"value": ev}
    return f"data: {json.dumps({**payload, 'kind': kind}, default=str)}\n\n"


# A NAME -> runner table, never a dynamic import of whatever the browser sent.
# "run the workflow the client named" is one careless refactor away from "import
# and call whatever string arrives", so the indirection is a dict on purpose.
def WORKFLOW_RUNNERS() -> dict[str, str]:  # noqa: N802 — reads as a table
    """Discovered, not hand-listed. A hardcoded table and a slash-command list
    are two registries of the same fact, and they drift."""
    return commands.discover()


def graph_stream(payload: dict, emit) -> None:
    """Run a graph workflow, streaming its node events as SSE.

    Only the engine's own events go out — graph_start / node_start / node_end /
    route / graph_end. They already carry `workflow` and `node`, which is all a
    card needs, and they carry no node OUTPUT, so a digest can never leak into
    a frame. Unlike the Arena this needs no lock of its own: run_graph already
    serialises notify() behind one (engine.py), so events arrive whole.
    """
    name = (payload.get("workflow") or "").strip()
    target = WORKFLOW_RUNNERS().get(name)
    if target is None:
        emit("done", {"error": f"unknown workflow '{name}'"})
        return
    module_name, _, fn_name = target.partition(":")
    try:
        import importlib

        run = getattr(importlib.import_module(module_name), fn_name)
        state = run(observer=lambda kind, ev: emit(kind, ev))
        emit("done", {
            "workflow": name,
            "digest": (state.get("digest") or "")[:4000],
            "draft_path": state.get("draft_path", ""),
            "errors": state.get("errors") or {},
        })
    except Exception as exc:
        # Includes GraphStateCollision, which run_graph raises OUT (unlike node
        # errors) — better shown in the card than dropped on the floor.
        emit("done", {"error": error_text(exc)})


def _run_command(command: tuple[str, str], emit) -> None:
    """Handle `/name` from the chat box.

    The node events go out exactly as the engine emits them, so the topology
    chart animates from the same trace poll that animates a normal turn — a
    named workflow lights the picture as readily as a routed one.
    """
    name, arg = command
    start = datetime.now(UTC)
    if name == "connect":
        # Signing in opens YOUR browser and waits for you to click Allow. The
        # dashboard runs on your machine, so it does that in-process: no shell,
        # no terminal. ThreadingHTTPServer keeps the wait to this one request.
        from lingxi.config import load_settings
        from lingxi.connect import connect as connect_integration
        from lingxi.connect import usage as connect_usage

        reply = connect_integration(arg, load_settings().home) if arg else connect_usage()
        emit("done", {"reply": reply, "tools": [], "iterations": 0, "latency_ms": 0, "gate": None})
        return
    if name == "plugin":
        # Spec 021 B3: an install previews what the plugin brings, and the
        # person sends the command again with --yes. A hosted container's
        # servers are set at sign-in, so it refuses every /plugin command.
        from lingxi.config import load_settings
        from lingxi.plugins.cli import chat as plugin_chat

        settings = load_settings()
        reply = plugin_chat(arg, settings.home, hosted=settings.provider == "lingxi-platform")
        emit("done", {"reply": reply, "tools": [], "iterations": 0, "latency_ms": 0, "gate": None})
        return
    if name in ("graphs", "help", "?"):
        emit("done", {"reply": commands.describe(), "tools": [], "iterations": 0,
                      "latency_ms": 0, "gate": None})
        return
    try:
        state = commands.run(name, emit, arg)
    except Exception as exc:
        emit("done", {"reply": f"`/{name}` failed: {type(exc).__name__}: {exc}",
                      "tools": [], "iterations": 0, "latency_ms": 0, "gate": None})
        return
    if state is None:
        emit("done", {"reply": commands.unknown_reply(name), "tools": [],
                      "iterations": 0, "latency_ms": 0, "gate": None})
        return
    reply = state.get("digest") or "(the workflow produced no text)"
    if state.get("ignored_argument"):
        reply = (f"*`/{name}` takes no input, so \u201c{state['ignored_argument']}\u201d "
                 f"was not used — a fixed shape always fetches the same sources. "
                 f"Ask a normal question to use the loop instead.*\n\n") + reply
    if state.get("draft_path"):
        reply += f"\n\n*saved to `{state['draft_path']}`*"
    for node, err in (state.get("errors") or {}).items():
        reply += f"\n\n*{node}: {err}*"
    emit("done", {
        "reply": reply, "tools": [], "gate": None, "consolidation": None,
        "iterations": 0,
        "latency_ms": int((datetime.now(UTC) - start).total_seconds() * 1000),
        "workflow": name,
    })


def _parse_ts(ts: str):
    try:
        return datetime.fromisoformat(ts)
    except (ValueError, TypeError):
        return None


def _tool_status(output: str, ok: bool | None = None) -> str:
    """Classify a tool result for the UI.

    New loop/trace events carry an explicit verdict; a document that merely
    contains words like "failed" is not itself a failed tool.  Old events
    without a verdict keep the text heuristic.
    """
    if isinstance(ok, bool):
        return "ok" if ok else "error"
    low = (output or "").lower()
    if "failed" in low or "timed out" in low or low.startswith("error"):
        return "error"
    if "already exists" in low or "not synced" in low or "skipped" in low:
        return "warn"
    return "ok"


# Notion-backed episodes live across the network, so the client AND the result
# are cached with a short TTL — collect() runs on every dashboard auto-refresh
# and must not round-trip to Notion every few seconds (rate limits + latency).
# The sqlite path is a local query and doesn't need this.
_NOTION_EPISODES_TTL = 30.0   # seconds; the page polls ~every 5s
_notion_lock = threading.Lock()
_notion_store = None                       # built once (its constructor calls Notion)
_notion_episodes: tuple[float, list] | None = None   # (fetched_at, items)


def invalidate_notion_cache() -> None:
    """Forget cached Notion clients/results after connection settings change."""
    global _notion_store, _notion_episodes
    with _notion_lock:
        _notion_store = None
        _notion_episodes = None


def _get_notion_store():
    """The ONE NotionEpisodeStore for the whole dashboard process. Its
    constructor round-trips to Notion (data-source resolution), so it's built
    lazily and cached. Callers must hold _notion_lock."""
    global _notion_store
    if _notion_store is None:
        from lingxi.memory.episodic.notion_store import NotionEpisodeStore

        _notion_store = NotionEpisodeStore()
    return _notion_store


def schedule_info() -> dict:
    """Every scheduled task, for the Tools → Schedule tab."""
    from lingxi.ops import scheduler

    conn = connect(load_settings().home)
    try:
        scheduler.ensure_schema(conn)
        return {"tasks": [
            {"id": t.id, "prompt": t.prompt, "schedule": t.schedule, "deliver": t.deliver,
             "enabled": t.enabled, "next_run_at": t.next_run_at, "last_run_at": t.last_run_at,
             "expires_at": t.expires_at, "failures": t.failures, "last_error": t.last_error,
             "missed": t.missed, "last_missed_at": t.last_missed_at,
             "last_delivered_at": t.last_delivered_at,
             "last_delivery_error": t.last_delivery_error}
            for t in scheduler.tasks(conn)]}
    finally:
        conn.close()


def schedule_action(payload: dict) -> dict:
    """Pause / resume / remove / run-now for one task. The agent uses the same rows;
    a click here and a `lingxi schedule pause 3` must never disagree."""
    from lingxi.ops import scheduler

    action = (payload.get("action") or "").strip().lower()
    task_id = int(payload.get("id") or 0)
    conn = connect(load_settings().home)
    try:
        scheduler.ensure_schema(conn)
        if action in ("pause", "resume"):
            ok = scheduler.set_enabled(conn, task_id, action == "resume")
        elif action in ("remove", "delete"):
            ok = scheduler.remove(conn, task_id)
        elif action == "run":
            ok = scheduler.run_soon(conn, task_id)
        elif action == "create":
            try:
                scheduler.add(conn, payload.get("prompt", ""), payload.get("schedule", ""),
                              payload.get("deliver", ""), payload.get("until", ""))
            except ValueError as exc:
                return {"error": str(exc), **schedule_info()}
            ok = True
        else:
            return {"error": f"unknown action '{action}'", **schedule_info()}
        if not ok:
            return {"error": f"no task #{task_id}", **schedule_info()}
        return {"ok": True, **schedule_info()}
    finally:
        conn.close()


def collect() -> dict:
    """Everything the page shows, in one JSON blob."""
    from lingxi.memory.health import health as memory_health

    settings = load_settings()
    info = settings_info()
    settings.ensure_home()
    home = settings.home
    conn = connect(home)

    def rows(sql: str) -> list[dict]:
        return [dict(r) for r in conn.execute(sql).fetchall()]

    def episodes_payload() -> dict:
        """Episodes from the active backend: sqlite (default), notion or markdown.
        A remote backend's outage must not take down the whole payload."""
        if settings.episodic_store == "markdown":
            try:
                from lingxi.memory.episodic.markdown_store import MarkdownEpisodeStore

                return {"source": "markdown", "error": "",
                        "items": MarkdownEpisodeStore().list()}
            except Exception as exc:
                # A vault folder that does not exist yet, or a missing
                # LINGXI_EPISODIC_DIR: say so on the page, keep the rest up.
                return {"source": "markdown", "error": str(exc), "items": []}
        if settings.episodic_store != "notion":
            return {
                "source": "sqlite",
                "error": "",
                "items": rows(
                    "SELECT id, happened_at, summary FROM episodes ORDER BY happened_at DESC"
                ),
            }
        try:
            global _notion_episodes
            with _notion_lock:
                store = _get_notion_store()
                if _notion_episodes and time.time() - _notion_episodes[0] < _NOTION_EPISODES_TTL:
                    return {"source": "notion", "error": "", "items": _notion_episodes[1]}
                items = store.list()
                _notion_episodes = (time.time(), items)
                return {"source": "notion", "error": "", "items": items}
        except Exception as exc:
            # Degrade gracefully: never take the payload down, and serve the
            # last good fetch if we have one (an outage shouldn't blank the tab).
            stale = _notion_episodes[1] if _notion_episodes else []
            return {"source": "notion", "error": str(exc), "items": stale}

    episodes_data = episodes_payload()

    # --- traces → turns (group events between turn_start and turn_end)
    events = []
    trace_errors = []
    trace_files = sorted((home / "traces").glob("*.jsonl"))
    for path in trace_files:
        try:
            lines = list(iter_trace_lines(path))
        except TraceEncodingError as exc:
            trace_errors.append({"file": path.name, "error": str(exc)})
            continue
        for line in lines:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    turns, current, wake_scans = [], None, []
    for ev in events:
        kind = ev.get("type")
        if kind == "turn_start":
            current = {"user_message": ev.get("user_message"), "ts": ev.get("ts"),
                       "gate": None, "llm_calls": [], "tools": [], "reply": None}
        elif kind == "wake_scan":
            wake_scans.append(ev)
        elif current is not None:
            if kind == "gate":
                current["gate"] = ev
            elif kind == "route":
                current["graph"] = {"workflow": ev.get("workflow"),
                                    "route": "quick" if ev.get("target") == "quick_reply" else "full",
                                    "reason": (current.get("graph") or {}).get("reason", "")}
            elif kind == "triage":
                current.setdefault("graph", {})["reason"] = ev.get("reason", "")
            elif kind == "llm":
                current["llm_calls"].append(ev)
            elif kind == "tool":
                current["tools"].append(ev)
            elif kind == "consolidation":
                current["consolidation"] = ev
            elif kind == "turn_end":
                current["reply"] = ev.get("reply")
                current["iterations"] = ev.get("iterations")
                turns.append(current)
                current = None
    if current is not None:  # a turn that never ended = the smoking gun for hangs
        current["reply"] = "TURN NEVER FINISHED — check for a hang after this point"
        current["unfinished"] = True
        turns.append(current)

    # --- derive per-turn latency + dollar cost (the ops numbers humans feel)
    if settings.base_url or settings.provider in ("openrouter", "opencode_go", "opencode_zen"):
        list_models()  # warm live per-model rates/cache prices/context windows
    price_in, price_out = price_for(settings.provider, settings.model or "")
    for t in turns:
        start, end = _parse_ts(t["ts"]), None
        last = t["llm_calls"][-1]["ts"] if t["llm_calls"] else None
        end = _parse_ts(last)
        t["latency_ms"] = int((end - start).total_seconds() * 1000) if start and end else None
        tin = sum(c.get("usage", {}).get("in", 0) for c in t["llm_calls"])
        tout = sum(c.get("usage", {}).get("out", 0) for c in t["llm_calls"])
        t["cost"] = tin / 1e6 * price_in + tout / 1e6 * price_out
        for x in t["tools"]:
            x["status"] = _tool_status(x.get("output", ""), x.get("ok"))
            x["summary"] = (x.get("output", "") or "").split(". ")[0][:120]

    latencies = sorted(t["latency_ms"] for t in turns if t["latency_ms"] is not None)
    total_cost = sum(t["cost"] for t in turns)

    def pct(p: float) -> int:
        return latencies[min(len(latencies) - 1, int(len(latencies) * p))] if latencies else 0

    from lingxi.memory import bundled_skill_dirs
    from lingxi.memory.procedural.loader import SkillLoader

    skills = [{"name": s.name, "description": s.description, "body": s.body,
               "path": str(s.path),
               # relative path (for reveal) + whether it lives in the editable home dir
               "rel": _rel_to_home(s.path, home),
               "editable": str((home / "skills").resolve()) in str(s.path.resolve())}
              for s in SkillLoader([*bundled_skill_dirs(), home / "skills"]).skills]

    eval_report = None
    report_path = home / "eval_report.json"
    if report_path.exists():
        eval_report = json.loads(report_path.read_text(encoding="utf-8"))

    eval_history = []
    hist_path = home / "eval_runs.jsonl"
    if hist_path.exists():
        for line in hist_path.read_text(encoding="utf-8").splitlines()[-20:]:
            try:
                eval_history.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    eval_history.reverse()

    outbox = [{"name": p.name, "text": p.read_text(encoding="utf-8")[:400]}
              for p in sorted((home / "outbox").glob("*.txt"), reverse=True)[:20]]

    # --- state.db introspection: the actual SQLite tables, so the persistence
    # layer is visible (not just its contents). Table names are hard-coded, so
    # the f-string SQL is safe.
    def table_info(name):
        info = conn.execute(f"PRAGMA table_info({name})").fetchall()
        cols = [r["name"] for r in info]
        types = {r["name"]: r["type"] for r in info}
        count = conn.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
        # up to 200 newest rows so each table has its own scrollable tab
        sample = [dict(r) for r in conn.execute(f"SELECT * FROM {name} ORDER BY rowid DESC LIMIT 200").fetchall()]
        return {"name": name, "columns": cols, "types": types, "count": count, "sample": sample}

    db_path = home / "state.db"
    all_tables = [r["name"] for r in
                  conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()]
    db_info = {
        "path": str(db_path.resolve()),
        "size": db_path.stat().st_size if db_path.exists() else 0,
        "tables": [table_info(n) for n in ("calendar_events", "facts", "episodes", "chat_log")],
        "fts": [t for t in all_tables if t.endswith("_fts")],
        "all_tables": all_tables,
    }

    # Peek at the shared agent WITHOUT building one — a page load should never
    # pay for an agent nobody has chatted with yet.
    live = browser_agent.current()
    current_session = live.session.session_id if live is not None else dash_session()
    try:
        session_usage = telemetry.session_snapshot(conn, home, current_session)
    except Exception:
        session_usage = None

    # --- graph workflows: topology straight from the engine (never hand-drawn,
    # so the picture can't drift) + quick/full split from the trace events
    from lingxi.graph.workflows.gather import gather_topology
    from lingxi.graph.workflows.triage import triage_topology
    graph_routes = [e.get("target") for e in events if e.get("type") == "route"]
    # The last few completed runs, newest first. Overview needs this because the
    # two workflows are two different JOBS with different triggers — triage runs
    # itself on every message, gather runs when you ask — so "which chart is
    # relevant right now" is a question only the trace can answer. Rendering a
    # fixed workflow there showed triage forever, seconds after a gather ran.
    graph_runs = [{"workflow": e.get("workflow"), "ms": e.get("ms"),
                   "at": e.get("ts"), "steps": e.get("steps"),
                   "path": e.get("path") or [], "error": e.get("error")}
                  for e in events if e.get("type") == "graph_end"][-8:][::-1]

    return {
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        # The UI language the SERVER was started in (LINGXI_LANG, else the OS
        # locale). The browser's own preference wins when it has one; this is
        # the fallback for a machine with no LANG and no choice made yet.
        "lang": lang.resolve_lang(),
        # An explicit LINGXI_LANG is an owner decision the dashboard honours;
        # a merely defaulted "en" must not overwrite a zh-CN browser.
        "lang_explicit": bool((os.getenv("LINGXI_LANG") or "").strip()),
        "home": str(home.resolve()),
        "provider": settings.provider,
        "model": info["model"],
        "stats": {
            "turns": len(turns),
            "tool_calls": sum(len(t["tools"]) for t in turns),
            "tool_errors": sum(1 for t in turns for x in t["tools"] if x["status"] == "error"),
            "gate_skips": sum(1 for t in turns if t["gate"] and t["gate"].get("decision") == "skip"),
            "gate_retrieves": sum(1 for t in turns if t["gate"] and t["gate"].get("decision") == "retrieve"),
            "tokens_in": sum(c.get("usage", {}).get("in", 0) for t in turns for c in t["llm_calls"]),
            "tokens_out": sum(c.get("usage", {}).get("out", 0) for t in turns for c in t["llm_calls"]),
            "cost": round(total_cost, 4),
            "latency_avg": int(sum(latencies) / len(latencies)) if latencies else 0,
            "latency_p95": pct(0.95),
            "trace_files": len(trace_files),
        },
        "turns": turns[::-1][:50],
        "wake_scans": wake_scans[::-1][:25],
        # last raw trace lines, so Ops shows traces inline (no folder needed)
        "trace_tail": [{"type": e.get("type"), "ts": e.get("ts"),
                        "detail": (e.get("user_message") or e.get("decision") or e.get("tool")
                                   or e.get("reply") or "")}
                       for e in events[-18:]][::-1],
        "trace_file": (trace_files[-1].name if trace_files else None),
        "trace_errors": trace_errors,
        "facts": rows("SELECT id, subject, content, source, created_at FROM facts ORDER BY id DESC"),
        "episodes": episodes_data["items"],
        "episodes_source": episodes_data["source"],
        "episodes_error": episodes_data["error"],
        "soul": (home / "SOUL.md").read_text(encoding="utf-8") if (home / "SOUL.md").exists() else "",
        "chat_pending": conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated=0").fetchone()[0],
        "memory_health": memory_health(conn).as_dict(),
        "chat_log": rows("SELECT role, content, consolidated, source, session_id, created_at FROM chat_log ORDER BY id DESC LIMIT 80")[::-1],
        "sessions": session_list(conn),
        "current_session": current_session,
        "session_usage": session_usage,
        "consolidate_every": settings.consolidate_every,
        "calendar": rows('SELECT title, start, "end", attendees, created_at FROM calendar_events ORDER BY start'),
        "outbox": outbox,
        "skills": skills,
        "eval_report": eval_report,
        "eval_history": eval_history,
        "graph": {
            # NOTE: `enabled` gates TRIAGE ONLY — the per-message front door.
            # `lingxi gather` is a routine you run yourself and ignores this flag
            # entirely, so the UI must not say "off = no graphs run".
            "enabled": settings.graph_workflows,
            "workflows": [triage_topology(), gather_topology()],
            "runs": graph_runs,
            "stats": {"quick": sum(1 for t in graph_routes if t == "quick_reply"),
                      "full": sum(1 for t in graph_routes if t == "full_agent")},
        },
        "db": db_info,
        "settings": info,
        "providers": [asdict(view) for view in list_providers()],
        # Where a model key was looked for, for the setup page (spec 013).
        # Paths and yes-or-no only: no value ever enters this payload.
        "key_locations": model_key_locations(),
        # The browser's language switch is client-side, so keep the Chinese
        # setup sentences beside the server-language ones.
        "key_locations_zh": model_key_locations(ui_lang="zh"),
        "key_locations_en": model_key_locations(ui_lang="en"),
        # The first-run Lingxi Memory question (spec 020): {pending, what}.
        "memory_choice": memory_choice_card(settings),
        "connections": [asdict(view) for view in list_connections()],
        # MCP servers that sign in on their own page rather than through an
        # .env field (spec 007 E). Files only: no browser, no network.
        "mcp_connections": [treg.card(home)],
        "tools": tools_info(),
        # schedule_task's live state, so the agent's own timetable is visible and
        # controllable from the page instead of only from the CLI.
        "schedule": schedule_info(),
        "usage": usage_summary(home),
    }


def observability_data(window: str = "7d") -> dict:
    """The Observability page's data (spec 012, `lingxi/ops/observability.py`).
    A hosted container runs the `lingxi-platform` provider and ships no
    `evals/`, so the Evals page explains where evals run instead, and shows
    the release record its image was built with when LINGXI_RELEASE_FILE names
    one (hosted/image/tenant.Dockerfile sets it)."""
    from lingxi.ops import observability

    settings = load_settings()
    settings.ensure_home()
    if settings.base_url or settings.provider in ("openrouter", "opencode_go", "opencode_zen"):
        list_models()  # warm live per-model rates/cache prices/context windows
    try:   # the model "Judge this turn" would call: the provider's small model
        judge_model = models_for(settings.provider, settings.model or "", settings.small_model or "")[1]
    except Exception:
        judge_model = ""
    return observability.payload(settings.home, provider=settings.provider,
                                 model=settings.model or "", window=window, judge_model=judge_model,
                                 hosted=settings.provider == "lingxi-platform",
                                 release_file=Path(os.environ["LINGXI_RELEASE_FILE"])
                                 if os.environ.get("LINGXI_RELEASE_FILE") else None)


def judge_turn(payload: dict) -> dict:
    """POST /api/turn-evals/judge {turn_id} (spec 015): ask the small model of
    the provider in use whether one stored turn's reply answers its question
    and stays grounded in its tool outputs. The turn is read from this home's
    own traces, so a request cannot supply text to judge. On the hosted free
    tier the call goes through the metering proxy and is charged in credits.
    Answers {"score": <the score event>} or {"error": <sentence>}."""
    from lingxi.ops import turn_evals

    settings = load_settings()
    settings.ensure_home()
    turn_id = payload.get("turn_id") if isinstance(payload, dict) else None
    try:
        client, model, provider = turn_evals.judge_client(settings)
        return {"score": turn_evals.judge_turn(settings.home, turn_id, client, model, provider)}
    except turn_evals.JudgeRefused as exc:
        return {"error": str(exc)}
    except SystemExit as exc:   # get_client's "no key" and "unknown provider" sentences
        return {"error": str(exc)}


def _rel_to_home(path, home) -> str:
    """Path relative to LINGXI_HOME if it lives there, else the repo-relative
    'skills/...' path — either way something reveal_path can open."""
    try:
        return str(path.resolve().relative_to(home.resolve()))
    except ValueError:
        return str(path)


def session_list(conn) -> list[dict]:
    """One row per conversation for the chat-history picker: id, its first user
    message (the title), message count, newest first. Sessions are just a
    session_id label on chat_log rows — the same table, no new storage."""
    groups = conn.execute(
        """SELECT session_id, COUNT(*) AS messages, MAX(created_at) AS last_at
           FROM chat_log WHERE session_id NOT LIKE 'side:%'
           GROUP BY session_id ORDER BY last_at DESC"""
    ).fetchall()
    out = []
    for g in groups:
        sid = g["session_id"]
        first = conn.execute(
            "SELECT content FROM chat_log WHERE session_id=? AND role='user' ORDER BY id LIMIT 1",
            (sid,),
        ).fetchone()
        last = conn.execute(
            "SELECT role, content FROM chat_log WHERE session_id=? ORDER BY id DESC LIMIT 1", (sid,)
        ).fetchone()
        sources = [r["source"] for r in conn.execute(
            "SELECT DISTINCT source FROM chat_log WHERE session_id=?", (sid,)).fetchall()]
        preview = ""
        if last:
            preview = ("you: " if last["role"] == "user" else "lingxi: ") + \
                tool_note.strip(last["content"])[:80]
        out.append({"id": sid,
                    "title": (first["content"][:60] if first else "(empty)"),
                    "last": preview,
                    "sources": sources,
                    "messages": g["messages"],
                    "last_at": g["last_at"]})
    return out


# A tool's origin, for grouping in the Tools tab (name → category).
_FLAGSHIP = {"create_event", "list_events", "save_note", "send_message"}
_AUTOMATION = {"schedule_task"}
_SELFMGMT = {"manage_memory", "update_soul", "create_skill"}
_APPLE = {"read_apple_calendar", "read_apple_mail", "create_reminder", "create_note"}
_WEB = {"search_web"}


def _tool_source(name: str, mcp_servers: list[str]) -> str:
    if name in _FLAGSHIP:
        return "flagship"
    if name in _AUTOMATION:
        return "automation"
    if name in _WEB:
        return "web"
    if name in _SELFMGMT:
        return "self-management"
    if name in _APPLE:
        return "apple"
    if name in ("run_command", "browse_web"):
        return "terminal"
    if any(name.startswith(f"{s}_") for s in mcp_servers):
        return "mcp"
    return "other"


def _mcp_status(settings) -> tuple[dict, set[str]]:
    """What is configured for MCP, and what the live bridge really connected.

    Configured servers are mcp.json's plus the enabled plugins' (the same merge
    the bridge performs), so the page does not erase a server a plugin brought.
    Reading these files starts no subprocess. `live` is true only for a server
    the live bridge reports as connected — a bridge that exists but connected
    nothing is not a working integration."""
    from lingxi.plugins import store as plugin_store
    from lingxi.tools.mcp_client import merge as merge_mcp_servers

    mcp_path = settings.home / "mcp.json"
    config_servers: list[dict] = []
    if mcp_path.exists():
        try:
            loaded = json.loads(mcp_path.read_text(encoding="utf-8") or "{}")
        except (json.JSONDecodeError, OSError, ValueError):
            loaded = {}
        if isinstance(loaded, dict) and isinstance(loaded.get("servers"), list):
            config_servers = [s for s in loaded["servers"] if isinstance(s, dict)]

    try:
        plugin_servers = plugin_store.servers(settings.home)
    except Exception:
        # A broken plugin must not take the Tools page down with it.
        plugin_servers = []
    servers, _skipped = merge_mcp_servers(config_servers, plugin_servers)
    names = [str(s["name"]) for s in servers if s.get("name")]
    config_names = {str(s["name"]) for s in config_servers if s.get("name")}

    mcp = {"configured": mcp_path.exists() or bool(names), "servers": names,
           "live": False, "connected": [], "config_path": str(mcp_path)}
    live = browser_agent.current()
    bridge = getattr(live, "mcp_bridge", None) if live is not None else None
    if bridge is not None:
        bridge_servers = getattr(bridge, "servers", None)
        check = ([str(s["name"]) for s in bridge_servers
                  if isinstance(s, dict) and s.get("name")]
                 if isinstance(bridge_servers, list) and bridge_servers else names)
        connected: list[str] = []
        is_connected = getattr(bridge, "connected", None)
        if callable(is_connected):
            for name in check:
                try:
                    connected_now = is_connected(name)
                except Exception:
                    connected_now = False
                if connected_now:
                    connected.append(name)
        mcp["connected"] = connected
        mcp["live"] = bool(connected)
    return mcp, config_names


def tools_info() -> dict:
    """The agent's available tools + any configured MCP servers — so the Tools
    tab shows CAPABILITIES, not just the artifacts tool calls produced. Reflects
    the live agent's registry when one exists (exact), else builds a display-only
    catalog (no MCP subprocess is spawned just to render the page)."""
    settings = load_settings()
    settings.ensure_home()
    mcp, config_mcp_names = _mcp_status(settings)

    catalog = []
    live = browser_agent.current()
    if live is not None:
        tools = list(live.tools._tools.values())
    else:
        # Display-only: same tools minus MCP (building the real registry would
        # start MCP servers, which we don't want on a 5-second poll).
        from lingxi.memory import Memory
        from lingxi.tools import builtin_tools

        conn = connect(settings.home)
        try:
            # Notion mode: reuse the dashboard's one cached client instead of
            # letting Memory() build a fresh one per poll (issue #20).
            episode_store = None
            if settings.episodic_store == "notion":
                with _notion_lock:
                    episode_store = _get_notion_store()
            mem = Memory(conn, settings, None, episode_store=episode_store)
        except Exception:
            # A misconfigured optional backend (notion/supabase) must not take
            # the dashboard down — drop the memory-admin tools from the
            # display-only catalog instead.
            mem = None
        # Display-only: same built-in factory list as build_registry, without
        # starting MCP subprocesses.
        tools = builtin_tools(conn, settings, mem)
    for t in tools:
        group = getattr(t, "group", "") or _tool_source(t.name, mcp["servers"])
        if str(group).startswith("mcp:"):
            group = "mcp"
        catalog.append({"name": t.name, "description": t.description,
                        "source": group})
    catalog.sort(key=lambda c: (c["source"], c["name"]))
    # The two opt-in tools exist either way; saying so — "off, here is the
    # switch" — is what stops the page from reading as "not implemented".
    from lingxi.tools import browser_tool as browser_tools
    from lingxi.tools.experimental import PLANNED

    switches = {
        "shell": bool(getattr(settings, "shell_tool", False)),
        "browser": bool(getattr(settings, "browser_tool", False)),
        "browser_installed": browser_tools.available(),
        "authoring": bool(getattr(settings, "authoring_tools", False)),
    }
    presets_view = [
        {"key": p.key, "title": p.title, "what": p.what, "needs": p.needs,
         "command": p.command, "args": list(p.args), "homepage": p.homepage,
         "installed": p.key in config_mcp_names}
        for p in presets.PRESETS
    ]
    return {"catalog": catalog, "mcp": mcp, "apple_on": settings.apple_tools,
            "authoring_on": bool(getattr(settings, "authoring_tools", False)),
            "switches": switches,
            "presets": presets_view,
            "planned": PLANNED}   # whiteboard boxes not wired in yet (coming soon)


def mcp_preset_action(payload: dict) -> dict:
    """Install or remove one vetted MCP preset from the Tools page.

    The browser names a preset and an action, nothing else: command, args and
    the mcp.json path come from presets.PRESETS and LINGXI_HOME. Installing a
    preset only writes configuration; no server is started here and the live
    agent is not rebuilt (the next start picks the tools up)."""
    payload = payload if isinstance(payload, dict) else {}
    action = payload.get("action")
    key = payload.get("key")
    if action not in ("install", "remove"):
        return {"ok": False, "restart_required": False,
                "error": f"unknown MCP action {action!r} — use install or remove"}
    preset = presets.find(key) if isinstance(key, str) else None
    if preset is None:
        known = ", ".join(p.key for p in presets.PRESETS)
        return {"ok": False, "restart_required": False,
                "error": f"unknown MCP preset {key!r} — known: {known}"}

    settings = load_settings()
    settings.ensure_home()
    if action == "install":
        ok, message = presets.install(preset.key, settings.home,
                                      force=bool(payload.get("force")))
    else:
        ok, message = presets.remove(preset.key, settings.home)
    out = {"ok": ok, "message": message,
           "restart_required": browser_agent.current() is not None}
    if not ok:
        out["error"] = message
    return out


def run_query(payload: dict) -> dict:
    """A tiny read-only SQL console (the Supabase-editor idea, scoped down).
    Opens state.db in read-only mode so a write can't slip through, and only
    accepts a single SELECT/WITH statement. Caps at 200 rows."""
    sql = (payload.get("sql") or "").strip().rstrip(";").strip()
    if not sql:
        return {"error": "Type a SELECT query."}
    low = sql.lower()
    if not (low.startswith(("select", "with"))):
        return {"error": "Only SELECT (or WITH … SELECT) queries are allowed."}
    if ";" in sql:
        return {"error": "One statement at a time (no semicolons)."}
    import sqlite3

    settings = load_settings()
    settings.ensure_home()
    db = (settings.home / "state.db").resolve()
    try:
        c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        c.row_factory = sqlite3.Row
        cur = c.execute(sql)
        cols = [d[0] for d in cur.description] if cur.description else []
        data = [[str(r[i]) if r[i] is not None else "" for i in range(len(cols))]
                for r in cur.fetchmany(200)]
        c.close()
        return {"columns": cols, "rows": data}
    except sqlite3.Error as exc:
        return {"error": str(exc)}


_whisper = None
_whisper_lock = threading.Lock()


def transcribe_audio(raw: bytes) -> dict:
    """Server-side speech-to-text for the dashboard mic button — the SAME local
    Whisper (`make voice` uses it), so voice works in the browser without any
    cloud. Needs the [voice] extra. Returns {text} or a friendly {error}."""
    if not raw:
        return {"error": "no audio received"}
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return {"error": "voice isn't installed — run: pip install -e '.[voice]'"}
    global _whisper
    import os as _os
    import tempfile

    with _whisper_lock:
        if _whisper is None:
            _whisper = WhisperModel(os.getenv("LINGXI_WHISPER_MODEL", "base"), compute_type="int8")
    # the browser sends WAV (PCM) — Whisper/PyAV decode it reliably (WebM/Opus
    # from MediaRecorder often fails to decode).
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        tmp.write(raw)
    try:
        segments, _ = _whisper.transcribe(tmp.name)
        return {"text": " ".join(s.text for s in segments).strip()}
    except Exception as exc:
        return {"error": f"transcription failed: {exc}"}
    finally:
        try:
            _os.unlink(tmp.name)
        except OSError:
            pass


def _thread_history(conn, sid: str) -> list[dict]:
    """The ONE way to load a thread for the chat dock: role + content + the
    per-turn meta (gate/stats/tools/model) so every card renders in full.
    id '__all__' returns the whole cross-thread timeline (like the Loop tab,
    but as chat). Every history-loading path goes through here so they can't
    drift apart (they used to: 'switch' dropped meta and showed only text)."""
    if sid == "__all__":
        rows = conn.execute(
            "SELECT role, content, meta, created_at FROM chat_log "
            "WHERE session_id NOT LIKE 'side:%' ORDER BY id DESC LIMIT 200"
        ).fetchall()[::-1]
    else:
        rows = conn.execute(
            "SELECT role, content, meta, created_at FROM chat_log WHERE session_id=? ORDER BY id",
            (sid,),
        ).fetchall()
    # An assistant row's content is the model's record, which ends in a
    # "[tools used: ...]" note (lingxi/memory/tool_note.py). People read the
    # reply, so the note comes off here, for the dock and for the front door's
    # GET /v1/conversations/<id> alike; render.js's histItem strips it again.
    return [{"role": r["role"],
             "content": tool_note.strip(r["content"]) if r["role"] == "assistant" else r["content"],
             "meta": json.loads(r["meta"]) if r["meta"] else None,
             "ts": r["created_at"]} for r in rows]


def conversation_list(conn) -> list[dict]:
    """session_list in the shape the front door's GET /v1/conversations
    answers (spec 007 D): id, title, last_at, count. The title is the first
    user message with its whitespace folded, so a multi-line opener reads as
    one line in a list."""
    return [{"id": s["id"], "title": " ".join(s["title"].split()),
             "last_at": s["last_at"], "count": s["messages"]}
            for s in session_list(conn)]


def chat_state() -> dict:
    """What the chat column draws besides the conversation, and nothing else
    (spec 008). The embedded chat reads this instead of /api/data, which
    carries the memory, the traces, the spend and the database: the chat's
    header needs the conversations for History, the current one to restore,
    and the model and pinned models for the picker."""
    settings = load_settings()
    settings.ensure_home()
    conn = connect(settings.home)
    live = browser_agent.current()
    info = settings_info()
    return {"ok": True, "sessions": session_list(conn),
            "current_session": live.session.session_id if live is not None else dash_session(),
            "settings": {k: info.get(k) for k in
                         ("provider", "model", "small_model", "pinned", "disabled_providers")}}


def session_action(payload: dict) -> dict:
    """Chat history control: start a new conversation, switch to a past one, or
    read a conversation's history (read-only, for the live inbox). Sessions live
    in chat_log. "list", "history" and "state" never touch the agent, which is
    why they are also served on GET (the hosted front door's two reads, and
    the embedded chat's header)."""
    action = payload.get("action")
    if action == "state":
        return chat_state()
    if action == "list":
        settings = load_settings()
        settings.ensure_home()
        conn = connect(settings.home)
        live = browser_agent.current()
        return {"ok": True, "conversations": conversation_list(conn),
                "current": live.session.session_id if live is not None else dash_session()}
    if action == "history":
        # read-only view of a conversation — never touches the agent, so the
        # dashboard can poll it live (e.g. to show new Telegram messages arrive).
        settings = load_settings()
        settings.ensure_home()
        conn = connect(settings.home)
        sid = payload.get("id") or "default"
        return {"ok": True, "session_id": sid, "history": _thread_history(conn, sid),
                "telemetry": telemetry.session_snapshot(conn, settings.home, sid)}
    with agent_lock:
        agent = get_agent()
        if action == "new":
            sid = datetime.now().strftime("s-%Y%m%d-%H%M%S")
            agent.session.start_new(sid)
            return {"ok": True, "session_id": sid, "history": [],
                    "telemetry": telemetry.session_snapshot(agent.conn, agent.settings.home, sid)}
        if action == "switch":
            sid = payload.get("id") or "default"
            agent.session.switch(sid)
            # Same meta-rich rows as the read-only "history" action, so a
            # switched thread renders its full turn cards (gate/stats/tools/
            # model) — not just the text. (These two paths used to disagree.)
            return {"ok": True, "session_id": sid, "history": _thread_history(agent.conn, sid),
                    "telemetry": telemetry.session_snapshot(agent.conn, agent.settings.home, sid)}
    return {"error": f"unknown action {action}"}


def _editor_cmd() -> list[str] | None:
    """The user's code editor CLI: $LINGXI_EDITOR, then cursor, then code."""

    custom = os.getenv("LINGXI_EDITOR")
    if custom and shutil.which(custom):
        return [custom]
    for cli in ("cursor", "code"):
        if shutil.which(cli):
            return [cli]
    return None


def reveal_path(rel: str) -> dict:
    """Open a file/folder under LINGXI_HOME — in the user's code editor if one
    is on PATH (cursor/code/$LINGXI_EDITOR), otherwise reveal in Finder.
    Restricted to paths inside LINGXI_HOME."""
    import subprocess
    import sys

    settings = load_settings()
    settings.ensure_home()
    home = settings.home.resolve()
    target = (home / (rel or ".")).resolve()
    if target != home and home not in target.parents:
        return {"error": "path is outside the .lingxi home"}
    if not target.exists():
        return {"error": f"not found: {target}"}

    editor = _editor_cmd()
    if editor and target.is_file() and target.suffix != ".db":  # editors choke on sqlite
        subprocess.run([*editor, str(target)], check=False)
        return {"ok": True, "opened_in": editor[0], "path": str(target)}
    if sys.platform != "darwin":
        return {"error": f"no editor found and reveal is macOS-only — the path is {target}"}
    subprocess.run(
        ["open", "-R", str(target)] if target.is_file() else ["open", str(target)],
        check=False,
    )
    return {"ok": True, "revealed": str(target)}


def memory_action(payload: dict) -> dict:
    """Human CRUD on memory from the dashboard: update/delete facts & episodes,
    rewrite SOUL.md. Writes the same sqlite file the agent uses (busy_timeout
    covers contention); changes are live for the next agent turn."""
    from lingxi.memory.episodic.store import SqliteEpisodeStore
    from lingxi.memory.semantic.store import SqliteFactStore

    settings = load_settings()
    settings.ensure_home()
    action = payload.get("action")
    if action == "save_soul":
        text = (payload.get("content") or "").strip()
        if not text:
            return {"error": "SOUL cannot be empty"}
        (settings.home / "SOUL.md").write_text(text + "\n", encoding="utf-8")
        return {"ok": True}
    if action == "save_skill":
        # Edit any loaded SKILL.md by hand (same file the agent's create_skill
        # writes) — repo skills and home skills alike. Sandboxed to the two
        # skills folders; validates the frontmatter before writing.
        from pathlib import Path

        from lingxi.memory import bundled_skill_dirs
        from lingxi.memory.procedural.loader import _parse_text

        text = (payload.get("content") or "").strip()
        dest = Path(payload.get("path") or "").resolve()
        allowed = [d.resolve() for d in bundled_skill_dirs()] + [(settings.home / "skills").resolve()]
        if dest.name != "SKILL.md" or not any(a in dest.parents for a in allowed):
            return {"error": "can only edit SKILL.md files inside the skills folders"}
        if _parse_text(text, dest) is None:
            return {"error": "invalid SKILL.md — needs a name and description in the frontmatter"}
        dest.write_text(text.rstrip() + "\n", encoding="utf-8")
        return {"ok": True}

    conn = connect(settings.home)
    facts, episodes = SqliteFactStore(conn), SqliteEpisodeStore(conn)
    if action == "delete_episode" and settings.episodic_store == "markdown":
        from lingxi.memory.episodic.markdown_store import MarkdownEpisodeStore

        try:
            ok = MarkdownEpisodeStore().delete(str(payload.get("id", "")))
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": ok} if ok else {"ok": False, "error": "that episode is not in the folder"}
    if action == "delete_episode" and settings.episodic_store == "notion":
        global _notion_episodes
        with _notion_lock:
            ok = _get_notion_store().delete(str(payload.get("id", "")))
            # bust the TTL cache so the next collect() refetches — otherwise a
            # deleted episode would linger on the page for up to 30s
            _notion_episodes = None
        return {"ok": ok}
    try:
        rid = int(payload.get("id", 0))
    except (TypeError, ValueError):
        return {"error": "bad id"}
    if action == "update_fact":
        return {"ok": facts.update(rid, payload.get("content", ""), payload.get("subject") or None)}
    if action == "delete_fact":
        return {"ok": facts.delete(rid)}
    if action == "delete_episode":
        return {"ok": episodes.delete(rid)}
    return {"error": f"unknown action {action}"}




def events_since(cursor):
    """New trace events past `cursor` (a line count in today's trace file).
    Any gateway — browser, CLI, voice, Telegram — appends to this same file,
    so the live diagram lights up for all of them. cursor=None returns just
    the current tail so the browser starts fresh instead of replaying history."""
    settings = load_settings()
    settings.ensure_home()
    path = settings.home / "traces" / (datetime.now().strftime("%Y-%m-%d") + ".jsonl")
    if not path.exists():
        return {"events": [], "cursor": 0}
    try:
        lines = list(iter_trace_lines(path))
    except TraceEncodingError as exc:
        return {"events": [], "cursor": 0, "error": str(exc)}
    if cursor is None or cursor < 0 or cursor > len(lines):
        return {"events": [], "cursor": len(lines)}
    out = []
    for ln in lines[cursor:]:
        try:
            out.append(json.loads(ln))
        except json.JSONDecodeError:
            pass
    return {"events": out, "cursor": len(lines)}


# --- the embedded chat (spec 008) ------------------------------------------
#
# GET /embed/chat serves the chat column alone (static/embed.html) for
# a site you own to put in an iframe. The page posts to the page around it only when
# that page's origin is on this list. Hosted, the gateway sends the list it
# lets frame the page (X-Lingxi-Embed-Origins, set by the gateway alone);
# locally nothing sends it and the default is empty (see EMBED_ORIGINS below)
# three the gateway defaults to (hosted/gateway/config.py -- duplicated, not
# imported: lingxi/ never imports hosted/).
_ORIGIN = re.compile(r"https?://[a-z0-9.-]+(?::[0-9]{1,5})?")

# Which page may frame the chat column. The list used to be the vendor's three
# hosts; this fork talks to no site it does not own, so the default is EMPTY —
# nothing may frame it until someone says what may, in LINGXI_EMBED_ORIGINS
# (space-separated, each a whole origin). An empty tuple is the safe default:
# `embed_origins` returns it and the page posts to nobody.
EMBED_ORIGINS = tuple(
    v for v in os.environ.get("LINGXI_EMBED_ORIGINS", "").split()
    if _ORIGIN.fullmatch(v)
)
EMBED_ORIGINS_HEADER = "X-Lingxi-Embed-Origins"


DASHBOARD_ORIGINS_ENV = "LINGXI_DASHBOARD_ALLOWED_ORIGINS"


def dashboard_allowed_origins(env=None) -> tuple[str, ...]:
    """The explicit non-loopback origins this dashboard process may serve.

    Read once at startup; values are full origins, separated by whitespace or
    commas. Invalid entries fail the bind rather than silently widening or
    weakening the gate. Loopback origins are always accepted and are not read
    from this variable.
    """
    source = os.environ if env is None else env
    raw = source.get(DASHBOARD_ORIGINS_ENV, "")
    origins: list[str] = []
    for item in raw.replace(",", " ").split():
        normalized = request_auth.normalize_origin(item, allow_trailing_slash=True)
        if normalized is None:
            raise ValueError(
                f"{DASHBOARD_ORIGINS_ENV} contains an invalid origin: {item!r}. "
                "Use full origins such as https://assistant.example.com")
        origins.append(normalized)
    return tuple(dict.fromkeys(origins))


def _bind_is_loopback(host: str) -> bool:
    value = (host or "").strip().lower().removeprefix("[").removesuffix("]")
    if value == "localhost":
        return True
    try:
        return ipaddress.ip_address(value.split("%", 1)[0]).is_loopback
    except ValueError:
        return False


def dashboard_startup_origins(host: str, env=None) -> tuple[str, ...]:
    """Allowed extra origins, refusing an unauthenticated off-loopback bind."""
    origins = dashboard_allowed_origins(env)
    if not _bind_is_loopback(host) and not origins:
        raise ValueError(
            f"LINGXI_DASHBOARD_HOST={host} is not loopback; set "
            f"{DASHBOARD_ORIGINS_ENV} to the full origin(s) that will reach it")
    return origins


def _loopback_client(host: str) -> bool:
    """Whether the POST's socket peer is this machine. The MCP preset action
    installs local commands, so it is refused for a remote client even when
    someone deliberately binds the dashboard beyond loopback."""
    try:
        return ipaddress.ip_address((host or "").split("%", 1)[0]).is_loopback
    except ValueError:
        return False


def embed_origins(header: str | None) -> tuple[str, ...]:
    """The header's origins, or the default. Anything that is not exactly an
    origin is dropped: these land in the page and in postMessage's target."""
    given = tuple(v for v in (header or "").split() if _ORIGIN.fullmatch(v))
    return given or EMBED_ORIGINS


# The theme of the page around the frame: the framing page
# adds ?theme=light|dark to the embed address, the gateway carries it to
# /embed/chat, and the page is served with data-theme already on <html>, so
# its first paint is the console's and there is no light flash in a dark
# console. Exactly these two values; anything else is no attribute at all.
EMBED_THEMES = ("light", "dark")


def embed_theme(query: str) -> str | None:
    """The one `theme` in the request's query string, when it is light or dark."""
    from urllib.parse import parse_qs

    given = parse_qs(query).get("theme", [])
    return given[0] if len(given) == 1 and given[0] in EMBED_THEMES else None


def embed_page(header: str | None, theme: str | None = None) -> bytes:
    page = (STATIC / "embed.html").read_text(encoding="utf-8")
    attr = f' data-theme="{theme}"' if theme in EMBED_THEMES else ""
    return (page.replace("@@EMBED_ORIGINS@@", html.escape(" ".join(embed_origins(header))))
                .replace("<html@@THEME@@>", f"<html{attr}>")).encode("utf-8")


# Content types for /static/. .woff2 is here because the dashboard serves its
# own fonts (static/design/fonts.css) instead of fetching them.
STATIC_TYPES = {".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml",
                ".html": "text/html; charset=utf-8", ".woff2": "font/woff2"}


class Handler(BaseHTTPRequestHandler):
    def _reject_request(self, message: str) -> None:
        body = json.dumps({"error": message, "message": message}).encode("utf-8")
        self.send_response(403)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _request_allowed(self, *, require_origin: bool) -> bool:
        """Host/Origin gate for every plain-dashboard request.

        The check runs before route dispatch, so a DNS-rebound page or another
        site cannot even reach a GET reader. An absent Origin is the CLI/script
        case; browsers add Origin to cross-site and same-origin POSTs.
        """
        address = getattr(self.server, "server_address", ("", 0))
        try:
            port = int(address[1])
        except (IndexError, TypeError, ValueError):
            port = 0
        extra = getattr(self.server, "dashboard_allowed_origins", None)
        if extra is None:
            try:
                extra = dashboard_allowed_origins()
            except ValueError:
                extra = ()
        if not request_auth.host_allowed(self.headers, port, extra_origins=extra):
            self._reject_request("This Host is not allowed for the Lingxi dashboard")
            return False
        if require_origin and not request_auth.origin_matches_host(
                self.headers.get("Origin"), self.headers.get("Host"), port,
                extra_origins=extra):
            self._reject_request("This request came from another site")
            return False
        return True

    def _send(self, body: bytes, ctype: str, *, no_cache: bool = False) -> None:
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # The frontend files (app.js/style.css) change as we develop; without
        # this the browser serves a stale cached copy and edits look "missing".
        if no_cache:
            self.send_header("Cache-Control", "no-cache, must-revalidate")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._request_allowed(require_origin=False):
            return
        if self.path == "/api/data":
            self._send(json.dumps(collect(), default=str).encode(), "application/json")
        elif self.path == "/api/memory/health":
            from lingxi.memory.health import health

            settings = load_settings()
            settings.ensure_home()
            health_conn = connect(settings.home)
            try:
                self._send(json.dumps(health(health_conn).as_dict(), default=str).encode(),
                           "application/json")
            finally:
                health_conn.close()
        elif self.path == "/api/session" or self.path.startswith("/api/session?"):
            # The two reads of chat history, for the hosted front door
            # (spec 007 D): ?action=list, and ?action=history&id=<session>.
            # The writes (new, switch) stay POST-only.
            from urllib.parse import parse_qs, urlparse

            q = parse_qs(urlparse(self.path).query)
            action = (q.get("action", [""])[0] or "").strip()
            out = (session_action({"action": action, "id": q.get("id", [""])[0]})
                   if action in ("list", "history", "state")
                   else {"error": "GET /api/session reads only: action=list, history or state"})
            self._send(json.dumps(out, default=str).encode(), "application/json")
        elif self.path == "/api/observability" or self.path.startswith("/api/observability?"):
            # Spec 012: the Observability page's turns, tools, memory, spend
            # and evals, read from this home's traces and ledger only.
            from urllib.parse import parse_qs, urlparse

            window = parse_qs(urlparse(self.path).query).get("window", ["7d"])[0]
            self._send(json.dumps(observability_data(window), default=str).encode(),
                       "application/json")
        elif self.path == "/api/judgment-arena":
            from lingxi.ops import judgment_arena, judgment_cases  # noqa: PLC0415
            self._send(json.dumps({"suites": judgment_cases.suite_list(),
                                   "contestants": judgment_arena.contestants(),
                                   "runs": judgment_arena.load_runs()}).encode(),
                       "application/json")
            return
        elif self.path == "/api/compare/history":
            runs = compare_history.load_runs(load_settings().home)
            self._send(json.dumps(history_response(runs)).encode(), "application/json")
        elif self.path.startswith("/api/memory-arena/stores"):
            # What each configured store holds right now. On demand only —
            # every hosted backend here is a live round trip, and a dashboard
            # that bills you for leaving a tab open is not one to ship.
            from urllib.parse import parse_qs, urlparse

            from lingxi.ops import memory_arena

            try:
                q = parse_qs(urlparse(self.path).query)
                # "see all" asks for ONE store in full. It used to be a link to
                # the Memory page, which only ever renders sqlite — so clicking
                # it under mem0 showed you lingxi's local facts and said nothing.
                only = (q.get("store", [""])[0] or "").strip()
                limit = 500 if only else 8
                # Track and model identify WHICH arena home to read for sqlite,
                # so the cards compare the same seeding rather than putting the
                # live agent's months of real use next to a benchmark run.
                # Same path-safety rule as the race: only a probe set this
                # server offered, never a browser-supplied path.
                from pathlib import Path as _P

                wanted = (q.get("probes", [""])[0] or "").strip()
                hit = next((s for s in memory_arena.probe_sets() if s["id"] == wanted), None)
                fixture = memory_arena.load_fixture(_P(hit["path"])) if hit else None
                track = hit["track"] if hit else (q.get("track", [""])[0] or "").strip()
                model = (q.get("model", [""])[0] or "").strip()
                self._send(json.dumps(memory_arena.store_contents(
                    limit, only, track=track, model=model, fixture=fixture)).encode(),
                    "application/json")
            except Exception as exc:
                self._send(json.dumps([{"store": "?", "error": f"{type(exc).__name__}: {exc}"}]).encode(),
                           "application/json")
        elif self.path.startswith("/api/memory-arena?") or self.path == "/api/memory-arena":
            # The bake-off fixture, so the Arena's Memory tab can show WHAT is
            # being asked before any of it has been run. It lives in evals/,
            # which a wheel does not ship — a pip-installed Lingxi answers with
            # `available: false` instead of 500ing on a file that was never
            # meant to be there.
            from lingxi.ops import memory_arena

            try:
                from pathlib import Path as _P
                from urllib.parse import parse_qs, unquote, urlparse

                wanted = unquote(parse_qs(urlparse(self.path).query).get("probes", [""])[0]).strip()
                sets = memory_arena.probe_sets()
                hit = next((s for s in sets if s["id"] == wanted), None)
                payload = {"available": True, "backends": memory_arena._available_backends(),
                           "sets": sets, "chosen": hit["id"] if hit else "",
                           "models": memory_arena.arena_models(),
                           **memory_arena.load_fixture(_P(hit["path"]) if hit else None)}
                self._send(json.dumps(payload).encode(), "application/json")
            except (OSError, ValueError):
                self._send(json.dumps({"available": False}).encode(), "application/json")
        elif self.path.startswith("/api/models"):
            from urllib.parse import parse_qs, urlparse

            prov = parse_qs(urlparse(self.path).query).get("provider", [None])[0]
            self._send(json.dumps(list_models(prov)).encode(), "application/json")
        elif self.path.startswith("/api/events"):
            from urllib.parse import parse_qs, urlparse

            raw = parse_qs(urlparse(self.path).query).get("cursor", [None])[0]
            cursor = int(raw) if raw and raw.lstrip("-").isdigit() else None
            self._send(json.dumps(events_since(cursor)).encode(), "application/json")
        elif self.path.startswith("/api/reveal"):
            from urllib.parse import parse_qs, unquote, urlparse

            rel = unquote(parse_qs(urlparse(self.path).query).get("path", [""])[0])
            self._send(json.dumps(reveal_path(rel)).encode(), "application/json")
        elif self.path == "/embed/chat" or self.path.startswith("/embed/chat?"):
            from urllib.parse import urlparse

            self._send(embed_page(self.headers.get(EMBED_ORIGINS_HEADER),
                                  embed_theme(urlparse(self.path).query)),
                       "text/html; charset=utf-8", no_cache=True)
        elif self.path.startswith("/static/"):
            self._serve_static(self.path)
        else:
            self._send((STATIC / "index.html").read_bytes(), "text/html; charset=utf-8")

    def _serve_static(self, path: str) -> None:  # the frontend files
        name = path.split("/static/", 1)[1].split("?")[0]
        target = (STATIC / name).resolve()
        if STATIC.resolve() not in target.parents or not target.is_file():
            self.send_response(404)
            self.end_headers()
            return
        ctype = STATIC_TYPES.get(target.suffix, "application/octet-stream")
        self._send(target.read_bytes(), ctype, no_cache=True)

    def _send_json_status(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _serve_workbench(self) -> None:
        """POST /api/workbench — the closed-set workbench RPC (loopback only).
        In daemon mode DaemonHandler's Host/Origin/token gate has already run."""
        from lingxi.ops import workbench_api

        client_ip = self.client_address[0] if self.client_address else ""
        if not _loopback_client(client_ip):
            self._send_json_status(403, {"ok": False, "error": "forbidden",
                                         "message": "Workbench is only available from this computer"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except (TypeError, ValueError):
            length = -1
        if length < 0 or length > workbench_api.MAX_REQUEST_BYTES:
            self._send_json_status(400, {"ok": False, "error": "bad_request",
                                         "message": "Malformed or oversized request body"})
            return
        raw = self.rfile.read(length) if length else b"{}"
        status, payload = workbench_api.handle_body(raw, client_ip=client_ip)
        self._send_json_status(status, payload)

    def do_POST(self):
        if not self._request_allowed(require_origin=True):
            return
        length = int(self.headers.get("Content-Length", 0))
        if self.path == "/api/workbench":
            self._serve_workbench()
            return
        # /api/voice takes a raw audio blob, not JSON — handle it first.
        if self.path == "/api/voice":
            raw = self.rfile.read(length)
            self._send(json.dumps(transcribe_audio(raw)).encode(), "application/json")
            return
        # /api/chat/stream streams harness events (SSE) as the turn runs.
        if self.path == "/api/chat/stream":
            payload = json.loads(self.rfile.read(length) or "{}")
            message = (payload.get("message") or "").strip()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit(kind, ev):
                try:
                    self.wfile.write(_sse_event(kind, ev).encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass  # the browser navigated away mid-stream — fine

            if not message:
                emit("done", {"error": "empty message"})
                return
            try:
                sid = _clean_session_id(payload.get("session_id"))
                if sid:
                    chat_stream(message, emit, session_id=sid)
                else:
                    chat_stream(message, emit)
            except Exception as exc:  # surface as a terminal event, don't 500
                emit("done", {"error": error_text(exc)})
            return
        # /api/compare/stream races several models, emitting each result as it lands.
        if self.path == "/api/compare/stream":
            payload = json.loads(self.rfile.read(length) or "{}")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit(kind, ev):
                try:
                    self.wfile.write(f"data: {json.dumps({'kind': kind, **ev}, default=str)}\n\n".encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            try:
                compare_stream((payload.get("message") or "").strip(), payload.get("models") or [],
                               emit, judge=bool(payload.get("judge")), coding=bool(payload.get("coding")),
                               judge_spec=(payload.get("judge_model") or ""), apple=bool(payload.get("apple")))
            except Exception as exc:
                emit("done", {"error": f"{type(exc).__name__}: {exc}"})
            return
        if self.path == "/api/judgment-arena/key":
            from lingxi.ops import judgment_arena

            payload = json.loads(self.rfile.read(length) or "{}")
            out = judgment_arena.save_key(payload.get("key", ""))
            self._send(json.dumps(out).encode(), "application/json")
            return
        # /api/judgment-arena/stream — the third race: same harness, same cases,
        # same policy, and only WHO makes the judgment changes.
        if self.path == "/api/judgment-arena/stream":
            from lingxi.ops import judgment_arena

            payload = json.loads(self.rfile.read(length) or "{}")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit_judge(kind, ev):
                try:
                    self.wfile.write(
                        f"data: {json.dumps({'kind': kind, **ev}, default=str)}\n\n".encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            try:
                judgment_arena.race((payload.get("suite") or "").strip(),
                                    payload.get("specs") or [], emit_judge)
            except Exception as exc:
                emit_judge("done", {"error": f"{type(exc).__name__}: {exc}"})
            return
        # /api/memory-arena/stream — same shape as the model race above, one dial
        # over: every contestant is the same agent on the same model, and only
        # the semantic store changes.
        if self.path == "/api/memory-arena/clean":
            # Deletes only what a race wrote: the .lingxi-arena homes for this
            # seed and the lingxi-arena-<key> partition. It cannot reach the live
            # store or the `lingxi` partition because it never asks for them by
            # name. Same probe-set validation as the race — a browser-supplied
            # path must never reach the filesystem.
            from pathlib import Path as _P

            from lingxi.ops import memory_arena

            payload = json.loads(self.rfile.read(length) or "{}")
            wanted = (payload.get("probes") or "").strip()
            hit = next((s for s in memory_arena.probe_sets() if s["id"] == wanted), None)
            fixture = memory_arena.load_fixture(_P(hit["path"])) if hit else None
            track = hit["track"] if hit else (payload.get("track") or "")
            try:
                out = memory_arena.clean_stores(
                    track=track, model=(payload.get("model") or "").strip(), fixture=fixture)
            except Exception as exc:
                out = {"error": f"{type(exc).__name__}: {exc}"}
            self._send(json.dumps(out).encode(), "application/json")
            return
        if self.path == "/api/memory-arena/stream":
            payload = json.loads(self.rfile.read(length) or "{}")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit_mem(kind, ev):
                try:
                    self.wfile.write(f"data: {json.dumps({'kind': kind, **ev}, default=str)}\n\n".encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            try:
                # The chosen file must be one this server offered. Echoing a
                # browser-supplied path straight into read_text() would turn a
                # benchmark page into an arbitrary local file reader.
                from pathlib import Path as _P

                from lingxi.ops import memory_arena

                wanted = (payload.get("probes") or "").strip()
                hit = next((s for s in memory_arena.probe_sets() if s["id"] == wanted), None)
                fixture = memory_arena.load_fixture(_P(hit["path"])) if hit else None
                track = hit["track"] if hit else (payload.get("track") or "example")
                memory_arena.run_arena(payload.get("backends") or ["sqlite"],
                                       track, emit_mem, fixture=fixture,
                                       model=(payload.get("model") or "").strip(),
                                       seed_only=bool(payload.get("seed_only")))
            except Exception as exc:
                emit_mem("done", {"error": f"{type(exc).__name__}: {exc}"})
            return
        if self.path == "/api/graph/stream":
            payload = json.loads(self.rfile.read(length) or "{}")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit(kind, ev):
                try:
                    self.wfile.write(f"data: {json.dumps({'kind': kind, **ev}, default=str)}\n\n".encode())
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
            graph_stream(payload, emit)
            return
        if self.path == "/api/models/test":
            from lingxi.ops import model_health

            try:
                payload = json.loads(self.rfile.read(length) or "{}")
            except (UnicodeDecodeError, ValueError):
                self._send_json_status(400, {"ok": False, "error": "bad_request",
                                             "message": "Expected a JSON object body"})
                return
            status, out = model_health.handle_probe(payload)
            self._send_json_status(status, out)
            return
        if self.path == "/api/models/capability":
            from lingxi.ops import catalog

            try:
                payload = json.loads(self.rfile.read(length) or "{}")
            except (UnicodeDecodeError, ValueError):
                self._send_json_status(400, {"ok": False, "error": "bad_request",
                                             "message": "Expected a JSON object body"})
                return
            provider = payload.get("provider")
            model = payload.get("model")
            if not isinstance(provider, str) or not isinstance(model, str) or not model:
                self._send_json_status(400, {"ok": False, "error": "bad_request",
                                             "message": "provider and model are required"})
                return
            try:
                home = load_settings().home
                if payload.get("clear"):
                    catalog.clear_override(home, provider, model)
                else:
                    catalog.save_override(home, provider, model,
                                          payload.get("fields") if isinstance(payload.get("fields"), dict)
                                          else payload)
                profile = catalog.profile_for(provider, model, home=home)
            except (ValueError, OSError) as exc:
                self._send_json_status(400, {"ok": False, "error": "bad_request",
                                             "message": str(exc)})
                return
            self._send(json.dumps({
                "ok": True,
                "profile": {
                    "provider": provider, "model": model,
                    "context_window": profile.context_window,
                    "max_output_tokens": profile.max_output_tokens,
                    "input_modalities": list(profile.input_modalities),
                    "input_media_types": list(profile.input_media_types),
                    "supports_images": profile.supports_images,
                    "tools": profile.tools, "reasoning": profile.reasoning,
                    "sources": profile.field_sources,
                    "observed_at": profile.observed_at,
                },
            }).encode(), "application/json")
            return
        routes = {"/api/chat": None, "/api/memory": memory_action, "/api/settings": apply_settings,
                  "/api/query": run_query, "/api/session": session_action, "/api/pin": pin_action,
                  "/api/connections": None, "/api/connections/test": None,
                  "/api/channels": None,
                  "/api/providers": None,
                  "/api/compare/clear": compare_clear,
                  "/api/compare/regrade": compare_regrade, "/api/compare/delete_run": compare_delete_run,
                  "/api/turn-evals/judge": judge_turn, "/api/schedule": schedule_action,
                  "/api/mcp": mcp_preset_action}
        if self.path not in routes:
            self.send_response(404)
            self.end_headers()
            return
        payload = json.loads(self.rfile.read(length) or "{}")
        try:
            if self.path == "/api/chat":
                message = (payload.get("message") or "").strip()
                out = (chat(message, session_id=payload.get("session_id"),
                            side=bool(payload.get("side")))
                       if message else {"error": "empty message"})
            elif self.path == "/api/schedule":
                out = schedule_action(payload)
            elif self.path == "/api/mcp":
                if _loopback_client(self.client_address[0] if self.client_address else ""):
                    out = mcp_preset_action(payload)
                else:
                    out = {"ok": False, "restart_required": False,
                           "error": "MCP presets can only be changed from this computer"}
            elif self.path == "/api/connections":
                result = apply_integration(payload.get("key", ""), payload.get("values") or {},
                                           tuple(payload.get("clear") or ()), force=bool(payload.get("force")))
                if result.ok and payload.get("key") == "notion":
                    invalidate_notion_cache()
                out = asdict(result)
            elif self.path == "/api/connections/test":
                out = asdict(test_integration(payload.get("key", "")))
            elif self.path == "/api/channels":
                # The channel on/off switch: one boolean, credentials kept.
                out = asdict(apply_channel_disabled(payload.get("channel", ""),
                                                    disabled=bool(payload.get("disabled"))))
            elif self.path == "/api/providers":
                # A payload that only toggles availability goes to the enable/
                # disable path; everything else is the existing provider apply.
                if "disabled" in payload and set(payload) <= {"provider", "disabled"}:
                    out = asdict(apply_provider_disabled(payload.get("provider", ""),
                                                         disabled=bool(payload["disabled"])))
                else:
                    out = asdict(apply_provider(**payload))
            else:
                out = routes[self.path](payload)
        except Exception as exc:  # surface, don't 500 — the browser shows it
            out = {"error": f"{type(exc).__name__}: {exc}"}
        self._send(json.dumps(out, default=str).encode(), "application/json")

    def log_message(self, *args):  # keep the terminal quiet
        pass


LOOPBACK = {"127.0.0.1", "::1", "localhost"}


def bind_host() -> str:
    """Where the dashboard listens. Loopback unless told otherwise.

    A container has to answer on its own address, so this is configurable —
    but the dashboard has no authentication and its SQL console runs
    arbitrary SQL. Leaving loopback therefore prints a warning, and startup
    refuses unless LINGXI_DASHBOARD_ALLOWED_ORIGINS names the exact origins
    that may reach it (normally an authenticating TLS reverse proxy).
    """
    host = os.getenv("LINGXI_DASHBOARD_HOST", "127.0.0.1").strip() or "127.0.0.1"
    if not _bind_is_loopback(host):
        print(f"warning: LINGXI_DASHBOARD_HOST={host} — the dashboard has no "
              f"authentication and its SQL console runs arbitrary SQL. "
              f"Set {DASHBOARD_ORIGINS_ENV} and only do this behind something "
              f"that authenticates.")
    return host


def main() -> None:
    # Port precedence: LINGXI_DASHBOARD_PORT, then the conventional PORT (used by
    # deploy platforms and IDE preview panes), then 7777. If it's taken, walk on.
    base = int(os.getenv("LINGXI_DASHBOARD_PORT") or os.getenv("PORT") or PORT)
    # Resolved once, above the walk: the environment cannot change between
    # iterations, and bind_host() prints the off-loopback security warning. Ten
    # busy ports used to print it ten times, which teaches people to skip it.
    host = bind_host()
    try:
        extra_origins = dashboard_startup_origins(host)
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    from lingxi.config import home_notice
    if notice := home_notice():
        print(notice)
    for port in range(base, base + 10):  # walk past a busy port instead of crashing
        try:
            server = ThreadingHTTPServer((host, port), Handler)
        except OSError:
            print(f"port {port} busy, trying {port + 1}…")
            continue
        server.dashboard_allowed_origins = extra_origins
        # One owner for gateway lifecycle: configuration saves can now stop and
        # restart a bot in-process instead of requiring a dashboard restart.
        from lingxi.daemon.lifecycle import LifecycleCoordinator
        from lingxi.gateway.discord import start_in_background as start_discord
        from lingxi.gateway.supervisor import GatewaySupervisor
        from lingxi.gateway.telegram import start_in_background as start_telegram
        from lingxi.gateway.whatsapp import start_in_background as start_whatsapp
        from lingxi.integrations import (
            INTEGRATIONS,
            register_gateway_reloader,
            register_gateway_status_provider,
        )

        coordinator = LifecycleCoordinator()
        gateway_items = [item for item in INTEGRATIONS if item.reload.value == "gateway"]
        supervisor = GatewaySupervisor(
            {
                "telegram": lambda c=coordinator: start_telegram(coordinator=c),
                "discord": lambda c=coordinator: start_discord(coordinator=c),
                "whatsapp": lambda c=coordinator: start_whatsapp(coordinator=c),
            },
            {item.key: tuple(field.name for field in item.env) for item in gateway_items},
        )
        register_gateway_status_provider(supervisor.status)
        register_gateway_reloader(supervisor.reconcile)
        supervisor.reconcile()
        # Scheduled tasks: the agent's own recurring runs (lingxi/ops/scheduler.py).
        # Same shape as a gateway — one agent on its own worker thread — because a
        # turn is a turn, whether a person or a clock asked for it.
        from lingxi.app import Lingxi
        from lingxi.gateway import push
        from lingxi.gateway.delivery import send as delivery_send
        from lingxi.gateway.runner import GatewayAgentRunner as _Runner
        from lingxi.ops import scheduler as _scheduler

        push.register_all()
        # The Scheduler holds one lease across the entire tick; its runner is
        # not a separate lease owner.
        sched_runner = _Runner(
            Lingxi, session_id="schedule", source="schedule")
        sched_home = load_settings().home

        def _deliver(task, text: str, images, home=sched_home):
            path = _scheduler.write_outbox(home, task, text)
            if not task.deliver:
                # 没有投递目标不是失败：写进 outbox 就是它的全部工作。
                return True, f"saved to {path}（未设投递目标，只写 outbox）"
            ok, note = delivery_send(task.deliver, text, images)
            return ok, f"{note} · saved to {path}"

        # The thread opens its own connection: a SQLite handle belongs to the
        # thread that made it, and this one lives on the main thread.
        scheduler_thread = _scheduler.Scheduler(
            lambda: connect(load_settings().home), sched_runner, _deliver,
            coordinator=coordinator)
        scheduler_thread.start()
        print(f"Lingxi dashboard → http://localhost:{port}  (Ctrl-C to stop)")
        try:
            server.serve_forever()
        finally:
            coordinator.begin_drain()
            coordinator.wait_idle()
            scheduler_thread.stop()
            sched_runner.close()
            supervisor.shutdown()
        return
    raise SystemExit(f"no free port in {base}–{base + 9}")


if __name__ == "__main__":
    main()
