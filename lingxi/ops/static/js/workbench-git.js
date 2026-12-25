// lingxi dashboard — WP-D Changes tab: source control + read-only lane graph.
// Classic <script>. Pure gitAssignLanes() is Node-VM safe; every RPC goes
// through wbCall() in workbench.js. git.graph is read-only: the branch select
// only passes a query parameter and never checks out / switches / fetches.

function gitAssignLanes(commits){
  var list = Array.isArray(commits) ? commits : [];
  var lanes = [];                 // expected commit hash per lane (undefined = free)
  var rows = [];
  var allEdges = [];
  var maxLane = 0;
  var MAX = 8;
  for (var i = 0; i < list.length; i++){
    var c = list[i] || {};
    var hash = String(c.hash != null ? c.hash : (c.sha != null ? c.sha : (c.rev != null ? c.rev : ("c" + i))));
    var parents = Array.isArray(c.parents) ? c.parents.map(String) : [];
    var lane = lanes.indexOf(hash);
    if (lane < 0){
      lane = lanes.indexOf(undefined);
      if (lane < 0){
        if (lanes.length < MAX) lane = lanes.length;
        else lane = MAX - 1;
      }
    }
    lanes[lane] = undefined;
    var row = Object.assign({}, c, { hash: hash, lane: lane, parentLanes: [], edges: [] });
    for (var pi = 0; pi < parents.length; pi++){
      var p = parents[pi];
      var pl = lanes.indexOf(p);
      if (pi === 0 && pl < 0){
        // The first parent continues straight down the commit's own lane.
        lanes[lane] = p;
        pl = lane;
      } else if (pl < 0){
        var free = lanes.indexOf(undefined);
        if (free < 0){
          if (lanes.length < MAX) free = lanes.length;
          else free = MAX - 1;
        }
        lanes[free] = p;
        pl = free;
      }
      row.parentLanes.push(pl);
      row.edges.push({ from: lane, to: pl, hash: p, index: pi });
      if (lane > maxLane) maxLane = lane;
      if (pl > maxLane) maxLane = pl;
    }
    allEdges = allEdges.concat(row.edges);
    rows.push(row);
  }
  rows.edges = allEdges;
  rows.maxLane = Math.min(MAX - 1, maxLane);
  rows.laneCount = Math.min(MAX, Math.max(1, maxLane + 1));
  return rows;
}

var LX_WB_GIT = (function(){
  "use strict";
  var S = null;
  var lastCount = 0;
  var LANE_W = 14, ROW_H = 30, GRAPH_PAD = 8;

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function L(en, zz){ return zh() ? zz : en; }
  function escH(v){
    if (typeof esc === "function") return esc(v);
    return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]; });
  }
  function num(v){ var n = Number(v); return Number.isFinite(n) ? n : 0; }
  function errText(e){
    if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.errorText) return LX_WORKBENCH.errorText(e);
    return (e && e.message) || String(e);
  }
  function isAbort(e){ return !!e && (e.name === "AbortError" || /abort/i.test(String(e.message || e))); }
  function toastMsg(m){
    if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.toast) LX_WORKBENCH.toast(m);
    else if (typeof toast === "function") toast(m);
  }
  function sc(q){ return q && typeof CSS !== "undefined" && CSS.escape ? CSS.escape(q) : String(q == null ? "" : q).replace(/["\\]/g, "\\$&"); }

  // ── diff rendering ───────────────────────────────────────────────────────
  function diffHtml(diff, truncated){
    var lines = String(diff == null ? "" : diff).split("\n");
    var html = lines.map(function(l){
      var cls = "lx-wb-diff-line";
      if (/^\+\+\+|^---/.test(l)) cls += " lx-wb-diff-file";
      else if (/^@@/.test(l)) cls += " lx-wb-diff-hunk";
      else if (l.charAt(0) === "+") cls += " lx-wb-diff-add";
      else if (l.charAt(0) === "-") cls += " lx-wb-diff-del";
      else if (/^diff --git|^index |^new file|^deleted file|^similarity |^rename /.test(l)) cls += " lx-wb-diff-meta";
      return '<div class="' + cls + '">' + (escH(l) || " ") + '</div>';
    }).join("");
    return '<div class="lx-wb-diff" role="region" aria-label="' + L("Unified diff", "统一差异") + '">' + html + '</div>' +
      (truncated ? '<div class="lx-wb-diff-note">' + L("Diff truncated by the server.", "差异已被服务器截断。") + '</div>' : "");
  }
  function diffKey(scope, path, rev){ return scope + "|" + (rev || "") + "|" + (path || ""); }
  function scopeForEntry(group){ return group === "staged" ? "staged" : "unstaged"; }

  // ── tab registration ─────────────────────────────────────────────────────
  function registerAll(){
    if (!LX_WORKBENCH || registerAll._done) return;
    registerAll._done = true;
    LX_WORKBENCH.registerTab({
      id: "changes", order: 30, labelEn: "Changes", labelZh: "变更",
      iconSvg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><path d="M6 9v9a3 3 0 0 0 3 3h6"/><circle cx="18" cy="18" r="3"/><path d="M18 15V6a3 3 0 0 0-3-3H9"/></svg>',
      badgeFn: function(){ return lastCount > 0 ? { text: String(lastCount), tone: "warn", title: L("Changed files", "变更文件") } : null; },
      mount: mountTab, patch: patchTab, unmount: unmountTab, renderPrefs: renderPrefs
    });
  }

  // ── mount ────────────────────────────────────────────────────────────────
  function mountTab(root, ctx){
    var prefs = ctx.getPrefs() || {};
    S = {
      ctx: ctx, root: root, wrap: null, statusEl: null, graphEl: null, graphPaneEl: null, scPaneEl: null,
      sessionStarted: Date.now(), filter: "all", status: null, statusError: null, statusLoading: false,
      collapsed: { staged: false, unstaged: false, untracked: false },
      diffs: {}, openDiff: null, diffLoading: null,
      message: "", suggest: null, commitBusy: false,
      graph: null, graphError: null, graphLoading: false, branch: "", branches: [], graphSeq: 0,
      commitDetail: null, commitDetailRev: null, commitDetailLoading: false, commitFileOpen: null,
      splitPct: Math.max(25, Math.min(75, num(prefs.splitPct) || 48))
    };
    root.innerHTML =
      '<div class="lx-wb-git">' +
        '<div class="lx-wb-git-top" data-git-top>' +
          '<div class="lx-wb-git-head">' +
            '<div class="lx-wb-git-titlewrap"><span class="lx-wb-git-title">' + L("Source Control", "源代码管理") + '</span><span class="lx-wb-git-branch" data-git-branch-label></span></div>' +
            '<div class="lx-wb-git-headacts">' +
              '<div class="lx-wb-seg lx-wb-git-filter" role="group" aria-label="' + L("Change filter", "变更筛选") + '">' +
                '<button type="button" class="lx-wb-segbtn" data-git-filter="all">' + L("All Changes", "全部变更") + '</button>' +
                '<button type="button" class="lx-wb-segbtn" data-git-filter="session">' + L("This Session", "本次会话") + '</button>' +
              '</div>' +
              '<button type="button" class="lx-wb-iconbtn" data-git-action="refresh" title="' + L("Refresh status", "刷新状态") + '" aria-label="' + L("Refresh status", "刷新状态") + '">' +
                '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>' +
            '</div>' +
          '</div>' +
          '<div class="lx-wb-git-statuspane" data-git-status>' + '<div class="lx-wb-tree-note">' + L("Loading…", "加载中…") + '</div></div>' +
          '<div class="lx-wb-git-commitbox">' +
            '<textarea class="lx-wb-git-msg" data-git-msg rows="2" placeholder="' + L("Commit message (staged changes only; never pushes)", "提交信息（仅提交已暂存变更，绝不推送）") + '" aria-label="' + L("Commit message", "提交信息") + '"></textarea>' +
            '<div class="lx-wb-git-commitacts">' +
              '<button type="button" class="btn btn-sm btn-secondary" data-git-action="suggest">' + L("Generate with AI", "AI 生成") + '</button>' +
              '<button type="button" class="btn btn-sm btn-tertiary" data-git-action="suggest-cancel" hidden>' + L("Cancel", "取消") + '</button>' +
              '<button type="button" class="btn btn-sm btn-primary" data-git-action="commit">' + L("Commit", "提交") + '</button>' +
              '<span class="lx-wb-git-commitnote" data-git-commitnote></span>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="lx-wb-git-split" data-wb-git-split role="separator" aria-orientation="horizontal" tabindex="0" aria-label="' + L("Resize source control and graph", "调整源代码管理与提交图高度") + '"></div>' +
        '<div class="lx-wb-git-graphpane" data-git-graphpane>' +
          '<div class="lx-wb-git-graphhead">' +
            '<span class="lx-wb-git-title">' + L("Git Graph", "提交图") + '<span class="lx-wb-git-readonly">' + L("read-only", "只读") + '</span></span>' +
            '<label class="lx-wb-git-branchpick"><span class="lx-wb-sr">' + L("Filter by branch", "按分支筛选") + '</span>' +
              '<select class="lx-wb-git-branchsel" data-git-branch aria-label="' + L("Filter by branch (does not checkout)", "按分支筛选（不会切换分支）") + '"><option value="">' + L("All branches", "全部分支") + '</option></select></label>' +
            '<button type="button" class="lx-wb-iconbtn" data-git-action="graph-refresh" title="' + L("Refresh graph", "刷新提交图") + '" aria-label="' + L("Refresh graph", "刷新提交图") + '">' +
              '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>' +
          '</div>' +
          '<div class="lx-wb-git-graph" data-git-graph>' + '<div class="lx-wb-tree-note">' + L("Loading…", "加载中…") + '</div></div>' +
        '</div>' +
      '</div>';
    S.wrap = root.querySelector(".lx-wb-git");
    S.statusEl = root.querySelector("[data-git-status]");
    S.graphEl = root.querySelector("[data-git-graph]");
    S.graphPaneEl = root.querySelector("[data-git-graphpane]");
    S.scPaneEl = root.querySelector("[data-git-top]");
    applySplit();
    renderFilter();
    updateCommitNote();

    ctx.listen(root, "click", onClick);
    ctx.listen(root, "input", onInput);
    ctx.listen(root, "change", onChange);
    ctx.listen(root, "keydown", onKeydown);
    ctx.listen(root, "pointerdown", onPointerDown);
    loadStatus();
    loadGraph();
  }
  function unmountTab(){
    if (S && S.suggest && S.suggest.abort){ try { S.suggest.abort.abort(); } catch (e) { /* ignore */ } }
    S = null;
  }
  function patchTab(ctx, reason){
    if (!S) return;
    if (reason === "prefs"){
      var p = ctx.getPrefs() || {};
      var pct = Math.max(25, Math.min(75, num(p.splitPct) || 48));
      if (pct !== S.splitPct){ S.splitPct = pct; applySplit(); }
    }
  }
  function renderPrefs(host, pctx){
    var p = pctx.getPrefs() || {};
    var pct = Math.max(25, Math.min(75, num(p.splitPct) || 48));
    host.innerHTML = '<div class="lx-wb-prefs-row"><span>' + L("Source Control height", "源代码管理区域高度") + '</span>' +
      '<span class="lx-wb-prefs-value">' + Math.round(pct) + '%</span></div>' +
      '<div class="lx-wb-prefs-note">' + L("Drag the divider between Source Control and Git Graph to change this. The graph is read-only; the branch picker only filters history.", "拖动源代码管理与提交图之间的分隔条可调整。提交图只读；分支选择仅用于筛选历史。") + '</div>';
  }
  function applySplit(){
    if (!S || !S.scPaneEl) return;
    S.scPaneEl.style.height = S.splitPct + "%";
    S.scPaneEl.style.flex = "0 0 auto";
  }
  function saveSplit(){
    if (!S) return;
    try { S.ctx.setPrefs({ splitPct: S.splitPct }); } catch (e) { /* ignore */ }
  }
  function onPointerDown(e){
    if (!S) return;
    var h = e.target && e.target.closest ? e.target.closest("[data-wb-git-split]") : null;
    if (!h) return;
    e.preventDefault();
    var startY = e.clientY, startPct = S.splitPct, wrap = S.wrap;
    var height = wrap && wrap.getBoundingClientRect ? wrap.getBoundingClientRect().height : 600;
    if (!height) height = 600;
    function move(ev){
      if (!S) return;
      var pct = startPct + ((ev.clientY - startY) / height) * 100;
      S.splitPct = Math.max(25, Math.min(75, pct));
      applySplit();
    }
    function up(){
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      saveSplit();
    }
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  }
  function onKeydown(e){
    if (!S) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown"){
      var h = e.target && e.target.closest ? e.target.closest("[data-wb-git-split]") : null;
      if (h){
        e.preventDefault();
        S.splitPct = Math.max(25, Math.min(75, S.splitPct + (e.key === "ArrowDown" ? 4 : -4)));
        applySplit(); saveSplit();
      }
    }
  }

  // ── status ───────────────────────────────────────────────────────────────
  async function loadStatus(){
    if (!S) return;
    var ctx = S.ctx;
    S.statusLoading = true;
    renderStatus();
    try {
      var res = await wbCall("git.status", { session_started_ms: S.sessionStarted }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.status = res; S.statusError = null; S.statusLoading = false;
      lastCount = (res.staged || []).length + (res.unstaged || []).length + (res.untracked || []).length;
      renderStatus();
      updateBranchLabel();
      if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.refreshBadges) LX_WORKBENCH.refreshBadges();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.statusLoading = false; S.statusError = errText(e); S.status = null;
      renderStatus();
    }
  }
  function updateBranchLabel(){
    if (!S) return;
    var el = S.wrap && S.wrap.querySelector("[data-git-branch-label]");
    if (!el) return;
    var st = S.status;
    if (!st){ el.textContent = ""; return; }
    var bits = [];
    if (st.branch) bits.push(st.branch);
    if (st.detached) bits.push(L("detached", "游离 HEAD"));
    if (st.ahead) bits.push("↑" + st.ahead);
    if (st.behind) bits.push("↓" + st.behind);
    el.textContent = bits.join(" ");
  }
  function renderStatus(){
    if (!S || !S.statusEl) return;
    if (S.statusError){
      S.statusEl.innerHTML = '<div class="lx-wb-tree-note lx-wb-error">' + escH(S.statusError) + '</div>';
      updateCommitNote(); return;
    }
    if (!S.status){
      S.statusEl.innerHTML = '<div class="lx-wb-tree-note">' + (S.statusLoading ? L("Loading…", "加载中…") : L("No status", "没有状态")) + '</div>';
      return;
    }
    var st = S.status;
    var groups = [
      { id: "staged", title: L("Staged", "已暂存"), items: st.staged || [], scope: "staged" },
      { id: "unstaged", title: L("Changes", "变更"), items: st.unstaged || [], scope: "unstaged" },
      { id: "untracked", title: L("Untracked", "未跟踪"), items: st.untracked || [], scope: "unstaged" }
    ];
    if (S.filter === "session"){
      groups.forEach(function(g){ g.items = g.items.filter(function(it){ return !!it.in_session; }); });
    }
    var total = groups.reduce(function(n, g){ return n + g.items.length; }, 0);
    var html = "";
    if (!total){
      html += '<div class="lx-wb-git-clean">' + (S.filter === "session" ? L("No files changed in this session.", "本次会话没有更改文件。") : L("Working tree clean.", "工作区干净。")) + '</div>';
    }
    groups.forEach(function(g){
      if (!g.items.length) return;
      var open = !S.collapsed[g.id];
      html += '<div class="lx-wb-git-group" data-git-group="' + g.id + '">' +
        '<button type="button" class="lx-wb-git-grouphead" data-git-toggle="' + g.id + '" aria-expanded="' + (open ? "true" : "false") + '">' +
          '<span class="lx-wb-tree-chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span>' +
          '<span class="lx-wb-git-grouptitle">' + g.title + '</span><span class="lx-wb-git-groupcount">' + g.items.length + '</span></button>';
      if (open){
        html += '<div class="lx-wb-git-list">' + g.items.map(function(it){
          return renderEntry(it, g.id, g.scope);
        }).join("") + '</div>';
      }
      html += '</div>';
    });
    S.statusEl.innerHTML = html;
    updateCommitNote();
  }
  function renderEntry(it, group, scope){
    var path = it.path || "";
    var key = diffKey(scope, path, "");
    var open = S.openDiff === key;
    var d = S.diffs[key];
    var statusLetter = it.status || (group === "untracked" ? "U" : "M");
    var actions = "";
    if (group === "staged"){
      actions = '<button type="button" class="lx-wb-minibtn" data-git-action="unstage" data-git-path="' + escH(path) + '">' + L("Unstage", "取消暂存") + '</button>';
    } else {
      actions = '<button type="button" class="lx-wb-minibtn" data-git-action="stage" data-git-path="' + escH(path) + '">' + L("Stage", "暂存") + '</button>' +
        '<button type="button" class="lx-wb-minibtn lx-wb-danger" data-git-action="discard" data-git-path="' + escH(path) + '" data-git-untracked="' + (group === "untracked" ? "1" : "0") + '">' + L("Discard", "丢弃") + '</button>';
    }
    var body = "";
    if (open){
      if (S.diffLoading === key && !d) body = '<div class="lx-wb-diff-loading">' + L("Loading diff…", "加载差异中…") + '</div>';
      else if (d && d.error) body = '<div class="lx-wb-diff-note lx-wb-error">' + escH(d.error) + '</div>';
      else if (d) body = diffHtml(d.diff, d.truncated);
    }
    return '<div class="lx-wb-git-item' + (open ? " open" : "") + '">' +
      '<div class="lx-wb-git-row">' +
        '<button type="button" class="lx-wb-git-difftoggle" data-git-diff="' + escH(key) + '" data-git-path="' + escH(path) + '" data-git-scope="' + scope + '" aria-expanded="' + (open ? "true" : "false") + '" title="' + L("Show unified diff", "显示统一差异") + '">' +
          '<span class="lx-wb-tree-chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span>' +
          '<span class="lx-wb-git-statusbadge">' + escH(statusLetter) + '</span>' +
          '<span class="lx-wb-git-path" title="' + escH(path) + '">' + escH(it.old_path ? it.old_path + " → " + path : path) + '</span>' +
          (it.in_session ? '<span class="lx-wb-git-session" title="' + L("Modified during this session", "本次会话期间修改") + '">' + L("session", "会话") + '</span>' : "") +
        '</button>' +
        '<span class="lx-wb-git-rowacts">' + actions + '</span>' +
      '</div>' + (body ? '<div class="lx-wb-git-diffbody">' + body + '</div>' : "") + '</div>';
  }
  async function toggleDiff(scope, path, rev){
    if (!S) return;
    var key = diffKey(scope, path, rev || "");
    if (S.openDiff === key){ S.openDiff = null; renderStatus(); renderGraph(); renderCommitDetail(); return; }
    S.openDiff = key;
    renderStatus(); renderGraph(); renderCommitDetail();
    if (S.diffs[key] && !S.diffs[key].error) return;
    var ctx = S.ctx;
    S.diffLoading = key;
    renderStatus(); renderGraph(); renderCommitDetail();
    try {
      var params = { path: path, scope: scope };
      if (scope === "commit") params.rev = rev;
      var res = await wbCall("git.diff", params, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.diffs[key] = { diff: res.diff || "", truncated: !!res.truncated };
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.diffs[key] = { error: errText(e) };
    }
    if (S.diffLoading === key) S.diffLoading = null;
    renderStatus(); renderGraph(); renderCommitDetail();
  }
  function updateCommitNote(){
    if (!S || !S.wrap) return;
    var note = S.wrap.querySelector("[data-git-commitnote]");
    var commitBtn = S.wrap.querySelector('[data-git-action="commit"]');
    var staged = S.status ? (S.status.staged || []).length : 0;
    if (commitBtn) commitBtn.disabled = !S.message.trim() || staged === 0 || S.commitBusy;
    var sugg = S.wrap.querySelector('[data-git-action="suggest"]');
    var cancel = S.wrap.querySelector('[data-git-action="suggest-cancel"]');
    if (sugg) sugg.disabled = staged === 0 || !!(S.suggest && S.suggest.loading);
    if (cancel) cancel.hidden = !(S.suggest && S.suggest.loading);
    if (!note) return;
    if (S.suggest && S.suggest.loading) note.textContent = L("Generating…", "正在生成…");
    else if (S.suggest && S.suggest.error) note.textContent = S.suggest.error;
    else if (S.commitBusy) note.textContent = L("Committing…", "正在提交…");
    else note.textContent = staged ? L("Staged files: ", "已暂存文件：") + staged : L("Stage a change to commit.", "请先暂存变更再提交。");
  }
  async function generateMessage(){
    if (!S || (S.suggest && S.suggest.loading)) return;
    var ctx = S.ctx;
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    S.suggest = { loading: true, abort: ctrl, error: "" };
    updateCommitNote();
    try {
      var res = await wbCall("git.suggest_message", { lang: zh() ? "zh" : "en" }, ctrl ? { signal: ctrl.signal } : undefined);
      if (!S || S.ctx !== ctx) return;
      S.suggest = { loading: false, abort: null, error: "" };
      S.message = res.message || (res.subject ? res.subject + (res.body ? "\n\n" + res.body : "") : "");
      var ta = S.wrap.querySelector("[data-git-msg]");
      if (ta) ta.value = S.message;
      updateCommitNote();
    } catch (e) {
      if (!S || S.ctx !== ctx) return;
      if (isAbort(e) || (e && e.name === "AbortError")){ S.suggest = { loading: false, abort: null, error: "" }; updateCommitNote(); return; }
      S.suggest = { loading: false, abort: null, error: errText(e) };
      updateCommitNote();
    }
  }
  function cancelSuggest(){
    if (!S || !S.suggest) return;
    if (S.suggest.abort){ try { S.suggest.abort.abort(); } catch (e) { /* ignore */ } }
    S.suggest = { loading: false, abort: null, error: "" };
    updateCommitNote();
  }
  async function commit(){
    if (!S || S.commitBusy) return;
    var msg = S.message.trim();
    if (!msg){ toastMsg(L("Write a commit message first.", "请先填写提交信息。")); return; }
    var ctx = S.ctx;
    S.commitBusy = true;
    updateCommitNote();
    try {
      var res = await wbCall("git.commit", { message: msg }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.commitBusy = false;
      S.message = "";
      var ta = S.wrap.querySelector("[data-git-msg]");
      if (ta) ta.value = "";
      toastMsg(L("Committed ", "已提交 ") + String(res.commit || "").slice(0, 10));
      S.diffs = {}; S.openDiff = null;
      await loadStatus();
      loadGraph();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.commitBusy = false;
      S.suggest = { loading: false, abort: null, error: errText(e) };
      updateCommitNote();
      toastMsg(errText(e));
    }
  }
  async function gitAction(action, path, untracked){
    if (!S) return;
    var ctx = S.ctx;
    try {
      if (action === "stage"){
        await wbCall("git.stage", { paths: [path] }, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Staged ", "已暂存 ") + path);
      } else if (action === "unstage"){
        await wbCall("git.unstage", { paths: [path] }, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Unstaged ", "已取消暂存 ") + path);
      } else if (action === "discard"){
        var label = untracked ? L("Delete this untracked file permanently? ", "永久删除此未跟踪文件？") : L("Discard all changes to this file? This cannot be undone. ", "丢弃此文件的全部更改？此操作不可撤销。");
        if (!window.confirm(label + path)) return;
        await wbCall("git.discard", { paths: [path], confirm: true }, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Discarded ", "已丢弃 ") + path);
      }
      if (!S || S.ctx !== ctx) return;
      S.diffs = {}; S.openDiff = null;
      await loadStatus();
      loadGraph();
    } catch (e) {
      if (isAbort(e)) return;
      toastMsg(errText(e));
    }
  }

  // ── graph ────────────────────────────────────────────────────────────────
  async function loadGraph(){
    if (!S) return;
    var ctx = S.ctx;
    var seq = ++S.graphSeq;
    S.graphLoading = true;
    renderGraph();
    try {
      var params = { limit: 80 };
      if (S.branch) params.branch = S.branch;
      var res = await wbCall("git.graph", params, { signal: ctx.signal });
      if (!S || S.ctx !== ctx || seq !== S.graphSeq) return;
      S.graphLoading = false;
      S.graph = res;
      S.graphError = null;
      S.branches = Array.isArray(res.branches) ? res.branches : [];
      renderBranchSelect();
      renderGraph();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx || seq !== S.graphSeq) return;
      S.graphLoading = false; S.graphError = errText(e); S.graph = null;
      renderGraph();
    }
  }
  function renderBranchSelect(){
    if (!S || !S.wrap) return;
    var sel = S.wrap.querySelector("[data-git-branch]");
    if (!sel) return;
    var branches = S.branches.slice();
    if (S.branch && branches.indexOf(S.branch) < 0) branches.unshift(S.branch);
    sel.innerHTML = '<option value="">' + L("All branches", "全部分支") + '</option>' + branches.map(function(b){
      return '<option value="' + escH(b) + '"' + (b === S.branch ? " selected" : "") + '>' + escH(b) + '</option>';
    }).join("");
  }
  function graphSvg(rows, width, height){
    var n = rows.length;
    var maxLane = 0;
    rows.forEach(function(r){ if (r.lane > maxLane) maxLane = r.lane; (r.parentLanes || []).forEach(function(l){ if (l > maxLane) maxLane = l; }); });
    maxLane = Math.min(7, maxLane);
    var gw = GRAPH_PAD * 2 + (maxLane + 1) * LANE_W;
    var idx = {};
    rows.forEach(function(r, i){ if (idx[r.hash] == null) idx[r.hash] = i; });
    var paths = [];
    rows.forEach(function(r, i){
      var x1 = GRAPH_PAD + r.lane * LANE_W + LANE_W / 2, y1 = i * ROW_H + ROW_H / 2;
      (r.edges || []).forEach(function(edge){
        var j = idx[edge.hash];
        var x2, y2;
        if (j != null && j > i){
          x2 = GRAPH_PAD + rows[j].lane * LANE_W + LANE_W / 2;
          y2 = j * ROW_H + ROW_H / 2;
        } else {
          x2 = GRAPH_PAD + edge.to * LANE_W + LANE_W / 2;
          y2 = height - 2;
        }
        var d;
        if (Math.abs(x1 - x2) < 0.5) d = "M" + x1 + " " + y1 + " L" + x2 + " " + y2;
        else {
          var dy = Math.max(10, (y2 - y1) * 0.5);
          d = "M" + x1 + " " + y1 + " C" + x1 + " " + (y1 + dy) + " " + x2 + " " + (y2 - dy) + " " + x2 + " " + y2;
        }
        paths.push('<path class="lx-wb-git-edge lx-wb-git-lane-' + (edge.from % 8) + '" d="' + d + '" fill="none"/>');
      });
    });
    var dots = rows.map(function(r, i){
      return '<circle class="lx-wb-git-dot lx-wb-git-lane-' + (r.lane % 8) + '" cx="' + (GRAPH_PAD + r.lane * LANE_W + LANE_W / 2) + '" cy="' + (i * ROW_H + ROW_H / 2) + '" r="4"/>';
    }).join("");
    return { width: gw, height: Math.max(ROW_H, n * ROW_H), svg: '<svg class="lx-wb-git-svg" width="' + gw + '" height="' + Math.max(ROW_H, n * ROW_H) + '" viewBox="0 0 ' + gw + ' ' + Math.max(ROW_H, n * ROW_H) + '" aria-hidden="true">' + paths.join("") + dots + '</svg>' };
  }
  function renderGraph(){
    if (!S || !S.graphEl) return;
    if (S.graphError){
      S.graphEl.innerHTML = '<div class="lx-wb-tree-note lx-wb-error">' + escH(S.graphError) + '</div>' + renderCommitDetailHtml();
      return;
    }
    if (!S.graph){
      S.graphEl.innerHTML = '<div class="lx-wb-tree-note">' + (S.graphLoading ? L("Loading…", "加载中…") : L("No commits", "没有提交")) + '</div>';
      return;
    }
    var commits = Array.isArray(S.graph.commits) ? S.graph.commits : [];
    if (!commits.length){
      S.graphEl.innerHTML = '<div class="lx-wb-tree-note">' + L("No commits for this filter.", "此筛选条件下没有提交。") + '</div>' + renderCommitDetailHtml();
      return;
    }
    var rows = gitAssignLanes(commits);
    var g = graphSvg(rows, 0, 0);
    var html = '<div class="lx-wb-git-graphwrap"><div class="lx-wb-git-graphinner">' + g.svg + '<div class="lx-wb-git-commitlist">';
    rows.forEach(function(r){
      var refs = Array.isArray(r.refs) ? r.refs : [];
      var active = S.commitDetailRev === r.hash;
      html += '<button type="button" class="lx-wb-git-commitmain' + (active ? " on" : "") + '" data-git-commit="' + escH(r.hash) + '" aria-expanded="' + (active ? "true" : "false") + '">' +
        '<span class="lx-wb-git-subject">' + escH(r.subject || r.message || "") + '</span>' +
        (refs.length ? '<span class="lx-wb-git-refs">' + refs.slice(0, 5).map(function(ref){ return '<span class="lx-wb-git-ref">' + escH(ref) + '</span>'; }).join("") + '</span>' : "") +
        '<span class="lx-wb-git-commitmeta"><span class="lx-wb-git-hash">' + escH(r.short || String(r.hash).slice(0, 8)) + '</span><span class="lx-wb-git-author">' + escH(r.author || "") + '</span><span>' + escH(r.rel_time || r.date || "") + '</span></span></button>';
    });
    html += '</div></div>' + renderCommitDetailHtml() + '</div>';
    if (S.graph.truncated) html += '<div class="lx-wb-diff-note">' + L("Graph truncated to the most recent commits.", "提交图已截断为最近提交。") + '</div>';
    S.graphEl.innerHTML = html;
    var list = S.graphEl.querySelector(".lx-wb-git-commitlist");
    if (list){ list.style.paddingLeft = (g.width + 4) + "px"; list.style.minHeight = g.height + "px"; }
  }
  function renderCommitDetailHtml(){
    if (!S || !S.commitDetailRev) return "";
    if (S.commitDetailLoading) return '<div class="lx-wb-git-detail"><div class="lx-wb-tree-note">' + L("Loading commit…", "加载提交中…") + '</div></div>';
    var d = S.commitDetail;
    if (!d) return "";
    var c = d.commit || {};
    var files = Array.isArray(d.files) ? d.files : [];
    var filesHtml = files.map(function(f){
      var key = diffKey("commit", f.path, S.commitDetailRev);
      var open = S.openDiff === key;
      var dd = S.diffs[key];
      return '<div class="lx-wb-git-detailfile' + (open ? " open" : "") + '">' +
        '<button type="button" class="lx-wb-git-filebtn" data-git-commitfile="' + escH(f.path) + '" aria-expanded="' + (open ? "true" : "false") + '">' +
          '<span class="lx-wb-git-statusbadge">' + escH(f.status || "M") + '</span><span class="lx-wb-git-path">' + escH(f.path) + '</span>' +
          '<span class="lx-wb-git-adddel"><span class="lx-wb-git-add">+' + num(f.additions) + '</span> <span class="lx-wb-git-del">-' + num(f.deletions) + '</span></span>' +
          (f.binary ? '<span class="lx-wb-git-binary">' + L("binary", "二进制") + '</span>' : "") + '</button>' +
        (open ? (S.diffLoading === key && !dd ? '<div class="lx-wb-diff-loading">' + L("Loading diff…", "加载差异中…") + '</div>' : (dd && dd.error ? '<div class="lx-wb-diff-note lx-wb-error">' + escH(dd.error) + '</div>' : (dd ? diffHtml(dd.diff, dd.truncated) : ""))) : "") +
        '</div>';
    }).join("");
    return '<div class="lx-wb-git-detail" data-git-detail>' +
      '<div class="lx-wb-git-detailhead"><span class="lx-wb-git-hash">' + escH(c.short || String(c.hash || "").slice(0, 8)) + '</span><span class="lx-wb-git-detailmsg">' + escH(c.subject || "") + '</span></div>' +
      '<div class="lx-wb-git-detailmeta">' + escH(c.author || "") + ' · ' + escH(c.date || "") + ' · ' + files.length + ' ' + L("files", "个文件") + '</div>' +
      (c.body ? '<pre class="lx-wb-git-commitbody">' + escH(c.body) + '</pre>' : "") +
      '<div class="lx-wb-git-detailfiles">' + (filesHtml || '<div class="lx-wb-tree-note">' + L("No changed files.", "没有变更文件。") + '</div>') + '</div></div>';
  }
  function renderCommitDetail(){
    if (!S || !S.graphEl) return;
    var existing = S.graphEl.querySelector("[data-git-detail]");
    if (existing){
      var tmp = document.createElement("div");
      tmp.innerHTML = renderCommitDetailHtml();
      var fresh = tmp.firstElementChild;
      if (fresh) existing.replaceWith(fresh); else existing.remove();
    } else renderGraph();
  }
  async function openCommit(hash){
    if (!S) return;
    if (S.commitDetailRev === hash && !S.openDiff){ S.commitDetailRev = null; S.commitDetail = null; renderGraph(); return; }
    var ctx = S.ctx;
    S.commitDetailRev = hash; S.commitDetail = null; S.commitDetailLoading = true; S.commitFileOpen = null; S.openDiff = null;
    renderGraph();
    try {
      var res = await wbCall("git.commit_detail", { rev: hash }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx || S.commitDetailRev !== hash) return;
      S.commitDetailLoading = false; S.commitDetail = res;
      renderGraph();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.commitDetailLoading = false; S.commitDetail = { commit: { hash: hash, subject: "" }, files: [], error: errText(e) };
      renderGraph();
      toastMsg(errText(e));
    }
  }

  // ── events ───────────────────────────────────────────────────────────────
  function onClick(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var el;
    if ((el = t.closest("[data-git-filter]"))){
      var f = el.getAttribute("data-git-filter") === "session" ? "session" : "all";
      if (f !== S.filter){ S.filter = f; renderFilter(); renderStatus(); }
      return;
    }
    if ((el = t.closest("[data-git-toggle]"))){
      var gid = el.getAttribute("data-git-toggle");
      S.collapsed[gid] = !S.collapsed[gid];
      renderStatus();
      return;
    }
    if ((el = t.closest("[data-git-action]"))){
      var a = el.getAttribute("data-git-action");
      if (a === "refresh"){ loadStatus(); return; }
      if (a === "graph-refresh"){ loadGraph(); return; }
      if (a === "suggest"){ generateMessage(); return; }
      if (a === "suggest-cancel"){ cancelSuggest(); return; }
      if (a === "commit"){ commit(); return; }
      if (a === "stage" || a === "unstage" || a === "discard"){
        gitAction(a, el.getAttribute("data-git-path"), el.getAttribute("data-git-untracked") === "1");
        return;
      }
      return;
    }
    if ((el = t.closest("[data-git-diff]"))){
      var scope = el.getAttribute("data-git-scope") || "unstaged";
      toggleDiff(scope, el.getAttribute("data-git-path"), "");
      return;
    }
    if ((el = t.closest("[data-git-commit]"))){
      openCommit(el.getAttribute("data-git-commit"));
      return;
    }
    if ((el = t.closest("[data-git-commitfile]"))){
      var path = el.getAttribute("data-git-commitfile");
      if (S.commitDetailRev) toggleDiff("commit", path, S.commitDetailRev);
      return;
    }
  }
  function renderFilter(){
    if (!S || !S.wrap) return;
    var btns = S.wrap.querySelectorAll("[data-git-filter]");
    for (var i = 0; i < btns.length; i++){
      var on = btns[i].getAttribute("data-git-filter") === S.filter;
      btns[i].classList.toggle("on", on);
      btns[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  function onInput(e){
    if (!S) return;
    var t = e.target;
    if (t && t.hasAttribute && t.hasAttribute("data-git-msg")){
      S.message = t.value || "";
      updateCommitNote();
    }
  }
  function onChange(e){
    if (!S) return;
    var t = e.target;
    if (t && t.hasAttribute && t.hasAttribute("data-git-branch")){
      S.branch = t.value || "";
      loadGraph();
    }
  }

  var api = {
    _registerAll: registerAll,
    refresh: function(){ if (S){ loadStatus(); loadGraph(); } },
    assignLanes: gitAssignLanes
  };
  return api;
})();

(function bootGit(){
  function boot(){
    if (typeof LX_WORKBENCH === "undefined" || !LX_WORKBENCH || typeof LX_WORKBENCH.registerTab !== "function") return;
    if (LX_WB_GIT && typeof LX_WB_GIT._registerAll === "function") LX_WB_GIT._registerAll();
  }
  if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH) boot();
  else if (typeof globalThis !== "undefined"){
    globalThis.__lxWbPendingBoots = globalThis.__lxWbPendingBoots || [];
    globalThis.__lxWbPendingBoots.push(boot);
  }
})();
