"""DETERMINISTIC EVAL — a Chinese memory is findable from the middle.

The index is FTS5's unicode61, which does not segment Chinese: a run of hanzi
is ONE term, and `_fts_query` searches CJK as a prefix, so only a query that
starts at the beginning of that run can match. For a fact stored as
「阿历克斯喜欢游泳，每周三晚上都去」, asking about 游泳 returned nothing —
not "no memory", just the wrong answer for a language whose words have no
spaces. That is the quietest possible failure: the model gets an empty
"Relevant memory" block and answers from general knowledge.

The fix is a LIKE top-up that only fills slots FTS left empty (see
lingxi/memory/semantic/store.py). These tests pin both halves: the Chinese query
that now finds its row, and the English behaviour that must not change — a
top-up that also reordered or widened English results would be a regression
dressed as a feature.

Offline: real SQLite in tmp_path, no model, no dependency.
"""

from __future__ import annotations

from lingxi.db import connect
from lingxi.memory.episodic.store import SqliteEpisodeStore
from lingxi.memory.semantic.store import SqliteFactStore, _cjk_terms


def _facts(tmp_path) -> SqliteFactStore:
    return SqliteFactStore(connect(tmp_path))


def test_a_chinese_fact_is_found_from_the_middle_of_the_sentence(tmp_path):
    store = _facts(tmp_path)
    store.add("阿历克斯", "阿历克斯喜欢游泳，每周三晚上都去")
    assert store.search("游泳"), "mid-string Chinese is not searchable"


def test_a_chinese_fact_is_found_by_its_prefix_too(tmp_path):
    """The path that already worked must keep working — the top-up is additive."""
    store = _facts(tmp_path)
    store.add("阿历克斯", "阿历克斯喜欢游泳")
    assert store.search("阿历克斯")


def test_the_chinese_row_keeps_its_shape(tmp_path):
    store = _facts(tmp_path)
    store.add("阿历克斯", "阿历克斯喜欢游泳")
    rows = store.search_with_ids("游泳")
    assert rows and rows[0]["subject"] == "阿历克斯"
    assert "游泳" in rows[0]["content"]


def test_top_k_is_still_respected(tmp_path):
    store = _facts(tmp_path)
    for i in range(6):
        store.add(f"主题{i}", f"第{i}条关于发布会时间的记录")
    assert len(store.search("发布会", top_k=3)) == 3


def test_an_episode_is_found_from_the_middle_too(tmp_path):
    """Episodic memory ranks by relevance AND recency; the top-up must not
    drop the date it prints in front of every summary."""
    store = SqliteEpisodeStore(connect(tmp_path))
    store.add("和阿历克斯吃饭，聊了发布会的时间", "2026-11-10")
    hits = store.search("发布会")
    assert hits and hits[0].startswith("(2026-11-10)")


def test_english_does_not_get_wider(tmp_path):
    """The classic false positive: 'car' must not match 'carpet'. No CJK in
    the query means no top-up at all, so nothing about this changes."""
    store = _facts(tmp_path)
    store.add("someone", "the carpet in the hall needs cleaning")
    assert store.search("car") == []
    assert store.search("carpet")


def test_a_query_with_no_words_finds_nothing_but_lists_for_the_editor(tmp_path):
    """`search` (the gate's door) and `search_with_ids` (the editor's door)
    disagree about an empty query on purpose, and the top-up must not blur
    them. A Chinese query is never empty — hanzi survive `_fts_query` — so this
    only covers punctuation-only input."""
    store = _facts(tmp_path)
    store.add("alex", "Alex prefers morning meetings")
    assert store.search("…") == []
    assert [r["subject"] for r in store.search_with_ids("…")] == ["alex"]


def test_only_phrases_worth_scanning_become_terms():
    """One hanzi is far too common to scan the table for; a pasted paragraph
    must not turn into twenty full scans."""
    assert _cjk_terms("游泳") == ["游泳"]
    assert _cjk_terms("我") == []
    assert _cjk_terms("请帮我查一下阿历克斯下周的安排")[0].startswith("请帮我查一下阿历克斯")
    assert len(_cjk_terms("一二三四五六七八九十甲乙丙丁戊己庚辛壬癸")) <= 4
