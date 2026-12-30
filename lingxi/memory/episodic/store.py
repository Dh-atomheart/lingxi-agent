"""Episodic memory — dated events: what happened, and when.

Semantic memory answers "what do I know?"; episodic answers "what happened
last Tuesday?". Same SQLite file, but every row carries a date and retrieval
blends relevance (FTS rank) with recency — the whiteboard's "RAG for
relevance + SQL for recency".
"""

from __future__ import annotations

import sqlite3

from lingxi.memory.semantic.store import _cjk_terms, _fts_query, _like_top_up


class SqliteEpisodeStore:
    opaque_ids = False
    backend_name = "sqlite"
    replayable_add = True
    ambiguous_add_failure = False

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn

    def add(self, summary: str, happened_at: str, *, commit: bool = True) -> None:
        self.conn.execute(
            "INSERT INTO episodes (happened_at, summary) VALUES (?,?)",
            (happened_at, summary),
        )
        if commit:
            self.conn.commit()

    def add_idempotent(
        self, summary: str, happened_at: str, op_id: str, *, commit: bool = True,
    ) -> None:
        """Episode writes carry the job id; the job row is the uniqueness fence."""
        del op_id
        self.add(summary, happened_at, commit=commit)

    def search(self, query: str, top_k: int = 3) -> list[str]:
        """Relevance first (FTS), most recent first among matches."""
        fts = _fts_query(query)
        if not fts:
            return self.recent(top_k)
        rows = self.conn.execute(
            "SELECT e.id, e.happened_at, e.summary FROM episodes_fts JOIN episodes e "
            "ON e.id = episodes_fts.rowid WHERE episodes_fts MATCH ? "
            "ORDER BY rank, e.happened_at DESC LIMIT ?",
            (fts, top_k),
        ).fetchall()
        out = [f"({r['happened_at']}) {r['summary']}" for r in rows]
        # 中文: FTS cannot match inside a Chinese run (see _cjk_terms), so a
        # short result set is topped up with rows containing the phrase anywhere.
        if len(out) < top_k:
            extra = _like_top_up(self.conn, "SELECT id, happened_at, summary FROM episodes",
                                 (), ("summary",), _cjk_terms(query),
                                 {r["id"] for r in rows})
            out += [f"({r[1]}) {r[2]}" for r in extra[:top_k - len(out)]]
        return out

    def recent(self, top_k: int = 3) -> list[str]:
        rows = self.conn.execute(
            "SELECT happened_at, summary FROM episodes ORDER BY happened_at DESC LIMIT ?",
            (top_k,),
        ).fetchall()
        return [f"({r['happened_at']}) {r['summary']}" for r in rows]

    def list(self, limit: int = 200) -> list[dict]:
        rows = self.conn.execute(
            "SELECT id, happened_at, summary, created_at FROM episodes ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    def delete(self, episode_id: int) -> bool:
        cur = self.conn.execute("DELETE FROM episodes WHERE id=?", (episode_id,))
        self.conn.commit()
        return cur.rowcount > 0
