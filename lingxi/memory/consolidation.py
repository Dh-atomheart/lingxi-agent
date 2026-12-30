"""Consolidation — distilling chats into durable memory, but only sometimes.

The whiteboard's diamond: "only consolidate after N new chats". Running a
summarizer after every message is wasteful and noisy; batching N exchanges
gives the summarizer enough context to extract facts worth keeping.

A cheap model reads the unconsolidated chat log and produces:
  - facts   → semantic memory ("Alex prefers morning meetings")
  - episode → episodic memory ("2026-07-10: planned the Acme demo with Alex")

Spec 006: with Lingxi Memory connected, every fact it keeps is also sent there
through `remember`, a callable app.py builds from the MCP connection. This
module never sees the transport, so a fake stands in for it in the evals.

Spec 009 B: when the exchanges saved a research report, the report holds the
findings. Consolidation then keeps at most two facts, about the user or their
decisions, and drops any fact whose subject the report is about.

A fact about the assistant's own operating state is never kept: "User's treg
balance is $0.759 USD (759,000 micro)" was kept on 2026-10-05, and so was a
balance "insufficient to complete YouTube research". Balances, credits,
billing, 402s and 429s, rate limits, tool errors and token counts are
transient, and `is_ops_state` drops them whatever the summariser proposed. A fact
about what memory holds or lacks is dropped the same way (`is_memory_state`).

A turn that answered from memory it read (a recall turn) passes that memory
as `recalled`. The answer repeats it, so the summariser would extract it
again and Lingxi Memory would get a second copy of every finding (2026-10-05:
one "what did we find on Mem0's competitors?" kept five). A proposed fact
whose every name, number and date already appears in what the turn read is
dropped (`restates`). Something new the user says has a name or a number
the memory does not, so it is kept.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Callable
from datetime import date

import anthropic

from lingxi.memory import slot_gate, tool_note
from lingxi.memory.episodic.store import SqliteEpisodeStore
from lingxi.memory.jobs import (
    ConsolidationOutcome,
    claim_job,
    create_job,
    deliver_outbox,
    enqueue_outbox,
    fail_job,
    save_job_result,
)
from lingxi.memory.semantic.store import SqliteFactStore

SUMMARIZER_PROMPT = """\
You distill a personal assistant's recent conversation into long-term memory.

From the exchanges below, extract:
1. durable facts about the user, their people, projects, or preferences —
   only things worth remembering in a month; skip chit-chat and one-offs.
2. research findings the user looked up or decided on: companies, products,
   markets, prices, launches. Each is a fact whose subject is the company,
   product or market it is about.
3. one single-sentence episode summarizing what happened in this conversation.

Never extract the assistant's own operating state: account balances, credits,
billing or spend, rate limits, tool errors or status codes, token counts, or
how the assistant or its tools work. It changes by the hour and says nothing
about the user.

Extract only what the person said. Never extract from the assistant's replies,
and never extract what the assistant's memory holds or lacks, such as "no
address is stored" or "it could not find X". An answer the assistant gave is
not a fact about the person.

Write each fact's content as one sentence that names its subject, so it reads
on its own. Set "company_research" to true when these exchanges are research
about a company or market, and false when they are about the user's own life.

Reply with ONLY this JSON:
{{"facts": [{{"subject": "<who/what>", "content": "<one sentence>"}}], "episode": "<one sentence>", "company_research": false}}

Exchanges:
{log}"""

# Spec 009 B: added to the prompt when these exchanges saved a research
# report. One research turn used to keep 10 to 19 facts that repeated the
# report saved beside them; the report is where findings live.
REPORT_RULE = """
These exchanges saved a research report, so its findings are already kept,
in the report. Do NOT extract facts about the companies, products or markets
it covers. Keep only facts about the user, their people, or a decision they
made, at most {cap}, and set "company_research" to false.
The report:
{report}"""

# Added to the prompt when the turn answered from memory it read. The
# deterministic `restates` check below is what guarantees the drop; this only
# saves the summariser proposing what would be dropped.
RECALL_RULE = """
These exchanges answered from memory that is already kept, quoted below. Do NOT
extract a fact it already holds, even reworded. Keep only what is new: what
the user said, decided or asked to note.
Memory read this turn:
{recalled}"""

# How much of the recalled memory goes into the prompt. The `restates` check
# reads all of it.
RECALL_PROMPT_CHARS = 6000

# The most loose facts a report turn keeps (spec 009 B), whatever the model
# proposed.
REPORT_TURN_MAX_FACTS = 2


# Spec 006: the Lingxi Memory project company research is remembered in. The
# one place the name lives; everything else is remembered in scope "global".
COMPANY_PROJECT = "Company brain"

log = logging.getLogger(__name__)

# remember(body, scope) stores one fact in Lingxi Memory and returns its id
# there (None if the server named none). It raises when the send failed.
Remember = Callable[[str, str], "str | None"]


def consolidate_if_due(
    conn,
    client: anthropic.Anthropic,
    small_model: str,
    every_n: int,
    facts: SqliteFactStore,
    episodes: SqliteEpisodeStore,
    remember: Remember | None = None,
    report: str = "",
    recalled: str = "",
) -> int:
    """Backward-compatible count. Use `run_consolidation` for the outcome."""
    outcome = run_consolidation(conn, client, small_model, every_n, facts, episodes,
                                remember, report, recalled)
    return len(outcome.facts)


def _paused(rows) -> bool:
    """Whether Lingxi Memory's capture was paused for any turn in the batch.
    The turn's state is in its assistant row's meta (spec 021 amendment E1)."""
    for row in rows:
        try:
            meta = json.loads(row["meta"] or "{}")
        except (TypeError, ValueError):
            continue
        if isinstance(meta, dict) and meta.get("capture") == "paused":
            return True
    return False


def _meta(row) -> dict:
    try:
        value = json.loads(row["meta"] or "{}")
    except (TypeError, ValueError, KeyError):
        return {}
    return value if isinstance(value, dict) else {}


def _capture_state(row) -> tuple[str, str]:
    meta = _meta(row)
    return str(meta.get("capture_owner") or ""), str(meta.get("capture_state") or "")


def _inherit_capture(rows) -> list[dict]:
    """Old user rows had no meta; inherit from their following assistant row."""
    out = [dict(row) for row in rows]
    for index, row in enumerate(out):
        if row.get("role") != "user" or _capture_state(row)[0]:
            continue
        if index + 1 < len(out) and out[index + 1].get("role") == "assistant":
            meta = _meta(out[index + 1])
            if meta.get("capture_owner"):
                row["meta"] = json.dumps({
                    key: meta[key] for key in ("capture", "capture_owner", "capture_state")
                    if key in meta
                })
    return out


def _needs_remote(row, *, legacy_policy: bool) -> bool:
    """Whether this turn's facts need the local fallback send.

    Explicit ownership wins. Old rows predate ownership and keep the previous
    semantics: only a paused capture fell back under plugin mode.
    """
    owner, state = _capture_state(row)
    if owner == "plugin":
        return state == "failed"
    if owner == "agent":
        return True
    return (str(_meta(row).get("capture") or "") == "paused") if legacy_policy else True


def run_consolidation(
    conn,
    client: anthropic.Anthropic,
    small_model: str,
    every_n: int,
    facts: SqliteFactStore,
    episodes: SqliteEpisodeStore,
    remember: Remember | None = None,
    report: str = "",
    recalled: str = "",
    send_if_paused: Remember | None = None,
    now: float | None = None,
) -> ConsolidationOutcome:
    """Run one durable consolidation and return a tagged outcome.

    A model failure is recorded on the job and scheduled with bounded backoff.
    A successful model answer is saved before local effects, so retrying after
    a crash does not pay for or apply a second model call. Local SQLite facts,
    episode, chat closure and outbox intents commit in one transaction.
    """
    raw_rows = conn.execute(
        "SELECT id, role, content, meta FROM chat_log WHERE consolidated = 0 ORDER BY id"
    ).fetchall()
    all_rows = _inherit_capture(raw_rows)
    paused = send_if_paused is not None and _paused(all_rows)
    due_batch = len(all_rows) >= every_n * 2 or paused
    retry_remote = remember or send_if_paused
    effective = retry_remote if paused else remember

    open_job = _open_job(conn)
    if open_job is not None:
        job = claim_job(conn, open_job["id"], now=now)
        if job is None:
            refreshed = _job(conn, open_job["id"])
            delivery_remember = retry_remote if (refreshed and refreshed["status"] != "running") else None
            deliver_memory_outbox(conn, facts, episodes, delivery_remember, now)
            return ConsolidationOutcome(
                status="deferred", job_id=open_job["id"],
                error_kind=str((refreshed or {}).get("error_kind") or "in_progress"),
                error=str((refreshed or {}).get("error_text") or "another worker is running it"),
                next_attempt_at=(refreshed or {}).get("next_attempt_at"),
            )
        _enqueue_legacy(conn, facts, retry_remote, now)
        return _continue_job(conn, job, client, small_model, facts, episodes,
                             effective, retry_remote, now)
    if not due_batch:
        # Remote work already recorded is independent of the next model batch.
        deliver_memory_outbox(conn, facts, episodes, retry_remote, now)
        return ConsolidationOutcome(status="not_due")

    pending_capture = [r for r in all_rows
                       if _capture_state(r) == ("plugin", "pending")]
    ready = [r for r in all_rows if _capture_state(r) != ("plugin", "pending")]
    if not ready:
        return ConsolidationOutcome(
            status="deferred", error_kind="capture_pending",
            error="plugin capture has not finished for these turns",
            capture_pending=len(pending_capture),
        )
    legacy_policy = send_if_paused is not None
    remote_rows = [r for r in ready if _needs_remote(r, legacy_policy=legacy_policy)]
    # Never put captured and fallback rows in one model batch: facts are not
    # attributed to turns, so sending the batch would duplicate captured facts.
    rows = remote_rows or ready
    effective = (remember or send_if_paused) if remote_rows else None
    chat_ids = [int(r["id"]) for r in rows]
    prompt_hash = hashlib.sha256(
        "\n".join(f"{r['id']}:{r['role']}:{r['content']}" for r in rows).encode("utf-8")
    ).hexdigest()
    remote_replay, remote_ambiguous = _remember_capabilities(effective)
    request = {
        "report": report,
        "recalled": recalled,
        "remote": bool(remote_rows) and effective is not None,
        "remote_replayable": remote_replay,
        "remote_ambiguous": remote_ambiguous,
    }
    # Serialize creation with other processes. The unique key also protects the
    # insert, but without this lock two workers could key overlapping batches
    # from different snapshots and both claim one.
    conn.execute("BEGIN IMMEDIATE")
    try:
        if _open_job(conn) is not None:
            conn.rollback()
            return run_consolidation(
                conn, client, small_model, every_n, facts, episodes, remember,
                report, recalled, send_if_paused, now)
        job_id = create_job(conn, chat_ids, source="consolidation", prompt_hash=prompt_hash,
                            request=request, now=now)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    job = claim_job(conn, job_id, now=now)
    if job is None:
        stored = _job(conn, job_id)
        if stored and stored["status"] == "dead":
            return ConsolidationOutcome(
                status="failed", job_id=job_id, error_kind=stored["error_kind"] or "dead",
                error=stored["error_text"] or "consolidation stopped after repeated failures")
        return ConsolidationOutcome(status="deferred", job_id=job_id, error_kind="in_progress")
    _enqueue_legacy(conn, facts, retry_remote, now)
    return _continue_job(conn, job, client, small_model, facts, episodes,
                         effective, retry_remote, now)


def _job(conn, job_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM memory_jobs WHERE id=?", (job_id,)).fetchone()
    return dict(row) if row else None


def _open_job(conn) -> dict | None:
    row = conn.execute(
        "SELECT * FROM memory_jobs WHERE status IN ('queued','retry','running') "
        "ORDER BY created_at, id LIMIT 1"
    ).fetchone()
    return dict(row) if row else None


def _remember_capabilities(fn) -> tuple[bool, bool]:
    if fn is None:
        return False, False
    return bool(getattr(fn, "supports_idempotency", False)), bool(
        getattr(fn, "ambiguous_failures", False))


def _backend_name(store, default: str) -> str:
    return str(getattr(store, "backend_name", default))


def _enqueue_legacy(conn, facts, remember, now) -> None:
    """Put old synced=0 rows on the same durable delivery path.

    They may already have reached the server before a crash, so without a
    proven replay key their first ambiguous failure becomes in_doubt. The
    facts.synced column is cleared only by a successful outbox acknowledgement.
    """
    if remember is None or not isinstance(facts, SqliteFactStore):
        return
    replay, ambiguous = _remember_capabilities(remember)
    with conn:
        legacy = conn.execute(
            "SELECT id, content, scope FROM facts "
            "WHERE synced=0 AND op_id IS NULL ORDER BY id"
        ).fetchall()
        for fact in legacy:
            enqueue_outbox(
                conn, op_id=f"legacy-fact-{fact['id']}", target="lingxi_memory",
                kind="legacy_fact",
                payload={"body": fact["content"], "scope": fact["scope"],
                         "fact_id": int(fact["id"])},
                replayable=replay, ambiguous=ambiguous,
                key=f"legacy-fact-{fact['id']}", now=now,
            )


def _continue_job(
    conn, job: dict, client, small_model: str, facts, episodes,
    effective_remember, retry_remote, now,
) -> ConsolidationOutcome:
    job_id = str(job["id"])
    token = str(job["_token"])
    request = json.loads(job.get("request_json") or "{}")
    result = None
    raw_output = job.get("raw_output")
    if job.get("result_json"):
        result = json.loads(job["result_json"])
    else:
        chat_ids = json.loads(job["chat_ids"])
        marks = ",".join("?" * len(chat_ids))
        rows = conn.execute(
            f"SELECT id, role, content, meta FROM chat_log WHERE id IN ({marks}) ORDER BY id",
            chat_ids,
        ).fetchall()
        log_text = "\n".join(f"{r['role']}: {tool_note.clip(r['content'])}" for r in rows)
        report = "\n\n".join(
            p for p in (request.get("report", ""), *_saved_reports(rows)) if p
        )
        recalled = str(request.get("recalled") or "")
        prompt = SUMMARIZER_PROMPT.format(log=log_text)
        if report:
            prompt += REPORT_RULE.format(cap=REPORT_TURN_MAX_FACTS, report=report)
        if recalled:
            prompt += RECALL_RULE.format(recalled=recalled[:RECALL_PROMPT_CHARS])
        try:
            response = client.messages.create(
                model=small_model,
                max_tokens=4096,
                messages=[{"role": "user", "content": prompt}],
            )
            raw_output = "".join(
                b.text for b in response.content if getattr(b, "type", "") == "text")
            result = _distilled_result(raw_output, report, recalled, facts, episodes)
        except Exception as exc:
            kind = "invalid_output" if isinstance(exc, (ValueError, TypeError)) else "model_error"
            next_attempt = fail_job(
                conn, job_id, token, kind=kind, error=str(exc),
                raw_output=raw_output, now=now)
            deliver_memory_outbox(conn, facts, episodes, retry_remote, now)
            return ConsolidationOutcome(
                status="failed", job_id=job_id, error_kind=kind, error=str(exc)[:500],
                next_attempt_at=next_attempt,
            )
        if not save_job_result(conn, job_id, token, raw_output or "", result, now=now):
            return ConsolidationOutcome(
                status="deferred", job_id=job_id, error_kind="lost_claim",
                error="another worker took over the job",
            )
    return _apply_result(conn, job, token, result, facts, episodes,
                         effective_remember, retry_remote, now)


def _distilled_result(raw: str, report: str, recalled: str, facts, episodes) -> dict:
    if not raw or "{" not in raw or "}" not in raw:
        raise ValueError("summarizer returned no JSON object")
    distilled = json.loads(raw[raw.index("{") : raw.rindex("}") + 1])
    if not isinstance(distilled, dict):
        raise TypeError("summarizer returned a non-object JSON value")
    proposed = [f for f in distilled.get("facts", []) if isinstance(f, dict)
                and f.get("subject") and f.get("content")]
    proposed = [f for f in proposed if not is_ops_state(f) and not is_memory_state(f)]
    if report:
        proposed = [f for f in proposed if not _about_report(f, report)]
    if recalled:
        proposed = [f for f in proposed if not restates(f, recalled)]
    kept = slot_gate.keep(proposed)
    research = str(distilled.get("company_research")).lower() == "true"
    if report:
        kept, research = kept[:REPORT_TURN_MAX_FACTS], False
    project = COMPANY_PROJECT if research else None
    scope = f"project:{project}" if project else "global"
    return {
        "facts": [{"subject": f["subject"], "content": f["content"],
                   "project": project, "scope": scope} for f in kept],
        "episode": str(distilled.get("episode") or ""),
        "happened_at": date.today().isoformat(),
        "semantic_backend": _backend_name(facts, "sqlite"),
        "episode_backend": _backend_name(episodes, "sqlite"),
    }


def _apply_result(conn, job, token, result, facts, episodes,
                  remember, retry_remote, now) -> ConsolidationOutcome:
    job_id = str(job["id"])
    request = json.loads(job.get("request_json") or "{}")
    facts_out = result.get("facts", [])
    local_facts = isinstance(facts, SqliteFactStore)
    remote = bool(request.get("remote"))
    fact_records = []
    conn.execute("BEGIN IMMEDIATE")
    try:
        current = conn.execute(
            "SELECT status, claim_token FROM memory_jobs WHERE id=?", (job_id,)
        ).fetchone()
        if (current is None or current["status"] != "running"
                or current["claim_token"] != token):
            conn.rollback()
            return ConsolidationOutcome(
                status="deferred", job_id=job_id, error_kind="lost_claim",
                error="another worker took over the job",
            )
        for n, fact in enumerate(facts_out):
            op_base = f"{job_id}:{n}"
            local_fact_id = None
            if local_facts:
                local_fact_id = facts.add_idempotent(
                    fact["subject"], fact["content"], "consolidation", op_base,
                    scope=fact["scope"], synced=not remote, commit=False)
            else:
                enqueue_outbox(
                    conn, op_id=op_base + ":semantic",
                    target="semantic:" + _backend_name(facts, "sqlite"),
                    kind="fact", payload={**fact, "source": "consolidation"},
                    replayable=bool(getattr(facts, "replayable_add", False)),
                    ambiguous=bool(getattr(facts, "ambiguous_add_failure", True)),
                    key=f"{job_id}:fact:{n}", now=now,
                )
            if remote:
                enqueue_outbox(
                    conn, op_id=op_base + ":lingxi", target="lingxi_memory", kind="fact",
                    payload={"body": fact["content"], "scope": fact["scope"], "index": n,
                             "fact_id": local_fact_id},
                    replayable=bool(request.get("remote_replayable")),
                    ambiguous=bool(request.get("remote_ambiguous")),
                    key=f"{job_id}:memory:{n}", now=now,
                )
            fact_records.append({"subject": fact["subject"], "content": fact["content"],
                                 "project": fact.get("project")})
        episode = result.get("episode") or ""
        if episode:
            if isinstance(episodes, SqliteEpisodeStore):
                episodes.add(episode, result["happened_at"], commit=False)
            else:
                enqueue_outbox(
                    conn, op_id=f"{job_id}:episode",
                    target="episode:" + _backend_name(episodes, "sqlite"),
                    kind="episode",
                    payload={"summary": episode, "happened_at": result["happened_at"]},
                    replayable=bool(getattr(episodes, "replayable_add", False)),
                    ambiguous=bool(getattr(episodes, "ambiguous_add_failure", True)),
                    key=f"{job_id}:episode", now=now,
                )
        chat_ids = json.loads(job["chat_ids"])
        marks = ",".join("?" * len(chat_ids))
        conn.execute(
            f"UPDATE chat_log SET consolidated=1 WHERE id IN ({marks})", chat_ids)
        conn.execute(
            "UPDATE memory_jobs SET status='done', error_kind='', error_text='', "
            "next_attempt_at=NULL, lease_until=NULL, claim_token='', completed_at=?, "
            "updated_at=? WHERE id=? AND status='running' AND claim_token=?",
            (utc_text(now), utc_text(now), job_id, token),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    deliver_memory_outbox(conn, facts, episodes, retry_remote, now)
    outcomes = [
        {"subject": f["subject"], "content": f["content"], "project": f["project"],
         "memory_id": None, "sent": None}
        for f in fact_records
    ]
    if remote:
        marks = ",".join("?" * len(fact_records))
        for n, record in enumerate(outcomes):
            row = conn.execute(
                "SELECT status, remote_id FROM memory_outbox WHERE op_id=?",
                (f"{job_id}:{n}:lingxi",),
            ).fetchone()
            record["sent"] = bool(row and row["status"] == "sent")
            record["memory_id"] = row["remote_id"] if row and record["sent"] else None
    deliveries = conn.execute(
        "SELECT status, error_kind, error_text, next_attempt_at FROM memory_outbox "
        "WHERE op_id LIKE ? ORDER BY rowid", (f"{job_id}:%",)
    ).fetchall()
    by_status = {str(row["status"]) for row in deliveries}
    if "in_doubt" in by_status:
        status = "in_doubt"
    elif by_status & {"pending", "retry", "sending"}:
        status = "deferred"
    elif "dead" in by_status:
        status = "failed"
    else:
        status = "completed" if fact_records or episode else "no_facts"
    pending = [r for r in deliveries if r["status"] in ("pending", "retry", "sending")]
    error_row = (pending or deliveries or [None])[0]
    return ConsolidationOutcome(
        status=status, job_id=job_id, facts=outcomes,
        error_kind=str(error_row["error_kind"] or "") if error_row else "",
        error=str(error_row["error_text"] or "") if error_row else "",
        next_attempt_at=error_row["next_attempt_at"] if error_row else None,
    )


def utc_text(now) -> str:
    from lingxi.memory.jobs import utc

    return utc(now)


def deliver_memory_outbox(conn, facts, episodes, remember, now=None) -> list[dict]:
    """Deliver every ready memory intent for the active stores."""
    senders = {}
    if remember is not None:
        def send_remember(payload, row):
            if getattr(remember, "supports_idempotency", False):
                return remember(payload["body"], payload["scope"],
                                idempotency_key=row["idempotency_key"])
            return remember(payload["body"], payload["scope"])
        senders["lingxi_memory"] = send_remember
    semantic_target = "semantic:" + _backend_name(facts, "sqlite")
    if facts is not None and not isinstance(facts, SqliteFactStore):
        def send_fact(payload, row):
            if getattr(facts, "replayable_add", False) and hasattr(facts, "add_idempotent"):
                return facts.add_idempotent(
                    payload["subject"], payload["content"], payload.get("source", "consolidation"),
                    row["idempotency_key"], scope=payload.get("scope", "global"))
            facts.add(payload["subject"], payload["content"], source=payload.get("source", "consolidation"))
            return None
        senders[semantic_target] = send_fact
    episode_target = "episode:" + _backend_name(episodes, "sqlite")
    if episodes is not None and not isinstance(episodes, SqliteEpisodeStore):
        def send_episode(payload, row):
            del row
            episodes.add(payload["summary"], payload["happened_at"])
        senders[episode_target] = send_episode
    # A backend switch must not leave an old projection pending forever while
    # this process can only deliver to the new backend. Park those intents as
    # visible in-doubt; switching back does not silently replay them either.
    active = set(senders)
    for row in conn.execute(
            "SELECT op_id, target FROM memory_outbox "
            "WHERE status IN ('pending','retry') "
            "AND (target LIKE 'semantic:%' OR target LIKE 'episode:%')").fetchall():
        if row["target"] in active:
            continue
        conn.execute(
            "UPDATE memory_outbox SET status='in_doubt', error_kind='backend_changed', "
            "error_text=?, next_attempt_at=NULL, updated_at=? "
            "WHERE op_id=? AND status IN ('pending','retry')",
            ("the memory backend changed before this write was delivered",
             utc_text(now), row["op_id"]))
    conn.commit()
    return deliver_outbox(conn, senders, now=now)


def kept_if_due(
    conn,
    client: anthropic.Anthropic,
    small_model: str,
    every_n: int,
    facts: SqliteFactStore,
    episodes: SqliteEpisodeStore,
    remember: Remember | None = None,
    report: str = "",
    recalled: str = "",
    send_if_paused: Remember | None = None,
) -> list[dict]:
    """Compatibility wrapper: returns the facts from a tagged run."""
    return run_consolidation(conn, client, small_model, every_n, facts, episodes,
                             remember, report, recalled, send_if_paused).facts


def _saved_reports(rows) -> list[str]:
    """The title and summary of each report these rows saved (spec 007 C keeps
    them in the assistant row's meta), one text per report."""
    found = []
    for row in rows:
        try:
            saved = (json.loads(row["meta"] or "null") or {}).get("report")
        except (ValueError, TypeError, AttributeError):
            continue
        if isinstance(saved, dict) and saved.get("title"):
            found.append("\n".join([f"# {saved['title']}",
                                     *(f"- {b}" for b in saved.get("summary") or [])]))
    return found


def _about_report(fact: dict, report: str) -> bool:
    """A fact whose subject the report names is a finding, and the report
    already holds it: "Mem0" in a report on mem0's competitors."""
    subject = " ".join(str(fact.get("subject", "")).split())
    if len(subject) < 2:
        return False
    whole_word = r"(?<!\w)" + re.escape(subject) + r"(?!\w)"
    return re.search(whole_word, " ".join(report.split()), re.IGNORECASE) is not None


def _words(text: str) -> set[str]:
    """The words of a text, lowercased, as `restates` compares them: "$10M,"
    is "10m", "Mem0's" is "mem0", and a date like 2026-10-05 stays one word,
    so it never matches a bare 2026. A tool's answer is often JSON, so its
    escaped line breaks and apostrophes are read as the characters they are."""
    text = re.sub(r"\\[nrt]", " ", text).replace("\\u2019", "'").replace("\u2019", "'")
    found = set()
    for word in re.findall(r"[\w$'.,%-]+", text):
        word = word.strip("'.,-").lstrip("$").lower()
        word = word.removesuffix("'s")
        if word:
            found.add(word)
    return found


def restates(fact: dict, recalled: str) -> bool:
    """True when the fact only repeats memory the turn read: it has a number
    or a date, and every name, number and date in it (each word with a
    capital letter or a digit) is already in `recalled`.

    "Zep raised a $2.3M pre-seed round on 2023-12-27." restates a report that
    has Zep, $2.3M and 2023-12-27. "Zep raised again in 2026" does not: 2026
    is new. A fact with no number is never dropped here, however familiar its
    names ("the maintainer decided to price below Mem0" names two things memory already
    knows), so something new the user says is never lost; RECALL_RULE asks
    the summariser to leave those out instead."""
    content = str(fact.get("content", "")).replace("\u2019", "'")
    key = _words(" ".join(w for w in content.split()
                          if any(c.isupper() or c.isdigit() for c in w)))
    has_number = any(w[0].isdigit() for w in key)   # "10m", "2023-12-27"; not "mem0"
    return has_number and key <= _words(recalled)


# The assistant's own operating state, in a proposed fact. Each pattern is
# narrow on purpose: "work-life balance" and "pays by credit card" are about
# the person and are kept; "balance" counts only beside money or an account.
_MONEYISH = re.compile(r"\$|\busd\b|\bcredits?\b|\bmicro\b|\baccount\b|\bwallet\b|"
                       r"\btop(?:ped)?[- ]?up\b|\binsufficient\b|\btreg\b|\bapi\b", re.IGNORECASE)
_OPS_STATE = re.compile(
    r"\binsufficient\b|"
    r"\b(?:out of|no|remaining|left in)\s+(?:\w+\s+)?credits?\b|\bcredits?\s+(?:left|remaining|balance)\b|"
    r"\d[\d,.]*\s*micro(?:-?usd)?\b|"
    r"\b(?:http|status(?: code)?|error(?: code)?)\s*[45]\d\d\b|"
    r"\b(?:returned|got|hit|with|at)\s+(?:an?\s+)?(?:http\s+)?(?:402|429)\b|"
    r"\brate[- ]limit|\btoo many requests\b|\bquota (?:exceeded|hit|reached|used)\b|"
    r"\b\d[\d,.]*\s*k?\s*(?:input |output |prompt |completion )?tokens\b|"
    r"\b(?:timed out|returned an error|failed with|tool error)\b|"
    r"\b(?:billing|billed|charged|spend|spent)\b.*\b(?:treg|api|platform|lingxi|per call|account)\b|"
    r"\b(?:treg|api|platform|lingxi)\b.*\b(?:billing|billed|charged)\b|"
    r"\b(?:system prompt|context window|tool calls?)\b",
    re.IGNORECASE)


def is_ops_state(fact: dict) -> bool:
    """True when a proposed fact is about the assistant's own operating state
    (a balance, credits, billing, a 402 or 429, a rate limit, a tool error, a
    token count, how the harness works) rather than about the user. Such a
    fact is stale within the hour, so it is never kept."""
    text = f"{fact.get('subject', '')} {fact.get('content', '')}"
    if re.search(r"\bbalance\b", text, re.IGNORECASE) and _MONEYISH.search(text):
        return True
    return _OPS_STATE.search(text) is not None


# Spec 018: what memory holds or lacks is the assistant's own knowledge state, the
# same kind of sentence as a balance or an error. 2026-10-07: asked for the
# company's address, the agent said it had none, and the summariser kept "The user
# does not have the company's business address stored in memory ...". Each pattern
# needs the word memory beside the storing verb, so "the user has no passport" and "the user
# keeps passwords in a notes app" are about the person and stay.
_MEMORY_STATE = re.compile(
    r"\b(?:stored|saved|recorded|kept|held|found|listed)\s+in\s+(?:the\s+)?(?:lingxi\s+)?memory\b|"
    r"\b(?:find|locate|located)\b.*\bin\s+(?:the\s+)?(?:lingxi\s+)?memory\b|"
    r"\bno\s+(?:record|trace|mention)\s+of\b.*\bmemory\b|"
    r"\bmemory\b.*\bno\s+(?:record|trace|mention)\s+of\b|"
    r"\b(?:lingxi\s+)?memory\s+(?:has|holds|contains|lacks)\s+(?:no|nothing)\b",
    re.IGNORECASE)


def is_memory_state(fact: dict) -> bool:
    """True when a proposed fact only describes what memory holds or lacks, such
    as "no address is stored in memory". The assistant said it, not the person,
    and it is stale as soon as the thing is saved."""
    text = f"{fact.get('subject', '')} {fact.get('content', '')}"
    return _MEMORY_STATE.search(text) is not None
