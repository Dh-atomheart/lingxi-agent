"""One SQLite file (state.db) holds everything Lingxi remembers and does.

This mirrors the Hermes approach on the whiteboard: SQLite + FTS5, no server.
Open it yourself anytime:  sqlite3 ~/.lingxi-agent/state.db '.tables'
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

SCHEMA = """
-- Flagship-task artifact: events the calendar tool creates. The deterministic
-- eval asserts directly on rows in this table ("did the meeting trigger?").
CREATE TABLE IF NOT EXISTS calendar_events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    start TEXT NOT NULL,           -- ISO 8601
    "end" TEXT,
    attendees TEXT DEFAULT '',     -- comma-separated
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
);

-- Semantic memory: durable facts about you, your people, your projects.
CREATE TABLE IF NOT EXISTS facts (
    id INTEGER PRIMARY KEY,
    subject TEXT NOT NULL,         -- who/what the fact is about, e.g. 'alex'
    content TEXT NOT NULL,         -- the fact itself
    source TEXT DEFAULT 'user',    -- 'user' (told directly) or 'consolidation'
    created_at TEXT DEFAULT (datetime('now')),
    -- Spec 006: 0 while a kept fact still has to reach Lingxi Memory, and the
    -- scope it goes to there. Every other fact is 1: nothing to send.
    synced INTEGER DEFAULT 1,
    scope TEXT DEFAULT 'global',
    op_id TEXT                        -- stable idempotency key for a note/save
);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
    subject, content, content=facts, content_rowid=id
);
CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
    INSERT INTO facts_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, subject, content) VALUES ('delete', old.id, old.subject, old.content);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, subject, content) VALUES ('delete', old.id, old.subject, old.content);
    INSERT INTO facts_fts(rowid, subject, content) VALUES (new.id, new.subject, new.content);
END;

-- Episodic memory: dated things that happened (past chats, distilled).
CREATE TABLE IF NOT EXISTS episodes (
    id INTEGER PRIMARY KEY,
    happened_at TEXT NOT NULL,     -- ISO 8601 date of the episode
    summary TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
    summary, content=episodes, content_rowid=id
);
CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
    INSERT INTO episodes_fts(rowid, summary) VALUES (new.id, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
    INSERT INTO episodes_fts(episodes_fts, rowid, summary) VALUES ('delete', old.id, old.summary);
END;

-- Raw chat log ("save the messages" box). Consolidation reads from here.
-- session_id tags each row with which conversation it belongs to, so the
-- dashboard can offer "New chat" and switch between past sessions (like a
-- chat app). Everything shares this one table — sessions are just a label.
CREATE TABLE IF NOT EXISTS chat_log (
    id INTEGER PRIMARY KEY,
    role TEXT NOT NULL,            -- 'user' | 'assistant'
    content TEXT NOT NULL,
    consolidated INTEGER DEFAULT 0,
    session_id TEXT DEFAULT 'default',
    created_at TEXT DEFAULT (datetime('now'))
);

-- Module 4: consolidation is a durable job, not a best-effort inline call.
-- result_json lets a retry apply the saved model answer without paying again.
CREATE TABLE IF NOT EXISTS memory_jobs (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,             -- queued/running/retry/applied/done/dead
    chat_ids TEXT NOT NULL,
    source TEXT DEFAULT '',
    prompt_hash TEXT DEFAULT '',
    request_json TEXT DEFAULT '{}',    -- report/recalled/capture policy for a replay
    attempts INTEGER DEFAULT 0,
    raw_output TEXT,
    result_json TEXT,
    error_kind TEXT DEFAULT '',
    error_text TEXT DEFAULT '',
    next_attempt_at TEXT,
    lease_until TEXT,
    claim_token TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
);
CREATE INDEX IF NOT EXISTS memory_jobs_open
    ON memory_jobs(status, next_attempt_at, lease_until);

-- One row per remote write. op_id is the stable replay key; the unique
-- (target, idempotency_key) pair is the local exactly-once fence. A non-keyed
-- ambiguous outcome is parked as in_doubt and never resent automatically.
CREATE TABLE IF NOT EXISTS memory_outbox (
    op_id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    replayable INTEGER NOT NULL DEFAULT 0,
    ambiguous INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending/retry/sending/sent/in_doubt/dead
    attempts INTEGER NOT NULL DEFAULT 0,
    error_kind TEXT DEFAULT '',
    error_text TEXT DEFAULT '',
    remote_id TEXT,
    next_attempt_at TEXT,
    lease_until TEXT,
    claim_token TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE(target, idempotency_key)
);
CREATE INDEX IF NOT EXISTS memory_outbox_due
    ON memory_outbox(target, status, next_attempt_at);

-- Module 6: Side Chat forks are immutable server-side snapshots. They live
-- here rather than in the bounded sidechats.json display cache because a
-- later send must still resolve a fork after old metadata has been pruned.
CREATE TABLE IF NOT EXISTS sidechat_forks (
    session_id TEXT PRIMARY KEY,
    request_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    parent_session_id TEXT NOT NULL,
    parent_cutoff_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    quote TEXT NOT NULL DEFAULT '',
    snapshot_json TEXT NOT NULL,
    snapshot_sha256 TEXT NOT NULL,
    total_turns INTEGER NOT NULL,
    stored_turns INTEGER NOT NULL,
    omitted_turns INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sidechat_forks_parent
    ON sidechat_forks(parent_session_id, created_at);
"""


def _migrate(conn: sqlite3.Connection) -> None:
    """Additive, idempotent column upgrades for databases created before a
    column existed. SQLite has no 'ADD COLUMN IF NOT EXISTS', so we check."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(chat_log)").fetchall()}
    if "session_id" not in cols:
        conn.execute("ALTER TABLE chat_log ADD COLUMN session_id TEXT DEFAULT 'default'")
        conn.commit()
    if "source" not in cols:
        # which gateway a message came in through (cli / voice / telegram / dashboard)
        conn.execute("ALTER TABLE chat_log ADD COLUMN source TEXT DEFAULT 'cli'")
        conn.commit()
    if "meta" not in cols:
        # per-turn telemetry as JSON on the assistant row (gate decision,
        # latency, iterations, tools) — so reopening a thread still shows how
        # each answer was produced, not just the plain text.
        conn.execute("ALTER TABLE chat_log ADD COLUMN meta TEXT")
        conn.commit()
    facts_cols = {r[1] for r in conn.execute("PRAGMA table_info(facts)").fetchall()}
    if "synced" not in facts_cols:
        # Spec 006. Existing rows default to 1, so the backlog is not re-sent
        # to Lingxi Memory: the capture shim imports that from memory/<id>.md.
        conn.execute("ALTER TABLE facts ADD COLUMN synced INTEGER DEFAULT 1")
        conn.commit()
    if "scope" not in facts_cols:
        conn.execute("ALTER TABLE facts ADD COLUMN scope TEXT DEFAULT 'global'")
        conn.commit()
    if "op_id" not in facts_cols:
        conn.execute("ALTER TABLE facts ADD COLUMN op_id TEXT")
        conn.commit()
    # SQLite allows many NULLs in a UNIQUE index, so legacy rows coexist and a
    # retried note operation cannot insert the same local fact twice.
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS facts_op_id "
        "ON facts(op_id) WHERE op_id IS NOT NULL"
    )
    conn.commit()


def connect(home: Path, check_same_thread: bool = True) -> sqlite3.Connection:
    # check_same_thread=False lets the dashboard's threaded HTTP server reuse
    # one agent connection across worker threads (guarded by a lock). busy_timeout
    # avoids "database is locked" when the dashboard reads while a chat writes.
    conn = sqlite3.connect(home / "state.db", check_same_thread=check_same_thread)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=3000")
    conn.executescript(SCHEMA)
    _migrate(conn)
    return conn
