// lingxi dashboard — WP-D Tasks tab: context mini-bar, TaskTop/RunGraph/RunTree,
// node detail popover, and the bottom Runs & Schedules drawer.
// Classic <script>. TaskTop functions come from WP-B's tasktop.js (used
// defensively); workbench RPC goes through wbCall(). The daemon runs list uses
// the existing GET /api/v1/runs endpoint (one fetch site, reported to WP-F).

var LX_WB_TASKS = (function(){
  "use strict";
  var S = null;

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function L(en, zz){ return zh() ? zz : en; }
  function escH(v){
    if (typeof esc === "function") return esc(v);
    return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]; });
  }
  function num(v){ var n = Number(v); return Number.isFinite(n) ? n : null; }
  function fmtK(n){
    var x = num(n); if (x == null) return "—";
    if (x >= 1e6) return (x / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (x >= 1e3) return (x / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(x));
  }
  function fmtMs(n){ var x = num(n); return x == null ? "—" : Math.round(x) + " ms"; }
  function fmtWhen(s){
    if (!s) return "—";
    var d = new Date(s);
    if (!Number.isFinite(d.getTime())) return String(s);
    try { return d.toLocaleString(); } catch (e) { return String(s); }
  }
  function errText(e){
    if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.errorText) return LX_WORKBENCH.errorText(e);
    return (e && e.message) || String(e);
  }
  function isAbort(e){ return !!e && (e.name === "AbortError" || /abort/i.test(String(e.message || e))); }
  function toastMsg(m){
    if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.toast) LX_WORKBENCH.toast(m);
    else if (typeof toast === "function") toast(m);
  }

  // ── tab registration ─────────────────────────────────────────────────────
  function registerAll(){
    if (!LX_WORKBENCH || registerAll._done) return;
    registerAll._done = true;
    LX_WORKBENCH.registerTab({
      id: "tasks", order: 10, labelEn: "Tasks", labelZh: "任务",
      iconSvg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="9" y="15" width="6" height="6" rx="1"/><path d="M6 9v3h12V9M12 12v3"/></svg>',
      badgeFn: function(){
        try { if (typeof RUNFLOW !== "undefined" && RUNFLOW && RUNFLOW.active) return { text: "1", tone: "live", title: L("Run active", "运行中") }; } catch (e) { /* ignore */ }
        return null;
      },
      mount: mountTab, patch: patchTab, unmount: unmountTab, renderPrefs: renderPrefs
    });
  }

  // ── context mini-bar (reuses contextviz when present) ────────────────────
  function ctxState(){
    try { if (typeof _cvCurrentState === "function") return _cvCurrentState(); } catch (e) { /* fall through */ }
    var rf = (typeof RUNFLOW !== "undefined") ? RUNFLOW : null;
    var llms = rf && Array.isArray(rf.llms) ? rf.llms : [];
    var last = llms.length ? llms[llms.length - 1] : null;
    var inflight = rf && rf.inFlight && rf.inFlight.context ? rf.inFlight.context : null;
    return {
      rf: rf, llms: llms, lastLl: last,
      layers: (last && last.context_layers) || (inflight && inflight.layers) || null,
      chars: last && last.context_chars != null ? last.context_chars : (inflight && inflight.chars != null ? inflight.chars : null),
      countedIn: last && last.in != null ? last.in : null
    };
  }
  function renderContextBar(){
    if (!S || !S.ctxEl) return;
    var st = ctxState();
    var layers = st.layers && typeof st.layers === "object" ? st.layers : null;
    var keys = ["system", "tools", "memory", "results", "chat"];
    var extra = layers ? Object.keys(layers).filter(function(k){ return keys.indexOf(k) < 0; }) : [];
    var allKeys = keys.concat(extra);
    var total = 0;
    if (layers) allKeys.forEach(function(k){ total += Math.max(0, Number(layers[k]) || 0); });
    var segs = "";
    if (total > 0){
      segs = allKeys.map(function(k){
        var v = Math.max(0, Number(layers[k]) || 0);
        if (!v) return "";
        return '<span class="lx-wb-ctx-seg lx-wb-ctx-seg-' + escH(k) + '" data-ctx-seg="' + escH(k) + '" title="' + escH(k + ": " + fmtK(v) + " chars") + '"></span>';
      }).join("");
    }
    var hasChars = st.chars != null;
    var hasTok = st.countedIn != null;
    var est = hasChars ? "Estimated · " + fmtK(st.chars) + " chars" : "Estimated · — chars";
    var tok = hasTok ? "Provider input · " + fmtK(st.countedIn) + " tok" : "Provider input · —";
    S.ctxEl.innerHTML =
      '<button type="button" class="lx-wb-ctxbar" data-tasks-action="open-observability" title="' + L("Open Observability for the full context breakdown", "在可观测性中查看完整上下文构成") + '">' +
        '<span class="lx-wb-ctxbar-head"><span class="lx-wb-ctxbar-title">' + L("Context", "上下文") + '</span>' +
          '<span class="lx-wb-ctxbar-labels"><span class="lx-wb-ctx-est">' + escH(est) + '</span><span class="lx-wb-ctx-tok">' + escH(tok) + '</span></span></span>' +
        '<span class="lx-wb-ctxbar-track' + (total > 0 ? "" : " empty") + '" role="img" aria-label="' + escH(total > 0 ? L("Context composition by layer", "上下文分层构成") : L("No context measurement yet", "尚无上下文测量")) + '">' + segs + '</span>' +
        (total > 0 ? '<span class="lx-wb-ctxbar-legend">' + allKeys.filter(function(k){ return (Number(layers[k]) || 0) > 0; }).map(function(k){
          return '<span class="lx-wb-ctx-key"><i class="lx-wb-ctx-swatch lx-wb-ctx-seg-' + escH(k) + '" aria-hidden="true"></i>' + escH(k) + ' ' + fmtK(layers[k]) + '</span>';
        }).join("") + '</span>' : '<span class="lx-wb-ctxbar-empty">' + L("No context measurement yet — send a message to see the layers.", "尚无上下文测量——发送一条消息后查看分层。") + '</span>') +
      '</button>';
    if (total > 0){
      var els = S.ctxEl.querySelectorAll("[data-ctx-seg]");
      for (var i = 0; i < els.length; i++){
        var k = els[i].getAttribute("data-ctx-seg");
        var pct = Math.max(0, Math.min(100, (Math.max(0, Number(layers[k]) || 0) / total) * 100));
        els[i].style.width = pct.toFixed(2) + "%";
      }
    }
  }

  // ── TaskTop model helpers ────────────────────────────────────────────────
  function runflowSnapshot(){
    try { if (typeof RUNFLOW !== "undefined" && RUNFLOW) return RUNFLOW; } catch (e) { /* ignore */ }
    return null;
  }
  function hasRun(rf){
    if (!rf) return false;
    return !!(rf.active || rf.started || rf.ended || (rf.phase && rf.phase !== "idle") || (Array.isArray(rf.llms) && rf.llms.length) || (Array.isArray(rf.tools) && rf.tools.length));
  }
  function hasTasktop(){
    return (typeof taskTopRender === "function") || (typeof runGraphHtml === "function") || (typeof runTreeHtml === "function");
  }
  function fallbackNodes(rf){
    var out = [];
    if (!rf) return out;
    if (rf.prompt) out.push({ id: "prompt", kind: "run", label: String(rf.prompt).slice(0, 80), status: rf.active ? "running" : "done" });
    (rf.llms || []).forEach(function(l, i){
      out.push({ id: "llm:" + (i + 1), kind: "llm", label: l.model || ("LLM " + (i + 1)), status: l.pending ? "running" : "done",
        ttftMs: l.ttft_ms, durationMs: l.duration_ms, usage: { in: l.in, out: l.out, cache_read: l.cache_read },
        context_layers: l.context_layers, context_chars: l.context_chars, model: l.model, iteration: i + 1 });
    });
    (rf.tools || []).forEach(function(t, i){
      out.push({ id: "tool:" + (t.call_id || t.callId || i), kind: "tool", label: t.tool || t.name || "tool",
        status: t.status === "error" || t.status === "failed" ? "error" : "done", durationMs: t.duration_ms || t.durationMs,
        workspaceRel: t.workspaceRel || t.workspace_rel || t.workspace });
    });
    return out;
  }
  function collectNodes(model){
    var out = [];
    function add(arr){ if (Array.isArray(arr)) arr.forEach(function(n){ if (n && n.id) out.push(n); }); }
    if (S && S.layout && Array.isArray(S.layout.nodes)) add(S.layout.nodes);
    if (model){
      if (model.run) add(model.run.nodes);
      add(model.nodes);
      if (Array.isArray(model.workflowRuns)) model.workflowRuns.forEach(function(w){ add(w.nodes); });
    }
    if (S && S.fallbackNodes) add(S.fallbackNodes);
    return out;
  }
  function findNode(id){
    var nodes = collectNodes(S && S.model);
    for (var i = 0; i < nodes.length; i++) if (String(nodes[i].id) === String(id)) return nodes[i];
    return null;
  }

  // ── render top ───────────────────────────────────────────────────────────
  function renderTop(){
    if (!S || !S.topEl) return;
    var rf = runflowSnapshot();
    var view = S.view;
    var width = Math.max(240, (S.topEl.clientWidth || 340));
    S.viewEl.innerHTML = "";
    if (!hasRun(rf)){
      S.layout = null; S.model = rf; S.fallbackNodes = [];
      S.viewEl.innerHTML = '<div class="lx-wb-tasks-empty"><div class="lx-wb-empty-title">' + L("No active or recent run yet", "尚无活跃或最近运行") + '</div>' +
        '<div class="lx-wb-empty-hint">' + L("Send a message in the main chat. Its live run appears here as a TaskTop graph (or a tree in narrow panes). Scheduled tasks stay in the Runs & Schedules drawer below and are never drawn as run nodes.", "在主对话中发送消息，其运行会以 TaskTop 图（窄栏时为树）显示在此处。定时任务保留在下方“运行与计划”抽屉中，绝不会被画成运行节点。") + '</div></div>';
      updateZoomLabel(); updateToolbar();
      return;
    }
    var model = rf;
    if (S.folded && typeof taskTopFoldSettled === "function"){
      try { var folded = taskTopFoldSettled(model); if (folded) model = folded; } catch (e) { /* keep unfolded */ }
    }
    S.model = model;
    var layout = null;
    if (typeof taskTopLayout === "function"){
      try { layout = taskTopLayout(model, width, { view: view }); } catch (e) { layout = null; }
    }
    S.layout = layout;
    S.fallbackNodes = fallbackNodes(rf);
    var html = "";
    try {
      if (typeof taskTopRender === "function"){
        html = taskTopRender(model, { view: view, width: width, transform: S.tf });
      } else if (view === "tree" && typeof runTreeHtml === "function"){
        html = runTreeHtml(model, { width: width });
      } else if (typeof runGraphHtml === "function"){
        html = runGraphHtml(model, { width: width, transform: S.tf, view: view });
      } else if (typeof runLineHtml === "function"){
        html = runLineHtml(model);
      }
    } catch (e) { html = ""; }
    if (!html){
      html = fallbackHtml(view, rf);
    }
    S.viewEl.innerHTML = html;
    if (view === "graph" && layout && !S.tfPinned && typeof fitTransform === "function"){
      // Fit the first paint (and any live growth) inside the actual viewport.
      // The old initial 100% camera clipped the right column at this width.
      var vpEl = S.viewEl.querySelector(".lx-tg-viewport");
      if (vpEl && vpEl.clientWidth > 0 && vpEl.clientHeight > 0){
        try {
          var autoTf = fitTransform(
            { width: vpEl.clientWidth, height: vpEl.clientHeight },
            { width: layout.width, height: layout.height },
            { maxK: 1 }
          );
          S.tf = clampTfLocal(autoTf);
          var innerEl = S.viewEl.querySelector(".lx-tg-inner");
          if (innerEl){
            innerEl.style.transform = "translate(" + S.tf.x + "px, " + S.tf.y + "px) scale(" + S.tf.k + ")";
            if (innerEl.setAttribute){
              innerEl.setAttribute("data-tx", String(S.tf.x));
              innerEl.setAttribute("data-ty", String(S.tf.y));
              innerEl.setAttribute("data-scale", String(S.tf.k));
            }
          }
        } catch (e) { /* keep the renderer's transform */ }
      }
    }
    updateZoomLabel();
    updateToolbar();
  }
  function fallbackHtml(view, rf){
    var nodes = fallbackNodes(rf);
    if (!nodes.length) return '<div class="lx-wb-tasks-empty"><div class="lx-wb-empty-hint">' + L("No run nodes yet.", "尚无运行节点。") + '</div></div>';
    return '<div class="lx-wb-task-fallback" data-wb-task-fallback><div class="lx-wb-task-fallback-note">' + L("TaskTop layout engine is not loaded; showing a compact fallback list.", "TaskTop 布局引擎尚未加载，显示紧凑回退列表。") + '</div>' +
      '<div class="lx-wb-task-fallback-list' + (view === "tree" ? " tree" : "") + '">' + nodes.map(function(n){
        return '<button type="button" class="lx-wb-task-fallback-node lx-wb-task-status-' + escH(n.status || "unknown") + '" data-node-id="' + escH(n.id) + '">' +
          '<span class="lx-wb-task-fallback-kind">' + escH(n.kind) + '</span><span class="lx-wb-task-fallback-label">' + escH(n.label || n.id) + '</span>' +
          '<span class="lx-wb-task-fallback-status">' + escH(n.status || "") + '</span></button>';
      }).join("") + '</div></div>';
  }
  function updateZoomLabel(){
    if (!S || !S.wrap) return;
    var el = S.wrap.querySelector("[data-tasks-zoom]");
    if (el) el.textContent = Math.round((S.tf.k || 1) * 100) + "%";
  }
  function updateToolbar(){
    if (!S || !S.wrap) return;
    var btns = S.wrap.querySelectorAll("[data-tasks-view]");
    for (var i = 0; i < btns.length; i++){
      var on = btns[i].getAttribute("data-tasks-view") === S.view;
      btns[i].classList.toggle("on", on);
      btns[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
    var fold = S.wrap.querySelector('[data-tasks-action="fold"]');
    if (fold){
      fold.setAttribute("aria-pressed", S.folded ? "true" : "false");
      fold.classList.toggle("on", S.folded);
      fold.disabled = typeof taskTopFoldSettled !== "function";
    }
    var hasT = hasTasktop();
    var zoomBtns = S.wrap.querySelectorAll('[data-tasks-action="zoom-in"],[data-tasks-action="zoom-out"],[data-tasks-action="zoom-reset"],[data-tasks-action="fit"]');
    for (var j = 0; j < zoomBtns.length; j++) zoomBtns[j].disabled = !hasT || S.view !== "graph";
  }

  // ── zoom / fit ───────────────────────────────────────────────────────────
  function clampTfLocal(tf){
    var k = Math.max(0.45, Math.min(1.85, Number(tf.k) || 1));
    return { x: Number(tf.x) || 0, y: Number(tf.y) || 0, k: k };
  }
  function zoomBy(factor){
    if (!hasTasktop() || S.view !== "graph") return;
    S.tfPinned = true;
    var vp = { width: (S.topEl.clientWidth || 340), height: (S.viewEl.clientHeight || 320) };
    if (typeof taskTopZoomAt === "function"){
      try { S.tf = clampTfLocal(taskTopZoomAt(S.tf, factor, { x: vp.width / 2, y: vp.height / 2 })); renderTop(); return; } catch (e) { /* fall through */ }
    }
    S.tf = clampTfLocal({ x: S.tf.x, y: S.tf.y, k: S.tf.k * factor });
    renderTop();
  }
  function resetZoom(){
    if (!hasTasktop()) return;
    S.tfPinned = true;
    S.tf = { x: 0, y: 0, k: 1 };
    renderTop();
  }
  function fitView(){
    if (!hasTasktop() || S.view !== "graph") return;
    S.tfPinned = true;
    var vpEl = S.viewEl.querySelector(".lx-tg-viewport");
    var vp = { width: (vpEl && vpEl.clientWidth) || S.topEl.clientWidth || 340,
               height: (vpEl && vpEl.clientHeight) || S.viewEl.clientHeight || 320 };
    var content = S.layout ? { width: S.layout.width, height: S.layout.height } : null;
    if (content && typeof fitTransform === "function"){
      try { S.tf = clampTfLocal(fitTransform(vp, content)); renderTop(); return; } catch (e) { /* fall through */ }
    }
    S.tf = { x: 0, y: 0, k: 1 };
    renderTop();
  }

  // ── node detail popover ──────────────────────────────────────────────────
  function closeDetail(){
    var el = document.getElementById("lx-wb-node-detail");
    if (el) el.remove();
    S && (S.detailId = null);
  }
  function contextSummaryFor(node, rf){
    var layers = node.context_layers || node.contextLayers || (node.context && node.context.layers) || null;
    var chars = node.context_chars != null ? node.context_chars : (node.context && node.context.chars != null ? node.context.chars : null);
    if (!layers && node.kind === "llm"){
      var idx = (Number(node.iteration) || 1) - 1;
      var ll = rf && Array.isArray(rf.llms) ? rf.llms[idx] : null;
      if (ll){ layers = ll.context_layers || layers; if (chars == null) chars = ll.context_chars; }
    }
    if (!layers && node.kind === "llm" && rf && rf.inFlight && rf.inFlight.context && rf.inFlight.context.layers){
      layers = rf.inFlight.context.layers; if (chars == null) chars = rf.inFlight.context.chars;
    }
    if (!layers) return '<span class="lx-wb-detail-muted">' + L("No context layer data for this node.", "此节点没有上下文分层数据。") + '</span>';
    var bits = Object.keys(layers).filter(function(k){ return (Number(layers[k]) || 0) > 0; }).map(function(k){
      return '<span class="lx-wb-detail-ctxkey">' + escH(k) + ' <b>' + escH(fmtK(layers[k])) + '</b></span>';
    }).join("");
    return (chars != null ? '<div class="lx-wb-detail-chars">' + L("Context chars", "上下文字符") + ': ' + escH(fmtK(chars)) + '</div>' : "") +
      '<div class="lx-wb-detail-ctx">' + bits + '</div>';
  }
  function openDetail(nodeId, anchorEl){
    if (!S) return;
    var node = findNode(nodeId);
    if (!node) return;
    closeDetail();
    var rf = runflowSnapshot();
    var isDelegate = node.kind === "tool" && (String(node.name || node.label || "").indexOf("delegate_task") >= 0 || node.workspaceRel || node.workspace_rel);
    var rel = node.workspaceRel || node.workspace_rel || node.workspace || "";
    var usage = node.usage;
    if ((!usage || (typeof usage === "object" && !Object.keys(usage).length)) && node.kind === "llm" && rf && Array.isArray(rf.llms)){
      var idx = (Number(node.iteration) || 1) - 1, ll = rf.llms[idx];
      if (ll) usage = { in: ll.in, out: ll.out, cache_read: ll.cache_read };
    }
    var usageText = "—";
    if (usage && typeof usage === "object"){
      var parts = [];
      Object.keys(usage).forEach(function(k){ if (usage[k] != null && usage[k] !== "") parts.push(k + " " + (typeof usage[k] === "number" ? fmtK(usage[k]) : String(usage[k]))); });
      usageText = parts.length ? parts.join(" · ") : "—";
    } else if (usage != null && usage !== "") usageText = String(usage);
    var ttft = node.ttftMs != null ? node.ttftMs : node.ttft_ms;
    var dur = node.durationMs != null ? node.durationMs : node.duration_ms;
    var el = document.createElement("div");
    el.id = "lx-wb-node-detail";
    el.className = "lx-wb-node-detail";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", L("Task node detail", "任务节点详情"));
    el.innerHTML =
      '<div class="lx-wb-detail-head"><span class="lx-wb-detail-kind">' + escH(node.kind || "node") + '</span>' +
        '<span class="lx-wb-detail-title">' + escH(node.label || node.name || node.id) + '</span>' +
        '<button type="button" class="lx-wb-iconbtn" data-tasks-detail="close" aria-label="' + L("Close", "关闭") + '">×</button></div>' +
      '<dl class="lx-wb-detail-grid">' +
        '<dt>' + L("Status", "状态") + '</dt><dd>' + escH(node.status || "—") + '</dd>' +
        '<dt>TTFT</dt><dd>' + escH(fmtMs(ttft)) + '</dd>' +
        '<dt>' + L("Duration", "耗时") + '</dt><dd>' + escH(fmtMs(dur)) + '</dd>' +
        '<dt>' + L("Usage", "用量") + '</dt><dd>' + escH(usageText) + '</dd>' +
        (node.model || node.name ? '<dt>' + L("Model / tool", "模型 / 工具") + '</dt><dd>' + escH(node.model || node.name) + '</dd>' : "") +
        (node.iteration ? '<dt>' + L("Iteration", "迭代") + '</dt><dd>' + escH(String(node.iteration)) + '</dd>' : "") +
        (node.errorSummary ? '<dt>' + L("Error", "错误") + '</dt><dd class="lx-wb-error">' + escH(node.errorSummary) + '</dd>' : "") +
      '</dl>' +
      '<div class="lx-wb-detail-section"><div class="lx-wb-detail-sub">' + L("Context layers", "上下文分层") + '</div>' + contextSummaryFor(node, rf) + '</div>' +
      (isDelegate && rel ? '<div class="lx-wb-detail-section"><button type="button" class="btn btn-sm btn-primary" data-tasks-open-file="' + escH(rel) + '">' + L("Open deliverables in Files tab", "在文件页签打开交付物") + '</button>' +
        '<div class="lx-wb-detail-rel">' + escH(rel) + '</div></div>' : "");
    document.body.appendChild(el);
    S.detailId = nodeId;
    // Anchor beside the clicked node, clamped inside the viewport.
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var w = el.offsetWidth || 300, h = el.offsetHeight || 260;
    var r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
    var left = r ? r.right + 8 : (vw - w) / 2;
    if (left + w > vw - 8) left = r ? Math.max(8, r.left - w - 8) : 8;
    left = Math.max(8, Math.min(left, vw - w - 8));
    var top = r ? r.top : 80;
    top = Math.max(8, Math.min(top, vh - h - 8));
    el.style.left = left + "px";
    el.style.top = top + "px";
  }

  // ── runs & schedules drawer ──────────────────────────────────────────────
  function loadRuns(){
    if (!S) return;
    var ctx = S.ctx;
    if (!(typeof window !== "undefined" && window.lingxiDaemonMode)){
      S.runsAvailable = false;
      S.runsLoading = false;
      S.runsError = null;
      S.runs = [];
      renderDrawer();
      return;
    }
    S.runsAvailable = true;
    S.runsLoading = true; S.runsError = null;
    renderDrawer();
    if (typeof fetch !== "function"){ S.runsLoading = false; S.runsError = L("fetch unavailable", "fetch 不可用"); renderDrawer(); return; }
    fetch("/api/v1/runs?limit=10", { method: "GET" }).then(function(res){
      if (!res.ok) throw Object.assign(new Error("HTTP " + res.status), { code: res.status === 404 ? "unavailable" : "network_error" });
      if (!(res.headers && (res.headers.get("content-type") || "").indexOf("json") >= 0))
        throw Object.assign(new Error("not a run list"), { code: "unavailable" });
      return res.json();
    }).then(function(data){
      if (!S || S.ctx !== ctx) return;
      S.runsLoading = false;
      S.runs = Array.isArray(data && data.runs) ? data.runs : [];
      S.runsError = null;
      renderDrawer();
    }).catch(function(e){
      if (!S || S.ctx !== ctx) return;
      S.runsLoading = false;
      S.runs = [];
      S.runsError = (e && e.code === "unavailable") ? L("Daemon runs are not available in this dashboard mode.", "此仪表盘模式下无法获取守护进程运行。") : errText(e);
      renderDrawer();
    });
  }
  function schedules(){
    try { if (typeof D !== "undefined" && D && D.schedule && Array.isArray(D.schedule.tasks)) return D.schedule.tasks; } catch (e) { /* ignore */ }
    return [];
  }
  function outboxItems(){
    try { if (typeof D !== "undefined" && D && Array.isArray(D.outbox)) return D.outbox; } catch (e) { /* ignore */ }
    return [];
  }
  function statusBadge(status){
    var s = String(status || "").toLowerCase();
    var tone = s === "done" || s === "succeeded" || s === "completed" ? "ok" : (s === "error" || s === "failed" ? "bad" : (s === "running" ? "live" : "neutral"));
    return '<span class="lx-wb-run-status lx-wb-run-status-' + tone + '">' + escH(status || "unknown") + '</span>';
  }
  function renderDrawer(){
    if (!S || !S.drawerEl) return;
    var runs = S.runs || [];
    var tasks = schedules().filter(function(t){ return t && t.enabled; });
    var outbox = outboxItems();
    var header = '<button type="button" class="lx-wb-runs-head" data-tasks-action="toggle-drawer" aria-expanded="' + (S.drawerOpen ? "true" : "false") + '">' +
      '<span class="lx-wb-tree-chev" aria-hidden="true">' + (S.drawerOpen ? "▾" : "▸") + '</span>' +
      '<span class="lx-wb-runs-title">' + L("Runs & Schedules", "运行与计划") + '</span>' +
      '<span class="lx-wb-runs-counts">' + L("daemon", "守护") + ' ' + (S.runsLoading ? "…" : runs.length) + ' · ' + L("enabled schedules", "已启用计划") + ' ' + tasks.length + '</span>' +
      '<span class="lx-wb-runs-hint">' + L("schedules are not run nodes", "计划不是运行节点") + '</span></button>';
    if (!S.drawerOpen){ S.drawerEl.innerHTML = header; return; }
    var runsHtml = "";
    if (S.runsError) runsHtml = '<div class="lx-wb-runs-note lx-wb-error">' + escH(S.runsError) + '</div>';
    else if (!S.runsAvailable) runsHtml = '<div class="lx-wb-runs-note">' + L("Daemon run history appears in the desktop app.", "守护进程运行记录在桌面应用中显示。") + '</div>';
    else if (S.runsLoading) runsHtml = '<div class="lx-wb-runs-note">' + L("Loading daemon runs…", "正在加载守护进程运行…") + '</div>';
    else if (!runs.length) runsHtml = '<div class="lx-wb-runs-note">' + L("No daemon runs recorded.", "没有守护进程运行记录。") + '</div>';
    else runsHtml = runs.map(function(r){
      var active = !r.terminal && !r.finished_at;
      return '<div class="lx-wb-run-row" data-run-id="' + escH(r.id) + '">' +
        '<span class="lx-wb-run-id" title="' + escH(r.id) + '">' + escH(String(r.id || "").slice(0, 8)) + '</span>' + statusBadge(r.status) +
        '<span class="lx-wb-run-meta">' + escH(r.source || "") + ' · ' + escH(fmtWhen(r.created_at)) + '</span>' +
        (r.error ? '<span class="lx-wb-run-error" title="' + escH(r.error) + '">' + escH(String(r.error).slice(0, 80)) + '</span>' : "") +
        (active ? '<button type="button" class="lx-wb-minibtn lx-wb-danger" data-runs-cancel="' + escH(r.id) + '">' + L("Cancel", "取消") + '</button>' : "") +
        '</div>';
    }).join("");
    var tasksHtml = "";
    if (!tasks.length) tasksHtml = '<div class="lx-wb-runs-note">' + L("No enabled scheduled tasks.", "没有已启用的定时任务。") + '</div>';
    else tasksHtml = tasks.map(function(t){
      var last = t.last_error ? L("last error: ", "上次错误：") + String(t.last_error) : (t.last_run_at ? L("last run ", "上次运行 ") + fmtWhen(t.last_run_at) + (t.failures ? " · " + t.failures + " " + L("failures", "次失败") : "") : L("never run", "从未运行"));
      return '<div class="lx-wb-sched-row" data-schedule-id="' + escH(t.id) + '">' +
        '<div class="lx-wb-sched-main"><span class="lx-wb-sched-id">#' + escH(t.id) + '</span><span class="lx-wb-sched-prompt" title="' + escH(t.prompt || "") + '">' + escH(String(t.prompt || "").slice(0, 140)) + '</span>' +
          '<span class="lx-wb-sched-meta"><span class="lx-wb-sched-when">' + escH(t.schedule || "") + '</span><span>' + L("next", "下次") + ' ' + escH(fmtWhen(t.next_run_at)) + '</span><span>' + escH(last) + '</span></span></div>' +
        '<div class="lx-wb-sched-acts">' +
          '<button type="button" class="lx-wb-minibtn" data-schedule-run="' + escH(t.id) + '">' + L("Run soon", "立即执行") + '</button>' +
          '<button type="button" class="lx-wb-minibtn" data-outbox-open="' + escH(t.id) + '">' + L("Outbox", "发件箱") + '</button>' +
        '</div></div>';
    }).join("");
    S.drawerEl.innerHTML = header +
      '<div class="lx-wb-runs-body">' +
        '<div class="lx-wb-runs-tools"><button type="button" class="lx-wb-minibtn" data-tasks-action="refresh-drawer">' + L("Refresh", "刷新") + '</button>' +
          '<span class="lx-wb-runs-outboxcount">' + L("outbox files", "发件箱文件") + ': ' + outbox.length + '</span></div>' +
        '<div class="lx-wb-runs-section"><div class="lx-wb-runs-sub">' + L("Daemon runs", "守护进程运行") + '</div>' + runsHtml + '</div>' +
        '<div class="lx-wb-runs-section"><div class="lx-wb-runs-sub">' + L("Scheduled tasks (enabled)", "定时任务（已启用）") + '</div>' + tasksHtml + '</div>' +
      '</div>';
  }
  function closeOutbox(){
    var el = document.getElementById("lx-wb-outbox-pop");
    if (el) el.remove();
  }
  function openOutbox(anchor){
    closeOutbox();
    var outbox = outboxItems();
    var el = document.createElement("div");
    el.id = "lx-wb-outbox-pop";
    el.className = "lx-wb-outbox-pop";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", L("Latest outbox output", "最新发件箱输出"));
    el.innerHTML = '<div class="lx-wb-outbox-head"><span>' + L("Latest outbox output", "最新发件箱输出") + '</span><button type="button" class="lx-wb-iconbtn" data-outbox-close aria-label="' + L("Close", "关闭") + '">×</button></div>' +
      (outbox.length ? outbox.slice(0, 4).map(function(o){
        return '<div class="lx-wb-outbox-item"><div class="lx-wb-outbox-name">' + escH(o.name || "") + '</div><pre class="lx-wb-outbox-text">' + escH(String(o.text || "")) + '</pre></div>';
      }).join("") : '<div class="lx-wb-runs-note">' + L("The outbox is empty.", "发件箱为空。") + '</div>') +
      '<div class="lx-wb-outbox-note">' + L("From /api/data D.outbox (latest 20 files, 400 chars each).", "来自 /api/data 的 D.outbox（最近 20 个文件，各 400 字符）。") + '</div>';
    document.body.appendChild(el);
    var r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 80, top: 100, bottom: 120 };
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var w = el.offsetWidth || 320, h = el.offsetHeight || 240;
    var left = Math.max(8, Math.min(r.left, vw - w - 8));
    var top = r.bottom + 6;
    if (top + h > vh - 8) top = Math.max(8, r.top - h - 6);
    el.style.left = left + "px"; el.style.top = top + "px";
  }
  function cancelRun(id){
    if (!S) return;
    if (typeof runCancel === "function"){
      Promise.resolve(runCancel(id)).then(function(){
        if (S){ toastMsg(L("Cancellation requested", "已请求取消")); loadRuns(); }
      }).catch(function(e){ toastMsg(errText(e)); });
    } else {
      toastMsg(L("Run cancellation is not available in this mode.", "此模式下无法取消运行。"));
    }
  }
  function runSchedule(id){
    if (!S) return;
    if (typeof scheduleAct === "function"){
      Promise.resolve(scheduleAct("run", id)).then(function(){ if (S) renderDrawer(); }).catch(function(e){ toastMsg(errText(e)); });
    } else {
      toastMsg(L("Schedule actions are not available.", "定时任务操作不可用。"));
    }
  }
  function refreshDrawer(){
    if (!S) return;
    loadRuns();
    if (typeof refresh === "function"){
      try { Promise.resolve(refresh()).then(function(){ if (S) renderDrawer(); }).catch(function(){}); } catch (e) { /* ignore */ }
    } else renderDrawer();
  }

  // ── mount / patch / unmount ──────────────────────────────────────────────
  function mountTab(root, ctx){
    var prefs = ctx.getPrefs() || {};
    var view = prefs.view === "tree" ? "tree" : (prefs.view === "graph" ? "graph" : "graph");
    S = {
      ctx: ctx, root: root, wrap: null, ctxEl: null, topEl: null, viewEl: null, drawerEl: null,
      view: view, folded: false, tf: { x: 0, y: 0, k: 1 }, tfPinned: false, layout: null, model: null, fallbackNodes: [],
      detailId: null, runs: [], runsLoading: false, runsError: null, drawerOpen: !!prefs.drawerOpen,
      lastSig: ""
    };
    root.innerHTML =
      '<div class="lx-wb-tasks">' +
        '<div class="lx-wb-tasks-ctx" data-tasks-ctx></div>' +
        '<div class="lx-wb-tasks-bar">' +
          '<div class="lx-wb-seg lx-wb-tasks-viewseg" role="group" aria-label="' + L("Task view", "任务视图") + '">' +
            '<button type="button" class="lx-wb-segbtn" data-tasks-view="graph">' + L("Graph", "图") + '</button>' +
            '<button type="button" class="lx-wb-segbtn" data-tasks-view="tree">' + L("Tree", "树") + '</button>' +
          '</div>' +
          '<button type="button" class="lx-wb-minibtn" data-tasks-action="fold" aria-pressed="false" title="' + L("Fold settled nodes", "折叠已结算节点") + '">' + L("Fold settled", "折叠已结算") + '</button>' +
          '<div class="lx-wb-zoom" role="group" aria-label="' + L("Zoom", "缩放") + '">' +
            '<button type="button" class="lx-wb-zoombtn" data-tasks-action="zoom-out" title="' + L("Zoom out", "缩小") + '" aria-label="' + L("Zoom out", "缩小") + '">−</button>' +
            '<button type="button" class="lx-wb-zoombtn lx-wb-zoomval" data-tasks-action="zoom-reset" title="' + L("Reset zoom to 100%", "重置为 100%") + '"><span data-tasks-zoom>100%</span></button>' +
            '<button type="button" class="lx-wb-zoombtn" data-tasks-action="zoom-in" title="' + L("Zoom in", "放大") + '" aria-label="' + L("Zoom in", "放大") + '">+</button>' +
            '<button type="button" class="lx-wb-zoombtn" data-tasks-action="fit" title="' + L("Fit to view", "适应视图") + '">' + L("Fit", "适应") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="lx-wb-tasks-top" data-tasks-top><div class="lx-wb-tasks-view" data-tasks-viewhost></div></div>' +
        '<div class="lx-wb-runs-drawer" data-runs-drawer></div>' +
      '</div>';
    S.wrap = root.querySelector(".lx-wb-tasks");
    S.ctxEl = root.querySelector("[data-tasks-ctx]");
    S.topEl = root.querySelector("[data-tasks-top]");
    S.viewEl = root.querySelector("[data-tasks-viewhost]");
    S.drawerEl = root.querySelector("[data-runs-drawer]");

    ctx.listen(root, "click", onClick);
    ctx.listen(root, "keydown", onKeydown);
    S.batch = (typeof createFrameBatcher === "function") ? createFrameBatcher(function(){
      if (!S) return;
      renderContextBar(); renderTop(); if (S.drawerOpen) renderDrawer();
    }) : null;
    ctx.listen(window, "lx-runflow-change", function(){ if (S){ if (S.batch) S.batch.schedule(); else renderTop(); } });
    ctx.listen(document, "click", function(e){
      var t = e.target;
      if (!t || !t.closest) return;
      // The node-detail and outbox popovers are appended to <body>, outside
      // this tab's root, so their buttons are handled here.
      var of = t.closest("[data-tasks-open-file]");
      if (of){
        var rel = of.getAttribute("data-tasks-open-file");
        if (rel && typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.openFile) LX_WORKBENCH.openFile(rel, { root: "deliverables" });
        return;
      }
      if (t.closest("[data-tasks-detail]")){ closeDetail(); return; }
      if (t.closest("[data-outbox-close]")){ closeOutbox(); return; }
      if (!t.closest("#lx-wb-node-detail") && !t.closest("[data-node-id]")) closeDetail();
      if (!t.closest("#lx-wb-outbox-pop") && !t.closest("[data-outbox-open]")) closeOutbox();
    });
    ctx.listen(document, "keydown", function(e){
      if (e.key === "Escape"){ closeDetail(); closeOutbox(); }
    });

    renderContextBar();
    renderTop();
    renderDrawer();
    loadRuns();
  }
  function unmountTab(){
    if (S && S.batch && typeof S.batch.dispose === "function"){ try { S.batch.dispose(); } catch (e) { /* ignore */ } }
    closeDetail(); closeOutbox();
    S = null;
  }
  function patchTab(ctx, reason){
    if (!S) return;
    if (reason === "prefs"){ /* nothing to apply live */ return; }
    if (reason === "turn" && S.batch){ S.batch.schedule(); return; }
    renderContextBar();
    renderTop();
    if (S.drawerOpen) renderDrawer();
  }
  function renderPrefs(host){
    host.innerHTML = '<div class="lx-wb-prefs-note">' + L("Tasks shows the live/recent RUNFLOW as a TaskTop graph or tree. Zoom, Fit and Fold settled are in the Tasks toolbar. Scheduled tasks and daemon runs live in the bottom drawer and are never drawn as graph nodes.", "任务页签把实时/最近的 RUNFLOW 显示为 TaskTop 图或树。缩放、适应与折叠已结算节点位于任务工具栏。定时任务与守护进程运行位于底部抽屉，绝不会画成图节点。") + '</div>';
  }

  // ── events ───────────────────────────────────────────────────────────────
  function onClick(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var el;
    if ((el = t.closest("[data-tasks-view]"))){
      var v = el.getAttribute("data-tasks-view") === "tree" ? "tree" : "graph";
      if (v !== S.view){
        S.view = v;
        if (v === "graph") S.tfPinned = false;
        try { S.ctx.setPrefs({ view: v }); } catch (err) { /* ignore */ }
        renderTop();
      }
      return;
    }
    if ((el = t.closest("[data-node-id]"))){
      openDetail(el.getAttribute("data-node-id"), el);
      return;
    }
    if ((el = t.closest("[data-tasks-open-file]"))){
      var rel = el.getAttribute("data-tasks-open-file");
      if (rel && typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.openFile) LX_WORKBENCH.openFile(rel, { root: "deliverables" });
      return;
    }
    if ((el = t.closest("[data-tasks-detail]"))){
      closeDetail(); return;
    }
    if ((el = t.closest("[data-runs-cancel]"))){
      cancelRun(el.getAttribute("data-runs-cancel")); return;
    }
    if ((el = t.closest("[data-schedule-run]"))){
      runSchedule(el.getAttribute("data-schedule-run")); return;
    }
    if ((el = t.closest("[data-outbox-open]"))){
      openOutbox(el); return;
    }
    if ((el = t.closest("[data-outbox-close]"))){
      closeOutbox(); return;
    }
    if ((el = t.closest("[data-tasks-action]"))){
      var a = el.getAttribute("data-tasks-action");
      if (a === "open-observability"){
        if (typeof location !== "undefined") location.hash = "#observability";
        return;
      }
      if (a === "fold"){
        S.folded = !S.folded;
        renderTop();
        return;
      }
      if (a === "zoom-in"){ zoomBy(1.2); return; }
      if (a === "zoom-out"){ zoomBy(1 / 1.2); return; }
      if (a === "zoom-reset"){ resetZoom(); return; }
      if (a === "fit"){ fitView(); return; }
      if (a === "toggle-drawer"){
        S.drawerOpen = !S.drawerOpen;
        try { S.ctx.setPrefs({ drawerOpen: S.drawerOpen }); } catch (err) { /* ignore */ }
        renderDrawer();
        if (S.drawerOpen && !S.runs.length && !S.runsLoading) loadRuns();
        return;
      }
      if (a === "refresh-drawer"){ refreshDrawer(); return; }
    }
  }
  function onKeydown(e){
    if (!S) return;
    if (e.key === "Escape"){ closeDetail(); closeOutbox(); }
  }

  var api = { _registerAll: registerAll, refresh: function(){ if (S){ renderContextBar(); renderTop(); renderDrawer(); } } };
  return api;
})();

(function bootTasks(){
  function boot(){
    if (typeof LX_WORKBENCH === "undefined" || !LX_WORKBENCH || typeof LX_WORKBENCH.registerTab !== "function") return;
    if (typeof LX_WB_TASKS !== "undefined" && LX_WB_TASKS && typeof LX_WB_TASKS._registerAll === "function") LX_WB_TASKS._registerAll();
  }
  if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH) boot();
  else if (typeof globalThis !== "undefined"){
    globalThis.__lxWbPendingBoots = globalThis.__lxWbPendingBoots || [];
    globalThis.__lxWbPendingBoots.push(boot);
  }
})();
