"""DETERMINISTIC EVAL — the Alma-inspired message page and composer motion.

The Node suite in desktop/tests/chat-experience.test.mjs pins the pure fold,
caret and escaping contracts. These checks pin the wiring that a static page
cannot recover from if it drifts: both chat surfaces load the shared layer,
the stream feeds the activity model, and the history endpoint gives rows the
timestamp their footer draws.
"""

from __future__ import annotations

import re
from pathlib import Path

from evals.helpers import ScriptedClient, make_lingxi
from lingxi.ops.dashboard import _thread_history

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "lingxi" / "ops" / "static"


def _read(name: str) -> str:
    return (STATIC / name).read_text(encoding="utf-8")


def _no_comments(css: str) -> str:
    return re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)


def test_both_chat_surfaces_load_the_shared_experience_layer():
    index = _read("index.html")
    embed = _read("embed.html")
    for html in (index, embed):
        for asset in (
            "/static/chat-experience.css",
            "/static/js/composer-motion.js",
            "/static/js/chat-experience.js",
        ):
            assert asset in html, f"{asset} missing from a chat surface"
        assert html.index("/static/style.css") < html.index("/static/chat-experience.css")
        assert html.index("/static/js/render.js") < html.index("/static/js/composer-motion.js")
        assert html.index("/static/js/composer-motion.js") < html.index("/static/js/chat-experience.js")
    assert index.index("/static/desktop-theme.css") < index.index("/static/chat-experience.css")


def test_chat_experience_css_keeps_the_visual_contract_and_tokens():
    css = _no_comments(_read("chat-experience.css"))
    for selector in (
        ".lx-msg-assistant",
        ".lx-msg-user .bubble",
        ".lx-fold-body",
        ".lx-fold.is-open > .lx-fold-body",
        ".lx-act-head",
        ".lx-step-head",
        ".lx-foot",
        ".lx-chat-jump",
        ".lx-caret.is-gliding",
        ".chatbar.is-streaming::after",
    ):
        assert selector in css, f"{selector} is missing from the message surface"
    assert "grid-template-rows: 0fr" in css and "grid-template-rows: 1fr" in css
    assert "transition: transform 120ms cubic-bezier(0.22, 1, 0.36, 1)" in css
    assert "@keyframes lxCaretBlink" in css and "1.2s" in css
    assert "@keyframes lxCompArc" in css and "3s linear infinite" in css
    assert "prefers-reduced-motion: reduce" in css
    assert 'html[data-motion="reduce"]' in css
    assert "box-shadow" not in css, "the message layer separates with rules, not shadows"
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", css), "use design tokens, not colour literals"
    assert "url(" not in css, "no remote or bundled assets in this layer"


def test_chat_stream_feeds_activity_and_keeps_message_identity():
    render = _read("js/render.js")
    chat = _read("js/chat-experience.js")
    caret = _read("js/composer-motion.js")
    assert re.search(r'^function renderChatLog\(', render, re.MULTILINE)
    assert "if (typeof lxChatLogHtml === \"function\") return lxChatLogHtml();" in render
    assert "if (typeof lxChatSyncLogs === \"function\")" in render
    assert 'if (i && typeof initComposerMotion === "function") initComposerMotion(i);' in render
    assert "lxChatMarkEntry(beforeSend, CHAT.length)" in render
    assert 'else if (ev.kind === "tool_start")' in render
    assert 'pending.activeTool = {tool:' in render
    assert "call_id: ev.call_id || \"\", duration_ms: ev.duration_ms" in render
    assert "if (pending.pending) syncChatLogs()" in render
    # The keyed patcher and in-place fold state are the anti-flicker mechanism.
    assert "function lxChatSyncLogs()" in chat
    assert "function lxChatPatchActivity(" in chat
    assert "LX_CHAT_UI.folds[key]" in chat
    assert "lxChatFoldOpen(key, model.defaultOpen)" in chat
    assert "grid-template-rows" not in chat, "motion stays in CSS, not repeated in JS"
    # Caret customisation never replaces the real textarea, and it stops for
    # reduced motion and selection ranges.
    assert "function initComposerMotion(" in caret
    assert "document.activeElement === ta" in caret
    assert "selectionStart === ta.selectionEnd" in caret
    assert "function lxCaretCalm(" in caret
    assert "caret.classList.add(\"is-gliding\")" in caret
    assert "caret.classList.add(\"is-rest\")" in caret


def test_history_rows_carry_the_timestamp_their_footer_shows(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "home"))
    app = make_lingxi(tmp_path / "home", client=ScriptedClient([]))
    app.conn.execute(
        "INSERT INTO chat_log (role, content, session_id, source) VALUES ('user','hi','t','dashboard')"
    )
    app.conn.execute(
        "INSERT INTO chat_log (role, content, session_id, source) VALUES ('assistant','hello','t','dashboard')"
    )
    app.conn.commit()
    rows = _thread_history(app.conn, "t")
    assert [r["role"] for r in rows] == ["user", "assistant"]
    assert rows[0]["ts"] and rows[1]["ts"], "both rows carry created_at as ts"
    assert rows[0]["ts"] == rows[1]["ts"]
