"""Semantic memory — durable facts, keyword-searched with SQLite FTS5.

The Hermes insight from the whiteboard: "keyword top-k, no embedding". For a
single user's facts, ranked keyword search (BM25) is fast, fully local, and —
crucially for teaching — you can read the whole index with sqlite3.
Want vectors? Set LINGXI_SEMANTIC_STORE=supabase (see supabase_store.py).
"""

from __future__ import annotations

import re
import sqlite3

# The scripts unicode61 does not segment. It counts these as alphanumeric but
# puts no word boundary between them, so a whole run — 「阿历克斯喜欢游泳」 — is
# indexed as ONE term. An exact match on a name inside that run can therefore
# never hit, which is why these tokens, and only these, are searched as
# prefixes. Turning *every* token into `token*` would quietly make "car" match
# "carpet": a worse failure than this one, because it still looks like it works.
_UNSEGMENTED = re.compile(
    "["
    "\u3040-\u309f"  # Hiragana
    "\u30a0-\u30ff"  # Katakana
    "\u3400-\u4dbf"  # CJK Unified Ideographs Extension A
    "\u4e00-\u9fff"  # CJK Unified Ideographs
    "\uf900-\ufaff"  # CJK Compatibility Ideographs
    "]"
)


def _fts_query(text: str) -> str:
    r"""User text isn't a valid FTS5 query (quotes/punctuation break MATCH).
    Reduce it to `word OR word OR ...` over alphanumeric tokens.

    "Alphanumeric" has to mean what the *index* means by it. facts_fts and
    episodes_fts declare no tokenizer, so they get FTS5's default — unicode61,
    which keeps every Unicode alphanumeric and folds diacritics ("München" is
    stored as `munchen`). An ASCII-only `[a-zA-Z0-9]` disagreed with that
    index, and the index was not the side that was wrong:

      * accented Latin was truncated to a fragment — "Müller" became `ller`,
        which matches nothing, so German, French, Spanish, Portuguese, Turkish
        and Vietnamese users got silently wrong answers;
      * every non-Latin script reduced to "" — and an empty query is not a
        no-op. SqliteEpisodeStore.search() reads it as "just give me the recent
        ones", so a user asking about Сергей got an unrelated English episode
        handed to the model under the heading "Relevant memory". Lingxi wasn't
        skipping memory for those users, it was confidently supplying someone
        else's.

    `[^\W_]` is the same set unicode61 keeps. Underscore is excluded because
    unicode61 treats it as a separator, so `lingxi_agent` is two terms in the
    index and has to be two terms here too, or it matches nothing.

    Everything stays lowercased, and that is load-bearing beyond tidiness:
    FTS5's AND/OR/NOT/NEAR are operators only in UPPERCASE, so lowercasing is
    what stops a user's "Alex and Bob" from parsing as a boolean expression.
    """
    words = re.findall(r"[^\W_]{2,}", text.lower())
    if not words:
        return ""
    return " OR ".join(
        f"{w}*" if _UNSEGMENTED.search(w) else w for w in dict.fromkeys(words)
    )


# ---- 中文：mid-string matches ------------------------------------------------
# The index above is unicode61, which does not segment Chinese: 「阿历克斯喜欢游泳」
# is ONE term, so the prefix wildcard only matches a query that starts at the
# beginning of that run. Asking for 游泳 in the middle of the sentence returns
# nothing — for the person whose mother tongue works this way, memory looks
# broken in exactly the case it is supposed to shine.
#
# The fix is not a Chinese tokenizer (that is a dependency, and this file is
# stdlib + SQLite on purpose). It is a LIKE top-up: FTS keeps doing the ranking
# it is good at, and when it comes back short on a query that contains CJK, the
# remaining slots are filled with rows that contain the phrase anywhere. LIKE
# cannot rank, so it only fills slots FTS left empty, and it never overrides an
# FTS hit — the ordering a reader sees is still relevance-first.
_CJK_RUN = re.compile(r"[぀-ヿ㐀-䶿一-鿿豈-﫿]{2,}")


def _cjk_terms(text: str) -> list[str]:
    """The phrases worth a LIKE scan: every run of two or more CJK characters.

    Two, because one hanzi is far too common to be a search term (state.db's
    facts hold every 我 and 的). Longest first, deduplicated, capped at four so
    a whole pasted paragraph cannot turn into twenty table scans.
    """
    runs = sorted({m.group(0) for m in _CJK_RUN.finditer(text)}, key=len, reverse=True)
    return runs[:4]


def _like_top_up(conn, sql: str, params: tuple, columns: tuple[str, ...],
                 terms: list[str], exclude: set) -> list:
    """Rows where any term appears anywhere in `columns`, minus `exclude`.

    `sql` must select the id FIRST, so the caller can filter and dedup without
    knowing the table's shape. Scanned newest-first and capped, because a LIKE
    on a big table is a full scan by definition.
    """
    if not terms:
        return []
    where = " OR ".join(f"{col} LIKE ?" for col in columns for _ in terms)
    args = [f"%{term}%" for col in columns for term in terms]
    rows = conn.execute(f"{sql} WHERE {where} ORDER BY id DESC LIMIT 200", (*params, *args)).fetchall()
    return [r for r in rows if r[0] not in exclude][:40]


class SqliteFactStore:
    backend_name = "sqlite"
    opaque_ids = False
    replayable_add = True
    ambiguous_add_failure = False

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn

    def add(self, subject: str, content: str, source: str = "user") -> None:
        self.conn.execute(
            "INSERT INTO facts (subject, content, source) VALUES (?,?,?)",
            (subject.lower().strip(), content, source),
        )
        self.conn.commit()

    def add_idempotent(
        self,
        subject: str,
        content: str,
        source: str,
        op_id: str,
        *,
        scope: str = "global",
        synced: bool = True,
        commit: bool = True,
    ) -> int:
        """Insert once for `op_id`, including inside a caller's transaction."""
        self.conn.execute(
            "INSERT OR IGNORE INTO facts "
            "(subject, content, source, scope, synced, op_id) VALUES (?,?,?,?,?,?)",
            (subject.lower().strip(), content, source, scope, int(synced), op_id),
        )
        row = self.conn.execute("SELECT id FROM facts WHERE op_id=?", (op_id,)).fetchone()
        if commit:
            self.conn.commit()
        return int(row[0])

    # --- spec 006: kept facts on their way to Lingxi Memory. Stored unsynced
    # first and marked once the send succeeds, so a send that fails, or a
    # process that dies mid-send, leaves the fact waiting for the next try.
    def add_unsynced(self, subject: str, content: str, scope: str,
                     source: str = "consolidation") -> int:
        cur = self.conn.execute(
            "INSERT INTO facts (subject, content, source, synced, scope) VALUES (?,?,?,0,?)",
            (subject.lower().strip(), content, source, scope),
        )
        self.conn.commit()
        return cur.lastrowid

    def unsynced(self) -> list[dict]:
        rows = self.conn.execute(
            "SELECT id, subject, content, scope FROM facts WHERE synced = 0 ORDER BY id"
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_synced(self, fact_id: int) -> None:
        self.conn.execute("UPDATE facts SET synced = 1 WHERE id = ?", (fact_id,))
        self.conn.commit()

    def search(self, query: str, top_k: int = 4) -> list[str]:
        # An empty FTS query means "nothing to search for" HERE, not "show me
        # everything": this is the door the retrieval gate and the memory
        # search tool use, and handing them the most recent rows for a query
        # like "!!!" is memory the user never asked about. (search_with_ids
        # keeps the list-everything behaviour — the dashboard's memory editor
        # wants that.)
        if not _fts_query(query):
            return []
        rows = self.search_with_ids(query, top_k)
        return [f"[{r['subject']}] {r['content']}" for r in rows]

    # --- CRUD: humans (dashboard) and the agent (manage_memory tool) edit memory.
    # The facts_au / facts_ad triggers keep the FTS index in sync automatically.
    def list(self, limit: int = 200) -> list[dict]:
        rows = self.conn.execute(
            "SELECT id, subject, content, source, created_at FROM facts ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    def search_with_ids(self, query: str, top_k: int = 8) -> list[dict]:
        fts = _fts_query(query)
        if not fts:
            return self.list(top_k)
        rows = self.conn.execute(
            "SELECT f.id, f.subject, f.content FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid "
            "WHERE facts_fts MATCH ? ORDER BY rank LIMIT ?",
            (fts, top_k),
        ).fetchall()
        out = [dict(r) for r in rows]
        if len(out) < top_k:
            terms = _cjk_terms(query)
            extra = _like_top_up(self.conn, "SELECT id, subject, content FROM facts",
                                 (), ("subject", "content"), terms,
                                 {r["id"] for r in out})
            out += [{"id": r[0], "subject": r[1], "content": r[2]} for r in extra[:top_k - len(out)]]
        return out

    def update(self, fact_id: int, content: str, subject: str | None = None) -> bool:
        if subject is None:
            cur = self.conn.execute("UPDATE facts SET content=? WHERE id=?", (content, fact_id))
        else:
            cur = self.conn.execute(
                "UPDATE facts SET content=?, subject=? WHERE id=?",
                (content, subject.lower().strip(), fact_id),
            )
        self.conn.commit()
        return cur.rowcount > 0

    def delete(self, fact_id: int) -> bool:
        cur = self.conn.execute("DELETE FROM facts WHERE id=?", (fact_id,))
        self.conn.commit()
        return cur.rowcount > 0

    def settle(self, timeout: float = 120.0) -> bool:
        """Already settled. The row and its FTS5 index land in one transaction,
        so a fact is searchable the instant add() returns. The hosted backends
        have to work for this."""
        return True
