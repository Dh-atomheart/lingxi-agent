"""DETERMINISTIC EVAL — episodic memory kept as Markdown in your own folder.

The Notion adapter proved the store interface could move off SQLite; this one
moves it onto the filesystem, which is where a lot of people already keep their
notes. The failure modes are different from an API-backed store and every one
of them is quiet, so they are pinned here:

  * a second episode on the same day OVERWRITES the first instead of appending;
  * a folder of notes is mistaken for ours and a person's own file is rewritten;
  * a Chinese query matches nothing and silently returns the latest three
    (the same bug fixed in the SQLite store — do not reintroduce it here);
  * constructing the store creates the folder before anyone asked it to.

Offline, no model, no dependency: a tmp_path is the vault.
"""

from __future__ import annotations

import pytest

from lingxi.memory.episodic.markdown_store import MarkdownEpisodeStore


@pytest.fixture
def store(tmp_path):
    return MarkdownEpisodeStore(tmp_path / "vault" / "灵犀")


def test_a_missing_directory_is_an_error_that_says_what_to_set():
    with pytest.raises(ValueError) as exc:
        MarkdownEpisodeStore("")
    assert "LINGXI_EPISODIC_DIR" in str(exc.value)
    assert "Obsidian" in str(exc.value), "the message must say what to point it at"


def test_constructing_one_writes_nothing(tmp_path):
    """A store is built whenever the dashboard polls. Polling must not create
    folders in somebody's vault — or anywhere else."""
    target = tmp_path / "untouched"
    MarkdownEpisodeStore(target)
    assert not target.exists()


def test_the_first_episode_creates_a_dated_file_with_frontmatter(store, tmp_path):
    store.add("和阿历克斯吃饭，聊了发布会的时间", "2026-11-10")
    path = tmp_path / "vault" / "灵犀" / "2026-11-10.md"
    text = path.read_text(encoding="utf-8")
    assert text.startswith("---\ndate: 2026-11-10\nsource: lingxi\n---\n")
    assert "\n- 和阿历克斯吃饭，聊了发布会的时间\n" in text
    assert "\r\n" not in text, "Markdown files are written with \\n, not the OS default"


def test_a_second_episode_the_same_day_appends(store):
    store.add("上午整理了季度报告", "2026-11-10")
    store.add("下午和产品对了需求", "2026-11-10")
    # Days newest-first, but within a day the notes read in the order they
    # happened — the same shape the dashboard gets from SQLite.
    assert store.list() == [
        {"id": "2026-11-10#1", "happened_at": "2026-11-10", "created_at": "2026-11-10",
         "summary": "上午整理了季度报告"},
        {"id": "2026-11-10#2", "happened_at": "2026-11-10", "created_at": "2026-11-10",
         "summary": "下午和产品对了需求"},
    ]


def test_chinese_is_found_from_the_middle_of_the_sentence(store):
    store.add("和阿历克斯吃饭，聊了发布会的时间", "2026-11-10")
    store.add("给团队写了周报", "2026-11-11")
    assert store.search("发布会") == ["(2026-11-10) 和阿历克斯吃饭，聊了发布会的时间"]
    assert store.search("周报") == ["(2026-11-11) 给团队写了周报"]


def test_english_stays_at_word_boundaries(store):
    store.add("the carpet in the hall needs cleaning", "2026-11-10")
    assert store.search("car") == []
    assert store.search("carpet") == ["(2026-11-10) the carpet in the hall needs cleaning"]


def test_a_query_with_nothing_searchable_falls_back_to_recent(store):
    store.add("只有中文的一条", "2026-11-10")
    assert store.search("…", top_k=1) == ["(2026-11-10) 只有中文的一条"]


def test_recent_is_newest_day_first_and_newest_note_first(store):
    store.add("第一天的事", "2026-11-09")
    store.add("第二天早上", "2026-11-10")
    store.add("第二天晚上", "2026-11-10")
    assert store.recent(2) == ["(2026-11-10) 第二天晚上", "(2026-11-10) 第二天早上"]
    assert store.recent() == [
        "(2026-11-10) 第二天晚上", "(2026-11-10) 第二天早上", "(2026-11-09) 第一天的事"]


def test_delete_removes_one_bullet_and_leaves_the_others(store, tmp_path):
    store.add("第一条", "2026-11-10")
    store.add("第二条", "2026-11-10")
    store.add("第三条", "2026-11-10")
    assert store.delete("2026-11-10#2") is True
    assert [r["summary"] for r in store.list()] == ["第一条", "第三条"]
    text = (tmp_path / "vault" / "灵犀" / "2026-11-10.md").read_text(encoding="utf-8")
    assert text.startswith("---\ndate: 2026-11-10"), "frontmatter survives a delete"


def test_delete_of_something_absent_is_false_not_an_exception(store):
    store.add("只有一条", "2026-11-10")
    assert store.delete("2026-11-10#9") is False
    assert store.delete("nonsense") is False
    assert store.delete("2026-11-11#1") is False, "a day with no file is not an error"


def test_other_files_in_the_folder_are_never_read_or_written(store, tmp_path):
    folder = tmp_path / "vault" / "灵犀"
    folder.mkdir(parents=True)
    mine = folder / "我的笔记.md"
    mine.write_text("# 我自己的东西\n\n- 这一条不是灵犀写的\n", encoding="utf-8")
    store.add("灵犀的一条", "2026-11-10")
    assert mine.read_text(encoding="utf-8") == "# 我自己的东西\n\n- 这一条不是灵犀写的\n"
    assert [r["summary"] for r in store.list()] == ["灵犀的一条"]


def test_a_hand_edited_day_file_is_still_read(store, tmp_path):
    """People will add their own lines to these files. We read the bullets and
    leave the rest alone — including a bullet inside the frontmatter."""
    folder = tmp_path / "vault" / "灵犀"
    folder.mkdir(parents=True)
    (folder / "2026-11-10.md").write_text(
        "---\ndate: 2026-11-10\n- 这不是条目，是元数据\n---\n\n"
        "## 我自己加的标题\n\n- 和客户开会\n- 灵犀记的一条\n",
        encoding="utf-8")
    assert [r["summary"] for r in store.list()] == ["和客户开会", "灵犀记的一条"]


def test_an_empty_or_absent_folder_reads_as_empty(tmp_path):
    empty = MarkdownEpisodeStore(tmp_path / "nowhere")
    assert empty.list() == [] and empty.recent() == [] and empty.search("x") == []


def test_the_factory_picks_this_store_from_the_setting(tmp_path, monkeypatch):
    from lingxi.config import Settings
    from lingxi.db import connect
    from lingxi.memory import Memory

    monkeypatch.setenv("LINGXI_EPISODIC_STORE", "markdown")
    monkeypatch.setenv("LINGXI_EPISODIC_DIR", str(tmp_path / "notes"))
    memory = Memory(connect(tmp_path), Settings(home=tmp_path), None)
    assert isinstance(memory.episodes, MarkdownEpisodeStore)
