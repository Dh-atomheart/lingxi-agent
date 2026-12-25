"""DETERMINISTIC EVAL — the repaired right-hand Workbench contracts.

The pure Node tests cover registries and API helpers; these checks pin the
layout and wiring that made the live pane unusable: one scrolling surface per
tab, the Changes pane's column order and class names, lazy Files loading, the
single-pane file flow, the Side Chat frame, and the narrow tab fallback.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "lingxi" / "ops" / "static"


def _read(rel: str) -> str:
    return (STATIC / rel).read_text(encoding="utf-8")


def test_workbench_layer_loads_after_the_message_layer():
    html = _read("index.html")
    pos = [html.index(p) for p in (
        "/static/style.css", "/static/desktop-theme.css",
        "/static/chat-experience.css", "/static/workbench.css",
    )]
    assert pos == sorted(pos)
    css = _read("workbench.css")
    assert "#lx-workbench .lx-wb-body" in css
    assert "overflow: hidden" in css
    assert "box-shadow: 0" not in css and "box-shadow: 0px" not in css
    assert not re.search(r"#[0-9a-fA-F]{3,8}\b", css), "use design tokens"


def test_tasks_and_side_chat_fill_their_tab_without_a_giant_toolbar():
    css = _read("workbench.css")
    assert "#lx-workbench .lx-wb-tasks-bar" in css
    tasks_bar = css[css.index("#lx-workbench .lx-wb-tasks-bar"):]
    assert "flex: 0 0 auto" in tasks_bar[: tasks_bar.index("}")]
    assert "#lx-workbench .lx-wb-tasks-top" in css
    tasks_top = css[css.index("#lx-workbench .lx-wb-tasks-top"):]
    top_rule = tasks_top[: tasks_top.index("}")]
    assert "flex: 1 1 auto" in top_rule and "flex-direction: column" in top_rule
    assert "#lx-workbench .lx-wb-tasks-view" in css
    # .lx-side used to have no rule at all; .lx-side-chat was styled instead.
    side = css[css.index("#lx-workbench .lx-side {"):]
    assert "flex-direction: column" in side[: side.index("}")]
    tasktop = _read("js/tasktop.js")
    assert 'class="lx-tg-viewport" style="height:' in tasktop
    assert "Math.max(220, Math.min(520, layout.height + 24))" in tasktop
    tasks = _read("js/workbench-tasks.js")
    assert "S.tfPinned" in tasks and "fitTransform" in tasks
    assert "vpEl.clientWidth" in tasks and "autoTf" in tasks


def test_changes_has_no_class_collision_and_graph_rows_are_real_rows():
    git = _read("js/workbench-git.js")
    css = _read("workbench.css")
    assert 'class="lx-wb-git-statuspane"' in git
    assert 'class="lx-wb-git-status" data-git-status' not in git
    assert 'class="lx-wb-git-commitmain' in git
    assert 'class="lx-wb-git-commit\' +' not in git, "the old textarea class returned to commit rows"
    assert "#lx-workbench .lx-wb-git-statuspane" in css
    assert "#lx-workbench .lx-wb-git-top" in css
    top_rule = css[css.index("#lx-workbench .lx-wb-git-top"):]
    top_rule = top_rule[: top_rule.index("}")]
    assert "flex-direction: column" in top_rule
    assert "align-items: stretch" in top_rule
    assert "position: absolute" in css[
        css.index("#lx-workbench .lx-wb-git-graphinner > .lx-wb-git-svg"):
    ][:200]
    assert "height: 30px" in css[css.index("#lx-workbench .lx-wb-git-commitmain {"):][:600]
    assert "#lx-workbench .lx-wb-git-split" in css
    split_rule = css[css.index("#lx-workbench .lx-wb-git-split {"):]
    assert "height: 12px" in split_rule[: split_rule.index("}")]


def test_files_load_lazily_and_open_in_one_pane_flow():
    files = _read("js/workbench-files.js")
    assert '"fs.tree", { root: rootKind, paths: [parent], depth: 1 }' in files
    assert "en.parent" in files and "return ep === parent;" in files
    assert "ensurePathLoaded" in files and "ensureDirLoaded" in files
    assert "expandAncestors" not in files and "S.entries" not in files
    assert "[data-wb-layout-toggle]" in files and "backButtonHtml" in files
    assert 'classList.toggle("has-file"' in files
    assert 'data-wb-action="back"' in files
    css = _read("workbench.css")
    assert '#lx-workbench .lx-wb-files[data-layout="merged"].has-file .lx-wb-files-tree' in css
    assert '#lx-workbench .lx-wb-files[data-layout="merged"]:not(.has-file) .lx-wb-files-preview' in css
    # Old code turned the name-mode result line into `undefined:0`.
    assert "var hasLine = h.line != null && Number(h.line) > 0;" in files


def test_clues_and_tasks_do_not_show_raw_backend_errors():
    tasks = _read("js/workbench-tasks.js")
    assert "window.lingxiDaemonMode" in tasks
    assert "not a run list" in tasks and "Daemon run history appears in the desktop app." in tasks
    clues = _read("js/workbench-clues.js")
    assert "memoryOpen: false" in clues
    assert 'a === "toggle-memory"' in clues
    assert "if (col) clue.collection_id = col.id;" in clues
    assert "else if (colName) clue.collection = colName;" in clues
    assert "else clue.collection_id = null;" in clues


def test_cancelled_workbench_rpc_stops_the_fetch_and_tabs_keep_active_visible():
    workbench = _read("js/workbench.js")
    util = _read("js/util.js")
    assert "postJSON(url, body, headers = {}, signal = undefined)" in util
    assert "if (signal) init.signal = signal;" in util
    assert 'postJSON("/api/workbench", { method: method, params: params || {} }, {}, signal)' in workbench
    assert "activeBtn.scrollIntoView" in workbench
    css = _read("workbench.css")
    assert "container-type: inline-size" in css
    assert "@container (max-width: 405px)" in css
    assert ".lx-wb-tab-lbl" in css
