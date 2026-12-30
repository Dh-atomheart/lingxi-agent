// lingxi dashboard — WP-D right-hand Workbench shell and extension registry.
// Classic <script>, shared global scope (no build step, no modules).
// Every workbench RPC goes through ONE helper: wbCall(), which uses the shared
// postJSON helper to reach /api/workbench.
// The shell only mounts/patches the single active tab; hiding it unmounts and
// aborts that tab's AbortController so a hidden workbench does zero work.

var LX_WORKBENCH = (function(){
  "use strict";
  var PREFS_KEY = "lxWorkbenchPrefsV1";
  var ACTIVE_KEY = "lxWorkbenchActiveTab";
  var WIDTH_KEY = "lxWorkbenchWidth";
  var DEFAULT_WIDTH = 420, MIN_WIDTH = 320, MAX_WIDTH = 640, OVERLAY_MAX = 959;

  var tabs = [];
  var viewers = [];
  var fileActions = [];
  var seq = 0;
  var prefs = { open: false, activeTab: "tasks", hiddenTabs: [], tabPrefs: {} };
  var state = {
    inited: false, open: false, view: "chat", activeCtx: null,
    prefsOpen: false, pendingFile: null, drag: null, badgeCache: {},
    leavePending: false
  };
  var dom = {};

  function hasDom(){
    return typeof document !== "undefined" && !!document && typeof document.getElementById === "function";
  }
  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function escAttr(v){ return typeof esc === "function" ? esc(v) : String(v == null ? "" : v); }
  function labelOf(tab){ return (zh() ? (tab.labelZh || tab.labelEn) : (tab.labelEn || tab.labelZh)) || tab.id; }
  function tabDomId(id){ return "lx-wb-tab-" + String(id).replace(/[^a-zA-Z0-9_-]/g, "-"); }

  // ── prefs ────────────────────────────────────────────────────────────────
  function loadPrefs(){
    var raw = null;
    try { raw = localStorage.getItem(PREFS_KEY); } catch (e) { raw = null; }
    if (raw){
      try {
        var p = JSON.parse(raw);
        if (p && typeof p === "object"){
          prefs.open = !!p.open;
          if (typeof p.activeTab === "string" && p.activeTab) prefs.activeTab = p.activeTab;
          prefs.hiddenTabs = Array.isArray(p.hiddenTabs) ? p.hiddenTabs.filter(function(x){ return typeof x === "string"; }) : [];
          prefs.tabPrefs = p.tabPrefs && typeof p.tabPrefs === "object" && !Array.isArray(p.tabPrefs) ? p.tabPrefs : {};
        }
      } catch (e) { /* damaged prefs fall back to defaults */ }
    }
    // Older builds wrote only the active tab id under its own key.
    if (!prefs.activeTab || prefs.activeTab === "tasks"){
      try {
        var legacy = localStorage.getItem(ACTIVE_KEY);
        if (legacy) prefs.activeTab = legacy;
      } catch (e) { /* storage unavailable */ }
    }
  }
  function savePrefs(){
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
      localStorage.setItem(ACTIVE_KEY, prefs.activeTab || "");
    } catch (e) { /* private mode / storage disabled */ }
  }
  function getTabPrefs(id){
    var p = prefs.tabPrefs && prefs.tabPrefs[id];
    return p && typeof p === "object" ? p : {};
  }
  function setTabPrefs(id, patch){
    if (!id) return;
    if (!prefs.tabPrefs[id] || typeof prefs.tabPrefs[id] !== "object") prefs.tabPrefs[id] = {};
    Object.assign(prefs.tabPrefs[id], patch || {});
    savePrefs();
    if (state.open && state.activeCtx && state.activeCtx.id === id) patchActive("prefs");
  }

  // ── registry ─────────────────────────────────────────────────────────────
  function sortedTabs(){
    return tabs.slice().sort(function(a, b){
      return (Number(a.order) || 100) - (Number(b.order) || 100) || a._seq - b._seq;
    });
  }
  function registerTab(def){
    if (!def || typeof def.id !== "string" || !def.id) throw new Error("registerTab: id is required");
    var existing = tabs.findIndex(function(t){ return t.id === def.id; });
    if (existing >= 0) tabs.splice(existing, 1);
    var t = Object.assign({
      order: 100, labelEn: def.id, labelZh: def.labelZh || def.labelEn || def.id, iconSvg: "",
      badgeFn: null, mount: null, patch: null, unmount: null, renderPrefs: null,
      beforeLeave: null
    }, def);
    t._seq = ++seq;
    tabs.push(t);
    if (state.inited){
      if (!state.activeId) state.activeId = t.id;
      renderTabBar();
      if (state.open && state.view === "chat" && !state.activeCtx) mountActive();
    }
    return function(){ unregisterTab(def.id); };
  }
  function unregisterTab(id){
    var i = tabs.findIndex(function(t){ return t.id === id; });
    if (i < 0) return false;
    if (state.activeCtx && state.activeCtx.id === id){
      return withLeave("unmount", function(){
        unmountNow();
        var at = tabs.findIndex(function(t){ return t.id === id; });
        if (at >= 0) tabs.splice(at, 1);
        if (state.activeId === id){
          state.activeId = null;
          if (state.open) mountActive();
        }
        if (state.inited) renderTabBar();
      });
    }
    tabs.splice(i, 1);
    if (state.inited) renderTabBar();
    return true;
  }
  function getTab(id){
    for (var i = 0; i < tabs.length; i++) if (tabs[i].id === id) return tabs[i];
    return null;
  }
  function listTabs(){ return sortedTabs().map(function(t){ return Object.assign({}, t); }); }

  function registerFileViewer(def){
    if (!def || typeof def.id !== "string" || !def.id || typeof def.render !== "function")
      throw new Error("registerFileViewer: id and render are required");
    var existing = viewers.findIndex(function(v){ return v.id === def.id; });
    if (existing >= 0) viewers.splice(existing, 1);
    var v = Object.assign({ priority: 0, exts: [], match: null }, def);
    v._seq = ++seq;
    viewers.push(v);
    return function(){ unregisterFileViewer(def.id); };
  }
  function unregisterFileViewer(id){
    var i = viewers.findIndex(function(v){ return v.id === id; });
    if (i < 0) return false;
    viewers.splice(i, 1);
    return true;
  }
  function listFileViewers(){ return viewers.slice().sort(function(a, b){
    return (Number(b.priority) || 0) - (Number(a.priority) || 0) || a._seq - b._seq;
  }).map(function(v){ return Object.assign({}, v); }); }
  function extOf(path){
    var base = String(path == null ? "" : path).split(/[\\/]/).pop() || "";
    var i = base.lastIndexOf(".");
    return i > 0 ? base.slice(i).toLowerCase() : "";
  }
  function matchFileViewer(input){
    var info;
    if (typeof input === "string"){
      info = { path: input, name: input.split(/[\\/]/).pop(), ext: extOf(input) };
    } else {
      info = Object.assign({}, input || {});
      info.path = info.path || info.name || "";
      info.name = info.name || String(info.path).split(/[\\/]/).pop();
      info.ext = (info.ext || extOf(info.path)).toLowerCase();
    }
    var hit = null;
    for (var i = 0; i < viewers.length; i++){
      var v = viewers[i];
      var ok = false;
      if (typeof v.match === "function"){
        try { ok = !!v.match(info); } catch (e) { ok = false; }
      }
      if (!ok){
        var exts = (v.exts || []).map(function(x){ x = String(x).toLowerCase(); return x.charAt(0) === "." ? x : "." + x; });
        ok = !!info.ext && exts.indexOf(info.ext) >= 0;
      }
      if (!ok) continue;
      if (!hit || (Number(v.priority) || 0) > (Number(hit.priority) || 0)
          || ((Number(v.priority) || 0) === (Number(hit.priority) || 0) && v._seq < hit._seq)) hit = v;
    }
    return hit;
  }

  function registerFileAction(def){
    if (!def || typeof def.id !== "string" || !def.id || typeof def.run !== "function")
      throw new Error("registerFileAction: id and run are required");
    var existing = fileActions.findIndex(function(a){ return a.id === def.id; });
    if (existing >= 0) fileActions.splice(existing, 1);
    var a = Object.assign({ when: null, labelEn: def.id, labelZh: def.labelZh || def.labelEn || def.id }, def);
    a._seq = ++seq;
    fileActions.push(a);
    return function(){ unregisterFileAction(def.id); };
  }
  function unregisterFileAction(id){
    var i = fileActions.findIndex(function(a){ return a.id === id; });
    if (i < 0) return false;
    fileActions.splice(i, 1);
    return true;
  }
  function getFileActions(ctx){
    return fileActions.filter(function(a){
      if (typeof a.when !== "function") return true;
      try { return !!a.when(ctx || {}); } catch (e) { return false; }
    }).map(function(a){ return Object.assign({}, a); });
  }
  function listFileActions(){ return fileActions.map(function(a){ return Object.assign({}, a); }); }

  // ── RPC: the ONE network entry point for the workbench ──────────────────
  function wbError(code, data){
    var err = new Error((data && (data.message || data.error)) || code || "workbench_error");
    err.code = code || (data && data.error) || "workbench_error";
    if (data && data.status != null) err.status = data.status;
    if (data) err.data = data;
    return err;
  }
  function abortError(){
    try { return new DOMException("Aborted", "AbortError"); }
    catch (e) { var er = new Error("Aborted"); er.name = "AbortError"; return er; }
  }
  function call(method, params, opts){
    opts = opts || {};
    var signal = opts.signal;
    if (signal && signal.aborted) return Promise.reject(abortError());
    if (typeof postJSON !== "function"){
      return Promise.reject(wbError("postJSON_unavailable", { message: "postJSON is unavailable" }));
    }
    var req;
    try {
      req = signal
        ? postJSON("/api/workbench", { method: method, params: params || {} }, {}, signal)
        : postJSON("/api/workbench", { method: method, params: params || {} });
    }
    catch (e) { return Promise.reject(e); }
    var wrapped = Promise.resolve(req).then(function(data){
      if (data && data.ok === false) throw wbError(data.error || data.code || "workbench_error", data);
      return data || {};
    }).catch(function(e){
      if (e && (e.name === "AbortError" || e.code)) throw e;
      var er = new Error(e && e.message ? e.message : String(e));
      er.code = (e && e.code) || "network_error";
      throw er;
    });
    if (!signal) return wrapped;
    return new Promise(function(resolve, reject){
      var done = false;
      function onAbort(){
        if (done) return;
        done = true;
        try { signal.removeEventListener("abort", onAbort); } catch (e) { /* ignore */ }
        reject(abortError());
      }
      try { signal.addEventListener("abort", onAbort, { once: true }); } catch (e) { /* ignore */ }
      wrapped.then(function(v){
        if (done) return;
        done = true;
        try { signal.removeEventListener("abort", onAbort); } catch (e) { /* ignore */ }
        resolve(v);
      }, function(e){
        if (done) return;
        done = true;
        try { signal.removeEventListener("abort", onAbort); } catch (e) { /* ignore */ }
        reject(e);
      });
    });
  }
  function errorText(err){
    var code = err && (err.code || (err.data && err.data.error)) || "";
    var table = {
      protected_path: ["This path is protected and cannot be accessed.", "该路径受保护，无法访问。"],
      forbidden_path: ["That path is outside the allowed workspace roots.", "该路径超出了允许的工作区根目录。"],
      bad_root: ["Unknown workspace root.", "未知的工作区根目录。"],
      bad_request: ["The request parameters are invalid.", "请求参数无效。"],
      already_exists: ["A file or folder with that name already exists.", "同名文件或目录已存在。"],
      confirm_required: ["This action needs explicit confirmation.", "此操作需要明确确认。"],
      mtime_conflict: ["The file changed on disk. Reload it before saving again.", "文件已在磁盘上更改，请重新加载后再保存。"],
      unknown_method: ["This workbench method is not available on the server.", "服务器不支持此工作台方法。"],
      not_found: ["Not found.", "未找到。"],
      not_a_directory: ["Not a directory.", "不是目录。"],
      binary: ["This file is binary and has no text preview.", "这是二进制文件，无法进行文本预览。"],
      not_a_git_repo: ["This workspace is not a Git repository.", "此工作区不是 Git 仓库。"],
      not_git_repo: ["This workspace is not a Git repository.", "此工作区不是 Git 仓库。"],
      nothing_staged: ["Nothing is staged to commit.", "没有已暂存的变更可提交。"],
      invalid_rev: ["That commit reference is not valid.", "提交引用无效。"],
      git_error: ["Git command failed.", "Git 命令执行失败。"],
      text_too_long: ["The selected text is too long (limit 4,000 characters).", "选中的文本过长（上限 4,000 字符）。"],
      model_unavailable: ["No model is available for this side call.", "没有可用于此外部调用的模型。"],
      model_error: ["The model call failed.", "模型调用失败。"],
      read_only: ["This root is read-only.", "此根目录为只读。"],
      invalid_params: ["The request parameters are invalid.", "请求参数无效。"],
      network_error: ["The workbench server could not be reached.", "无法连接工作台服务器。"]
    };
    var pair = table[code];
    if (pair) return zh() ? pair[1] : pair[0];
    var msg = (err && err.message) || String(err || "");
    return zh() ? ("请求失败：" + msg) : ("Request failed: " + msg);
  }
  function toastMsg(message){
    if (typeof toast === "function"){
      try { toast(message); return; } catch (e) { /* fall through */ }
    }
    if (!hasDom()) return;
    var el = document.getElementById("lingxi-toast");
    if (el){
      el.textContent = message;
      el.classList.add("show");
    }
  }

  // ── DOM: use WP-E's shell, build a minimal fallback only if it is absent ──
  function ensureDom(){
    if (!hasDom()) return;
    var wb = document.getElementById("lx-workbench");
    if (!wb){
      wb = document.createElement("aside");
      wb.id = "lx-workbench"; wb.className = "lx-workbench"; wb.hidden = true;
      wb.setAttribute("aria-label", "Workspace workbench");
      wb.innerHTML =
        '<header class="lx-wb-head">' +
          '<div class="lx-wb-tabs" id="lx-wb-tabs" role="tablist" aria-label="Workbench tabs"></div>' +
          '<div class="lx-wb-actions">' +
            '<button type="button" class="lx-ws-iconbtn" id="lx-wb-gear" title="Tab settings" aria-label="Tab settings"></button>' +
            '<button type="button" class="lx-ws-iconbtn" id="lx-wb-close" title="Hide workbench" aria-label="Hide workbench"></button>' +
          '</div>' +
        '</header>' +
        '<div class="lx-wb-body" id="lx-wb-body" role="tabpanel"></div>' +
        '<footer class="lx-wb-drawer" id="lx-wb-drawer" hidden></footer>';
      var dock = document.getElementById("dock");
      if (dock && dock.parentNode) dock.parentNode.insertBefore(wb, dock.nextSibling);
      else document.body.appendChild(wb);
    }
    // Tolerate a partial shell.
    if (!document.getElementById("lx-wb-tabs")){
      var head = wb.querySelector(".lx-wb-head") || wb;
      var tabsEl = document.createElement("div");
      tabsEl.id = "lx-wb-tabs"; tabsEl.className = "lx-wb-tabs"; tabsEl.setAttribute("role", "tablist");
      head.insertBefore(tabsEl, head.firstChild);
    }
    if (!document.getElementById("lx-wb-body")){
      var bodyEl = document.createElement("div");
      bodyEl.id = "lx-wb-body"; bodyEl.className = "lx-wb-body"; bodyEl.setAttribute("role", "tabpanel");
      wb.appendChild(bodyEl);
    }
    if (!document.getElementById("lx-wb-drawer")){
      var drawerEl = document.createElement("footer");
      drawerEl.id = "lx-wb-drawer"; drawerEl.className = "lx-wb-drawer"; drawerEl.hidden = true;
      wb.appendChild(drawerEl);
    }
    var rz = document.getElementById("wb-resizer");
    if (!rz){
      rz = document.createElement("div");
      rz.id = "wb-resizer"; rz.className = "resizer lx-wb-resizer"; rz.hidden = true;
      rz.title = "Drag to resize workbench";
      if (wb.parentNode) wb.parentNode.insertBefore(rz, wb); else document.body.appendChild(rz);
    }
    var scrim = document.getElementById("lx-wb-scrim");
    if (!scrim){
      scrim = document.createElement("div");
      scrim.id = "lx-wb-scrim"; scrim.className = "lx-wb-scrim"; scrim.hidden = true;
      document.body.appendChild(scrim);
    }
    var trigger = document.getElementById("lx-wb-toggle");
    if (!trigger){
      var sess = document.querySelector("#dock .sesshead");
      if (sess){
        trigger = document.createElement("button");
        trigger.id = "lx-wb-toggle"; trigger.type = "button";
        trigger.className = "lx-ws-iconbtn lx-wb-toggle";
        trigger.title = "Workbench (Ctrl+I)";
        trigger.setAttribute("aria-expanded", "false");
        trigger.innerHTML = '<span class="lx-wb-toggle-lbl">Workbench</span><span id="lx-wb-toggle-badge" class="lx-wb-toggle-badge" hidden></span>';
        trigger.dataset.wbCreated = "1";
        sess.insertBefore(trigger, document.getElementById("dock-close"));
        trigger.addEventListener("click", function(){ toggleWorkbench(); });
      }
    }
    // Buttons from a minimal/partial shell may lack inline handlers.
    var gear = document.getElementById("lx-wb-gear");
    if (gear && gear.hasAttribute("onclick")) gear.dataset.wbBound = "1";
    if (gear && !gear.hasAttribute("onclick") && !gear.dataset.wbBound){
      gear.dataset.wbBound = "1";
      gear.addEventListener("click", function(ev){ toggleWorkbenchPrefs(ev); });
    }
    var closeBtn = document.getElementById("lx-wb-close");
    if (closeBtn && closeBtn.hasAttribute("onclick")) closeBtn.dataset.wbBound = "1";
    if (closeBtn && !closeBtn.hasAttribute("onclick") && !closeBtn.dataset.wbBound){
      closeBtn.dataset.wbBound = "1";
      closeBtn.addEventListener("click", function(){ toggleWorkbench(false); });
    }
    if (gear && !gear.innerHTML) gear.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
    if (closeBtn && !closeBtn.innerHTML) closeBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    dom.wb = wb;
    dom.tabs = document.getElementById("lx-wb-tabs");
    dom.body = document.getElementById("lx-wb-body");
    dom.drawer = document.getElementById("lx-wb-drawer");
    dom.gear = gear;
    dom.resizer = rz;
    dom.scrim = scrim;
    dom.trigger = trigger;
  }

  // ── width ────────────────────────────────────────────────────────────────
  function clampWidth(w){
    w = Number(w);
    if (!Number.isFinite(w)) w = DEFAULT_WIDTH;
    return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(w)));
  }
  function readWidth(){
    try {
      var raw = localStorage.getItem(WIDTH_KEY);
      if (raw != null && raw !== "") return clampWidth(parseFloat(raw));
    } catch (e) { /* storage unavailable */ }
    return DEFAULT_WIDTH;
  }
  function applyWidth(w){
    w = clampWidth(w);
    if (!dom.wb) return w;
    dom.wb.style.setProperty("--lx-wb-w", w + "px");
    dom.wb.dataset.wbWidth = String(w);
    return w;
  }
  function saveWidth(w){
    try { localStorage.setItem(WIDTH_KEY, String(clampWidth(w))); } catch (e) { /* ignore */ }
  }
  function currentWidth(){
    var w = dom.wb && dom.wb.dataset ? parseFloat(dom.wb.dataset.wbWidth) : NaN;
    return Number.isFinite(w) ? clampWidth(w) : readWidth();
  }
  function onResizeDown(e){
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    state.drag = { startX: e.clientX, startW: currentWidth() };
    try { if (dom.resizer.setPointerCapture && e.pointerId != null) dom.resizer.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    document.addEventListener("pointermove", onResizeMove);
    document.addEventListener("pointerup", onResizeUp);
    document.addEventListener("pointercancel", onResizeUp);
    if (document.body && document.body.classList) document.body.classList.add("lx-wb-resizing");
  }
  function onResizeMove(e){
    if (!state.drag) return;
    applyWidth(state.drag.startW + (state.drag.startX - e.clientX));
  }
  function onResizeUp(){
    if (!state.drag) return;
    state.drag = null;
    document.removeEventListener("pointermove", onResizeMove);
    document.removeEventListener("pointerup", onResizeUp);
    document.removeEventListener("pointercancel", onResizeUp);
    if (document.body && document.body.classList) document.body.classList.remove("lx-wb-resizing");
    saveWidth(currentWidth());
  }
  function onResizeKey(e){
    var w = currentWidth(), next = null;
    if (e.key === "ArrowLeft") next = w + 16;
    else if (e.key === "ArrowRight") next = w - 16;
    else if (e.key === "Home") next = MIN_WIDTH;
    else if (e.key === "End") next = MAX_WIDTH;
    if (next == null) return;
    e.preventDefault();
    applyWidth(next);
    saveWidth(next);
  }

  // ── open state & view sync ───────────────────────────────────────────────
  function isNarrow(){
    if (typeof window === "undefined") return false;
    try {
      if (typeof window.matchMedia === "function") return window.matchMedia("(max-width: " + OVERLAY_MAX + "px)").matches;
      return (window.innerWidth || 1280) <= OVERLAY_MAX;
    } catch (e) { return false; }
  }
  function initialView(){
    var h = "";
    try { h = (typeof location !== "undefined" && location.hash) || ""; } catch (e) { h = ""; }
    if (!h || h === "#" || h === "#chat" || h.indexOf("#chat/") === 0) return "chat";
    return "other";
  }
  function applyOpenDom(){
    if (!dom.wb) return;
    var open = !!state.open;
    dom.wb.hidden = !open;
    if (dom.wb.classList) dom.wb.classList.toggle("open", open);
    dom.wb.setAttribute("aria-hidden", open ? "false" : "true");
    if (dom.resizer) dom.resizer.hidden = !open;
    if (dom.scrim) dom.scrim.hidden = !(open && isNarrow());
    if (document.body && document.body.classList) document.body.classList.toggle("lx-wb-open", open);
    var trigger = dom.trigger || document.getElementById("lx-wb-toggle");
    if (trigger){
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
      if (trigger.classList) trigger.classList.toggle("on", open);
      var lbl = trigger.querySelector(".lx-wb-toggle-lbl");
      if (lbl) lbl.textContent = zh() ? "工作台" : "Workbench";
    }
  }

  function mountActive(){
    if (!state.open || state.view !== "chat" || !dom.body) return;
    var tab = getTab(state.activeId) || sortedTabs().filter(function(t){ return prefs.hiddenTabs.indexOf(t.id) < 0; })[0] || null;
    if (!tab){
      state.activeId = null;
      state.activeCtx = null;
      dom.body.innerHTML = '<div class="lx-wb-empty">' + (zh() ? "没有已注册的工作台页签。" : "No workbench tabs are registered.") + '</div>';
      return;
    }
    if (state.activeCtx && state.activeCtx.id === tab.id){ patchActive("show"); return; }
    unmountNow();
    state.activeId = tab.id;
    prefs.activeTab = tab.id;
    savePrefs();
    var ctrl = typeof AbortController === "function" ? new AbortController() : { signal: undefined, abort: function(){} };
    var cleanups = [];
    var ctx = {
      id: tab.id, root: dom.body, signal: ctrl.signal, wb: api,
      onCleanup: function(fn){ if (typeof fn === "function") cleanups.push(fn); },
      listen: function(target, type, fn, opts){
        if (!target || !target.addEventListener) return;
        target.addEventListener(type, fn, opts);
        cleanups.push(function(){ try { target.removeEventListener(type, fn, opts); } catch (e) { /* ignore */ } });
      },
      getPrefs: function(){ return getTabPrefs(tab.id); },
      setPrefs: function(patch){ setTabPrefs(tab.id, patch); },
      takePendingFile: function(){
        var req = state.pendingFile;
        state.pendingFile = null;
        return req;
      },
      isActive: function(){ return state.open && state.activeId === tab.id && state.view === "chat"; },
      toast: toastMsg, errorText: errorText
    };
    state.activeCtx = { id: tab.id, tab: tab, ctrl: ctrl, cleanups: cleanups, ctx: ctx };
    dom.body.innerHTML = "";
    dom.body.dataset.wbActive = tab.id;
    dom.body.setAttribute("aria-labelledby", tabDomId(tab.id));
    try {
      if (typeof tab.mount === "function") tab.mount(dom.body, ctx);
    } catch (e) {
      dom.body.innerHTML = '<div class="lx-wb-empty lx-wb-error">' + escAttr(errorText(e)) + '</div>';
    }
    renderTabBar();
    refreshBadges();
  }
  function unmountNow(){
    var cur = state.activeCtx;
    if (!cur) return;
    state.activeCtx = null;
    try { if (cur.tab && typeof cur.tab.unmount === "function") cur.tab.unmount(cur.ctx); } catch (e) { /* ignore */ }
    for (var i = 0; i < cur.cleanups.length; i++){
      try { cur.cleanups[i](); } catch (e) { /* ignore */ }
    }
    try { if (cur.ctrl && cur.ctrl.abort) cur.ctrl.abort(); } catch (e) { /* ignore */ }
    if (dom.body){
      dom.body.innerHTML = "";
      dom.body.removeAttribute("data-wb-active");
      dom.body.removeAttribute("aria-labelledby");
    }
    closePrefs();
  }
  // Every path that hovers a tab, hides the workbench, or leaves the chat
  // view goes through this one awaited exit. A synchronous false cancels the
  // transition; a promise is awaited before the shell mutates anything.
  function withLeave(reason, action){
    if (state.leavePending) return false;
    var cur = state.activeCtx;
    var guard = cur && cur.tab && cur.tab.beforeLeave;
    if (typeof guard !== "function"){
      action();
      return true;
    }
    var result;
    try { result = guard(cur.ctx, reason || "leave"); }
    catch (e){ return false; }
    if (result && typeof result.then === "function"){
      state.leavePending = true;
      return Promise.resolve(result).then(function(ok){
        state.leavePending = false;
        if (!ok || state.activeCtx !== cur) return false;
        action();
        return true;
      }, function(){
        state.leavePending = false;
        return false;
      });
    }
    if (!result) return false;
    action();
    return true;
  }
  function patchActive(reason){
    if (!state.open || state.view !== "chat" || !state.activeCtx) return false;
    var tab = state.activeCtx.tab;
    if (!tab || typeof tab.patch !== "function") return false;
    try { tab.patch(state.activeCtx.ctx, reason || "update"); }
    catch (e) { /* a broken tab patch must not break the chat */ }
    return true;
  }
  function setOpen(want){
    want = !!want;
    if (!state.inited) init();
    if (state.leavePending) return false;
    if (want && state.view !== "chat"){
      // The workbench lives beside chat; jump there and let syncView mount it.
      prefs.open = true; savePrefs();
      try {
        if (typeof location !== "undefined" && location.hash && location.hash !== "#chat"){
          location.hash = "#chat";
          return;
        }
      } catch (e) { /* ignore */ }
      syncView("chat");
      return true;
    }
    if (want && !hasDom()) return false;
    if (state.open === want && prefs.open === want){
      if (want) mountActive();
      return true;
    }
    function apply(){
      state.open = want;
      prefs.open = want;
      savePrefs();
      if (want){
        applyOpenDom();
        mountActive();
      } else {
        unmountNow();
        applyOpenDom();
      }
      refreshBadges();
      return true;
    }
    if (!want && state.open) return withLeave("hide-workbench", apply);
    return apply();
  }
  function toggle(force){
    var want;
    if (force === undefined) want = state.view === "chat" ? !state.open : true;
    else want = !!force;
    return setOpen(want);
  }
  function syncView(view){
    if (!state.inited) init();
    if (state.leavePending) return false;
    var target = (view === "chat" || view === undefined || view === null) ? "chat" : String(view);
    function apply(){
      state.view = target;
      if (target !== "chat"){
        if (state.open){ state.open = false; unmountNow(); applyOpenDom(); }
        else { closePrefs(); applyOpenDom(); }
      } else {
        if (prefs.open && !state.open){ state.open = true; applyOpenDom(); mountActive(); }
        else if (!prefs.open && state.open){ state.open = false; unmountNow(); applyOpenDom(); }
        else { applyOpenDom(); }
      }
      refreshBadges();
      return true;
    }
    var leaving = state.open && state.activeCtx
      && (target !== "chat" || !prefs.open);
    return leaving ? withLeave("view-change", apply) : apply();
  }
  function openTab(id, opts){
    var tab = getTab(id);
    if (!tab) return false;
    if (!state.inited) init();
    if (state.leavePending) return false;
    if (prefs.hiddenTabs.indexOf(id) >= 0){
      prefs.hiddenTabs = prefs.hiddenTabs.filter(function(x){ return x !== id; });
    }
    function apply(){
      state.activeId = id;
      prefs.activeTab = id;
      if (state.view !== "chat"){
        prefs.open = true; savePrefs();
        var hash = "";
        try { hash = (typeof location !== "undefined" && location.hash) || ""; } catch (e) { hash = ""; }
        if (!hash || hash === "#chat" || hash === "#") syncView("chat");
        else { try { location.hash = "#chat"; } catch (e) { syncView("chat"); } }
        return true;
      }
      prefs.open = true; savePrefs();
      if (!state.open){ state.open = true; applyOpenDom(); mountActive(); }
      else if (state.activeCtx && state.activeCtx.id === id){ /* already active */ }
      else { mountActive(); }
      renderTabBar();
      return true;
    }
    if (state.activeCtx && state.activeCtx.id !== id){
      return withLeave("tab-switch", apply);
    }
    return apply();
  }
  function openFile(path, opts){
    if (!path) return false;
    opts = opts || {};
    var req = {
      path: String(path).replace(/\\/g, "/"),
      root: opts.root === "deliverables" ? "deliverables" : "workspace",
      lineStart: opts.lineStart != null ? Number(opts.lineStart) : null,
      lineEnd: opts.lineEnd != null ? Number(opts.lineEnd) : null,
      preview: opts.preview || ""
    };
    if (state.open && state.view === "chat" && state.activeCtx && state.activeCtx.id === "files"){
      var filesApi = (typeof window !== "undefined" && window.LX_WB_FILES) || null;
      if (filesApi && typeof filesApi.open === "function"){ try { filesApi.open(req); return true; } catch (e) { /* fall through */ } }
    }
    state.pendingFile = req;
    openTab("files");
    if (state.pendingFile){
      var f = (typeof window !== "undefined" && window.LX_WB_FILES) || null;
      if (f && typeof f.open === "function" && state.activeCtx && state.activeCtx.id === "files"){
        var r = state.pendingFile; state.pendingFile = null;
        try { f.open(r); } catch (e) { /* ignore */ }
      }
    }
    return true;
  }

  // ── tab bar / badges ─────────────────────────────────────────────────────
  function renderTabBar(){
    if (!dom.tabs) return;
    var visible = sortedTabs().filter(function(t){ return prefs.hiddenTabs.indexOf(t.id) < 0; });
    if (!visible.length){
      dom.tabs.innerHTML = '<span class="lx-wb-tabs-empty">' + (zh() ? "没有可用页签" : "No tabs") + '</span>';
      return;
    }
    if (!state.activeId || !visible.some(function(t){ return t.id === state.activeId; })){
      state.activeId = visible[0].id;
      prefs.activeTab = state.activeId;
      savePrefs();
    }
    dom.tabs.innerHTML = visible.map(function(t){
      var on = t.id === state.activeId;
      return '<button type="button" class="lx-wb-tab' + (on ? " on" : "") + '" role="tab" id="' + escAttr(tabDomId(t.id)) +
        '" data-wb-tab="' + escAttr(t.id) + '" aria-selected="' + (on ? "true" : "false") + '" aria-controls="lx-wb-body" tabindex="' +
        (on ? "0" : "-1") + '" title="' + escAttr(labelOf(t)) + '">' +
        (t.iconSvg ? '<span class="lx-wb-tab-ico" aria-hidden="true">' + t.iconSvg + '</span>' : "") +
        '<span class="lx-wb-tab-lbl">' + escAttr(labelOf(t)) + '</span>' +
        '<span class="lx-wb-tab-badge" hidden></span></button>';
    }).join("");
    paintBadges();
    try {
      var activeBtn = dom.tabs.querySelector(".lx-wb-tab.on");
      if (activeBtn && typeof activeBtn.scrollIntoView === "function")
        activeBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch (e) { /* layout is optional */ }
  }
  function normalizeBadge(v){
    if (v == null || v === false || v === 0 || v === "") return null;
    if (typeof v === "object"){
      var text = v.text != null ? v.text : v.count;
      if (text == null || text === "" || text === 0) return null;
      return { text: String(text), tone: v.tone || "", title: v.title || "" };
    }
    return { text: String(v), tone: "", title: "" };
  }
  function paintBadges(){
    var cache = {};
    var buttons = dom.tabs ? dom.tabs.querySelectorAll("[data-wb-tab]") : [];
    for (var i = 0; i < buttons.length; i++){
      var btn = buttons[i];
      var tab = getTab(btn.getAttribute("data-wb-tab"));
      if (!tab) continue;
      var b = null;
      if (typeof tab.badgeFn === "function"){
        try { b = normalizeBadge(tab.badgeFn()); } catch (e) { b = null; }
      }
      cache[tab.id] = b;
      var badgeEl = btn.querySelector(".lx-wb-tab-badge");
      if (badgeEl){
        badgeEl.hidden = !b;
        badgeEl.textContent = b ? b.text : "";
        badgeEl.className = "lx-wb-tab-badge" + (b && b.tone ? " lx-wb-badge-" + b.tone : "");
        if (b && b.title) badgeEl.title = b.title; else badgeEl.removeAttribute("title");
      }
    }
    state.badgeCache = cache;
    var trigger = dom.trigger || (hasDom() ? document.getElementById("lx-wb-toggle") : null);
    if (trigger){
      var badge = document.getElementById("lx-wb-toggle-badge");
      if (badge){
        var pick = cache.changes || cache.tasks || cache.clues || null;
        badge.hidden = !pick;
        badge.textContent = pick ? pick.text : "";
        if (trigger.classList) trigger.classList.toggle("has-badge", !!pick);
      }
    }
  }
  function refreshBadges(){ if (hasDom()) paintBadges(); }

  // ── prefs panel ──────────────────────────────────────────────────────────
  function closePrefs(){
    state.prefsOpen = false;
    if (dom.drawer){ dom.drawer.hidden = true; dom.drawer.innerHTML = ""; }
    if (dom.gear){ dom.gear.setAttribute("aria-expanded", "false"); if (dom.gear.classList) dom.gear.classList.remove("on"); }
  }
  function renderPrefsPanel(){
    if (!dom.drawer) return;
    var z = zh();
    var html = '<div class="lx-wb-prefs-head"><span class="lx-wb-prefs-title">' + (z ? "工作台设置" : "Workbench settings") + '</span>' +
      '<button type="button" class="lx-wb-iconbtn" data-wb-pref-close aria-label="' + (z ? "关闭设置" : "Close settings") + '">' + (z ? "关闭" : "Close") + '</button></div>' +
      '<div class="lx-wb-prefs-row"><span>' + (z ? "可见页签" : "Visible tabs") + '</span></div>' +
      '<div class="lx-wb-prefs-tabs">' + sortedTabs().map(function(t){
        var checked = prefs.hiddenTabs.indexOf(t.id) < 0;
        return '<label class="lx-wb-pref-tab"><input type="checkbox" data-wb-pref-tab="' + escAttr(t.id) + '"' + (checked ? " checked" : "") + '> <span>' + escAttr(labelOf(t)) + '</span></label>';
      }).join("") + '</div>' +
      '<div id="lx-wb-tab-prefs" class="lx-wb-tab-prefs"></div>';
    dom.drawer.innerHTML = html;
    dom.drawer.hidden = false;
    var host = dom.drawer.querySelector("#lx-wb-tab-prefs");
    var tab = getTab(state.activeId);
    if (host && tab && typeof tab.renderPrefs === "function"){
      var pctx = {
        wb: api, root: host,
        getPrefs: function(){ return getTabPrefs(tab.id); },
        setPrefs: function(patch){ setTabPrefs(tab.id, patch); },
        toast: toastMsg
      };
      try {
        var out = tab.renderPrefs(host, pctx);
        if (typeof out === "string") host.innerHTML = out;
      } catch (e) { host.innerHTML = '<div class="lx-wb-prefs-note">' + escAttr(errorText(e)) + '</div>'; }
    }
  }
  function togglePrefs(ev){
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (ev && ev.preventDefault) ev.preventDefault();
    if (!state.open) return;
    state.prefsOpen = !state.prefsOpen;
    if (state.prefsOpen){
      renderPrefsPanel();
      if (dom.gear){ dom.gear.setAttribute("aria-expanded", "true"); if (dom.gear.classList) dom.gear.classList.add("on"); }
    } else closePrefs();
  }

  // ── shell event wiring (once) ────────────────────────────────────────────
  function bindShell(){
    if (!dom.tabs || dom.tabs.dataset.wbBound) { /* fall through to other bindings */ }
    else {
      dom.tabs.dataset.wbBound = "1";
      dom.tabs.addEventListener("click", function(e){
        var btn = e.target && e.target.closest ? e.target.closest("[data-wb-tab]") : null;
        if (!btn) return;
        openTab(btn.getAttribute("data-wb-tab"));
      });
      dom.tabs.addEventListener("keydown", function(e){
        var btn = e.target && e.target.closest ? e.target.closest("[data-wb-tab]") : null;
        if (!btn) return;
        var list = Array.prototype.slice.call(dom.tabs.querySelectorAll("[data-wb-tab]"));
        var i = list.indexOf(btn), next = null;
        if (e.key === "ArrowRight") next = list[(i + 1) % list.length];
        else if (e.key === "ArrowLeft") next = list[(i - 1 + list.length) % list.length];
        else if (e.key === "Home") next = list[0];
        else if (e.key === "End") next = list[list.length - 1];
        else if (e.key === "Enter" || e.key === " "){ e.preventDefault(); openTab(btn.getAttribute("data-wb-tab")); return; }
        if (next){
          e.preventDefault();
          openTab(next.getAttribute("data-wb-tab"));
          try { next.focus(); } catch (err) { /* ignore */ }
        }
      });
    }
    if (dom.drawer && !dom.drawer.dataset.wbBound){
      dom.drawer.dataset.wbBound = "1";
      dom.drawer.addEventListener("change", function(e){
        var t = e.target;
        if (!t || !t.getAttribute || !t.hasAttribute("data-wb-pref-tab")) return;
        var id = t.getAttribute("data-wb-pref-tab");
        var hidden = prefs.hiddenTabs.filter(function(x){ return x !== id; });
        if (!t.checked) hidden.push(id);
        if (t.checked === false && state.activeId === id){
          var result = withLeave("hide-tab", function(){
            prefs.hiddenTabs = hidden;
            var visible = sortedTabs().filter(function(tab){ return prefs.hiddenTabs.indexOf(tab.id) < 0; });
            state.activeId = visible.length ? visible[0].id : null;
            prefs.activeTab = state.activeId || prefs.activeTab;
            savePrefs();
            if (state.activeId) mountActive();
            else {
              if (state.activeCtx) unmountNow();
              renderTabBar();
            }
          });
          if (result && typeof result.then === "function"){
            result.then(function(ok){ if (!ok) t.checked = true; });
          } else if (!result){
            t.checked = true;
          }
          return;
        }
        prefs.hiddenTabs = hidden;
        savePrefs();
        renderTabBar();
      });
      dom.drawer.addEventListener("click", function(e){
        var b = e.target && e.target.closest ? e.target.closest("[data-wb-pref-close]") : null;
        if (b) closePrefs();
      });
    }
    if (dom.gear && !dom.gear.dataset.wbBound && !dom.gear.hasAttribute("onclick")){
      dom.gear.dataset.wbBound = "1";
      dom.gear.addEventListener("click", function(ev){ togglePrefs(ev); });
    }
    if (dom.scrim && !dom.scrim.dataset.wbBound){
      dom.scrim.dataset.wbBound = "1";
      dom.scrim.addEventListener("click", function(){ toggleWorkbench(false); });
    }
    if (dom.resizer && !dom.resizer.dataset.wbBound){
      dom.resizer.dataset.wbBound = "1";
      dom.resizer.setAttribute("role", "separator");
      dom.resizer.setAttribute("aria-orientation", "vertical");
      dom.resizer.setAttribute("aria-label", "Resize workbench");
      dom.resizer.setAttribute("tabindex", "0");
      dom.resizer.addEventListener("pointerdown", onResizeDown);
      dom.resizer.addEventListener("keydown", onResizeKey);
    }
    if (!bindShell._docBound && typeof document.addEventListener === "function"){
      bindShell._docBound = true;
      document.addEventListener("keydown", function(e){
        if (e.key !== "Escape") return;
        try { if (typeof _palOpen !== "undefined" && _palOpen) return; } catch (err) { /* ignore */ }
        try { if (document.querySelector && document.querySelector("dialog[open]")) return; } catch (err) { /* ignore */ }
        if (state.prefsOpen){ e.preventDefault(); closePrefs(); return; }
        if (state.open && isNarrow()){ e.preventDefault(); toggle(false); }
      });
      document.addEventListener("click", function(e){
        if (!state.prefsOpen) return;
        var t = e.target;
        if (dom.drawer && t && dom.drawer.contains && dom.drawer.contains(t)) return;
        if (dom.gear && t && dom.gear.contains && dom.gear.contains(t)) return;
        closePrefs();
      });
      if (typeof window !== "undefined" && window.addEventListener){
        window.addEventListener("resize", function(){ applyOpenDom(); });
        window.addEventListener("hashchange", function(){
          Promise.resolve().then(function(){
            var v = "chat";
            try { if (typeof activeView !== "undefined" && activeView) v = activeView; else v = initialView(); }
            catch (e) { v = initialView(); }
            syncView(v);
          });
        });
      }
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────
  function init(){
    if (state.inited) return api;
    if (!hasDom()) return api;
    state.inited = true;
    loadPrefs();
    state.view = initialView();
    state.activeId = prefs.activeTab || null;
    ensureDom();
    bindShell();
    applyWidth(readWidth());
    // The first visible tab wins if the saved one is not registered/hidden.
    var visible = sortedTabs().filter(function(t){ return prefs.hiddenTabs.indexOf(t.id) < 0; });
    if (!state.activeId || !visible.some(function(t){ return t.id === state.activeId; })){
      state.activeId = visible.length ? visible[0].id : null;
      if (state.activeId) prefs.activeTab = state.activeId;
    }
    renderTabBar();
    if (state.view === "chat" && prefs.open){ state.open = true; }
    applyOpenDom();
    if (state.open) mountActive();
    refreshBadges();
    try { drainWbPendingBoots(); } catch (e) { /* ignore */ }
    // Live turn events: patch the active tab only while it is actually open.
    try {
      if (typeof turnWatchers !== "undefined" && Array.isArray(turnWatchers) && !init._watched){
        init._watched = true;
        turnWatchers.push(function(){ if (state.open && state.activeCtx) patchActive("turn"); });
      }
    } catch (e) { /* turnWatchers unavailable */ }
    return api;
  }
  function onChatRendered(){
    if (state.open && state.activeCtx) patchActive("chat");
    refreshBadges();
  }

  var api = {
    registerTab: registerTab, unregisterTab: unregisterTab, getTab: getTab, listTabs: listTabs,
    registerFileViewer: registerFileViewer, unregisterFileViewer: unregisterFileViewer,
    matchFileViewer: matchFileViewer, listFileViewers: listFileViewers,
    registerFileAction: registerFileAction, unregisterFileAction: unregisterFileAction,
    getFileActions: getFileActions, listFileActions: listFileActions,
    openFile: openFile,
    init: init, toggle: toggle, setOpen: setOpen, openTab: openTab, togglePrefs: togglePrefs, closePrefs: closePrefs,
    syncView: syncView, patchActive: patchActive, refreshBadges: refreshBadges, onChatRendered: onChatRendered,
    call: call, errorText: errorText, toast: toastMsg,
    getTabPrefs: getTabPrefs, setTabPrefs: setTabPrefs,
    getActiveTab: function(){ return state.activeId; },
    isOpen: function(){ return !!state.open; },
    takePendingFile: function(){ var r = state.pendingFile; state.pendingFile = null; return r; },
    label: function(tab){ return labelOf(tab); },
    prefs: function(){ return prefs; }
  };
  return api;
})();

// Top-level names the shell markup (inline handlers) and WP-E call.
function wbCall(method, params, opts){ return LX_WORKBENCH.call(method, params, opts); }
function initWorkbench(){ return LX_WORKBENCH.init(); }
function toggleWorkbench(force){ return LX_WORKBENCH.toggle(force); }
function toggleWorkbenchPrefs(ev){ return LX_WORKBENCH.togglePrefs(ev); }
function workbenchOpenTab(id, opts){ return LX_WORKBENCH.openTab(id, opts); }
function syncWorkbenchForView(view){ return LX_WORKBENCH.syncView(view); }
function workbenchOnChatRendered(){ return LX_WORKBENCH.onChatRendered(); }
function drainWbPendingBoots(){
  try {
    var list = (typeof globalThis !== "undefined" && globalThis.__lxWbPendingBoots) || null;
    if (!list || !Array.isArray(list)) return;
    globalThis.__lxWbPendingBoots = [];
    for (var i = 0; i < list.length; i++){ try { list[i](); } catch (e) { /* ignore one bad module */ } }
  } catch (e) { /* ignore */ }
}
drainWbPendingBoots();

// Auto-init is a safety net; WP-E's main.js calls initWorkbench() explicitly.
if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
  if (document.readyState === "loading"){
    document.addEventListener("DOMContentLoaded", function(){ try { LX_WORKBENCH.init(); } catch (e) { /* ignore */ } }, { once: true });
  } else if (typeof window !== "undefined" && window.addEventListener){
    window.addEventListener("load", function(){ try { LX_WORKBENCH.init(); } catch (e) { /* ignore */ } }, { once: true });
  }
}
