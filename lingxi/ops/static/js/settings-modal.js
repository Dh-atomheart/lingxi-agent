// lingxi dashboard — Secondary Settings Modal (two-column: categories + cards).
// Classic <script>, shared global scope (no build step, no modules).

let _settingsModalTab = "general";

function _smZh() {
  return typeof langZh === "function" && langZh();
}

const SETTINGS_TABS = [
  {
    id: "general",
    en: "General",
    zh: "通用",
    descEn: "Appearance theme, interface language and chat display preferences.",
    descZh: "外观主题、界面语言与对话显示偏好。",
    icon: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  },
  {
    id: "models",
    en: "Models & Providers",
    zh: "模型与供应商",
    descEn: "Configure API keys, switch active models and manage pinned presets.",
    descZh: "管理模型供应商密钥、切换当前模型与置顶常用模型。",
    icon: '<path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/>',
  },
  {
    id: "behaviour",
    en: "Behaviour & Workflows",
    zh: "行为与工作流",
    descEn: "Control experimental delegation and automatic graph routing.",
    descZh: "控制实验性子代理工具与自动工作流路由开关。",
    icon: '<path d="M12 3v6m0 0l-4 4m4-4l4 4"/><circle cx="12" cy="3" r="1.5"/><circle cx="8" cy="17" r="2"/><circle cx="16" cy="17" r="2"/>',
  },
  {
    id: "data",
    en: "Environment & Data",
    zh: "环境与数据",
    descEn: "Local workspace storage, SQLite database inspection and file paths.",
    descZh: "本地工作区目录、SQLite 数据库状态与文件路径。",
    icon: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/>',
  },
];

function _settingsGeneralPane() {
  const zh = _smZh();
  const curTheme = typeof currentTheme === "function" ? currentTheme() : "system";
  const curLang = zh ? "zh" : "en";
  const teleOn = typeof localStorage !== "undefined" ? localStorage.getItem("lingxi_tele") !== "0" : true;
  const motionOn = _motionPrefOn();

  const themeChoices = [
    {
      id: "system",
      label: zh ? "跟随系统" : "System",
      sub: zh ? "自动适配操作系统外观" : "Match OS appearance",
      svg: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>',
    },
    {
      id: "light",
      label: zh ? "浅色" : "Light",
      sub: zh ? "清爽高亮桌面画布" : "Bright neutral canvas",
      svg: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    },
    {
      id: "dark",
      label: zh ? "深色" : "Dark",
      sub: zh ? "柔和低眩光深色界面" : "Low-glare dark canvas",
      svg: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
    },
  ];

  const themeCards = themeChoices.map(c => `
    <button type="button" class="lx-set-choice${curTheme === c.id ? " on" : ""}" data-theme-opt="${c.id}" onclick="selectSettingsTheme('${c.id}')" aria-pressed="${curTheme === c.id ? "true" : "false"}">
      <span class="lx-set-choice-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">${c.svg}</svg></span>
      <span class="lx-set-choice-title">${esc(c.label)}</span>
      <span class="lx-set-choice-sub">${esc(c.sub)}</span>
    </button>
  `).join("");

  const langChoices = [
    { id: "zh", label: "简体中文", sub: zh ? "默认语言" : "Chinese (Simplified)" },
    { id: "en", label: "English", sub: zh ? "切换为英文" : "English (Default)" },
  ].map(c => `
    <button type="button" class="lx-set-choice lx-set-choice-row${curLang === c.id ? " on" : ""}" data-lang-opt="${c.id}" onclick="selectSettingsLang('${c.id}')" aria-pressed="${curLang === c.id ? "true" : "false"}">
      <span class="lx-set-choice-title">${esc(c.label)}</span>
      <span class="lx-set-choice-sub">${esc(c.sub)}</span>
    </button>
  `).join("");

  return `
    <div class="lx-set-stack">
      ${uiCard(`
        <div class="lx-set-card-desc">${zh ? "选择桌面界面的明暗外观，更改会立即生效并持久化保存。" : "Choose how Lingxi looks on your desktop. Changes apply immediately."}</div>
        <div class="lx-set-choice-grid lx-set-choice-grid-3">${themeCards}</div>
      `, { title: zh ? "外观主题" : "Appearance" })}

      ${uiCard(`
        <div class="lx-set-card-desc">${zh ? "切换界面显示语言（切换后将重新加载当前界面以完整应用译文）。" : "Switch interface display language. The page reloads to apply cleanly."}</div>
        <div class="lx-set-choice-grid lx-set-choice-grid-2">${langChoices}</div>
      `, { title: zh ? "界面语言" : "Language" })}

      ${uiCard(`
        <div class="lx-set-toggle-row">
          <div class="lx-set-toggle-info">
            <div class="lx-set-toggle-name">${zh ? "每轮回复底部简报" : "Per-turn reply footer stats"}</div>
            <div class="lx-set-card-desc">${zh ? "在每条助手回复下方展示检索闸门、耗时、步数与工具调用简报。" : "Show retrieval gate decision, elapsed seconds, iterations and tool summary beneath each reply."}</div>
          </div>
          ${uiButton(teleOn ? (zh ? "已开启" : "On") : (zh ? "已关闭" : "Off"), {
            level: teleOn ? "primary" : "secondary",
            size: "sm",
            onclick: "toggleSettingsTele()",
            cls: "lx-set-switch-btn" + (teleOn ? " on" : ""),
            attrs: 'id="lx-set-tele-btn"',
          })}
        </div>
          `, { title: zh ? "对话显示" : "Chat Display" })}

      ${uiCard(`
        <div class="lx-set-toggle-row">
          <div class="lx-set-toggle-info">
            <div class="lx-set-toggle-name">${zh ? "减少动效" : "Reduce motion"}</div>
            <div class="lx-set-card-desc">${zh
              ? "暂停脉冲、补间与过渡动画，保留静态状态与实时数据；系统已开启「减弱动态效果」时同样生效。"
              : "Pause pulses, tweens and transitions while keeping static state and live data. The OS reduced-motion preference is also respected."}</div>
          </div>
          ${uiButton(motionOn ? (zh ? "已开启" : "On") : (zh ? "已关闭" : "Off"), {
            level: motionOn ? "primary" : "secondary",
            size: "sm",
            onclick: "toggleSettingsMotion()",
            cls: "lx-set-switch-btn" + (motionOn ? " on" : ""),
            attrs: 'id="lx-set-motion-btn" aria-pressed="' + (motionOn ? "true" : "false") + '"',
          })}
        </div>
      `, { title: zh ? "动效" : "Motion" })}
    </div>
  `;
}

function _settingsModelsPane() {
  if (typeof D === "undefined" || !D) {
    return uiCard(`<span class="empty">${_smZh() ? "正在加载模型配置…" : "Loading models…"}</span>`);
  }
  const pinned = (typeof yourModelsCard === "function" && D.settings)
    ? yourModelsCard(D.settings) : "";
  if (typeof modelsGrid === "function") {
    return `<div class="lx-set-models-wrap">${pinned}${modelsGrid(D)}</div>`;
  }
  const zh = _smZh();
  return pinned + uiCard(`<span class="empty">${zh ? "模型模块不可用。" : "Models module unavailable."}</span>`);
}

function _settingsBehaviourPane() {
  const zh = _smZh();
  const st = (typeof D !== "undefined" && D && D.settings) || {};
  return `
    <div class="lx-set-stack">
      ${uiCard(`
        <div class="lx-set-card-desc">${zh ? "启用后允许在对话中委派本地编程与子代理任务。" : "Opt in to local coding and sub-agent delegation inside chat."}</div>
        <label class="fld">${zh ? "子代理委派（实验性）" : "Sub-agent delegation"}
          <select id="set-experimental" onfocus="markEditing()">
            <option value="" ${!st.experimental ? "selected" : ""}>${zh ? "关闭（默认）" : "off"}</option>
            <option value="1" ${st.experimental ? "selected" : ""}>${zh ? "开启" : "on"}</option>
          </select>
        </label>
      `, { title: zh ? "实验性工具" : "Experimental tools" })}

      ${uiCard(`
        <div class="lx-set-card-desc">${zh
          ? "默认关闭。开启后，每条消息都会先经过分诊图：小模型并行分类并预载日程，简单问候走快速通道，复杂任务进入完整主循环。任何故障都会自动回退到普通主循环。"
          : "Off by default. When on, every message is triaged through a graph first: trivial messages take a fast path while real tasks run the full loop. Any failure fails open to the plain loop."}</div>
        <label class="fld">${zh ? "分诊优先路由" : "Triage-first turns"}
          <select id="set-graph-workflows" onfocus="markEditing()">
            <option value="" ${!st.graph_workflows ? "selected" : ""}>${zh ? "关闭 — 每轮运行经典主循环（默认）" : "off — every turn runs the classic loop (default)"}</option>
            <option value="1" ${st.graph_workflows ? "selected" : ""}>${zh ? "开启 — 由分诊工作流路由每条消息" : "on — triage graph routes each message"}</option>
          </select>
        </label>
        <div class="lx-set-actions-row">
          ${uiButton(zh ? "保存并生效" : "Save & switch", { level: "primary", onclick: "saveSettings()" })}
          <span class="meta" id="set-msg">${zh ? "进程内即时重建代理，无需重启" : "rebuilds the agent in-process — no restart"}</span>
        </div>
      `, { title: zh ? "工作流图路由" : "Graph workflows" })}
    </div>
  `;
}

function _settingsDataPane() {
  const zh = _smZh();
  const db = (typeof D !== "undefined" && D && D.db) || { tables: [], all_tables: [], size: 0, path: "" };
  const home = (typeof D !== "undefined" && D && D.home) || "";
  const kb = ((Number(db.size) || 0) / 1024).toFixed(1);
  const tables = Array.isArray(db.tables) ? db.tables : [];
  const tablePills = tables.length
    ? tables.map(tb => `
        <button type="button" class="lx-set-db-pill" onclick="openSettingsDatabaseView('${esc(tb.name)}')">
          <code>${esc(tb.name)}</code>
          <span>${Number(tb.count) || 0}</span>
        </button>
      `).join("")
    : `<span class="empty">${zh ? "暂无数据表" : "No tables yet"}</span>`;

  return `
    <div class="lx-set-stack">
      ${uiCard(`
        <div class="lx-set-kv"><span>${zh ? "工作区根目录" : "Home directory"}</span><code>${esc(home || "—")}</code></div>
        <div class="lx-set-kv"><span>${zh ? "数据库文件" : "SQLite database"}</span><code>${esc(db.path || "—")}</code></div>
        <div class="lx-set-kv"><span>${zh ? "磁盘占用" : "Disk size"}</span><code>${kb} KB · ${(db.all_tables || []).length} ${zh ? "张表（SQLite + FTS5）" : "tables (SQLite + FTS5)"}</code></div>
        <div class="lx-set-actions-row">
          ${typeof reveal === "function" ? reveal("state.db", zh ? "定位 state.db" : "Reveal state.db") : ""}
          ${typeof reveal === "function" ? reveal("", zh ? "打开 .lingxi 目录" : "Open data folder") : ""}
          ${uiButton(zh ? "打开完整数据库视图" : "Open Database view", { level: "secondary", size: "sm", onclick: "openSettingsDatabaseView('overview')" })}
        </div>
      `, { title: zh ? "本地数据与存储" : "Local Storage" })}

      ${uiCard(`
        <div class="lx-set-card-desc">${zh ? "点击任意数据表可直接跳转到数据库浏览器查看原始记录。" : "Click any table to inspect raw SQLite rows in the Database view."}</div>
        <div class="lx-set-db-grid">${tablePills}</div>
      `, { title: zh ? "数据表索引" : "Database Tables" })}
    </div>
  `;
}

function _renderSettingsModalHtml(tab) {
  const zh = _smZh();
  const active = SETTINGS_TABS.find(x => x.id === tab) || SETTINGS_TABS[0];
  let bodyHtml = "";
  if (active.id === "models") bodyHtml = _settingsModelsPane();
  else if (active.id === "behaviour") bodyHtml = _settingsBehaviourPane();
  else if (active.id === "data") bodyHtml = _settingsDataPane();
  else bodyHtml = _settingsGeneralPane();

  const navHtml = SETTINGS_TABS.map(it => `
    <button type="button" class="lx-set-nav-item${it.id === active.id ? " on" : ""}" data-settings-tab="${it.id}" onclick="switchSettingsTab('${it.id}')" aria-current="${it.id === active.id ? "page" : "false"}">
      <span class="lx-set-nav-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${it.icon}</svg></span>
      <span>${esc(zh ? it.zh : it.en)}</span>
    </button>
  `).join("");

  return `
    <div class="lx-set-shell">
      <aside class="lx-set-sidebar" aria-label="${zh ? "设置分类" : "Settings categories"}">
        <div class="lx-set-brand">${zh ? "设置中心" : "Settings"}</div>
        <nav class="lx-set-nav">${navHtml}</nav>
      </aside>
      <section class="lx-set-main">
        <header class="lx-set-head">
          <div class="lx-set-head-text">
            <h2 class="lx-set-title">${esc(zh ? active.zh : active.en)}</h2>
            <div class="lx-set-subtitle">${esc(zh ? active.descZh : active.descEn)}</div>
          </div>
          <button type="button" class="lx-set-close" onclick="closeSettingsModal()" aria-label="${zh ? "关闭设置" : "Close settings"}" title="${zh ? "关闭（Esc）" : "Close (Esc)"}">&times;</button>
        </header>
        <div class="lx-set-content">${bodyHtml}</div>
      </section>
    </div>
  `;
}

function openSettingsModal(tab) {
  if (typeof document === "undefined" || !document || !document.body) return;
  if (typeof closeMenu === "function") closeMenu();
  if (typeof closeChatTelePop === "function") closeChatTelePop();
  if (tab && SETTINGS_TABS.some(x => x.id === tab)) _settingsModalTab = tab;
  let d = document.getElementById("lx-settings-dialog");
  if (!d) {
    d = document.createElement("dialog");
    d.id = "lx-settings-dialog";
    d.className = "lx-settings-dialog";
    d.setAttribute("aria-label", _smZh() ? "设置中心" : "Settings");
    d.addEventListener("click", e => { if (e.target === d) closeSettingsModal(); });
    d.addEventListener("close", () => {
      if (typeof editing !== "undefined") editing = false;
      d.remove();
    });
    document.body.appendChild(d);
  }
  d.innerHTML = _renderSettingsModalHtml(_settingsModalTab);
  if (!d.open && typeof d.showModal === "function") d.showModal();
  if (typeof stampSlots === "function") stampSlots(d);
}

function closeSettingsModal() {
  if (typeof document === "undefined" || !document) return;
  const d = document.getElementById("lx-settings-dialog");
  if (!d) return;
  if (typeof d.close === "function" && d.open) d.close();
  else d.remove();
}

function switchSettingsTab(tab) {
  if (!SETTINGS_TABS.some(x => x.id === tab)) return;
  _settingsModalTab = tab;
  if (typeof editing !== "undefined") editing = false;
  const d = document.getElementById("lx-settings-dialog");
  if (d) {
    d.innerHTML = _renderSettingsModalHtml(_settingsModalTab);
    if (typeof stampSlots === "function") stampSlots(d);
  }
}

function refreshSettingsModalIfOpen() {
  if (typeof document === "undefined" || !document) return;
  const d = document.getElementById("lx-settings-dialog");
  if (!d || !d.open) return;
  if (typeof editing !== "undefined" && editing && _settingsModalTab === "behaviour") return;
  d.innerHTML = _renderSettingsModalHtml(_settingsModalTab);
  if (typeof stampSlots === "function") stampSlots(d);
}

function selectSettingsTheme(t) {
  if (typeof setTheme === "function") setTheme(t);
}

function syncSettingsThemeUI(t) {
  if (typeof document === "undefined" || !document) return;
  const d = document.getElementById("lx-settings-dialog");
  if (!d) return;
  d.querySelectorAll("[data-theme-opt]").forEach(btn => {
    const on = btn.getAttribute("data-theme-opt") === t;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

function selectSettingsLang(lang) {
  if (typeof setLang === "function") setLang(lang);
}

function toggleSettingsTele() {
  if (typeof toggleTele === "function") toggleTele();
  const btn = document.getElementById("lx-set-tele-btn");
  if (!btn) return;
  const zh = _smZh();
  const on = localStorage.getItem("lingxi_tele") !== "0";
  btn.textContent = on ? (zh ? "已开启" : "On") : (zh ? "已关闭" : "Off");
  btn.classList.toggle("on", on);
  btn.classList.toggle("btn-primary", on);
  btn.classList.toggle("btn-secondary", !on);
}

// Motion preference: stored as "reduce" | "full" in localStorage["lingxi-motion"].
// motion.js owns the live application (dataset.motion + OS media query); if the
// module is absent we still persist and set the attribute so CSS calm rules work.
function _motionPrefOn() {
  try {
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset.motion === "reduce") return true;
    return localStorage.getItem("lingxi-motion") === "reduce";
  } catch (e) { return false; }
}

function toggleSettingsMotion() {
  const next = !_motionPrefOn();
  if (typeof applyMotionPref === "function") applyMotionPref(next);
  else if (typeof setMotionPref === "function") setMotionPref(next);
  else {
    try {
      localStorage.setItem("lingxi-motion", next ? "reduce" : "full");
      if (typeof document !== "undefined" && document.documentElement) document.documentElement.dataset.motion = next ? "reduce" : "full";
    } catch (e) {}
  }
  const btn = document.getElementById("lx-set-motion-btn");
  if (!btn) return;
  const zh = _smZh();
  const on = _motionPrefOn();
  btn.textContent = on ? (zh ? "已开启" : "On") : (zh ? "已关闭" : "Off");
  btn.classList.toggle("on", on);
  btn.classList.toggle("btn-primary", on);
  btn.classList.toggle("btn-secondary", !on);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
}

function openSettingsDatabaseView(sub) {
  closeSettingsModal();
  location.hash = sub && sub !== "overview" ? `#database/${sub}` : "#database";
}
