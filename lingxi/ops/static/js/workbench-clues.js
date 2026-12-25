// lingxi dashboard — WP-D Clues Hub, @ mentions, reference chips and the
// bounded <referenced_context> expander. Classic <script>. All RPC via wbCall().

var LX_WB_CLUES = (function(){
  "use strict";
  var S = null;                      // mounted Clues tab session
  var cache = { clues: null, collections: null, files: null, filesLoading: false, cluesLoading: false };
  var mention = { inited: false, open: false, items: [], index: 0, atIndex: 0, caret: 0, loading: false };
  var TYPES = ["file_snippet", "memory_pin", "chat_quote", "note"];
  var TYPE_LABEL = {
    file_snippet: ["File snippet", "文件片段"], memory_pin: ["Memory pin", "记忆置顶"],
    chat_quote: ["Chat quote", "对话引用"], note: ["Note", "笔记"]
  };
  var REF_MAX = 8000, REF_TOTAL_MAX = 24000;
  var lastCount = 0;

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function L(en, zz){ return zh() ? zz : en; }
  function escH(v){
    if (typeof esc === "function") return esc(v);
    return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]; });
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
  function typeLabel(t){ var p = TYPE_LABEL[t] || [t || "note", t || "笔记"]; return zh() ? p[1] : p[0]; }
  function slug(s){
    return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "clue";
  }
  function aliasOf(item){ return String(item.alias || item.id || "").replace(/^@/, ""); }
  function typeToFilter(t){
    if (t === "file_snippet") return "files";
    if (t === "memory_pin") return "memory";
    return "quotes";
  }
  function splitTags(s){
    return String(s || "").split(/[,，]/).map(function(x){ return x.trim(); }).filter(Boolean).slice(0, 20);
  }
  function sourceFilterLabel(id){
    return id === "files" ? L("Files", "文件") : id === "memory" ? L("Memory & Skills", "记忆与技能") : id === "quotes" ? L("Quotes", "引用") : L("All", "全部");
  }

  // ── tab registration ─────────────────────────────────────────────────────
  function registerAll(){
    if (!LX_WORKBENCH || registerAll._done) return;
    registerAll._done = true;
    LX_WORKBENCH.registerTab({
      id: "clues", order: 40, labelEn: "Clues", labelZh: "线索",
      iconSvg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.2 1 2.3h6c0-1.1.4-1.8 1-2.3A7 7 0 0 0 12 2Z"/></svg>',
      badgeFn: function(){ return lastCount > 0 ? { text: String(lastCount), tone: "", title: L("Saved clues", "已保存线索") } : null; },
      mount: mountTab, patch: patchTab, unmount: unmountTab, renderPrefs: renderPrefs
    });
  }

  // ── mount ────────────────────────────────────────────────────────────────
  function mountTab(root, ctx){
    S = {
      ctx: ctx, root: root, wrap: null, listEl: null, editorEl: null, noticeEl: null,
      items: [], collections: [], loading: true, error: null,
      filter: "all", collection: "", previewId: null,
      editingId: null, formOpen: false, form: null, saving: false, formError: "",
      memoryOpen: false
    };
    root.innerHTML =
      '<div class="lx-clue-hub">' +
        '<div class="lx-clue-head">' +
          '<div class="lx-clue-titlewrap"><span class="lx-clue-title">' + L("Clues", "线索") + '</span>' +
            '<span class="lx-clue-count" data-clue-count></span></div>' +
          '<div class="lx-clue-headacts">' +
            '<button type="button" class="btn btn-sm btn-primary" data-clue-action="new">' + L("New clue", "新建线索") + '</button>' +
            '<button type="button" class="btn btn-sm btn-tertiary" data-clue-action="import">' + L("Import", "导入") + '</button>' +
            '<button type="button" class="btn btn-sm btn-tertiary" data-clue-action="export">' + L("Export", "导出") + '</button>' +
            '<input type="file" class="lx-wb-sr" data-clue-import accept=".json,.cluepack.json,application/json" hidden>' +
          '</div>' +
        '</div>' +
        '<div class="lx-clue-filters">' +
          '<div class="lx-clue-pills" role="group" aria-label="' + L("Clue source", "线索来源") + '">' +
            ["all", "files", "memory", "quotes"].map(function(f){
              return '<button type="button" class="lx-clue-pill" data-clue-filter="' + f + '">' + sourceFilterLabel(f) + '</button>';
            }).join("") +
          '</div>' +
          '<label class="lx-clue-collectionpick"><span>' + L("Collection", "集合") + '</span>' +
            '<select data-clue-collection aria-label="' + L("Filter by collection", "按集合筛选") + '"><option value="">' + L("All collections", "全部集合") + '</option></select></label>' +
        '</div>' +
        '<div class="lx-clue-notice" data-clue-notice hidden></div>' +
        '<div class="lx-clue-editor" data-clue-editor hidden></div>' +
        '<div class="lx-clue-list" data-clue-list>' +
          '<div class="lx-clue-empty">' + L("Loading clues…", "正在加载线索…") + '</div>' +
        '</div>' +
        '<div class="lx-clue-hint">' + L("Type @ in the composer to insert @clue: or @file: references. Referenced context is added only on send, bounded to 8,000 chars each and 24,000 total.", "在输入框输入 @ 可插入 @clue: 或 @file: 引用。仅在发送时附加引用内容，单条上限 8,000 字符，总计 24,000 字符。") + '</div>' +
      '</div>';
    S.wrap = root.querySelector(".lx-clue-hub");
    S.listEl = root.querySelector("[data-clue-list]");
    S.editorEl = root.querySelector("[data-clue-editor]");
    S.noticeEl = root.querySelector("[data-clue-notice]");
    renderFilters();
    ctx.listen(root, "click", onClick);
    ctx.listen(root, "input", onInput);
    ctx.listen(root, "change", onChange);
    loadClues();
  }
  function unmountTab(){ S = null; }
  function patchTab(){ /* no live data */ }
  function renderPrefs(host, pctx){
    host.innerHTML = '<div class="lx-wb-prefs-note">' + L("Clues live in .lingxi-agent/clues.json. Use Import / Export for .cluepack.json files. @file:/@clue: references expand only when the message is sent.", "线索保存在 .lingxi-agent/clues.json。使用导入/导出处理 .cluepack.json 文件。@file:/@clue: 引用仅在发送时展开。") + '</div>';
  }

  async function loadClues(){
    if (!S) return;
    var ctx = S.ctx;
    S.loading = true; S.error = null;
    try {
      var res = await wbCall("clues.list", {}, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.loading = false;
      S.items = Array.isArray(res.items) ? res.items : [];
      S.collections = Array.isArray(res.collections) ? res.collections : [];
      cache.clues = S.items.slice(); cache.collections = S.collections.slice();
      lastCount = S.items.length;
      if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.refreshBadges) LX_WORKBENCH.refreshBadges();
      renderCollectionSelect();
      renderList();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.loading = false; S.error = errText(e);
      renderList();
    }
  }
  function renderFilters(){
    if (!S || !S.wrap) return;
    var pills = S.wrap.querySelectorAll("[data-clue-filter]");
    for (var i = 0; i < pills.length; i++){
      var on = pills[i].getAttribute("data-clue-filter") === S.filter;
      pills[i].classList.toggle("on", on);
      pills[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  function renderCollectionSelect(){
    if (!S || !S.wrap) return;
    var sel = S.wrap.querySelector("[data-clue-collection]");
    if (!sel) return;
    sel.innerHTML = '<option value="">' + L("All collections", "全部集合") + '</option>' + S.collections.map(function(c){
      return '<option value="' + escH(c.id) + '"' + (c.id === S.collection ? " selected" : "") + '>' + escH(c.name || c.id) + '</option>';
    }).join("");
    if (S.collection && !S.collections.some(function(c){ return c.id === S.collection; })) S.collection = "";
    if (sel.value !== S.collection) sel.value = S.collection;
  }
  function collectionName(id){
    if (!id) return L("Unfiled", "未分组");
    for (var i = 0; i < S.collections.length; i++) if (S.collections[i].id === id) return S.collections[i].name || id;
    return L("Unfiled", "未分组");
  }
  function virtualMemoryItems(){
    var out = [];
    try {
      var facts = (typeof D !== "undefined" && D && Array.isArray(D.facts)) ? D.facts : [];
      facts.slice(0, 12).forEach(function(f, i){
        var text = f && (f.text || f.content || f.fact || f.value) || "";
        if (!text && f) { try { text = JSON.stringify(f); } catch (e) { text = String(f); } }
        out.push({ virtual: true, kind: "fact", index: i, title: L("Pinned memory", "置顶记忆") + " #" + (i + 1), content: String(text || ""), type: "memory_pin" });
      });
      var skills = (typeof D !== "undefined" && D && Array.isArray(D.skills)) ? D.skills : [];
      skills.slice(0, 24).forEach(function(s, i){
        var name = typeof s === "string" ? s : (s && (s.name || s.id)) || "";
        if (!name) return;
        out.push({ virtual: true, kind: "skill", index: i, title: name, content: (s && s.description) || name, type: "memory_pin" });
      });
    } catch (e) { /* ignore */ }
    return out;
  }
  function renderList(){
    if (!S || !S.listEl) return;
    if (S.loading){ S.listEl.innerHTML = '<div class="lx-clue-empty">' + L("Loading clues…", "正在加载线索…") + '</div>'; return; }
    if (S.error){ S.listEl.innerHTML = '<div class="lx-clue-empty lx-wb-error">' + escH(S.error) + '</div>'; return; }
    var items = S.items.filter(function(it){
      if (S.filter !== "all" && typeToFilter(it.type) !== S.filter) return false;
      if (S.collection && it.collection_id !== S.collection) return false;
      return true;
    });
    var countEl = S.wrap.querySelector("[data-clue-count]");
    if (countEl) countEl.textContent = S.items.length ? (items.length + " / " + S.items.length) : "";
    var html = "";
    if (!items.length){
      html += '<div class="lx-clue-empty">' + (S.items.length ? L("No clues match this filter.", "没有符合筛选条件的线索。") : L("No clues yet. Save a selection, use New clue, or import a .cluepack.json.", "还没有线索。可保存划词、新建线索，或导入 .cluepack.json。")) + '</div>';
    } else {
      var groups = {};
      items.forEach(function(it){
        var key = it.collection_id || "";
        if (!groups[key]) groups[key] = [];
        groups[key].push(it);
      });
      var order = Object.keys(groups).sort(function(a, b){ return a === "" ? 1 : (b === "" ? -1 : collectionName(a).localeCompare(collectionName(b))); });
      order.forEach(function(gid){
        html += '<section class="lx-clue-group"><div class="lx-clue-grouphead"><span class="lx-clue-groupname">' + escH(collectionName(gid || null)) + '</span><span class="lx-clue-groupcount">' + groups[gid].length + '</span></div>' +
          groups[gid].map(renderCard).join("") + '</section>';
      });
    }
    // Memory & Skills virtual entries (read from D.facts / D.skills on demand).
    if (S.filter === "all" || S.filter === "memory"){
      var virt = virtualMemoryItems();
      if (virt.length){
        var memOpen = !!S.memoryOpen;
        html += '<section class="lx-clue-group lx-clue-group-memory">' +
          '<button type="button" class="lx-clue-grouphead lx-clue-memhead" data-clue-action="toggle-memory" aria-expanded="' + (memOpen ? "true" : "false") + '">' +
          '<span class="lx-wb-tree-chev" aria-hidden="true">' + (memOpen ? "▾" : "▸") + '</span>' +
          '<span class="lx-clue-groupname">' + L("From memory & skills (unsaved)", "来自记忆与技能（未保存）") + '</span><span class="lx-clue-groupcount">' + virt.length + '</span></button>' +
          (memOpen ? virt.map(function(v){
            return '<div class="lx-clue-card lx-clue-virtual" data-clue-virtual="' + v.kind + ':' + v.index + '">' +
              '<div class="lx-clue-cardhead"><span class="lx-clue-alias">' + escH(v.kind === "skill" ? "skill" : "memory") + '</span>' +
              '<span class="lx-clue-cardtitle">' + escH(v.title) + '</span></div>' +
              '<div class="lx-clue-excerpt">' + escH(String(v.content).slice(0, 280)) + '</div>' +
              '<div class="lx-clue-cardacts"><button type="button" class="lx-wb-minibtn" data-clue-action="save-virtual" data-clue-virtual="' + v.kind + ':' + v.index + '">' + L("Save as clue", "保存为线索") + '</button></div></div>';
          }).join("") : "") + '</section>';
      }
    }
    S.listEl.innerHTML = html;
  }
  function renderCard(it){
    var alias = aliasOf(it);
    var open = S.previewId === it.id;
    var tags = Array.isArray(it.tags) ? it.tags : [];
    return '<article class="lx-clue-card' + (open ? " open" : "") + '" data-clue-id="' + escH(it.id) + '">' +
      '<div class="lx-clue-cardhead">' +
        '<span class="lx-clue-alias" title="' + L("Mention this clue with @clue:", "使用 @clue: 引用此线索") + '">@' + escH(alias) + '</span>' +
        '<span class="lx-clue-type">' + escH(typeLabel(it.type)) + '</span>' +
        '<button type="button" class="lx-clue-cardtitle lx-clue-titlebtn" data-clue-action="preview" data-clue-id="' + escH(it.id) + '" aria-expanded="' + (open ? "true" : "false") + '">' + escH(it.title || alias || it.id) + '</button>' +
      '</div>' +
      (open ? '<pre class="lx-clue-full">' + escH(it.content || "") + '</pre>' : '<div class="lx-clue-excerpt">' + escH(String(it.content || "").slice(0, 220)) + '</div>') +
      (tags.length ? '<div class="lx-clue-tags">' + tags.map(function(t){ return '<span class="lx-clue-tag">' + escH(t) + '</span>'; }).join("") + '</div>' : "") +
      '<div class="lx-clue-cardacts">' +
        '<button type="button" class="lx-wb-minibtn" data-clue-action="preview" data-clue-id="' + escH(it.id) + '">' + (open ? L("Collapse", "收起") : L("Preview", "预览")) + '</button>' +
        '<button type="button" class="lx-wb-minibtn" data-clue-action="insert" data-clue-id="' + escH(it.id) + '">' + L("Insert", "插入输入框") + '</button>' +
        '<button type="button" class="lx-wb-minibtn" data-clue-action="copy" data-clue-id="' + escH(it.id) + '">' + L("Copy", "复制") + '</button>' +
        '<button type="button" class="lx-wb-minibtn" data-clue-action="edit" data-clue-id="' + escH(it.id) + '">' + L("Edit", "编辑") + '</button>' +
        '<button type="button" class="lx-wb-minibtn lx-wb-danger" data-clue-action="delete" data-clue-id="' + escH(it.id) + '">' + L("Delete", "删除") + '</button>' +
      '</div></article>';
  }

  // ── editor ───────────────────────────────────────────────────────────────
  function openEditor(item){
    if (!S) return;
    S.formOpen = true;
    S.editingId = item && item.id ? item.id : null;
    S.formError = "";
    var f = {
      title: (item && item.title) || "", alias: (item && item.alias) || "",
      type: (item && item.type) || "note", content: (item && item.content) || "",
      tags: item && Array.isArray(item.tags) ? item.tags.join(", ") : "",
      collection: ""
    };
    if (item && item.collection_id) f.collection = collectionName(item.collection_id);
    S.form = f;
    renderEditor();
    var first = S.editorEl.querySelector("input");
    if (first) try { first.focus(); } catch (e) { /* ignore */ }
  }
  function closeEditor(){
    if (!S) return;
    S.formOpen = false; S.editingId = null; S.form = null; S.formError = "";
    if (S.editorEl){ S.editorEl.hidden = true; S.editorEl.innerHTML = ""; }
  }
  function renderEditor(){
    if (!S || !S.editorEl) return;
    if (!S.formOpen || !S.form){ S.editorEl.hidden = true; S.editorEl.innerHTML = ""; return; }
    var f = S.form;
    S.editorEl.hidden = false;
    S.editorEl.innerHTML =
      '<div class="lx-clue-form">' +
        '<div class="lx-clue-formhead"><span class="lx-clue-formtitle">' + (S.editingId ? L("Edit clue", "编辑线索") : L("New clue", "新建线索")) + '</span>' +
          '<span class="lx-clue-formerr" data-clue-formerr>' + escH(S.formError || "") + '</span></div>' +
        '<div class="lx-clue-formgrid">' +
          '<label><span>' + L("Name", "名称") + '</span><input type="text" data-clue-field="title" value="' + escH(f.title) + '" placeholder="' + L("Short display name", "简短显示名") + '" autocomplete="off"></label>' +
          '<label><span>' + L("Alias", "别名") + '</span><input type="text" data-clue-field="alias" value="' + escH(f.alias) + '" placeholder="arch-rules" autocomplete="off"></label>' +
          '<label><span>' + L("Type", "类型") + '</span><select data-clue-field="type">' + TYPES.map(function(t){
            return '<option value="' + t + '"' + (t === f.type ? " selected" : "") + '>' + escH(typeLabel(t)) + '</option>';
          }).join("") + '</select></label>' +
          '<label><span>' + L("Collection", "集合") + '</span><input type="text" data-clue-field="collection" value="' + escH(f.collection) + '" list="lx-clue-collections" placeholder="' + L("Optional collection name", "可选集合名称") + '" autocomplete="off">' +
            '<datalist id="lx-clue-collections">' + S.collections.map(function(c){ return '<option value="' + escH(c.name || "") + '"></option>'; }).join("") + '</datalist></label>' +
          '<label class="lx-clue-formwide"><span>' + L("Tags", "标签") + '</span><input type="text" data-clue-field="tags" value="' + escH(f.tags) + '" placeholder="' + L("comma, separated", "逗号分隔") + '" autocomplete="off"></label>' +
          '<label class="lx-clue-formwide"><span>' + L("Content", "内容") + '</span><textarea data-clue-field="content" rows="5" placeholder="' + L("The snippet, memory, or quote to keep", "要保留的片段、记忆或引用") + '">' + escH(f.content) + '</textarea></label>' +
        '</div>' +
        '<div class="lx-clue-formacts">' +
          '<button type="button" class="btn btn-sm btn-primary" data-clue-action="save">' + (S.saving ? L("Saving…", "保存中…") : L("Save clue", "保存线索")) + '</button>' +
          '<button type="button" class="btn btn-sm btn-tertiary" data-clue-action="cancel-edit">' + L("Cancel", "取消") + '</button>' +
        '</div>' +
      '</div>';
  }
  async function saveForm(){
    if (!S || !S.form || S.saving) return;
    var f = S.form;
    if (!String(f.content || "").trim()){ S.formError = L("Content is required.", "必须填写内容。"); renderEditor(); return; }
    var ctx = S.ctx;
    S.saving = true; S.formError = ""; renderEditor();
    var colName = String(f.collection || "").trim();
    var col = null;
    for (var i = 0; i < S.collections.length; i++) if (String(S.collections[i].name || "").toLowerCase() === colName.toLowerCase()) col = S.collections[i];
    var clue = {
      type: TYPES.indexOf(f.type) >= 0 ? f.type : "note",
      title: String(f.title || "").trim() || String(f.alias || "").trim() || L("Untitled clue", "未命名线索"),
      alias: String(f.alias || "").trim().replace(/^@+/, ""),
      content: String(f.content || ""),
      tags: splitTags(f.tags)
    };
    if (col) clue.collection_id = col.id;
    else if (colName) clue.collection = colName;
    else clue.collection_id = null;
    if (S.editingId) clue.id = S.editingId;
    try {
      await wbCall("clues.save", { clue: clue }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      S.saving = false;
      closeEditor();
      toastMsg(L("Clue saved", "线索已保存"));
      cache.clues = null;
      await loadClues();
    } catch (e) {
      if (isAbort(e) || !S || S.ctx !== ctx) return;
      S.saving = false; S.formError = errText(e); renderEditor();
    }
  }
  function findItem(id){ for (var i = 0; i < S.items.length; i++) if (S.items[i].id === id) return S.items[i]; return null; }
  async function deleteItem(id){
    if (!S) return;
    var it = findItem(id);
    if (!window.confirm(L("Delete this clue? ", "删除此线索？") + ((it && (it.title || it.alias)) || id))) return;
    var ctx = S.ctx;
    try {
      await wbCall("clues.delete", { id: id }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      toastMsg(L("Clue deleted", "线索已删除"));
      cache.clues = null;
      await loadClues();
    } catch (e) { if (!isAbort(e)) toastMsg(errText(e)); }
  }
  function insertToken(token){
    var input = document.getElementById("dmsg");
    if (!input){ toastMsg(L("Composer not found", "未找到输入框")); return; }
    var cur = input.value || "";
    if (cur && !/\s$/.test(cur)) cur += " ";
    input.value = cur + token + " ";
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    if (typeof autogrow === "function"){ try { autogrow(input); } catch (e) { /* ignore */ } }
    try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* ignore */ }
  }
  function copyText(text){
    try {
      if (navigator && navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(text).then(function(){ toastMsg(L("Copied", "已复制")); }, function(){ /* ignore */ });
      } else {
        var ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); toastMsg(L("Copied", "已复制")); } catch (e) { /* ignore */ }
        ta.remove();
      }
    } catch (e) { /* ignore */ }
  }
  async function saveVirtual(key){
    if (!S) return;
    var parts = String(key || "").split(":");
    var kind = parts[0], idx = Number(parts[1]);
    var virt = virtualMemoryItems().filter(function(v){ return v.kind === kind && v.index === idx; })[0];
    if (!virt) return;
    var ctx = S.ctx;
    try {
      await wbCall("clues.save", { clue: {
        type: "memory_pin", title: virt.title, alias: slug(virt.title) + "-" + idx,
        content: String(virt.content || ""), tags: kind === "skill" ? ["skill"] : ["memory"],
        source: kind === "skill" ? "D.skills" : "D.facts"
      } }, { signal: ctx.signal });
      if (!S || S.ctx !== ctx) return;
      toastMsg(L("Saved as a clue", "已保存为线索"));
      cache.clues = null;
      await loadClues();
    } catch (e) { if (!isAbort(e)) toastMsg(errText(e)); }
  }
  function exportPack(){
    if (!S) return;
    var ctx = S.ctx;
    var params = {};
    if (S.collection) params.collection_id = S.collection;
    wbCall("clues.export", params, { signal: ctx.signal }).then(function(res){
      if (!S || S.ctx !== ctx) return;
      var pack = res.pack || res;
      var text = JSON.stringify(pack, null, 2);
      var blob = new Blob([text], { type: "application/json" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "lingxi-" + (S.collection ? "collection-" : "all-") + "clues.cluepack.json";
      document.body.appendChild(a); a.click(); a.remove();
      toastMsg(L("Exported .cluepack.json", "已导出 .cluepack.json"));
    }).catch(function(e){ if (!isAbort(e)) toastMsg(errText(e)); });
  }
  function importFile(file){
    if (!S || !file) return;
    var ctx = S.ctx;
    file.text().then(function(txt){
      var pack;
      try { pack = JSON.parse(txt); } catch (e) { toastMsg(L("That file is not valid JSON.", "该文件不是有效的 JSON。")); return; }
      return wbCall("clues.import", { pack: pack }, { signal: ctx.signal }).then(function(res){
        if (!S || S.ctx !== ctx) return;
        toastMsg(L("Imported: ", "已导入：") + (res.items_added || 0) + " + / " + (res.items_updated || 0) + " " + L("updated", "更新"));
        cache.clues = null;
        loadClues();
      });
    }).catch(function(e){ if (!isAbort(e)) toastMsg(errText(e)); });
  }

  // ── tab events ───────────────────────────────────────────────────────────
  function onClick(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var el;
    if ((el = t.closest("[data-clue-filter]"))){
      S.filter = el.getAttribute("data-clue-filter"); renderFilters(); renderList(); return;
    }
    if ((el = t.closest("[data-clue-action]"))){
      var a = el.getAttribute("data-clue-action");
      var id = el.getAttribute("data-clue-id") || "";
      if (a === "new"){ openEditor(null); return; }
      if (a === "toggle-memory"){ S.memoryOpen = !S.memoryOpen; renderList(); return; }
      if (a === "cancel-edit"){ closeEditor(); return; }
      if (a === "save"){ saveForm(); return; }
      if (a === "import"){
        var inp = S.wrap.querySelector("[data-clue-import]");
        if (inp){ inp.value = ""; inp.click(); }
        return;
      }
      if (a === "export"){ exportPack(); return; }
      if (a === "preview"){ S.previewId = S.previewId === id ? null : id; renderList(); return; }
      if (a === "edit"){ var it = findItem(id); if (it) openEditor(it); return; }
      if (a === "delete"){ deleteItem(id); return; }
      if (a === "copy"){ var itc = findItem(id); if (itc) copyText(String(itc.content || "")); return; }
      if (a === "insert"){ var iti = findItem(id); if (iti){ insertToken("@clue:" + aliasOf(iti)); toastMsg(L("Clue reference added", "已加入线索引用")); } return; }
      if (a === "save-virtual"){ saveVirtual(el.getAttribute("data-clue-virtual")); return; }
      return;
    }
  }
  function onInput(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.hasAttribute || !t.hasAttribute("data-clue-field")) return;
    if (!S.form) S.form = {};
    S.form[t.getAttribute("data-clue-field")] = t.value;
  }
  function onChange(e){
    if (!S) return;
    var t = e.target;
    if (!t) return;
    if (t.hasAttribute && t.hasAttribute("data-clue-collection")){
      S.collection = t.value || ""; renderList(); return;
    }
    if (t.hasAttribute && t.hasAttribute("data-clue-import")){
      var f = t.files && t.files[0];
      if (f) importFile(f);
      return;
    }
    if (t.hasAttribute && t.hasAttribute("data-clue-field")){
      if (!S.form) S.form = {};
      S.form[t.getAttribute("data-clue-field")] = t.value;
    }
  }

  // ── quick save from selection menu ───────────────────────────────────────
  function saveSelectionQuote(text){
    var value = String(text || "").trim();
    if (!value) return false;
    if (typeof workbenchOpenTab === "function") workbenchOpenTab("clues");
    var prefill = function(){
      if (!S) return false;
      var firstLine = value.split(/\r?\n/)[0].slice(0, 56);
      openEditor(null);
      S.form = { title: firstLine || L("Quoted text", "引用文本"), alias: "quote-" + Date.now().toString(36), type: "chat_quote", content: value, tags: "quote", collection: "" };
      renderEditor();
      var ta = S.editorEl.querySelector("textarea");
      if (ta) try { ta.focus(); } catch (e) { /* ignore */ }
      return true;
    };
    if (!prefill()){
      // The tab mounts synchronously; if it is still loading, retry on the next microtask.
      Promise.resolve().then(prefill);
    }
    return true;
  }

  // ── reference chips ──────────────────────────────────────────────────────
  var REF_RE = /@(file|clue):([^\s]+)/g;
  function parseRefs(text){
    var out = [], m;
    REF_RE.lastIndex = 0;
    var s = String(text || "");
    while ((m = REF_RE.exec(s))){
      out.push({ kind: m[1], raw: m[0], value: m[2], start: m.index, end: m.index + m[0].length });
    }
    return out;
  }
  function ensureChipsEl(){
    var el = document.getElementById("lx-ref-chips");
    if (el) return el;
    el = document.createElement("div");
    el.id = "lx-ref-chips"; el.className = "lx-ref-chips"; el.hidden = true;
    el.setAttribute("aria-label", L("Referenced context", "引用的上下文"));
    var wrap = document.querySelector("#dock .lx-composer-wrap");
    var bar = wrap ? wrap.querySelector(".chatbar") : null;
    if (wrap && bar && bar.parentNode) bar.parentNode.insertBefore(el, bar);
    else if (wrap) wrap.insertBefore(el, wrap.firstChild);
    else return null;
    return el;
  }
  function cluesSyncChips(){
    if (typeof document === "undefined") return;
    var input = document.getElementById("dmsg");
    if (!input) return;
    var el = ensureChipsEl();
    if (!el) return;
    var refs = parseRefs(input.value || "");
    if (!refs.length){ el.hidden = true; el.innerHTML = ""; return; }
    el.hidden = false;
    el.innerHTML = refs.map(function(r){
      return '<span class="lx-ref-chip lx-ref-chip-' + r.kind + '"><span class="lx-ref-chip-lbl">' + escH(r.raw) + '</span>' +
        '<button type="button" class="lx-ref-chip-x" data-ref-remove="' + escH(r.raw) + '" aria-label="' + L("Remove reference", "移除引用") + '">×</button></span>';
    }).join("");
  }
  function removeRefToken(raw){
    var input = document.getElementById("dmsg");
    if (!input) return;
    var v = input.value || "";
    var i = v.indexOf(raw);
    if (i < 0) return;
    v = v.slice(0, i) + v.slice(i + raw.length);
    v = v.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n");
    input.value = v;
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    try { input.focus(); } catch (e) { /* ignore */ }
  }

  // ── @ mention autocomplete ───────────────────────────────────────────────
  function mentionDataReady(){
    return cache.clues !== null && (cache.files !== null || cache.filesLoading === false);
  }
  function ensureMentionData(){
    if (cache.clues === null && !cache.cluesLoading){
      cache.cluesLoading = true;
      wbCall("clues.list", {}).then(function(res){
        cache.cluesLoading = false;
        cache.clues = Array.isArray(res.items) ? res.items : [];
        cache.collections = Array.isArray(res.collections) ? res.collections : [];
        if (mention.open) renderMentions();
      }).catch(function(){ cache.cluesLoading = false; cache.clues = []; });
    }
    if (cache.files === null && !cache.filesLoading){
      cache.filesLoading = true;
      wbCall("fs.tree", { root: "workspace", paths: [""] }).then(function(res){
        cache.files = (Array.isArray(res.entries) ? res.entries : []).filter(function(en){ return en.kind === "file"; }).map(function(en){ return en.path; });
        cache.filesLoading = false;
        if (mention.open) renderMentions();
      }).catch(function(){ cache.files = []; cache.filesLoading = false; });
    }
  }
  function buildMentionItems(q){
    var ql = String(q || "").toLowerCase();
    var items = [];
    (cache.clues || []).forEach(function(it){
      var alias = aliasOf(it);
      var hay = (alias + " " + (it.title || "") + " " + (it.type || "")).toLowerCase();
      if (ql && hay.indexOf(ql) < 0) return;
      items.push({ kind: "clue", label: "@" + alias, sub: typeLabel(it.type) + (it.title ? " · " + it.title : ""), insert: "@clue:" + alias });
    });
    var skills = [];
    try { skills = (typeof D !== "undefined" && D && Array.isArray(D.skills)) ? D.skills : []; } catch (e) { skills = []; }
    skills.forEach(function(s){
      var name = typeof s === "string" ? s : (s && (s.name || s.id)) || "";
      if (!name) return;
      if (ql && name.toLowerCase().indexOf(ql) < 0) return;
      items.push({ kind: "skill", label: "@skill:" + name, sub: L("Skill", "技能"), insert: "@skill:" + name });
    });
    (cache.files || []).forEach(function(p){
      if (ql && String(p).toLowerCase().indexOf(ql) < 0) return;
      items.push({ kind: "file", label: "@file:" + p, sub: L("Workspace file", "工作区文件"), insert: "@file:" + p });
    });
    return items.slice(0, 24);
  }
  function closeMention(){
    mention.open = false; mention.items = []; mention.index = 0;
    var el = document.getElementById("lx-mention-menu");
    if (el) el.remove();
  }
  function mentionTokenAt(input){
    var pos = input.selectionStart != null ? input.selectionStart : (input.value || "").length;
    var before = String(input.value || "").slice(0, pos);
    var m = before.match(/(?:^|[\s(])@([^\s@]*)$/);
    if (!m) return null;
    return { atIndex: pos - m[1].length - 1, caret: pos, query: m[1] };
  }
  function renderMentions(){
    var input = document.getElementById("dmsg");
    if (!input || !mention.open) return;
    mention.items = buildMentionItems(mention.query || "");
    if (mention.index >= mention.items.length) mention.index = 0;
    var el = document.getElementById("lx-mention-menu");
    if (!el){
      el = document.createElement("div");
      el.id = "lx-mention-menu"; el.className = "lx-mention-menu"; el.setAttribute("role", "listbox");
      el.setAttribute("aria-label", L("Mention suggestions", "提及建议"));
      document.body.appendChild(el);
    }
    if (!mention.items.length){
      el.innerHTML = '<div class="lx-mention-empty">' + L("No matching clues, skills or files.", "没有匹配的线索、技能或文件。") + '</div>';
    } else {
      el.innerHTML = mention.items.map(function(it, i){
        return '<button type="button" role="option" aria-selected="' + (i === mention.index ? "true" : "false") + '" class="lx-mention-item' + (i === mention.index ? " active" : "") + '" data-mention-index="' + i + '" id="lx-mention-opt-' + i + '">' +
          '<span class="lx-mention-label">' + escH(it.label) + '</span><span class="lx-mention-sub">' + escH(it.sub) + '</span></button>';
      }).join("");
    }
    el.setAttribute("role", "listbox");
    var rect = input.getBoundingClientRect();
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var w = el.offsetWidth || 300, h = el.offsetHeight || 200;
    var left = Math.max(8, Math.min(rect.left, vw - w - 8));
    var top = rect.top - h - 6;
    if (top < 8) top = Math.min(vh - h - 8, rect.bottom + 6);
    el.style.left = left + "px"; el.style.top = Math.max(8, top) + "px";
    input.setAttribute("aria-activedescendant", mention.items.length ? "lx-mention-opt-" + mention.index : "");
  }
  function handleMentionInput(e){
    var input = e.target;
    if (!input || input.id !== "dmsg") return;
    var tok = mentionTokenAt(input);
    if (!tok){ if (mention.open) closeMention(); return; }
    mention.open = true; mention.atIndex = tok.atIndex; mention.caret = tok.caret; mention.query = tok.query; mention.index = 0;
    ensureMentionData();
    renderMentions();
  }
  function pickMention(index){
    var input = document.getElementById("dmsg");
    var it = mention.items[index];
    if (!input || !it) return;
    var v = input.value || "";
    var before = v.slice(0, mention.atIndex), after = v.slice(mention.caret);
    var insert = it.insert + " ";
    input.value = before + insert + after;
    var caret = (before + insert).length;
    closeMention();
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    try { input.focus(); input.setSelectionRange(caret, caret); } catch (e) { /* ignore */ }
  }
  function mentionKeydown(e){
    if (!mention.open) return;
    var input = document.getElementById("dmsg");
    if (!input || e.target !== input) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp"){
      if (!mention.items.length) return;
      e.preventDefault(); e.stopPropagation();
      mention.index = (mention.index + (e.key === "ArrowDown" ? 1 : -1) + mention.items.length) % mention.items.length;
      renderMentions();
    } else if (e.key === "Enter" || e.key === "Tab"){
      if (e.shiftKey && e.key === "Tab") return;
      if (!mention.items.length) return;
      e.preventDefault(); e.stopPropagation();
      pickMention(mention.index);
    } else if (e.key === "Escape"){
      e.preventDefault(); e.stopPropagation(); closeMention();
    }
  }
  function initClueMentions(){
    if (mention.inited || typeof document === "undefined") return;
    mention.inited = true;
    document.addEventListener("input", function(e){
      if (e.target && e.target.id === "dmsg"){ cluesSyncChips(); handleMentionInput(e); }
    });
    document.addEventListener("keydown", mentionKeydown, true);
    document.addEventListener("click", function(e){
      var t = e.target;
      if (!t || !t.closest) return;
      var ref = t.closest("[data-ref-remove]");
      if (ref){ e.preventDefault(); removeRefToken(ref.getAttribute("data-ref-remove")); return; }
      var mi = t.closest("[data-mention-index]");
      if (mi){ e.preventDefault(); pickMention(Number(mi.getAttribute("data-mention-index"))); return; }
      if (mention.open && t.id !== "dmsg" && !t.closest("#lx-mention-menu")) closeMention();
    });
    document.addEventListener("mousedown", function(e){
      var t = e.target;
      if (t && t.closest && t.closest("#lx-mention-menu")) e.preventDefault();
    });
    window.addEventListener("scroll", function(){ if (mention.open) closeMention(); }, true);
    window.addEventListener("resize", function(){ if (mention.open) closeMention(); });
    try {
      if (typeof turnWatchers !== "undefined" && Array.isArray(turnWatchers)){
        turnWatchers.push(function(ev){ if (ev && ev.kind === "turn_end") cluesSyncChips(); });
      }
    } catch (e) { /* ignore */ }
    cluesSyncChips();
  }

  // ── bounded referenced-context expansion ─────────────────────────────────
  async function cluesBuildReferencedMessage(text){
    var original = String(text == null ? "" : text);
    var refs = parseRefs(original);
    if (!refs.length) return original;
    // Unique tokens, in first-appearance order.
    var seen = {}, uniq = [];
    refs.forEach(function(r){ if (!seen[r.raw]){ seen[r.raw] = true; uniq.push(r); } });
    var blocks = [], total = 0;
    for (var i = 0; i < uniq.length && total < REF_TOTAL_MAX; i++){
      var r = uniq[i], content = "";
      try {
        if (r.kind === "file"){
          var val = r.value;
          var hashAt = val.indexOf("#");
          var path = hashAt >= 0 ? val.slice(0, hashAt) : val;
          var lm = hashAt >= 0 ? val.slice(hashAt).match(/^#L(\d+)(?:-L(\d+))?/) : null;
          if (!path) continue;
          var res = await wbCall("fs.read", { root: "workspace", path: path, page: 1, page_bytes: 65536 });
          if (!res || res.binary) continue;
          content = String(res.content || "");
          if (lm){
            var s = Number(lm[1]), e = lm[2] ? Number(lm[2]) : s;
            var lines = content.split("\n");
            content = lines.slice(Math.max(0, s - 1), Math.max(0, e)).join("\n");
          }
          if (res.truncated) content += "\n…[truncated]";
        } else if (r.kind === "clue"){
          if (cache.clues === null){
            try {
              var listRes = await wbCall("clues.list", {});
              cache.clues = Array.isArray(listRes.items) ? listRes.items : [];
              cache.collections = Array.isArray(listRes.collections) ? listRes.collections : [];
            } catch (e) { cache.clues = []; }
          }
          var key = r.value;
          var hit = (cache.clues || []).filter(function(c){ return aliasOf(c) === key || c.id === key; })[0];
          if (!hit) continue;
          content = String(hit.content || "");
        }
      } catch (e) {
        continue;   // an unreadable reference is skipped, never fabricated
      }
      if (!content) continue;
      var room = Math.min(REF_MAX, REF_TOTAL_MAX - total);
      if (room <= 0) break;
      if (content.length > room){
        var suffix = "\n…[truncated]";
        content = room > suffix.length + 2 ? content.slice(0, room - suffix.length) + suffix : content.slice(0, room);
      }
      total += content.length;
      blocks.push('<referenced_context path="' + escH(r.raw) + '">\n' + escH(content) + '\n</referenced_context>');
    }
    if (!blocks.length) return original;
    return original + "\n\n" + blocks.join("\n");
  }

  var api = {
    _registerAll: registerAll,
    refresh: function(){ if (S) loadClues(); cache.clues = null; },
    saveSelectionQuote: saveSelectionQuote,
    syncChips: cluesSyncChips,
    buildReferencedMessage: cluesBuildReferencedMessage,
    parseRefs: parseRefs,
    initMentions: initClueMentions
  };
  return api;
})();

function cluesBuildReferencedMessage(text){ return LX_WB_CLUES.buildReferencedMessage(text); }
function cluesSyncChips(){ return LX_WB_CLUES.syncChips(); }
function initClueMentions(){ return LX_WB_CLUES.initMentions(); }

(function bootClues(){
  function boot(){
    if (typeof LX_WORKBENCH === "undefined" || !LX_WORKBENCH || typeof LX_WORKBENCH.registerTab !== "function") return;
    if (typeof LX_WB_CLUES !== "undefined" && LX_WB_CLUES && typeof LX_WB_CLUES._registerAll === "function") LX_WB_CLUES._registerAll();
  }
  if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH) boot();
  else if (typeof globalThis !== "undefined"){
    globalThis.__lxWbPendingBoots = globalThis.__lxWbPendingBoots || [];
    globalThis.__lxWbPendingBoots.push(boot);
  }
})();

if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
  if (document.readyState === "loading"){
    document.addEventListener("DOMContentLoaded", function(){ try { LX_WB_CLUES.initMentions(); } catch (e) { /* ignore */ } }, { once: true });
  } else if (typeof window !== "undefined" && window.addEventListener){
    window.addEventListener("load", function(){ try { LX_WB_CLUES.initMentions(); } catch (e) { /* ignore */ } }, { once: true });
  }
}
