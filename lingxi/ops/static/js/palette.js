// lingxi dashboard — workspaces, Live Inspector, chat welcome and Ctrl+K palette.
// Classic <script>, shared global scope (no build step, no modules).

let _palOpen = false;
let _palIdx = 0;
let _palItems = [];
let _palPrevFocus = null;
let _wsCollapsed = {};
let _wsExpanded = {};
let _chatTeleCache = { el: null, html: "" };
let _chatTeleOpen = null;
let _chatTeleTrigger = null;

function _isZh() {
  return typeof langZh === "function" && langZh();
}

// A JS string literal that is safe inside an HTML attribute. JSON.stringify
// escapes quotes, backslashes and newlines for JavaScript; HTML-escaping the
// result keeps the attribute from closing early. Never build a bare
// `fn('${esc(id)}')` — the HTML parser would decode esc()'s entity back into a
// quote before the inline handler is compiled.
function _jsq(value) {
  return JSON.stringify(String(value == null ? "" : value)).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function _palNum(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0) return "0";
  if (x >= 1e6) return (x / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (x >= 1e3) return (x / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(x));
}

function _palInt(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  return String(Math.round(x)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// ── Workspace Folder Organization (persisted locally, never in .lingxi-agent) ──
function _loadWsStore() {
  try {
    const raw = localStorage.getItem("lxWorkspacesV1");
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") {
      return {
        folders: Array.isArray(parsed.folders) ? parsed.folders.filter(f => f && f.id && f.name) : [],
        assign: parsed.assign && typeof parsed.assign === "object" && !Array.isArray(parsed.assign) ? parsed.assign : {},
        active: typeof parsed.active === "string" ? parsed.active : "default",
      };
    }
  } catch (e) { /* damaged local prefs fall back to defaults */ }
  return { folders: [], assign: {}, active: "default" };
}

function _saveWsStore(st) {
  try { localStorage.setItem("lxWorkspacesV1", JSON.stringify(st)); } catch (e) { /* private mode */ }
}

function _homeFolderName() {
  const raw = (typeof D !== "undefined" && D && D.home) ? String(D.home) : "";
  const parts = raw.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  const base = parts.length ? parts[parts.length - 1] : "";
  return base || (_isZh() ? "主工作区" : "Workspace");
}

function _sessionFolderKey(s, store) {
  // An explicit assignment always wins, including an explicit "default" that
  // moves an external-source thread out of its inferred channel folder.
  if (store.assign && Object.prototype.hasOwnProperty.call(store.assign, s.id)
      && typeof store.assign[s.id] === "string") return store.assign[s.id];
  const srcs = Array.isArray(s.sources) ? s.sources : [];
  const ext = srcs.find(src => src && !["dashboard", "daemon"].includes(src));
  if (ext) return "ch:" + ext;
  return "default";
}

function _activeFolderMeta() {
  const zh = _isZh();
  const store = _loadWsStore();
  if (store.active === "default") return { key: "default", name: _homeFolderName() };
  if (store.active.startsWith("ch:")) return { key: store.active, name: store.active.slice(3) };
  const custom = store.folders.find(f => f.id === store.active);
  if (custom) return { key: custom.id, name: custom.name };
  return { key: "default", name: zh ? "主工作区" : _homeFolderName() };
}

function toggleWorkspaceFolder(key) {
  _wsCollapsed[key] = !_wsCollapsed[key];
  renderWorkspaces();
}

function selectWorkspaceFolder(key) {
  const store = _loadWsStore();
  store.active = key || "default";
  _saveWsStore(store);
  closeMenu();
  renderWorkspaces();
  syncChatHeaderTitle();
}

function createWorkspaceFolder() {
  const zh = _isZh();
  const name = typeof window !== "undefined" && typeof window.prompt === "function"
    ? window.prompt(zh ? "新建工作区名称：" : "New workspace folder name:")
    : "";
  const trimmed = (name || "").trim().slice(0, 32);
  if (!trimmed) return;
  const store = _loadWsStore();
  const id = "ws_" + Date.now().toString(36);
  store.folders.push({ id, name: trimmed });
  store.active = id;
  _saveWsStore(store);
  renderWorkspaces();
  syncChatHeaderTitle();
}

function assignSessionToFolder(sid, folderId) {
  if (!sid) return;
  const store = _loadWsStore();
  // Keep "default" explicit so channel inference cannot pull the thread back.
  store.assign[sid] = folderId || "default";
  _saveWsStore(store);
  renderWorkspaces();
  syncChatHeaderTitle();
}

// dock.js calls this after a new session is created, whichever button asked
// for it. That makes the dock header "+ New chat", the rail "+" and the
// palette command all follow the active workspace.
function onNewSessionCreated(sid) {
  if (!sid) return;
  const store = _loadWsStore();
  assignSessionToFolder(sid, store.active || "default");
}

async function startWorkspaceChat(folderKey) {
  if (folderKey) {
    const store = _loadWsStore();
    store.active = folderKey;
    _saveWsStore(store);
  }
  if (location.hash !== "#chat") location.hash = "#chat";
  if (typeof newChat === "function") {
    await newChat();
  }
  renderWorkspaces();
  syncChatHeaderTitle();
  const input = document.getElementById("dmsg");
  if (input) input.focus();
}

async function openWorkspaceThread(sid) {
  if (!sid) return;
  if (location.hash !== "#chat") location.hash = "#chat";
  if (typeof openConversation === "function") {
    await openConversation(sid);
    const sessions = (typeof D !== "undefined" && D && Array.isArray(D.sessions)) ? D.sessions : [];
    const thread = sessions.find(s => s.id === sid);
    if (thread) {
      const store = _loadWsStore();
      store.active = _sessionFolderKey(thread, store);
      _saveWsStore(store);
    }
    renderWorkspaces();
    syncChatHeaderTitle();
  }
}

function _onWorkspaceClick(e) {
  const btn = e.target && e.target.closest ? e.target.closest("[data-ws-action]") : null;
  if (!btn) return;
  const action = btn.getAttribute("data-ws-action");
  const id = btn.getAttribute("data-ws-id") || "";
  if (action === "open") openWorkspaceThread(id);
  else if (action === "toggle") toggleWorkspaceFolder(id);
  else if (action === "new") startWorkspaceChat(id);
  else if (action === "more") {
    _wsExpanded[id] = true;
    renderWorkspaces();
  } else if (action === "all") {
    location.hash = "#chat";
    if (typeof viewAllHistory === "function") viewAllHistory();
    renderWorkspaces();
  }
}

function renderWorkspaces() {
  const el = document.getElementById("lx-workspaces");
  if (!el) return;
  const zh = _isZh();
  const store = _loadWsStore();
  const sessions = (typeof D !== "undefined" && D && Array.isArray(D.sessions)) ? D.sessions : [];
  const curSid = typeof SESSION !== "undefined" ? SESSION : "";
  const isAll = typeof liveView !== "undefined" && liveView === "__all__";

  const groupsMap = new Map();
  groupsMap.set("default", { key: "default", name: _homeFolderName(), kind: "local", threads: [] });
  store.folders.forEach(f => {
    groupsMap.set(f.id, { key: f.id, name: f.name, kind: "custom", threads: [] });
  });

  sessions.forEach(s => {
    if (!s || !s.id) return;
    const k = _sessionFolderKey(s, store);
    if (!groupsMap.has(k)) {
      const label = k.startsWith("ch:") ? k.slice(3) : k;
      groupsMap.set(k, { key: k, name: label, kind: "channel", threads: [] });
    }
    groupsMap.get(k).threads.push(s);
  });

  const groups = Array.from(groupsMap.values());
  let html = groups.map(g => {
    const collapsed = !!_wsCollapsed[g.key];
    const expanded = !!_wsExpanded[g.key];
    const shown = expanded ? g.threads : g.threads.slice(0, 12);
    const hiddenCount = g.threads.length - shown.length;
    const threadsHtml = collapsed ? "" : (
      g.threads.length
        ? shown.map(s => {
            const on = !isAll && s.id === curSid;
            const title = String(s.title || s.id).replace(/\s+/g, " ").trim();
            return `<button type="button" class="lx-ws-thread${on ? " on" : ""}" data-ws-action="open" data-ws-id="${esc(s.id)}" title="${esc(title)}" data-i18n-skip>
              <span class="lx-ws-tdot" aria-hidden="true"></span>
              <span class="lx-ws-tname">${esc(title)}</span>
              ${s.messages ? `<span class="lx-ws-tcnt">${Number(s.messages) || 0}</span>` : ""}
            </button>`;
          }).join("") + (hiddenCount > 0 ? `<button type="button" class="lx-ws-more" data-ws-action="more" data-ws-id="${esc(g.key)}">${zh ? `还有 ${hiddenCount} 条` : `${hiddenCount} more`}</button>` : "")
        : `<div class="lx-ws-empty">${zh ? "暂无对话" : "No threads"}</div>`
    );

    return `<div class="lx-ws-group${store.active === g.key ? " active-ws" : ""}">
      <div class="lx-ws-row">
        <button type="button" class="lx-ws-toggle" data-ws-action="toggle" data-ws-id="${esc(g.key)}" aria-expanded="${String(!collapsed)}">
          <span class="lx-ws-chev">${collapsed ? "&#8250;" : "&#8964;"}</span>
          <svg class="lx-ws-fico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>
          <span class="lx-ws-fname">${esc(g.name)}</span>
          <span class="lx-ws-fcount">${g.threads.length}</span>
        </button>
        <button type="button" class="lx-ws-add" data-ws-action="new" data-ws-id="${esc(g.key)}" title="${zh ? "在此工作区新建对话" : "New chat in workspace"}" aria-label="${zh ? "在此工作区新建对话" : "New chat in workspace"}">+</button>
      </div>
      <div class="lx-ws-list">${threadsHtml}</div>
    </div>`;
  }).join("");

  html += `<button type="button" class="lx-ws-all${isAll ? " on" : ""}" data-ws-action="all">
    <span>${zh ? "全部消息" : "All messages"}</span>
  </button>`;

  el.innerHTML = html;
  el.onclick = _onWorkspaceClick;
}

function toggleWorkspaceMenu(ev) {
  ev.stopPropagation();
  if (document.getElementById("ui-menu") && _menuTrigger === ev.currentTarget) { closeMenu(); return; }
  const zh = _isZh();
  const store = _loadWsStore();
  const sid = typeof SESSION !== "undefined" ? SESSION : "";
  const pick = key => `selectWorkspaceFolder(${_jsq(key)})${sid ? `;assignSessionToFolder(${_jsq(sid)},${_jsq(key)})` : ""}`;
  const items = [
    uiMenuItem(`<span data-i18n-skip>${esc(_homeFolderName())}</span>`, {
      sub: zh ? "默认" : "default",
      on: store.active === "default",
      onclick: pick("default"),
    }),
    ...store.folders.map(f => uiMenuItem(`<span data-i18n-skip>${esc(f.name)}</span>`, {
      on: store.active === f.id,
      onclick: pick(f.id),
    })),
    uiMenuSep(),
    uiMenuItem(zh ? "+ 新建工作区文件夹…" : "+ New workspace folder…", {
      onclick: "closeMenu();createWorkspaceFolder()",
    }),
  ];
  openMenu(ev.currentTarget, uiMenuLabel(zh ? "切换或归类工作区" : "Workspace folder") + items.join(""), { align: "left", preferUp: true });
}

// Honest quick-insert popover: real skills plus two actions.
function toggleQuickInsertMenu(ev) {
  ev.stopPropagation();
  if (document.getElementById("ui-menu") && _menuTrigger === ev.currentTarget) { closeMenu(); return; }
  const zh = _isZh();
  const skills = (typeof D !== "undefined" && D && Array.isArray(D.skills)) ? D.skills : [];
  const skillItems = skills.length
    ? skills.slice(0, 8).map(sk => {
        const name = String((sk && (sk.name || sk.id)) || "");
        return uiMenuItem(`<span data-i18n-skip>${esc(name || "skill")}</span>`, {
          onclick: `insertComposerPrefix(${_jsq(name)})`,
        });
      }).join("")
    : `<div class="menu-empty">${zh ? "暂未安装技能" : "No skills installed"}</div>`;

  const actions = uiMenuSep()
    + uiMenuLabel(zh ? "快捷动作" : "Quick actions")
    + uiMenuItem(zh ? "打开命令面板" : "Open command palette", { sub: "Ctrl+K", onclick: "closeMenu();openPalette()" })
    + uiMenuItem(zh ? "管理工具与连接…" : "Manage tools & connections…", { onclick: "closeMenu();location.hash='#tools'" });

  openMenu(ev.currentTarget, uiMenuLabel(zh ? "调用技能" : "Skills") + skillItems + actions, { width: "300px", align: "left", preferUp: true });
}

function insertComposerPrefix(skillName) {
  closeMenu();
  const input = document.getElementById("dmsg");
  if (!input || !skillName) return;
  const prefix = `Use skill ${skillName}: `;
  input.value = input.value ? `${prefix}${input.value}` : prefix;
  if (typeof autogrow === "function") autogrow(input);
  input.focus();
}

// ── Secondary Navigation & Header Sync ──────────────────────────────────────
const LX_SUBNAV_GROUPS = [
  {
    match: ["evals", "compare", "judgment"],
    items: [
      { view: "evals", href: "#evals", en: "Evals", zh: "评测" },
      { view: "compare", sub: "models", href: "#compare/models", en: "Model race", zh: "模型竞速" },
      { view: "compare", sub: "memory", href: "#compare/memory", en: "Memory race", zh: "记忆竞速" },
      { view: "judgment", href: "#judgment", en: "Judgment race", zh: "评判竞速" },
    ],
  },
  {
    match: ["tools", "connections"],
    items: [
      { view: "tools", href: "#tools", en: "Tools", zh: "工具与技能" },
      { view: "connections", href: "#connections", en: "Connections", zh: "外部连接" },
    ],
  },
  {
    match: ["settings", "models", "database"],
    items: [
      { view: "settings", href: "#settings", en: "Behaviour", zh: "运行行为" },
      { view: "models", href: "#models", en: "Models", zh: "模型配置" },
      { view: "database", href: "#database", en: "Database", zh: "数据库" },
    ],
  },
];

function renderSubnav(view, effSub) {
  const el = document.getElementById("lx-subnav");
  if (!el) return;
  const grp = LX_SUBNAV_GROUPS.find(g => g.match.includes(view));
  if (!grp) { el.innerHTML = ""; el.hidden = true; return; }
  const zh = _isZh();
  el.hidden = false;
  el.innerHTML = grp.items.map(it => {
    const on = it.view === view && (!it.sub || it.sub === effSub);
    return `<a href="${it.href}" class="${on ? "on" : ""}">${esc(zh ? it.zh : it.en)}</a>`;
  }).join("");
}

function syncPrimaryNav(view) {
  let primary = view;
  if (["overview", "gateway", "loop", "graph"].includes(view)) primary = "observability";
  else if (["compare", "judgment"].includes(view)) primary = "evals";
  else if (view === "connections") primary = "tools";
  else if (["models", "database"].includes(view)) primary = "settings";
  document.querySelectorAll("#nav > a[data-v]").forEach(a => {
    a.classList.toggle("on", a.dataset.v === primary);
  });
}

function syncChatHeaderTitle() {
  const zh = _isZh();
  const wsMeta = _activeFolderMeta();
  const crumb = document.getElementById("lx-ws-crumb");
  if (crumb) {
    crumb.textContent = wsMeta.name;
    if (typeof crumb.setAttribute === "function") crumb.setAttribute("data-i18n-skip", "");
  }
  const chipName = document.getElementById("lx-ws-chip-name");
  if (chipName) {
    chipName.textContent = wsMeta.name;
    if (typeof chipName.setAttribute === "function") chipName.setAttribute("data-i18n-skip", "");
  }

  const el = document.getElementById("lx-chat-title");
  if (!el) return;
  // The header carries a session title (or the folder name): both are data.
  if (typeof el.setAttribute === "function") el.setAttribute("data-i18n-skip", "");
  if (typeof liveView !== "undefined" && liveView === "__all__") {
    el.textContent = zh ? "全部消息记录" : "All messages";
    return;
  }
  const sessions = (typeof D !== "undefined" && D && Array.isArray(D.sessions)) ? D.sessions : [];
  const sid = typeof SESSION !== "undefined" ? SESSION : "";
  const cur = sessions.find(s => s.id === sid);
  el.textContent = (cur && cur.title) ? cur.title : (zh ? "对话" : "Chat");
}

// ── Below-Composer Centered Telemetry Bar (3 Clickable Upward Popovers) ─────
function _palStage(rf) {
  if (!rf || typeof rf !== "object") return "idle";
  const valid = ["idle", "gate", "gateway", "llm", "tool", "done", "error"];
  if (typeof rf.stage === "string" && valid.includes(rf.stage)) return rf.stage;
  if (rf.inFlight && rf.inFlight.kind === "llm") return "llm";
  if (rf.inFlight && rf.inFlight.kind === "tool") return "tool";
  if (rf.error) return "error";
  if (rf.active) return "gate";
  if (rf.ended) return "done";
  return "idle";
}

function _palLayers(layers) {
  if (!layers || typeof layers !== "object" || Array.isArray(layers)) return [];
  const zh = _isZh();
  const defs = [
    ["system", zh ? "系统" : "system", "lx-seg-sys"],
    ["tools", zh ? "工具" : "tools", "lx-seg-tools"],
    ["memory", zh ? "记忆" : "memory", "lx-seg-mem"],
    ["results", zh ? "结果" : "results", "lx-seg-res"],
    ["chat", zh ? "对话" : "chat", "lx-seg-chat"],
  ];
  const out = [];
  defs.forEach(([key, label, cls]) => {
    const raw = layers[key];
    if (raw == null || raw === "" || typeof raw === "boolean") return;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return;
    out.push({ key, label, cls, value: n });
  });
  return out;
}

function _computeChatTelemetry() {
  const data = (typeof D !== "undefined" && D) ? D : {};
  const st = data.settings || {};
  const stats = data.stats || {};
  const usage = data.usage || {};
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  const chat = (typeof CHAT !== "undefined" && Array.isArray(CHAT)) ? CHAT : [];
  const llms = (rf && Array.isArray(rf.llms)) ? rf.llms : [];
  const finished = llms.filter(c => c && !c.pending);
  const lastLl = llms.length ? llms[llms.length - 1] : null;
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const trimmed = (rf && Array.isArray(rf.trimmed)) ? rf.trimmed : [];

  // Session turns: replies in the active thread, falling back to recorded total turns.
  const chatReplies = chat.filter(m => m && m.role === "lingxi" && !m.pending).length;
  const turnsCount = chatReplies > 0 ? chatReplies : (Number(stats.turns) || 0);
  const stepsCount = llms.length > 0
    ? llms.length
    : (rf && Number(rf.iterations) > 0 ? Number(rf.iterations) : (Number(stats.tool_calls) || 0));

  // Real output TPS computed from completed LLM calls in current run or latest recorded turn.
  let tps = null;
  const calcTps = (calls) => {
    let outSum = 0;
    let genMsSum = 0;
    calls.forEach(c => {
      if (!c) return;
      const out = Number(c.out != null ? c.out : (c.usage && c.usage.out));
      const dur = Number(c.duration_ms);
      const ttft = Number(c.ttft_ms);
      if (Number.isFinite(out) && out > 0 && Number.isFinite(dur) && dur > 0) {
        const genMs = (Number.isFinite(ttft) && ttft > 0 && ttft < dur) ? (dur - ttft) : dur;
        outSum += out;
        genMsSum += genMs;
      }
    });
    return genMsSum > 0 ? (outSum / (genMsSum / 1000)) : null;
  };
  tps = calcTps(finished);
  if (tps == null && Array.isArray(data.turns) && data.turns.length) {
    const latestTurn = data.turns[0];
    if (latestTurn && Array.isArray(latestTurn.llm_calls)) {
      tps = calcTps(latestTurn.llm_calls);
    }
  }

  // Tokens and cache hit rate (honest: null when provider did not report).
  let runIn = 0, runOut = 0, hasRunTok = false;
  let cacheRead = 0, cacheWrite = 0, hasCache = false;
  finished.forEach(c => {
    if (c.in != null && Number.isFinite(Number(c.in))) { runIn += Number(c.in); hasRunTok = true; }
    if (c.out != null && Number.isFinite(Number(c.out))) { runOut += Number(c.out); hasRunTok = true; }
    if (c.cache_read != null && Number.isFinite(Number(c.cache_read))) { cacheRead += Number(c.cache_read); hasCache = true; }
    if (c.cache_write != null && Number.isFinite(Number(c.cache_write))) { cacheWrite += Number(c.cache_write); }
  });
  const totalIn = hasRunTok ? runIn : (Number.isFinite(Number(stats.tokens_in)) ? Number(stats.tokens_in) : null);
  const totalOut = hasRunTok ? runOut : (Number.isFinite(Number(stats.tokens_out)) ? Number(stats.tokens_out) : null);
  const totalTok = (totalIn != null || totalOut != null) ? ((totalIn || 0) + (totalOut || 0)) : null;
  const cacheHitPct = (hasCache && (runIn + cacheRead) > 0)
    ? Math.round((cacheRead / (runIn + cacheRead)) * 100)
    : null;

  // Context usage from latest call.
  const countedIn = lastLl && lastLl.in != null && Number.isFinite(Number(lastLl.in)) ? Number(lastLl.in) : null;
  const ctxChars = lastLl && lastLl.context_chars != null && Number.isFinite(Number(lastLl.context_chars)) ? Number(lastLl.context_chars) : null;
  const ctxMsgs = lastLl && lastLl.context_messages != null && Number.isFinite(Number(lastLl.context_messages)) ? Number(lastLl.context_messages) : null;
  const ctxLayers = _palLayers(lastLl && lastLl.context_layers);
  const accounting = lastLl && lastLl.accounting === "counted" ? "counted"
    : (lastLl && lastLl.accounting === "estimated" ? "estimated" : (countedIn != null ? "counted" : (ctxChars != null ? "estimated" : "")));

  return {
    stage: _palStage(rf),
    active: !!(rf && rf.active),
    error: !!(rf && rf.error),
    model: (rf && rf.model) || st.model || st.provider || "—",
    turnsCount,
    stepsCount,
    toolCount: tools.length || (Number(stats.tool_calls) || 0),
    lastLatencyMs: rf && rf.latency_ms != null ? Number(rf.latency_ms) : null,
    avgLatencyMs: Number(stats.latency_avg) || null,
    tps,
    hasRunTok,
    totalIn,
    totalOut,
    totalTok,
    cacheRead: hasCache ? cacheRead : null,
    cacheWrite: cacheWrite > 0 ? cacheWrite : null,
    cacheHitPct,
    totalCost: usage.total_cost != null && Number.isFinite(Number(usage.total_cost)) ? Number(usage.total_cost) : null,
    countedIn,
    ctxChars,
    ctxMsgs,
    ctxLayers,
    accounting,
    trimmed,
  };
}

function _chatTelePopoverHtml(key, m) {
  const zh = _isZh();
  const stageLabels = {
    idle: zh ? "就绪" : "Ready",
    gate: zh ? "检索闸门" : "Gate",
    gateway: zh ? "网关" : "Gateway",
    llm: zh ? "生成中" : "LLM",
    tool: zh ? "工具调用" : "Tools",
    done: zh ? "已完成" : "Done",
    error: zh ? "出错" : "Error",
  };
  const fmtMs = (ms) => ms == null ? "—" : (ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : Math.round(ms) + "ms");
  const fmtCost = (c) => c == null ? "—" : (typeof money === "function" ? money(c) : "$" + c.toFixed(4));

  if (key === "session") {
    return `
      <div class="lx-pop-head">
        <span>${zh ? "会话统计" : "Session Stats"}</span>
        <code>${esc(stageLabels[m.stage] || m.stage)}</code>
      </div>
      <div class="lx-pop-kv"><span>${zh ? "对话轮次" : "Turns"}</span><code>${_palInt(m.turnsCount)}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "执行步数" : "Steps"}</span><code>${_palInt(m.stepsCount)}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "输出速度" : "Output speed (TPS)"}</span><code>${m.tps != null ? m.tps.toFixed(1) + " tok/s" : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "工具调用" : "Tool calls"}</span><code>${_palInt(m.toolCount)}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "最近 / 平均耗时" : "Last / Avg latency"}</span><code>${fmtMs(m.lastLatencyMs)} / ${fmtMs(m.avgLatencyMs)}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "当前模型" : "Active model"}</span><code>${esc(m.model)}</code></div>
      <a class="lx-pop-link" href="#observability" onclick="closeChatTelePop()">${zh ? "打开可观测性" : "Open Observability"} &rarr;</a>
    `;
  }

  if (key === "tokens") {
    return `
      <div class="lx-pop-head">
        <span>${zh ? "Token 用量" : "Token Usage"}</span>
        <code>${m.hasRunTok ? (zh ? "本轮" : "This run") : (zh ? "累计" : "Total")}</code>
      </div>
      <div class="lx-pop-kv"><span>${zh ? "总 Token" : "Total tokens"}</span><code>${m.totalTok != null ? _palInt(m.totalTok) : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "输入 Token" : "Input tokens"}</span><code>${m.totalIn != null ? _palInt(m.totalIn) : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "输出 Token" : "Output tokens"}</span><code>${m.totalOut != null ? _palInt(m.totalOut) : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "缓存命中率" : "Cache hit rate"}</span><code>${m.cacheHitPct != null ? m.cacheHitPct + "%" : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "缓存读取 Token" : "Cache read"}</span><code>${m.cacheRead != null ? _palInt(m.cacheRead) : "—"}</code></div>
      <div class="lx-pop-kv"><span>${zh ? "累计费用" : "All-time spend"}</span><code>${esc(fmtCost(m.totalCost))}</code></div>
      <a class="lx-pop-link" href="#observability/spend" onclick="closeChatTelePop()">${zh ? "查看花费明细" : "Inspect Spend"} &rarr;</a>
    `;
  }

  // key === "context"
  const accTag = m.accounting === "counted" ? (zh ? "已计数 · Token" : "Counted · tok")
    : (m.accounting === "estimated" ? (zh ? "估算 · 字符" : "Estimated · chars") : (zh ? "待对话" : "Idle"));
  const totalLayers = m.ctxLayers.reduce((s, p) => s + p.value, 0);
  const barHtml = m.ctxLayers.length
    ? `<div class="lx-ctx-bar" role="img" aria-label="${zh ? "上下文分层" : "context layers"}">${m.ctxLayers.map(p =>
        `<i class="${p.cls}" style="width:${(p.value / totalLayers * 100).toFixed(2)}%"></i>`).join("")}</div>
       <div class="lx-pop-layers">${m.ctxLayers.map(p =>
        `<div class="lx-pop-kv"><span><i class="lx-cv-sw ${p.cls}"></i>${esc(p.label)}</span><code>${_palInt(p.value)}</code></div>`).join("")}</div>`
    : `<div class="lx-ctx-bar lx-ctx-bar-empty" role="img" aria-label="${zh ? "未报告上下文分层" : "context layers not reported"}"></div>
       <div class="lx-pop-empty">${zh ? "发送消息后展示上下文分层占比" : "Context layer breakdown appears after a turn"}</div>`;
  const trimHtml = m.trimmed.length
    ? `<div class="lx-pop-kv"><span>${zh ? "上下文裁剪" : "Trimmed"}</span><code>${m.trimmed.length} ${zh ? "次" : "events"}</code></div>`
    : "";

  return `
    <div class="lx-pop-head">
      <span>${zh ? "上下文用量" : "Context Usage"}</span>
      <code>${esc(accTag)}</code>
    </div>
    <div class="lx-pop-kv"><span>${zh ? "消息条数" : "Messages"}</span><code>${m.ctxMsgs != null ? _palInt(m.ctxMsgs) : "—"}</code></div>
    <div class="lx-pop-kv"><span>${zh ? "输入 Token" : "Input tokens"}</span><code>${m.countedIn != null ? _palInt(m.countedIn) : "—"}</code></div>
    <div class="lx-pop-kv"><span>${zh ? "字符长度" : "Measured chars"}</span><code>${m.ctxChars != null ? _palInt(m.ctxChars) : "—"}</code></div>
    ${trimHtml}
    ${barHtml}
    <a class="lx-pop-link" href="#observability" onclick="closeChatTelePop()">${zh ? "查看上下文分布" : "Open Context Breakdown"} &rarr;</a>
  `;
}

function _positionChatTelePop(pop, trigger) {
  if (!pop || !trigger || typeof trigger.getBoundingClientRect !== "function") return;
  const r = trigger.getBoundingClientRect();
  const gap = 8;
  const margin = 12;
  const vw = typeof innerWidth === "number" ? innerWidth : 1200;
  const vh = typeof innerHeight === "number" ? innerHeight : 800;
  const pw = pop.offsetWidth || 300;
  const ph = pop.offsetHeight || 220;
  const maxH = Math.max(140, r.top - gap - margin);
  if (ph > maxH) {
    pop.style.maxHeight = maxH + "px";
    pop.style.overflowY = "auto";
  }
  const actualH = Math.min(ph, maxH);
  const top = Math.max(margin, r.top - gap - actualH);
  const centeredLeft = r.left + (r.width / 2) - (pw / 2);
  const left = Math.max(margin, Math.min(centeredLeft, vw - pw - margin));
  pop.style.top = top + "px";
  pop.style.left = left + "px";
}

function closeChatTelePop() {
  _chatTeleOpen = null;
  _chatTeleTrigger = null;
  if (typeof document === "undefined" || !document) return;
  const pop = document.getElementById("lx-tele-popover");
  if (pop) pop.remove();
  document.removeEventListener("click", _chatTeleOutside);
  document.removeEventListener("keydown", _chatTeleKey);
  const bar = document.getElementById("lx-chat-telemetry");
  if (bar && typeof bar.querySelectorAll === "function") {
    bar.querySelectorAll(".lx-ct-pill").forEach(btn => {
      btn.classList.remove("open");
      btn.setAttribute("aria-expanded", "false");
    });
  }
}

function _chatTeleOutside(e) {
  const pop = document.getElementById("lx-tele-popover");
  if (pop && !pop.contains(e.target) && !(_chatTeleTrigger && _chatTeleTrigger.contains(e.target))) {
    closeChatTelePop();
  }
}

function _chatTeleKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeChatTelePop();
  }
}

function toggleChatTelePop(key, ev) {
  if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
  if (typeof closeMenu === "function") closeMenu();
  if (_chatTeleOpen === key) {
    closeChatTelePop();
    return;
  }
  closeChatTelePop();
  if (typeof document === "undefined" || !document || !document.body) return;
  const trigger = (ev && ev.currentTarget) || document.querySelector(`.lx-ct-pill[data-tele="${key}"]`);
  if (!trigger) return;
  _chatTeleOpen = key;
  _chatTeleTrigger = trigger;
  trigger.classList.add("open");
  trigger.setAttribute("aria-expanded", "true");

  const pop = document.createElement("div");
  pop.id = "lx-tele-popover";
  pop.className = "lx-ct-popover";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", typeof langZh === "function" && langZh()
    ? ({ session: "会话统计", tokens: "Token 用量", context: "上下文用量" }[key] || key) : key);
  pop.innerHTML = _chatTelePopoverHtml(key, _computeChatTelemetry());
  document.body.appendChild(pop);
  _positionChatTelePop(pop, trigger);
  setTimeout(() => document.addEventListener("click", _chatTeleOutside), 0);
  document.addEventListener("keydown", _chatTeleKey);
}

function updateChatTelemetry() {
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
  syncChatHeaderTitle();
  const bar = document.getElementById("lx-chat-telemetry");
  if (!bar) return;
  const zh = _isZh();
  const m = _computeChatTelemetry();

  const tpsText = m.tps != null ? `${m.tps.toFixed(1)} ${zh ? "tok/s" : "t/s"}` : "—";
  const sessVal = zh
    ? `${m.turnsCount} 轮 · ${m.stepsCount} 步 · ${tpsText}`
    : `${m.turnsCount} turns · ${m.stepsCount} steps · ${tpsText}`;

  const tokText = m.totalTok != null ? _palNum(m.totalTok) : "—";
  const cacheText = m.cacheHitPct != null ? `${m.cacheHitPct}%` : "—";
  const tokVal = zh
    ? `${tokText} · 缓存 ${cacheText}`
    : `${tokText} · cache ${cacheText}`;

  const ctxVal = m.countedIn != null
    ? `${_palNum(m.countedIn)} ${zh ? "Token" : "tok"}`
    : (m.ctxChars != null ? `${_palNum(m.ctxChars)} ${zh ? "字符" : "chars"}` : "—");

  const html = `
    <button type="button" class="lx-ct-pill${m.active ? " is-live" : ""}${_chatTeleOpen === "session" ? " open" : ""}" data-tele="session" aria-expanded="${_chatTeleOpen === "session" ? "true" : "false"}" onclick="toggleChatTelePop('session', event)">
      <span class="lx-ct-dot${m.active ? " live" : (m.error ? " err" : "")}" aria-hidden="true"></span>
      <span class="lx-ct-lbl">${zh ? "会话" : "Session"}</span>
      <code class="lx-ct-val">${esc(sessVal)}</code>
    </button>
    <button type="button" class="lx-ct-pill${_chatTeleOpen === "tokens" ? " open" : ""}" data-tele="tokens" aria-expanded="${_chatTeleOpen === "tokens" ? "true" : "false"}" onclick="toggleChatTelePop('tokens', event)">
      <span class="lx-ct-lbl">${zh ? "Token" : "Tokens"}</span>
      <code class="lx-ct-val">${esc(tokVal)}</code>
    </button>
    <button type="button" class="lx-ct-pill${_chatTeleOpen === "context" ? " open" : ""}" data-tele="context" aria-expanded="${_chatTeleOpen === "context" ? "true" : "false"}" onclick="toggleChatTelePop('context', event)">
      <span class="lx-ct-lbl">${zh ? "上下文" : "Context"}</span>
      <code class="lx-ct-val">${esc(ctxVal)}</code>
    </button>
  `;

  if (_chatTeleCache.el !== bar || _chatTeleCache.html !== html) {
    bar.innerHTML = html;
    _chatTeleCache = { el: bar, html };
  }

  if (_chatTeleOpen) {
    const pop = document.getElementById("lx-tele-popover");
    if (pop) {
      pop.innerHTML = _chatTelePopoverHtml(_chatTeleOpen, m);
      const trigger = bar.querySelector(`.lx-ct-pill[data-tele="${_chatTeleOpen}"]`);
      if (trigger) {
        _chatTeleTrigger = trigger;
        _positionChatTelePop(pop, trigger);
      }
    }
  }
}

// ── Empty-State Quick-Start Prompts ─────────────────────────────────────────
function renderChatWelcome() {
  const log = document.getElementById("docklog");
  if (!log) return;
  const chat = (typeof CHAT !== "undefined" && Array.isArray(CHAT)) ? CHAT : [];
  const inChat = typeof document !== "undefined" && document && document.body
    && document.body.classList && document.body.classList.contains("mode-chat");
  const existing = typeof log.querySelector === "function" ? log.querySelector(".lx-welcome") : null;
  // A welcome card left behind outside chat mode or in a non-empty thread is
  // stale. Remove it before deciding whether to create a fresh one.
  if (!inChat || chat.length > 0) {
    if (existing) existing.remove();
    return;
  }
  if (existing) return;

  const zh = _isZh();
  const starters = zh ? [
    ["梳理今天的待办与日程", "帮我查看今天的日程和待办事项，整理出一个清晰的优先级清单。"],
    ["检索我的近期记忆", "你目前记住了关于我哪些重要的偏好和项目信息？"],
    ["总结当前系统状态", "简明扼要地总结一下你当前启用的模型、可用工具和连接状态。"],
    ["起草一份分阶段方案", "我想为一个桌面端工具做体验升级，帮我列一份分阶段实施与验收清单。"],
  ] : [
    ["Plan today's schedule", "Check my schedule for today and organize a clear priority list."],
    ["Review saved memory", "What key preferences and project facts do you currently remember about me?"],
    ["Summarize system status", "Briefly summarize the currently active model, available tools, and connections."],
    ["Draft a phased plan", "Help me draft a phased implementation and verification checklist for a desktop UI upgrade."],
  ];
  const div = document.createElement("div");
  div.className = "lx-welcome";
  div.innerHTML = `
    <h2>${zh ? "今天想做什么？" : "How can I help today?"}</h2>
    <p class="lx-welcome-hint">${zh ? "按 Ctrl+K 打开命令面板" : "Press Ctrl+K for commands"}</p>
    <div class="lx-starters">
      ${starters.map(([title, prompt]) =>
        `<button type="button" class="lx-starter" onclick="useStarterPrompt(this)" data-prompt="${esc(prompt)}">${esc(title)}</button>`
      ).join("")}
    </div>
  `;
  log.appendChild(div);
}

function useStarterPrompt(btn) {
  const input = document.getElementById("dmsg");
  if (!input || !btn) return;
  input.value = btn.getAttribute("data-prompt") || "";
  if (typeof autogrow === "function") autogrow(input);
  input.focus();
}

// ── Command Palette (Ctrl+K) ────────────────────────────────────────────────
function _buildPaletteItems() {
  const zh = _isZh();
  const items = [];
  const add = (group, label, sub, run, keys, rawLabel, rawSub) => {
    items.push({ group, label, sub: sub || "", run,
      search: (label + " " + (sub || "") + " " + (keys || "")).toLowerCase(),
      rawLabel: !!rawLabel, rawSub: !!rawSub });
  };

  const gAct = zh ? "快捷操作" : "Quick actions";
  add(gAct, zh ? "新建对话" : "New chat", "", () => { startWorkspaceChat(); }, "new chat reset");
  add(gAct, zh ? "打开设置中心" : "Open Settings", "", () => { if (typeof openSettingsModal === "function") openSettingsModal("general"); }, "settings preferences theme language models");
  add(gAct, zh ? "新建工作区文件夹" : "New workspace folder", "", createWorkspaceFolder, "workspace folder create");
  add(gAct, zh ? "切换明暗主题" : "Cycle theme (system / light / dark)", "", () => { if (typeof cycleTheme === "function") cycleTheme(); }, "theme dark light mode");
  add(gAct, zh ? "切换界面语言" : "Toggle language (EN / 中文)", "", () => { if (typeof toggleLang === "function") toggleLang(); }, "language chinese english i18n");

  const gNav = zh ? "前往视图" : "Navigate";
  add(gNav, zh ? "对话" : "Chat", "#chat", () => { location.hash = "#chat"; }, "chat talk home");
  add(gNav, zh ? "工具与技能" : "Tools & Skills", "#tools", () => { location.hash = "#tools"; }, "tools skills mcp plugins");
  add(gNav, zh ? "MCP 与电脑操作" : "MCP & computer use", "#tools/mcp", () => { location.hash = "#tools/mcp"; }, "mcp computer use windows playwright automation desktop control");
  add(gNav, zh ? "定时任务" : "Schedule", "#tools/schedule", () => { location.hash = "#tools/schedule"; }, "schedule tasks automation cron recurring");
  add(gNav, zh ? "记忆" : "Memory", "#memory", () => { location.hash = "#memory"; }, "memory facts soul");
  add(gNav, zh ? "可观测性 · 运行链路与上下文" : "Observability · Live Architecture & Context", "#observability", () => { location.hash = "#observability"; }, "observability overview arch diagram runflow turns trace treemap");
  add(gNav, zh ? "工作流图" : "Graph Workflows (modal)", "#graph", () => { location.hash = "#graph"; }, "graph workflows topology");
  add(gNav, zh ? "评测与竞技场" : "Evals & Arena", "#evals", () => { location.hash = "#evals"; }, "evals compare arena race judgment");
  add(gNav, zh ? "设置 · 模型与运行行为" : "Settings · Models & Behaviour", "", () => { if (typeof openSettingsModal === "function") openSettingsModal("general"); else location.hash = "#settings"; }, "settings models behaviour connections database");

  if (typeof D !== "undefined" && D && D.settings) {
    const st = D.settings;
    const disabled = st.disabled_providers || [];
    const providers = Array.isArray(D.providers) ? D.providers : [];
    const pinned = (st.pinned || []).filter(p => p && !disabled.includes(p.provider));
    const gMod = zh ? "切换模型" : "Switch model";
    pinned.slice(0, 8).forEach(p => {
      // Only really usable models belong in the palette. Pins outlive keys
      // and provider toggles; a dead pin here would fail on Enter.
      const card = providers.find(c => c && c.key === p.provider);
      if (typeof providerCardStatus === "function") {
        if (!card || providerCardStatus(card, st) !== "enabled") return;
      }
      const active = p.provider === st.provider && p.model === st.model;
      add(gMod, p.model, active ? (zh ? "当前" : "active") : p.provider, () => {
        if (typeof switchTo === "function") switchTo(p.provider, p.model);
      }, `model provider ${p.provider} ${p.model}`, true, !active);
    });
  }

  if (typeof D !== "undefined" && D && Array.isArray(D.sessions)) {
    const gSes = zh ? "最近会话" : "Recent threads";
    D.sessions.slice(0, 6).forEach(s => {
      add(gSes, s.title || s.id, s.id === SESSION ? (zh ? "当前" : "open") : "", () => {
        openWorkspaceThread(s.id);
      }, `session history thread ${s.title || ""} ${s.id}`, true);
    });
  }

  return items;
}

function _renderPalette() {
  const list = document.getElementById("lx-pal-list");
  const input = document.getElementById("lx-pal-input");
  if (!list) return;
  const zh = _isZh();
  if (!_palItems.length) {
    list.innerHTML = `<div class="lx-pal-empty">${zh ? "没有匹配的命令" : "No matching commands"}</div>`;
    if (input) input.setAttribute("aria-activedescendant", "");
    return;
  }
  let html = "";
  let lastGroup = "";
  _palItems.forEach((it, idx) => {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      html += `<div class="lx-pal-group" role="presentation">${esc(it.group)}</div>`;
    }
    html += `<button type="button" role="option" id="lx-pal-opt-${idx}" aria-selected="${idx === _palIdx ? "true" : "false"}" class="lx-pal-item${idx === _palIdx ? " active" : ""}" data-idx="${idx}" onclick="execPaletteItem(${idx})">
      <span${it.rawLabel ? " data-i18n-skip" : ""}>${esc(it.label)}</span>
      ${it.sub ? `<span class="lx-pal-item-sub"${it.rawSub ? " data-i18n-skip" : ""}>${esc(it.sub)}</span>` : ""}
    </button>`;
  });
  list.innerHTML = html;
  list.setAttribute("role", "listbox");
  const active = list.querySelector(".lx-pal-item.active");
  if (active) {
    active.scrollIntoView({ block: "nearest" });
    if (input) input.setAttribute("aria-activedescendant", active.id || "");
  }
}

function _paletteFocusables() {
  const el = document.getElementById("lx-palette");
  if (!el || typeof el.querySelectorAll !== "function") return [];
  return Array.from(el.querySelectorAll("input, button, [href], [tabindex]:not([tabindex='-1'])"))
    .filter(n => !n.disabled && !n.hidden);
}

function openPalette() {
  const el = document.getElementById("lx-palette");
  const input = document.getElementById("lx-pal-input");
  if (!el || !input) return;
  // A native modal dialog lives in the top layer; a palette opened underneath
  // it can never receive focus and would consume the first Escape.
  if (typeof document.querySelector === "function" && document.querySelector("dialog[open]")) return;
  if (typeof closeMenu === "function") closeMenu();
  _palPrevFocus = document.activeElement;
  _palOpen = true;
  el.classList.add("open");
  el.setAttribute("aria-hidden", "false");
  el.removeAttribute("inert");
  input.value = "";
  _palIdx = 0;
  _palItems = _buildPaletteItems();
  _renderPalette();
  setTimeout(() => { if (_palOpen) input.focus(); }, 10);
}

function closePalette() {
  const el = document.getElementById("lx-palette");
  if (!el) return;
  const wasOpen = _palOpen;
  _palOpen = false;
  el.classList.remove("open");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("inert", "");
  if (wasOpen && _palPrevFocus && typeof _palPrevFocus.focus === "function") {
    try { _palPrevFocus.focus(); } catch (e) { /* element removed */ }
  }
  _palPrevFocus = null;
}

function togglePalette() {
  if (_palOpen) closePalette();
  else openPalette();
}

function execPaletteItem(idx) {
  const it = _palItems[idx];
  closePalette();
  if (it && typeof it.run === "function") it.run();
}

function wirePalette() {
  const input = document.getElementById("lx-pal-input");
  const backdrop = document.getElementById("lx-palette");
  if (backdrop) {
    backdrop.setAttribute("inert", "");
    backdrop.addEventListener("mousedown", e => {
      if (e.target === backdrop) closePalette();
    });
  }
  if (input) {
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      const all = _buildPaletteItems();
      _palItems = q ? all.filter(it => it.search.includes(q)) : all;
      _palIdx = 0;
      _renderPalette();
    });
    input.addEventListener("keydown", e => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (_palItems.length) { _palIdx = (_palIdx + 1) % _palItems.length; _renderPalette(); }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (_palItems.length) { _palIdx = (_palIdx - 1 + _palItems.length) % _palItems.length; _renderPalette(); }
      } else if (e.key === "Enter") {
        e.preventDefault();
        execPaletteItem(_palIdx);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      }
    });
  }
  document.addEventListener("keydown", e => {
    const mod = e.ctrlKey || e.metaKey;
    const key = String(e.key || "").toLowerCase();
    if (mod && key === "k" && !e.altKey) {
      // Leave the browser's own shortcuts alone while an IME is composing.
      if (e.isComposing) return;
      e.preventDefault();
      togglePalette();
    } else if (e.key === "Escape" && _palOpen) {
      e.preventDefault();
      closePalette();
    } else if (e.key === "Tab" && _palOpen) {
      const f = _paletteFocusables();
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !backdrop.contains(document.activeElement))) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !backdrop.contains(document.activeElement))) {
        e.preventDefault(); first.focus();
      } else if (!backdrop.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
      }
    }
  });
  updateChatTelemetry();
}
