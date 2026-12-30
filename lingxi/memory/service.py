"""Memory writes through the active stores, never a hidden SQLite shadow.

The tool layer talks to this service. A save owns one operation id from the
moment it is accepted. Local SQLite writes and the remote intent commit in the
same transaction; a remote failure therefore cannot make the note disappear.
Hosted semantic stores use the same outbox with their declared capabilities.
"""

from __future__ import annotations

from dataclasses import dataclass

from lingxi.memory import jobs
from lingxi.memory.consolidation import deliver_memory_outbox
from lingxi.memory.semantic.store import SqliteFactStore

SCOPE = "global"


@dataclass
class SavedFact:
    reply: str
    fact_id: str | None = None
    memory_id: str | None = None
    status: str = "saved"


def _backend(facts) -> str:
    return str(getattr(facts, "backend_name", "sqlite"))


def _reply(state: str, error: str, memory_id: str | None) -> str:
    if state == "sent":
        suffix = f" (id {memory_id})" if memory_id else ""
        return f"Saved here and in Lingxi Memory{suffix}."
    if state == "in_doubt":
        return ("Saved here. Lingxi Memory may have received it, so it will not be "
                "resent automatically; check memory status.")
    if state == "dead":
        return ("Saved here, but delivery to Lingxi Memory stopped after repeated failures; "
                "check memory status.")
    if "credit_limit_reached" in error or "Out of credits" in error:
        return ("Saved here. Your Lingxi Memory credits for this month are used up, so it is "
                "sent the next time you talk to Lingxi after they refresh.")
    reason = (error.strip().splitlines() or ["the send failed"])[0][:80]
    return f"Saved here. Lingxi Memory did not take it ({reason}); it is sent again later."


def save_fact(memory, subject: str, content: str, *, source: str = "user",
              op_id: str | None = None, now: float | None = None) -> SavedFact:
    """Commit one user-requested fact to the active backend and remote mirror."""
    conn = memory.conn
    facts = memory.facts
    episodes = getattr(memory, "episodes", None)
    remember = getattr(memory, "remember", None)
    operation = op_id or jobs.new_id("memop")
    replayable = bool(getattr(facts, "replayable_add", isinstance(facts, SqliteFactStore)))
    ambiguous = bool(getattr(facts, "ambiguous_add_failure", not isinstance(facts, SqliteFactStore)))
    remote_replay = bool(getattr(remember, "supports_idempotency", False))
    remote_ambiguous = bool(getattr(remember, "ambiguous_failures", False))
    backend = _backend(facts)
    fact_id: str | None = None
    has_remote = remember is not None
    with conn:
        if isinstance(facts, SqliteFactStore):
            found = facts.add_idempotent(subject, content, source, operation,
                                         scope=SCOPE, synced=not has_remote, commit=False)
            fact_id = str(found)
        else:
            jobs.enqueue_outbox(
                conn, op_id=operation + ":semantic", target=f"semantic:{backend}",
                kind="fact",
                payload={"subject": subject, "content": content, "source": source,
                         "scope": SCOPE, "project": None},
                replayable=replayable, ambiguous=ambiguous,
                key=operation, now=now,
            )
        if remember is not None:
            jobs.enqueue_outbox(
                conn, op_id=operation + ":lingxi", target="lingxi_memory", kind="fact",
                payload={"body": content, "scope": SCOPE, "fact_id": fact_id},
                replayable=remote_replay, ambiguous=remote_ambiguous,
                key=operation, now=now,
            )
    deliver_memory_outbox(conn, facts, episodes, remember, now)
    if not isinstance(facts, SqliteFactStore):
        semantic = jobs.outbox_by_op(conn, operation + ":semantic")
        if semantic is not None:
            if semantic["status"] == "sent":
                fact_id = str(semantic["remote_id"] or "")
            elif semantic["status"] in ("in_doubt", "dead"):
                return SavedFact(
                    reply=(f"Saved to the {backend} queue, but its delivery is "
                           f"{semantic['status'].replace('_', ' ')}; check memory status."),
                    fact_id=None, status=semantic["status"],
                )
            elif semantic["status"] != "sent":
                return SavedFact(
                    reply=(f"Saved to the local queue for {backend}; delivery is waiting. "
                           "Check memory status."),
                    fact_id=None, status="queued",
                )
    remote = jobs.outbox_by_op(conn, operation + ":lingxi") if remember is not None else None
    if remote is None:
        if isinstance(facts, SqliteFactStore):
            return SavedFact("Saved here. Lingxi Memory is not connected.", fact_id=fact_id)
        return SavedFact(f"Saved to {backend}. Lingxi Memory is not connected.", fact_id=fact_id)
    memory_id = remote.get("remote_id")
    if remote["status"] == "sent":
        if isinstance(facts, SqliteFactStore):
            reply = _reply("sent", "", memory_id)
        else:
            suffix = f" and in Lingxi Memory (id {memory_id})" if memory_id else " and in Lingxi Memory"
            reply = f"Saved to {backend}{suffix}."
        return SavedFact(reply, fact_id=fact_id, memory_id=memory_id)
    if remote["status"] in ("in_doubt", "dead"):
        if isinstance(facts, SqliteFactStore):
            return SavedFact(_reply(remote["status"], remote.get("error_text") or "",
                                    memory_id), fact_id=fact_id, status=remote["status"])
        return SavedFact(
            f"Saved to {backend}. Lingxi Memory delivery is "
            f"{remote['status'].replace('_', ' ')}; check memory status.",
            fact_id=fact_id, status=remote["status"],
        )
    if isinstance(facts, SqliteFactStore):
        return SavedFact(_reply(remote["status"], remote.get("error_text") or "",
                                memory_id), fact_id=fact_id, status="queued")
    return SavedFact(
        f"Saved to {backend}. Lingxi Memory did not take it; it is sent again later.",
        fact_id=fact_id, status="queued",
    )
