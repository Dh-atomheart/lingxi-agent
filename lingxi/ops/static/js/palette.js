// lingxi dashboard — workspaces, Live Inspector, chat welcome and Ctrl+K palette.
// Classic <script>, shared global scope (no build step, no modules).

let _palOpen = false;
let _palIdx = 0;
let _palItems = [];
let _palPrevFocus = null;
let _wsCollapsed = {};
let _wsExpanded = {};
let _teleCache = { el: null, html: "" };
let _inspCache = { el: null, html: "" };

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
            return `<button type="button" class="lx-ws-thread${on ? " on" : ""}" data-ws-action="open" data-ws-id="${esc(s.id)}" title="${esc(title)}">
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
    <span>${zh ? "全部历史消息" : "All messages"}</span>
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
    uiMenuItem(esc(_homeFolderName()), {
      sub: zh ? "默认" : "default",
      on: store.active === "default",
      onclick: pick("default"),
    }),
    ...store.folders.map(f => uiMenuItem(esc(f.name), {
      on: store.active === f.id,
      onclick: pick(f.id),
    })),
    uiMenuSep(),
    uiMenuItem(zh ? "+ 新建工作区文件夹…" : "+ New workspace folder…", {
      onclick: "closeMenu();createWorkspaceFolder()",
    }),
  ];
  openMenu(ev.currentTarget, uiMenuLabel(zh ? "切换或归类工作区" : "Workspace folder") + items.join(""));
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
        return uiMenuItem(esc(name || "skill"), {
          onclick: `insertComposerPrefix(${_jsq(name)})`,
        });
      }).join("")
    : `<div class="menu-empty">${zh ? "暂未安装技能" : "No skills installed"}</div>`;

  const actions = uiMenuSep()
    + uiMenuLabel(zh ? "快捷动作" : "Quick actions")
    + uiMenuItem(zh ? "打开命令面板" : "Open command palette", { sub: "Ctrl+K", onclick: "closeMenu();openPalette()" })
    + uiMenuItem(zh ? "管理工具与连接…" : "Manage tools & connections…", { onclick: "closeMenu();location.hash='#tools'" });

  openMenu(ev.currentTarget, uiMenuLabel(zh ? "调用技能" : "Skills") + skillItems + actions, { width: "300px" });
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
    match: ["observability", "overview", "gateway", "loop", "graph"],
    items: [
      { view: "observability", href: "#observability", en: "Observability", zh: "运行与观测" },
      { view: "overview", href: "#overview", en: "Overview", zh: "系统概览" },
      { view: "gateway", href: "#gateway", en: "Gateway", zh: "入口网关" },
      { view: "loop", href: "#loop", en: "Loop", zh: "主循环" },
      { view: "graph", href: "#graph", en: "Graph", zh: "工作流图" },
    ],
  },
  {
    match: ["evals", "compare", "judgment"],
    items: [
      { view: "evals", href: "#evals", en: "Evals", zh: "评测总览" },
      { view: "compare", sub: "models", href: "#compare/models", en: "Model race", zh: "模型竞赛" },
      { view: "compare", sub: "memory", href: "#compare/memory", en: "Memory race", zh: "记忆竞赛" },
      { view: "judgment", href: "#judgment", en: "Judgment race", zh: "判断竞赛" },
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
  if (crumb) crumb.textContent = wsMeta.name;
  const chipName = document.getElementById("lx-ws-chip-name");
  if (chipName) chipName.textContent = wsMeta.name;

  const el = document.getElementById("lx-chat-title");
  if (!el) return;
  if (typeof liveView !== "undefined" && liveView === "__all__") {
    el.textContent = zh ? "全部消息记录" : "All messages";
    return;
  }
  const sessions = (typeof D !== "undefined" && D && Array.isArray(D.sessions)) ? D.sessions : [];
  const sid = typeof SESSION !== "undefined" ? SESSION : "";
  const cur = sessions.find(s => s.id === sid);
  el.textContent = (cur && cur.title) ? cur.title : (zh ? "新对话" : "Chat");
}

// ── Live Inspector ──────────────────────────────────────────────────────────
// The documented chat-first layout keeps a 320px right rail. It prefers the
// last LLM call's measured context (a provisional llm_start already carries
// one); unknown values stay em-dashes instead of invented zeroes.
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
  const defs = [
    ["system", "system", "lx-seg-sys"],
    ["tools", "tools", "lx-seg-tools"],
    ["memory", "memory", "lx-seg-mem"],
    ["results", "results", "lx-seg-res"],
    ["chat", "chat", "lx-seg-chat"],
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

function _palInspectorHtml(rf) {
  const zh = _isZh();
  const st = (typeof D !== "undefined" && D && D.settings) || {};
  const facts = (typeof D !== "undefined" && D && Array.isArray(D.facts)) ? D.facts : [];
  const episodes = (typeof D !== "undefined" && D && Array.isArray(D.episodes)) ? D.episodes : [];
  const stage = _palStage(rf);
  const stageLabels = {
    idle: zh ? "空闲" : "Idle", gate: zh ? "闸门" : "Gate", gateway: zh ? "网关" : "Gateway",
    llm: zh ? "模型" : "LLM", tool: zh ? "工具" : "Tools", done: zh ? "完成" : "Done", error: zh ? "出错" : "Error",
  };
  const active = !!(rf && rf.active);
  const inFlight = rf && rf.inFlight;
  let flightText = "";
  if (inFlight && inFlight.kind === "llm") flightText = `LLM #${Number(inFlight.iteration) || 1} in flight`;
  else if (inFlight && inFlight.kind === "tool") flightText = `tool ${String(inFlight.tool || "tool")} #${Number(inFlight.iteration) || 0}`;
  else if (active) flightText = zh ? "等待首次调用" : "Starting…";

  const model = (rf && rf.model) || st.model || st.provider || "—";
  const runId = (rf && rf.run_id) ? String(rf.run_id) : "—";
  const llms = (rf && Array.isArray(rf.llms)) ? rf.llms : [];
  const last = llms.length ? llms[llms.length - 1] : null;
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const trimmed = (rf && Array.isArray(rf.trimmed)) ? rf.trimmed : [];

  let lastText = zh ? "暂无回合上下文" : "No turn context yet";
  if (last) {
    const bits = [];
    if (last.context_messages != null && Number.isFinite(Number(last.context_messages))) {
      bits.push(`${Number(last.context_messages)} ${zh ? "条消息" : "messages"}`);
    }
    if (last.context_chars != null && Number.isFinite(Number(last.context_chars))) {
      bits.push(`${_palInt(last.context_chars)} ${zh ? "字符" : "chars"}`);
    }
    lastText = bits.length ? bits.join(" · ") : (zh ? "未上报上下文" : "No context reported");
  }

  let accounting = null;
  if (last && last.accounting === "estimated") accounting = zh ? "估算 · 字符" : "Estimated · chars";
  else if (last && last.accounting === "counted") accounting = zh ? "已计数 · tok" : "Counted · tok";

  const parts = _palLayers(last && last.context_layers);
  const total = parts.reduce((s, p) => s + p.value, 0);
  const bar = parts.length
    ? `<div class="lx-ctx-bar" role="img" aria-label="context layers">${parts.map(p =>
        `<i class="${p.cls}" style="width:${(p.value / total * 100).toFixed(2)}%"></i>`).join("")}</div>
       <div class="meta">${parts.map(p => `${esc(p.label)} ${_palNum(p.value)}`).join(" · ")}</div>`
    : `<div class="lx-ctx-bar lx-ctx-bar-empty" role="img" aria-label="context layers not reported"></div>
       <div class="meta">${zh ? "未上报上下文分层" : "Context layer split not reported"}</div>`;

  const toolRows = tools.length
    ? tools.slice(-6).reverse().map(t => {
        const hasDur = t && t.duration_ms != null && Number.isFinite(Number(t.duration_ms));
        const hasMs = t && t.ms != null && Number.isFinite(Number(t.ms));
        const dur = hasDur ? `${Number(t.duration_ms)}ms` : (hasMs ? `${Number(t.ms)}ms` : "—");
        return `<div class="lx-pop-kv"><span>${esc(t && t.tool || "tool")}</span><code>${esc(dur)}</code></div>`;
      }).join("")
    : `<div class="lx-insp-empty">${zh ? "尚未调用工具" : "No tools called yet"}</div>`;

  const trimRows = trimmed.length
    ? `<div class="lx-insp-section">
         <div class="lx-insp-sec-head"><span>${zh ? "上下文裁剪" : "Trimmed"}</span><code>${trimmed.length}</code></div>
         <div class="lx-insp-note">${esc(trimmed.slice(-3).reverse().map(t => `${t.reason || "trim"} -${_palNum(Math.max(0, (Number(t.before_chars) || 0) - (Number(t.after_chars) || 0)))}`).join(" · "))}</div>
       </div>`
    : "";

  return `
    <div class="lx-insp-top">
      <i class="lx-insp-dot${active ? " live" : (rf && rf.error ? " err" : "")}"></i>
      <span>Run flow</span>
      <span class="lx-insp-state">${esc(stageLabels[stage] || stage)}</span>
    </div>
    ${flightText ? `<div class="lx-insp-sub">${esc(flightText)}</div>` : ""}
    <div class="lx-insp-kv"><span>Stage</span><code>${esc(stageLabels[stage] || stage)}</code></div>
    <div class="lx-insp-kv"><span>Run</span><code>${esc(runId)}</code></div>
    <div class="lx-insp-kv"><span>Model</span><code>${esc(model)}</code></div>
    <div class="lx-insp-section">
      <div class="lx-insp-sec-head"><span>${zh ? "上下文" : "Context"}</span>${accounting ? `<span class="lx-insp-pill">${esc(accounting)}</span>` : ""}</div>
      <div class="lx-insp-kv"><span>Last call</span>
        <code>${esc(lastText)}</code>
      </div>
      <div class="lx-insp-kv"><span>chars</span><code>${esc(last && last.context_chars != null ? _palInt(last.context_chars) : "—")}</code></div>
      ${bar}
    </div>
    <div class="lx-insp-section">
      <div class="lx-insp-sec-head"><span>${zh ? "工具" : "Tools"}</span><code>${tools.length}</code></div>
      ${toolRows}
    </div>
    <div class="lx-insp-section">
      <div class="lx-insp-sec-head"><span>${zh ? "记忆" : "Memory"}</span><code>${facts.length + episodes.length}</code></div>
    </div>
    ${trimRows}
    <a class="lx-insp-link" href="#observability">${zh ? "打开运行与观测" : "Open Observability"} &rarr;</a>
  `;
}

function updateInspector() {
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
  const body = document.getElementById("lx-inspector-body");
  if (!body) {
    // Older/embedded layouts may still carry the compact telemetry strip.
    if (typeof updateTelemetryStrip === "function") updateTelemetryStrip();
    return;
  }
  if (typeof D === "undefined" || !D) return;
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  const html = _palInspectorHtml(rf);
  const toggle = document.getElementById("lx-insp-toggle");
  if (toggle && document.body && document.body.classList) {
    toggle.setAttribute("aria-pressed", String(!document.body.classList.contains("inspector-closed")));
  }
  if (_inspCache.el === body && _inspCache.html === html) return;
  body.innerHTML = html;
  _inspCache = { el: body, html };
}

function applyInspectorPref() {
  if (typeof document === "undefined" || !document || !document.body) return;
  let closed = false;
  try { closed = localStorage.getItem("lxInspectorClosed") === "1"; } catch (e) { /* ignore */ }
  document.body.classList.toggle("inspector-closed", closed);
  updateInspector();
}

function toggleInspector() {
  if (typeof document === "undefined" || !document || !document.body) return;
  const cl = document.body.classList;
  if (!cl || !cl.contains("mode-chat")) return;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(max-width: 1080px)").matches) return;
  const closed = cl.toggle("inspector-closed");
  try { localStorage.setItem("lxInspectorClosed", closed ? "1" : "0"); } catch (e) { /* ignore */ }
  updateInspector();
}

// ── Compact telemetry strip (optional alternate surface) ────────────────────
function updateTelemetryStrip() {
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
  syncChatHeaderTitle();
  const strip = document.getElementById("lx-telemetry-strip");
  if (!strip || typeof D === "undefined" || !D) return;
  const zh = _isZh();
  const st = D.settings || {};
  const stats = D.stats || {};
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  const isLive = !!(rf && rf.active);
  const llms = (rf && Array.isArray(rf.llms)) ? rf.llms : [];
  const lastLl = llms.length ? llms[llms.length - 1] : null;
  const inflightCtx = (rf && rf.inFlight && rf.inFlight.context) ? rf.inFlight.context : null;
  const ctxChars = lastLl && lastLl.context_chars != null ? lastLl.context_chars
    : (inflightCtx && inflightCtx.chars != null ? inflightCtx.chars : null);
  const ctxMsgs = lastLl && lastLl.context_messages != null ? lastLl.context_messages
    : (inflightCtx && inflightCtx.messages != null ? inflightCtx.messages : null);
  const ctxLayers = (lastLl && lastLl.context_layers) || (inflightCtx && inflightCtx.layers) || null;
  const stage = _palStage(rf);
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const lastTools = tools.slice(-4).reverse();
  const runTag = (rf && rf.run_id) ? ` · ${String(rf.run_id).slice(0, 10)}` : "";
  const statusTxt = isLive ? ((zh ? "运行中" : "Live") + runTag)
    : (rf && rf.error ? (zh ? "出错" : "Error") : (zh ? "就绪" : "Ready"));

  const countedIn = lastLl && lastLl.in != null ? lastLl.in : null;
  const accountingTag = countedIn != null ? (zh ? "已计数 · tok" : "Counted · tok")
    : (ctxChars != null ? (zh ? "估算 · chars" : "Estimated · chars") : (zh ? "暂无" : "Idle"));
  const ctxShort = countedIn != null
    ? `${_palInt(countedIn)} tok`
    : (ctxChars != null ? `${_palInt(ctxChars)} chars` : (zh ? "待对话" : "No context"));
  const ttftShort = lastLl && lastLl.ttft_ms != null ? `TTFT ${lastLl.ttft_ms}ms` : "";
  const toolsShort = tools.length
    ? `${tools.length} ${zh ? "工具" : "tools"}`
    : (zh ? "0 工具" : "0 tools");
  const memCount = (D.facts || []).length + (D.episodes || []).length;
  const gateDecision = rf && rf.gate ? (rf.gate.decision || "—") : "—";

  const flowNodes = [
    { label: "Gateway", hot: isLive && (stage === "gateway" || stage === "gate") },
    { label: "LLM", hot: isLive && stage === "llm" },
    { label: "Tools", hot: isLive && stage === "tool" },
    { label: "Model", hot: stage === "done" },
  ];

  const parts = _palLayers(ctxLayers);
  let ctxBarHtml = `<div class="lx-ctx-bar-empty" role="img" aria-label="context bar"></div>`;
  let layerRows = "";
  if (parts.length) {
    const total = parts.reduce((s, p) => s + p.value, 0);
    ctxBarHtml = `<svg class="lx-ctx-bar-svg" viewBox="0 0 100 6" preserveAspectRatio="none" role="img" aria-label="context layers">${parts.map(p =>
      `<rect class="${p.cls}" x="${(parts.slice(0, parts.indexOf(p)).reduce((s, q) => s + q.value, 0) / total * 100).toFixed(2)}" y="0" width="${Math.max(0.5, p.value / total * 100).toFixed(2)}" height="6"></rect>`).join("")}</svg>`;
    layerRows = parts.map(p =>
      `<div class="lx-pop-kv"><span><i class="lx-cv-sw ${p.cls}"></i>${esc(p.label)}</span><code>${_palInt(p.value)} chars</code></div>`
    ).join("");
  }

  const toolsRows = lastTools.length
    ? lastTools.map(t => {
        const hasDur = t.duration_ms != null && Number.isFinite(Number(t.duration_ms));
        const hasMs = t.ms != null && Number.isFinite(Number(t.ms));
        const ms = hasDur ? Number(t.duration_ms) : (hasMs ? Number(t.ms) : null);
        return `<div class="lx-pop-kv"><span>${esc(t.tool || t.name || "tool")}</span><code>${ms != null ? ms + "ms" : "—"}</code></div>`;
      }).join("")
    : `<div class="lx-pop-kv"><span>${zh ? "本轮暂无工具调用" : "No tools called yet"}</span><code>—</code></div>`;

  const html = `
    <div class="lx-tele-left">
      <div class="lx-tele-item" tabindex="0">
        <span class="lx-tele-chip${isLive ? " is-live" : ""}">
          <span class="lx-tele-dot${isLive ? " live" : (rf && rf.error ? " err" : "")}"></span>
          <span>${esc(statusTxt)}</span>
        </span>
        <div class="lx-hover-card" role="tooltip">
          <div class="lx-pop-head"><span>${zh ? "实时运行链路" : "Live Run Flow"}</span><code>${esc((rf && rf.model) || st.model || "—")}</code></div>
          <div class="lx-flow-mini">
            ${flowNodes.map((n, i) => `${i ? '<span class="lx-flow-arrow">&rarr;</span>' : ""}<div class="lx-flow-node${n.hot ? " hot" : ""}">${esc(n.label)}</div>`).join("")}
          </div>
          <div class="lx-pop-kv lx-insp-kv-top"><span>${zh ? "首字耗时 (TTFT)" : "TTFT"}</span><code>${lastLl && lastLl.ttft_ms != null ? lastLl.ttft_ms + "ms" : "—"}</code></div>
          <div class="lx-pop-kv"><span>${zh ? "累计回合" : "Total turns"}</span><code>${stats.turns ?? 0}</code></div>
          <a class="lx-pop-link" href="#observability">${zh ? "打开完整运行观测 &rarr;" : "Open full observability &rarr;"}</a>
        </div>
      </div>

      <div class="lx-tele-item" tabindex="0">
        <span class="lx-tele-chip">
          <span class="lx-tele-k">${zh ? "上下文" : "Context"}</span>
          <code>${esc(ctxShort)}</code>
        </span>
        <div class="lx-hover-card" role="tooltip">
          <div class="lx-pop-head"><span>${zh ? "上下文占用" : "Context Breakdown"}</span><code>${esc(accountingTag)}</code></div>
          ${ctxBarHtml}
          <div class="lx-pop-kv lx-insp-kv-top"><span>${zh ? "消息数" : "Messages"}</span><code>${ctxMsgs != null ? ctxMsgs : "—"}</code></div>
          ${layerRows}
          <a class="lx-pop-link" href="#observability">${zh ? "查看瓦片 / 400格分布 &rarr;" : "Open Tiles / 400-cell view &rarr;"}</a>
        </div>
      </div>

      <div class="lx-tele-item" tabindex="0">
        <span class="lx-tele-chip">
          <span class="lx-tele-k">${zh ? "工具" : "Tools"}</span>
          <code>${esc(toolsShort)}${ttftShort ? " · " + esc(ttftShort) : ""}</code>
        </span>
        <div class="lx-hover-card" role="tooltip">
          <div class="lx-pop-head"><span>${zh ? "本轮工具调用" : "Recent Tool Calls"}</span><code>${tools.length}</code></div>
          ${toolsRows}
          <a class="lx-pop-link" href="#observability/tools">${zh ? "查看全部工具统计 &rarr;" : "Inspect tool stats &rarr;"}</a>
        </div>
      </div>

      <div class="lx-tele-item" tabindex="0">
        <span class="lx-tele-chip">
          <span class="lx-tele-k">${zh ? "记忆" : "Memory"}</span>
          <code>${memCount}</code>
        </span>
        <div class="lx-hover-card" role="tooltip">
          <div class="lx-pop-head"><span>${zh ? "记忆与检索闸门" : "Memory & Gate"}</span><code>${esc(gateDecision)}</code></div>
          <div class="lx-pop-kv"><span>${zh ? "语义事实" : "Facts"}</span><code>${(D.facts || []).length}</code></div>
          <div class="lx-pop-kv"><span>${zh ? "情景记忆" : "Episodes"}</span><code>${(D.episodes || []).length}</code></div>
          <a class="lx-pop-link" href="#memory">${zh ? "管理记忆库 &rarr;" : "Open Memory &rarr;"}</a>
        </div>
      </div>
    </div>

    <div class="lx-tele-right">
      <button type="button" class="lx-tele-cmd" onclick="openPalette()" title="Command palette">
        <span class="lx-kbd">Ctrl+K</span>
      </button>
    </div>
  `;
  if (_teleCache.el === strip && _teleCache.html === html) return;
  strip.innerHTML = html;
  _teleCache = { el: strip, html };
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
    <p class="lx-welcome-hint">${zh ? "按 Ctrl+K 打开命令" : "Press Ctrl+K for commands"}</p>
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
  const add = (group, label, sub, run, keys) => {
    items.push({ group, label, sub: sub || "", run, search: (label + " " + (sub || "") + " " + (keys || "")).toLowerCase() });
  };

  const gAct = zh ? "快捷操作" : "Quick actions";
  add(gAct, zh ? "新建对话" : "New chat", "", () => { startWorkspaceChat(); }, "new chat reset");
  add(gAct, zh ? "显示 / 隐藏实时透视" : "Toggle inspector", "Ctrl+I", () => { toggleInspector(); }, "inspector hide show panel context telemetry");
  add(gAct, zh ? "新建工作区文件夹" : "New workspace folder", "", createWorkspaceFolder, "workspace folder create");
  add(gAct, zh ? "切换明暗主题" : "Cycle theme (system / light / dark)", "", () => { if (typeof cycleTheme === "function") cycleTheme(); }, "theme dark light mode");
  add(gAct, zh ? "切换界面语言 (中 / EN)" : "Toggle language (EN / 中文)", "", () => { if (typeof toggleLang === "function") toggleLang(); }, "language chinese english i18n");

  const gNav = zh ? "前往视图" : "Navigate";
  add(gNav, zh ? "对话工作台" : "Chat", "#chat", () => { location.hash = "#chat"; }, "chat talk home");
  add(gNav, zh ? "工具与技能" : "Tools & Skills", "#tools", () => { location.hash = "#tools"; }, "tools skills mcp plugins");
  add(gNav, zh ? "MCP 与电脑操作" : "MCP & computer use", "#tools/mcp", () => { location.hash = "#tools/mcp"; }, "mcp computer use windows playwright automation desktop control");
  add(gNav, zh ? "定时任务" : "Schedule", "#tools/schedule", () => { location.hash = "#tools/schedule"; }, "schedule tasks automation cron recurring");
  add(gNav, zh ? "记忆库" : "Memory", "#memory", () => { location.hash = "#memory"; }, "memory facts soul");
  add(gNav, zh ? "运行与观测 · 实时链路与瓦片图" : "Observability · RunFlow & Context", "#observability", () => { location.hash = "#observability"; }, "observability runflow turns trace treemap");
  add(gNav, zh ? "系统概览（架构图）" : "Overview (Architecture)", "#overview", () => { location.hash = "#overview"; }, "overview arch diagram");
  add(gNav, zh ? "评测竞技场" : "Evals & Arena", "#evals", () => { location.hash = "#evals"; }, "evals compare arena race judgment");
  add(gNav, zh ? "设置 · 模型与运行行为" : "Settings · Models & Behaviour", "#settings", () => { location.hash = "#settings"; }, "settings models behaviour connections database");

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
      }, `model provider ${p.provider} ${p.model}`);
    });
  }

  if (typeof D !== "undefined" && D && Array.isArray(D.sessions)) {
    const gSes = zh ? "最近会话" : "Recent threads";
    D.sessions.slice(0, 6).forEach(s => {
      add(gSes, s.title || s.id, s.id === SESSION ? (zh ? "当前" : "open") : "", () => {
        openWorkspaceThread(s.id);
      }, `session history thread ${s.title || ""} ${s.id}`);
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
      <span>${esc(it.label)}</span>
      ${it.sub ? `<span class="lx-pal-item-sub">${esc(it.sub)}</span>` : ""}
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
    } else if (mod && key === "i" && !e.altKey && !e.shiftKey) {
      if (e.isComposing || _palOpen) return;
      if (typeof document.querySelector === "function" && document.querySelector("dialog[open]")) return;
      e.preventDefault();
      toggleInspector();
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
  updateInspector();
}
