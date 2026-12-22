"""DETERMINISTIC EVAL — which language Lingxi speaks, and says it in.

Three things have to agree, and each one fails differently:

  * `resolve_lang` decides the UI language from LINGXI_LANG, then the OS locale.
    Get the precedence wrong and an explicit choice loses to a shell variable.
  * The sentences the PYTHON side builds (where Lingxi looked for a key, what to
    do with it) are the setup screen's paragraphs. English there and Chinese
    everywhere else is the half-finished page this fork exists to avoid.
  * `language_rule` is what makes the MODEL answer in Chinese. It is one line
    of the system prompt, so it is also the one thing a refactor deletes
    without noticing.

Offline: no model, no network, no new dependency.
"""

from __future__ import annotations

from pathlib import Path

from lingxi import lang
from lingxi.key_locations import model_key_locations
from lingxi.runtime.session import language_rule


def test_lingxi_lang_wins_over_the_os_locale():
    assert lang.resolve_lang({"LINGXI_LANG": "zh"}) == "zh"
    assert lang.resolve_lang({"LINGXI_LANG": "zh-CN"}) == "zh"
    assert lang.resolve_lang({"LINGXI_LANG": "en", "LANG": "zh_CN.UTF-8"}) == "en"


def test_the_os_locale_decides_when_nobody_chose():
    """A Chinese desktop sets LANG and nothing else. Without this, the whole
    feature is invisible on the machines it is for."""
    for var in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        assert lang.resolve_lang({var: "zh_CN.UTF-8"}) == "zh", var


def test_nothing_set_means_english():
    assert lang.resolve_lang({}) == "en"
    assert lang.resolve_lang({"LANG": "de_DE.UTF-8"}) == "en"


def test_an_unknown_lingxi_lang_falls_through_rather_than_guessing():
    assert lang.resolve_lang({"LINGXI_LANG": "klingon", "LANG": "zh_CN"}) == "zh"


def test_translation_is_a_lookup_and_unknown_text_survives():
    assert lang.t("Environment variables", lang="zh") == "环境变量"
    assert lang.t("a sentence nobody translated", lang="zh") == "a sentence nobody translated"
    assert lang.t("Environment variables", lang="en") == "Environment variables"


def test_the_key_report_is_chinese_on_a_chinese_machine(tmp_path, monkeypatch):
    """The setup screen's whole paragraph list, end to end."""
    monkeypatch.setenv("LINGXI_LANG", "zh")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "home"))
    report = model_key_locations()
    assert report["intro"].startswith("Lingxi 按以下顺序查找模型密钥")
    assert report["places"][0]["where"] == "环境变量"
    assert "没有模型密钥" in report["places"][0]["state"]
    assert "你填入的密钥会写入" in report["save_note"]
    # Paths stay as they are — a translated path is a broken path.
    assert str(tmp_path / "home" / ".env") in report["save_note"]


def test_the_same_report_is_english_without_the_flag(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_LANG", "en")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "home"))
    report = model_key_locations()
    assert report["places"][0]["where"] == "Environment variables"
    assert report["intro"].startswith("Lingxi looked for a model key")


def test_a_missing_entry_is_not_a_blank_line():
    """`fmt` returns "" for an unknown key rather than a KeyError, and every
    caller falls back to its own English sentence — so a new template that
    nobody translated cannot crash a CLI."""
    assert lang.fmt("no_such_template", lang="zh") == ""
    assert lang.fmt("save_note_home", lang="zh", path="X") .startswith("你填入的密钥会写入 X")


def test_the_model_is_told_which_language_to_answer_in(monkeypatch):
    monkeypatch.setenv("LINGXI_LANG", "zh")
    rule = language_rule()
    assert "Simplified Chinese" in rule
    # The instruction that keeps code and paths intact — a translated model id
    # is a broken call.
    assert "Never translate" in rule

    monkeypatch.setenv("LINGXI_LANG", "en")
    assert "language the user writes in" in language_rule()


def test_the_dashboard_is_told_the_server_language():
    """A browser with no preference (and no stored choice) adopts LINGXI_LANG
    from /api/data — see adoptServerLang in static/js/i18n.js."""
    from pathlib import Path

    source = (Path(__file__).resolve().parents[2] / "lingxi" / "ops" / "dashboard.py")
    text = source.read_text(encoding="utf-8")
    assert '"lang": lang.resolve_lang()' in text
    # The browser can switch language without changing the daemon's env, so
    # the payload also carries Chinese setup copy and whether LINGXI_LANG was
    # explicitly set (a defaulted "en" must not overwrite a zh-CN browser).
    assert '"key_locations_zh": model_key_locations(ui_lang="zh")' in text
    assert '"key_locations_en": model_key_locations(ui_lang="en")' in text
    assert '"lang_explicit"' in text


def test_key_locations_accepts_the_callers_language(tmp_path):
    """The dashboard asks for Chinese setup prose explicitly while the
    terminal keeps the process locale; no env mutation is needed."""
    report_zh = model_key_locations(cwd=tmp_path, env={}, user_home=tmp_path / "home",
                                    ui_lang="zh")
    assert report_zh["places"][0]["where"] == "环境变量"
    assert report_zh["intro"].startswith("Lingxi 按以下顺序查找模型密钥")
    assert "你填入的密钥会写入" in report_zh["save_note"]
    report_en = model_key_locations(cwd=tmp_path, env={}, user_home=tmp_path / "home",
                                    ui_lang="en")
    assert report_en["places"][0]["where"] == "Environment variables"
    assert report_en["intro"].startswith("Lingxi looked for a model key")


def test_memory_choice_card_ships_both_languages():
    from lingxi import memory_choice
    from lingxi.config import Settings

    card = memory_choice.card(Settings(home=Path("/nonexistent-home")))
    assert card["what_zh"] == memory_choice.WHAT_LEAVES_ZH
    assert card["what_en"] == memory_choice.WHAT_LEAVES
    assert "what" in card
