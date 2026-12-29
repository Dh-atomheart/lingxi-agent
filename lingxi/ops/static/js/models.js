// lingxi dashboard — model picker/catalog/pins, and the remaining Settings toggle.
// Split out of app.js: classic <script>, shared global scope (no build
// step, no modules). Load order + rules: static/README.md.

async function saveSettings(){
  const zh = typeof langZh === "function" && langZh();
  const experimental = document.getElementById("set-experimental")?.value;
  const graph_workflows = document.getElementById("set-graph-workflows")?.value;
  document.getElementById("set-msg").textContent = zh ? "正在切换…" : "switching…";
  let r;
  try {
    r = await postJSON("/api/settings", {experimental, graph_workflows});
    document.getElementById("set-msg").textContent = r.error
      ? (zh ? "错误：" + r.error : "Error: " + r.error)
      : (zh ? "已保存。" : "Saved.");
  } finally {
    // Let the 5s refresh redraw the modal again after focus/edit holds.
    try { editing = false; } catch(e){ /* no global editing outside the page */ }
  }
}
function markEditing(){ editing = true; }

// --- model capability, unverified confirmation and manual probes -----------
const _modelTestsInFlight = new Set();

function modelBlockedForGate(m){
  return !!(m && (m.chat === false || m.tools === false));
}
function modelBlockedForMain(m){
  return !!(m && (m.chat === false || m.tools === false || m.blocked_for_main));
}
function modelBlockedText(m){
  const zh = typeof langZh === "function" && langZh();
  if (!m) return "";
  if (m.chat === false) return zh
    ? "这不是聊天模型（嵌入、音频、图像等），仅可查看，不能用于主循环或闸门。"
    : (m.blocked_reason || "This is not a chat model; it cannot run the loop or gate.");
  if (m.tools === false) return zh
    ? "目录标注它不支持工具调用；仅可查看，不能用于主循环或闸门。"
    : (m.blocked_reason || "Catalog says this model does not support tool calling; display only.");
  if (m.blocked_for_main) return zh
    ? "需要 OpenAI Responses API；当前 Chat Completions 适配器不能为 gpt-5.6 发送工具调用。"
    : (m.blocked_reason || "This model cannot run the main loop on Chat Completions.");
  return "";
}
function modelHasPassedProbe(m){
  return !!(m && m.probe && m.probe.ok === true
    && m.probe.tools_verified === true && m.probe.valid !== false);
}
function modelAckKey(provider, model){
  return "lingxi-unverified-ack:" + provider + ":" + model;
}
function modelAckGet(provider, model){
  try { return localStorage.getItem(modelAckKey(provider, model)) === "1"; }
  catch(e){ return false; }
}
function modelAckSet(provider, model){
  try { localStorage.setItem(modelAckKey(provider, model), "1"); } catch(e){ /* private mode */ }
}
function modelAckClear(provider, model){
  try { localStorage.removeItem(modelAckKey(provider, model)); } catch(e){ /* private mode */ }
}
function modelNeedsUnverifiedAck(provider, model, entry){
  if (modelBlockedForMain(entry) || modelHasPassedProbe(entry)) return false;
  return !modelAckGet(provider, model);
}
function modelEntryFor(provider, model){
  if (modelCatalog && modelCatalog.provider === provider && Array.isArray(modelCatalog.models)){
    const hit = modelCatalog.models.find(m => m.id === model);
    if (hit) return hit;
  }
  if (typeof _modalModels !== "undefined" && Array.isArray(_modalModels)
      && typeof _modalModelsProvider !== "undefined" && _modalModelsProvider === provider){
    const hit = _modalModels.find(m => m.id === model);
    if (hit) return hit;
  }
  const pinned = (typeof D !== "undefined" && D && D.settings && D.settings.pinned) || [];
  return pinned.find(p => p.provider === provider && p.model === model) || null;
}
function confirmMainModelSelection(provider, model){
  const zh = typeof langZh === "function" && langZh();
  const entry = modelEntryFor(provider, model) || {id: model};
  if (modelBlockedForMain(entry)){
    const text = modelBlockedText(entry);
    if (typeof toastMsg === "function") toastMsg(text);
    else if (typeof window !== "undefined" && typeof window.alert === "function") window.alert(text);
    return false;
  }
  if (!modelNeedsUnverifiedAck(provider, model, entry)) return true;
  const failed = entry.probe && entry.probe.ok === false;
  const msg = zh
    ? `模型 ${provider}:${model} 尚未通过真实测试${failed ? "（上次测试失败）" : ""}。\n\n可能出现不支持工具调用、已下线或参数不兼容。仍要把它设为主模型吗？`
    : `Model ${provider}:${model} has not passed a live test${failed ? " (its last test failed)" : ""}.\n\nIt may not support tools, may be retired or incompatible. Use it as the main model anyway?`;
  if (typeof window !== "undefined" && typeof window.confirm === "function" && !window.confirm(msg))
    return false;
  modelAckSet(provider, model);
  return true;
}
function modelHealthBadge(m){
  const zh = typeof langZh === "function" && langZh();
  if (m && m.probe && m.probe.valid === false)
    return uiBadge(esc(zh ? "测试已过期" : "test expired"), "neutral",
      (zh ? "需要重新测试：" : "Test again: ") + (m.probe.checked_at || ""));
  if (m && m.probe && m.probe.ok === true && m.probe.tools_verified === true)
    return uiBadge(esc(zh ? "主循环测试通过" : "loop test passed"), "ok",
      (zh ? "最近一次真实调用的时间：" : "Last live check: ") + (m.probe.checked_at || ""));
  if (m && m.probe && m.probe.ok === true)
    return uiBadge(esc(zh ? "仅连通，工具未验证" : "connected; tools untested"), "neutral",
      (zh ? "该历史记录只证明有内容返回。" : "This history proves content returned, not a tool call."));
  if (m && m.probe && m.probe.ok === false)
    return uiBadge(esc(zh ? "测试失败" : "test failed"), "bad", m.probe.error || (m.probe.checked_at || ""));
  if (modelBlockedForGate(m))
    return uiBadge(esc(zh ? "不可用" : "unavailable"), "bad", modelBlockedText(m));
  return uiBadge(esc(zh ? "未验证" : "untested"), "neutral",
    zh ? "尚未通过真实测试；这是历史结果而不是保证。" : "Not live-tested; a timestamped result is history, not a guarantee.");
}
function modelTestButton(provider, model, entry){
  const zh = typeof langZh === "function" && langZh();
  if (entry && modelBlockedForMain(entry)) return "";
  const busy = _modelTestsInFlight.has(provider + ":" + model);
  return uiButton(esc(busy ? (zh ? "测试中…" : "testing…") : (zh ? "测试" : "test")), {
    level: "tertiary", size: "sm",
    onclick: busy ? "" : `testModel('${esc(provider)}','${esc(model)}')`,
    title: zh ? "测试主循环兼容性：一次真实调用，可能计费"
              : "Test main-loop compatibility: one real call, may cost credits",
    attrs: busy ? 'disabled aria-busy="true"' : "",
  });
}

// Model picker: fill the settings datalist from /api/models (the active
// endpoint's live catalog; on OpenRouter each entry says free / tool support).
// Lingxi's loop needs tool calling, so tool-less models are labelled as such.
let modelCatalog = null;
async function loadModelList(){
  const zh = typeof langZh === "function" && langZh();
  const dl = document.getElementById("model-list");
  if (!dl) return;
  if (modelCatalog === null){
    try { modelCatalog = await (await fetch("/api/models")).json(); }
    catch(e){ modelCatalog = {models:[], listed:false}; }
  }
  const ms = modelCatalog.models || [];
  dl.innerHTML = ms.map(m => {
    const price = m.free ? (zh ? "免费" : "free")
      : (m.price_out != null ? `$${m.price_in}/$${m.price_out}${zh ? " 每百万 token" : " per M"}` : "");
    const tags = [price, m.tools === false ? (zh ? "仅对话" : "chat-only") : "", m.reasoning ? (zh ? "推理" : "reasoning") : "",
                  m.context ? Math.round(m.context/1000) + (zh ? "k 上下文" : "k ctx") : ""].filter(Boolean).join(" · ");
    return `<option value="${esc(m.id)}">${esc(tags)}</option>`;
  }).join("");
  const msg = document.getElementById("model-list-msg");
  if (!msg) return;
  if (modelCatalog.listed){
    const free = ms.filter(m=>m.free), freeTools = free.filter(m=>m.tools);
    msg.textContent = zh
      ? `${modelCatalog.endpoint} 上有 ${ms.length} 个模型` +
        (free.length ? ` · ${free.length} 个免费，其中 ${freeTools.length} 个支持工具调用（Lingxi 需要工具调用）` : "") +
        ` · 在上方输入即可搜索`
      : `${ms.length} models on ${modelCatalog.endpoint}` +
        (free.length ? ` · ${free.length} free, ${freeTools.length} of those tool-capable (Lingxi needs tool calling)` : "") +
        ` · type in the field above to search`;
  } else {
    msg.textContent = modelCatalog.error
      ? (zh ? `模型列表不可用：${modelCatalog.error}` : `model list unavailable: ${modelCatalog.error}`)
      : "";
  }
  renderCatalog();
}

// The catalog browser (shown when the endpoint lists models, i.e. OpenRouter):
// suggested picks per SLOT, a search + free/tools filter, and the full list
// grouped by vendor. Every row can go to either slot: "use" is the loop model
// (needs tool calling), "gate" is the small model (needs terse JSON, so
// reasoning models are steered away from it).
let catFilter = {q: "", free: false, tools: false};

function modelRow(m, st){
  const zh = typeof langZh === "function" && langZh();
  const cur = m.id === st.model, curGate = m.id === st.small_model;
  const isPinned = (st.pinned || []).some(p => p.provider === st.provider && p.model === m.id);
  const gateBlocked = modelBlockedForGate(m);
  const mainBlocked = modelBlockedForMain(m);
  const blockedWhy = modelBlockedText(m);
  const price = m.free ? (zh ? "免费" : "free")
    : (m.price_out != null ? `$${m.price_in}/$${m.price_out}${zh ? " 每百万 token" : " per M"}` : "");
  const tags = [price, m.context ? Math.round(m.context/1000) + (zh ? "k 上下文" : "k ctx") : "",
                m.supports_images ? "vision" : ""]
               .filter(Boolean).join(" · ");
  return `<div class="tool" style="display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);padding:calc(var(--spacing) * 1.5) var(--space-2)">
    <a class="pinstar ${isPinned?"on":""}" title="${isPinned
      ? (zh ? "已置顶到「你的模型」—— 点击取消置顶" : "pinned to Your models — click to remove")
      : (zh ? "置顶到「你的模型」（会显示在对话切换器中）" : "pin to Your models (shows in chat switcher)")}"
       ${mainBlocked ? 'aria-disabled="true"' : `onclick="pinModel('${esc(st.provider)}','${esc(m.id)}','${isPinned?"unpin":"pin"}')"`}>${isPinned?"★":"☆"}</a>
    <code style="flex:1;word-break:break-all">${esc(m.id)}</code>
    <span class="meta" style="margin:0;white-space:nowrap">${esc(tags)}</span>
    ${modelHealthBadge(m)}
    ${m.reasoning ? uiBadge(zh ? "推理" : "reasoning", "neutral", zh
        ? "回答前会先思考：适合主循环，但不适合闸门有限的小额 token 预算"
        : "thinks out loud before answering: fine for the loop, a poor fit for the gate's tiny token budget") : ""}
    ${gateBlocked ? `<span class="meta" style="margin:0" title="${esc(blockedWhy)}">${esc(zh ? "不可用" : "unavailable")}</span>`
      : curGate ? uiBadge(zh ? "闸门" : "gate", "ok")
              : uiButton(zh ? "闸门" : "gate", {level: "tertiary", size: "sm", onclick: "switchModel(this.dataset.id,true)",
                                  title: zh ? "用作闸门/摘要模型" : "use as the gate/summary model", attrs: `data-id="${esc(m.id)}"`})}
    ${cur ? uiBadge(zh ? "当前" : "current", "ok")
          : (mainBlocked ? `<span class="meta" style="margin:0" title="${esc(blockedWhy)}">${esc(zh ? "仅展示" : "view only")}</span>`
                               : uiButton(zh ? "使用" : "use", {level: "primary", size: "sm", onclick: "switchModel(this.dataset.id)",
                                                  attrs: `data-id="${esc(m.id)}"`}))}
    ${modelTestButton(st.provider, m.id, m)}
  </div>`;
}

// Slot suggestions are transparent heuristics over catalog metadata (tools,
// price, context, reasoning), NOT a quality leaderboard. Loop: tool-capable,
// free first, then biggest context. Gate: cheap non-reasoning instruct-style.
const GATE_HINT = /instruct|gemma|haiku|flash|mini|nano|lite|small/;
function loopPicks(ms){
  return ms.filter(m => m.tools)
           .sort((a,b) => (b.free - a.free) || ((b.context||0) - (a.context||0))).slice(0, 4);
}
function gatePicks(ms){
  return ms.filter(m => m.tools !== false && m.reasoning !== true
                        && (m.free || (m.price_out != null && m.price_out <= 1.5)))
           .sort((a,b) => (GATE_HINT.test(b.id) - GATE_HINT.test(a.id))
                        || (b.free - a.free) || ((a.price_out||99) - (b.price_out||99))).slice(0, 4);
}

function renderCatalog(){
  const zh = typeof langZh === "function" && langZh();
  const box = document.getElementById("catalog");
  if (!box || !modelCatalog) return;
  const all = modelCatalog.models || [];
  const head = document.getElementById("catalog-h");
  if (!modelCatalog.listed || !all.length){
    box.style.display = "none"; if (head) head.style.display = "none"; return;
  }
  box.style.display = ""; if (head) head.style.display = "";
  box.innerHTML = `
    <div class="cat-controls">
      <input id="cat-q" type="text" placeholder="${zh ? "筛选模型…" : "filter models…"}" value="${esc(catFilter.q)}"
        onfocus="markEditing()" oninput="catFilter.q=this.value;renderCatalogList()">
      <label class="meta" style="margin:0"><input type="checkbox" id="cat-free" ${catFilter.free?"checked":""}
        onchange="catFilter.free=this.checked;renderCatalogList()"> ${zh ? "仅免费" : "free only"}</label>
      <label class="meta" style="margin:0"><input type="checkbox" id="cat-tools" ${catFilter.tools?"checked":""}
        onchange="catFilter.tools=this.checked;renderCatalogList()"> ${zh ? "仅支持工具调用" : "tool-capable only"}</label>
    </div>
    <div id="cat-list"></div>
    <div class="meta" id="free-switch-msg" style="margin-top:calc(var(--spacing) * 1.5)"></div>`;
  renderCatalogList();
}

function renderCatalogList(){
  const zh = typeof langZh === "function" && langZh();
  const list = document.getElementById("cat-list");
  if (!list || !modelCatalog) return;
  const st = (D && D.settings) || {};
  const all = modelCatalog.models || [];
  const q = catFilter.q.trim().toLowerCase();
  const shown = all.filter(m => (!q || m.id.toLowerCase().includes(q))
                             && (!catFilter.free || m.free)
                             && (!catFilter.tools || m.tools));
  let h = "";
  if (!q && !catFilter.free && !catFilter.tools){
    h += `<div class="meta" style="margin:var(--spacing) 0">${zh
      ? "推荐选择：依据目录元数据（工具、价格、上下文）给出的透明启发式推荐，并非质量排行榜"
      : "Suggested picks: transparent heuristics from catalog metadata (tools, price, context), not a quality leaderboard"}</div>`;
    h += `<div class="meta" style="margin:calc(var(--spacing) * 1.5) 0 calc(var(--spacing) * 0.5)"><b>${zh ? "用于主循环" : "For the loop"}</b>${zh
      ? "（需要工具调用；优先免费，其次上下文最大）"
      : " (needs tool calling; free first, biggest context)"}</div>`;
    h += loopPicks(all).map(m => modelRow(m, st)).join("");
    h += `<div class="meta" style="margin:var(--space-2) 0 calc(var(--spacing) * 0.5)"><b>${zh ? "用于闸门" : "For the gate"}</b>${zh
      ? "（便宜、简洁、非推理）"
      : " (cheap, terse, non-reasoning)"}</div>`;
    h += gatePicks(all).map(m => modelRow(m, st)).join("");
    h += `<div class="meta" style="margin:var(--space-3) 0 calc(var(--spacing) * 0.5)"><b>${zh ? "全部" : "Everything"}</b>${zh
      ? `（${all.length} 个模型，按供应商分组）`
      : ` (${all.length} models, by vendor)`}</div>`;
  } else {
    h += `<div class="meta" style="margin:var(--spacing) 0">${zh
      ? `显示 ${shown.length} / ${all.length} 个模型`
      : `${shown.length} of ${all.length} models`}</div>`;
  }
  const vendors = {};
  shown.forEach(m => (vendors[m.id.split("/")[0]] ??= []).push(m));
  const expand = q || catFilter.free || catFilter.tools;
  h += Object.keys(vendors).sort().map(v => `
    <details ${expand ? "open" : ""}><summary><code>${esc(v)}</code>
      <span class="meta" style="margin-left:calc(var(--spacing) * 1.5)">${vendors[v].length}${vendors[v].some(m=>m.free) ? (zh ? " · 含免费" : " · has free") : ""}</span></summary>
      ${vendors[v].map(m => modelRow(m, st)).join("")}
    </details>`).join("");
  list.innerHTML = h;
}

// One-click model switch: posts to /api/providers so the provider/model pair
// is validated and applied by the integrations layer. Keeps the other slot
// (main vs gate) as-is. Live for the next turn.
async function switchModel(id, asGate){
  const zh = typeof langZh === "function" && langZh();
  const st = (D && D.settings) || {};
  const msg = document.getElementById("free-switch-msg");
  const entry = modelEntryFor(st.provider, id) || {id};
  if (asGate ? modelBlockedForGate(entry) : modelBlockedForMain(entry)){
    if (msg) msg.textContent = (zh ? "不可用：" : "Unavailable: ") + modelBlockedText(entry);
    return;
  }
  if (!asGate && !confirmMainModelSelection(st.provider, id)) return;
  if (msg) msg.textContent = zh ? "正在切换…" : "switching…";
  const payload = {provider: st.provider,
    model: asGate ? st.model : id, small_model: asGate ? id : st.small_model};
  const r = await postJSON("/api/providers", payload);
  if (!r.error){ editing = false; modelCatalog = null; await refresh(); }
  if (msg) msg.textContent = zh
    ? (r.error ? ("错误：" + r.error)
               : (asGate ? "闸门模型已切换为 " : "模型已切换为 ") + id + "，从下一条消息开始生效。")
    : (r.error ? ("Error: " + r.error)
               : (asGate ? "Gate model is now " : "Model is now ") + id + ". Applies from your next message.");
}

// "Your models" — the curated shortlist the chat pill shows, spanning every
// provider. The first pinned model per provider is that provider's default
// (used when you switch to it). pin/unpin/default all POST /api/pin.
function yourModelsCard(st){
  const zh = typeof langZh === "function" && langZh();
  const pinned = st.pinned || [];
  const providers = (st.providers || []).map(p => p.name);
  const rows = pinned.map(p => `
    <div class="pinrow ${(p.provider===st.provider && p.model===st.model)?"on":""}">
      <span class="mm-prov">${esc(p.provider)}</span>
      <code style="flex:1;word-break:break-all">${esc(p.model)}</code>
      ${modelHealthBadge(p)}
      ${modelBlockedForMain(p) ? `<span class="meta" style="margin:0" title="${esc(modelBlockedText(p))}">${esc(zh ? "仅展示" : "view only")}</span>` : ""}
      ${p.default ? uiBadge(zh ? "默认" : "default", "value", zh ? "该供应商的默认模型" : "this provider's default model")
                  : modelBlockedForMain(p) ? "" : uiButton(zh ? "设为默认" : "make default", {level: "tertiary", size: "sm",
                      onclick: `pinModel('${esc(p.provider)}','${esc(p.model)}','default')`, title: zh ? `设为 ${p.provider} 的默认模型` : `make this ${p.provider}'s default`})}
      ${uiButton(zh ? "移除" : "remove", {level: "tertiary", size: "sm", danger: true,
          onclick: `pinModel('${esc(p.provider)}','${esc(p.model)}','unpin')`, title: zh ? "从你的列表中移除" : "remove from your list"})}
      ${modelTestButton(p.provider, p.model, p)}
    </div>`).join("") || `<div class="meta">${zh ? "还没有置顶模型 —— 在下方添加一个。" : "No models pinned yet — add one below."}</div>`;
  // The add row is self-contained: pick any provider + type/choose a model id,
  // then Add. Works even for providers with no live catalog. The datalist
  // suggests the CURRENT provider's models (the only one we've fetched).
  const provOpts = providers.map(n => `<option value="${esc(n)}" ${n===st.provider?"selected":""}>${esc(n)}</option>`).join("");
  // Populate the model <select> for the initially-selected provider once the
  // card is in the DOM (a fresh fetch of that provider's catalog). This card
  // is rebuilt on every settings re-render, including an unattended 5s poll —
  // deferBg says whether this particular render was one of those, or a person
  // opening the tab.
  deferBg(bg => loadAddModels(st.provider, bg));
  return `<h2>${zh ? "你的模型" : "Your models"} <span class="meta" style="font-weight:400">${zh ? "—— 对话切换器显示的内容" : "— what the chat switcher shows"}</span></h2>
    ${uiCard(`
      ${rows}
      <div class="addmodel">
        <select id="add-prov" onfocus="markEditing()" onchange="loadAddModels(this.value)">${provOpts}</select>
        <select id="add-model"><option value="">${zh ? "正在加载模型…" : "loading models…"}</option></select>
        ${uiButton(zh ? "添加" : "Add", {level: "primary", onclick: "addPinnedModel()"})}
      </div>
      <div class="meta" style="margin-top:calc(var(--spacing) * 1.5)" id="add-msg">${zh ? "选择供应商和模型，然后点击「添加」。" : "Pick a provider, choose a model, then Add."}</div>`)}`;
}

// Fill the add-row model <select> with a provider's catalog (any provider, not
// just the active one — the backend takes a ?provider= override).
async function loadAddModels(provider, background = false){
  const zh = typeof langZh === "function" && langZh();
  const sel = document.getElementById("add-model");
  const msg = document.getElementById("add-msg");
  if (!sel) return;
  sel.innerHTML = `<option value="">${zh ? `正在加载 ${esc(provider)} 的模型…` : `loading ${esc(provider)} models…`}</option>`;
  let data;
  try { data = await (await fetch("/api/models?provider=" + encodeURIComponent(provider),
    background ? {headers: BG} : undefined)).json(); }
  catch(e){ sel.innerHTML = `<option value="">${zh ? "无法加载 —— 请选择其他供应商" : "couldn't load — pick another provider"}</option>`; return; }
  const ms = data.models || [];
  sel.innerHTML = `<option value="">${zh ? "选择一个模型…" : "choose a model…"}</option>` + ms.map(m => {
    const meta = [m.free ? (zh ? "免费" : "free") : (m.price_out != null ? `$${m.price_in}/$${m.price_out}` : ""),
                  m.context ? Math.round(m.context/1000) + "k" : ""].filter(Boolean).join(" · ");
    const blocked = modelBlockedForGate(m);
    const note = blocked ? (zh ? " — 不可用" : " — unavailable")
      : (!modelHasPassedProbe(m) ? (zh ? " — 未验证" : " — untested") : "");
    return `<option value="${esc(m.id)}"${blocked ? " disabled" : ""}>${esc(m.id)}${meta ? "  ("+esc(meta)+")" : ""}${esc(note)}</option>`;
  }).join("");
  if (msg) msg.innerHTML = data.listed
    ? (zh
      ? `<b>${esc(provider)}</b> 上有 ${ms.length} 个模型。选择一个并点击「添加」—— 也可以在下方目录中给模型加星。`
      : `${ms.length} models on <b>${esc(provider)}</b>. Choose one and Add — or star models in the catalog below.`)
    : data.error
      ? (zh
        ? `无法列出 <b>${esc(provider)}</b>：<span style="color:var(--bad)">${esc(data.error)}</span> —— 仅显示其默认项。`
        : `Couldn't list <b>${esc(provider)}</b>: <span style="color:var(--bad)">${esc(data.error)}</span> — showing its defaults only.`)
      : (zh
        ? `没有 <b>${esc(provider)}</b> 的实时模型目录（仅显示默认项）。设置其 API 密钥可列出更多模型。`
        : `No live catalog for <b>${esc(provider)}</b> (only its defaults shown). Set its API key to list more.`);
}

async function addPinnedModel(){
  const provider = document.getElementById("add-prov")?.value;
  const model = document.getElementById("add-model")?.value;
  if (!provider || !model) return;
  await pinModel(provider, model, "pin");   // refreshes; the row appears in the list
}

async function pinModel(provider, model, action){
  const r = await postJSON("/api/pin", {provider, model, action});
  if (!r.error){ editing = false; await refresh(); }
}

function applyModelProbe(provider, model, probe){
  if (modelCatalog && modelCatalog.provider === provider && Array.isArray(modelCatalog.models)){
    const hit = modelCatalog.models.find(m => m.id === model);
    if (hit) hit.probe = probe;
  }
  if (typeof _modalModels !== "undefined" && Array.isArray(_modalModels)
      && typeof _modalModelsProvider !== "undefined" && _modalModelsProvider === provider){
    const hit = _modalModels.find(m => m.id === model);
    if (hit) hit.probe = probe;
  }
  const pinned = (typeof D !== "undefined" && D && D.settings && D.settings.pinned) || [];
  for (const row of pinned){
    if (row.provider === provider && row.model === model) row.probe = probe;
  }
  if (probe && probe.ok === false) modelAckClear(provider, model);
}

async function testModel(provider, model){
  const zh = typeof langZh === "function" && langZh();
  const key = provider + ":" + model;
  if (_modelTestsInFlight.has(key)) return null;
  _modelTestsInFlight.add(key);
  let result;
  try {
    result = await postJSON("/api/models/test", {provider, model, check_images: true});
    if (result && result.probe){
      applyModelProbe(provider, model, result.probe);
      if (typeof toastMsg === "function")
        toastMsg(result.ok === true
          ? (zh ? "测试通过" : "Test passed")
          : ((zh ? "测试失败：" : "Test failed: ") + (result.error || result.probe.error || "")));
    } else if (result && result.error && typeof toastMsg === "function"){
      toastMsg(result.error);
    }
  } catch(e){
    if (typeof toastMsg === "function") toastMsg((zh ? "测试失败：" : "Test failed: ") + ((e && e.message) || e));
  } finally {
    _modelTestsInFlight.delete(key);
  }
  if (typeof renderCatalog === "function" && modelCatalog) renderCatalog();
  if (typeof refresh === "function"){
    try { await refresh(); } catch(e){ /* the status is already in local state */ }
  }
  return result;
}

// --- Models page: a grid of provider cards (logo, name, status dot, actions)
// plus an edit modal. Status is derived, never stored: unconfigured = no key,
// configured = key set but disabled, enabled = key set and available. The
// ACTIVE provider (settings.provider) can't be disabled (server guards too).
function providerCardStatus(p, st){
  const keySet = !!(p.fields && p.fields[0] && p.fields[0].configured);
  if (!keySet) return "unconfigured";
  return (st.disabled_providers || []).includes(p.key) ? "configured" : "enabled";
}

function modelsGrid(d){
  const st = d.settings || {};
  const rank = p => p.key === st.provider ? 0
    : providerCardStatus(p, st) === "enabled" ? 1
    : providerCardStatus(p, st) === "configured" ? 2 : 3;
  const providers = (d.providers || []).slice()
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return `<div class="provgrid">` + providers.map(p => providerCard(p, st)).join("")
       + jevCard(d) + `</div>`;
}

// Jev is not a chat provider -- it cannot hold a conversation -- so it is not in
// the provider list. It still needs a key, and this is where people look for
// one. The key goes straight to the user's own .env.
function jevCard(d){
  const zh = typeof langZh === "function" && langZh();
  const ready = !!(d.settings && d.settings.typesafe_key_set);
  const act = (label, onclick) => uiButton(label, {level: "secondary", size: "sm", onclick});
  return uiCard(`
    <div class="provstatus"><span class="provdot" style="background:${
      ready ? "var(--ok)" : "var(--bad)"}"></span>${ready ? (zh ? "已设置密钥" : "key set") : (zh ? "无密钥" : "no key")}</div>
    <p class="muted">${zh
      ? `在评判竞速里回答打字提问。密钥可在 ${uiLink("typesafe.ai", "https://typesafe.ai")} 申请。`
      : `Answers typed questions in the Judgment race. Get a key at
      ${uiLink("typesafe.ai", "https://typesafe.ai")}.`}</p>
    <div class="provactions">${act(ready ? (zh ? "更换密钥" : "replace key") : (zh ? "添加密钥" : "add key"), "openJevKey()")}</div>`,
    {title: "TypeSafe (Jev)", cls: "provcard"});
}

// Same shape as the provider modal: a header row with a close button, a .fld
// label around the input, and a right-aligned action row.
function openJevKey(){
  const zh = typeof langZh === "function" && langZh();
  markEditing();   // keep the 5s refresh loop from wiping this modal
  const set = !!(D && D.settings && D.settings.typesafe_key_set);
  openDialog(`
      <div class="u" style="display:flex;justify-content:space-between;align-items:center">
        <b>TypeSafe (Jev)</b>${uiButton("\u2715", {level: "tertiary", size: "sm",
          onclick: "closeDialog()", attrs: zh ? 'aria-label="关闭"' : 'aria-label="close"'})}</div>
      <label class="fld"><span>${zh ? "API 密钥" : "API key"} <span class="meta">(TYPESAFE_API_KEY)</span>
        ${set ? uiBadge(zh ? "已设置" : "set", "ok") : uiBadge(zh ? "未设置" : "not set", "neutral")}</span>
        <input type="password" id="jev-key" autocomplete="off"
               placeholder="${set ? (zh ? "已有密钥 —— 留空则保留原密钥" : "key on file — blank keeps it") : (zh ? "粘贴密钥" : "paste key")}"></label>
      <p class="meta">${zh
        ? "写入你自己的 <code>.env</code>。它只会发送到 api.typesafe.ai，不会发送到其他地方。"
        : "Written to your own <code>.env</code>. It is sent to\n        api.typesafe.ai and nowhere else."}</p>
      <div id="jev-key-msg" class="meta"></div>
      <div class="dialog-foot">
        ${uiButton(zh ? "保存" : "Save", {level: "primary", onclick: "saveJevKey()", attrs: 'id="jev-save"'})}
      </div>`, {label: zh ? "TypeSafe 密钥" : "TypeSafe key"});
}

async function saveJevKey(){
  const zh = typeof langZh === "function" && langZh();
  const input = document.getElementById("jev-key"), msg = document.getElementById("jev-key-msg");
  const out = await postJSON("/api/judgment-arena/key", {key: input.value});
  if (out && out.error){
    const known = {
      "paste a key first": "请先粘贴密钥",
      "that key has a non-ASCII character in it -- check for a smart quote":
        "该密钥含非 ASCII 字符 —— 检查是否用了弯引号",
    };
    msg.textContent = zh ? (known[out.error] || out.error) : out.error;
    return;
  }
  input.value = "";                    // do not leave it sitting in the DOM
  closeDialog();
  jaFixture = undefined;               // the arena re-reads whether Jev is ready
  refresh();
}

function providerCard(p, st){
  const zh = typeof langZh === "function" && langZh();
  const status = providerCardStatus(p, st);
  const current = p.key === st.provider;
  const dot = status === "enabled" ? "var(--ok)" : status === "configured" ? "var(--accent)" : "var(--bad)";
  const statusLabel = zh
    ? (status === "enabled" ? "已启用" : status === "configured" ? "已配置" : "未配置")
    : status;
  const act = (label, onclick) => uiButton(label, {level: "secondary", size: "sm", onclick});
  return uiCard(`
    ${current ? `<span class="prov-current">${uiBadge(zh ? "当前" : "current", "ok")}</span>` : ""}
    <img class="provlogo" src="/static/logos/${esc(p.key)}.svg" alt="" onerror="this.style.display='none'">
    <div class="provstatus"><span class="provdot" style="background:${dot}"></span>${statusLabel}</div>
    <div class="provactions">
      ${act(zh ? "编辑" : "edit", `openProviderModal('${esc(p.key)}')`)}
      ${status === "configured" ? act(zh ? "启用" : "enable", `toggleProvider('${esc(p.key)}',false)`) : ""}
      ${status === "enabled" && !current ? act(zh ? "禁用" : "disable", `toggleProvider('${esc(p.key)}',true)`) : ""}
    </div>`, {title: esc(p.name), cls: "provcard"});
}

// enable/disable a provider (the grid button). Server keeps the key; the
// provider just leaves/enters the available list.
async function toggleProvider(provider, disabled){
  const zh = typeof langZh === "function" && langZh();
  const r = await postJSON("/api/providers", {provider, disabled});
  if (!r.ok) alert(r.error || (zh ? "更新失败" : "update failed"));
  else { editing = false; await refresh(); }
}

// --- edit modal: API key (+ main/small model when this provider is current,
// with a searchable live catalog) and a "set as current" action.
function openProviderModal(provider){
  const zh = typeof langZh === "function" && langZh();
  markEditing();   // keep the 5s refresh loop from wiping this modal
  const st = (D && D.settings) || {};
  const p = (D.providers || []).find(x => x.key === provider);
  if (!p) return;
  const current = provider === st.provider;
  const f = (p.fields || [])[0] || {};
  const baseField = (p.fields || []).find(field => field.name.endsWith("_BASE_URL"));
  const selectedBaseUrl = current && st.base_url ? st.base_url : (baseField?.value || "");
  const d = openDialog(`
      <div class="u" style="display:flex;justify-content:space-between;align-items:center">
        <b>${esc(p.name)}</b>${uiButton("✕", {level: "tertiary", size: "sm", onclick: "closeProviderModal()", attrs: zh ? 'aria-label="关闭"' : 'aria-label="close"'})}</div>
      <label class="fld"><span>${zh ? "API 密钥" : "API key"} <span class="meta">(${esc(f.name || "")})</span>
        ${f.configured ? uiBadge((zh ? "已设置 ····" : "set ····") + esc(f.last4 || ""), "ok")
                       : uiBadge(zh ? "未设置" : "not set", "neutral")}</span>
        <input type="password" id="pm-key" placeholder="${f.configured ? (zh ? "已有密钥 —— 留空则保留原密钥" : "key on file — blank keeps it") : (zh ? "粘贴密钥" : "paste key")}"></label>
      ${baseField ? `<label class="fld"><span>${zh ? "API 地址" : "Base URL"} <span class="meta">${zh ? "（选择该 API 密钥的区域）" : "(select the API key's region)"}</span></span>
        <select id="pm-base-url" onfocus="markEditing()">
          ${(baseField.options || []).map((url, index) => {
            const label = (baseField.option_labels || [])[index];
            const shownLabel = zh && label ? ({China: "中国", Global: "全球", "Hosted free tier": "托管免费版"}[label] || label) : label;
            return `<option value="${escAttr(url)}" ${url===selectedBaseUrl?"selected":""}>${shownLabel?esc(shownLabel)+" — ":""}${esc(url)}</option>`;
          }).join("")}
        </select></label>` : ""}
      ${current ? `
      ${renderModelPicker("pm-model", zh ? "主模型（驱动主循环；需要工具调用）" : "Main model (runs the loop; needs tool calling)", st.model || "")}
      ${renderModelPicker("pm-small-model", zh ? "闸门 / 摘要模型" : "Gate / summary model", st.small_model || "")}` : ""}
      <span class="meta" id="pm-msg"></span>
      <div class="dialog-foot">
        ${!current ? uiButton(zh ? "设为当前提供商" : "Set as current provider", {level: "secondary", onclick: `makeCurrentProvider('${esc(provider)}')`, attrs: 'id="pm-make-current"'}) : ""}
        ${uiButton(zh ? "保存" : "Save", {level: "primary", onclick: `saveProviderModal('${esc(provider)}')`, attrs: 'id="pm-save"'})}
      </div>`,
    {wide: true, label: zh ? `${p.name} 供应商` : `${p.name} provider`, onClose: () => { editing = false; }});
  // openDialog focuses the first control, which is now the close button; start on the key instead.
  document.getElementById("pm-key")?.focus();
  // Escape inside an open model list closes that list, not the whole dialog.
  d.addEventListener("keydown", e => {
    if (e.key === "Escape" && d.querySelector(".model-picker-list.open")) e.preventDefault();
  });
  if (current) loadModalModels(provider);
}

function closeProviderModal(){
  editing = false;
  closeDialog();
}

// Populate both modal pickers from one request: this provider's live catalog,
// or its defaults when there is no catalog. Manual typing always still works.
async function loadModalModels(provider){
  const zh = typeof langZh === "function" && langZh();
  setupModelPickers([], provider);
  setModelPickerMeta(zh ? "正在加载模型…" : "Loading models…");
  let data;
  try {
    const response = await fetch("/api/models?provider=" + encodeURIComponent(provider));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
  } catch(e){
    data = {models: [], listed: false, error: e.message || String(e)};
  }
  setupModelPickers(data.models || [], provider);
  if (!data.listed){
    setModelPickerMeta(data.error && !(data.models || []).length
      ? (zh ? "无法加载模型目录 —— 仍可手动输入模型 ID。" : "Could not load catalog — you can still type any model id.")
      : data.error
        ? (zh ? "无法加载模型目录 —— 仅显示默认项。" : "Could not load catalog — showing defaults only.")
      : (zh ? "实时模型目录不可用 —— 仅显示默认项。" : "Live catalog unavailable — showing defaults."));
  }
}

// Shared model list for the currently open modal.
let _modalModels = [];
let _modalModelsProvider = "";
let _activeModelPicker = null;
let _outsidePickerListener = false;

function escAttr(s){
  return esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderModelPicker(id, label, value){
  const zh = typeof langZh === "function" && langZh();
  return `<label class="fld">${esc(label)}
    <div class="model-picker" id="${escAttr(id)}-picker">
      <div class="model-picker-input">
        <input type="text" id="${escAttr(id)}" value="${escAttr(value || "")}" autocomplete="off" onfocus="markEditing()" onclick="event.stopPropagation()">
        ${uiButton("▾", {level: "secondary", size: "sm", cls: "model-picker-toggle",
            onclick: `toggleModelPicker('${escAttr(id)}'); event.stopPropagation();`,
            attrs: `aria-label="${zh ? "展开模型列表" : "toggle models"}" aria-controls="${escAttr(id)}-list" aria-expanded="false"`})}
      </div>
      <div class="model-picker-list" id="${escAttr(id)}-list" role="listbox">
        <input type="text" class="model-picker-search" id="${escAttr(id)}-search" placeholder="${zh ? "筛选模型…" : "filter models..."}" autocomplete="off" aria-label="${zh ? "筛选模型" : "filter models"}" oninput="filterModelPicker('${escAttr(id)}')" onfocus="markEditing()" onclick="event.stopPropagation()">
        <div class="model-picker-items" id="${escAttr(id)}-items"></div>
        <div class="model-picker-meta" id="${escAttr(id)}-meta" aria-live="polite"></div>
      </div>
    </div>
  </label>`;
}

function setupModelPickers(models, provider){
  _modalModels = Array.isArray(models) ? models : [];
  _modalModelsProvider = provider || "";
  ["pm-model", "pm-small-model"].forEach(id => {
    const input = document.getElementById(id);
    if (!input) return;
    const itemsBox = document.getElementById(id + "-items");
    const search = document.getElementById(id + "-search");
    if (itemsBox && !itemsBox.dataset.modelPickerBound){
      itemsBox.dataset.modelPickerBound = "true";
      itemsBox.addEventListener("click", e => {
        const item = e.target.closest(".model-picker-item");
        if (!item || item.classList.contains("disabled") || item.getAttribute("aria-disabled") === "true") return;
        e.stopPropagation();
        selectModelPicker(id, item.dataset.model || "");
      });
      search?.addEventListener("keydown", e => {
        if (e.key !== "Enter") return;
        const query = search.value.toLowerCase();
        const first = _modalModels.find(m => (m.id || "").toLowerCase().includes(query)
          && !(id === "pm-model" ? modelBlockedForMain(m) : modelBlockedForGate(m)));
        if (!first) return;
        e.preventDefault();
        selectModelPicker(id, first.id || "");
      });
    }
    renderModelPickerItems(id, (search?.value || "").toLowerCase());
  });
  if (!_outsidePickerListener){
    _outsidePickerListener = true;
    document.addEventListener("click", e => {
      if (!e.target.closest?.(".model-picker")) closeAllModelPickers();
    }, true);
    document.addEventListener("keydown", e => { if (e.key === "Escape") closeAllModelPickers(); });
  }
}

function setModelPickerMeta(message){
  ["pm-model", "pm-small-model"].forEach(id => {
    const meta = document.getElementById(id + "-meta");
    if (meta) meta.textContent = message;
  });
}

function toggleModelPicker(id){
  const list = document.getElementById(id + "-list");
  if (!list) return;
  const isOpen = list.classList.contains("open");
  closeAllModelPickers();
  if (!isOpen){
    list.classList.add("open");
    list.parentElement.querySelector(".model-picker-toggle")?.setAttribute("aria-expanded", "true");
    _activeModelPicker = id;
    const search = document.getElementById(id + "-search");
    if (search) search.focus();
  }
}

function closeAllModelPickers(){
  document.querySelectorAll(".model-picker-list.open").forEach(el => {
    el.classList.remove("open");
    el.parentElement.querySelector(".model-picker-toggle")?.setAttribute("aria-expanded", "false");
  });
  _activeModelPicker = null;
}

function closeModelPicker(id){
  const list = document.getElementById(id + "-list");
  if (list){
    list.classList.remove("open");
    list.parentElement.querySelector(".model-picker-toggle")?.setAttribute("aria-expanded", "false");
  }
  if (_activeModelPicker === id) _activeModelPicker = null;
}

function filterModelPicker(id){
  const query = (document.getElementById(id + "-search")?.value || "").toLowerCase();
  renderModelPickerItems(id, query);
}

function renderModelPickerItems(id, query){
  const zh = typeof langZh === "function" && langZh();
  const itemsBox = document.getElementById(id + "-items");
  const metaBox = document.getElementById(id + "-meta");
  if (!itemsBox) return;
  const filtered = _modalModels.filter(m => (m.id || "").toLowerCase().includes(query));
  itemsBox.innerHTML = filtered.map((m, index) => {
    const blocked = id === "pm-model" ? modelBlockedForMain(m) : modelBlockedForGate(m);
    const note = blocked ? (zh ? "不可用" : "unavailable")
      : (!modelHasPassedProbe(m) ? (zh ? "未验证" : "untested") : "");
    return `<div class="model-picker-item${index === 0 ? " active" : ""}${blocked ? " disabled" : ""}" role="option" aria-disabled="${blocked}" data-model="${escAttr(m.id)}">${esc(m.id)} <span class="meta">${esc(note)}</span></div>`;
  }).join("");
  if (metaBox){
    if (_modalModels.length === 0) metaBox.textContent = zh ? "未加载模型 —— 仍可手动输入模型 ID。" : "No models loaded — you can still type any model id.";
    else if (filtered.length === 0) metaBox.textContent = zh ? `没有匹配“${query}”的模型。` : `No models match "${query}".`;
    else metaBox.textContent = "";
  }
}

function selectModelPicker(id, value){
  const picked = _modalModels.find(m => m.id === value);
  if (picked && (id === "pm-model" ? modelBlockedForMain(picked) : modelBlockedForGate(picked))){
    const zh = typeof langZh === "function" && langZh();
    const meta = document.getElementById(id + "-meta");
    if (meta) meta.textContent = modelBlockedText(picked);
    return;
  }
  const input = document.getElementById(id);
  if (input){
    input.value = value;
    input.focus();
  }
  closeModelPicker(id);
}

function modalKeyPayload(provider){
  const key = document.getElementById("pm-key")?.value;
  const payload = {provider};
  if (key) payload.key = key;
  const baseUrl = document.getElementById("pm-base-url")?.value;
  if (baseUrl) payload.base_url = baseUrl;
  return payload;
}

function setProviderModalBusy(activeId, busy){
  const zh = typeof langZh === "function" && langZh();
  ["pm-save", "pm-make-current"].forEach(id => {
    const button = document.getElementById(id);
    if (!button) return;
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.disabled = busy;
    button.textContent = busy && id === activeId
      ? (id === "pm-make-current" ? (zh ? "切换中…" : "Switching…") : (zh ? "保存中…" : "Saving…"))
      : button.dataset.label;
  });
  if (busy){
    const msg = document.getElementById("pm-msg");
    if (msg) msg.textContent = activeId === "pm-make-current"
      ? (zh ? "正在切换供应商…" : "Switching provider…")
      : (zh ? "正在保存并验证更改…" : "Saving and validating changes…");
  }
}

async function submitProviderModal(provider, payload, activeId){
  const zh = typeof langZh === "function" && langZh();
  setProviderModalBusy(activeId, true);
  let r;
  try { r = await postJSON("/api/providers", payload); }
  catch(e){ r = {ok:false, error:e.message || String(e)}; }
  if (!r.ok){
    setProviderModalBusy(activeId, false);
    const msg = document.getElementById("pm-msg");
    if (msg) msg.textContent = r.error || (zh ? "更新失败" : "update failed");
    return;
  }
  editing = false;
  closeProviderModal();
  await refresh();
}

async function saveProviderModal(provider){
  const st = (D && D.settings) || {};
  const payload = modalKeyPayload(provider);
  payload.activate = false;
  if (provider === st.provider){
    payload.model = document.getElementById("pm-model")?.value ?? "";
    payload.small_model = document.getElementById("pm-small-model")?.value ?? "";
    if (payload.model !== st.model && !confirmMainModelSelection(provider, payload.model)) return;
  }
  await submitProviderModal(provider, payload, "pm-save");
}

// "Set as current": apply_provider switches provider and picks its default
// models when none are passed (keeps the key field if one was just typed).
async function makeCurrentProvider(provider){
  const st = (D && D.settings) || {};
  if (provider !== st.provider){
    const first = ((st.pinned || []).find(p => p.provider === provider && p.default)
      || (st.pinned || []).find(p => p.provider === provider));
    if (first && !confirmMainModelSelection(provider, first.model)) return;
  }
  await submitProviderModal(provider, modalKeyPayload(provider), "pm-make-current");
}
