// lingxi dashboard — WP-D Files tab: dual-root explorer, viewers, safe editor.
// Classic <script>. All server calls go through wbCall() in workbench.js.
// Viewers are registered through LX_WORKBENCH.registerFileViewer so the Files
// tab and any future extension share one resolver.

var LX_WB_FILES = (function(){
  "use strict";
  var S = null;                       // the one mounted Files session
  var JSONL_PAGE = 80;
  var MAX_EDIT_CHARS = 2000000;
  var DRAFTS = null;
  var WINDOW_EDITOR_ID = null;
  var WINDOW_EDITOR_ID_PENDING = null;
  var DRAFT_QUEUE = (typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY && LX_WB_DIRTY.createSerialQueue)
    ? LX_WB_DIRTY.createSerialQueue()
    : (function(){
        var tail = Promise.resolve();
        return function(task){
          var next = tail.then(task, task);
          tail = next.then(function(){}, function(){});
          return next;
        };
      })();

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function L(en, zz){ return zh() ? zz : en; }
  function escH(v){
    if (typeof esc === "function") return esc(v);
    return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]; });
  }
  function num(v){ var n = Number(v); return Number.isFinite(n) ? n : 0; }
  function extOf(path){
    var base = String(path || "").split("/").pop() || "";
    var i = base.lastIndexOf(".");
    return i > 0 ? base.slice(i).toLowerCase() : "";
  }
  function baseName(path){ return String(path || "").split("/").pop() || path || ""; }
  function dirName(path){ var p = String(path || "").split("/"); p.pop(); return p.join("/"); }
  function fmtBytes(n){
    n = num(n);
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }
  function fmtTime(ms){
    var n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "—";
    try { return new Date(n).toLocaleString(); } catch (e) { return String(n); }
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
  function gitClass(g){ return g ? " lx-wb-git-" + String(g).toLowerCase() : ""; }

  function editorDirty(edit){
    return typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY
      ? LX_WB_DIRTY.editorDirty(edit)
      : !!(edit && edit.content !== edit.baseline);
  }
  function newlineInfo(text){
    return typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY
      ? LX_WB_DIRTY.newlineInfo(text) : { style: "lf", eol: "\n", supported: true };
  }
  function editorText(text){
    return typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY
      ? LX_WB_DIRTY.toEditorText(text) : String(text == null ? "" : text);
  }
  function storageText(text, eol){
    return typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY
      ? LX_WB_DIRTY.toStorageText(text, eol) : String(text == null ? "" : text);
  }
  function draftIdentity(edit){
    if (typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY && LX_WB_DIRTY.draftIdentity){
      return LX_WB_DIRTY.draftIdentity(edit);
    }
    return edit ? {
      root: edit.root, path: edit.path, revision_sha256: edit.revision_sha256,
      editorId: edit.editorId,
    } : null;
  }
  function drafts(){
    if (DRAFTS) return DRAFTS;
    if (typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY) DRAFTS = LX_WB_DIRTY.browserStore();
    return DRAFTS;
  }
  function queueDraft(edit){
    var store = drafts();
    if (!store || !editorDirty(edit)) return;
    var snapshot = {
      editorId: edit.editorId, root: edit.root, path: edit.path,
      revision_sha256: edit.revision_sha256, mtime_ms: edit.mtime_ms,
      encoding: edit.encoding, has_bom: !!edit.has_bom,
      newline: edit.newline || "\n", newline_style: edit.newline_style || "",
      content: edit.content, baseline: edit.baseline,
    };
    DRAFT_QUEUE(function(){ return store.put(snapshot); }).then(function(){
        if (S && S.edit === edit){
          var oldError = S.backupError;
          S.backupError = "";
          if (oldError && S.notice && S.notice.level === "warn"
              && S.notice.html === escH(oldError)) setNotice(null, "");
        }
      }, function(){
        if (S && S.edit === edit){
          S.backupError = L("Hot-exit backup is unavailable; keep this tab open until saved.",
                            "热退出备份不可用；保存前请保持此标签页打开。");
          updateEditStatus();
          setNotice("warn", escH(S.backupError));
        }
      }).catch(function(){ /* already surfaced in the editor */ });
  }
  function discardDraft(edit, surfaceEdit){
    var store = drafts();
    if (!store || !edit) return Promise.resolve(false);
    var snapshot = draftIdentity(edit);
    return DRAFT_QUEUE(function(){ return store.remove(snapshot); }).then(function(){
      return true;
    }, function(){
      if (S && S.edit === (surfaceEdit || edit)){
        S.backupError = L("The hot-exit draft could not be removed; it may be restored again.",
                          "无法删除热退出草稿；它可能会再次被恢复。");
        updateEditStatus();
        setNotice("warn", escH(S.backupError));
      }
      toastMsg(L("Could not remove the hot-exit draft.", "无法删除热退出草稿。"));
      return false;
    });
  }
  function newEditorId(){
    try { if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID(); } catch (e){ /* ignore */ }
    return "ed-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }
  function holdEditorLock(id){
    return new Promise(function(resolve){
      var settled = false;
      function done(value){ if (!settled){ settled = true; resolve(value); } }
      try {
        if (!window.navigator || !window.navigator.locks
            || typeof window.navigator.locks.request !== "function"){
          done(null); // Web Locks unavailable: sessionStorage is the fallback.
          return;
        }
        window.navigator.locks.request("lingxi-wb-editor:" + id, { ifAvailable: true }, function(lock){
          done(!!lock);
          if (!lock) return null;
          // Hold the lock for this document's lifetime. A duplicated tab
          // inherits sessionStorage, but cannot inherit a live window lock.
          return new Promise(function(){});
        }).catch(function(){ done(null); });
      } catch (e){ done(null); }
    });
  }
  function windowEditorId(){
    if (WINDOW_EDITOR_ID) return Promise.resolve(WINDOW_EDITOR_ID);
    if (WINDOW_EDITOR_ID_PENDING) return WINDOW_EDITOR_ID_PENDING;
    WINDOW_EDITOR_ID_PENDING = (async function(){
      var id = null;
      try {
        var storage = window.sessionStorage;
        id = storage.getItem("lxWorkbenchWindowEditorId");
        if (!id){
          id = newEditorId();
          storage.setItem("lxWorkbenchWindowEditorId", id);
        }
      } catch (e){
        // Without per-tab storage a reload cannot safely identify its own
        // draft. A fresh id is safer than restoring another window's.
        id = newEditorId();
      }
      var held = await holdEditorLock(id);
      if (held === false){
        // A duplicated/restored tab copied sessionStorage while the original
        // is alive. Mint a new id, persist it for this tab's future reloads,
        // and hold its lock so the original cannot be confused with it.
        id = newEditorId();
        try { window.sessionStorage.setItem("lxWorkbenchWindowEditorId", id); } catch (e){ /* fallback id */ }
        await holdEditorLock(id);
      }
      WINDOW_EDITOR_ID = id;
      WINDOW_EDITOR_ID_PENDING = null;
      return id;
    })();
    return WINDOW_EDITOR_ID_PENDING;
  }

  // A three-way, non-blocking dialog. The guard does not mutate the editor
  // until this promise settles with an explicit action.
  function askUnsavedChoice(edit, reason){
    return new Promise(function(resolve){
      var doc = (typeof document !== "undefined" && document) ? document : null;
      var done = false;
      function finish(choice){
        if (done) return;
        done = true;
        try { if (d && d.parentNode) d.parentNode.removeChild(d); } catch (e){ /* ignore */ }
        resolve(choice);
      }
      var d = null;
      if (!doc || typeof doc.createElement !== "function" || !doc.body){
        var yes = typeof window !== "undefined" && window.confirm
          ? window.confirm(L("Discard unsaved changes?", "放弃未保存的更改？")) : false;
        finish(yes ? "discard" : "cancel");
        return;
      }
      d = doc.createElement("dialog");
      d.className = "dialog lx-wb-unsaved";
      d.setAttribute("aria-label", L("Unsaved file changes", "文件有未保存更改"));
      d.innerHTML = '<div class="dialog-in">' +
        '<h3>' + L("Save changes before leaving?", "离开前保存更改？") + '</h3>' +
        '<p>' + escH(edit.path || "") + '</p>' +
        '<div class="lx-wb-unsaved-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" data-wb-unsaved="save">' + L("Save", "保存") + '</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-wb-unsaved="discard">' + L("Discard", "放弃") + '</button>' +
          '<button type="button" class="btn btn-tertiary btn-sm" data-wb-unsaved="cancel">' + L("Cancel", "取消") + '</button>' +
        '</div></div>';
      d.addEventListener("click", function(e){
        if (e.target === d){ finish("cancel"); return; }
        var b = e.target && e.target.closest ? e.target.closest("[data-wb-unsaved]") : null;
        if (b) finish(b.getAttribute("data-wb-unsaved"));
      });
      d.addEventListener("cancel", function(e){
        if (e && e.preventDefault) e.preventDefault();
        finish("cancel");
      });
      try {
        doc.body.appendChild(d);
        if (typeof d.showModal === "function") d.showModal();
      } catch (e){ finish("cancel"); }
    });
  }

  function leaveThen(reason, action){
    if (!S) return false;
    var guard = S.guard;
    var result;
    try { result = guard.leave(reason); }
    catch (e){ return false; }
    if (result && typeof result.then === "function"){
      return Promise.resolve(result).then(function(ok){
        if (!ok || !S) return false;
        action();
        return true;
      }).catch(function(){ return false; });
    }
    if (!result) return false;
    action();
    return true;
  }

  // ── composer helpers ─────────────────────────────────────────────────────
  function insertComposerToken(token){
    var input = document.getElementById("dmsg");
    if (!input) return false;
    var cur = input.value || "";
    if (cur && !/\s$/.test(cur)) cur += " ";
    input.value = cur + token + " ";
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    if (typeof autogrow === "function"){ try { autogrow(input); } catch (e) { /* ignore */ } }
    try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* ignore */ }
    return true;
  }
  function lineRangeToken(lineStart, lineEnd){
    if (!lineStart) return "";
    if (lineEnd && lineEnd !== lineStart) return "#L" + lineStart + "-L" + lineEnd;
    return "#L" + lineStart;
  }
  function fileToken(path, lineStart, lineEnd){
    return "@file:" + String(path || "").replace(/\\/g, "/") + lineRangeToken(lineStart, lineEnd);
  }
  function quoteCurrent(){
    if (!S || !S.selectedPath) return;
    var token = fileToken(S.selectedPath, S.lineStart, S.lineEnd);
    if (insertComposerToken(token)){
      toastMsg(L("File reference added to the composer", "已把文件引用加入输入框"));
    } else {
      toastMsg(L("Composer not found", "未找到输入框"));
    }
  }

  // ── code / line viewer ───────────────────────────────────────────────────
  function codeLinesHtml(content, lineStart, lineEnd){
    var lines = String(content == null ? "" : content).split("\n");
    var out = [];
    for (var i = 0; i < lines.length; i++){
      var n = i + 1;
      var hl = lineStart && n >= lineStart && n <= (lineEnd || lineStart);
      out.push('<div class="lx-wb-code-line' + (hl ? " lx-wb-line-hl" : "") + '" data-wb-line="' + n + '" role="presentation">' +
        '<span class="lx-wb-ln" aria-hidden="true">' + n + '</span>' +
        '<span class="lx-wb-code-txt">' + (escH(lines[i]) || " ") + '</span></div>');
    }
    return '<div class="lx-wb-codeview" data-wb-codeview>' + out.join("") + '</div>';
  }

  // ── markdown viewer ──────────────────────────────────────────────────────
  function mdOutline(content){
    var lines = String(content || "").split(/\r?\n/), out = [], fenced = false;
    for (var i = 0; i < lines.length; i++){
      var l = lines[i];
      if (/^\s*`{3,}/.test(l)){ fenced = !fenced; continue; }
      if (fenced) continue;
      var m = l.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (m) out.push({ level: m[1].length, text: m[2].replace(/[*_`]/g, "") });
    }
    return out;
  }
  function mdRender(info){
    var content = info.content || "";
    if (info.mode === "source"){
      return codeLinesHtml(content, info.lineStart, info.lineEnd);
    }
    var heads = mdOutline(content);
    var outline = heads.length
      ? '<nav class="lx-wb-outline" aria-label="' + L("Outline", "大纲") + '">' +
          '<div class="lx-wb-outline-head">' + L("Outline", "大纲") + '</div>' +
          heads.map(function(h, i){
            return '<button type="button" class="lx-wb-outline-item lx-wb-outline-l' + h.level + '" data-wb-outline="' + i + '">' + escH(h.text) + '</button>';
          }).join("") + '</nav>'
      : "";
    var body = typeof renderMarkdown === "function" ? renderMarkdown(content) : "<pre>" + escH(content) + "</pre>";
    return '<div class="lx-wb-md-wrap">' + outline + '<div class="lx-wb-md" data-wb-md>' + body + '</div></div>';
  }

  // ── jsonl viewer ─────────────────────────────────────────────────────────
  function jsonlSummary(obj){
    if (obj == null) return { type: "null", text: "null" };
    if (typeof obj !== "object") return { type: typeof obj, text: String(obj) };
    var type = obj.type || obj.kind || obj.event || obj.role || obj.level || "";
    if (Array.isArray(obj)) type = type || "array";
    var ts = obj.ts || obj.time || obj.timestamp || obj.at || obj.created_at || obj.started || "";
    var msg = obj.message != null ? obj.message : (obj.reply != null ? obj.reply : (obj.text != null ? obj.text : (obj.content != null ? obj.content : (obj.prompt != null ? obj.prompt : (obj.name != null ? obj.name : "")))));
    if (typeof msg !== "string"){
      try { msg = JSON.stringify(msg); } catch (e) { msg = String(msg); }
    }
    if (!msg){
      var keys = Object.keys(obj).slice(0, 4);
      msg = keys.map(function(k){ var v = obj[k]; var s = typeof v === "string" ? v : (function(){ try { return JSON.stringify(v); } catch (e) { return String(v); } })(); return k + "=" + String(s == null ? "" : s).slice(0, 60); }).join(" · ");
    }
    msg = String(msg).replace(/\s+/g, " ").trim();
    return { type: String(type || "json"), text: msg.slice(0, 240) + (msg.length > 240 ? "…" : ""), ts: ts ? String(ts) : "" };
  }
  function jsonlRender(info){
    var lines = String(info.content || "").split(/\r?\n/);
    var entries = [];
    for (var i = 0; i < lines.length; i++){
      var raw = lines[i];
      if (!raw.trim()) continue;
      var parsed = null, bad = false;
      try { parsed = JSON.parse(raw); } catch (e) { bad = true; }
      entries.push({ line: i + 1, raw: raw, obj: parsed, bad: bad });
    }
    var total = entries.length;
    var pages = Math.max(1, Math.ceil(total / JSONL_PAGE));
    var page = Math.max(1, Math.min(pages, num(info.jsonlPage) || 1));
    var slice = entries.slice((page - 1) * JSONL_PAGE, page * JSONL_PAGE);
    var cards = slice.map(function(en){
      var hl = info.lineStart && en.line >= info.lineStart && en.line <= (info.lineEnd || info.lineStart);
      if (en.bad){
        return '<details class="lx-wb-jsonl-card lx-wb-jsonl-bad' + (hl ? " lx-wb-line-hl" : "") + '" data-wb-line="' + en.line + '">' +
          '<summary><span class="lx-wb-jsonl-ln">L' + en.line + '</span><span class="lx-wb-jsonl-type">invalid JSON</span><span class="lx-wb-jsonl-sum">' + escH(en.raw.slice(0, 160)) + '</span></summary>' +
          '<pre>' + escH(en.raw) + '</pre></details>';
      }
      var s = jsonlSummary(en.obj);
      var pretty;
      try { pretty = JSON.stringify(en.obj, null, 2); } catch (e) { pretty = en.raw; }
      return '<details class="lx-wb-jsonl-card' + (hl ? " lx-wb-line-hl" : "") + '" data-wb-line="' + en.line + '">' +
        '<summary><span class="lx-wb-jsonl-ln">L' + en.line + '</span><span class="lx-wb-jsonl-type">' + escH(s.type) + '</span>' +
        (s.ts ? '<span class="lx-wb-jsonl-ts">' + escH(s.ts) + '</span>' : "") +
        '<span class="lx-wb-jsonl-sum">' + escH(s.text) + '</span></summary>' +
        '<pre>' + escH(pretty) + '</pre></details>';
    }).join("");
    var pager = total > JSONL_PAGE
      ? '<div class="lx-wb-jsonl-pager"><button type="button" class="btn btn-sm btn-tertiary" data-wb-jsonl-page="' + (page - 1) + '"' + (page <= 1 ? " disabled" : "") + '>' + L("Prev", "上一页") + '</button>' +
        '<span class="lx-wb-pager-info">' + page + ' / ' + pages + ' · ' + total + ' ' + L("records", "条") + '</span>' +
        '<button type="button" class="btn btn-sm btn-tertiary" data-wb-jsonl-page="' + (page + 1) + '"' + (page >= pages ? " disabled" : "") + '>' + L("Next", "下一页") + '</button></div>'
      : '<div class="lx-wb-jsonl-count">' + total + ' ' + L("records", "条") + '</div>';
    return (cards ? '<div class="lx-wb-jsonl">' + cards + '</div>' : '<div class="lx-wb-empty">' + L("No JSON Lines records.", "没有 JSONL 记录。") + '</div>') + pager;
  }

  // ── html viewer (sandboxed, opt-in) ──────────────────────────────────────
  function htmlRender(info){
    if (info.mode === "preview"){
      var csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data:;">';
      var doc = String(info.content || "");
      // Insert the policy right after <head> when possible so the preview never
      // fetches remote resources; scripts are also blocked by sandbox="".
      var srcdoc = /<head[^>]*>/i.test(doc) ? doc.replace(/<head[^>]*>/i, function(m){ return m + csp; }) : csp + doc;
      return '<div class="lx-wb-html-preview"><div class="lx-wb-html-note">' + L("Sandboxed preview: scripts and network requests are blocked.", "沙箱预览：脚本与网络请求已被阻止。") + '</div>' +
        '<iframe class="lx-wb-html-frame" sandbox="" referrerpolicy="no-referrer" title="' + L("HTML sandbox preview", "HTML 沙箱预览") + '" srcdoc="' + escH(srcdoc) + '"></iframe></div>';
    }
    return codeLinesHtml(info.content, info.lineStart, info.lineEnd);
  }

  // ── image viewer: honest metadata only (fs.read has no binary payload) ───
  function imageRender(info){
    var d = info.data || {};
    var msg = info.content
      ? L("SVG source is text, but inline image rendering is disabled in this workbench. The file metadata is shown above.", "SVG 源码是文本，但此工作台不内联渲染图片。上方显示文件元数据。")
      : L("Image binary preview is not available: the workbench read API returns metadata and binary=true, without image bytes. No placeholder image is fabricated.", "图片二进制预览不可用：工作台读取 API 只返回元数据和 binary=true，不返回图片字节；不会伪造占位图。");
    return '<div class="lx-wb-image-info"><div class="lx-wb-image-ph" aria-hidden="true">' + escH((info.path.split(".").pop() || "image").toUpperCase()) + '</div>' +
      '<div class="lx-wb-image-note">' + escH(msg) + '</div>' +
      '<dl class="lx-wb-meta-grid"><dt>' + L("File", "文件") + '</dt><dd>' + escH(info.path) + '</dd>' +
      '<dt>' + L("Size", "大小") + '</dt><dd>' + fmtBytes(d.size) + '</dd>' +
      '<dt>' + L("Modified", "修改时间") + '</dt><dd>' + escH(fmtTime(d.mtime_ms)) + '</dd>' +
      '<dt>' + L("Binary", "二进制") + '</dt><dd>' + (d.binary ? "true" : "false") + '</dd>' +
      '<dt>' + L("Encoding", "编码") + '</dt><dd>' + escH(d.encoding || "—") + '</dd></dl></div>';
  }

  function textRender(info){
    return codeLinesHtml(info.content, info.lineStart, info.lineEnd);
  }

  // ── file actions ─────────────────────────────────────────────────────────
  function registerAll(){
    var W = LX_WORKBENCH;
    if (!W) return;
    if (!registerAll._done){
      registerAll._done = true;
      W.registerFileViewer({ id: "jsonl", priority: 40, exts: [".jsonl", ".ndjson"], render: jsonlRender });
      W.registerFileViewer({ id: "markdown", priority: 30, exts: [".md", ".markdown", ".mdown", ".mdx"], render: mdRender });
      W.registerFileViewer({ id: "html", priority: 25, exts: [".html", ".htm"], render: htmlRender });
      W.registerFileViewer({ id: "image", priority: 20, exts: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"], render: imageRender });
      W.registerFileViewer({ id: "text", priority: 0, exts: [], match: function(info){ return info.binary !== true; }, render: textRender });
      W.registerFileAction({
        id: "quote-to-chat",
        labelEn: "@ Quote to Chat", labelZh: "@ 引用到对话",
        when: function(){ return true; },
        run: function(){ quoteCurrent(); }
      });
    }
    W.registerTab({
      id: "files", order: 20, labelEn: "Files", labelZh: "文件",
      iconSvg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
      badgeFn: function(){ return null; },
      mount: mountTab, patch: patchTab, unmount: unmountTab, renderPrefs: renderPrefs,
      beforeLeave: function(ctx, reason){
        if (!S || S.ctx !== ctx) return true;
        return S.guard.leave(reason);
      }
    });
  }

  // ── mount ────────────────────────────────────────────────────────────────
  function mountTab(root, ctx){
    var prefs = ctx.getPrefs() || {};
    S = {
      ctx: ctx, root: root, wrap: null, treeEl: null, previewEl: null, noticeEl: null, searchEl: null,
      rootKind: prefs.root === "deliverables" ? "deliverables" : "workspace",
      layout: prefs.layout === "split" ? "split" : "merged",
      nodes: Object.create(null), children: Object.create(null),
      loaded: Object.create(null), levelLoading: Object.create(null),
      expanded: { "": true }, truncated: false, searchTimer: 0,
      selectedPath: null, fileData: null, viewer: null, viewerMode: "",
      lineAnchor: null, lineStart: null, lineEnd: null, pendingScroll: false,
      edit: null, jsonlPage: 1, page: 1,
      search: "", searchMode: "name", searchSeq: 0, searchBusy: false,
      rootsInfo: null, notice: null, loadingTree: false
    };
    S.guard = (typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY)
      ? LX_WB_DIRTY.createGuard({
          currentEditor: function(){ return S ? S.edit : null; },
          choose: askUnsavedChoice,
          save: function(edit){ return saveEdit(edit); },
          onDiscard: function(edit){ discardDraft(edit); },
        })
      : {
          leave: function(){ return !editorDirty(S.edit); },
        };
    root.innerHTML =
      '<div class="lx-wb-files" data-layout="' + S.layout + '">' +
        '<div class="lx-wb-files-bar">' +
          '<div class="lx-wb-seg lx-wb-rootseg" role="group" aria-label="' + L("File root", "文件根目录") + '">' +
            '<button type="button" class="lx-wb-segbtn" data-wb-root="workspace"><span data-wb-root-label="workspace">Workspace</span></button>' +
            '<button type="button" class="lx-wb-segbtn" data-wb-root="deliverables"><span data-wb-root-label="deliverables">Deliverables</span></button>' +
          '</div>' +
          '<div class="lx-wb-files-actions">' +
            '<button type="button" class="lx-wb-iconbtn" data-wb-layout-toggle title="' + L("Switch between single-file and split view", "切换单页 / 分栏视图") + '" aria-label="' + L("Switch between single-file and split view", "切换单页 / 分栏视图") + '" aria-pressed="false">' +
              '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg></button>' +
            '<button type="button" class="lx-wb-iconbtn lx-wb-refresh" data-wb-files-action="refresh" title="' + L("Refresh", "刷新") + '" aria-label="' + L("Refresh", "刷新") + '">' +
              '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>' +
            '<details class="lx-wb-files-more">' +
              '<summary class="lx-wb-iconbtn" title="' + L("More file actions", "更多文件操作") + '" aria-label="' + L("More file actions", "更多文件操作") + '">…</summary>' +
              '<div class="lx-wb-files-moremenu" role="group" aria-label="' + L("File actions", "文件操作") + '">' +
                '<button type="button" class="lx-wb-menurow" data-wb-files-action="new-file">' + L("New file", "新建文件") + '</button>' +
                '<button type="button" class="lx-wb-menurow" data-wb-files-action="new-folder">' + L("New folder", "新建目录") + '</button>' +
                '<span class="lx-wb-files-more-sep" data-wb-more-sep aria-hidden="true"></span>' +
                '<button type="button" class="lx-wb-menurow" data-wb-files-action="rename">' + L("Rename", "重命名") + '</button>' +
                '<button type="button" class="lx-wb-menurow lx-wb-danger" data-wb-files-action="delete">' + L("Delete", "删除") + '</button>' +
              '</div>' +
            '</details>' +
          '</div>' +
        '</div>' +
        '<div class="lx-wb-files-searchrow">' +
          '<div class="lx-wb-searchbox">' +
            '<input type="search" class="lx-wb-search" data-wb-files-search placeholder="' + L("Search files", "搜索文件") + '" aria-label="' + L("Search files", "搜索文件") + '" autocomplete="off" spellcheck="false">' +
            '<button type="button" class="lx-wb-searchmode" data-wb-search-mode title="' + L("Toggle name / content search", "切换文件名 / 内容搜索") + '">' + L("Name", "文件名") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="lx-wb-files-notice" data-wb-files-notice hidden></div>' +
        '<div class="lx-wb-files-main" data-wb-layout-mode="' + S.layout + '">' +
          '<div class="lx-wb-files-tree" data-wb-tree role="tree" aria-label="' + L("Files", "文件") + '"></div>' +
          '<div class="lx-wb-files-preview" data-wb-preview></div>' +
        '</div>' +
      '</div>';
    S.wrap = root.querySelector(".lx-wb-files");
    S.treeEl = root.querySelector("[data-wb-tree]");
    S.previewEl = root.querySelector("[data-wb-preview]");
    S.noticeEl = root.querySelector("[data-wb-files-notice]");
    S.searchEl = root.querySelector("[data-wb-files-search]");

    ctx.listen(root, "click", onClick);
    ctx.listen(root, "input", onInput);
    ctx.listen(root, "keydown", onKeydown);
    ctx.listen(root, "change", onChange);
    ctx.listen(window, "beforeunload", function(e){
      if (!S || !editorDirty(S.edit)) return;
      if (e) { e.preventDefault(); e.returnValue = ""; }
    });
    ctx.listen(window, "pagehide", function(){
      if (S && editorDirty(S.edit)) queueDraft(S.edit);
    });

    updateToolbar();
    renderPreview();
    loadRoots();
    var pending = ctx.takePendingFile();
    if (pending){
      S.rootKind = pending.root === "deliverables" ? "deliverables" : "workspace";
      S.ctx.setPrefs({ root: S.rootKind });
      updateToolbar();
    }
    loadTree().then(function(){
      if (S && pending) openFile(pending.path, { lineStart: pending.lineStart, lineEnd: pending.lineEnd });
    });
  }
  function unmountTab(){
    if (S && S.searchTimer) clearTimeout(S.searchTimer);
    S = null;
  }
  function patchTab(ctx, reason){
    if (!S) return;
    if (reason === "prefs"){
      var prefs = ctx.getPrefs() || {};
      var layout = prefs.layout === "split" ? "split" : "merged";
      if (layout !== S.layout){ S.layout = layout; applyLayout(); }
      var rootPref = prefs.root === "deliverables" ? "deliverables" : "workspace";
      if (rootPref !== S.rootKind && !S.selectedPath){ /* don't yank the root under an open file */ }
    }
  }

  function renderPrefs(host, pctx){
    var p = pctx.getPrefs() || {};
    var layout = p.layout === "split" ? "split" : "merged";
    host.innerHTML =
      '<div class="lx-wb-prefs-row"><span>' + L("Files layout", "文件布局") + '</span>' +
        '<div class="lx-wb-seg lx-wb-prefseg" role="group" aria-label="' + L("Files layout", "文件布局") + '">' +
          '<button type="button" class="lx-wb-segbtn' + (layout === "merged" ? " on" : "") + '" data-wb-pref-layout="merged">' + L("Single pane", "单页") + '</button>' +
          '<button type="button" class="lx-wb-segbtn' + (layout === "split" ? " on" : "") + '" data-wb-pref-layout="split">' + L("Split", "分栏") + '</button>' +
        '</div></div>' +
      '<div class="lx-wb-prefs-note">' + L("Single pane shows either the file list or the open file, with a back button; Split keeps the tree beside the preview for a wide workbench. The same switch is the first icon in the Files toolbar.", "单页：列表与打开的文件一次只显示一个，并提供返回按钮；分栏：目录树与预览并排，适合较宽的工作台。文件工具栏的第一个图标也可切换。") + '</div>';
    host.addEventListener("click", function(e){
      var b = e.target && e.target.closest ? e.target.closest("[data-wb-pref-layout]") : null;
      if (!b) return;
      var v = b.getAttribute("data-wb-pref-layout") === "split" ? "split" : "merged";
      pctx.setPrefs({ layout: v });
      var btns = host.querySelectorAll("[data-wb-pref-layout]");
      for (var i = 0; i < btns.length; i++) btns[i].classList.toggle("on", btns[i].getAttribute("data-wb-pref-layout") === v);
    });
  }

  // ── roots & toolbar ──────────────────────────────────────────────────────
  async function loadRoots(){
    if (!S) return;
    var ctx = S.ctx;
    try {
      var res = await wbCall("wb.roots", {}, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.rootsInfo = res.roots || null;
      if (S.rootsInfo){
        var w = S.rootsInfo.workspace || {}, d = S.rootsInfo.deliverables || {};
        var wl = S.wrap && S.wrap.querySelector('[data-wb-root-label="workspace"]');
        var dl = S.wrap && S.wrap.querySelector('[data-wb-root-label="deliverables"]');
        if (wl) wl.textContent = w.name || L("Workspace", "工作区");
        if (dl) dl.textContent = d.name || L("Deliverables", "交付物");
        var wb = S.wrap && S.wrap.querySelector('[data-wb-root="workspace"]');
        var db = S.wrap && S.wrap.querySelector('[data-wb-root="deliverables"]');
        if (wb) wb.title = w.path || "";
        if (db) db.title = (d.path || "") + (d.outbox != null ? " · outbox: " + d.outbox : "");
      }
    } catch (e) {
      if (!isAbort(e) && S && S.ctx === ctx) setNotice("warn", escH(errText(e)));
    }
  }
  function updateToolbar(){
    if (!S) return;
    var btns = S.wrap.querySelectorAll("[data-wb-root]");
    for (var i = 0; i < btns.length; i++){
      var on = btns[i].getAttribute("data-wb-root") === S.rootKind;
      btns[i].classList.toggle("on", on);
      btns[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
    var layoutBtn = S.wrap.querySelector("[data-wb-layout-toggle]");
    if (layoutBtn){
      var splitOn = S.layout === "split";
      layoutBtn.classList.toggle("on", splitOn);
      layoutBtn.setAttribute("aria-pressed", splitOn ? "true" : "false");
      layoutBtn.title = splitOn
        ? L("Switch to single-pane file view", "切换为单页文件视图")
        : L("Switch to split tree and preview", "切换为树与预览并排");
    }
    var main = S.wrap.querySelector(".lx-wb-files-main");
    if (main) main.setAttribute("data-wb-layout-mode", S.layout);
    S.wrap.setAttribute("data-layout", S.layout);
    var modeBtn = S.wrap.querySelector("[data-wb-search-mode]");
    if (modeBtn){
      modeBtn.textContent = S.searchMode === "content" ? L("Content", "内容") : L("Name", "文件名");
      modeBtn.classList.toggle("on", S.searchMode === "content");
    }
    if (S.searchEl){
      S.searchEl.placeholder = S.searchMode === "content" ? L("Search file contents", "搜索文件内容") : L("Search file names", "搜索文件名");
    }
    var writable = S.rootKind === "workspace";
    var mut = S.wrap.querySelectorAll('[data-wb-files-action="new-file"],[data-wb-files-action="new-folder"],[data-wb-files-action="rename"],[data-wb-files-action="delete"]');
    for (var k = 0; k < mut.length; k++){
      var act = mut[k].getAttribute("data-wb-files-action");
      var needsSel = act === "rename" || act === "delete";
      var allowed = writable && (!needsSel || !!S.selectedPath);
      mut[k].hidden = !allowed;
      mut[k].disabled = !allowed;
    }
    var sep = S.wrap.querySelector("[data-wb-more-sep]");
    if (sep) sep.hidden = !(writable && S.selectedPath);
  }
  function applyLayout(){
    if (!S) return;
    updateToolbar();
  }
  function setNotice(level, html){
    if (!S || !S.noticeEl) return;
    if (!html){ S.noticeEl.hidden = true; S.noticeEl.innerHTML = ""; S.notice = null; return; }
    S.notice = { level: level, html: html };
    S.noticeEl.hidden = false;
    S.noticeEl.className = "lx-wb-files-notice lx-wb-notice-" + level;
    S.noticeEl.innerHTML = html;
  }

  // ── tree ─────────────────────────────────────────────────────────────────
  function sortTreeChildren(list){
    list.sort(function(a, b){
      if ((a.kind === "dir") !== (b.kind === "dir")) return a.kind === "dir" ? -1 : 1;
      return String(a.name || a.path).localeCompare(String(b.name || b.path));
    });
    return list;
  }
  function resetTreeState(){
    S.children = Object.create(null);
    S.loaded = Object.create(null);
    S.levelLoading = Object.create(null);
    S.expanded = { "": true };
    S.truncated = false;
  }
  // One level at a time. A workspace with a thousand files used to keep the
  // whole pane on "Loading…" for 6+ seconds because every request walked six
  // levels and binary-sniffed every file. Expanding a folder now asks only
  // for that folder's direct children.
  async function loadLevel(parent, opts){
    parent = String(parent || "");
    if (!S) return [];
    if (S.loaded[parent] && !(opts && opts.force)) return S.children[parent] || [];
    if (S.levelLoading[parent]) return S.levelLoading[parent];
    var ctx = S.ctx, rootKind = S.rootKind;
    var req = wbCall("fs.tree", { root: rootKind, paths: [parent], depth: 1 }, { signal: ctx.signal }).then(function(res){
      if (!S || S.ctx !== ctx || S.rootKind !== rootKind) return [];
      // Keep only this level. An older server that ignores `depth` returns
      // a recursive list; without this filter the whole repository would
      // land in the root as if it were flat.
      var all = Array.isArray(res.entries) ? res.entries : [];
      var entries = sortTreeChildren(all.filter(function(en){
        var rel = String(en.path || "");
        var ep = en.parent != null ? en.parent
          : (rel.indexOf("/") >= 0 ? rel.slice(0, rel.lastIndexOf("/")) : "");
        return ep === parent;
      }));
      S.children[parent] = entries;
      S.loaded[parent] = true;
      if (res.truncated) S.truncated = true;
      return entries;
    });
    S.levelLoading[parent] = req;
    function cleanup(){ if (S && S.levelLoading[parent] === req) delete S.levelLoading[parent]; }
    req.then(cleanup, cleanup);
    return req;
  }
  async function loadTree(){
    if (!S) return;
    var ctx = S.ctx;
    resetTreeState();
    S.loadingTree = true;
    renderTreeLoading();
    try {
      await loadLevel("", { force: true });
      if (!S || S.ctx !== ctx) return;
      S.loadingTree = false;
      if (S.search.trim()) runSearch(); else renderTree();
      if (S.truncated) setNotice("warn", L("The tree is truncated (entry limit). Use search to find deeper files.", "目录树已截断（条目上限）。可用搜索查找更深层文件。"));
      else if (S.notice && S.notice.level === "warn") setNotice(null, "");
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.loadingTree = false;
      renderTreeError(e);
    }
  }
  async function reloadTreeLevels(){
    if (!S) return;
    var ctx = S.ctx;
    var dirs = Object.keys(S.expanded).filter(function(p){ return p && S.loaded[p]; })
      .sort(function(a, b){ return a.split("/").length - b.split("/").length; });
    try {
      await loadLevel("", { force: true });
      for (var i = 0; i < dirs.length; i++){
        if (!S || S.ctx !== ctx || !S.expanded[dirs[i]]) continue;
        await loadLevel(dirs[i], { force: true });
      }
      if (!S || S.ctx !== ctx) return;
      if (S.search.trim()) runSearch(); else renderTree();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      setNotice("warn", escH(errText(e)));
    }
  }
  function renderTreeLoading(){
    if (!S || !S.treeEl) return;
    S.treeEl.innerHTML = '<div class="lx-wb-tree-note">' + L("Loading…", "加载中…") + '</div>';
  }
  function renderTreeError(e){
    if (!S || !S.treeEl) return;
    S.treeEl.innerHTML = '<div class="lx-wb-tree-note lx-wb-error">' + escH(errText(e)) + '</div>';
  }
  function treeRows(parent, depth, out){
    var kids = S.children[parent] || [];
    for (var i = 0; i < kids.length; i++){
      var en = kids[i];
      if (en.kind === "dir"){
        var dirPath = en.path;
        var open = !!S.expanded[dirPath];
        out.push('<button type="button" class="lx-wb-tree-row lx-wb-tree-dir" role="treeitem" aria-expanded="' + (open ? "true" : "false") +
          '" data-wb-dir="' + escH(dirPath) + '" data-depth="' + depth + '" title="' + escH(dirPath) + '">' +
          '<span class="lx-wb-tree-chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span>' +
          '<span class="lx-wb-tree-name">' + escH(en.name || baseName(en.path)) + '</span></button>');
        if (open){
          if (S.loaded[dirPath]) treeRows(dirPath, depth + 1, out);
          else out.push('<div class="lx-wb-tree-note lx-wb-tree-loading" data-depth="' + (depth + 1) + '">' +
            L("Loading…", "加载中…") + '</div>');
        }
      } else {
        var sel = S.selectedPath === en.path;
        var g = en.git || null;
        out.push('<button type="button" class="lx-wb-tree-row lx-wb-tree-file' + (sel ? " on" : "") + '" role="treeitem" data-wb-file="' + escH(en.path) + '" data-depth="' + depth + '" title="' + escH(en.path) + '"' + (sel ? ' aria-current="true"' : "") + '>' +
          '<span class="lx-wb-tree-chev lx-wb-tree-dot" aria-hidden="true"></span>' +
          '<span class="lx-wb-tree-name">' + escH(en.name || baseName(en.path)) + '</span>' +
          (g ? '<span class="lx-wb-git-badge' + gitClass(g) + '" title="Git: ' + escH(g) + '">' + escH(g) + '</span>' : "") +
          '</button>');
      }
    }
  }
  function renderTree(){
    if (!S || !S.treeEl) return;
    var rootKids = S.children[""] || [];
    if (!rootKids.length && S.loaded[""]){
      S.treeEl.innerHTML = '<div class="lx-wb-tree-note">' + L("This folder is empty.", "此目录为空。") + '</div>';
      return;
    }
    var out = [];
    treeRows("", 0, out);
    S.treeEl.innerHTML = '<div class="lx-wb-tree-list" role="group">' + out.join("") + '</div>';
    applyDepths(S.treeEl);
  }
  function applyDepths(host){
    var rows = host.querySelectorAll("[data-depth]");
    for (var i = 0; i < rows.length; i++){
      var d = num(rows[i].getAttribute("data-depth"));
      rows[i].style.paddingLeft = (6 + d * 12) + "px";
    }
  }
  async function ensureDirLoaded(dir){
    if (!S) return;
    var clean = String(dir || "").replace(/^\/+|\/+$/g, "");
    if (!S.loaded[""]) await loadLevel("");
    var parts = clean ? clean.split("/") : [];
    var acc = "";
    for (var i = 0; i < parts.length; i++){
      acc = acc ? acc + "/" + parts[i] : parts[i];
      S.expanded[acc] = true;
      if (!S.loaded[acc]) await loadLevel(acc);
    }
  }
  async function ensurePathLoaded(path){
    if (!S) return;
    var parts = String(path || "").split("/");
    parts.pop();
    await ensureDirLoaded(parts.join("/"));
  }
  function toggleDir(path){
    if (!S) return;
    if (S.expanded[path]){ delete S.expanded[path]; renderTree(); return; }
    S.expanded[path] = true;
    var ctx = S.ctx;
    if (S.loaded[path]){ renderTree(); return; }
    renderTree();
    loadLevel(path).then(function(){
      if (!S || S.ctx !== ctx) return;
      if (S.search.trim()) runSearch(); else renderTree();
    }).catch(function(e){
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      delete S.expanded[path];
      setNotice("warn", escH(errText(e)));
      renderTree();
    });
  }

  // ── search ───────────────────────────────────────────────────────────────
  function runSearch(){
    if (!S) return;
    var q = String(S.search || "").trim();
    if (!q){ if (!S.loadingTree) renderTree(); return; }
    var seq = ++S.searchSeq;
    var ctx = S.ctx;
    S.searchBusy = true;
    S.treeEl.innerHTML = '<div class="lx-wb-tree-note">' + L("Searching file contents…", "正在搜索文件内容…") + '</div>';
    wbCall("fs.search", { root: S.rootKind, query: q, mode: S.searchMode, limit: 80 }, { signal: ctx.signal }).then(function(res){
      if (!S || S.ctx !== ctx || seq !== S.searchSeq) return;
      S.searchBusy = false;
      var results = Array.isArray(res.results) ? res.results : [];
      renderSearchHits(results.map(function(r){ return { path: r.path, line: r.line, text: r.text, kind: "content" }; }), q, !!res.truncated);
    }).catch(function(e){
      if (isAbort(e) || !S || S.ctx !== ctx || seq !== S.searchSeq) return;
      S.searchBusy = false;
      S.treeEl.innerHTML = '<div class="lx-wb-tree-note lx-wb-error">' + escH(errText(e)) + '</div>';
    });
  }
  function renderSearchHits(hits, q, truncated){
    if (!S) return;
    if (!hits.length){
      S.treeEl.innerHTML = '<div class="lx-wb-tree-note">' + L("No matches for", "没有匹配") + ' "' + escH(q) + '".</div>';
      return;
    }
    var html = '<div class="lx-wb-search-results">' +
      '<div class="lx-wb-search-count">' + hits.length + ' ' + L("matches", "个匹配") + (truncated ? " · " + L("truncated", "已截断") : "") + '</div>' +
      hits.map(function(h){
        if (h.kind === "name"){
          return '<button type="button" class="lx-wb-search-hit" data-wb-file="' + escH(h.path) + '">' +
            '<span class="lx-wb-search-path">' + escH(h.path) + '</span>' +
            (h.git ? '<span class="lx-wb-git-badge' + gitClass(h.git) + '">' + escH(h.git) + '</span>' : "") + '</button>';
        }
        var hasLine = h.line != null && Number(h.line) > 0;
        return '<button type="button" class="lx-wb-search-hit" data-wb-file="' + escH(h.path) + '"' + (hasLine ? ' data-wb-open-line="' + num(h.line) + '"' : '') + '>' +
          '<span class="lx-wb-search-path">' + escH(h.path) + (hasLine ? ':' + num(h.line) : '') + '</span>' +
          '<span class="lx-wb-search-text">' + escH(h.text || "") + '</span></button>';
      }).join("") + '</div>';
    S.treeEl.innerHTML = html;
  }

  // ── file read / preview ──────────────────────────────────────────────────
  function metaLine(data){
    var bits = [];
    bits.push(L("Size", "大小") + " " + fmtBytes(data.size != null ? data.size : data.total_bytes));
    bits.push(L("Modified", "修改") + " " + fmtTime(data.mtime_ms));
    if (data.encoding) bits.push(escH(data.encoding));
    if (data.total_pages > 1) bits.push(L("Page", "页") + " " + num(data.page || 1) + "/" + num(data.total_pages));
    if (data.binary) bits.push(L("binary", "二进制"));
    return bits.map(function(b){ return '<span>' + b + '</span>'; }).join('<span class="lx-wb-meta-dot">·</span>');
  }
  function defaultViewerMode(viewer, lineStart){
    if (!viewer) return "";
    if (viewer.id === "html") return "source";
    if (viewer.id === "markdown") return lineStart ? "source" : "preview";
    return "";
  }
  async function loadPage(page, opts){
    if (!S || !S.selectedPath) return;
    opts = opts || {};
    var ctx = S.ctx, path = S.selectedPath, root = S.rootKind;
    try {
      var data = await wbCall("fs.read", { root: root, path: path, page: page || 1, page_bytes: 65536 }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx || S.selectedPath !== path || S.rootKind !== root) return;
      S.fileData = data;
      S.page = data.page || page || 1;
      S.viewer = (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.matchFileViewer)
        ? LX_WORKBENCH.matchFileViewer({ path: path, ext: extOf(path), binary: !!data.binary }) : null;
      if (opts.resetMode) S.viewerMode = defaultViewerMode(S.viewer, S.lineStart);
      if (opts.jsonlPage) S.jsonlPage = opts.jsonlPage;
      S.pendingScroll = !!opts.scroll;
      renderPreview();
      renderTree();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.fileData = null;
      S.previewEl.innerHTML = '<div class="lx-wb-preview-empty lx-wb-error">' + escH(errText(e)) + '</div>';
    }
  }
  function openFile(path, opts){
    if (!S) return;
    return leaveThen("open-file", function(){ openFileNow(path, opts); });
  }
  function openFileNow(path, opts){
    if (!S) return;
    opts = opts || {};
    S.selectedPath = path;
    S.lineStart = opts.lineStart != null ? num(opts.lineStart) : null;
    S.lineEnd = opts.lineEnd != null ? num(opts.lineEnd) : S.lineStart;
    S.lineAnchor = S.lineStart;
    S.edit = null;
    S.jsonlPage = 1;
    S.viewerMode = "";
    S.fileData = null;
    S.page = 1;
    if (S.wrap){
      S.wrap.classList.add("has-file");
      var more = S.wrap.querySelector(".lx-wb-files-more");
      if (more) more.removeAttribute("open");
    }
    updateToolbar();
    var shownPath = path;
    ensurePathLoaded(shownPath).then(function(){
      if (!S || S.selectedPath !== shownPath) return;
      if (S.search.trim()) runSearch(); else renderTree();
    }).catch(function(e){
      if (!isAbort(e) && S) setNotice("warn", escH(errText(e)));
    });
    renderTree();
    S.previewEl.innerHTML = '<div class="lx-wb-preview-empty">' + L("Loading…", "加载中…") + '</div>';
    loadPage(1, { resetMode: true, scroll: S.lineStart != null });
  }
  function refreshPreview(){
    if (!S || !S.selectedPath) return;
    var st = S.lineStart, en = S.lineEnd;
    loadPage(S.page || 1, { resetMode: !S.viewerMode, scroll: false });
    S.lineStart = st; S.lineEnd = en;
  }

  function backButtonHtml(){
    if (!S || S.layout === "split") return "";
    return '<button type="button" class="lx-wb-iconbtn lx-wb-backbtn" data-wb-action="back" title="' + L("Back to all files", "返回文件列表") + '" aria-label="' + L("Back to all files", "返回文件列表") + '">' +
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button>';
  }
  function previewHeaderHtml(){
    var data = S.fileData || {};
    var path = S.selectedPath || "";
    var viewer = S.viewer;
    var writable = S.rootKind === "workspace";
    var actions = "";
    try {
      var list = LX_WORKBENCH.getFileActions({ path: path, root: S.rootKind, ext: extOf(path), binary: !!data.binary });
      actions = list.map(function(a){
        return '<button type="button" class="btn btn-sm btn-tertiary" data-wb-file-action="' + escH(a.id) + '">' + escH(zh() ? (a.labelZh || a.labelEn) : (a.labelEn || a.labelZh)) + '</button>';
      }).join("");
    } catch (e) { actions = ""; }
    var modeBtn = "";
    if (viewer && viewer.id === "markdown"){
      modeBtn = '<button type="button" class="btn btn-sm btn-secondary" data-wb-action="mode">' + (S.viewerMode === "source" ? L("Preview", "预览") : L("Source", "源码")) + '</button>';
    } else if (viewer && viewer.id === "html"){
      modeBtn = '<button type="button" class="btn btn-sm btn-secondary" data-wb-action="mode">' + (S.viewerMode === "preview" ? L("Source", "源码") : L("Sandbox preview", "沙箱预览")) + '</button>';
    }
    var encodable = data.encoding === "utf-8" || data.encoding === "utf-8-sig" || data.encoding === "gb18030";
    var previewNewlines = newlineInfo(data.content || "");
    var unsupportedNewlines = !!(data.newline_mixed
      || (!data.truncated && !previewNewlines.supported));
    var canEdit = writable && viewer && viewer.id !== "image" && !data.binary && encodable
      && !unsupportedNewlines && !!data.revision_sha256
      && num(data.total_chars) <= MAX_EDIT_CHARS && !S.edit;
    var editBlocked = writable && viewer && viewer.id !== "image" && !data.binary && !canEdit && !S.edit
      && (unsupportedNewlines || !encodable || !data.revision_sha256
          || num(data.total_chars) > MAX_EDIT_CHARS);
    var editBlockedText = unsupportedNewlines
      ? L("read-only: mixed or unsupported newlines", "只读：混合或不支持的换行符")
      : num(data.total_chars) > MAX_EDIT_CHARS
      ? L("read-only: too large for the editor", "只读：文件过大，无法编辑")
      : (!encodable ? L("read-only: unsupported encoding", "只读：不支持的编码")
                    : L("read-only: reload required", "只读：需要重载"));
    var editBtn = canEdit ? '<button type="button" class="btn btn-sm btn-secondary" data-wb-action="edit">' + L("Edit", "编辑") + '</button>' : "";
    var range = S.lineStart ? '<span class="lx-wb-line-info" data-wb-line-info>' + lineRangeToken(S.lineStart, S.lineEnd) + '</span>' : '<span class="lx-wb-line-info" data-wb-line-info></span>';
    return '<div class="lx-wb-preview-head">' +
      '<div class="lx-wb-preview-leading">' + backButtonHtml() +
        '<div class="lx-wb-preview-title"><span class="lx-wb-preview-root">' + (S.rootKind === "deliverables" ? L("Deliverables", "交付物") : L("Workspace", "工作区")) + '</span>' +
        '<span class="lx-wb-preview-path" title="' + escH(path) + '">' + escH(path) + '</span></div></div>' +
      '<div class="lx-wb-preview-actions">' + range + modeBtn + actions + editBtn +
        '<button type="button" class="btn btn-sm btn-tertiary" data-wb-action="reload" title="' + L("Reload from disk", "从磁盘重新加载") + '">' + L("Reload", "重载") + '</button>' +
      '</div></div>' +
      '<div class="lx-wb-preview-meta">' + metaLine(data) + (writable ? "" : ' <span class="lx-wb-readonly-tag">' + L("read-only", "只读") + '</span>') +
      (editBlocked ? ' <span class="lx-wb-readonly-tag">' + escH(editBlockedText) + '</span>' : "") + '</div>';
  }
  function pagerHtml(data){
    var total = num(data.total_pages) || 1, page = num(data.page) || 1;
    if (total <= 1) return "";
    return '<div class="lx-wb-file-pager">' +
      '<button type="button" class="btn btn-sm btn-tertiary" data-wb-page="' + (page - 1) + '"' + (page <= 1 ? " disabled" : "") + '>' + L("Prev page", "上一页") + '</button>' +
      '<span class="lx-wb-pager-info">' + L("Page", "第") + " " + page + " / " + total + " " + L("", "页") + '</span>' +
      '<button type="button" class="btn btn-sm btn-tertiary" data-wb-page="' + (page + 1) + '"' + (page >= total ? " disabled" : "") + '>' + L("Next page", "下一页") + '</button></div>';
  }
  function renderPreview(){
    if (!S || !S.previewEl) return;
    if (S.wrap) S.wrap.classList.toggle("has-file", !!S.selectedPath);
    if (!S.selectedPath){
      S.previewEl.innerHTML = '<div class="lx-wb-preview-empty"><div class="lx-wb-empty-title">' + L("Choose a file to preview", "选择一个文件进行预览") + '</div>' +
        '<div class="lx-wb-empty-hint">' + L("Browse the workspace or deliverables. Markdown, JSON Lines, HTML, images and plain text open here. Use @ Quote to Chat to add a file reference.", "浏览工作区或交付物。可在此打开 Markdown、JSONL、HTML、图片与纯文本。使用“@ 引用到对话”添加文件引用。") + '</div></div>';
      return;
    }
    if (S.edit){ S.previewEl.innerHTML = editorHtml(); wireEditor(); return; }
    var data = S.fileData;
    if (!data){ return; }
    var viewer = S.viewer;
    var body = "";
    if (!viewer){
      body = '<div class="lx-wb-preview-empty"><div class="lx-wb-empty-title">' + L("No preview available", "没有可用预览") + '</div>' +
        '<div class="lx-wb-empty-hint">' + L("This file is binary or has no registered viewer. Metadata is shown above; no content is fabricated.", "此文件为二进制或没有已注册的预览器。上方显示元数据，不会伪造内容。") + '</div></div>';
    } else {
      try {
        body = viewer.render({ path: S.selectedPath, root: S.rootKind, data: data, content: data.content || "", binary: !!data.binary, lineStart: S.lineStart, lineEnd: S.lineEnd, mode: S.viewerMode, jsonlPage: S.jsonlPage, readonly: S.rootKind !== "workspace" });
      } catch (e) {
        body = '<div class="lx-wb-preview-empty lx-wb-error">' + escH(errText(e)) + '</div>';
      }
    }
    S.previewEl.innerHTML = previewHeaderHtml() + '<div class="lx-wb-preview-body" data-wb-preview-body>' + body + '</div>' + pagerHtml(data);
    afterPreviewRender();
  }
  function afterPreviewRender(){
    if (!S || !S.previewEl) return;
    // Give rendered Markdown headings stable ids so the outline can jump.
    if (S.viewer && S.viewer.id === "markdown" && S.viewerMode !== "source"){
      var hs = S.previewEl.querySelectorAll(".lx-wb-md .mdh");
      for (var i = 0; i < hs.length; i++) hs[i].id = "wb-md-h-" + i;
    }
    if (S.pendingScroll){
      S.pendingScroll = false;
      var hl = S.previewEl.querySelector(".lx-wb-line-hl");
      if (hl && hl.scrollIntoView){ try { hl.scrollIntoView({ block: "center" }); } catch (e) { /* ignore */ } }
    }
  }

  // ── inline editor ────────────────────────────────────────────────────────
  function editorHtml(){
    var e = S.edit || {};
    var conflict = e.conflict
      ? '<div class="lx-wb-conflict" data-wb-conflict role="alert"><span>' + escH(e.error || L("The file changed on disk.", "文件已在磁盘上更改。")) + '</span>' +
        '<button type="button" class="btn btn-sm btn-secondary" data-wb-action="reload-from-disk">' + L("Reload from disk", "从磁盘重新加载") + '</button></div>'
      : '<div class="lx-wb-conflict" data-wb-conflict role="alert" hidden></div>';
    var status = e.saved ? L("Saved", "已保存") : (editorDirty(e) ? L("Unsaved changes", "有未保存更改") : L("No changes", "没有更改"));
    return '<div class="lx-wb-editor-wrap">' +
      '<div class="lx-wb-preview-head">' +
        '<div class="lx-wb-preview-leading">' + backButtonHtml() +
          '<div class="lx-wb-preview-title"><span class="lx-wb-preview-root">' + (S.rootKind === "deliverables" ? L("Deliverables", "交付物") : L("Workspace", "工作区")) + '</span>' +
          '<span class="lx-wb-preview-path" title="' + escH(S.selectedPath) + '">' + escH(S.selectedPath) + '</span></div></div>' +
        '<div class="lx-wb-preview-actions">' +
          '<span class="lx-wb-edit-status" data-wb-edit-status>' + escH(status) + '</span>' +
          '<button type="button" class="btn btn-sm btn-primary" data-wb-action="save">' + L("Save", "保存") + '</button>' +
          '<button type="button" class="btn btn-sm btn-tertiary" data-wb-action="cancel-edit">' + L("Cancel", "取消") + '</button>' +
          '<button type="button" class="btn btn-sm btn-tertiary" data-wb-file-action="quote-to-chat">' + L("@ Quote to Chat", "@ 引用到对话") + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="lx-wb-preview-meta">' + metaLine(S.fileData || {}) + '<span class="lx-wb-meta-dot">·</span><span>' + L("Editing with Ctrl/Cmd+S to save", "编辑中，Ctrl/Cmd+S 保存") + '</span></div>' +
      conflict +
      '<textarea class="lx-wb-editor" data-wb-editor spellcheck="false" aria-label="' + L("File editor", "文件编辑器") + '">' + escH(e.content || "") + '</textarea>' +
      '</div>';
  }
  function wireEditor(){
    if (!S || !S.edit || !S.previewEl) return;
    var ta = S.previewEl.querySelector("[data-wb-editor]");
    if (!ta) return;
    ta.addEventListener("input", function(){
      if (!S || !S.edit) return;
      S.edit.content = ta.value;
      S.edit.dirty = editorDirty(S.edit);
      S.edit.saved = false;
      updateEditStatus();
      queueDraft(S.edit);
    });
    ta.addEventListener("keydown", function(e){
      if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "s"){
        e.preventDefault();
        saveEdit();
        return;
      }
      if (e.key === "Tab" && !e.shiftKey){
        e.preventDefault();
        var start = ta.selectionStart, end = ta.selectionEnd;
        var v = ta.value;
        ta.value = v.slice(0, start) + "  " + v.slice(end);
        ta.selectionStart = ta.selectionEnd = start + 2;
        if (S && S.edit){
          S.edit.content = ta.value; S.edit.dirty = editorDirty(S.edit); S.edit.saved = false;
          updateEditStatus(); queueDraft(S.edit);
        }
      }
    });
  }
  function updateEditStatus(){
    if (!S || !S.edit || !S.previewEl) return;
    var st = S.previewEl.querySelector("[data-wb-edit-status]");
    if (st) st.textContent = S.edit.saving ? L("Saving…", "保存中…") : (S.edit.saved ? L("Saved", "已保存") : (editorDirty(S.edit) ? L("Unsaved changes", "有未保存更改") : L("No changes", "没有更改")));
    var c = S.previewEl.querySelector("[data-wb-conflict]");
    if (c){
      if (S.edit.conflict){
        c.hidden = false;
        c.innerHTML = '<span>' + escH(S.edit.error || L("The file changed on disk. Reload before saving again.", "文件已在磁盘上更改，请重新加载后再保存。")) + '</span>' +
          '<button type="button" class="btn btn-sm btn-secondary" data-wb-action="reload-from-disk">' + L("Reload from disk", "从磁盘重新加载") + '</button>';
      } else { c.hidden = true; }
    }
  }
  async function beginEdit(){
    if (!S || !S.fileData || S.rootKind !== "workspace" || S.fileData.binary) return;
    var ctx = S.ctx, data = S.fileData, path = S.selectedPath;
    if (num(data.total_chars) > MAX_EDIT_CHARS || !data.revision_sha256
        || (data.encoding !== "utf-8" && data.encoding !== "utf-8-sig" && data.encoding !== "gb18030")){
      toastMsg(L("This file is too large to edit safely in the workbench.", "文件过大，无法在工作台中安全编辑。"));
      return;
    }
    try {
      // Read one bounded, complete revision. Never append independent page
      // snapshots into a save: the server would see a mix of file versions.
      var full = await wbCall("fs.read", { root: S.rootKind, path: path, full: true }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx || S.selectedPath !== path) return;
      if (full.binary || full.truncated || full.full !== true || !full.revision_sha256) throw new Error("incomplete read");
      if (full.revision_sha256 !== data.revision_sha256){ toastMsg(L("The file changed while opening the editor. Reload it first.", "打开编辑器时文件已更改，请先重载。")); return; }
      var originalNewlines = newlineInfo(full.content || "");
      if (!originalNewlines.supported){
        data.newline_mixed = true;
        renderPreview();
        toastMsg(L("This file mixes newline styles or uses bare CR. It stays read-only so saving cannot normalize it.",
                   "此文件混用了换行符或使用单独的 CR。为免保存时改写，文件保持只读。"));
        return;
      }
      var baseline = editorText(full.content || "");
      var editorId = await windowEditorId();
      if (!S || S.ctx !== ctx || S.selectedPath !== path) return;
      var edit = {
        editorId: editorId, root: "workspace", path: path,
        content: baseline, baseline: baseline, mtime_ms: full.mtime_ms,
        revision_sha256: full.revision_sha256, encoding: full.encoding,
        has_bom: !!full.has_bom, newline: originalNewlines.eol,
        newline_style: originalNewlines.style, dirty: false, saved: false, saving: false,
        savingPromise: null, conflict: false, error: "", backupError: ""
      };
      var store = drafts();
      var candidates = store ? await store.candidates("workspace", path, edit.editorId) : [];
      if (!S || S.ctx !== ctx || S.selectedPath !== path) return;
      var plan = (typeof LX_WB_DIRTY !== "undefined" && LX_WB_DIRTY && LX_WB_DIRTY.restorePlan)
        ? LX_WB_DIRTY.restorePlan(candidates, edit.revision_sha256) : null;
      if (plan){
        var draft = plan.draft;
        var sameRevision = plan.sameRevision;
        edit.editorId = draft.editorId || edit.editorId;
        if (!sameRevision){
          edit.newline = draft.newline === "\r\n" || draft.newline === "\n"
            ? draft.newline : edit.newline;
          edit.newline_style = draft.newline_style
            || (edit.newline === "\r\n" ? "crlf" : "lf");
        }
        edit.content = editorText(String(draft.content || ""));
        edit.saved = false;
        if (sameRevision){
          setNotice("note", escH(L("Recovered an unsaved hot-exit draft for this file.", "已恢复此文件未保存的热退出草稿。")));
        } else {
          // Keep the draft's base revision. The disk has moved on, so a save
          // must lose the CAS battle and ask for an explicit reload.
          edit.revision_sha256 = draft.revision_sha256 || edit.revision_sha256;
          edit.mtime_ms = draft.mtime_ms;
          edit.encoding = draft.encoding || edit.encoding;
          edit.has_bom = !!draft.has_bom;
          edit.conflict = true;
          edit.error = L("This recovered draft is based on a different file revision. Saving will stop as a conflict; copy what you need, then reload from disk.",
                         "恢复的草稿基于旧文件版本。保存会因冲突而停止；请复制需要的内容，然后从磁盘重载。");
          setNotice("warn", escH(edit.error));
        }
        edit.dirty = editorDirty(edit);
        if (edit.dirty) queueDraft(edit); else await discardDraft(edit);
      } else {
        setNotice(null, "");
      }
      S.edit = edit;
    } catch (e) {
      if (!isAbort(e)) toastMsg(errText(e));
      return;
    }
    S.viewerMode = "edit";
    renderPreview();
    var ta = S.previewEl.querySelector("[data-wb-editor]");
    if (ta) try { ta.focus(); } catch (e) { /* ignore */ }
  }
  async function saveEdit(expectedEdit){
    if (!S || !S.edit) return false;
    var edit = S.edit;
    if (expectedEdit && expectedEdit !== edit) return false;
    if (edit.saving) return false;
    var ctx = S.ctx, path = edit.path;
    var submitted = editorText(edit.content);
    var storedContent = storageText(submitted, edit.newline || "\n");
    var draftBeforeSave = draftIdentity(edit);
    edit.saving = true;
    edit.conflict = false;
    updateEditStatus();
    var work = (async function(){
      try {
        var res = await wbCall("fs.write", {
          root: "workspace", path: path, content: storedContent,
          expected_mtime_ms: edit.mtime_ms,
          expected_revision_sha256: edit.revision_sha256,
          encoding: edit.encoding, has_bom: edit.has_bom
        }, { signal: ctx.signal });
        if (!S || S.ctx !== ctx || S.edit !== edit) return false;
        edit.saving = false;
        edit.mtime_ms = res.mtime_ms;
        edit.revision_sha256 = res.revision_sha256;
        edit.encoding = res.encoding || edit.encoding;
        edit.has_bom = !!res.has_bom;
        edit.baseline = submitted;
        edit.dirty = editorDirty(edit);
        edit.saved = !edit.dirty;
        edit.conflict = false;
        edit.error = "";
        if (S.fileData){
          S.fileData.content = storedContent; S.fileData.mtime_ms = res.mtime_ms;
          S.fileData.revision_sha256 = res.revision_sha256;
          S.fileData.encoding = edit.encoding; S.fileData.has_bom = edit.has_bom;
          S.fileData.newline = edit.newline; S.fileData.newline_style = edit.newline_style;
          S.fileData.total_pages = 1; S.fileData.page = 1; S.fileData.truncated = false;
          S.fileData.total_chars = storedContent.length;
        }
        // The draft was written under the pre-save revision. Remove that
        // exact key after the server has committed the new revision; a
        // concurrent edit then starts a fresh draft under the new revision.
        await discardDraft(draftBeforeSave, edit);
        if (edit.dirty) queueDraft(edit);
        updateEditStatus();
        toastMsg(L("Saved", "已保存"));
        reloadTreeLevels();
        return !edit.dirty;
      } catch (e) {
        if (!S || S.ctx !== ctx || S.edit !== edit) return false;
        edit.saving = false;
        edit.conflict = true;
        edit.error = (e && (e.code === "mtime_conflict" || e.code === "revision_conflict" || e.code === "encoding_conflict"))
          ? L("The file changed on disk. Reload before saving again.", "文件已在磁盘上更改，请重新加载后再保存。")
          : errText(e);
        updateEditStatus();
        return false;
      }
    })();
    edit.savingPromise = work;
    try { return await work; }
    finally { if (edit.savingPromise === work) edit.savingPromise = null; }
  }
  function cancelEdit(){
    if (!S || !S.edit) return;
    return leaveThen("cancel-edit", function(){
      if (S.edit) discardDraft(S.edit);
      S.edit = null;
      S.viewerMode = defaultViewerMode(S.viewer, S.lineStart);
      renderPreview();
    });
  }
  function reloadFromDisk(){
    if (!S || !S.selectedPath) return;
    return leaveThen("reload-from-disk", function(){
      if (S.edit) discardDraft(S.edit);
      S.edit = null;
      S.backupError = "";
      loadPage(S.page || 1, { resetMode: true, scroll: false });
    });
  }

  // ── line selection ───────────────────────────────────────────────────────
  function selectLine(line, shift){
    if (!S || !line) return;
    if (shift && S.lineAnchor != null){
      S.lineStart = Math.min(S.lineAnchor, line);
      S.lineEnd = Math.max(S.lineAnchor, line);
    } else {
      S.lineAnchor = line;
      S.lineStart = line;
      S.lineEnd = line;
    }
    var rows = S.previewEl.querySelectorAll("[data-wb-line]");
    for (var i = 0; i < rows.length; i++){
      var n = num(rows[i].getAttribute("data-wb-line"));
      rows[i].classList.toggle("lx-wb-line-hl", n >= S.lineStart && n <= S.lineEnd);
    }
    var info = S.previewEl.querySelector("[data-wb-line-info]");
    if (info) info.textContent = lineRangeToken(S.lineStart, S.lineEnd);
  }

  // ── mutations ────────────────────────────────────────────────────────────
  async function mutate(op){
    if (!S) return;
    if (S.rootKind !== "workspace"){
      toastMsg(L("Deliverables are read-only.", "交付物为只读。"));
      return;
    }
    var ctx = S.ctx;
    var path = S.selectedPath || "";
    var params = { root: "workspace", op: op, path: "" };
    var reopen = null;
    try {
      // Rename/delete changes the path the editor is bound to. Resolve its
      // dirty state before asking for the new path or deleting the file.
      if ((op === "rename" || op === "delete") && S.edit){
        var leaveOk = await S.guard.leave(op);
        if (!leaveOk || !S) return;
        discardDraft(S.edit);
        S.edit = null;
        S.backupError = "";
        S.viewerMode = defaultViewerMode(S.viewer, S.lineStart);
        renderPreview();
      }
      if (op === "create" || op === "mkdir"){
        var name = window.prompt(op === "create" ? L("New file path (relative to workspace):", "新文件路径（相对工作区）：") : L("New folder path (relative to workspace):", "新目录路径（相对工作区）："), "");
        if (name == null) return;
        name = String(name).trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!name){ toastMsg(L("A path is required.", "必须填写路径。")); return; }
        params.path = name;
        if (op === "create") params.content = "";
        await wbCall("fs.mutate", params, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(op === "create" ? L("File created", "文件已创建") : L("Folder created", "目录已创建"));
        await loadTree();
        if (op === "create"){ openFile(name, {}); }
      } else if (op === "rename"){
        if (!path){ toastMsg(L("Select a file or folder first.", "请先选择文件或目录。")); return; }
        var to = window.prompt(L("New path (relative to workspace):", "新路径（相对工作区）："), path);
        if (to == null) return;
        to = String(to).trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!to || to === path) return;
        params.path = path; params.to_path = to;
        await wbCall("fs.mutate", params, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Renamed", "已重命名"));
        reopen = to;
        if (S.selectedPath === path) S.selectedPath = to;
        await loadTree();
        if (reopen) openFileNow(reopen, {});
      } else if (op === "delete"){
        if (!path){ toastMsg(L("Select a file or folder first.", "请先选择文件或目录。")); return; }
        if (!window.confirm(L("Delete this path? This cannot be undone: ", "删除此路径？此操作不可撤销：") + path)) return;
        params.path = path;
        await wbCall("fs.mutate", params, { signal: ctx.signal });
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Deleted", "已删除"));
        if (S.selectedPath === path || String(S.selectedPath || "").indexOf(path + "/") === 0){
          S.selectedPath = null; S.fileData = null; S.edit = null; S.lineStart = S.lineEnd = null;
          updateToolbar(); renderPreview();
        }
        await loadTree();
      }
    } catch (e) {
      if (!isAbort(e)) toastMsg(errText(e));
    }
  }

  // ── event handlers ───────────────────────────────────────────────────────
  function onClick(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var el;
    if ((el = t.closest("[data-wb-root]"))){
      var rootKind = el.getAttribute("data-wb-root") === "deliverables" ? "deliverables" : "workspace";
      if (rootKind !== S.rootKind){
        leaveThen("root-switch", function(){
          S.rootKind = rootKind; S.ctx.setPrefs({ root: rootKind });
          resetTreeState(); S.selectedPath = null; S.fileData = null; S.edit = null;
          S.lineStart = S.lineEnd = null; S.search = ""; S.searchSeq++;
          if (S.searchTimer){ clearTimeout(S.searchTimer); S.searchTimer = 0; }
          if (S.searchEl) S.searchEl.value = "";
          updateToolbar(); renderPreview(); setNotice(null, ""); loadTree();
        });
      }
      return;
    }
    if ((el = t.closest("[data-wb-layout-toggle]"))){
      var layout = S.layout === "split" ? "merged" : "split";
      S.layout = layout; S.ctx.setPrefs({ layout: layout }); updateToolbar();
      if (S.selectedPath && !S.edit) renderPreview();
      else if (S.edit) renderPreview();
      return;
    }
    if ((el = t.closest("[data-wb-search-mode]"))){
      S.searchMode = S.searchMode === "content" ? "name" : "content";
      updateToolbar();
      if (S.searchTimer){ clearTimeout(S.searchTimer); S.searchTimer = 0; }
      if (S.search.trim()) runSearch(); else renderTree();
      return;
    }
    if ((el = t.closest("[data-wb-dir]"))){
      toggleDir(el.getAttribute("data-wb-dir"));
      return;
    }
    if ((el = t.closest("[data-wb-file]"))){
      var p = el.getAttribute("data-wb-file");
      var line = el.getAttribute("data-wb-open-line");
      openFile(p, { lineStart: line ? num(line) : null });
      return;
    }
    if ((el = t.closest("[data-wb-jsonl-page]"))){
      var jp = num(el.getAttribute("data-wb-jsonl-page"));
      if (jp >= 1 && S.fileData){ S.jsonlPage = jp; renderPreview(); }
      return;
    }
    if ((el = t.closest("[data-wb-page]"))){
      var pg = num(el.getAttribute("data-wb-page"));
      if (pg >= 1){ var st = S.lineStart, en = S.lineEnd; loadPage(pg, { resetMode: false, scroll: false }); S.lineStart = st; S.lineEnd = en; }
      return;
    }
    if ((el = t.closest("[data-wb-line]"))){
      if (S.edit) return;
      selectLine(num(el.getAttribute("data-wb-line")), e.shiftKey);
      return;
    }
    if ((el = t.closest("[data-wb-outline]"))){
      var idx = num(el.getAttribute("data-wb-outline"));
      var hs = S.previewEl.querySelectorAll(".lx-wb-md .mdh");
      var target = hs[idx];
      if (target && target.scrollIntoView){
        var calm = typeof motionCalm === "function" && motionCalm();
        try { target.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" }); } catch (err) { /* ignore */ }
        for (var i = 0; i < hs.length; i++) hs[i].classList.remove("lx-wb-mdh-target");
        target.classList.add("lx-wb-mdh-target");
      }
      return;
    }
    if ((el = t.closest("[data-wb-file-action]"))){
      var id = el.getAttribute("data-wb-file-action");
      if (id === "quote-to-chat"){ quoteCurrent(); return; }
      var acts = LX_WORKBENCH.getFileActions({ path: S.selectedPath, root: S.rootKind, ext: extOf(S.selectedPath), binary: !!(S.fileData && S.fileData.binary) });
      for (var a = 0; a < acts.length; a++) if (acts[a].id === id){ try { acts[a].run({ path: S.selectedPath, root: S.rootKind, ext: extOf(S.selectedPath), binary: !!(S.fileData && S.fileData.binary), lineStart: S.lineStart, lineEnd: S.lineEnd }); } catch (err) { /* ignore */ } return; }
      return;
    }
    if ((el = t.closest("[data-wb-action]"))){
      var act = el.getAttribute("data-wb-action");
      if (act === "mode"){
        if (!S.viewer) return;
        if (S.viewer.id === "markdown" || S.viewer.id === "html"){
          S.viewerMode = S.viewerMode === "source" ? "preview" : "source";
          renderPreview();
        }
        return;
      }
      if (act === "edit"){ beginEdit(); return; }
      if (act === "back"){
        leaveThen("back-to-files", function(){
          S.selectedPath = null; S.fileData = null; S.edit = null; S.viewer = null;
          S.lineStart = S.lineEnd = S.lineAnchor = null;
          updateToolbar(); renderPreview(); renderTree();
        });
        return;
      }
      if (act === "reload"){
        leaveThen("reload", function(){
          S.edit = null; S.backupError = ""; refreshPreview();
        });
        return;
      }
      if (act === "reload-from-disk"){ reloadFromDisk(); return; }
      if (act === "save"){ saveEdit(); return; }
      if (act === "cancel-edit"){ cancelEdit(); return; }
      return;
    }
    if ((el = t.closest("[data-wb-files-action]"))){
      var fa = el.getAttribute("data-wb-files-action");
      var moreBox = el.closest ? el.closest(".lx-wb-files-more") : null;
      if (moreBox) moreBox.removeAttribute("open");
      if (fa === "refresh"){
        leaveThen("refresh", function(){
          S.edit = null; S.backupError = "";
          loadRoots(); reloadTreeLevels();
          if (S.selectedPath) loadPage(1, { resetMode: false, scroll: false });
        });
        return;
      }
      if (fa === "new-file"){ mutate("create"); return; }
      if (fa === "new-folder"){ mutate("mkdir"); return; }
      if (fa === "rename"){ mutate("rename"); return; }
      if (fa === "delete"){ mutate("delete"); return; }
    }
  }
  function onInput(e){
    if (!S) return;
    var t = e.target;
    if (t && t.hasAttribute && t.hasAttribute("data-wb-files-search")){
      S.search = t.value || "";
      if (S.searchTimer) clearTimeout(S.searchTimer);
      if (!S.search.trim()){ S.searchTimer = 0; runSearch(); return; }
      S.searchTimer = setTimeout(function(){
        S.searchTimer = 0;
        if (S) runSearch();
      }, 180);
    }
  }
  function onKeydown(e){
    if (!S) return;
    if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "s"){
      if (S.edit){ e.preventDefault(); saveEdit(); }
    }
  }
  function onChange(){ /* reserved for future controls */ }

  var api = {
    _registerAll: registerAll,
    open: function(req){
      if (!S || !req) return;
      var target = req.root === "deliverables" ? "deliverables" : "workspace";
      return leaveThen("cross-tab-open", function(){
        var go = function(){
          if (!S) return;
          openFileNow(req.path, { lineStart: req.lineStart, lineEnd: req.lineEnd });
        };
        if (target !== S.rootKind){
          S.rootKind = target; S.ctx.setPrefs({ root: target });
          resetTreeState(); S.selectedPath = null; S.fileData = null; S.edit = null;
          S.lineStart = S.lineEnd = null; S.search = ""; S.searchSeq++;
          if (S.searchTimer){ clearTimeout(S.searchTimer); S.searchTimer = 0; }
          if (S.searchEl) S.searchEl.value = "";
          updateToolbar(); renderPreview(); setNotice(null, "");
          loadTree().then(go);
        } else {
          go();
        }
      });
    },
    refresh: function(){ if (S){ loadRoots(); reloadTreeLevels(); } },
    selectLine: selectLine
  };
  return api;
})();

(function bootFiles(){
  function boot(){
    if (typeof LX_WORKBENCH === "undefined" || !LX_WORKBENCH) return;
    if (typeof LX_WORKBENCH.registerTab !== "function") return;
    // registerAll lives inside the module closure; expose it through a tiny hook.
    if (typeof LX_WB_FILES._registerAll === "function") LX_WB_FILES._registerAll();
  }
  if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH) boot();
  else {
    if (typeof globalThis !== "undefined"){
      globalThis.__lxWbPendingBoots = globalThis.__lxWbPendingBoots || [];
      globalThis.__lxWbPendingBoots.push(boot);
    }
  }
})();
