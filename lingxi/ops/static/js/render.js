// lingxi dashboard — formatters + chat card renderers + chatlog + streaming + send.
// Split out of app.js: classic <script>, shared global scope (no build
// step, no modules). Load order + rules: static/README.md.

const money = n => "$" + (n < 0.01 ? n.toFixed(4) : n.toFixed(2));
const secs = ms => ms==null ? "—" : (ms/1000).toFixed(1)+"s";

// Chinese mode is a display concern only: the helpers below read the same
// state and return the same ids/classes/handlers, with 简体中文 chrome.
function _uiZh(){ return typeof langZh === "function" && langZh(); }
// Gate decisions and graph routes are small closed vocabularies the harness
// writes; show them in the reader's language instead of leaving a raw word in
// the middle of a Chinese label. Unknown values pass through untouched.
function _gateWord(d){ return d === "retrieve" ? "检索" : d === "skip" ? "跳过" : d; }
function _routeWord(r){ return r === "quick" ? "快速" : r === "full" ? "完整" : r; }

const gateBadge = g => {
  if (!g) return "";
  const zh = _uiZh();
  return uiBadge((zh ? "闸门 · " : "gate · ") + esc(zh ? _gateWord(g.decision) : g.decision),
      g.decision === "retrieve" ? "live" : "neutral")
    + `<span class="meta" style="margin:0" data-i18n-skip>${esc(g.reason||"")}</span>`;
};

// Spec 009 C: what a tool call cost and who served it, when its result says
// so. treg's call answers with cost_usd and endpoint_id, through the hosted
// relay too; a named provider wins over the endpoint's first segment
// ("tomba.email.find" -> "tomba"). null for a call that names no cost.
function toolCost(x){
  if (!x) return null;
  if (typeof x.cost_usd === "number")
    return x.cost_usd >= 0 ? {usd: x.cost_usd, provider: x.provider || ""} : null;
  let out = null;
  try { out = JSON.parse(x.output); } catch(e){ return null; }
  if (!out || typeof out !== "object" || typeof out.cost_usd !== "number" || !(out.cost_usd >= 0))
    return null;
  const args = x.args || {};
  const endpoint = out.endpoint_id || out.endpoint || args.endpoint_id || args.endpoint || "";
  const provider = (typeof out.provider === "string" && out.provider)
    || String(endpoint).split(".")[0];
  return {usd: out.cost_usd, provider};
}
// What a turn's tools cost together, or 0.
const toolsCost = tools => (tools || []).reduce((sum, x) => sum + ((toolCost(x) || {}).usd || 0), 0);

// A Lingxi Memory search answers with JSON, whose first "sentence" is no
// summary; say how many memories it found instead.
function toolSummary(x){
  try {
    const out = JSON.parse(x.output);
    if (out && Array.isArray(out.entries)){
      if (_uiZh())
        return `${out.entries.length} 条记忆` + (x.read_first ? "，本轮开始前已读取" : "");
      return `${out.entries.length} ${out.entries.length === 1 ? "memory" : "memories"} found`
        + (x.read_first ? ", read before the turn" : "");
    }
  } catch(e){ /* not JSON: the first sentence below */ }
  return x.summary;
}

// A tool call renders as a status row (dot + one-line summary); the raw output
// hides behind a disclosure so an ugly osascript error never floods the page.
const toolRow = x => {
  const zh = _uiZh();
  const cost = toolCost(x), summary = toolSummary(x);
  return `<div class="tool ${x.status||"ok"}">
  <div class="tool-head"><span class="dot ${x.status||"ok"}"></span><code>${esc(x.tool)}</code>
    ${summary?`<span style="color:var(--text-muted)" data-i18n-skip>${esc(summary)}</span>`:""}
    ${cost?`<span class="tool-cost" data-i18n-skip>${money(cost.usd)}${cost.provider?` · ${esc(cost.provider)}`:""}</span>`:""}</div>
  ${x.output!==undefined?`<details><summary>${zh ? "参数与原始输出" : "args &amp; raw output"}</summary>
    <pre>${esc(x.tool)}(${esc(JSON.stringify(x.args,null,1))})\n\n${esc(x.output)}</pre>
  </details>`:""}
</div>`;
};

// A stored history row -> a CHAT item. Assistant rows with saved telemetry
// (meta: gate/latency/iterations/tools) render as the FULL turn card, so a
// reopened thread looks just like when it was live. Rows without meta (from
// before this was saved, or another gateway) fall back to a plain card.
//
// A stored assistant row is the model's history record: the reply, then an
// internal "[tools used: ...]" note so the model remembers it already acted
// (lingxi/memory/tool_note.py). Rows from before that note was compact carry a
// tool's FULL output, tens of kilobytes of search JSON drawn as a block
// thousands of lines tall. stripToolNote is the one place the note comes off,
// and histItem is the one door every stored row comes through (dock.js's
// loadThreadInto: switch, history, the "__all__" timeline, the embedded chat).
const stripToolNote = t => (t || "").replace(/\s*\[tools used: [\s\S]*$/, "").trim();
function histItem(m){
  if (m.role === "user") return {role:"user", text:m.content, at:m.ts};
  const reply = stripToolNote(m.content);
  if (m.meta) return {role:"lingxi", reply, gate:m.meta.gate, slot:m.meta.slot,
                      graph:m.meta.graph, report:m.meta.report, used:m.meta.used,
                      tools:m.meta.tools, iterations:m.meta.iterations,
                      latency_ms:m.meta.latency_ms, model:m.meta.model,
                      receipt:m.meta.receipt, notices:m.meta.notices, at:m.ts};
  return {role:"lingxi", reply, historical:true, at:m.ts};
}

const turnCard = t => {
  const zh = _uiZh();
  return uiCard(`
  <div class="u" data-i18n-skip>${esc(t.user_message)}</div>
  <div class="meta" style="margin-top:var(--spacing)">${gateBadge(t.gate)}</div>
  ${(t.tools||[]).map(toolRow).join("")}
  <div class="r">${renderMarkdown(t.reply)}</div>
  <div class="meta">${esc((t.ts||"").replace("T"," ").slice(0,19))} · ${secs(t.latency_ms)} · ${t.iterations??"?"} ${zh ? "次迭代" : "iter"} · ${money(t.cost||0)}${t.consolidation?` · ${zh ? `已整理 ${t.consolidation.new_facts} 条事实` : `consolidated ${t.consolidation.new_facts} fact(s)`}`:""}</div>`);
};

// The reply's copy button. It sits inside the card, and CSS shows it only
// while the card is hovered (.card:hover .msg-copy).
const msgCopy = text => {
  const zh = _uiZh();
  return uiButton(zh ? "复制" : "Copy", {level: "tertiary", size: "sm", cls: "msg-copy",
    onclick: "copyMsg(this)", title: zh ? "复制回复" : "Copy reply", attrs: `data-text="${esc(text)}"`});
};

// uiTable takes rows as arrays of cell HTML. A row may still arrive as a
// "<tr><td>…</td></tr>" string; parse it into its cells (a <td class> is kept
// as a span) so either shape renders the same table.
const rowCells = r => {
  if (typeof r !== "string") return r;
  const t = document.createElement("template");
  t.innerHTML = `<table><tbody>${r}</tbody></table>`;
  return [...t.content.querySelectorAll("td")].map(td =>
    td.className ? `<span class="${td.className}">${td.innerHTML}</span>` : td.innerHTML);
};
const table = (heads, rows) => uiTable(heads, rows.map(rowCells), {empty: _uiZh() ? "暂无内容" : "nothing here yet"});

// Two figures over a thin bar in the chart ramp. Shared by the retrieval gate
// (skip / retrieve) and the graph panel (quick / full); a and b are counts.
// With no turns yet the figures read "—" over an empty bar.
function splitFigures(aLabel, a, bLabel, b, ofText){
  const tot = a + b;
  const aPct = tot ? Math.round(a / tot * 100) : 0, bPct = tot ? 100 - aPct : 0;
  const fig = (label, pct) =>
    `<div><span class="stat-label">${label}</span><b class="gate-fig">${tot ? pct + "%" : "—"}</b></div>`;
  return `<div class="gate-figs">${fig(aLabel, aPct)}${fig(bLabel, bPct)}${
      tot && ofText ? `<span class="gate-of">${ofText}</span>` : ""}</div>`
    + `<div class="thinbar">${tot
      ? `<i style="flex:${aPct};background:var(--chart-1)"></i><i style="flex:${bPct};background:var(--chart-3)"></i>`
      : ""}</div>`;
}

const gateSplit = s => {
  const zh = _uiZh();
  const tot = s.gate_skips + s.gate_retrieves;
  const figs = zh
    ? splitFigures("跳过", s.gate_skips, "检索", s.gate_retrieves, `共 ${tot} 轮`)
    : splitFigures("Skip", s.gate_skips, "Retrieve", s.gate_retrieves, `of ${tot} turns`);
  if (!tot)
    return figs + `<div class="meta" style="margin-top:calc(var(--spacing) * 1.5)">${zh ? "还没有对话 —— 发一条消息，闸门就开始判断" : "no turns yet — send a message and the gate starts deciding"}</div>`;
  const skipPct = Math.round(s.gate_skips/tot*100);
  return figs + `<div class="meta" style="margin-top:calc(var(--spacing) * 1.5)">${zh
    ? `检索闸门在 ${skipPct}% 的轮次中跳过了记忆 —— 省下了延迟，也少了偏差`
    : `the retrieval gate skipped memory on ${skipPct}% of turns — that's latency and bias saved`}</div>`;
};

// --- Chat gateway: type here, watch the harness run (turns kept in memory)
const CHAT = [];
// The gate → tools → reply stage strip, shared by the live card and the
// completed/replayed card so the markup can't drift. `live` lights stages up
// (gate flips to done once decided, reply "on" once text streams); otherwise
// every stage is done and the strip carries the .tele class (hidden by the
// stats toggle). (.stages is flexbox, so inter-span whitespace is irrelevant.)
function stagesRow(t, live){
  const zh = _uiZh();
  // A stage that is running is "live", a finished one "ok", one not reached yet "neutral".
  const gateVariant = live && !t.gate ? "live" : "ok";
  const replyVariant = live ? (t.stream ? "live" : "neutral") : "ok";
  const tools = (t.tools||[]).map(x => toolChip(x.tool)).join("");
  // graph chip first — the front door. A quick graph turn has NO gate stage
  // (memory retrieval never ran), so the gate chip is honest and disappears.
  const graph = (t.graph && t.graph.route)
    ? uiBadge((zh ? "工作流 · " : "graph · ") + esc(zh ? _routeWord(t.graph.route) : t.graph.route), "ok") : "";
  const gate = (t.graph && t.graph.route === "quick") ? ""
    : uiBadge(zh
        ? `闸门${t.gate && t.gate.decision ? ` · ${esc(_gateWord(t.gate.decision))}` : ""}`
        : `gate${t.gate?` · ${esc(t.gate.decision)}`:""}`, gateVariant);
  return `<div class="stages${live?"":" tele"}">`
    + graph + gate + tools + uiBadge(zh ? "回复" : "reply", replyVariant) + `</div>`;
}
// The per-turn telemetry footer: seconds · iterations · model · what the
// turn's tools cost (spec 009 C, when any said) · consolidation. A turn with
// a receipt (spec 011) keeps only seconds and iterations here: the receipt
// line below it says the model, the costs and what memory kept.
const teleFooter = t => {
  const zh = _uiZh();
  if (t.receipt) return `<div class="meta tele">${secs(t.latency_ms)} · ${t.iterations??"?"} ${zh ? "次迭代" : "iter"}</div>`;
  const spent = toolsCost(t.tools);
  return `<div class="meta tele">${secs(t.latency_ms)} · ${t.iterations??"?"} ${zh ? "次迭代" : "iter"}${
    t.model?` · <span data-i18n-skip>${esc(t.model)}</span>`:""}${spent > 0 ? ` · ${zh ? "工具" : "tools"} ${money(spent)}` : ""}${
    t.consolidation?` · ${zh ? `已整理 ${t.consolidation.new_facts} 条事实` : `consolidated ${t.consolidation.new_facts} fact(s)`}`:""}</div>`;
};

// --- What a turn saved, drawn in the chat itself.
//
// A report is saved to the memory service, and this card names it. There used
// to be an "Open report" button here pointing into the vendor's web console;
// this fork has no such console, and a button that leads to somebody else's
// site (or to nothing) is worse than the title and the summary it already
// shows. If you run a memory server with a web UI, this is the one place to
// link to it.
const reportCard = r => {
  if (!r) return "";
  const zh = _uiZh();
  return `<div class="report-card">
  <div class="report-kicker">${zh ? "报告已保存" : "Report saved"}</div>
  <div class="report-title" data-i18n-skip>${esc(r.title || (zh ? "研究报告" : "Research report"))}</div>
  ${(r.summary||[]).length ? `<ul class="mdlist" data-i18n-skip>${r.summary.slice(0, 3).map(b => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}
</div>`;
};

// Spec 009 A: what the company brain already knew, read before a research
// turn: each memory with the date it was saved. A report
// reads as its title and first Summary line, a fact as its prose: brain.py
// builds both, never a raw window into a report's Sources block.
const usedLabel = u => {
  if (_uiZh()) return u.report
    ? `报告${u.title ? `「${u.title}」` : ""}${u.text ? `：${u.text}` : ""}`
    : (u.text || "记忆");
  return u.report
    ? `Report${u.title ? ` "${u.title}"` : ""}${u.text ? `: ${u.text}` : ""}`
    : (u.text || "Memory");
};
const usedList = used => !(used || []).length ? "" : `<div class="kept">
  <div class="report-kicker">${_uiZh() ? "从记忆中读取" : "Used from memory"}</div>
  <ul class="mdlist" data-i18n-skip>${used.map(u => {
    const label = usedLabel(u);
    const short = label.length > 160 ? label.slice(0, 159) + "\u2026" : label;
    return `<li>${u.created_at ? `<span class="meta">${esc(u.created_at)}</span> ` : ""}${u.id
      ? `<a href="${esc(memoryUrl(u.id))}" target="_blank" rel="noopener noreferrer">${esc(short)}</a>`
      : esc(short)}</li>`;
  }).join("")}</ul>
</div>`;
// A `consolidation` event's `kept` (spec 006): each fact this turn put in
// memory, linked when Lingxi Memory gave it an id. A fact whose `sent` is false
// is on this agent only: Lingxi Memory did not take it, and the card says so
// rather than claiming it was kept there. The agent sends it again later.
function keptNote(missed, total){
  if (!missed) return "";
  if (_uiZh()){
    const which = missed === total ? "这些事实" : `其中 ${missed} 条（共 ${total} 条）`;
    return `<p class="kept-note">Lingxi Memory 未响应，因此本机先保存${which}，下次保存记忆时会重新发送。</p>`;
  }
  const which = missed === total ? "these facts" : `${missed} of these ${total} facts`;
  return `<p class="kept-note">Lingxi Memory did not answer, so this agent keeps ${which} on its own `
    + `and sends them again the next time it saves memory.</p>`;
}
function keptList(c){
  const kept = (c && c.kept) || [];
  if (!kept.length) return "";
  const zh = _uiZh();
  const missed = kept.filter(k => k.sent === false).length;
  return `<div class="kept${missed ? " kept-failed" : ""}">
  <div class="report-kicker">${missed === kept.length ? (zh ? "仅保存在本机" : "Kept on this agent only") : (zh ? "已写入记忆" : "Kept in memory")}</div>
  <ul class="mdlist" data-i18n-skip>${kept.map(k => `<li>${k.memory_id && memoryUrl(k.memory_id)
    ? `<a href="${esc(memoryUrl(k.memory_id))}" target="_blank" rel="noopener noreferrer">${esc(k.content)}</a>`
    : esc(k.content)}</li>`).join("")}</ul>
  ${keptNote(missed, kept.length)}
</div>`;
}
// The receipt's word for kept facts, with how many Lingxi Memory did not take.
function keptSaid(kept){
  const missed = kept.filter(k => k.sent === false).length;
  if (!missed) return "";
  return _uiZh() ? `，其中 ${missed} 条仅保存在本机` : `, ${missed} on this agent only`;
}

// --- Spec 011: the turn receipt, one quiet line under every reply.
//
// lingxi/ops/receipt.py builds it once; this only draws it. Collapsed, the
// line reads "claude-sonnet-5 · 12.4k in / 1.9k out · $0.066 | treg 2 ·
// $0.030 | memory 4 used · 2 kept | $0.096 · 2,400 credits". It is a button
// that opens a table of the same numbers, with each memory linked to its
// page in a console. The stats toggle does not hide it: it is the turn's bill.
const receiptUsd = n => "$" + (n === 0 || n >= 0.001 ? n.toFixed(3) : n.toFixed(4));
const receiptK = n => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
const receiptN = n => Number(n).toLocaleString("en-US");
// Where a saved memory can be read. This fork runs no memory web console, so
// the answer is "" and every caller prints the text instead of a link. Point
// this at your console's /memories/<id> and the links come back.
function memoryUrl(){
  return "";
}

// Where a retrieval's matches can be read. There used to be a web console at a
// fixed address; this fork has none, so the answer is "" and the two callers
// skip the link entirely. Point this at your own UI if you run one, and the
// "match" links come back.
function matchesUrl(){
  return "";
}
const receiptLink = (label, href) =>
  `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
// The four parts of the collapsed line, as plain text. A part with nothing
// to say is left out rather than printed as zero.
function receiptParts(r){
  const zh = _uiZh();
  const m = r.model || {}, mem = r.memory || {}, tools = r.tools || [];
  const parts = [zh
    ? `${m.id || "模型"} · 输入 ${receiptK(m.in || 0)} / 输出 ${receiptK(m.out || 0)} · ${
        receiptUsd(m.usd || 0)}${m.estimate ? "（估算）" : ""}`
    : `${m.id || "model"} · ${receiptK(m.in || 0)} in / ${receiptK(m.out || 0)} out · ${
        receiptUsd(m.usd || 0)}${m.estimate ? " est" : ""}`];
  if (m.cache_read != null || m.cache_write != null) {
    parts.push(zh
      ? `缓存 读取 ${receiptK(m.cache_read || 0)} / 写入 ${receiptK(m.cache_write || 0)}`
      : `cache ${receiptK(m.cache_read || 0)} read / ${receiptK(m.cache_write || 0)} write`);
  }
  if (m.reasoning != null) {
    parts.push(zh ? `推理 ${receiptK(m.reasoning)} Token` : `${receiptK(m.reasoning)} reasoning`);
  }
  if (typeof m.billed_usd === "number") {
    parts.push(zh ? `实扣 ${receiptUsd(m.billed_usd)}` : `billed ${receiptUsd(m.billed_usd)}`);
  }
  if (typeof m.allowance_usd === "number") {
    parts.push(zh ? `额度 ${receiptUsd(m.allowance_usd)}` : `allowance ${receiptUsd(m.allowance_usd)}`);
  }
  const priced = tools.filter(x => typeof x.usd === "number");
  if (priced.length){
    const label = priced.every(x => x.tool.startsWith("treg")) ? "treg" : (zh ? "付费工具" : "paid tools");
    parts.push(`${label} ${priced.length} · ${receiptUsd(priced.reduce((a, x) => a + x.usd, 0))}`);
  } else if (tools.length) parts.push(`${zh ? "工具" : "tools"} ${tools.length}`);
  const said = [];
  if (mem.used) said.push(zh ? `使用 ${mem.used} 条` : `${mem.used} used`);
  else if ((mem.searches || []).length) said.push(zh ? `检索 ${mem.searches.length} 次` : `searched ${mem.searches.length}`);
  if ((mem.kept || []).length) said.push(zh
    ? `保存 ${mem.kept.length} 条${keptSaid(mem.kept)}`
    : `${mem.kept.length} kept${keptSaid(mem.kept)}`);
  if (mem.report) said.push(zh ? "报告已保存" : "report saved");
  if (said.length) parts.push((zh ? "记忆：" : "memory ") + said.join(" · "));
  parts.push(receiptUsd(r.total_usd || 0)
    + (typeof r.credits === "number" ? ` · ${receiptN(r.credits)} ${zh ? "点额度" : "credits"}` : ""));
  return parts;
}
// The expanded view: one row per lens and the total.
function receiptRows(r){
  const zh = _uiZh();
  const m = r.model || {}, mem = r.memory || {}, label = t => `<span class="receipt-label">${t}</span>`;
  const calls = m.calls || [], loop = calls.filter(c => c.kind === "loop").reduce((a, c) => a + c.n, 0);
  const small = calls.filter(c => c.kind !== "loop").reduce((a, c) => a + c.n, 0);
  const callsText = zh
    ? `主循环 ${loop} 次${small ? ` + 小模型 ${small} 次` : ""}`
    : `${loop} loop${small ? ` + ${small} small` : ""} call${loop + small === 1 ? "" : "s"}`;
  const tokensText = zh
    ? `${receiptN(m.in || 0)} 输入 / ${receiptN(m.out || 0)} 输出 · ${
        receiptUsd(m.usd || 0)}${m.estimate ? "（估算）" : ""}`
    : `${receiptN(m.in || 0)} in / ${receiptN(m.out || 0)} out · ${
        receiptUsd(m.usd || 0)}${m.estimate ? " est" : ""}`;
  const rows = [[label(zh ? "模型" : "Model"), esc(`${m.id || (zh ? "模型" : "model")} · ${callsText} · ${tokensText}`)]];
  const cacheBits = [];
  if (m.cache_read != null) cacheBits.push(zh ? `缓存读 ${receiptN(m.cache_read)}` : `cache read ${receiptN(m.cache_read)}`);
  if (m.cache_write != null) cacheBits.push(zh ? `缓存写 ${receiptN(m.cache_write)}` : `cache write ${receiptN(m.cache_write)}`);
  if (m.reasoning != null) cacheBits.push(zh ? `推理 ${receiptN(m.reasoning)}` : `reasoning ${receiptN(m.reasoning)}`);
  if (cacheBits.length) rows.push([label(zh ? "缓存/推理" : "Cache / reasoning"), esc(cacheBits.join(" · "))]);
  if (typeof m.billed_usd === "number" || typeof m.allowance_usd === "number") {
    const bits = [];
    if (typeof m.billed_usd === "number") bits.push(zh ? `实扣 ${receiptUsd(m.billed_usd)}` : `billed ${receiptUsd(m.billed_usd)}`);
    if (typeof m.allowance_usd === "number") bits.push(zh ? `套餐额度 ${receiptUsd(m.allowance_usd)}` : `plan allowance ${receiptUsd(m.allowance_usd)}`);
    if (m.billing_source) bits.push(String(m.billing_source));
    rows.push([label(zh ? "计费" : "Billing"), esc(bits.join(" · "))]);
  }
  if (m.context && typeof m.context === "object") {
    const c = m.context, bits = [];
    if (c.tokens != null) bits.push(zh ? `上下文 ${receiptN(c.tokens)} Token` : `context ${receiptN(c.tokens)} tok`);
    if (c.window != null) bits.push(zh ? `窗口 ${receiptN(c.window)}` : `window ${receiptN(c.window)}`);
    if (c.tokens != null && c.window) bits.push(`${(c.tokens / c.window * 100).toFixed(1)}%`);
    if (bits.length) rows.push([label(zh ? "上下文" : "Context"), esc(bits.join(" · "))]);
  }
  if ((r.tools || []).length)
    rows.push([label(zh ? "工具" : "Tools"), r.tools.map(x => esc(
      [x.tool, x.provider, typeof x.usd === "number" ? receiptUsd(x.usd) : ""].filter(Boolean).join(" ")
      + (x.status === "error" ? (zh ? "（失败）" : " (failed)") : ""))).join(" · ")]);
  const searches = mem.searches || [], kept = mem.kept || [], said = [];
  if (searches.length){
    const found = searches.reduce((a, x) => a + (x.found || 0), 0);
    const traced = searches.find(x => x.trace_id);
    said.push(zh
      ? `检索 ${searches.length} 次（找到 ${found} 条，${
          receiptLink("匹配", matchesUrl(traced ? traced.trace_id : ""))}）`
      : `searched ${searches.length} (${found} found, ${
          receiptLink("Matches", matchesUrl(traced ? traced.trace_id : ""))})`);
  }
  if (mem.used) said.push(zh ? `使用 ${mem.used} 条` : `used ${mem.used}`);
  if (kept.length){
    const ids = kept.filter(k => k.memory_id);
    said.push((ids.length && memoryUrl(ids[0].memory_id)
      ? (zh
          ? `保存 ${kept.length} 条（${ids.map((k, i) =>
              receiptLink(String(i + 1), memoryUrl(k.memory_id))).join("、")}）`
          : `kept ${kept.length} (${ids.map((k, i) =>
              receiptLink(String(i + 1), memoryUrl(k.memory_id))).join(", ")})`)
      : (zh ? `保存 ${kept.length} 条` : `kept ${kept.length}`))
      + esc(keptSaid(kept)));
  }
  if (mem.report) said.push(memoryUrl(mem.report)
    ? receiptLink(zh ? "报告已保存" : "report saved", memoryUrl(mem.report)) : (zh ? "报告已保存" : "report saved"));
  if (said.length) rows.push([label(zh ? "记忆" : "Memory"), said.join(" · ")]);
  rows.push([label(zh ? "总计" : "Total"), esc(receiptUsd(r.total_usd || 0)
    + (typeof r.credits === "number" ? ` · ${receiptN(r.credits)} ${zh ? "点额度" : "credits"}` : ""))]);
  return rows;
}
const receiptBlock = r => {
  if (!r) return "";
  const zh = _uiZh();
  return `<div class="receipt">
  ${uiButton(receiptParts(r).map(esc).join(`<span class="receipt-gap" aria-hidden="true">|</span>`),
    {level: "tertiary", size: "sm", cls: "receipt-line", onclick: "toggleReceipt(this)",
     title: zh ? "本轮做了什么、花了多少" : "What this turn did and cost", attrs: 'aria-expanded="false"'})}
  <div class="receipt-detail" hidden>${uiTable(["", zh ? "本轮" : "This turn"], receiptRows(r))}</div>
</div>`;
};
// Open or close one card's receipt. Not remembered: the next redraw of the
// chat closes it again.
function toggleReceipt(btn){
  const open = btn.getAttribute("aria-expanded") !== "true";
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (btn.nextElementSibling) btn.nextElementSibling.hidden = !open;
}

const chatTurnCard = t => {
  const zh = _uiZh();
  return uiCard(`
  ${msgCopy(t.reply)}
  ${(t.gate||t.graph)?`${stagesRow(t, false)}
    <div class="meta tele" style="margin:0 0 calc(var(--spacing) * 1.5)" data-i18n-skip>${esc((t.gate&&t.gate.reason)||(t.graph&&t.graph.reason)||"")}</div>`:""}
  ${t.slot?`<div class="meta tele" style="margin:0 0 calc(var(--spacing) * 1.5)">${zh
      ? `Jev 保留了 ${esc(String(t.slot.kept))} / ${esc(String(t.slot.total))} 条记忆`
      : `Jev kept ${esc(String(t.slot.kept))} of ${esc(String(t.slot.total))} memories`}</div>`:""}
  ${nodesRow(t)}
  ${(t.tools||[]).length?`<div class="tele">${(t.tools||[]).map(toolRow).join("")}</div>`:""}
  <div class="r" style="margin-top:var(--space-2)">${renderMarkdown(t.reply)}</div>
  ${reportCard(t.report)}
  ${usedList(t.used)}
  ${keptList(t.consolidation)}
  ${teleFooter(t)}
  ${receiptBlock(t.receipt)}
  ${(t.notices || []).map(n => `<div class="meta plugin-notice" data-i18n-skip>${esc(n)}</div>`).join("")}`, {cls: "reply"});
};

// While a turn runs we stream it live: stages light up as the harness reaches
// them, and the reply text appears token by token (with a blinking caret).
// Graph nodes as chips: lit while running, with their measured time once done.
// Several lit at once IS the fan-out, which no amount of "thinking…" conveys.
const nodesRow = m => {
  const names = Object.keys(m.nodes || {});
  if (!names.length) return "";
  return `<div class="cmp-stats" style="margin:0 0 calc(var(--spacing) * 1.5)">` + names.map(n => {
    const s = m.nodes[n];
    const variant = s.status === "running" ? "live" : s.status === "error" ? "bad" : "value";
    const suffix = s.status === "running" ? "" : s.ms != null ? ` ${s.ms}ms` : "";
    // A workflow node id is data; protect it if a graph happens to name one
    // after a catalog key (e.g. a node called "Settings").
    return uiBadge(`<span data-i18n-skip>${esc(n)}</span>` + suffix, variant);
  }).join("") + `</div>`;
};

const streamingCard = m => {
  const zh = _uiZh();
  return uiCard(`
  ${stagesRow(m, true)}
  ${nodesRow(m)}
  ${m.gate&&m.gate.reason?`<div class="meta" style="margin:0 0 calc(var(--spacing) * 1.5)" data-i18n-skip>${esc(m.gate.reason)}</div>`:""}
  ${(m.tools||[]).map(toolRow).join("")}
  ${reportCard(m.report)}
  ${m.cancelling ? `<div class="meta" style="margin:0 0 calc(var(--spacing) * 1.5)">${zh ? "正在取消：本回合将在模型返回后结束，期间工具、记忆与计费仍可能完成" : "Cancelling: this turn finishes first; tools, memory and billing may still complete"}</div>` : ""}
  ${m.stream
     ? `<div class="r" style="margin-top:var(--space-2)">${renderMarkdown(m.stream)}<span class="caret"></span></div>`
      : `<div class="meta" style="margin:0">${zh ? "思考中" : "thinking"}&hellip;${m.started?` ${Math.round((Date.now()-m.started)/1000)}${zh ? " 秒" : "s"}`:""}</div>`}`, {cls: "reply"});
};

// Messages loaded from history (a switched/opened conversation) have no live
// latency/iteration data.
const historicalCard = m => uiCard(`
  ${msgCopy(m.reply)}
  <div class="r">${renderMarkdown(m.reply)}</div>`, {cls: "reply"});

function renderChatLog(){
  if (typeof lxChatLogHtml === "function") return lxChatLogHtml();
  // The chat-mode empty state is the welcome card (renderChatWelcome). The
  // companion dock stays uncluttered too — no second explainer paragraph.
  if (!CHAT.length) return "";
  return CHAT.map(m => m.role==="user"
      ? `<div class="bubble">${esc(m.text)}</div>`
      : m.pending ? streamingCard(m)
      : m.historical ? historicalCard(m)
      : chatTurnCard(m)).join("");
}

function syncChatLogs(){
  if (typeof lxChatSyncLogs === "function"){
    try { lxChatSyncLogs(); } catch(e){ /* a chat paint must never break the page */ }
    if (typeof renderChatWelcome === "function") renderChatWelcome();
    if (typeof workbenchOnChatRendered === "function"){
      try { workbenchOnChatRendered(); } catch(e){ /* workbench never breaks chat */ }
    }
    return;
  }
  // one conversation, two surfaces: the Chat & watch tab and the side dock
  document.querySelectorAll(".chatlog").forEach(el => {
    el.innerHTML = renderChatLog();
    el.scrollTop = el.scrollHeight;      // dock scrolls its own container
  });
  if (typeof renderChatWelcome === "function") renderChatWelcome();
  // Let the workbench refresh clue/file chips and any mention affordances
  // that live alongside the rendered conversation (guarded: WP-D optional).
  if (typeof workbenchOnChatRendered === "function"){
    try { workbenchOnChatRendered(); } catch(e){ /* workbench never breaks chat */ }
  }
}

// One streamed harness event updates the live card in place.
function applyStreamEvent(pending, ev){
  const zh = _uiZh();
  // Workflow/run events also feed the TaskTop model when the engine is loaded.
  // tasktop.js is a pure reducer; the workbench Tasks tab consumes its snapshot.
  if (typeof taskTopOnEvent === "function"){
    try { taskTopOnEvent(ev); } catch(e){ /* never let the graph model break chat */ }
  } else if (typeof window !== "undefined" && window.TaskTop && typeof window.TaskTop.onEvent === "function"){
    try { window.TaskTop.onEvent(ev); } catch(e){}
  }
  // Graph events arrive here too when a workflow is called from the chat box.
  // The trace poller animates the chart either way, but it runs every 450ms
  // and stages play on a 620ms stagger — going straight to graphLive() means
  // the Overview panel swaps to the running workflow the moment you hit send.
  if (ev.kind === "graph_start" && typeof graphLive === "function") graphLive(ev.workflow);
  else if (ev.kind === "graph_end" && typeof graphLive === "function") graphLive(null);
  // Graph nodes are not ToolRegistry tools, so none of them ever reached the
  // tool chips — a /gather ran for thirteen seconds showing nothing but
  // "thinking…". Track them separately and render them the same way, because
  // "which four things are happening right now" is the entire point of a wave.
  if (ev.kind === "node_start"){
    (pending.nodes = pending.nodes || {})[ev.node] = {status: "running"};
  } else if (ev.kind === "node_end"){
    (pending.nodes = pending.nodes || {})[ev.node] =
      {status: ev.error ? "error" : "done", ms: ev.ms};
  }
  if (ev.kind === "report") pending.report = ev;
  else if (ev.kind === "consolidation") pending.consolidation = ev;
  else if (ev.kind === "gate") pending.gate = {decision: ev.decision, reason: ev.reason};
  else if (ev.kind === "llm_start"){
    pending.activeTool = null;
    pending.thinkingAt = Date.now();
  }
  else if (ev.kind === "text") pending.stream = (pending.stream || "") + (ev.delta || "");
  else if (ev.kind === "tool_start"){
    // The durable stream says what is running now. No arguments or output
    // exist yet at this point, so the live row shows only the tool's name.
    pending.activeTool = {tool: ev.tool || "tool", call_id: ev.call_id || "", started: Date.now()};
    pending.stream = "";
  }
  else if (ev.kind === "tool"){
    pending.activeTool = null;
    const structured = ev.status != null || ev.ok === true || ev.ok === false
      || ev.denied === true || ev.timed_out === true || ev.error != null;
    const status = (ev.status === "denied" || ev.denied === true) ? "denied"
      : (ev.status === "error" || ev.status === "stopped" || ev.status === "cancelled"
         || ev.status === "interrupted" || ev.ok === false || ev.timed_out === true
         || ev.error) ? "error"
      : (!structured && (ev.output || "").toLowerCase().startsWith("error")) ? "error"
      : "ok";
    (pending.tools = pending.tools || []).push({
      tool: ev.tool, args: ev.args, output: ev.output, read_first: ev.read_first,
      call_id: ev.call_id || "", duration_ms: ev.duration_ms,
      status: status,
      summary: (ev.output || "").split(". ")[0].slice(0,120)});
    pending.stream = "";   // a new assistant turn begins after the tool result
  } else if (ev.kind === "done"){
    pending.pending = false; pending.stream = ""; pending.activeTool = null;
    pending.at = Date.now();
    // Completed-session totals arrive with the final event; adopt them now
    // instead of leaving the telemetry bar on the previous 5-second refresh.
    if (ev.telemetry && typeof ev.telemetry === "object"
        && typeof D !== "undefined" && D && typeof D === "object"){
      D.session_usage = ev.telemetry;
    }
    if (ev.error) pending.reply = (zh ? "出错：" : "Error: ") + ev.error;
    else Object.assign(pending, ev, {report: ev.report || pending.report,
                                     consolidation: ev.consolidation || pending.consolidation});
    // reply, tools, gate, iterations, latency_ms, consolidation, report
  }
  else if (ev.kind === "route")
    pending.graph = {route: ev.target === "quick_reply" ? "quick" : "full",
                     reason: (pending.graph || {}).reason};
  else if (ev.kind === "triage") (pending.graph = pending.graph || {}).reason = ev.reason;
}

// The composer is a <textarea> (index.html) so a long message wraps instead of
// scrolling sideways. Size it to its content on every change, up to the
// max-height in style.css. Call this anywhere .value is set from code too -
// a textarea does not resize itself.
function autogrow(el){
  if (!el || el.tagName !== "TEXTAREA") return;
  el.style.height = "auto";
  // box-sizing is border-box globally (style.css:1) but scrollHeight excludes
  // the border, so height alone lands 2px short and grows a scrollbar on every
  // keystroke. Measure the border back on.
  const cs = getComputedStyle(el);
  const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
  el.style.height = (el.scrollHeight + border) + "px";
}

// Who else hears a turn: every streamed event, then {kind: "turn_end"} once
// the stream is over, whatever way it ended. Empty on the dashboard; the
// embedded chat (embed.js) adds the one that tells the page around the frame.
const turnWatchers = [];
const tellWatchers = ev => turnWatchers.forEach(w => { try { w(ev); } catch(e){} });

// While newChat() (dock.js) waits for the server to open the new conversation,
// this holds that request. The server sends a message to whichever
// conversation is active, so sendChat waits for it to settle before posting.
let sessionChange = null;
async function sendChat(fromInput){
  const zh = _uiZh();
  const input = fromInput || document.getElementById("msg") || document.getElementById("dmsg");
  const rawText = (input && input.value || "").trim();
  if (!rawText) return;
  // One turn at a time: a second send while a reply is pending would fight
  // over the single active-run slot and the Stop button.
  if (CHAT.some(m => m.pending)) return;
  input.value = "";
  autogrow(input);          // an emptied box must shrink back to one row
  if (input._lxCaret && typeof input._lxCaret.refresh === "function"){
    try { input._lxCaret.refresh(); } catch(e){}
  }
  if (typeof cluesSyncChips === "function"){ try { cluesSyncChips(); } catch(e){} }
  const beforeSend = CHAT.length;
  CHAT.push({role:"user", text: rawText, at: Date.now()});
  const pending = {role:"lingxi", pending:true, stream:"", started: Date.now()};
  CHAT.push(pending);
  if (typeof lxChatMarkEntry === "function") lxChatMarkEntry(beforeSend, CHAT.length);
  syncChatLogs();
  // Tick the elapsed counter and live activity clock while the turn is open.
  const ticker = setInterval(() => { if (pending.pending) syncChatLogs(); }, 1000);
  // ONE turn at a time, and it can be STOPPED. The server keeps generating (a
  // stream has no cancel frame), but aborting the fetch closes the connection,
  // the reader throws, and the card is marked stopped -- which is what "Stop"
  // has to mean from the only side the browser controls.
  setStreaming(pending);
  if (typeof runFlowBegin === "function") runFlowBegin(rawText, window.lingxiDaemonMode ? "daemon" : "dashboard");
  try {
    if (sessionChange) await sessionChange;   // a new chat is still opening
    // Explicit @file:/@clue: mentions expand into bounded <referenced_context>
    // on the wire only; the bubble keeps what the person typed. The helper
    // reads referenced files asynchronously, is optional (WP-D clues), and any
    // failure falls back to the plain typed message.
    let text = rawText;
    if (typeof cluesBuildReferencedMessage === "function"){
      try {
        const built = await cluesBuildReferencedMessage(rawText);
        if (typeof built === "string" && built.trim()) text = built;
      } catch(e){ text = rawText; }
    }
    if (window.lingxiDaemonMode && typeof runSubmit === "function"){
      // Daemon mode: the run is durable and owned by the server. We only read
      // its persisted events; closing or reloading this page does not stop it
      // and resumeDaemonRun() continues from the saved cursor/run id.
      const signal = turnSignal();
      const started = pending.started;
      if (typeof runStartTurn === "function"){
        await runStartTurn(text, pending, signal);
      } else {
        const runSession = typeof runSessionId === "function" ? runSessionId() : "default";
        const run = await runSubmit(text, daemonRunIdemKey(), runSession);
        if (typeof runBelongsTo === "function" && !runBelongsTo(run, runSession)){
          throw new Error("The run service returned a run for a different session.");
        }
        daemonRunId = run.id;
        rememberDaemonRun(run.id, text, started, runSession);
        await runConsume(run.id, pending, signal, runSession);
        forgetDaemonRun(run.id, null, runSession);
        daemonRunId = null;
      }
      noteStatus(200);
    } else {
    const res = await fetch("/api/chat/stream", {method:"POST", signal: turnSignal(),
      headers:{"Content-Type":"application/json"}, body:JSON.stringify({message:text})});
    noteStatus(res.status);
    // A refusal that is not a stream (an ended session answers 401 with a
    // JSON body) has no data: frames, so read its sentence instead of
    // leaving an empty card.
    if (!res.ok && !(res.headers.get("Content-Type") || "").startsWith("text/event-stream")){
      let body = null;
      try { body = await res.json(); } catch(e){ /* not JSON */ }
      throw (body && body.error) || ("HTTP " + res.status);
    }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;){
      const {value, done} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream:true});
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0){
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!line.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          applyStreamEvent(pending, ev);
          tellWatchers(ev);
        } catch(e){}
        syncChatLogs();
      }
    }
    }
  } catch(e){
    Object.assign(pending, {pending:false, activeTool:null, at:Date.now(),
      reply: isAbort(e) ? (zh ? "（已停止）" : "Stopped.")
      : (zh ? "出错：" : "Error: ") + e});
  }
  clearInterval(ticker);
  if (pending.pending) pending.pending = false;   // stream ended without a 'done'
  // A daemon run's terminal event already ended the flow card. Legacy abort /
  // thrown error / EOF without a done event must not leave it "running".
  if (typeof runFlowEnd === "function"){
    const stoppedReplies = ["Stopped.", "（已停止）", "Cancellation requested.", "（已请求取消）", "（正在取消…）"];
    const why = pending.reply && /^(Error:|出错：)/.test(pending.reply) ? pending.reply
      : (stoppedReplies.includes(pending.reply) ? "stopped"
      : (!pending.reply ? (zh ? "流已结束，但没有收到回复" : "stream ended without a reply") : undefined));
    runFlowEnd(why ? {error: why} : {reply: pending.reply || ""});
  }
  daemonRunId = null;
  turnAbort = null;
  setStreaming(null);
  syncChatLogs();
  tellWatchers({kind: "turn_end"});
  input.focus();
  // "Paused. Send a message to wake it." — this IS that message, and the turn
  // above already woke the container. Nothing else pulls /api/data again, so
  // without this the banner keeps saying "paused" while the reply sits in the
  // dock and every card on the page stays frozen on pre-pause data for the
  // life of the page. User-driven on purpose: no background header.
  if (paused) await refresh();
}
// --- Stop: the one control a streaming chat must have.
let turnAbort = null;

function turnSignal(){
  turnAbort = typeof AbortController === "function" ? new AbortController() : null;
  return turnAbort ? turnAbort.signal : undefined;
}
function isAbort(e){
  return !!e && (e.name === "AbortError" || /abort/i.test(String(e.message || e)));
}
function setStreaming(pending){
  const stop = document.getElementById("dstop");
  if (!stop) return;
  stop.hidden = !pending;
  stop.onclick = pending ? stopTurn : null;
}
function stopTurn(){
  const zh = _uiZh();
  const pending = CHAT.find(m => m.pending);
  if (window.lingxiDaemonMode){
    if (daemonRunId && typeof runCancel === "function"){
      // Durable run: ask the daemon to cancel. A queued run ends immediately;
      // a running one is flagged and ends after its current model step, so we
      // stay honest and keep reading until the terminal event.
      runCancel(daemonRunId);
      if (pending) pending.cancelling = true;
      toast(zh
        ? "已请求取消：本回合会在模型返回后结束，期间工具、记忆与计费仍可能完成"
        : "Cancellation requested: this turn finishes first; tools and memory may still complete.");
      syncChatLogs();
      return;
    }
    // The submit POST is still in flight. Stop the reader intent; runStartTurn
    // requests cancellation as soon as the run id comes back.
    if (turnAbort){ try { turnAbort.abort(); } catch(e){ /* already gone */ } }
    turnAbort = null;
    if (pending){
      pending.pending = false;
      pending.reply = zh ? "（已请求取消）" : "Cancellation requested.";
    }
    setStreaming(null);
    syncChatLogs();
    return;
  }
  daemonRunId = null;
  if (turnAbort){ try { turnAbort.abort(); } catch(e){ /* already gone */ } }
  turnAbort = null;
  if (pending){
    pending.pending = false;
    pending.reply = zh ? "（已停止）" : "Stopped.";
  }
  setStreaming(null);
  syncChatLogs();
}

// --- 导出 / 复制整段对话. One conversation as Markdown: your line as a quote,
// the reply as-is (it already IS markdown), a rule between turns. Tool cards
// are dropped on purpose — their argument blobs belong in the trace, not in a
// note someone is going to paste to a colleague.
function conversationMarkdown(){
  const who = _uiZh() ? "你" : "You";
  const parts = [];
  for (const m of CHAT){
    if (m.role === "user")
      parts.push(`**${who}**\n\n> ${String(m.text || "").replace(/\n/g, "\n> ")}`);
    else parts.push(String(m.reply || m.stream || "").trim() || "（…）");
  }
  return `# Lingxi · ${new Date().toLocaleString()}\n\n` + parts.join("\n\n---\n\n") + "\n";
}
async function copyConversation(){
  const md = conversationMarkdown();
  if (!CHAT.length) return;
  try {
    await navigator.clipboard.writeText(md);
    toast(_uiZh() ? "已复制整段对话" : "Conversation copied");
  } catch(e){
    exportConversation();   // clipboard blocked (not a secure origin): download instead
  }
}
function exportConversation(){
  if (!CHAT.length) return;
  const name = `lingxi-chat-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
  const blob = new Blob([conversationMarkdown()], {type: "text/markdown;charset=utf-8"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(_uiZh() ? "已导出为 Markdown" : "Saved as Markdown");
}
// A one-line confirmation at the bottom of the dock — the only feedback a
// silent clipboard call can give, and this app has nowhere else to put it.
function toast(message){
  const el = document.getElementById("lingxi-toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("on");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("on"), 1800);
}

// The composer alone: Send, Enter, autogrow. Shared by the dashboard's dock
// (wireDock, below) and the embedded chat (embed.js), which has no dock to
// open or close.
function wireComposer(){
  const b = document.getElementById("dsend"), i = document.getElementById("dmsg");
  if (b) b.onclick = () => sendChat(i);
  // Enter sends; Shift+Enter is a real newline now that this is a textarea.
  // preventDefault stops the sending keystroke also inserting that newline.
  if (i) i.onkeydown = e => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing){ e.preventDefault(); sendChat(i); }
    // Escape stops a reply that is still streaming. In the composer only: an
    // Escape anywhere else belongs to whatever menu or dialog is open.
    else if (e.key === "Escape" && CHAT.some(m => m.pending)){ e.preventDefault(); stopTurn(); }
  };
  if (i) i.oninput = () => autogrow(i);
  if (i && typeof initComposerMotion === "function") initComposerMotion(i);
}
function wireDock(){
  wireComposer();
  // File-path links in chat (rendered by util.js markdown or tool cards) open
  // in the workbench Files tab when marked data-wb-file; the root is optional.
  const log = document.getElementById("docklog");
  if (log && !log._lxWbFileWired){
    log._lxWbFileWired = true;
    log.addEventListener("click", e => {
      const a = e.target && e.target.closest ? e.target.closest("[data-wb-file]") : null;
      if (!a) return;
      const wb = window.LX_WORKBENCH;
      if (!wb || typeof wb.openFile !== "function") return;
      e.preventDefault();
      try { wb.openFile(a.getAttribute("data-wb-file"), {root: a.getAttribute("data-wb-root") || undefined}); } catch(err){}
    });
  }
  const close = document.getElementById("dock-close"), reopen = document.getElementById("dock-reopen");
  const setClosed = v => { document.body.classList.toggle("dock-closed", v); localStorage.setItem("dockClosed", v?"1":"0"); };
  if (close) close.onclick = () => setClosed(true);
  if (reopen) reopen.onclick = () => setClosed(false);
  const saved = localStorage.getItem("dockClosed");
  setClosed(saved === null ? window.innerWidth < 1180 : saved === "1");
  syncChatLogs();
}
