// lingxi dashboard — subtab/db helpers, SQL console, Memory/Tools sub-views, VIEWS.
// Split out of app.js: classic <script>, shared global scope (no build
// step, no modules). Load order + rules: static/README.md.

// --- sub-tabs: keep long pages short by splitting them into hash-routed tabs
// (#memory/semantic, #database/facts). Each tab is a plain link, so it's
// bookmarkable and the architecture cards can deep-link straight to one.
function subtabBar(view, tabs, active){
  return uiTabs(tabs.map(([key,label,n]) =>
    ({label: esc(label), href: `#${view}/${key}`, on: key===active, count: n})));
}

// A raw SQLite table, scrollable, with the column names AS the sticky headers
// so the schema lines up over its data instead of floating above it.
function dbTable(t){
  const zh = typeof langZh === "function" && langZh();
  if (!t.sample.length) return uiCard(`<span class="empty">${zh ? "暂无数据" : "empty — no rows yet"}</span>`);
  const cols = t.columns.map(c => `${esc(c)}${
    t.types&&t.types[c]?`<small>${esc(t.types[c].toLowerCase())}</small>`:""}`);
  const rows = t.sample.map(r => t.columns.map(c =>
    `<span class="dbcell">${esc(String(r[c]??"").slice(0,120))}</span>`));
  return `<div class="scrolly">${uiTable(cols, rows)}</div>
    <div class="meta" style="margin-top:calc(var(--spacing) * 1.5)">${zh
      ? `显示 ${t.sample.length} / ${t.count} 行（最新在前）`
      : `showing ${t.sample.length} of ${t.count} row${t.count===1?"":"s"} (newest first)`}</div>`;
}
const DB_DESC = {
  calendar_events: "events the create_event tool wrote (the flagship task)",
  facts: "semantic memory — durable facts (Memory ▸ Semantic)",
  episodes: "episodic memory — dated summaries (Memory ▸ Episodic)",
  chat_log: "every message, tagged by session_id — consolidation reads from here",
};
const DB_DESC_ZH = {
  calendar_events: "create_event 工具写入的日程（招牌任务）",
  facts: "语义记忆 —— 持久事实（记忆 ▸ 语义）",
  episodes: "情景记忆 —— 带日期的小结（记忆 ▸ 情景）",
  chat_log: "每条消息，用 session_id 标记 —— 记忆整理从这里读",
};
function dbDesc(name, zh){
  return zh ? (DB_DESC_ZH[name] || DB_DESC[name] || "") : (DB_DESC[name] || "");
}
const QUERY_EXAMPLES = [
  "SELECT role, content FROM chat_log ORDER BY id DESC LIMIT 10",
  "SELECT subject, content FROM facts",
  "SELECT session_id, COUNT(*) FROM chat_log GROUP BY session_id",
];
function dbQueryView(){
  const zh = typeof langZh === "function" && langZh();
  return `<div class="meta" style="margin-bottom:var(--space-2)">${zh
    ? `基于 <code>state.db</code> 的只读 SQL 控制台（类似 Supabase SQL 编辑器，但范围更小）。只有 <code>SELECT</code> 会执行——文件以只读方式打开，这里的操作不会修改你的数据。`
    : `A read-only SQL console over <code>state.db</code>
      (the Supabase-editor idea, scoped down). Only <code>SELECT</code> runs — the file is opened read-only,
      so nothing here can change your data.`}</div>
    <textarea class="sqlbox" id="sqlbox" spellcheck="false" onfocus="markEditing()" oninput="markEditing()">${esc(QUERY_EXAMPLES[0])}</textarea>
    <div style="margin:var(--space-2) 0">${uiButton(zh ? "运行" : "Run", {level: "primary", onclick: "runQuery()"})}
      <span class="meta" style="margin-left:var(--space-3)">${zh ? "示例：" : "try:"} ${QUERY_EXAMPLES.map(q=>`<span class="qexample" onclick="qFill(this.textContent)">${esc(q)}</span>`).join(" &nbsp; ")}</span></div>
    <div id="qout"></div>`;
}

// --- read-only SQL console (item: "a simple query editor like Supabase")
function qFill(sql){ const b=document.getElementById("sqlbox"); if(b){ b.value=sql; runQuery(); } }
function queryMessage(message, zh){
  if (!zh || !message) return message || "";
  const s = String(message);
  if (s === "Type a SELECT query.") return "请输入一条 SELECT 查询。";
  if (s === "Only SELECT (or WITH … SELECT) queries are allowed.") return "只允许执行 SELECT（或 WITH … SELECT）查询。";
  if (s === "One statement at a time (no semicolons).") return "一次只能执行一条语句（不要使用分号）。";
  return s;
}
async function runQuery(){
  editing = true;   // keep the 5s refresh from wiping the query + results
  const zh = typeof langZh === "function" && langZh();
  const sql = (document.getElementById("sqlbox")||{}).value || "";
  const out = document.getElementById("qout");
  out.innerHTML = `<div class="meta">${zh ? "运行中…" : "running…"}</div>`;
  const r = await postJSON("/api/query", {sql});
  if (r.error){ out.innerHTML = uiCard(`<span class="empty" style="color:var(--bad)">${zh ? `查询失败：${esc(queryMessage(r.error, zh))}` : esc(r.error)}</span>`); return; }
  if (!r.rows.length){ out.innerHTML = uiCard(`<span class="empty">${zh ? "0 行" : "0 rows"}</span>`); return; }
  out.innerHTML = `<div class="scrolly">${uiTable(r.columns.map(esc),
    r.rows.map(row => row.map(v => `<span class="dbcell">${esc(String(v).slice(0,120))}</span>`)))}</div>
    <div class="meta" style="margin-top:calc(var(--spacing) * 1.5)">${zh ? `${r.rows.length} 行` : `${r.rows.length} row(s)`}</div>`;
}

// --- Memory sub-tabs. Memory is the friendly, per-pillar view of what persists;
// the Data tab shows the SAME rows as raw SQLite tables (see the explainer).
function memOverview(d){
  const s = d.stats;
  const zh = typeof langZh === "function" && langZh();
  const pillars = [
    ["Semantic", zh ? "语义记忆" : "Semantic", "semantic", d.facts.length, zh ? "条事实" : "facts",
      zh ? "从对话中提炼的长期稳定事实，自动随需召回。" : "Durable, distilled facts about you and your projects."],
    ["Episodic", zh ? "情景记忆" : "Episodic", "episodic", d.episodes.length, zh ? "条情景" : "episodes",
      zh ? "每次记忆整理沉淀一条带日期的事件摘要，保持精炼。" : "One dated summary per consolidation — stays concise on purpose."],
    ["Procedural", zh ? "程序技能" : "Procedural", "skills", d.skills.length, zh ? "个技能" : "skills",
      zh ? "按需加载的 SKILL.md 流程指南，指导代理执行特定任务。" : "SKILL.md instructions loaded only when relevant — how to act."],
  ].map(([, title, sub, cnt, unit, desc]) => uiCard(`
      <div class="lx-entity-head">
        <span class="lx-entity-title">${esc(title)}</span>
        ${uiBadge(`${cnt} ${unit}`, "value")}
      </div>
      <div class="lx-entity-desc">${esc(desc)}</div>
      <div class="lx-entity-foot">
        <span></span>
        ${uiLink(zh ? "查看详情 →" : "Open →", `#memory/${sub}`)}
      </div>`, {cls: "lx-entity-card", size: "sm"})).join("");
  return `
    ${uiStatBand([
      {label: zh ? "语义事实" : "Semantic facts", value: d.facts.length},
      {label: zh ? "情景摘要" : "Episodes", value: d.episodes.length},
      {label: zh ? "程序技能" : "Skills", value: d.skills.length},
      {label: zh ? "待整理消息" : "Queued messages", value: d.chat_pending || 0},
    ])}
    <div class="lx-sec-head"><h2>${zh ? "记忆三大支柱" : "The three pillars"}</h2></div>
    <div class="lx-card-grid lx-card-grid-3">${pillars}</div>
    <div class="lx-sec-head"><h2>${zh ? "检索闸门 — 本轮是否需要唤起记忆" : "Retrieval gate — does this turn need memory?"}</h2></div>
    ${gateSplit(s)}
    <div class="lx-file-bar">
      <span class="meta">${zh ? "本地文件" : "Local files"}:</span>
      ${reveal("state.db","state.db")} · ${reveal("MEMORY.md","MEMORY.md")} · ${reveal("SOUL.md","SOUL.md")} · ${reveal("skills","skills/")}
    </div>`;
}
// 记忆搜索: a filter over the facts cards. Client-side on purpose — the items
// are already here, and the query stays in a module variable across 5s refreshes.
let factQuery = "";
function memorySourceLabel(source, zh){
  if (!zh) return source || "manual";
  if (source === "manual") return "手动";
  if (source === "user") return "用户";
  if (source === "consolidation") return "记忆整理";
  if (source === "correction") return "更正";
  return source || "手动";
}

function filterFacts(value){
  factQuery = value || "";
  const cards = document.querySelectorAll('#view .lx-fact-card');
  const q = factQuery.trim().toLowerCase();
  let shown = 0;
  cards.forEach(card => {
    const hit = !q || card.textContent.toLowerCase().includes(q);
    card.hidden = !hit;
    if (hit) shown++;
  });
  const count = document.getElementById("factcount");
  if (count) count.textContent = q ? `${shown} / ${cards.length}` : `${cards.length}`;
}

function memSemantic(d){
  const zh = typeof langZh === "function" && langZh();
  const q = factQuery.trim().toLowerCase();
  const facts = q
    ? d.facts.filter(f => (f.subject + " " + f.content).toLowerCase().includes(q))
    : d.facts;
  let h = `<div class="lx-filter-bar">
      <input type="search" id="factsearch" class="lx-search-input" value="${esc(factQuery)}"
        placeholder="${zh ? "搜索事实主题或内容…" : "Search facts by subject or content…"}"
        aria-label="${zh ? "搜索事实" : "Search facts"}"
        oninput="filterFacts(this.value)" onfocus="markEditing()">
      <span class="lx-filter-count" id="factcount">${q ? `${facts.length} / ${d.facts.length}` : `${d.facts.length}`}</span>
    </div>`;
  if (!facts.length){
    return h + uiCard(`<span class="empty">${q ? (zh ? "没有匹配的事实" : "no fact matches") : (zh ? "暂无语义事实" : "no facts yet")}</span>`);
  }
  // editFact (memory.js) looks up #fact-N, swaps .fc for a textarea and its
  // lastElementChild for save/cancel buttons.
  const cards = facts.map(f => uiCard(`
    <div id="fact-${f.id}" class="lx-fact-inner">
      <div class="lx-entity-head">
        <code class="lx-entity-code">${esc(f.subject)}</code>
        ${uiBadge(esc(memorySourceLabel(f.source, zh)), "neutral")}
      </div>
      <div class="fc lx-fact-body">${esc(f.content)}</div>
      <div class="lx-entity-foot lx-fact-acts">
        ${uiButton(zh ? "编辑" : "edit", {level: "tertiary", size: "sm", onclick: `editFact(${f.id})`})}
        ${uiButton(zh ? "删除" : "delete", {level: "tertiary", size: "sm", danger: true, onclick: `delMem('delete_fact',${f.id})`})}
      </div>
    </div>`, {cls: "lx-entity-card lx-fact-card", size: "sm"})).join("");
  return h + `<div class="lx-card-grid lx-card-grid-2">${cards}</div>`;
}
function memEpisodic(d){
  const zh = typeof langZh === "function" && langZh();
  const src = d.episodes_source || "sqlite";
  let h = `<div class="lx-meta-strip"><span>${zh ? "存储后端" : "Backend"}</span> ${uiBadge(esc(src), "value")}</div>`;
  if (d.episodes_error) h += uiCard(`<span class="empty">${zh
    ? `无法从 Notion 读取情景记忆：${esc(d.episodes_error)}`
    : `Could not read episodes from Notion: ${esc(d.episodes_error)}`}</span>`);
  h += uiNotice("note", `<b>${zh ? "为何情景记忆如此精炼？" : "Why is this small?"}</b> <span${zh ? "" : ' class="r"'}>${zh
    ? `情景记忆每次整理只保留一条提炼后的事件摘要，完整逐条聊天记录保存在数据库视图的 ${uiLink("<code>chat_log</code>", "#database/chat_log")} 表中。`
    : `Episodic memory holds one distilled summary per consolidation, not every message. The full conversation lives in ${uiLink("<code>chat_log</code>", "#database/chat_log")}.`}</span>`);
  if (!d.episodes.length) return h + uiCard(`<span class="empty">${zh ? "暂无情景记录" : "no episodes yet"}</span>`);
  const cards = d.episodes.map(e => uiCard(`
    <div class="lx-entity-head">
      ${uiBadge(esc(e.happened_at || "—"), "value")}
      ${uiButton(zh ? "删除" : "delete", {level: "tertiary", size: "sm", danger: true, onclick: `delMem('delete_episode','${esc(e.id)}')`})}
    </div>
    <div class="lx-episode-body">${esc(e.summary)}</div>`, {cls: "lx-entity-card", size: "sm"})).join("");
  return h + `<div class="lx-card-grid lx-card-grid-2">${cards}</div>`;
}
function openSkillEditor(i){
  const sk = (D && Array.isArray(D.skills)) ? D.skills[i] : null;
  if (!sk) return;
  const zh = typeof langZh === "function" && langZh();
  const full = `---\nname: ${sk.name}\ndescription: ${sk.description}\n---\n\n${sk.body}`;
  markEditing();
  openDialog(`
    <div class="lx-detail-modal">
      <div class="lx-detail-head">
        <div>
          <code class="lx-detail-code">${esc(sk.name)}</code>
          <div class="meta">${esc(sk.rel || sk.path || "")}</div>
        </div>
        ${uiBadge(zh ? (sk.editable ? "本地" : "内置") : (sk.editable ? "home" : "built-in"), sk.editable ? "ok" : "neutral")}
      </div>
      <div class="lx-detail-desc">${esc(sk.description || "")}</div>
      <textarea class="editor lx-skill-editor" id="sk-${i}" data-path="${esc(sk.path)}"
        oninput="dirty('sksave-${i}')" onfocus="markEditing()">${esc(full)}</textarea>
      <div class="dialog-foot">
        <span class="meta" id="skmsg-${i}"></span>
        ${uiButton(zh ? "保存 SKILL.md" : "Save SKILL.md", {level: "primary", onclick: `saveSkill(${i})`, attrs: `id="sksave-${i}" disabled`})}
        ${uiButton(zh ? "关闭" : "Close", {level: "secondary", onclick: "closeDialog()"})}
      </div>
    </div>`, {wide: true, label: sk.name, onClose: () => { editing = false; }});
}
function memSkills(d){
  const zh = typeof langZh === "function" && langZh();
  let h = `<div class="lx-meta-strip">
    <span>${zh ? "程序技能按需加载，点击任意技能卡片即可查看或编辑 SKILL.md。" : "Procedural memory loaded on demand. Click any skill card to inspect or edit SKILL.md."}</span>
    <span>${reveal("skills", zh ? "打开 skills 目录" : "Open skills folder")}</span>
  </div>`;
  if (!(d.skills || []).length) return h + uiCard(`<span class="empty">${zh ? "暂无已加载技能" : "no skills loaded"}</span>`);
  const cards = d.skills.map((sk, i) => uiCard(`
    <div class="lx-entity-head">
      <code class="lx-entity-code">${esc(sk.name)}</code>
      ${uiBadge(zh ? (sk.editable ? "本地" : "内置") : (sk.editable ? "home" : "built-in"), sk.editable ? "ok" : "neutral")}
    </div>
    <div class="lx-entity-desc lx-clamp-2">${esc(sk.description || "")}</div>
    <div class="lx-entity-foot">
      <span class="lx-entity-src">${esc(sk.rel || "")}</span>
      ${uiButton(zh ? "编辑" : "Edit", {level: "secondary", size: "sm", onclick: `openSkillEditor(${i})`})}
    </div>`, {cls: "lx-entity-card", size: "sm"})).join("");
  return h + `<div class="lx-card-grid lx-card-grid-2">${cards}</div>`;
}
function memSoul(d){
  const zh = typeof langZh === "function" && langZh();
  return uiCard(`
    <div class="lx-set-card-desc">${zh
      ? "SOUL.md 定义灵犀的人格与长期系统提示词，每轮对话都会加载，保存后下一轮立即生效。"
      : "SOUL.md is Lingxi's persona — loaded on every turn. Changes go live on the next turn."}</div>
    <textarea id="soul" class="editor lx-soul-editor"
      oninput="dirty('soul-save')" onfocus="markEditing()">${esc(d.soul||"")}</textarea>
    <div class="lx-set-actions-row">
      ${uiButton(zh ? "保存 SOUL.md" : "Save SOUL.md", {level: "primary", onclick: "saveSoul()", attrs: 'id="soul-save" disabled'})}
      <span class="meta" id="soul-msg"></span>
      <span class="lx-push-right">${reveal("SOUL.md", zh ? "在编辑器中打开 SOUL.md" : "open SOUL.md in editor")}</span>
    </div>`, {title: "SOUL.md"});
}
function memConsolidation(d){
  const zh = typeof langZh === "function" && langZh();
  const distilled = d.facts.filter(f => f.source==="consolidation");
  const mh = d.memory_health || {};
  let h = uiStatBand([
    {label: zh ? "待整理消息" : "messages queued", value: d.chat_pending},
    {label: zh ? "触发阈值" : "trigger threshold", value: d.consolidate_every*2},
    {label: zh ? "已提炼事实" : "facts distilled", value: distilled.length},
    {label: zh ? "情景总数" : "episodes total", value: d.episodes.length},
  ]);
  h += uiNotice(mh.healthy === false ? "warn" : "note", zh
    ? `<b>整理与投递状态</b>：${esc(mh.healthy === false ? "需要处理" : "正常")}
       · 重试 ${esc(mh.retrying_jobs ?? 0)}
       · 停止 ${esc(mh.dead_jobs ?? 0)}
       · 等待投递 ${esc(mh.pending_outbox ?? 0)}
       · 结果不明 ${esc(mh.in_doubt_outbox ?? 0)}
       · 插件采集不明 ${esc(mh.capture_in_doubt ?? 0)}
       ${mh.last_error ? `<br><span class="meta">${esc(mh.last_error_kind || "")}: ${esc(mh.last_error)}</span>` : ""}`
    : `<b>Consolidation and delivery</b>: ${esc(mh.healthy === false ? "needs attention" : "healthy")}
       · ${esc(mh.retrying_jobs ?? 0)} retrying
       · ${esc(mh.dead_jobs ?? 0)} stopped
       · ${esc(mh.pending_outbox ?? 0)} waiting to send
       · ${esc(mh.in_doubt_outbox ?? 0)} in doubt
       · ${esc(mh.capture_in_doubt ?? 0)} captures in doubt
       ${mh.last_error ? `<br><span class="meta">${esc(mh.last_error_kind || "")}: ${esc(mh.last_error)}</span>` : ""}`);
  h += uiNotice("note", `<b>${zh ? "工作原理" : "How it works"}</b> <span${zh ? "" : ' class="r"'}>${zh
    ? `每累计 ${d.consolidate_every} 轮交互，轻量模型会自动读取未整理的 <code>chat_log</code> 并提炼出长期事实与一条情景摘要。每次整理记录也可在 ${uiLink("可观测性", "#observability/turns")} 中追踪。`
    : `Every ${d.consolidate_every} exchanges, a lightweight model distills unconsolidated <code>chat_log</code> rows into durable facts and one episode summary. Tracked in ${uiLink("Observability", "#observability/turns")}.`}</span>`);
  h += `<div class="lx-sec-head"><h2>${zh ? "由整理提炼的事实" : "Facts distilled by consolidation"}</h2></div>`;
  const factRows = distilled.map(f =>
    `<tr><td><code>${esc(f.subject)}</code></td><td>${esc(f.content)}</td><td class="meta">${esc((f.created_at||"").slice(0,10))}</td></tr>`);
  h += zh
    ? (distilled.length
        ? table(["主题","事实","时间"], factRows)
        : uiCard(`<span class="empty">暂无由整理提炼的事实</span>`))
    : table(["subject","fact","when"], factRows);
  return h;
}

// Tools ▸ Results: the artifacts tool calls produced (kept distinct from the
// tools themselves — the old tab conflated capability with output).
// Two tools are opt-in because every registered tool costs prompt space on
// every turn. Saying which ones exist and which switch they need is the honest
// middle: the page used to simply omit them, which read as "not implemented".
let toolFilterQuery = "";
let toolFilterCat = "all";

function _toolMatchesFilter(name, desc, cat, activeCat, q, extra){
  if (activeCat !== "all" && cat !== activeCat) return false;
  const term = (q || "").trim().toLowerCase();
  if (!term) return true;
  return `${name || ""} ${desc || ""} ${cat || ""} ${extra || ""}`.toLowerCase().includes(term);
}

function _applyToolFilterDOM(){
  const slots = document.querySelectorAll("#lx-tool-grid .lx-tool-slot");
  const term = toolFilterQuery.trim().toLowerCase();
  let shown = 0;
  slots.forEach(el => {
    const cat = el.getAttribute("data-tool-cat") || "";
    const hay = el.getAttribute("data-tool-hay") || "";
    const hit = (toolFilterCat === "all" || cat === toolFilterCat) && (!term || hay.includes(term));
    el.hidden = !hit;
    if (hit) shown++;
  });
  document.querySelectorAll(".lx-cat-pill[data-tool-cat]").forEach(btn => {
    btn.classList.toggle("on", btn.getAttribute("data-tool-cat") === toolFilterCat);
  });
  const countEl = document.getElementById("tool-filter-count");
  if (countEl) {
    countEl.textContent = (term || toolFilterCat !== "all") ? `${shown} / ${slots.length}` : `${slots.length}`;
  }
}

function filterTools(value){
  toolFilterQuery = value || "";
  _applyToolFilterDOM();
}

function selectToolCat(cat){
  toolFilterCat = cat || "all";
  _applyToolFilterDOM();
}

// Product copy for the built-in tools. MCP tools are third-party metadata and
// keep their original English text, labelled as such in the UI.
const TOOL_DESC_ZH = {
  calendar: "读取或创建日程。action=list 读取日程（可指定 source=auto、local、google 或 apple，以及日期范围和数量）；action=create 创建日程（需要 title 和 ISO 8601 格式的 start）。",
  create_event: "在用户的本地日历中创建日程。只要用户想安排、预订或规划某个具体时间的活动，就使用它。",
  list_events: "读取用户在所有已连接来源中的日历（登录后的 Google Calendar，以及 Lingxi 自带的本地日历）。当用户询问某天、某周、昨天等的日历或日程安排时使用。日期使用 ISO 格式（例如 2026-07-10）；两者都省略则列出所有即将到来的日程。对于“昨天”“今天”，请根据系统提示中给出的当前时间确定日期。结果会标注每条日程来自哪个日历 —— 在需要说明来源时请照实转述。",
  save_note: "把一条长期有效的事实保存到长期记忆。仅在用户要求你记住或保存某事，或说明一条长期偏好并要求你保留时使用。不要保存用户只是顺口提到的事实：Lingxi 会自己保留对话中重要的内容。返回结果会说明事实保存在哪里；请原样转述给用户。",
  send_message: "给某人起草一条消息并放进本机发件箱，供用户审阅和发送。当用户要求你给某人发消息、告知或提醒某人时使用。",
  search_web: "搜索公开网页并返回最相关的结果（标题、摘要、URL）。当用户询问时事、事实、日程安排，或任何你还不了解的内容时使用 —— 然后根据查到的结果行动（例如创建日程）。",
  schedule_task: "让 Lingxi 按计划自动运行一条提示词 —— 例如早间简报、每日检查、每周总结。操作：create（需要 prompt 和 schedule）、list、remove、pause、resume、run。计划格式：'每天 07:30' / 'daily 07:30'、'weekdays 09:00'、'每小时' / hourly、'every 30m'、'every 2h'。结果会进入发件箱；如果设置了 deliver，也会推送过去：'discord:<channel id>' 会发布到对应频道；'discord:<guild id>:<channel id>' 还会把报告记入该频道的对话，方便后续追问时知道报告了什么。如果用户只想要几天或几周，请传入 until='YYYY-MM-DD' —— 任务会在那天之后自动停用，而不是一直运行。在聊天渠道里创建的任务默认把结果投递回该渠道；只有确实需要同一时间的第二个任务时才传 force=true。它只在 Lingxi 运行时执行。已经错过时间窗口的运行会被跳过（不会补跑）—— '每天 07:30' 不会在 10:00 开机时触发。",
  manage_memory: "搜索、更正或删除用户的长期记忆（事实和情景）。务必先搜索拿到 id，再更新或删除该 id。当用户说你记得的某件事有误或应当遗忘时使用。",
  update_soul: "保存一条关于你应如何为用户行事的长期规则（用户的偏好和长期指示）。会追加到你的设定人格中，下一轮生效。当用户告诉你他希望你怎么做时使用。",
  create_skill: "编写一个新的可复用技能（一份 SKILL.md，代理会在相关时加载），以便重复用户教给你的工作流程。只在用户同意后调用。body = 分步说明；description = 何时使用（包含触发词）。",
  run_command: "在 Lingxi 的沙箱目录中运行 shell 命令并读取输出。命令会从 Lingxi 主目录下的一个专用文件夹开始执行，环境变量里会剥离所有 API 密钥，除非 allow_network 为 true，否则没有网络。离开该文件夹会被拒绝（cd ..、pushd、盘符）——但要说清楚：这是普通进程外的一层策略，不是内核沙箱。设置 LINGXI_SHELL_DOCKER=1 后会在容器中运行（无网络、只读根目录），这时边界才由操作系统强制执行。用它检查你放在那里的文件、运行测试或转换数据 —— 不要用来管理这台机器。命令有超时限制（默认 20 秒，最长 120 秒），输出上限为 8000 个字符。破坏性命令（rm -rf /、mkfs、format、shutdown、把下载内容通过管道交给 shell）会直接拒绝。",
  browse_web: "打开网页并读取或操作它 —— 适用于只以页面形式存在的内容（表单、需要点击才出现的表格、本地仪表盘）。操作：open（打开并读取）、read（当前页面文本）、click（CSS 选择器或可见文本）、type（填写字段，默认按 Enter）、press、back、links、close。多次调用复用同一个浏览器会话，因此 open → click → read 就像人在浏览。仅支持 http/https；file:// 和 javascript: 会被拒绝。只读查询请改用 search_web —— 它更快、更省。",
  read_apple_calendar: "读取用户真实的 macOS 日历中未来 N 天的内容（包括通过邮件邀请的活动）。用于每周／每日简报以及“我的日历上有什么”。",
  read_apple_mail: "读取用户最近的 Apple Mail（主题、发件人、日期，以及打开每封邮件的 message:// 链接）。用于向用户简报需要注意的事项。",
  create_reminder: "在 Apple 提醒事项中创建一条提醒。",
  create_note: "在 Apple 备忘录中创建一条笔记。",
  create_apple_note: "在 Apple 备忘录中创建一条笔记。",
  delegate_task: "把一个编程任务（修复测试、多文件修改、编写程序）委托给 pi —— 一个在本机运行的专用编程代理。给它一个自包含的任务；如果任务针对已有项目，还要给出该项目的绝对路径作为 cwd。真实编程工作请用它，而不是在对话里描述代码。",
  github_read: "通过 gh CLI 读取 GitHub 的拉取请求和议题。command 必须是以下之一：issue list、issue view、pr diff、pr list、pr view。只读 —— 不能合并、评论、关闭、编辑或推送，被要求时会拒绝。用它查看哪些事项仍未关闭以及改了什么。",
};

const TOOL_SOURCE_ORDER = ["flagship", "automation", "web", "self-management", "terminal", "apple", "mcp", "other"];
const TOOL_SOURCE_EN = {
  flagship: "Core",
  automation: "Automation",
  web: "Web search",
  "self-management": "Self-management",
  terminal: "Terminal & browser",
  apple: "Apple ecosystem",
  mcp: "MCP servers",
  other: "Other",
};
const TOOL_SOURCE_ZH = {
  flagship: "核心能力",
  automation: "自动化",
  web: "网页搜索",
  "self-management": "自我管理",
  terminal: "终端与浏览器",
  apple: "Apple 生态",
  mcp: "MCP 服务",
  other: "其他",
};
function toolSourceLabel(source, zh){
  if (zh) return TOOL_SOURCE_ZH[source] || source || "其他";
  return TOOL_SOURCE_EN[source] || source || "Other";
}
function toolDescriptionText(item, zh){
  if (!zh || !item) return (item && item.description) || "";
  if (item.source === "mcp") return item.description || "";
  return TOOL_DESC_ZH[item.name] || item.description || "";
}
function toolDescriptionHtml(item, zh, cls){
  if (zh && item && item.source === "mcp"){
    return `<div class="meta">MCP 原始说明（英文）</div><div class="${cls}" lang="en" data-i18n-skip>${esc(item.description || "")}</div>`;
  }
  return `<div class="${cls}">${esc(toolDescriptionText(item, zh))}</div>`;
}

function openToolDetail(idx, isPlanned){
  const t = (D && D.tools) || {};
  const list = isPlanned ? (t.planned || []) : (t.catalog || []);
  const item = list[idx];
  if (!item) return;
  const zh = typeof langZh === "function" && langZh();
  const badgeText = isPlanned
    ? (zh ? `即将 · ${item.box || ""}` : `soon · ${item.box || ""}`)
    : (zh ? toolSourceLabel(item.source, zh) : (item.source || "tool"));
  openDialog(`
    <div class="lx-detail-modal">
      <div class="lx-detail-head">
        <code class="lx-detail-code">${esc(item.name)}</code>
        ${uiBadge(esc(badgeText), isPlanned ? "warn" : "ok")}
      </div>
      ${toolDescriptionHtml(item, zh, "lx-detail-desc")}
      ${isPlanned
        ? uiNotice("note", zh ? "该能力尚未默认接线，如需试用可在环境变量中开启 <code>LINGXI_EXPERIMENTAL=1</code>。" : "Planned tool — opt in with <code>LINGXI_EXPERIMENTAL=1</code>.")
        : `<div class="lx-detail-kv"><span>${zh ? "所属分类" : "Source"}</span><code>${esc(zh ? toolSourceLabel(item.source, zh) : (item.source || "core"))}</code></div>
           <div class="lx-detail-kv"><span>${zh ? "运行状态" : "Status"}</span><code>${zh ? "已加载并可供模型调用" : "Loaded and callable by the agent"}</code></div>`}
      <div class="dialog-foot">
        ${uiButton(zh ? "关闭" : "Close", {level: "secondary", onclick: "closeDialog()"})}
      </div>
    </div>`, {label: item.name});
}

function toolSwitches(t){
  const zh = typeof langZh === "function" && langZh();
  const sw = t.switches || {};
  const bits = [];
  bits.push(sw.shell ? "" : (zh
    ? "终端工具已关闭（设置 <code>LINGXI_SHELL_TOOL=1</code> 可启用）。"
    : "Terminal is off (<code>LINGXI_SHELL_TOOL=1</code>). "));
  if (!sw.browser) bits.push(zh
    ? "浏览器工具已关闭（设置 <code>LINGXI_BROWSER_TOOL=1</code> 可启用）。"
    : "Browser is off (<code>LINGXI_BROWSER_TOOL=1</code>). ");
  else if (!sw.browser_installed) bits.push(zh
    ? "浏览器工具已开启，但缺少 Playwright（运行 <code>pip install 'lingxi-agent[browser]'</code>）。"
    : "Browser is on but Playwright is missing (<code>pip install 'lingxi-agent[browser]'</code>). ");
  return bits.join("");
}

function openOutboxDetail(idx){
  const o = (D && Array.isArray(D.outbox)) ? D.outbox[idx] : null;
  if (!o) return;
  const zh = typeof langZh === "function" && langZh();
  openDialog(`
    <div class="lx-detail-modal">
      <div class="lx-detail-head">
        <code class="lx-detail-code">${esc(o.name)}</code>
        ${uiBadge(zh ? "草稿" : "Draft", "neutral")}
      </div>
      <div class="lx-outbox-full">${esc(o.text)}</div>
      <div class="dialog-foot">
        ${uiButton(zh ? "关闭" : "Close", {level: "secondary", onclick: "closeDialog()"})}
      </div>
    </div>`, {wide: true, label: o.name});
}

function toolsResults(d){
  const zh = typeof langZh === "function" && langZh();
  const cal = d.calendar || [];
  const out = d.outbox || [];
  let h = uiStatBand([
    {label: zh ? "日历日程" : "Calendar events", value: cal.length},
    {label: zh ? "发件箱草稿" : "Outbox drafts", value: out.length},
  ]);
  h += `<div class="lx-sec-head">
    <h2>${zh ? "日历事件" : "Calendar events"}</h2>
    <span class="meta">${reveal("calendar.ics", zh ? "定位 calendar.ics" : "reveal calendar.ics")}</span>
  </div>`;
  const calRows = cal.map(e =>
    `<tr><td>${esc(e.title)}</td><td class="meta">${esc(e.start)}</td><td class="meta">${esc(e.end)}</td><td>${esc(e.attendees)}</td></tr>`);
  h += zh
    ? (cal.length
        ? table(["事件","开始","结束","参与人"], calRows)
        : uiCard(`<span class="empty">暂无日程</span>`))
    : table(["event","start","end","with"], calRows);
  h += `<div class="lx-sec-head">
    <h2>${zh ? "发件箱草稿" : "Outbox — drafted messages"}</h2>
    <span class="meta">${reveal("outbox", zh ? "打开发件箱目录" : "open outbox folder")}</span>
  </div>`;
  if (!out.length) return h + uiCard(`<span class="empty">${zh ? "暂无消息草稿" : "no drafted messages"}</span>`);
  const outCards = out.map((o, idx) => uiCard(`
    <div class="lx-entity-head">
      <code class="lx-entity-code">${esc(o.name)}</code>
      ${uiBadge(zh ? "草稿" : "draft", "neutral")}
    </div>
    <div class="lx-entity-desc lx-clamp-3">${esc(o.text)}</div>
    <div class="lx-entity-foot">
      <span></span>
      ${uiButton(zh ? "查看全文" : "Inspect", {level: "tertiary", size: "sm", onclick: `openOutboxDetail(${idx})`})}
    </div>`, {cls: "lx-entity-card", size: "sm"})).join("");
  return h + `<div class="lx-card-grid lx-card-grid-2">${outCards}</div>`;
}
// Tools ▸ MCP: vetted presets (one click, no hand-edited config), status of
// the configured servers, and the raw mcp.json door for anything else.
function mcpPresetTitle(p){
  const zh = typeof langZh === "function" && langZh();
  if (p.key === "windows") return zh ? "Windows 电脑操作" : t("Windows computer use");
  if (p.key === "playwright") return zh ? "Playwright 浏览器" : t("Playwright browser");
  return p.title || p.key;
}

function mcpPresetDesc(p){
  const zh = typeof langZh === "function" && langZh();
  if (p.key === "windows") return zh ? "看屏幕、点按、输入、切换窗口并启动应用。" : t("See the screen, click, type, switch windows and launch apps.");
  if (p.key === "playwright") return zh ? "通过无障碍树驱动浏览器：标签页、页面与更稳定的选择器。" : t("Drive a browser through the accessibility tree: tabs, pages and stable selectors.");
  return p.what || "";
}

function mcpPresetNeeds(p){
  const zh = typeof langZh === "function" && langZh();
  if (p.key === "windows") return zh ? "uv（自带 uvx）。首次启动会下载 Python 3.14 和依赖，约 100 MB。" : t("uv (with uvx). First start downloads Python 3.14 and dependencies (~100 MB).");
  if (p.key === "playwright") return zh ? "Node.js + npx，以及一次 npx playwright install chromium。" : t("Node.js + npx, plus one npx playwright install chromium.");
  return p.needs || "";
}

function mcpPresetConfirmText(key){
  const zh = typeof langZh === "function" && langZh();
  if (key === "windows")
    return zh ? "安装 Windows 电脑操作？它会运行一个第三方 MCP 服务器，能够查看你的屏幕并控制鼠标和键盘。" : t("Install Windows computer use? It runs a third-party MCP server that can see your screen and control your mouse and keyboard.");
  if (key === "playwright")
    return zh ? "安装 Playwright 浏览器？它会运行一个第三方 MCP 服务器，能够在这台电脑上打开页面并操控浏览器。" : t("Install Playwright browser? It runs a third-party MCP server that can open pages and drive a browser on this computer.");
  return zh ? "安装这个第三方 MCP 服务器？它会以你的权限在这台电脑上运行本地代码。" : t("Install this third-party MCP server? It runs local code on this computer with your permissions.");
}

function mcpPresetMessage(message, zh){
  if (!zh || !message) return message || "";
  const s = String(message);
  let m;
  if ((m = s.match(/^unknown MCP action (.+) — use install or remove$/)))
    return `未知的 MCP 操作 ${m[1]} —— 请使用 install 或 remove`;
  if ((m = s.match(/^unknown MCP preset (.+) — known: (.+)$/)))
    return `未知的 MCP 预设 ${m[1]} —— 已知：${m[2]}`;
  if ((m = s.match(/^unknown preset '(.+)' — known: (.+)$/)))
    return `未知的预设 '${m[1]}' —— 已知：${m[2]}`;
  if ((m = s.match(/^(.+) is not valid JSON \((.+)\) — fix it by hand first$/)))
    return `${m[1]} 不是有效的 JSON（${m[2]}）—— 请先手动修正`;
  if ((m = s.match(/^(.+) is not valid JSON \((.+)\)$/)))
    return `${m[1]} 不是有效的 JSON（${m[2]}）`;
  if ((m = s.match(/^(.+) does not exist$/))) return `${m[1]} 不存在`;
  if ((m = s.match(/^'(.+)' is not in (.+)$/))) return `'${m[1]}' 不在 ${m[2]} 中`;
  if ((m = s.match(/^'(.+)' is already in (.+) — nothing to do \(use --force to overwrite it\)$/)))
    return `'${m[1]}' 已经在 ${m[2]} 中 —— 无需操作（使用 --force 可覆盖）`;
  if ((m = s.match(/^added '(.+)' to ([^\n]+)[\s\S]*$/))) return `已将 '${m[1]}' 添加到 ${m[2]}`;
  if ((m = s.match(/^removed '(.+)' from (.+) — restart Lingxi to drop its tools$/)))
    return `已从 ${m[2]} 移除 '${m[1]}' —— 重启 Lingxi 后不再加载其工具`;
  return s;
}

async function mcpPresetAction(action, key){
  const zh = typeof langZh === "function" && langZh();
  if (action === "install" && !confirm(mcpPresetConfirmText(key))) return;
  const r = await postJSON("/api/mcp", {action, key});
  if (r.error){
    toast(mcpPresetMessage(r.error, zh));
  } else {
    toast(zh
      ? (r.restart_required ? "已保存。重启智能体后加载更改。" : "已保存。更改会在智能体启动时生效。")
      : t(r.restart_required
          ? "Saved. Restart the agent to load the change."
          : "Saved. The change applies when the agent starts."));
  }
  await refresh();
}

function toolsMCP(tools){
  const zh = typeof langZh === "function" && langZh();
  const m = tools.mcp || {configured:false, servers:[], live:false, connected:[]};
  const presets = tools.presets || [];
  const servers = m.servers || [];
  const connected = m.connected || [];
  const configPath = m.config_path || `${(D && D.home) || ""}/mcp.json`;
  const names = list => list.map(s => `<code>${esc(s)}</code>`).join(" ");
  let status;
  if (connected.length){
    status = zh ? `<span>已连接</span>：${names(connected)}` : `<span>Connected</span>: ${names(connected)}`;
  } else if (servers.length){
    status = zh
      ? `<span>已配置</span>，<span>尚未连接</span>：${names(servers)}。<span>开始对话即可连接。</span>`
      : `<span>Configured</span>, <span>not connected yet</span>: ${names(servers)}. <span>Start a chat to connect them.</span>`;
  } else {
    status = zh ? `<span>尚未配置服务器。</span>` : `<span>No servers configured yet.</span>`;
  }
  let h = uiStatBand([
    {label: zh ? "已连接服务" : "Connected servers", value: connected.length, tone: connected.length ? "ok" : ""},
    {label: zh ? "已配置服务" : "Configured servers", value: servers.length},
    {label: zh ? "可用预设" : "Available presets", value: presets.length},
  ]);
  h += uiNotice(connected.length ? "ok" : "note", `<b>${zh ? "MCP 状态" : "MCP status"}</b><div>${status}</div>`);

  h += `<div class="lx-sec-head"><h2>${zh ? "电脑操作与浏览器预设" : "Computer use &amp; browser presets"}</h2></div>`;
  if (!presets.length) {
    h += uiCard(`<span class="empty">${zh ? "此面板没有提供预设" : "no presets offered by this dashboard"}</span>`);
  } else {
    const presetCards = presets.map(p => {
      const installed = !!p.installed;
      const cmd = [p.command, ...(p.args || [])].filter(Boolean).join(" ");
      const btn = installed
        ? uiButton(zh ? "移除" : t("Remove"), {level:"secondary", size:"sm", onclick:`mcpPresetAction('remove','${esc(p.key)}')`})
        : uiButton(zh ? "安装" : t("Install"), {level:"primary", size:"sm", onclick:`mcpPresetAction('install','${esc(p.key)}')`});
      return uiCard(`
        <div class="lx-entity-head">
          <span class="lx-entity-title">${esc(mcpPresetTitle(p))}</span>
          ${uiBadge(installed ? (zh ? "已安装" : t("Installed")) : (zh ? "未安装" : t("Not installed")), installed ? "ok" : "neutral")}
        </div>
        <div class="lx-entity-desc">${esc(mcpPresetDesc(p))}</div>
        <div class="lx-mcp-req"><span class="meta">${zh ? "环境依赖：" : "Needs:"}</span> ${esc(mcpPresetNeeds(p))}</div>
        ${cmd ? `<div class="lx-mcp-cmd"><code>${esc(cmd)}</code></div>` : ""}
        <div class="lx-entity-foot">
          ${btn}
          ${p.homepage ? `<a class="link meta" href="${esc(p.homepage)}" target="_blank" rel="noopener">${zh ? "主页 ↗" : "Docs ↗"}</a>` : ""}
        </div>`, {cls:"lx-entity-card lx-mcp-card", size:"sm"});
    }).join("");
    h += `<div class="lx-card-grid lx-card-grid-2">${presetCards}</div>`;
  }

  h += `<details class="lx-details-card">
    <summary class="lx-details-sum">${zh ? "高级 — 手动添加自定义 MCP 服务器" : "Advanced — add your own MCP server"}</summary>
    ${uiCard(`
      <div class="meta">${zh
        ? `将条目添加到 <code>${esc(configPath)}</code>，然后重启智能体。`
        : `Add an entry to <code>${esc(configPath)}</code>`}</div>
      <pre class="lx-code-pre">{"servers": [
  {"name": "fs", "command": "npx",
   "args": ["-y", "@modelcontextprotocol/server-filesystem", "${esc((D&&D.home)||"")}"]}
]}</pre>
      <div class="meta">${zh ? "需要安装 MCP 扩展：" : "Needs the MCP extra:"} <code>pip install -e '.[mcp]'</code></div>
    `, {size: "sm"})}
  </details>`;
  return h;
}

// --- Connections: the registry payload is English, the browser language is
// not. Translate by key/field name/state here so switching the language in the
// browser (with no server restart) updates the cards and the dialog.
const CONNECTION_NAME_ZH = {
  wechat: "微信",
  feishu: "飞书",
  apple_tools: "Apple 本机工具",
};
const CONNECTION_WHAT_ZH = {
  telegram: "让 Lingxi 收发 Telegram 消息。",
  discord: "让 Lingxi 在 Discord 服务器里回答。",
  wechat: "扫码直连：用微信扫一下，你的灵犀就能在微信里跟你说话（官方 ClawBot / iLink 通道，不是个人号外挂）。",
  feishu: "在飞书里和你的灵犀对话。长连接模式不需要公网地址。",
  whatsapp: "通过 Meta Cloud API 回复 WhatsApp 消息。",
  google_calendar: "让 Lingxi 创建和更新 Google Calendar 日程。",
  apple_calendar: "让 Lingxi 在这台 Mac 上操作 Apple Calendar。",
  apple_tools: "让 Lingxi 使用 Apple 邮件和其他本机 Apple 工具。",
  obsidian: "把情景记忆保存为你选定文件夹里带日期的 Markdown 笔记 —— 可以是 Obsidian 库、Logseq 图谱或任何笔记文件夹。",
  notion: "把情景记忆存进 Notion 数据库。",
  mem0: "把语义记忆存进 Mem0 服务。",
  zep: "把语义记忆存进 Zep 时序图。",
  langmem: "通过 LangMem 把语义记忆存进 LangGraph 存储。",
  supabase: "把语义记忆存进 Supabase pgvector。",
  tavily: "让 Lingxi 搜索网页。",
  treg: "使用你自己的 treg 密钥。之后由你的 treg 账户计费，而不是消耗 Lingxi 额度。",
  typesafe: "由 Jev 决定哪些记忆值得进入每一次回答。",
  otel: "把追踪数据导出到 OTLP 收集器。",
};
const CONNECTION_FIELD_ZH = {
  TELEGRAM_BOT_TOKEN: {label: "机器人 Token"},
  TELEGRAM_ALLOWED_USER: {label: "允许的用户"},
  DISCORD_BOT_TOKEN: {label: "机器人 Token"},
  DISCORD_ALLOWED_USER: {label: "允许的用户"},
  DISCORD_ALLOWED_CHANNEL: {label: "允许的频道"},
  DISCORD_REQUIRE_MENTION: {label: "需要 @ 提及"},
  DISCORD_MAX_TURNS_PER_HOUR: {label: "每小时最多轮次"},
  DISCORD_HOME: {label: "工作区目录"},
  WECHAT_CLAWBOT_TOKEN: {label: "机器人 Token", help: "一般不用手填 —— 运行 lingxi wechat login 扫码后自动保存。"},
  WECHAT_CLAWBOT_USER_ID: {label: "iLink 用户 ID", help: "扫码后自动写入，用于「只响应我自己」这个默认。"},
  WECHAT_CLAWBOT_BASE_URL: {label: "API 地址"},
  WECHAT_ALLOWED_USER: {label: "允许的用户 ID", help: "留空 = 只允许绑定这台机器的那个账号（推荐）。"},
  FEISHU_APP_ID: {label: "应用 ID"},
  FEISHU_APP_SECRET: {label: "应用密钥"},
  FEISHU_ALLOWED_USER: {label: "允许的 open_id", help: "逗号分隔。留空 = 能加到机器人的人都能用。"},
  FEISHU_VERIFICATION_TOKEN: {label: "验证 Token", help: "只有 webhook 模式需要。"},
  WHATSAPP_TOKEN: {label: "访问 Token"},
  WHATSAPP_PHONE_NUMBER_ID: {label: "电话号码 ID"},
  WHATSAPP_APP_SECRET: {label: "应用密钥"},
  WHATSAPP_VERIFY_TOKEN: {label: "Webhook 验证 Token"},
  WHATSAPP_ALLOWED_PHONE: {label: "允许的电话号码", help: "不带 + 前缀。留空 = 回复任何人。"},
  LINGXI_GOOGLE_CALENDAR: {label: "启用 Google Calendar"},
  LINGXI_GOOGLE_CALENDAR_ID: {label: "日历 ID"},
  LINGXI_APPLE_CALENDAR: {label: "启用 Apple Calendar"},
  LINGXI_APPLE_CALENDARS: {label: "日历"},
  LINGXI_APPLE_TOOLS: {label: "启用 Apple 工具"},
  LINGXI_EPISODIC_STORE: {label: "情景记忆存储"},
  LINGXI_EPISODIC_DIR: {label: "笔记文件夹", help: "使用单独的文件夹，例如 <vault>/灵犀/情景。直接放在库根目录会与 Daily Notes 冲突。"},
  NOTION_TOKEN: {label: "集成 Token"},
  NOTION_EPISODES_DATABASE_ID: {label: "情景数据库 ID"},
  LINGXI_SEMANTIC_STORE: {label: "语义记忆存储"},
  MEM0_API_KEY: {label: "API 密钥", help: "来自 app.mem0.ai。适配器发送 infer=False，因此 add() 总是写入 —— 对它做对比评测衡量的是检索，而不是 Mem0 自己的提取步骤。"},
  MEM0_USER_ID: {label: "用户 ID", help: "默认为 'lingxi'。只有在多人共用一个 Mem0 账号时才需要修改。"},
  ZEP_API_KEY: {label: "API 密钥", help: "来自 getzep.com。事实会成为带有效期的图边，因此更正会取代旧值，而不是与旧值一起参与排序 —— 这是唯一为更新测试打造的后端。"},
  ZEP_USER_ID: {label: "用户 ID", help: "默认为 'lingxi'。Zep 按用户划分图谱。"},
  ZEP_MAX_WAIT_SECONDS: {label: "最长等待（秒）", help: "写入是异步的：graph.add 约 0.2 秒返回，此时情景尚未处理，在 Zep 把它转成节点和边之前无法检索。Lingxi 会轮询直到完成，最多等这么久。默认 120 —— 如果写入种子数据时超时可以提高它，但绝不要为了跑完基准测试而调低。"},
  LINGXI_LANGMEM_POSTGRES: {label: "Postgres URL", help: "可选。不填则使用 LangGraph 的 InMemoryStore，其文档称这是参考实现，数据会随进程消失 —— 用于基准测试可以，但不适合持久保存。"},
  OPENAI_API_KEY: {label: "OpenAI 密钥", help: "LangMem 没有自己的密钥，它通过向量嵌入计费。语义搜索需要这个密钥，否则存储只是一个普通的键值字典。"},
  SUPABASE_URL: {label: "项目 URL"},
  SUPABASE_SERVICE_KEY: {label: "服务密钥", help: "向量嵌入还需要 OPENAI_API_KEY（可选 OPENAI_EMBED_MODEL）。"},
  TAVILY_API_KEY: {label: "API 密钥"},
  TREG_API_KEY: {label: "API 密钥", help: "来自 treg 控制台的组织级密钥。只会发送给 treg。"},
  TYPESAFE_API_KEY: {label: "API 密钥"},
  LINGXI_SLOT_GATE: {label: "设为 jev 以启用"},
  OTEL_EXPORTER_OTLP_ENDPOINT: {label: "OTLP 端点"},
};
const CONNECTION_NAME_EN = {
  wechat: "WeChat",
  feishu: "Feishu",
  apple_tools: "Apple Tools",
};
const CONNECTION_WHAT_EN = {
  telegram: "Lets Lingxi receive and send Telegram messages.",
  discord: "Lets Lingxi answer in a Discord server.",
  wechat: "Scan to connect: scan with WeChat and your Lingxi can talk to you in WeChat (official ClawBot / iLink channel, not a personal-account workaround).",
  feishu: "Talk to your Lingxi in Feishu. Long-connection mode needs no public address.",
  whatsapp: "Lets Lingxi answer WhatsApp messages via the Meta Cloud API.",
  google_calendar: "Lets Lingxi create and update Google Calendar events.",
  apple_calendar: "Lets Lingxi work with Apple Calendar on this Mac.",
  apple_tools: "Lets Lingxi use Apple Mail and other local Apple tools.",
  obsidian: "Files episodic memory as dated Markdown notes in a folder you choose — an Obsidian vault, a Logseq graph, or any notes folder.",
  notion: "Stores episodic memory in a Notion database.",
  mem0: "Stores semantic memory in the Mem0 service.",
  zep: "Stores semantic memory in a Zep temporal graph.",
  langmem: "Stores semantic memory in a LangGraph store via LangMem.",
  supabase: "Stores semantic memory in Supabase pgvector.",
  tavily: "Lets Lingxi search the web.",
  treg: "Your own treg key. treg then bills your treg account, not your Lingxi credits.",
  typesafe: "Lets Jev decide which memories earn a place in each answer.",
  otel: "Exports traces to an OTLP collector.",
};
const CONNECTION_FIELD_EN = {
  TELEGRAM_BOT_TOKEN: {label: "Bot token"},
  TELEGRAM_ALLOWED_USER: {label: "Allowed user"},
  DISCORD_BOT_TOKEN: {label: "Bot token"},
  DISCORD_ALLOWED_USER: {label: "Allowed user"},
  DISCORD_ALLOWED_CHANNEL: {label: "Allowed channel"},
  DISCORD_REQUIRE_MENTION: {label: "Require mention"},
  DISCORD_MAX_TURNS_PER_HOUR: {label: "Max turns per hour"},
  DISCORD_HOME: {label: "Workspace directory"},
  WECHAT_CLAWBOT_TOKEN: {label: "Bot token", help: "Usually filled automatically — run lingxi wechat login and scan the QR code to save it."},
  WECHAT_CLAWBOT_USER_ID: {label: "iLink user id", help: "Written automatically after scanning; used for the default 'only respond to me' rule."},
  WECHAT_CLAWBOT_BASE_URL: {label: "API base"},
  WECHAT_ALLOWED_USER: {label: "Allowed user id", help: "Leave empty to allow only the account bound to this machine (recommended)."},
  FEISHU_APP_ID: {label: "App ID"},
  FEISHU_APP_SECRET: {label: "App Secret"},
  FEISHU_ALLOWED_USER: {label: "Allowed open_id", help: "Comma-separated. Leave empty to let anyone who can add the bot use it."},
  FEISHU_VERIFICATION_TOKEN: {label: "Verification token", help: "Only needed in webhook mode."},
  WHATSAPP_TOKEN: {label: "Access token"},
  WHATSAPP_PHONE_NUMBER_ID: {label: "Phone number ID"},
  WHATSAPP_APP_SECRET: {label: "App secret"},
  WHATSAPP_VERIFY_TOKEN: {label: "Webhook verify token"},
  WHATSAPP_ALLOWED_PHONE: {label: "Allowed phone", help: "Without '+' prefix. Empty = answer anyone."},
  LINGXI_GOOGLE_CALENDAR: {label: "Enable Google Calendar"},
  LINGXI_GOOGLE_CALENDAR_ID: {label: "Calendar ID"},
  LINGXI_APPLE_CALENDAR: {label: "Enable Apple Calendar"},
  LINGXI_APPLE_CALENDARS: {label: "Calendars"},
  LINGXI_APPLE_TOOLS: {label: "Enable Apple tools"},
  LINGXI_EPISODIC_STORE: {label: "Episodic store"},
  LINGXI_EPISODIC_DIR: {label: "Notes folder", help: "A folder of its own, e.g. <vault>/Lingxi/episodes. Filing into the vault root would collide with Daily Notes."},
  NOTION_TOKEN: {label: "Integration token"},
  NOTION_EPISODES_DATABASE_ID: {label: "Episodes database ID"},
  LINGXI_SEMANTIC_STORE: {label: "Semantic store"},
  MEM0_API_KEY: {label: "API key", help: "From app.mem0.ai. The adapter sends infer=False so add() always stores — a bake-off against it measures retrieval, not Mem0's own extraction step."},
  MEM0_USER_ID: {label: "User id", help: "Defaults to 'lingxi'. Change it only if several people share one Mem0 account."},
  ZEP_API_KEY: {label: "API key", help: "From getzep.com. Facts become graph edges with validity dates, so a correction supersedes the old value instead of ranking beside it — the one backend built for the update test."},
  ZEP_USER_ID: {label: "User id", help: "Defaults to 'lingxi'. Zep scopes a graph per user."},
  ZEP_MAX_WAIT_SECONDS: {label: "Max wait (s)", help: "Ingestion is asynchronous: graph.add returns in ~0.2s with the episode unprocessed, and the text is not searchable until Zep has turned it into nodes and edges. Lingxi polls until it has, up to this long. Default 120 — raise it if seeding times out, never lower it to make a benchmark finish."},
  LINGXI_LANGMEM_POSTGRES: {label: "Postgres URL", help: "Optional. Without it LangGraph's InMemoryStore is used, which its own docs describe as a reference implementation whose data dies with the process — fine for a benchmark run, not a persistence story."},
  OPENAI_API_KEY: {label: "OpenAI key", help: "LangMem has no key of its own; it bills through embeddings. Semantic search needs this or the store is a plain key-value dict."},
  SUPABASE_URL: {label: "Project URL"},
  SUPABASE_SERVICE_KEY: {label: "Service key", help: "Embeddings also require OPENAI_API_KEY (optionally OPENAI_EMBED_MODEL)."},
  TAVILY_API_KEY: {label: "API key"},
  TREG_API_KEY: {label: "API key", help: "An org-scoped key from your treg dashboard. It is sent only to treg."},
  TYPESAFE_API_KEY: {label: "API key"},
  LINGXI_SLOT_GATE: {label: "Set to jev to turn it on"},
  OTEL_EXPORTER_OTLP_ENDPOINT: {label: "OTLP endpoint"},
};
function connectionName(item, zh){
  if (!item) return "";
  return zh ? (CONNECTION_NAME_ZH[item.key] || item.name) : (CONNECTION_NAME_EN[item.key] || item.name);
}
function connectionWhat(item, zh){
  if (!item) return "";
  return zh
    ? (CONNECTION_WHAT_ZH[item.key] || item.what || "")
    : (CONNECTION_WHAT_EN[item.key] || item.what || "");
}
function connectionMessage(message, zh){
  if (!message) return "";
  const s = String(message);
  if (!zh){
    if (s === "已停用（配置保留）") return "Switched off (settings kept)";
    if (s === "Discord 需要代理才能连上：先设置 HTTPS_PROXY（例如 http://127.0.0.1:7897），或 DISCORD_PROXY")
      return "Discord needs a proxy to connect: set HTTPS_PROXY (for example http://127.0.0.1:7897) or DISCORD_PROXY first.";
    return s;
  }
  const exact = {
    "Saved without a successful test": "未经成功测试即保存",
    "integration is disabled": "集成已停用",
    "no test available": "没有可用的测试",
    "configured — not tested yet": "已配置 —— 尚未测试",
    "macOS only": "仅支持 macOS",
    "unknown integration": "未知集成",
    "unknown provider": "未知供应商",
    "unknown configuration field": "未知配置字段",
    "unknown channel": "未知渠道",
    "connection test failed": "连接测试失败",
    "gateway failed to start": "网关启动失败",
    "gateway stopped unexpectedly": "网关意外停止",
    "starting": "正在启动",
    "another instance is polling this token": "另一个实例正在使用这个 Token 轮询",
    "treg did not accept this key": "treg 不接受这个密钥",
    "OTLP endpoint must be a valid host:port": "OTLP 端点必须是有效的 host:port",
    "OTLP endpoint must be host:port (for example localhost:4317)": "OTLP 端点必须是 host:port（例如 localhost:4317）",
    "Apple tools are macOS-only.": "Apple 工具仅支持 macOS。",
    "Apple Calendar probe is macOS-only.": "Apple Calendar 探测仅支持 macOS。",
    "Apple Calendar has no writable calendars.": "Apple Calendar 没有可写的日历。",
    "Google Calendar support is not installed — run: pip install -e '.[gcal]'": "未安装 Google Calendar 支持 —— 请运行：pip install -e '.[gcal]'",
    "Through the platform: paid in platform credits.": "通过平台使用：以平台额度支付。",
    "Your own treg key: paid by your treg account.": "使用你自己的 treg 密钥：由你的 treg 账户支付。",
    "Live data for research: search, companies, people, social, ads and the web.": "用于调研的实时数据：搜索、公司、人物、社交、广告和网页。",
  };
  if (exact[s]) return exact[s];
  let m;
  if ((m = s.match(/^missing (.+) extra$/))) return `缺少 ${m[1]} 扩展`;
  if ((m = s.match(/^missing (.+)$/))) return `缺少 ${m[1]}`;
  if ((m = s.match(/^(.+) must be one of: (.+)$/))) return `${m[1]} 必须是以下之一：${m[2]}`;
  if ((m = s.match(/^(.+) must be a positive integer$/))) return `${m[1]} 必须是正整数`;
  if ((m = s.match(/^(.+) extra not installed: pip install -e '(.+)'$/))) return `未安装 ${m[1]} 扩展：pip install -e '${m[2]}'`;
  if ((m = s.match(/^(.+) extra not installed: pip install '(.+)'$/))) return `未安装 ${m[1]} 扩展：pip install '${m[2]}'`;
  if ((m = s.match(/^(.+) contains a non-ASCII character — re-paste the key \(no spaces, line breaks, or arrows\)\.$/)))
    return `${m[1]} 含有非 ASCII 字符 —— 请重新粘贴密钥（不要包含空格、换行或箭头）。`;
  if ((m = s.match(/^Tavily returned HTTP (\d+)$/))) return `Tavily 返回 HTTP ${m[1]}`;
  if ((m = s.match(/^treg returned HTTP (\d+)$/))) return `treg 返回 HTTP ${m[1]}`;
  if ((m = s.match(/^(.+) failed \((.+)\) — see dashboard terminal$/))) {
    const action = {
      "message handling": "消息处理",
      "reply delivery": "回复投递",
      "error reply delivery": "错误回复投递",
    }[m[1]] || m[1];
    return `${action}失败（${m[2]}）—— 请查看仪表盘终端`;
  }
  if ((m = s.match(/^Apple Calendar probe failed: (.+)$/))) return `Apple Calendar 探测失败：${m[1]}`;
  if ((m = s.match(/^Apple Calendar probe could not run osascript \((.+)\)\.$/))) return `Apple Calendar 探测无法运行 osascript（${m[1]}）。`;
  if ((m = s.match(/^Apple Calendar probe timed out after (.+); Calendar\.app may be slow or waiting for Automation permission\.$/)))
    return `Apple Calendar 探测在 ${m[1]} 后超时；Calendar.app 可能响应较慢，或正在等待自动化授权。`;
  if ((m = s.match(/^Apple Tools probe failed: (.+)$/))) return `Apple 工具探测失败：${m[1]}`;
  if ((m = s.match(/^Google Calendar probe failed \((.+)\)$/))) return `Google Calendar 探测失败（${m[1]}）`;
  if ((m = s.match(/^Google Calendar probe failed: (.+)$/))) return `Google Calendar 探测失败：${m[1]}`;
  if ((m = s.match(/^using the key in (\S+)$/))) return `使用 ${m[1]} 中的密钥`;
  if ((m = s.match(/^as (.+)$/))) return `身份：${m[1]}`;
  if ((m = s.match(/^(.+) is not valid JSON$/))) return `${m[1]} 不是有效的 JSON`;
  if ((m = s.match(/^needs the mcp extra: (.+)$/))) return `需要 mcp 扩展：${m[1]}`;
  return s;
}

function connectionField(key, field, prefix="connection"){
  const zh = typeof langZh === "function" && langZh();
  const copy = zh ? CONNECTION_FIELD_ZH[field.name] : CONNECTION_FIELD_EN[field.name];
  const fieldLabel = copy && copy.label ? copy.label : field.label;
  const fieldHelp = copy
    ? (copy.help !== undefined ? copy.help : (zh ? (/[\u4e00-\u9fff]/.test(field.help || "") ? field.help : "") : field.help))
    : field.help;
  const id = `${prefix}-${key}-${field.name}`;
  const label = `${esc(fieldLabel)}${field.required?" *":""}`;
  const help = fieldHelp ? `<div class="conn-field-help">${esc(fieldHelp)}</div>` : "";
  if (field.kind === "bool") return `<div class="conn-field">
    <label class="conn-check" for="${id}"><input id="${id}" data-field="${esc(field.name)}" type="checkbox" ${field.value?"checked":""}>
      <span>${label}</span></label>${help}</div>`;
  if (field.kind === "choice") return `<div class="conn-field"><label class="fld" for="${id}"><span>${label}</span>
    <select id="${id}" data-field="${esc(field.name)}">${field.options.map(o=>`<option value="${esc(o)}" ${o===field.value?"selected":""}>${esc(o)}</option>`).join("")}</select>
    </label>${help}</div>`;
  const configured = field.secret && field.configured
    ? ` ${uiBadge((zh ? "已设置 ····" : "set ····")+esc(field.last4), "ok")}` : "";
  const clear = field.secret && field.configured
    ? `<label class="conn-clear"><input type="checkbox" data-clear="${esc(field.name)}"> ${zh ? "清除已保存的值" : "Clear saved value"}</label>` : "";
  const placeholder = field.secret
    ? (zh
        ? (field.configured ? "留空则保留已保存的值" : "未配置")
        : (field.configured ? "Blank keeps the saved value" : "Not configured"))
    : "";
  return `<div class="conn-field"><label class="fld" for="${id}"><span>${label}${configured}</span>
    <input id="${id}" data-field="${esc(field.name)}" type="${field.secret?"password":"text"}"
      value="${field.secret?"":esc(field.value)}" placeholder="${placeholder}">
    </label>${clear}${help}</div>`;
}
async function saveConnection(key, force){
  const zh = typeof langZh === "function" && langZh();
  const modal = document.querySelector(`dialog [data-connection="${key}"]`), values = {}, clear = [];
  if (!modal) return;
  modal.querySelectorAll("[data-field]").forEach(el => values[el.dataset.field] = el.type === "checkbox" ? (el.checked ? "1" : "") : el.value);
  modal.querySelectorAll("[data-clear]").forEach(el => { if (el.checked) clear.push(el.dataset.clear); });
  const msg = document.getElementById(`connection-msg-${key}`);
  msg.textContent = force
    ? (zh ? "未经成功测试，正在保存…" : "saving without a successful test…")
    : (zh ? "正在保存…" : "saving…");
  const r = await postJSON("/api/connections", {key, values, clear, force:!!force});
  if (!r.ok && r.can_force) {
    msg.innerHTML = `${esc(connectionMessage(r.error, zh))} ${uiButton(zh ? "仍然保存" : "Save anyway", {level: "secondary", cls: "conn-force", onclick: `saveConnection('${esc(key)}',true)`})}`;
  } else if (!r.ok) {
    msg.textContent = connectionMessage(r.error, zh) || (zh ? "保存失败" : "failed");
  } else {
    closeConnectionModal();
    await refresh();
  }
}
async function testConnection(key){
  const zh = typeof langZh === "function" && langZh();
  const msg = document.getElementById(`connection-msg-${key}`);
  if (msg) msg.textContent = zh ? "正在测试…" : "testing…";
  const r = await postJSON("/api/connections/test", {key});
  if (!r.status) {
    if (msg) msg.textContent = connectionMessage(r.error, zh) || (zh ? "测试失败" : "failed");
    return;
  }
  const display = connectionStatusDisplay(r.status);
  const status = document.getElementById("connection-modal-status");
  if (status) {
    status.className = `connstatus ${display.className}`;
    status.innerHTML = `<span class="conndot"></span>${esc(display.label)}`;
  }
  const detail = document.getElementById("connection-modal-status-detail");
  if (detail) detail.textContent = connectionMessage(r.status.message, zh) || "";
  const checked = document.getElementById("connection-modal-checked");
  if (checked) checked.textContent = r.status.checked_at
    ? (zh ? `上次检查 ${r.status.checked_at}` : `Last checked ${r.status.checked_at}`) : "";
  if (msg) msg.textContent = connectionMessage(r.status.message, zh) || display.label;
  await refresh();
}
async function saveProvider(provider){
  const zh = typeof langZh === "function" && langZh();
  const info = (D.providers || []).find(x => x.key === provider);
  const field = info && info.fields[0] && document.getElementById(`provider-${provider}-${info.fields[0].name}`);
  const payload = {provider};
  if (field && field.value) payload.key = field.value;
  // Models are global fields for the *current* provider. Switching cards must
  // omit them so apply_provider selects the new provider's own default.
  if (provider === stProvider()) {
    const model = document.getElementById("provider-model"), small = document.getElementById("provider-small-model"), base = document.getElementById("provider-base-url"), custom = document.getElementById("provider-custom-key");
    if (model) payload.model = model.value;
    if (small) payload.small_model = small.value;
    if (base) payload.base_url = base.value;
    if (custom && custom.value) payload.custom_key = custom.value;
    if (document.getElementById("provider-clear-custom-key")?.checked) payload.custom_key = "";
  }
  const r = await postJSON("/api/providers", payload);
  if (!r.ok) alert(zh
    ? (connectionMessage(r.error, zh) || "供应商更新失败")
    : (r.error || "Provider update failed")); else refresh();
}
function stProvider(){ return (D.settings || {}).provider || "anthropic"; }

const CONNECTION_GROUPS = ["Channels", "Productivity", "Memory", "Tools"];
// "Memory", not "Storage". The registry already calls this group "Memory &
// Storage"; the display map was dropping the half that says what these
// actually are. Notion is the episodic store, Supabase the semantic one, and
// every hosted memory service that joins them is semantic too — none of it is
// generic storage, and Memory is one of the four pillars the rest of the
// dashboard is organised around.
const CONNECTION_GROUP_MAP = {
  "Channels": "Channels",
  "Calendar & Productivity": "Productivity",
  "Memory & Storage": "Memory",
  "Search & Observability": "Tools",
};
const CONNECTION_GROUP_LABELS_ZH = {
  Channels: "渠道",
  Productivity: "生产力",
  Memory: "记忆",
  Tools: "工具",
};

function connectionDisplayGroup(item){
  if (item.key === "apple_tools") return "Tools";
  return CONNECTION_GROUP_MAP[item.group] || "Tools";
}

function connectionStatusDisplay(status){
  const zh = typeof langZh === "function" && langZh();
  const state = (status && status.state) || "not_configured";
  if (state === "connected") return {label: zh ? "已连接" : "connected", className:"connected"};
  if (state === "error") return {label: zh ? "出错" : "error", className:"error"};
  // "configured" means every required field is filled and the extra is
  // installed — it just hasn't been probed. That is not a warning, so it must
  // not wear the amber "needs setup" pill: this state covers most of a working
  // setup on first visit, and colouring it like a problem told every new user
  // their Telegram, Notion and Tavily needed fixing when they were fine.
  if (state === "configured") return {label: zh ? "已配置 · 尚未测试" : "configured · not tested", className:"configured"};
  if (state === "installed_but_unconfigured") return {label: zh ? "需要配置" : "needs setup", className:"needs-setup"};
  // Switched off on purpose. It is not a problem to fix, so it must not borrow
  // the amber "needs setup" pill either — it is a decision, and the switch
  // beside Edit is how you undo it.
  if (state === "disabled") return {label: zh ? "已停用" : "switched off", className:"switched-off"};
  return {label: zh ? "未配置" : "not configured", className:"not-configured"};
}

function connectionCard(item){
  const zh = typeof langZh === "function" && langZh();
  const display = connectionStatusDisplay(item.status);
  const action = item.status && item.status.state !== "not_configured"
    ? (zh ? "编辑" : "Edit") : (zh ? "配置" : "Configure");
  // Say WHY on the card. "needs setup" covers two unrelated fixes — a missing
  // value ("missing NOTION_TOKEN") and a missing package ("missing notion
  // extra", which wants a pip install, not a key) — and the reason used to be
  // hidden until you opened the modal. The message repeats the label for
  // connected/configured, so only show it where it adds something.
  const why = (item.status && item.status.message
    && (item.status.state === "installed_but_unconfigured" || item.status.state === "error"))
    ? `<div class="connwhy">${esc(connectionMessage(item.status.message, zh))}</div>` : "";
  return uiCard(`
    <img class="provlogo connlogo" src="/static/logos/connections/${esc(item.key)}.svg" alt="">
    <div class="connstatus ${display.className}"><span class="conndot"></span>${esc(display.label)}</div>
    ${why}
    <div class="conndesc">${esc(connectionWhat(item, zh))}</div>
    <div class="provactions connactions">
      ${uiButton(action, {level: "secondary", onclick: `openConnectionModal('${esc(item.key)}')`})}
      ${channelSwitch(item)}
    </div>`, {title: esc(connectionName(item, zh)), cls: "provcard conncard"});
}

// MCP servers that sign in on their own page (spec 007 E: treg). They are not
// .env fields, so they are not in the registry and have no modal: the card
// says where the server stands, and Connect sends `/connect <key>` through the
// chat dock, the same door as typing it. The reply lands in the dock.
const MCP_STATE_DISPLAY = {
  connected: {label:"connected", labelZh:"已连接", className:"connected"},
  not_signed_in: {label:"not signed in", labelZh:"未登录", className:"needs-setup"},
  not_added: {label:"not added", labelZh:"未添加", className:"not-configured"},
};

// Spec 014: a card that can take a key of the person's own (`configurable`:
// treg through the hosted relay, or with a key already set) offers Configure,
// which opens the registry row of the same key in the connection dialog. The
// detail line says who pays, and never names an environment variable on hosted.
function mcpConnectionCard(item){
  const zh = typeof langZh === "function" && langZh();
  const display = MCP_STATE_DISPLAY[item.state] || MCP_STATE_DISPLAY.not_added;
  const why = item.detail ? `<div class="connwhy">${esc(connectionMessage(item.detail, zh))}</div>` : "";
  const button = item.configurable
    ? uiButton(zh ? "配置" : "Configure", {level: "secondary", onclick: `openConnectionModal('${esc(item.key)}')`})
    : item.state === "connected" ? ""
    : uiButton(zh ? "连接" : "Connect", {level: "secondary", onclick: `connectInChat('${esc(item.key)}')`});
  const action = button ? `<div class="provactions connactions">${button}</div>` : "";
  return uiCard(`
    <img class="provlogo connlogo" src="/static/logos/connections/${esc(item.key)}.svg" alt="">
    <div class="connstatus ${display.className}"><span class="conndot"></span>${esc(zh ? display.labelZh : display.label)}</div>
    ${why}
    <div class="conndesc">${esc(connectionWhat(item, zh))}</div>
    ${action}`, {title: esc(connectionName(item, zh)), cls: "provcard conncard"});
}

// The channel on/off switch. Separate from Configure on purpose: switching a
// channel off keeps its token, so turning it back on is one click and not a
// re-entry of every credential. Server-side this is LINGXI_DISABLED_CHANNELS.
function channelSwitch(item){
  if (!item.runner) return "";
  const zh = typeof langZh === "function" && langZh();
  const on = item.on !== false;
  const title = zh
    ? (on ? "停用这个渠道（保留配置）" : "启用这个渠道")
    : (on ? "Turn this channel off (keeps its settings)" : "Turn this channel on");
  return `<button class="connswitch${on ? " on" : ""}" role="switch" aria-checked="${on}"
      title="${esc(title)}" aria-label="${esc(title)}"
      onclick="toggleChannel('${esc(item.key)}',${on ? "true" : "false"})">
      <span class="connknob"></span></button>`;
}

// --- scheduled tasks: the agent's own timetable, visible and cancellable -----
// A task the agent created for "two weeks" has to be stoppable from here, not
// only from a terminal. Same rows either way: this posts to /api/schedule.
function scheduleView(s){
  const zh = typeof langZh === "function" && langZh();
  const tasks = s.tasks || [];
  let h = `<div class="lx-meta-strip"><span>${zh ? "灵犀运行时自动触发以下定时任务，可随时暂停、立即执行或删除。" : "Runs while Lingxi is running."}</span></div>`;
  if (!tasks.length) {
    h += uiCard(`<span class="empty">${zh ? "暂无定时任务" : "No scheduled tasks yet"}</span>`);
  } else {
    const cards = tasks.map(t => {
      const state = zh ? (t.enabled ? "已启用" : "已暂停") : (t.enabled ? "on" : "paused");
      const metaBits = [
        t.next_run_at ? `${zh ? "下次" : "next"} ${esc(t.next_run_at)}` : "",
        t.deliver ? `${zh ? "投递" : "to"} ${esc(t.deliver)}` : (zh ? "仅发件箱" : "outbox only"),
        t.expires_at ? `${zh ? "截止" : "until"} ${esc(t.expires_at.slice(0,10))}` : "",
        t.failures ? `${t.failures} ${zh ? "次失败" : "failed"}` : "",
        t.missed ? (zh ? `错过 ${t.missed} 次` : `missed ${t.missed}`) : "",
      ].filter(Boolean).join(" · ");
      const btns = `
        <button class="btn btn-secondary btn-sm" onclick="scheduleAct('${t.enabled?'pause':'resume'}',${t.id})">${zh ? (t.enabled ? "暂停" : "继续") : (t.enabled ? "Pause" : "Resume")}</button>
        <button class="btn btn-secondary btn-sm" onclick="scheduleAct('run',${t.id})">${zh ? "立即执行" : "Run now"}</button>
        <button class="btn btn-secondary btn-sm" onclick="scheduleAct('remove',${t.id})">${zh ? "删除" : "Delete"}</button>`;
      return uiCard(`
        <div class="lx-entity-head">
          <div class="lx-entity-head-l">
            <code class="lx-entity-code">#${t.id}</code>
            ${uiBadge(esc(t.schedule), "value")}
          </div>
          ${uiBadge(state, t.enabled ? "ok" : "neutral")}
        </div>
        <div class="lx-entity-desc">${esc(t.prompt)}</div>
        <div class="lx-sched-meta">${metaBits}</div>
        ${t.last_error?`<div class="lx-sched-err">${zh ? "上次错误：" : "last error: "}${esc(scheduleMessage(t.last_error, zh))}</div>`:""}
        ${t.last_delivery_error?`<div class="lx-sched-err">${zh ? "投递失败：" : "delivery failed: "}${esc(scheduleMessage(t.last_delivery_error, zh))}</div>`:""}
        <div class="lx-entity-foot lx-sched-acts">${btns}</div>`,
        {cls:"lx-entity-card lx-sched-card", size:"sm"});
    }).join("");
    h += `<div class="lx-card-grid lx-card-grid-2">${cards}</div>`;
  }
  h += `<div class="lx-sec-head"><h2>${zh ? "新建定时任务" : "New task"}</h2></div>`;
  h += uiCard(`
    <div class="lx-sched-form">
      <input id="sch-prompt" class="lx-sched-in-prompt" placeholder="${zh ? "要问什么，例如：给我今天的日程" : "what to ask, e.g. 给我今天的日程"}">
      <input id="sch-when" class="lx-sched-in-when" placeholder="${zh ? "每天 07:30 / 每 2 小时" : "每天 07:30 / every 2h"}">
      <input id="sch-until" class="lx-sched-in-until" placeholder="${zh ? "截止到 2026-12-05（可选）" : "until 2026-12-05 (optional)"}">
      <button class="btn btn-primary btn-sm" onclick="scheduleCreate()">${zh ? "添加" : "Add"}</button>
    </div>`, {cls:"lx-sched-create", size:"sm"});
  return h;
}

function scheduleMessage(message, zh){
  if (!zh || !message) return message || "";
  const s = String(message);
  let m;
  if (s === "a schedule is required, e.g. '每天 07:30' or 'every 2h'")
    return "需要填写计划时间，例如 '每天 07:30' 或 'every 2h'";
  if ((m = s.match(/^could not read the schedule '(.+)'\. Try: .+$/)))
    return `无法识别计划 '${m[1]}'。可以试试：每天 07:30、工作日 09:00、每小时、every 30m、every 2h`;
  if ((m = s.match(/^could not read '(.+)' as a duration \(try 30m or 2h\)$/)))
    return `无法把 '${m[1]}' 识别为时长（试试 30m 或 2h）`;
  if (s === "a schedule shorter than a minute is not supported") return "不支持短于一分钟的计划";
  if ((m = s.match(/^a time is required, e\.g\. '每天 07:30' \(got '(.+)'\)$/)))
    return `需要填写时间，例如 '每天 07:30'（收到的是 '${m[1]}'）`;
  if ((m = s.match(/^could not read '(.+)' as a time \(try 07:30\)$/)))
    return `无法把 '${m[1]}' 识别为时间（试试 07:30）`;
  if ((m = s.match(/^'(.+)' is not a time of day$/))) return `'${m[1]}' 不是有效的时间`;
  if ((m = s.match(/^unknown schedule '(.+)'$/))) return `未知的计划 '${m[1]}'`;
  if (s === "a task needs a prompt — what should Lingxi do?") return "任务需要填写 prompt —— 想让 Lingxi 做什么？";
  if ((m = s.match(/^could not read '(.+)' as a date \(try 2026-12-05\)$/)))
    return `无法把 '${m[1]}' 识别为日期（试试 2026-12-05）`;
  if (s === "delivery failed") return "投递失败";
  if (s === "no channel given (result kept in the outbox)") return "未指定渠道（结果保存在发件箱中）";
  if ((m = s.match(/^(.+) is not running right now, so nothing was pushed \(channels currently up: (.*); the result is in the outbox\)$/)))
    return `${m[1]} 当前未运行，因此没有推送（当前运行的渠道：${m[2]}；结果保存在发件箱中）`;
  if ((m = s.match(/^delivery failed: (.+)$/))) return `投递失败：${m[1]}`;
  if ((m = s.match(/^(.+) delivery failed: (.+)$/))) return `${m[1]} 投递失败：${m[2]}`;
  return s;
}

async function scheduleAct(action, id){
  const zh = typeof langZh === "function" && langZh();
  if (action === "remove" && typeof window !== "undefined" && typeof window.confirm === "function"
      && !window.confirm(zh ? `删除定时任务 #${id}？` : `Delete scheduled task #${id}?`)) return;
  const r = await postJSON("/api/schedule", {action, id});
  if (r.error) toast(scheduleMessage(r.error, zh));
  await refresh();
}

async function scheduleCreate(){
  const zh = typeof langZh === "function" && langZh();
  const prompt = (document.getElementById("sch-prompt")||{}).value || "";
  const when = (document.getElementById("sch-when")||{}).value || "";
  const untilRaw = (document.getElementById("sch-until")||{}).value || "";
  const until = (untilRaw.match(/\d{4}-\d{2}-\d{2}/)||[""])[0];
  if (!prompt.trim() || !when.trim()) { toast(zh ? "需要填写任务内容和时间" : "prompt and schedule are required"); return; }
  const r = await postJSON("/api/schedule", {action:"create", prompt, schedule:when, until});
  if (r.error) toast(scheduleMessage(r.error, zh));
  await refresh();
}

async function toggleChannel(key, disabled){
  const zh = typeof langZh === "function" && langZh();
  const r = await postJSON("/api/channels", {channel: key, disabled});
  if (!r.ok) { toast(zh ? (connectionMessage(r.error, zh) || "切换失败") : (r.error || "Switch failed")); }
  else { editing = false; await refresh(); }
}

function connectInChat(key){
  const input = document.getElementById("dmsg");
  if (!input) return;
  document.body.classList.remove("dock-closed");
  input.value = `/connect ${key}`;
  sendChat(input);
}

function connectionsGrid(items, mcpItems = []){
  const zh = typeof langZh === "function" && langZh();
  const grouped = Object.fromEntries(CONNECTION_GROUPS.map(group => [group, []]));
  // A registry row that an MCP card stands for (treg's key) is drawn once, as
  // that MCP card; its dialog is still the registry row's.
  const drawnAsMcp = new Set(mcpItems.map(item => item.key));
  items.filter(item => !drawnAsMcp.has(item.key))
    .forEach(item => grouped[connectionDisplayGroup(item)].push(connectionCard(item)));
  mcpItems.forEach(item => grouped[connectionDisplayGroup(item)].push(mcpConnectionCard(item)));
  return CONNECTION_GROUPS.map(group => `<section class="connsection">
    <h2>${zh ? (CONNECTION_GROUP_LABELS_ZH[group] || group) : group}</h2>
    <div class="provgrid conngrid">${grouped[group].join("")}</div>
  </section>`).join("");
}

// The connection dialog. openDialog (ui.js) owns the <dialog>: Escape and a
// click on the scrim close it natively, and onClose tidies up however it closed.
function openConnectionModal(key){
  const zh = typeof langZh === "function" && langZh();
  const item = ((D && D.connections) || []).find(connection => connection.key === key);
  if (!item) return;
  markEditing();
  const display = connectionStatusDisplay(item.status);
  const status = item.status || {};
  const fields = item.fields.map(field => connectionField(item.key, field)).join("");
  const setup = (item.install_command || item.setup_url) ? uiNotice("note", `
        ${item.install_command?`<code>${esc(item.install_command)}</code>`:""}
        ${item.setup_url?`<a href="${esc(item.setup_url)}" target="_blank" rel="noopener noreferrer">${zh ? "设置指南 ↗" : "Setup guide ↗"}</a>`:""}`) : "";
  const displayName = connectionName(item, zh);
  const d = openDialog(`<div data-connection="${esc(item.key)}">
      <header class="connmodal-head">
        <img class="provlogo connlogo" src="/static/logos/connections/${esc(item.key)}.svg" alt="">
        <div class="connmodal-title">
          <h3 id="connection-modal-title">${esc(displayName)}</h3>
          <div class="connstatus ${display.className}" id="connection-modal-status"><span class="conndot"></span>${esc(display.label)}</div>
        </div>
        ${uiButton(zh ? "关闭" : "Close", {level: "tertiary", size: "sm", cls: "connmodal-close", onclick: "closeConnectionModal()", attrs: `aria-label="${zh ? "关闭" : "Close"}"`})}
      </header>
      <p class="conndesc connmodal-desc">${esc(connectionWhat(item, zh))}</p>
      <div class="connmodal-meta">
        <span id="connection-modal-status-detail">${esc(connectionMessage(status.message, zh) || "")}</span>
        <span id="connection-modal-checked">${status.checked_at?(zh ? `上次检查 ${esc(status.checked_at)}` : `Last checked ${esc(status.checked_at)}`):""}</span>
      </div>
      ${setup}
      <div class="connection-fields">${fields}</div>
      <div class="dialog-foot">
        <span class="connmodal-message" id="connection-msg-${esc(item.key)}" aria-live="polite"></span>
        ${uiButton(zh ? "保存" : "Save", {level: "primary", onclick: `saveConnection('${esc(item.key)}')`})}
        ${uiButton(zh ? "测试连接" : "Test connection", {level: "secondary", onclick: `testConnection('${esc(item.key)}')`})}
      </div>
    </div>`, {label: displayName, onClose: () => {
      editing = false;
      if (activeView === "connections") render();
    }});
  // openDialog focuses the first control, which is Close; start on a field instead.
  d.querySelector(".connection-fields input, .connection-fields select")?.focus();
}

function closeConnectionModal(){
  closeDialog();
}

// Escape is native to <dialog> now; kept for anything that still calls it.
function connectionModalKeydown(event){
  if (event.key === "Escape") closeConnectionModal();
}

// Overview's run summary shares the single renderers: TaskTop's ordered
// RunLine when tasktop.js is loaded, else the hero flow card from
// contextviz.js. The old standalone run-flow markup is no longer duplicated.
function overviewRunStepsCard(){
  const zh = typeof langZh === "function" && langZh();
  const title = `<div class="lx-sec-head"><h2>${zh ? "运行步骤" : "Run steps"}</h2></div>`;
  if (typeof runLineHtml === "function" && typeof RUNFLOW !== "undefined" && RUNFLOW){
    try {
      return `${title}<section class="lx-overview-tasktop" id="lx-overview-tasktop" aria-label="${zh ? "运行步骤流" : "Run line"}">${runLineHtml(RUNFLOW)}</section>`;
    } catch (e) { /* fall through to the shared hero card */ }
  }
  if (typeof lxHeroFlowInner === "function"){
    return `${title}<div class="lx-hero-card lx-overview-flow" id="lx-overview-flow">${lxHeroFlowInner()}</div>`;
  }
  return "";
}

const VIEWS = {
  models(d){
    // Provider card grid (logo / status dot / edit / enable-disable). Editing
    // happens in a modal opened from a card; both live in js/models.js.
    return modelsGrid(d);
  },
  connections(d){
    const zh = typeof langZh === "function" && langZh();
    const items = d.connections || [], mcpItems = d.mcp_connections || [];
    return items.length || mcpItems.length ? connectionsGrid(items, mcpItems)
      : uiCard(`<span class="empty">${zh ? "尚未注册任何集成。" : "No integrations registered."}</span>`);
  },
  // Gateway: ONE unified conversation across every channel (dashboard, telegram,
  // voice, cli) — the same loop + memory answer all of them. Each message is
  // tagged with where it came in, Hermes-style. You type in the dock on the right.
  // Gateway = an INBOX of conversations (like Slack/Intercom): one row per
  // conversation, tagged with its channel(s). Click one to open it in the chat
  // dock (the active thread). No longer a flat stream that duplicates the dock.
  gateway(d){
    const zh = typeof langZh === "function" && langZh();
    const sessions = d.sessions || [];
    const totalMsgs = sessions.reduce((acc, s) => acc + (Number(s.messages) || 0), 0);
    const preview = s => {
      const text = s.last || "";
      if (!zh) return text || "No preview available";
      return text.replace(/^you:\s*/, "你：").replace(/^lingxi:\s*/, "灵犀：") || "暂无消息预览";
    };
    let h = uiStatBand([
      {label: zh ? "跨渠道会话" : "Conversations", value: sessions.length},
      {label: zh ? "累计消息" : "Total messages", value: totalMsgs},
    ]);
    h += `<div class="lx-meta-strip"><span>${zh
      ? "所有渠道（桌面端、Telegram、语音、终端）统一汇聚于此，点击任意会话卡片即可在对话区打开。"
      : "Every conversation across web, Telegram, voice and CLI — answered by the same brain. Click any card to open in Chat."}</span></div>`;
    if (!sessions.length)
      return h + uiCard(`<span class="empty">${zh ? "暂无会话记录 — 在对话区发一条消息开始吧" : "no conversations yet — say something in the chat dock"}</span>`);
    const cards = sessions.map(s => {
      const active = s.id === SESSION;
      return uiCard(`
        <div class="lx-entity-head">
          <div class="lx-gw-tags">${gwTags(s)}</div>
          ${active ? uiBadge(zh ? "当前打开" : "active", "ok") : `<span class="meta">${sessionMeta(s)}</span>`}
        </div>
        <div class="lx-entity-title lx-clamp-1">${esc(s.title || s.id)}</div>
        <div class="lx-entity-desc lx-clamp-2">${esc(preview(s))}</div>
        <div class="lx-entity-foot">
          <span class="lx-entity-src">${active ? sessionMeta(s) : esc(s.id)}</span>
          ${uiButton(zh ? "打开对话" : "Open", {level: active ? "primary" : "secondary", size: "sm", onclick: `openConversation('${esc(s.id)}')`})}
        </div>`, {cls: "lx-entity-card lx-gw-card" + (active ? " is-active" : ""), size: "sm"});
    }).join("");
    return h + `<div class="lx-card-grid lx-card-grid-2">${cards}</div>`;
  },
  overview(d){
    const zh = typeof langZh === "function" && langZh();
    const s = d.stats;
    const u = d.usage || {total_cost:0};
    const hasBilled = Number(u.billed_calls) > 0;
    const hasAllowance = Number(u.allowance_calls) > 0;
    const spendBase = hasAllowance
      ? (zh ? `额度 ${money(u.total_allowance || 0)} · 实扣 ${money(u.total_billed || 0)}`
            : `allowance ${money(u.total_allowance || 0)} · billed ${money(u.total_billed || 0)}`)
      : (hasBilled
        ? (zh ? `实扣 ${money(u.total_billed || 0)} · 标价 ${money(u.total_cost || 0)}`
              : `billed ${money(u.total_billed || 0)} · list ${money(u.total_cost || 0)}`)
        : (u.cache_hit_pct != null
          ? (zh ? `缓存命中 ${u.cache_hit_pct}%（${Number(u.cache_reported_calls) || 0} 次有报告）· 净省 ${money(u.cache_savings || 0)}`
                : `cache ${u.cache_hit_pct}% (${Number(u.cache_reported_calls) || 0} reported) · net saved ${money(u.cache_savings || 0)}`)
          : (zh ? "全部时间 · 按标价估算" : "all-time · list estimate")));
    const unpriced = Number(u.unpriced_calls) || 0;
    const spendSub = unpriced
      ? `${spendBase}${zh ? ` · ${unpriced} 次未定价` : ` · ${unpriced} unpriced`}`
      : spendBase;
    return `${memoryChoiceCard(d)}${uiStatBand([
        {label: zh ? "累计开销（标价）" : "spent (list)", value:money(u.total_cost), sub:spendSub, tone:"ok"},
        {label: zh ? "平均耗时" : "avg turn", value:secs(s.latency_avg)},
        {label: zh ? "总轮次" : "turns", value:s.turns},
        {label: zh ? "工具调用" : "tool calls", value:s.tool_calls},
        {label: zh ? "语义事实" : "facts", value:d.facts.length},
        {label: zh ? "日历日程" : "events", value:d.calendar.length},
      ])}
    <div class="lx-sec-head">
      <h2>${zh ? "交互式系统架构图 — 点击任意节点跳转或查看实时状态" : "Interactive architecture — click any node"} <span class="arch-status"></span></h2>
    </div>
    ${archSVG(d)}
    ${overviewRunStepsCard()}
    <div class="lx-sec-head"><h2>${zh ? "检索闸门 — 核心记忆路由决策" : "Retrieval gate — the hero decision"}</h2></div>
    ${gateSplit(s)}
    <div class="lx-sec-head"><h2>${zh ? "工作流图 — 结构化任务路由" : "Graph workflows — when a turn needs shape"}</h2></div>
    ${graphPanel(d)}
    <div class="lx-sec-head"><h2>${zh ? "最近一轮对话" : "Latest turn"}</h2></div>
    ${d.turns.length?turnCard(d.turns[0]):uiCard(`<span class="empty">${zh ? "还没有对话 —— 先和 Lingxi 说句话" : "no turns yet — talk to Lingxi first"}</span>`)}`;
  },
  loop(d){
    const zh = typeof langZh === "function" && langZh();
    const turns = d.turns || [];
    const s = d.stats || {};
    let h = uiStatBand([
      {label: zh ? "已记录轮次" : "Recorded turns", value: turns.length},
      {label: zh ? "平均耗时" : "Avg latency", value: secs(s.latency_avg)},
      {label: zh ? "工具调用" : "Tool calls", value: s.tool_calls || 0},
      {label: zh ? "工具异常" : "Tool errors", value: s.tool_errors || 0},
    ]);
    h += `<div class="lx-sec-head"><h2>${zh ? "主循环执行轨迹" : "Loop execution history"}</h2></div>`;
    return h + (turns.length ? `<div class="lx-loop-stack">${turns.map(turnCard).join("")}</div>` : uiCard(`<span class="empty">${zh ? "还没有对话" : "no turns yet"}</span>`));
  },
  // Graph workflows: the loop's sibling. The chart is rendered from the
  // engine's own describe() (served in d.graph.workflows) so it can never
  // show a shape the engine doesn't run.
  graph(d){
    const zh = typeof langZh === "function" && langZh();
    const g = d.graph || {enabled:false, workflows:[], stats:{quick:0, full:0}};
    const tot = (g.stats.quick || 0) + (g.stats.full || 0);
    let h = uiStatBand([
      {label: zh ? "自动分诊路由" : "Triage routing", value: g.enabled ? (zh ? "已开启" : "On") : (zh ? "已关闭" : "Off"), tone: g.enabled ? "ok" : ""},
      {label: zh ? "工作流数量" : "Workflows", value: (g.workflows || []).length},
      {label: zh ? "快速通道" : "Quick route", value: g.stats.quick || 0},
      {label: zh ? "完整主循环" : "Full loop", value: g.stats.full || 0},
    ]);
    if (!g.enabled)
      h += uiNotice("note", `<b>${zh ? "自动工作流路由当前已关闭" : "Automatic graph routing is Off"}</b> — ${zh
        ? `当前每轮均运行经典主循环。可在设置中心的「行为与工作流」开启，或设置 <code>LINGXI_GRAPH_WORKFLOWS=1</code>。`
        : `every turn currently runs the classic loop. Enable it in Behaviour settings or set <code>LINGXI_GRAPH_WORKFLOWS=1</code>.`}`,
        uiButton(zh ? "前往设置" : "Open Settings", {level: "secondary", size: "sm", onclick: "openSettingsModal('behaviour')"}));
    if (typeof graphTopCard === "function"){
      h += `<div class="lx-sec-head"><h2>${zh ? "实时任务拓扑" : "Live task topology"} <span class="meta">${zh ? "图 / 树 · 可折叠已结算分支" : "Graph / Tree · fold settled branches"}</span></h2></div>`;
      h += graphTopCard();
    }
    const NOTE = {
      triage: zh
        ? `<b>每条消息都会自动运行。</b> 受 graph-workflows 开关控制。
        实线箭头 = 总是执行，虚线 = 路由器的选择。<code>full_agent</code> 是作为单个节点运行的
        普通主循环 —— 工作流不会取代主循环，只是安排对它的调用。`
        : `<b>Runs itself, on every message.</b> Gated by the graph-workflows flag.
        Solid arrows = always, dashed = the router's choice. <code>full_agent</code> is the
        ordinary loop running as one node — a graph does not replace the loop, it arranges calls to it.`,
      gather: zh
        ? `<b>由你手动启动时运行</b> —— <code>make gather</code> 或下方按钮 —— 完全不受该开关影响。
        四项扫描彼此没有依赖，因此引擎会把它们放在同一波次里并行运行，而不是依次运行。
        它只提出建议、从不执行操作；摘要会放进发件箱供你查看。`
        : `<b>Runs when you start it</b> — <code>make gather</code> or the button below — and
        ignores the flag entirely. The four scans have no dependencies on each other, so the engine
        runs them in ONE WAVE: together, not in turn. It proposes and never acts; the digest lands
        in the outbox for you to read.`,
    };
    (g.workflows || []).forEach(w => {
      if (!w) return;
      const extra = w.name === "triage" && tot
        ? (zh ? ` · 目前快速 ${g.stats.quick} 次 / 完整 ${g.stats.full} 次` : ` · ${g.stats.quick} quick / ${g.stats.full} full so far`) : "";
      const wname = zh ? ({triage: "分诊", gather: "汇总"}[w.name] || w.name) : w.name;
      h += `<div class="lx-sec-head"><h2>${esc(wname)} — ${zh ? "实时拓扑" : "live topology"} <span class="arch-status"></span></h2></div>`;
      h += uiCard(`${graphSVG(w)}
        <div class="lx-graph-note">${NOTE[w.name] || ""}${extra} ·
        ${zh ? "由引擎自己的 <code>describe()</code> 绘制，因此这张图不会和代码脱节" : "drawn from the engine's own <code>describe()</code>, so this picture cannot drift from the code"}</div>`, {cls: "lx-graph-card"});
      if (w.name === "gather") h += graphRunPanel();
    });
    const gturns = (d.turns||[]).filter(t => t.graph && t.graph.route);
    h += `<div class="lx-sec-head"><h2>${zh ? "图路由执行记录" : "Graph turns"}</h2></div>`;
    h += gturns.length
      ? `<div class="lx-card-grid lx-card-grid-2">` + gturns.slice(0,20).map(t => uiCard(`
          <div class="lx-entity-head">
            ${uiBadge(zh
              ? `工作流 · ${t.graph.route === "quick" ? "快速" : t.graph.route === "full" ? "完整" : esc(t.graph.route)}`
              : `graph · ${esc(t.graph.route)}`, t.graph.route==="quick" ? "neutral" : "value")}
            <span class="meta">${esc(t.graph.reason||"")}</span>
          </div>
          <div class="lx-entity-title lx-clamp-1">${esc(t.user_message)}</div>
          <div class="r lx-graph-reply">${renderMarkdown(t.reply||"")}</div>`, {cls: "lx-entity-card", size: "sm"})).join("") + `</div>`
      : uiCard(`<span class="empty">${zh
          ? (g.enabled
              ? "还没有工作流轮次 —— 在对话里说声“谢谢！”，看它走快速通道"
              : "还没有工作流轮次 —— 先把开关打开")
          : `no graph turns yet — ${g.enabled
              ? 'say "thanks!" in the chat and watch it take the quick door'
              : "switch the flag on first"}`}</span>`);
    return h;
  },
  memory(d, sub){
    const zh = typeof langZh === "function" && langZh();
    sub = sub || "overview";
    const tabs = [["overview",zh ? "概览" : "Overview"],["semantic",zh ? "语义记忆" : "Semantic",d.facts.length],
      ["episodic",zh ? "情景记忆" : "Episodic",d.episodes.length],["skills",zh ? "程序技能" : "Skills",d.skills.length],
      ["soul",zh ? "人格" : "SOUL"],["consolidation",zh ? "记忆整理" : "Consolidation",d.chat_pending]];
    let h = subtabBar("memory", tabs, sub);
    if (sub==="semantic") return h + memSemantic(d);
    if (sub==="episodic") return h + memEpisodic(d);
    if (sub==="skills") return h + memSkills(d);
    if (sub==="soul") return h + memSoul(d);
    if (sub==="consolidation") return h + memConsolidation(d);
    return h + memOverview(d);
  },
  settings(d){
    const zh = typeof langZh === "function" && langZh();
    const st = d.settings || {providers:[]};
    return `<h2>${zh ? "实验性工具" : "Experimental tools"}</h2>${uiCard(`
      <div class="meta" style="margin-bottom:var(--space-2)">${zh ? "可选启用：在对话中把编程任务委托给本地子代理。" : "Opt in to local coding delegation for chat."}</div>
      <label class="fld">${zh ? "子代理委托" : "Sub-agent delegation"}<select id="set-experimental" onfocus="markEditing()">
        <option value="" ${!st.experimental?"selected":""}>${zh ? "关闭" : "off"}</option>
        <option value="1" ${st.experimental?"selected":""}>${zh ? "开启" : "on"}</option>
      </select></label>
      ${uiButton(zh ? "保存" : "Save", {level: "primary", onclick: "saveSettings()"})}<span class="meta" id="set-msg"></span>`)}
    <h2>${zh ? "工作流" : "Graph workflows"}</h2>${uiCard(`
      <div class="meta" style="margin-bottom:var(--space-2)">${zh
        ? `默认关闭。开启后，<b>每条</b>消息都会先经过工作流分诊：一个小模型在并行加载今天日程的同时对消息分类 —— 琐碎消息由小模型快速回复，真实任务则把与平时完全相同的循环作为节点运行。这个开关只控制自动入口 —— 按名称调用的工作流（<code>/gather</code>）无论开关如何都会运行。任何失败都会回退到普通主循环。可在 ${uiLink("工作流", "#graph")} 页实时查看。`
        : `Off by default. When on, <b>every</b> message is triaged
        through a graph first: a small model classifies it while today's calendar loads in parallel — trivial
        messages get a fast small-model reply, real tasks run the exact same loop as a node. This flag governs
        the AUTOMATIC door only — workflows you call by name (<code>/gather</code>) run either way. Any
        failure fails open to the plain loop. Watch it live on the
        ${uiLink("Graph", "#graph")} tab.`}</div>
      <label class="fld">${zh ? "优先分诊的轮次" : "Triage-first turns"}
        <select id="set-graph-workflows" onfocus="markEditing()">
          <option value="" ${!st.graph_workflows?"selected":""}>${zh ? "关闭 —— 每轮都运行经典主循环（默认）" : "off — every turn runs the classic loop (default)"}</option>
          <option value="1" ${st.graph_workflows?"selected":""}>${zh ? "开启 —— 分诊工作流为每条消息选择路由" : "on — triage graph routes each message"}</option>
        </select></label>
      <div style="margin-top:var(--space-3)">${uiButton(zh ? "保存并切换" : "Save &amp; switch", {level: "primary", onclick: "saveSettings()"})}
        <span class="meta" style="margin-left:var(--space-2)">${zh ? "在进程内重建智能体 —— 无需重启" : "rebuilds the agent in-process — no restart"}</span></div>
    `)}`;
  },
  tools(d, sub){
    const zh = typeof langZh === "function" && langZh();
    const t = d.tools || {catalog:[], mcp:{configured:false,servers:[],live:false}, apple_on:false, presets:[], planned:[]};
    sub = sub || "available";
    const sched = d.schedule || {tasks:[]};
    const tabs = [["available",zh ? "可用" : "Available",t.catalog.length],["results",zh ? "结果" : "Results"],
      ["mcp","MCP",t.mcp.servers.length||null],["schedule",zh ? "定时任务" : "Schedule",sched.tasks.length||null]];
    let h = subtabBar("tools", tabs, sub);
    if (sub === "results") return h + toolsResults(d);
    if (sub === "mcp") return h + toolsMCP(t);
    if (sub === "schedule") return h + scheduleView(sched);

    const SRC = TOOL_SOURCE_ORDER.map(k => [k, toolSourceLabel(k, zh)]);
    const srcLabelMap = Object.fromEntries(SRC);
    const catalog = Array.isArray(t.catalog) ? t.catalog : [];
    const planned = Array.isArray(t.planned) ? t.planned : [];

    // Summary KPI band
    h += uiStatBand([
      {label: zh ? "可用工具" : "Available tools", value: catalog.length, tone: "ok"},
      {label: zh ? "MCP 服务" : "MCP servers", value: (t.mcp && t.mcp.servers ? t.mcp.servers.length : 0)},
      {label: zh ? "定时任务" : "Scheduled tasks", value: sched.tasks.length},
      {label: zh ? "规划中" : "Coming soon", value: planned.length},
    ]);

    const appleNote = t.apple_on ? "" : (zh
      ? "Apple 工具已关闭（设置 <code>LINGXI_APPLE_TOOLS=1</code> 可启用）。"
      : "Apple tools are off (set <code>LINGXI_APPLE_TOOLS=1</code>). ");
    const notes = `${appleNote}${toolSwitches(t)}`.trim();
    if (notes) h += uiNotice("note", zh
      ? `${notes} 更多连接请查看 ${uiLink("MCP", "#tools/mcp")} 页面。`
      : `${notes} ${uiLink("MCP", "#tools/mcp")}.`);

    // Build filter categories dynamically from available tools
    const catCounts = new Map();
    catalog.forEach(c => {
      const k = srcLabelMap[c.source] ? c.source : "other";
      catCounts.set(k, (catCounts.get(k) || 0) + 1);
    });
    const pills = [
      ["all", zh ? "全部" : "All", catalog.length + planned.length],
      ...SRC.filter(([k]) => catCounts.has(k)).map(([k, lbl]) => [k, lbl, catCounts.get(k)]),
      ...(planned.length ? [["planned", zh ? "即将推出" : "Coming soon", planned.length]] : []),
    ];
    const activeCat = pills.some(([k]) => k === toolFilterCat) ? toolFilterCat : "all";
    const pillHtml = pills.map(([k, lbl, cnt]) =>
      `<button type="button" class="lx-cat-pill${k === activeCat ? " on" : ""}" data-tool-cat="${esc(k)}" onclick="selectToolCat('${esc(k)}')">${esc(lbl)}<span>${cnt}</span></button>`
    ).join("");

    h += `<div class="lx-filter-bar lx-filter-bar-col">
      <div class="lx-filter-search-row">
        <input type="search" id="tool-search" class="lx-search-input" value="${esc(toolFilterQuery)}"
          placeholder="${zh ? "搜索工具名称或功能简介…" : "Search tools by name or description…"}"
          aria-label="${zh ? "搜索工具" : "Search tools"}"
          oninput="filterTools(this.value)">
        <span class="lx-filter-count" id="tool-filter-count"></span>
      </div>
      <div class="lx-cat-pills" role="tablist">${pillHtml}</div>
    </div>`;

    const allCards = [];
    catalog.forEach((c, idx) => {
      const catKey = srcLabelMap[c.source] ? c.source : "other";
      const catLabel = srcLabelMap[catKey] || catKey;
      const zhDesc = (zh && c.source !== "mcp") ? (TOOL_DESC_ZH[c.name] || "") : "";
      const extraHay = zh ? `${zhDesc} ${TOOL_SOURCE_EN[catKey] || ""}` : "";
      const hidden = !_toolMatchesFilter(c.name, c.description, catKey, activeCat, toolFilterQuery, extraHay);
      const hay = [c.name, c.description, zhDesc, catLabel, zh ? (TOOL_SOURCE_EN[catKey] || "") : ""].filter(Boolean).join(" ").toLowerCase();
      allCards.push(`<div class="lx-tool-slot" data-tool-cat="${esc(catKey)}" data-tool-hay="${esc(hay)}"${hidden ? " hidden" : ""}>` +
        uiCard(`
          <div class="lx-entity-head">
            <code class="lx-entity-code">${esc(c.name)}</code>
            ${uiBadge(esc(catLabel), "neutral")}
          </div>
          ${toolDescriptionHtml(c, zh, "lx-entity-desc lx-clamp-2")}
          <div class="lx-entity-foot">
            <span class="lx-entity-src">${zh ? "已就绪" : "Ready"}</span>
            ${uiButton(zh ? "详情" : "Details", {level: "tertiary", size: "sm", onclick: `openToolDetail(${idx},false)`})}
          </div>`, {cls: "lx-entity-card lx-tool-card", size: "sm"}) + `</div>`);
    });
    planned.forEach((p, idx) => {
      const pdesc = zh ? (TOOL_DESC_ZH[p.name] || p.description) : p.description;
      const hidden = !_toolMatchesFilter(p.name, p.description, "planned", activeCat, toolFilterQuery, zh ? `${pdesc || ""} 即将` : "");
      const hay = [p.name, p.description, zh ? pdesc : "", p.box || "", zh ? "即将" : ""].filter(Boolean).join(" ").toLowerCase();
      allCards.push(`<div class="lx-tool-slot" data-tool-cat="planned" data-tool-hay="${esc(hay)}"${hidden ? " hidden" : ""}>` +
        uiCard(`
          <div class="lx-entity-head">
            <code class="lx-entity-code">${esc(p.name)}</code>
            ${uiBadge(zh ? `即将 · ${esc(p.box)}` : `soon · ${esc(p.box)}`, "warn")}
          </div>
          <div class="lx-entity-desc lx-clamp-2">${esc(pdesc)}</div>
          <div class="lx-entity-foot">
            <span class="lx-entity-src">LINGXI_EXPERIMENTAL=1</span>
            ${uiButton(zh ? "详情" : "Details", {level: "tertiary", size: "sm", onclick: `openToolDetail(${idx},true)`})}
          </div>`, {cls: "lx-entity-card lx-tool-card toolcard-soon", size: "sm"}) + `</div>`);
    });

    h += allCards.length
      ? `<div class="lx-card-grid lx-card-grid-3" id="lx-tool-grid">${allCards.join("")}</div>`
      : uiCard(`<span class="empty">${zh ? "暂无可用工具" : "No tools available"}</span>`);
    return h;
  },
  database(d, sub){
    // The persistence layer itself — one SQLite file, real tables, FTS5 index.
    // "Data" in the nav (plainer than "state.db"), but we keep saying state.db
    // because that's literally the filename you can open.
    const zh = typeof langZh === "function" && langZh();
    const db = d.db || {tables:[], all_tables:[], fts:[], size:0, path:""};
    const tables = db.tables || [];
    sub = sub || "overview";
    const tabs = [["overview",zh ? "概览" : "Overview"],
      ...tables.map(t => [t.name, t.name, t.count]),
      ...(window.lingxiDaemonMode ? [] : [["query",zh ? "SQL 控制台" : "SQL console"]])];
    let h = subtabBar("database", tabs, sub);
    if (sub === "query"){
      return h + (window.lingxiDaemonMode
        ? uiCard(`<span class="empty">${zh
            ? "桌面守护进程模式下已禁用 SQL 控制台；如需执行原始查询，请在本地打开 state.db。"
            : "SQL console is disabled in the desktop daemon; open state.db locally if you need raw queries."}</span>`)
        : dbQueryView());
    }
    if (sub !== "overview"){
      const t = tables.find(x => x.name === sub);
      if (!t) return h + uiCard(`<span class="empty">${zh ? "没有这张表" : "no such table"}</span>`);
      const notionNote = (t.name === "episodes" && d.episodes_source === "notion")
        ? (zh
            ? `<div class="meta" style="margin-bottom:var(--space-2)">情景记忆目前保存在 Notion 中 —— 请查看
                ${uiLink("记忆 ▸ 情景记忆", "#memory/episodic")}。
                下面这些行是 state.db 中的旧本地副本。</div>`
            : `<div class="meta" style="margin-bottom:var(--space-2)">Episodes currently live in Notion — see
                ${uiLink("Memory ▸ Episodic", "#memory/episodic")}.
                The rows below are the old local copy in state.db.</div>`) : "";
      return h + notionNote + `<div class="meta" style="margin-bottom:var(--space-2)">${esc(dbDesc(t.name, zh))}</div>` + dbTable(t);
    }
    const kb = (db.size/1024).toFixed(1);
    h += uiNotice("note", zh
      ? `<b>数据库 vs 记忆。</b> <span>这里是原始的持久层 —— 字面意义上的 SQLite 表。${uiLink("记忆", "#memory")} 是同一批行（事实、情景、技能、人格）的友好视图。同一个文件，两个高度。Hermes 使用 <code>MEMORY.md</code> 文件，Lingxi 使用这些可查询的表 —— 同时也会镜像出一份可读的 <code>MEMORY.md</code>。</span>`
      : `<b>Database vs Memory.</b> <span class="r">This is the raw persistence layer — the literal SQLite
      tables. The ${uiLink("Memory tab", "#memory")} is the friendly
      view of the same rows (facts, episodes, skills, persona). One file, two altitudes. Where Hermes
      uses a <code>MEMORY.md</code> file, Lingxi uses these queryable tables — and mirrors them to a
      readable <code>MEMORY.md</code> too.</span>`);
    h += uiCard(`
      <div class="u" style="font-family:var(--face-mono);font-size:var(--text-xs);word-break:break-all">${esc(db.path)}</div>
      <div class="meta">${zh
        ? `${kb} KB 磁盘占用 · SQLite + FTS5 · 可自行打开：<code>sqlite3 .lingxi-agent/state.db</code>`
        : `${kb} KB on disk · SQLite + FTS5 · open it yourself: <code>sqlite3 .lingxi-agent/state.db</code>`}</div>
      <div class="meta" style="margin-top:var(--space-2)">${reveal("state.db",zh ? "在文件管理器中定位 state.db" : "reveal state.db in Finder")} &nbsp;·&nbsp; ${reveal("",zh ? "打开 .lingxi 文件夹" : "open the .lingxi folder")}</div>`);
    h += `<h2>${zh ? "数据表 —— 点上面的标签，或这里的任意一行" : "Tables — click a tab above, or a row here"}</h2>`;
    h += table(zh ? ["数据表","行数","存了什么"] : ["table","rows","what it holds"], tables.map(t =>
      `<tr><td>${uiLink(`<code>${esc(t.name)}</code>`, `#database/${esc(t.name)}`)}</td>
        <td class="meta">${t.count}</td><td class="meta">${esc(dbDesc(t.name, zh))}</td></tr>`));
    h += `<h2>${zh ? "FTS5 —— 关键词索引" : "FTS5 — the keyword index"}</h2>` + uiCard(zh
      ? `这些 <code>*_fts</code> 虚拟表（以及 <code>*_fts_data</code>/<code>*_fts_idx</code> 影子表）让记忆可以按关键词检索 —— 不需要向量嵌入，也不需要向量数据库。这正是检索闸门查询的“关键词 top-k”。
      <div class="meta" style="margin-top:var(--space-2)">共 ${db.all_tables.length} 张表：${db.all_tables.map(t=>`<code>${esc(t)}</code>`).join(" ")}</div>`
      : `The <code>*_fts</code> virtual tables (and their
      <code>*_fts_data</code>/<code>*_fts_idx</code> shadows) make memory searchable by keyword — no embeddings,
      no vector DB. This is the "keyword top-k" the retrieval gate queries.
      <div class="meta" style="margin-top:var(--space-2)">all ${db.all_tables.length} tables: ${db.all_tables.map(t=>`<code>${esc(t)}</code>`).join(" ")}</div>`);
    return h;
  },
};
