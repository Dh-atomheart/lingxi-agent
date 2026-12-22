"""DETERMINISTIC EVAL — the 中文界面 actually reaches the screen.

The dashboard's Chinese layer is a DOM pass over an English source (see
static/js/i18n.js): the English on screen IS the key, and a missing entry
leaves that one label English. That is the right failure, and it is also an
invisible one — nothing errors, nothing is blank, the page is just quietly
half-translated, and nobody notices until a Chinese user sends a screenshot.

So the checks here are the three ways it silently regresses:

  1. the catalog file stops loading (a script tag moved, a renamed file);
  2. a label that a person sees on EVERY page loses its entry — the rail, the
     composer, the setup screen;
  3. the pass starts translating things it must not (a reply, a code block),
     which is worse than leaving English: it edits the user's own words.

Offline, no model, no new dependency: these are text checks over the static
files, the same spirit as test_static_assets.py.
"""

from __future__ import annotations

import html
import re
from pathlib import Path

STATIC = Path(__file__).resolve().parents[2] / "lingxi" / "ops" / "static"
INDEX = (STATIC / "index.html").read_text(encoding="utf-8")
EMBED = (STATIC / "embed.html").read_text(encoding="utf-8")
ENGINE = (STATIC / "js" / "i18n.js").read_text(encoding="utf-8")
CATALOG = (STATIC / "js" / "i18n-zh.js").read_text(encoding="utf-8")
SETUP = (STATIC / "js" / "setup.js").read_text(encoding="utf-8")
MAIN = (STATIC / "js" / "main.js").read_text(encoding="utf-8")
CSS = (STATIC / "style.css").read_text(encoding="utf-8")

# "key": "value" pairs inside Object.assign(ZH, {…}). The values may hold
# escaped quotes, so the key pattern has to survive a backslash.
PAIR = re.compile(r'^\s*"((?:[^"\\]|\\.)*)"\s*:\s*$', re.MULTILINE)


def _keys() -> set[str]:
    return set(re.findall(r'^\s*"((?:[^"\\]|\\.)*)"\s*:\s*\n?\s*"', CATALOG, re.MULTILINE))


def test_the_catalog_loads_right_after_the_engine():
    """The engine declares ZH = {}; the catalog fills it. Loaded the other way
    round, the page renders in English with no error at all."""
    assert "/static/js/i18n.js" in INDEX
    assert "/static/js/i18n-zh.js" in INDEX
    assert INDEX.index("/static/js/i18n.js") < INDEX.index("/static/js/i18n-zh.js")
    # …and both before anything that reads a translated string.
    for later in ("/static/js/ui.js", "/static/js/views.js", "/static/js/setup.js", "/static/js/main.js"):
        assert INDEX.index("/static/js/i18n.js") < INDEX.index(later), later


def test_the_catalog_holds_a_useful_number_of_entries():
    """A catalog that lost most of its entries still "works" — that is the
    point of the fallback, and the reason for a floor."""
    keys = _keys()
    assert len(keys) > 200, f"only {len(keys)} entries — the catalog was truncated"


def test_no_entry_is_empty_and_each_has_chinese():
    """A blank value would delete a label from the page."""
    for match in re.finditer(r'^\s*"((?:[^"\\]|\\.)*)"\s*:\s*$', CATALOG, re.MULTILINE):
        key = match.group(1)
        rest = CATALOG[match.end(): match.end() + 400]
        if not re.match(r'\s*"', rest):
            continue   # a nested object key (none today), not a catalog entry
        value = rest.split('"')[1] if '"' in rest else ""
        assert value.strip(), f"{key!r} translates to nothing"
        if re.search(r"[A-Za-z]", key) and not re.fullmatch(r"[A-Za-z ]+", key):
            continue
        # Latin-only keys are still expected to gain Chinese, except the ones
        # that are deliberately kept (brands, ids) — those are not in here.
        assert re.search(r"[\u4e00-\u9fff]", value), f"{key!r} -> {value!r} has no Chinese"


def test_the_rail_every_label_a_person_clicks_has_an_entry():
    """The rail is on every page; one English row in a Chinese sidebar is the
    first thing anyone notices."""
    keys = _keys()
    labels = re.findall(r'<span class="lbl">([^<]+)</span>', INDEX)
    assert len(labels) == 6, labels
    missing = [label for label in labels if label not in keys]
    assert not missing, f"rail labels with no Chinese entry: {missing}"


def test_the_composer_and_dock_chrome_have_entries():
    keys = _keys()
    for text in ("+ New chat", "History ▾", "Message Lingxi…", "Send", "Chat"):
        assert text in keys, f"{text!r} is on screen in English"


def test_the_setup_screen_sentences_have_entries():
    """setup.js builds its own prose with t()/langZh(); the strings it hands to
    t() must be in the catalog or they fall back to English mid-paragraph."""
    keys = _keys()
    for key in re.findall(r'(?<![\w.])t\("([^"]+)"\)', SETUP):
        assert key in keys, f"setup.js t({key!r}) has no entry"


def test_the_dom_pass_is_wired_into_the_bootstrap():
    assert re.search(r"^function watchI18n\(", ENGINE, re.MULTILINE)
    assert re.search(r"^watchI18n\(\);", MAIN, re.MULTILINE), "main.js must call watchI18n()"
    # Views are rebuilt every 5s and a reply streams token by token, so new
    # nodes have to be picked up too.
    assert "MutationObserver" in ENGINE
    assert "childList: true" in ENGINE


def test_chat_chrome_is_translated_but_reply_text_is_not():
    """The chat dock wraps chrome (copy button, receipts, report labels) as
    well as model output. Skipping the whole .chatlog kept every one of those
    labels English; only the message subtrees may be skipped."""
    skip = re.search(r"const SKIP_CLASSES = \[([^\]]*)\]", ENGINE)
    assert skip, "SKIP_CLASSES is gone"
    assert '"chatlog"' not in skip.group(1), "the chat dock's chrome must be translated"
    for cls in ("bubble", "r", "mdcode"):
        assert f'"{cls}"' in skip.group(1), f".{cls} must still be skipped"


def test_attributes_of_chat_chrome_still_translate():
    """Attributes on the chat log (its aria-label) are UI copy even though
    the reply paragraphs inside it are data."""
    assert "function i18nAttrSkipped(" in ENGINE
    assert 'c === "chatlog"' in ENGINE
    assert "i18nAttrSkipped(el)" in ENGINE


def test_whole_paragraphs_collapse_template_whitespace():
    """A sentence written across lines has indentation spaces the catalog
    never spells. The lookup collapses whitespace instead of falling back to
    English mid-paragraph."""
    assert "function _lookupKey(" in ENGINE
    assert 'replace(/\\s+/g, " ")' in ENGINE
    assert "tPattern(key)" in ENGINE


def test_static_shell_attributes_have_entries_when_text_does():
    keys = _keys()
    for name, page in (("index.html", INDEX), ("embed.html", EMBED)):
        for attr, text in re.findall(r'(title|aria-label|placeholder)="([^"]+)"', page):
            text = html.unescape(text)
            if text in ("灵犀 Lingxi", "Lingxi", "Ctrl+K", "Esc"):
                continue
            assert text in keys, f"{name} {attr}={text!r} has no Chinese entry"


def test_default_server_language_cannot_overwrite_browser_language():
    """A zh-CN browser on a default-configured daemon (D.lang == 'en' on
    Windows) used to be flipped to English on the first fetch. Only an
    explicit LINGXI_LANG may override the browser preference."""
    assert "function browserLang(" in ENGINE
    assert "d.lang_explicit" in ENGINE
    dashboard = (STATIC.parent / "dashboard.py").read_text(encoding="utf-8")
    assert '"lang_explicit"' in dashboard
    assert '"lang": lang.resolve_lang()' in dashboard


def test_desktop_shell_chrome_follows_chinese_too():
    """The Tauri tray and the static daemon-unreachable page are outside the
    dashboard DOM; both carry a Chinese face alongside English."""
    root = STATIC.parents[2]
    recovery = (root / "desktop" / "ui" / "index.html").read_text(encoding="utf-8")
    assert "data-zh" in recovery and "data-en" in recovery
    assert "lingxi-lang" in recovery and "Lingxi 无法连接本地守护进程" in recovery
    shell = (root / "desktop" / "src-tauri" / "src" / "lib.rs").read_text(encoding="utf-8")
    assert "ui_lang_is_zh" in shell and "GetUserDefaultUILanguage" in shell
    for label in ("打开 Lingxi", "登录时启动 Lingxi", "退出 Lingxi"):
        assert label in shell, f"tray label {label!r} missing"


def test_model_output_and_user_text_are_never_translated():
    """The dictionary maps English UI strings, so a reply that happens to quote
    one ('Overview') must not come back as 概览. The reply/user subtrees and
    code are skipped wholesale."""
    skip = re.search(r"const SKIP_CLASSES = \[([^\]]*)\]", ENGINE)
    assert skip, "SKIP_CLASSES is gone — nothing stops the pass touching a reply"
    for cls in ("bubble", "r", "mdcode"):
        assert f'"{cls}"' in skip.group(1), f".{cls} must be skipped"
    assert '"CODE"' in ENGINE and '"PRE"' in ENGINE
    # Setting a node's text is what a characterData observer would see; watching
    # it back would loop forever, so only childList may be observed.
    assert "characterData: true" not in ENGINE


def test_the_language_switch_exists_and_persists():
    settings_modal = (STATIC / "js" / "settings-modal.js").read_text(encoding="utf-8")
    assert "selectSettingsLang" in settings_modal
    assert re.search(r"^function setLang\(", ENGINE, re.MULTILINE)
    assert re.search(r"^function toggleLang\(", ENGINE, re.MULTILINE)
    assert "localStorage.setItem(LANG_KEY" in ENGINE
    # The server's LINGXI_LANG fills in only when the browser has no preference.
    assert re.search(r"^function adoptServerLang\(", ENGINE, re.MULTILINE)
    assert "adoptServerLang(D)" in MAIN


def test_chinese_gets_a_font_stack_and_no_latin_tracking():
    """Instrument Sans has no CJK glyphs; without a CJK face the browser picks
    a serif document font at small sizes. Tracking and uppercase are Latin
    devices and read as a broken word on hanzi."""
    assert 'html[data-lang="zh"]' in CSS
    block = CSS[CSS.index('html[data-lang="zh"]'):]
    assert "PingFang SC" in block and "Microsoft YaHei" in block
    assert "letter-spacing:0" in block
    # The rail switches the Chinese sidebar to 概/网/循, not the English initials.
    assert "dataset.short" in ENGINE
    assert "dataset.lang" in ENGINE or 'dataset["lang"]' in ENGINE
