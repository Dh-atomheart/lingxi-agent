"""Episodic-memory adapter backed by Markdown files — an Obsidian vault, a
Logseq graph, or any folder of notes.

WHY THIS FITS EPISODES. Semantic memory is queried: you ask a question and want
the one fact that answers it, so an index earns its keep. Episodic memory is
READ: "what happened last week" is a scroll, a dated list, something a person
skims. That is exactly what a folder of dated notes is good at — and it means
the memory is yours in the plainest sense: readable, diffable, syncable, and
still there if this program is deleted tomorrow.

THE LAYOUT. One file per day, named for the day, one bullet per episode:

    <LINGXI_EPISODIC_DIR>/
      2026-11-17.md
      2026-11-18.md

    ---
    date: 2026-11-17
    source: lingxi
    ---

    - 和阿历克斯吃饭，聊了发布会的时间

Why per-DAY and not per-episode: a vault with one file per consolidation turns
into hundreds of three-line notes. Why a DEDICATED FOLDER: Obsidian's Daily
Notes plugin already owns `2026-11-17.md` at the vault root; writing there would
either clobber the person's note or interleave with it. Point
`LINGXI_EPISODIC_DIR` at an empty folder of its own (for example
`<vault>/灵犀/情景`) and nothing else can collide with it.

APPEND-ONLY, ON PURPOSE. `add` only ever adds a line, so a turn can never
rewrite a day you edited by hand. `delete` removes the one bullet it was asked
to and leaves everything else byte-for-byte alone.

No cache. Reading a few hundred small files is milliseconds on any machine this
runs on, and a cache here would be a second source of truth to get wrong.
"""

from __future__ import annotations

import os
import re
from datetime import date
from pathlib import Path

# A day file this adapter owns. Anything else in the folder is left alone: a
# person may keep their own notes beside these, and this class must never read
# or rewrite what it did not write.
DAY_FILE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.md$")
BULLET = re.compile(r"^-\s+(.*)$")
# ASCII words and CJK runs, the same two shapes the SQLite store searches. CJK
# is matched as a SUBSTRING (a Chinese sentence has no spaces to anchor a word
# boundary), ASCII at a boundary so "car" still cannot match "carpet".
ASCII_WORD = re.compile(r"[a-z0-9]{2,}")
CJK_RUN = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}")


def _terms(query: str) -> tuple[list[str], list[str]]:
    lowered = query.lower()
    return (list(dict.fromkeys(ASCII_WORD.findall(lowered))),
            list(dict.fromkeys(CJK_RUN.findall(lowered))))


class MarkdownEpisodeStore:
    """The five-method episodic interface, over a folder of dated Markdown files."""

    opaque_ids = True
    backend_name = "markdown"
    replayable_add = False
    ambiguous_add_failure = True

    def __init__(self, directory: str | Path | None = None) -> None:
        raw = str(directory or os.environ.get("LINGXI_EPISODIC_DIR", "")).strip()
        if not raw:
            raise ValueError(
                "LINGXI_EPISODIC_DIR is not set. Point it at the folder these "
                "notes should live in — for Obsidian, a folder inside the vault "
                "such as <vault>/灵犀/情景 (a folder of its own: filing into the "
                "vault root would collide with Daily Notes)."
            )
        self.directory = Path(raw).expanduser()
        # Not created here: constructing a store must not write to somebody's
        # vault. The first `add` makes the folder.

    # ---- the interface ----------------------------------------------------
    def add(self, summary: str, happened_at: str) -> None:
        text = " ".join(str(summary).split())
        if not text:
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self.directory / f"{happened_at}.md"
        if not path.exists():
            path.write_text(
                f"---\ndate: {happened_at}\nsource: lingxi\n---\n\n",
                encoding="utf-8", newline="\n",
            )
        with path.open("a", encoding="utf-8", newline="\n") as fh:
            fh.write(f"- {text}\n")

    def search(self, query: str, top_k: int = 3) -> list[str]:
        words, runs = _terms(query)
        if not words and not runs:
            return self.recent(top_k)
        hits: list[str] = []
        for day, episodes in self._days(newest_first=True):
            for summary in episodes:
                haystack = summary.lower()
                if any(run in haystack for run in runs) or any(
                        re.search(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])", haystack)
                        for word in words):
                    hits.append(f"({day}) {summary}")
                    if len(hits) >= top_k:
                        return hits
        return hits

    def recent(self, top_k: int = 3) -> list[str]:
        out: list[str] = []
        for day, episodes in self._days(newest_first=True):
            for summary in reversed(episodes):
                out.append(f"({day}) {summary}")
                if len(out) >= top_k:
                    return out
        return out

    def list(self, limit: int = 200) -> list[dict]:
        rows: list[dict] = []
        for day, episodes in self._days(newest_first=True):
            for index, summary in enumerate(episodes, start=1):
                rows.append({"id": f"{day}#{index}", "happened_at": day,
                             "summary": summary, "created_at": day})
                if len(rows) >= limit:
                    return rows
        return rows

    def delete(self, episode_id: int | str) -> bool:
        """Remove one bullet. The id is `<day>#<n>`, 1-based, as `list` gives it."""
        try:
            day, _, index = str(episode_id).partition("#")
            wanted = int(index)
        except ValueError:
            return False
        path = self.directory / f"{day}.md"
        if not DAY_FILE.match(path.name) or not path.is_file():
            return False
        lines = path.read_text(encoding="utf-8").splitlines()
        seen = 0
        for at, line in enumerate(lines):
            if BULLET.match(line):
                seen += 1
                if seen == wanted:
                    del lines[at]
                    path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
                    return True
        return False

    # ---- reading ----------------------------------------------------------
    def _days(self, newest_first: bool = True):
        """(day, [summary, …]) for every day file, newest file first."""
        if not self.directory.is_dir():
            return
        files = sorted((p for p in self.directory.iterdir() if DAY_FILE.match(p.name)),
                       reverse=newest_first)
        for path in files:
            yield path.stem, self._episodes(path)

    @staticmethod
    def _episodes(path: Path) -> list[str]:
        """The bullets in one file, in the order they were written.

        The frontmatter is skipped: a line inside it that happens to start with
        "- " is metadata, not an episode.
        """
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return []
        lines = text.splitlines()
        if lines and lines[0].strip() == "---":
            for end in range(1, len(lines)):
                if lines[end].strip() == "---":
                    lines = lines[end + 1:]
                    break
        return [m.group(1).strip() for m in (BULLET.match(line) for line in lines) if m]


def today() -> str:
    """The day an episode is filed under. One place, so tests can pin it."""
    return date.today().isoformat()
