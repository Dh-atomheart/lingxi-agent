// lingxi dashboard — WP-D Side Chat tab: independent local threads that never
// replace the main CHAT/dock. Classic <script>. Threads persist in localStorage
// (bounded); the server owns fork snapshots and resolves them on each
// /api/chat send from session_id alone.

var LX_WB_SIDECHAT = (function(){
  "use strict";
  var STORE_KEY = "lxWorkbenchSideChatsV1";
  var PENDING_FORK_KEY = "lxWorkbenchPendingForkV1";
  var MAX_THREADS = 12, MAX_MESSAGES = 200, MAX_CHARS = 20000;
  var S = null;
  var pendingAsk = null;
  var storeCache = null;

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function L(en, zz){ return zh() ? zz : en; }
  function escH(v){
    if (typeof esc === "function") return esc(v);
    return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]; });
  }
  function isAbort(e){ return !!e && (e.name === "AbortError" || /abort/i.test(String(e.message || e))); }
  function toastMsg(m){
    if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.toast) LX_WORKBENCH.toast(m);
    else if (typeof toast === "function") toast(m);
  }
  function now(){ return Date.now(); }
  function currentParent(){
    try {
      if (typeof SESSION !== "undefined" && SESSION) return String(SESSION);
      if (typeof D !== "undefined" && D && D.current_session) return String(D.current_session);
    } catch (e) { /* ignore */ }
    return "default";
  }

  function loadStore(){
    if (storeCache) return storeCache;
    var st = { threads: {}, order: [], activeId: null };
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw){
        var p = JSON.parse(raw);
        if (p && typeof p === "object" && p.threads && typeof p.threads === "object"){
          Object.keys(p.threads).forEach(function(id){
            var t = p.threads[id];
            if (!t || typeof t !== "object") return;
            st.threads[id] = {
              id: String(t.id || id), parent: String(t.parent || ""), title: String(t.title || L("Side chat", "侧聊")),
              createdAt: Number(t.createdAt) || now(), updatedAt: Number(t.updatedAt) || now(),
              anchor: Array.isArray(t.anchor) ? t.anchor.slice(0, 6) : [],
              context: t.context && typeof t.context === "object" ? t.context : null,
              messages: Array.isArray(t.messages) ? t.messages.slice(-MAX_MESSAGES).map(function(m){
                return { role: m.role === "user" ? "user" : "assistant", text: String(m.text || "").slice(0, MAX_CHARS), ts: Number(m.ts) || 0, error: !!m.error,
                  context: m.context && typeof m.context === "object" ? m.context : null };
              }) : []
            };
          });
          st.order = Array.isArray(p.order) ? p.order.filter(function(id){ return st.threads[id]; }) : [];
          Object.keys(st.threads).forEach(function(id){ if (st.order.indexOf(id) < 0) st.order.push(id); });
          st.activeId = st.threads[p.activeId] ? p.activeId : (st.order[0] || null);
        }
      }
    } catch (e) { /* damaged/blocked storage → empty */ }
    storeCache = st;
    return st;
  }
  function saveStore(){
    var st = storeCache || { threads: {}, order: [], activeId: null };
    try {
      // Bound the store: keep the most recent threads/messages only.
      while (st.order.length > MAX_THREADS){
        var drop = st.order.pop();
        delete st.threads[drop];
        if (st.activeId === drop) st.activeId = st.order[0] || null;
      }
      Object.keys(st.threads).forEach(function(id){
        var t = st.threads[id];
        if (t.messages.length > MAX_MESSAGES) t.messages = t.messages.slice(-MAX_MESSAGES);
      });
      localStorage.setItem(STORE_KEY, JSON.stringify(st));
    } catch (e) { /* private mode */ }
  }
  function touchThread(t){
    t.updatedAt = now();
    var st = storeCache;
    if (!st) return;
    var i = st.order.indexOf(t.id);
    if (i >= 0) st.order.splice(i, 1);
    st.order.push(t.id);
  }
  function createThread(opts){
    opts = opts || {};
    if (!opts.id) return null;
    var st = loadStore();
    var id = opts.id;
    var t = {
      id: id, parent: opts.parent || currentParent(), title: opts.title || L("Side chat", "侧聊"),
      createdAt: now(), updatedAt: now(), anchor: Array.isArray(opts.anchor) ? opts.anchor.slice(0, 6) : [],
      context: opts.context && typeof opts.context === "object" ? opts.context : null,
      messages: []
    };
    st.threads[id] = t;
    st.order.push(id);
    st.activeId = id;
    saveStore();
    return t;
  }
  function threadReady(t){
    return !!(t && t.context && t.context.snapshot_sha256);
  }
  async function forkThread(opts){
    opts = opts || {};
    var ctx = S ? S.ctx : null;
    var parent = currentParent();
    var notice = "";
    var requestKey = forkRequestKey(parent);
    var created = null;
    try {
      var res = await wbCall("sidechat.fork", {
        parent_session_id: parent, request_key: requestKey,
        title: L("Side chat", "侧聊")
      }, ctx ? { signal: ctx.signal } : undefined);
      if (!res || !res.session_id || !res.context || !res.context.snapshot_sha256) throw new Error("no stored snapshot");
      clearPendingFork(parent);
      created = createThread({
        id: res.session_id, parent: res.parent_session_id || parent,
        title: res.title || L("Side chat", "侧聊"), context: res.context || null
      });
    } catch (e) {
      if (isAbort(e)) return;
      if (e && e.code && e.code !== "network_error") clearPendingFork(parent);
      notice = L("The server could not create a real parent snapshot. No empty side thread was opened; retry after the current turn is committed.",
                 "服务器无法创建真实的父对话快照。未打开空侧聊线程；请等待当前对话轮次提交后重试。");
    }
    if (S && S.ctx === ctx){
      S.notice = notice;
      if (!notice) S.draft = opts.draft != null ? opts.draft : "";
      else if (opts.draft != null) S.draft = opts.draft;
      renderAll();
      focusInput();
    }
    return created;
  }
  function forkRequestKey(parent){
    try {
      var pending = JSON.parse(localStorage.getItem(PENDING_FORK_KEY) || "null");
      if (pending && pending.parent === parent && pending.key) return pending.key;
    } catch (e){ /* ignore damaged pending request */ }
    var key;
    try {
      if (window.crypto && typeof crypto.randomUUID === "function") key = crypto.randomUUID();
    } catch (e){ /* ignore */ }
    if (!key) key = "fork-" + now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
    try { localStorage.setItem(PENDING_FORK_KEY, JSON.stringify({ parent: parent, key: key })); } catch (e){}
    return key;
  }
  function clearPendingFork(parent){
    try {
      var pending = JSON.parse(localStorage.getItem(PENDING_FORK_KEY) || "null");
      if (!pending || pending.parent === parent) localStorage.removeItem(PENDING_FORK_KEY);
    } catch (e){}
  }
  function activeThread(){
    var st = loadStore();
    return st.activeId ? st.threads[st.activeId] : null;
  }
  function deleteThread(id){
    var st = loadStore();
    if (!st.threads[id]) return;
    var t = st.threads[id];
    if (!window.confirm(L("Delete this side chat? ", "删除此侧聊？") + (t.title || id))) return;
    delete st.threads[id];
    st.order = st.order.filter(function(x){ return x !== id; });
    if (st.activeId === id) st.activeId = st.order[st.order.length - 1] || null;
    saveStore();
    if (S){ renderAll(); }
  }
  function insertIntoComposer(text){
    var input = document.getElementById("dmsg");
    if (!input) return false;
    var cur = input.value || "";
    var add = String(text || "");
    if (cur && !/\n\s*$/.test(cur)) cur += "\n\n";
    input.value = cur + add;
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    if (typeof autogrow === "function"){ try { autogrow(input); } catch (e) { /* ignore */ } }
    try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* ignore */ }
    return true;
  }
  function contextSummary(c, fork){
    if (!c || typeof c !== "object") return "";
    var included = Number(c.included_turns) || 0;
    var total = Number(c.total_turns) || 0;
    var omitted = Number(c.omitted_turns) || 0;
    var bits = [];
    if (fork) bits.push(L("Committed parent turns", "已提交父轮次") + ": " + total);
    else bits.push(L("Included", "已包含") + " " + included + "/" + total);
    if (omitted) bits.push(L("Omitted", "已省略") + " " + omitted);
    if (c.clipped_latest_turn) bits.push(L("latest turn clipped", "最新轮次已截断"));
    if (c.source_omitted_at_fork) bits.push(L("older turns omitted at fork", "分叉时省略更早轮次"));
    if (c.budget_tokens) bits.push(L("budget", "预算") + " " + c.budget_tokens + " tokens");
    bits.push(c.truncated ? L("truncated", "已截断") : L("complete", "完整"));
    return bits.join(" · ");
  }
  function renderMessages(){
    if (!S || !S.msgEl) return;
    var t = activeThread();
    if (!t){
      S.msgEl.innerHTML = "";
      return;
    }
    var html = "";
    if (t.anchor && t.anchor.length){
      html += '<details class="lx-side-anchor"><summary>' + L("Forked context", "分叉上下文") + ' · ' + t.anchor.length + '</summary><div class="lx-side-anchor-body">' +
        t.anchor.map(function(a){ return '<div class="lx-side-anchor-msg"><span class="lx-side-role">' + escH(a.role || "context") + '</span><span>' + escH(String(a.content || "").slice(0, 500)) + '</span></div>'; }).join("") +
        '</div></details>';
    }
    if (t.context){
      html += '<details class="lx-side-anchor" open><summary>' + L("Frozen parent context", "冻结的父对话上下文") + ' · ' +
        escH(contextSummary(t.context, true)) + '</summary><div class="lx-side-anchor-body">' +
        '<div class="lx-side-anchor-msg">' + escH(L("The model receives this snapshot through the server on every turn. The browser never supplies parent context.",
          "模型每轮由服务器携带此快照；浏览器不提供父对话上下文。")) + '</div>' +
        '</div></details>';
    }
    if (!threadReady(t)){
      html += '<div class="lx-side-empty-msg">' + L("This saved side chat has no server snapshot. Create a new fork to ask again; its old messages stay viewable.",
        "此侧聊没有服务器快照。请新建分叉后再提问；旧消息仍可查看。") + '</div>';
    }
    if (!t.messages.length){
      html += '<div class="lx-side-empty-msg">' + L("No messages yet. Ask something about this thread; the main chat stays untouched.", "还没有消息。在此线程中提问，主对话不受影响。") + '</div>';
    }
    t.messages.forEach(function(m, i){
      if (m.role === "user"){
        html += '<div class="lx-side-msg lx-side-user"><div class="lx-side-role">' + L("You", "你") + '</div><div class="lx-side-msg-body">' + escH(m.text) + '</div></div>';
      } else {
        var body;
        if (m.pending) body = '<span class="lx-side-pending">' + L("Thinking…", "正在思考…") + '</span>';
        else if (m.error) body = '<span class="lx-sel-error">' + escH(m.text) + '</span>';
        else body = typeof renderMarkdown === "function" ? renderMarkdown(m.text) : "<pre>" + escH(m.text) + "</pre>";
        html += '<div class="lx-side-msg lx-side-assistant' + (m.error ? " lx-side-error" : "") + '"><div class="lx-side-role">' + L("Lingxi · side", "灵犀 · 侧聊") + '</div>' +
          '<div class="lx-side-msg-body">' + body + '</div>' +
          (!m.pending && !m.error && m.context
            ? '<div class="lx-side-anchor-msg">' + escH(L("Context", "上下文") + ": " + contextSummary(m.context, false)) + '</div>' : "") +
          (!m.pending && !m.error ? '<div class="lx-side-msgacts">' +
            '<button type="button" class="lx-wb-minibtn" data-side-action="insert" data-side-msg="' + i + '">' + L("Insert to Main Composer", "插入主输入框") + '</button>' +
            '<button type="button" class="lx-wb-minibtn" data-side-action="copy" data-side-msg="' + i + '">' + L("Copy", "复制") + '</button></div>' : "") +
          '</div>';
      }
    });
    S.msgEl.innerHTML = html;
    S.msgEl.scrollTop = S.msgEl.scrollHeight;
  }
  function renderThreadList(){
    if (!S || !S.threadsEl) return;
    var st = loadStore();
    if (!st.order.length){
      S.threadsEl.innerHTML = "";
      return;
    }
    var html = st.order.slice().reverse().map(function(id){
      var t = st.threads[id];
      if (!t) return "";
      var active = id === st.activeId;
      return '<div class="lx-side-threadrow' + (active ? " on" : "") + '">' +
        '<button type="button" class="lx-side-thread' + (active ? " on" : "") + '" data-side-action="switch" data-side-thread="' + escH(id) + '" aria-pressed="' + (active ? "true" : "false") + '" title="' + escH(id) + '">' +
          '<span class="lx-side-thread-title">' + escH(t.title || id) + '</span>' +
          '<span class="lx-side-thread-meta">' + t.messages.length + ' ' + L("msg", "条") + '</span></button>' +
        '<button type="button" class="lx-side-threadx" data-side-action="delete-thread" data-side-thread="' + escH(id) + '" aria-label="' + L("Delete side chat", "删除侧聊") + '" title="' + L("Delete side chat", "删除侧聊") + '">×</button>' +
      '</div>';
    }).join("");
    S.threadsEl.innerHTML = html;
  }
  function renderAll(){
    if (!S) return;
    var st = loadStore();
    var t = activeThread();
    var hasThreads = st.order.length > 0;
    if (S.emptyEl) S.emptyEl.hidden = !!t;
    if (S.chatEl) S.chatEl.hidden = !t;
    if (S.noticeEl){
      if (S.notice){ S.noticeEl.hidden = false; S.noticeEl.textContent = S.notice; }
      else S.noticeEl.hidden = true;
    }
    renderThreadList();
    renderMessages();
    if (S.inputEl && S.draft != null && S.inputEl.value !== S.draft) S.inputEl.value = S.draft;
    var ready = threadReady(t);
    if (S.sendEl) S.sendEl.disabled = !ready || !!(t.messages || []).some(function(m){ return m.pending; }) || !String(S.draft || "").trim();
    if (S.scopeEl) S.scopeEl.textContent = t ? ("side:" + (t.parent || currentParent()) + " · " + L("stored locally", "本地保存")) : "";
    if (!hasThreads && S.chatEl) S.chatEl.hidden = true;
  }
  function focusInput(){ if (S && S.inputEl){ try { S.inputEl.focus(); } catch (e) { /* ignore */ } } }

  async function sendMessage(){
    if (!S) return;
    var t = activeThread();
    if (!t) return;
    if (!threadReady(t)){
      S.notice = L("This saved side chat has no server snapshot. Use Fork from current chat before sending.",
                   "此侧聊没有服务器快照。发送前请先从当前对话分叉。");
      renderAll();
      return;
    }
    var input = S.inputEl;
    var text = String(input ? input.value : S.draft || "").trim();
    if (!text) return;
    if (t.messages.some(function(m){ return m.pending; })) return;
    if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS);
    S.draft = "";
    if (input) input.value = "";
    var ctx = S.ctx;
    t.messages.push({ role: "user", text: text, ts: now() });
    var pending = { role: "assistant", text: "", ts: now(), pending: true };
    touchThread(t);
    saveStore();          // persist the user turn; the pending bubble is transient
    t.messages.push(pending);
    renderAll();
    var threadId = t.id;
    var reply = "";
    var errMsg = "";
    try {
      // ONE centralized side-chat network site. postJSON carries the daemon
      // token wrapper; the payload marks the side scope explicitly.
      var res = await postJSON("/api/chat", { session_id: threadId, message: text, side: true });
      if (res && res.error) errMsg = String(res.error);
      else reply = String((res && (res.reply != null ? res.reply : (res.message != null ? res.message : (res.text != null ? res.text : "")))) || "");
      var replyContext = (res && res.side_context) || null;
      if (!reply && !errMsg) errMsg = L("The side chat returned no reply.", "侧聊没有返回回复。");
    } catch (e) {
      errMsg = (e && e.message) || String(e);
    }
    var st2 = loadStore();
    var tt = st2.threads[threadId];
    if (tt){
      var idx = tt.messages.indexOf(pending);
      if (idx >= 0) tt.messages.splice(idx, 1);
      if (errMsg) tt.messages.push({ role: "assistant", text: errMsg, ts: now(), error: true });
      else tt.messages.push({ role: "assistant", text: reply.slice(0, MAX_CHARS), ts: now(), context: replyContext });
      touchThread(tt);
      saveStore();
    }
    if (S && S.ctx === ctx){
      S.notice = "";
      renderAll();
      focusInput();
    }
  }

  // ── tab registration ─────────────────────────────────────────────────────
  function registerAll(){
    if (!LX_WORKBENCH || registerAll._done) return;
    registerAll._done = true;
    LX_WORKBENCH.registerTab({
      id: "sidechat", order: 50, labelEn: "Side Chat", labelZh: "侧聊",
      iconSvg: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8M8 13h5"/></svg>',
      badgeFn: function(){ return null; },
      mount: mountTab, patch: patchTab, unmount: unmountTab, renderPrefs: renderPrefs
    });
  }
  function mountTab(root, ctx){
    S = { ctx: ctx, root: root, wrap: null, threadsEl: null, msgEl: null, inputEl: null, sendEl: null, emptyEl: null, chatEl: null, noticeEl: null, scopeEl: null, draft: "", notice: "" };
    root.innerHTML =
      '<div class="lx-side">' +
        '<div class="lx-side-head">' +
          '<div class="lx-side-titlewrap"><span class="lx-side-title">' + L("Side Chat", "侧聊") + '</span><span class="lx-side-scope" data-side-scope></span></div>' +
          '<div class="lx-side-headacts">' +
            '<button type="button" class="btn btn-sm btn-tertiary" data-side-action="fork">' + L("Fork from current chat", "从当前对话分叉") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="lx-side-threads" data-side-threads role="group" aria-label="' + L("Side chat threads", "侧聊线程") + '"></div>' +
        '<div class="lx-side-notice" data-side-notice hidden></div>' +
        '<div class="lx-side-empty" data-side-empty>' +
          '<div class="lx-side-empty-title">' + L("A separate scratchpad beside the main chat", "主对话旁的独立草稿空间") + '</div>' +
          '<div class="lx-side-empty-hint">' + L("Fork the current conversation for background context. Side threads live in this browser and never replace the main CHAT or dock. Each reply can be inserted back into the main composer.", "可携带当前对话背景分叉。侧聊线程保存在此浏览器中，绝不替换主对话或聊天栏。每条回复都可插回主输入框。") + '</div>' +
          '<div class="lx-side-emptyacts">' +
            '<button type="button" class="btn btn-primary" data-side-action="fork">' + L("Fork from current chat", "从当前对话分叉") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="lx-side-chat" data-side-chat hidden>' +
          '<div class="lx-side-msgs" data-side-msgs role="log" aria-label="' + L("Side chat messages", "侧聊消息") + '"></div>' +
          '<div class="lx-side-inputrow">' +
            '<textarea class="lx-side-input" data-side-input rows="2" placeholder="' + L("Ask in this side chat (Enter to send, Shift+Enter for a new line)…", "在此侧聊中提问（Enter 发送，Shift+Enter 换行）…") + '" aria-label="' + L("Side chat message", "侧聊消息") + '"></textarea>' +
            '<button type="button" class="btn btn-primary btn-sm" data-side-action="send">' + L("Send", "发送") + '</button>' +
          '</div>' +
          '<div class="lx-side-footnote">' + L("Side scope only: replies render here and are stored locally. Sending requires a server-stored fork snapshot. Insert a reply to bring it into the main composer.", "仅侧聊作用域：回复在此渲染并保存在本地。发送需要服务器保存的分叉快照。可把回复插入主输入框带回主线。") + '</div>' +
        '</div>' +
      '</div>';
    S.wrap = root.querySelector(".lx-side");
    S.threadsEl = root.querySelector("[data-side-threads]");
    S.msgEl = root.querySelector("[data-side-msgs]");
    S.inputEl = root.querySelector("[data-side-input]");
    S.sendEl = root.querySelector('[data-side-action="send"]');
    S.emptyEl = root.querySelector("[data-side-empty]");
    S.chatEl = root.querySelector("[data-side-chat]");
    S.noticeEl = root.querySelector("[data-side-notice]");
    S.scopeEl = root.querySelector("[data-side-scope]");
    ctx.listen(root, "click", onClick);
    ctx.listen(root, "input", onInput);
    ctx.listen(root, "keydown", onKeydown);
    var pendingDraft = pendingAsk;
    pendingAsk = null;
    if (pendingDraft != null) S.draft = pendingDraft;
    renderAll();
    if (pendingDraft != null && !threadReady(activeThread())){
      forkThread({ draft: pendingDraft });
    } else if (S.draft) focusInput();
  }
  function unmountTab(){ S = null; }
  function patchTab(){ /* local data only */ }
  function renderPrefs(host){
    host.innerHTML = '<div class="lx-wb-prefs-note">' + L("Side Chat threads are stored in this browser (bounded to 12 threads / 200 messages each). Deleting a thread is local and cannot be undone.", "侧聊线程保存在此浏览器中（最多 12 个线程，每个最多 200 条消息）。删除线程仅限本地且不可撤销。") + '</div>';
  }
  function onClick(e){
    if (!S) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var el = t.closest("[data-side-action]");
    if (!el) return;
    var a = el.getAttribute("data-side-action");
    if (a === "fork"){ forkThread(); return; }
    if (a === "send"){ sendMessage(); return; }
    if (a === "switch"){
      var st = loadStore();
      var id = el.getAttribute("data-side-thread");
      if (st.threads[id]){ st.activeId = id; saveStore(); S.draft = ""; renderAll(); }
      return;
    }
    if (a === "delete-thread"){ deleteThread(el.getAttribute("data-side-thread")); return; }
    if (a === "insert" || a === "copy"){
      var th = activeThread();
      var idx = Number(el.getAttribute("data-side-msg"));
      var m = th && th.messages[idx];
      if (!m || m.pending || m.error) return;
      if (a === "insert"){
        if (insertIntoComposer(m.text)) toastMsg(L("Inserted into the main composer", "已插入主输入框"));
      } else {
        try { if (navigator.clipboard) navigator.clipboard.writeText(m.text); toastMsg(L("Copied", "已复制")); } catch (err) { /* ignore */ }
      }
    }
  }
  function onInput(e){
    if (!S) return;
    if (e.target && e.target.hasAttribute && e.target.hasAttribute("data-side-input")){
      S.draft = e.target.value || "";
      var t = activeThread();
      if (S.sendEl) S.sendEl.disabled = !threadReady(t) || !S.draft.trim() || (t.messages || []).some(function(m){ return m.pending; });
    }
  }
  function onKeydown(e){
    if (!S) return;
    if (e.target !== S.inputEl) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey){
      e.preventDefault();
      sendMessage();
    }
  }

  // ── public: "Ask Side" from the selection menu ──────────────────────────
  async function ask(text){
    var quote = String(text || "").trim();
    var draft = "";
    if (quote){
      draft = L("Look at this quoted passage:", "请看这段引用：") + "\n\n" + quote.split(/\r?\n/).map(function(l){ return "> " + l; }).join("\n") + "\n\n";
    }
    if (typeof workbenchOpenTab === "function") workbenchOpenTab("sidechat");
    if (!S){
      pendingAsk = draft;
      return;
    }
    if (threadReady(activeThread())){
      S.draft = draft;
      S.notice = "";
      renderAll();
      focusInput();
      if (S.inputEl){
        try { S.inputEl.setSelectionRange(S.inputEl.value.length, S.inputEl.value.length); } catch (e) { /* ignore */ }
      }
    } else {
      // "Ask Side" is not a license to invent a side-session id. A real server
      // fork is created first; its draft is then placed in the new composer.
      await forkThread({ draft: draft });
    }
  }

  var api = {
    _registerAll: registerAll,
    ask: ask,
    openThreads: function(){ return loadStore(); }
  };
  return api;
})();

(function bootSideChat(){
  function boot(){
    if (typeof LX_WORKBENCH === "undefined" || !LX_WORKBENCH || typeof LX_WORKBENCH.registerTab !== "function") return;
    if (typeof LX_WB_SIDECHAT !== "undefined" && LX_WB_SIDECHAT && typeof LX_WB_SIDECHAT._registerAll === "function") LX_WB_SIDECHAT._registerAll();
  }
  if (typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH) boot();
  else if (typeof globalThis !== "undefined"){
    globalThis.__lxWbPendingBoots = globalThis.__lxWbPendingBoots || [];
    globalThis.__lxWbPendingBoots.push(boot);
  }
})();
