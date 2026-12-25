// lingxi dashboard — the Observability page and the Evals page (spec 012).
// Classic <script>, shared global scope; load order and rules: static/README.md.
//
// Observability shows what happened: four cards over four tabs, in one order
// with one set of names (Turns, Tools, Memory, Spend), each card opening its
// tab. Evals judge whether it was good, so they have a page of their own,
// #evals; #observability/evals is its old address and render() in main.js
// sends it there. Both pages read GET /api/observability, which
// lingxi/ops/observability.py builds from this home's traces, usage.jsonl and
// receipts. #ops is the old name of Observability; render() maps it here.

const OBS_TABS = [["turns","Turns"],["tools","Tools"],["memory","Memory"],["spend","Spend"]];
const OBS_TAB_ZH = {turns: "轮次", tools: "工具", memory: "记忆", spend: "花费"};
const OBS_CAPTION = {
  page: "Observability answers three questions from your traces and spend ledger: what did it do, what did it cost, and what did it remember.",
  turns: "A trace is the record of one turn: its steps in order, each with its input, output, time and cost. Open a turn to see them.",
  tools: "Every tool call in your traces, grouped by where it went: treg, Lingxi Memory, or this machine.",
  memory: "Each turn's memory: whether the retrieval gate looked, how many memories went into the prompt, and how many facts it kept afterwards.",
  spend: "What the turns cost. Total is charged plus estimated: charged is what the platform billed for the turns it priced exactly, estimated is tokens × list price for the rest.",
  tokens: "Tokens are what model calls are charged by; tools and memory are charged per call.",
  evals: "Evals judge whether a turn or a release was good: tests, an AI judge, a human.",
  yours: "Five checks grade each of your turns from its trace: whether the reply's spend matches the trace, whether a research turn saved one report, whether the reply's numbers came from a tool, whether a failed tool call was handled, and whether the turn stayed under budget.",
  release: "The checks below grade the Lingxi Agent code, not your turns: they decide whether a commit may ship.",
};
const OBS_CAPTION_ZH = {
  page: "可观测性根据追踪记录与花费账本回答三个问题：它做了什么、花了多少、记住了什么。",
  turns: "追踪记录是一轮对话的完整过程：按顺序排列的每个步骤，以及各自的输入、输出、耗时与费用。展开一轮即可查看。",
  tools: "追踪记录里的每一次工具调用，按去向分组：treg、Lingxi Memory 或本机。",
  memory: "每一轮的记忆情况：检索闸门是否查过、多少条记忆进入了提示词，以及之后保留了多少条事实。",
  spend: "这些轮次花了多少钱。合计 = 已计费 + 估算：已计费是平台对精确计价的轮次实际收取的金额，估算则按 Token 数 × 标价计算其余轮次。",
  tokens: "模型调用按 Token 计费；工具与记忆按调用次数计费。",
  evals: "评测判断一轮对话或一次发布是否合格：包括测试、模型评判和人工评审。",
  yours: "每轮对话都会根据追踪记录接受五项检查：回复的花费是否与追踪记录一致、研究型轮次是否保存了一份报告、回复里的数字是否来自工具、失败的工具调用是否得到处理，以及这一轮是否在预算之内。",
  release: "下面的检查评判的是 Lingxi Agent 的代码，而不是你的对话：它们决定一次提交能否发布。",
};
const OBS_WINDOWS = [["today","Today"],["7d","7 days"],["all","All"]];
const OBS_WINDOWS_ZH = {today: "今天", "7d": "7 天", all: "全部"};
// The page's own state: the window the Tools tab reads, the last answer, and
// which turns are open. Kept here so the 5s refresh redraws without closing
// a waterfall someone is reading.
const OBS = {window: "7d", data: null, at: 0, loading: false, open: new Set(), drawn: new Set(), note: "",
             judging: new Set(), judged: {}};

async function loadObservability(background = false){
  if (OBS.loading) return;
  OBS.loading = true;
  try {
    const res = await fetch(`/api/observability?window=${encodeURIComponent(OBS.window)}`, background ? {headers: BG} : undefined);
    if (res.ok){ OBS.data = await res.json(); OBS.at = Date.now(); }
  } catch(e){ /* server restarting: keep the last answer */ }
  finally { OBS.loading = false; }
  if (activeView === "observability" || activeView === "evals") render();
  if (typeof refreshObsModalIfOpen === "function") refreshObsModalIfOpen();
}
function obsWindow(w){
  OBS.window = w; OBS.at = 0;
  loadObservability(false);
}
function obsToggle(key){
  if (OBS.open.has(key)) OBS.open.delete(key); else OBS.open.add(key);
  if (typeof _obsModalSection !== "undefined" && _obsModalSection) refreshObsModalIfOpen();
  else render();
}

const obsCap = key => {
  const zh = typeof langZh === "function" && langZh();
  return `<div class="obs-cap">${esc((zh ? OBS_CAPTION_ZH[key] : OBS_CAPTION[key]) || OBS_CAPTION[key] || "")}</div>`;
};
const obsUsd = n => n == null ? "—" : Number(n) === 0 ? "$0" : money(Number(n));
const obsWhen = ts => esc((ts||"").replace("T"," ").slice(0,19));
const obsNum = n => n == null ? "—" : Number(n).toLocaleString();
const obsTok = n => n == null ? "—" : n >= 1e6 ? (n/1e6).toFixed(1) + "M" : n >= 1e3 ? (n/1e3).toFixed(1) + "k" : String(n);
// A bar with no chart library: segments [[value, chartIndex, label]], each
// sized by its share of `max` (default: their own sum).
function obsBar(segments, max){
  const total = max || segments.reduce((a, [v]) => a + (v || 0), 0);
  if (!total) return `<span class="obs-bar seg"></span>`;
  return `<span class="obs-bar seg">${segments.filter(([v]) => v > 0).map(([v, c, label]) =>
    `<i class="obs-seg obs-c${c}" style="width:${(v / total * 100).toFixed(2)}%" title="${esc(label || "")}"></i>`).join("")}</span>`;
}
const SOURCE_LABEL = {treg: "treg", lingxi_memory: "Lingxi Memory", local: "local"};
const SOURCE_LABEL_ZH = {treg: "treg", lingxi_memory: "Lingxi Memory", local: "本机"};
const obsSource = s => {
  const zh = typeof langZh === "function" && langZh();
  return esc((zh ? SOURCE_LABEL_ZH : SOURCE_LABEL)[s] || s || (zh ? "本机" : "local"));
};
// Backend enums that are shown as words (never as ids in an onclick or class).
function obsGateWord(decision, zh){
  return zh ? ({retrieve: "检索", skip: "跳过"}[decision] || decision || "?") : (decision || "?");
}
function obsVerdictWord(v, zh){
  return zh ? ({pass: "通过", fail: "失败", skipped: "跳过", success: "成功", failure: "失败", missing: "缺失",
    "not run": "未运行", passed: "通过", failed: "失败"}[v] || v) : v;
}
const OBS_CHECK_NAME_ZH = {
  spend_claim: "花费声明",
  one_report: "单份报告",
  grounded_numbers: "数字有据",
  errors_handled: "错误处理",
  under_budget: "预算之内",
  answer_grounded: "回答有据",
};
const OBS_CHECK_WHAT_ZH = {
  spend_claim: "回复中声明的花费与追踪记录里的 treg 金额一致",
  one_report: "研究型轮次恰好保存一份报告",
  grounded_numbers: "回复中的数字出现在工具输出、记忆或用户消息中",
  errors_handled: "每个失败的工具调用都重试过或在回复中提及",
  under_budget: "这一轮的花费低于单轮预算（LINGXI_TURN_BUDGET_USD）",
};
const obsCheckWhat = (name, what, zh) => zh ? (OBS_CHECK_WHAT_ZH[name] || what) : what;
// The backend's story line is a fixed vocabulary ("question", "gate skip",
// "3 loops", ...). Translate the shapes here so the line survives the SVG/text
// pass, and never translate the model output it points at.
function obsStoryText(p, zh){
  if (!zh) return p.text || "";
  const n = parseInt(p.text, 10);
  switch (p.part){
    case "question": return "问题";
    case "gate": {
      const m = /^gate\s+(\S+)/.exec(p.text || "");
      if (!m) return p.text || "闸门";
      return "闸门 " + ({retrieve: "检索", skip: "跳过"}[m && m[1]] || (m && m[1]) || "?");
    }
    case "memories": return `${Number.isFinite(n) ? n : 0} 条记忆`;
    case "loops": return `${Number.isFinite(n) ? n : 0} 轮主循环`;
    case "limit": return "达到上限，直接作答";
    case "treg": return `${Number.isFinite(n) ? n : 0} 次 treg 调用`;
    case "report": return "已保存报告";
    default: return p.text || "";
  }
}

// ---------- Turns: one row per turn; open it for the waterfall (spec 016)
// The waterfall is one grid with one shared time axis. Its head says what
// the turn did in one line (the story, built by observability.story()), then
// lists any failures, then the rows: what ran before the loop, one summary
// row per loop (closed until clicked, unless it holds a failure), and what
// ran after the reply. A step's arguments and output sit behind "details".
// Open loops and open details live in OBS.open beside the open turns, keyed
// "<turn>|l<loop>" and "<turn>|s<step>", so the 5s refresh keeps them.
const obsTurnKey = (t, i) => String(t.turn_id || t.ts || i).replace(/[^A-Za-z0-9_:.+-]/g, "");
const obsRowId = (key, part) => "wf-" + key.replace(/[^A-Za-z0-9_-]/g, "") + "-" + part;
function obsLoopToggle(key, loop){ obsToggle(`${key}|l${loop}`); }
function obsDetailToggle(key, i){ obsToggle(`${key}|s${i}`); }
function obsAllLoops(key, loops, open){
  for (let n = 1; n <= loops; n++){ if (open) OBS.open.add(`${key}|l${n}`); else OBS.open.delete(`${key}|l${n}`); }
  if (typeof _obsModalSection !== "undefined" && _obsModalSection) refreshObsModalIfOpen();
  else render();
}
// Open a row's loop (and its details, for a failure), redraw, and scroll to it.
function obsJump(key, loop, step, details){
  if (loop) OBS.open.add(`${key}|l${loop}`);
  if (details && step != null) OBS.open.add(`${key}|s${step}`);
  if (typeof _obsModalSection !== "undefined" && _obsModalSection) refreshObsModalIfOpen();
  else render();
  const el = document.getElementById(obsRowId(key, step != null ? "s" + step : "l" + loop));
  if (el) el.scrollIntoView({block: "center"});
}
// What one step is, in the row's name cell, and what it keeps behind "details".
function obsStepName(s){
  const zh = typeof langZh === "function" && langZh();
  let name = "", detail = [];
  if (s.kind === "gate"){
    name = esc(obsGateWord(s.decision, zh));
    if (s.reason) detail.push(esc(s.reason));
  } else if (s.kind === "llm"){
    name = `${s.call && s.call !== "loop" ? esc(s.call) + " · " : ""}<code>${esc(s.model || "")}</code> · ${zh
      ? `输入 ${obsTok(s.in)} / 输出 ${obsTok(s.out)}`
      : `${obsTok(s.in)} in / ${obsTok(s.out)} out`}`;
  } else if (s.kind === "tool" || s.kind === "memory"){
    name = `<code>${esc(s.tool)}</code>${s.endpoint_id ? ` <code>${esc(s.endpoint_id)}</code>` : ""}`;
    if (s.source === "lingxi_memory" && s.span === "retrieval" && s.results != null)
      name += zh ? ` · 返回 ${s.results} 条` : ` · ${s.results} came back`;
    if (!s.ok) name += " " + (zh ? uiBadge("错误", "bad") : uiBadge("error", "bad"));
    detail.push(`<span class="obs-io">${zh ? "来源" : "source"}</span> ${obsSource(s.source)}`);
    if (s.source === "lingxi_memory" && s.span === "retrieval"){
      if (s.query) detail.push(`<span class="obs-io">${zh ? "查询" : "query"}</span> “${esc(s.query)}”`);
      if (matchesUrl(s.retrieval_trace_id))
        detail.push(uiLink(zh ? "查看匹配记录" : "see the match", matchesUrl(s.retrieval_trace_id)));
    }
    if (s.args) detail.push(`<span class="obs-io">${zh ? "输入" : "in"}</span> <code>${esc(s.args)}</code>`);
    if (s.error) detail.push(`<span class="obs-io">${zh ? "错误" : "error"}</span> ${esc(s.error)}`);
    else if (s.output) detail.push(`<span class="obs-io">${zh ? "输出" : "out"}</span> <code>${esc(s.output)}</code>`);
  } else if (s.kind === "consolidation"){
    name = zh
      ? `整理后保留 ${s.new_facts} 条${s.sent ? ` · 发送 ${s.sent} 条` : ""}${s.local_only ? ` · 仅本机 ${s.local_only} 条` : ""}`
      : `consolidation kept ${s.new_facts}${s.sent ? ` · ${s.sent} sent` : ""}${s.local_only ? ` · ${s.local_only} local only` : ""}`;
    (s.facts || []).forEach(f => detail.push(esc(f)));
  } else if (s.kind === "hook"){
    name = `${esc(s.event)} · <code>${esc(s.plugin)}</code> <code>${esc(s.tool)}</code>`;
    if (!s.ok) name += " " + (zh ? uiBadge("错误", "bad") : uiBadge("error", "bad"));
    if (s.deny) detail.push(`<span class="obs-io">${zh ? "已拒绝" : "refused"}</span> ${esc(s.deny)}`);
    if (s.context_chars) detail.push(zh
      ? `<span class="obs-io">上下文</span> ${esc(String(s.context_chars))} 个字符`
      : `<span class="obs-io">context</span> ${esc(String(s.context_chars))} characters`);
    if (s.error) detail.push(`<span class="obs-io">${zh ? "错误" : "error"}</span> ${esc(s.error)}`);
  } else if (s.kind === "report"){
    name = zh ? `已保存报告${s.title ? " · " + esc(s.title) : ""}` : `report saved${s.title ? " · " + esc(s.title) : ""}`;
  } else {
    name = esc(s.detail || s.kind || "");
  }
  return {name, detail};
}
const obsHot = labels => {
  const zh = typeof langZh === "function" && langZh();
  return (labels || []).map(l => uiBadge(esc(zh ? ({slowest: "最慢", "most $": "最贵"}[l] || l) : l), "warn")).join(" ");
};
// One bar on the turn's axis: from..to in ms, drawn segmented. A sub-second
// step keeps a 0.6% sliver so its place on the axis stays visible.
function obsAxisBar(from, ms, total, kind){
  if (!total || from == null || ms == null) return "";
  const left = Math.max(0, from / total * 100), width = Math.max(0.6, ms / total * 100);
  return `<span class="wf-track seg"><span class="wf-fill wf-${kind}" style="left:${left.toFixed(2)}%;width:${Math.min(width, 100 - left).toFixed(2)}%"></span></span>`;
}
// One grid row: kind, name, bar, hotspot labels, time, dollars, and the details toggle.
const obsGridRow = (cls, id, cells) => `<div class="wf-row ${cls}"${id ? ` id="${id}"` : ""}>${
  ["kind", "name", "bar", "hot", "time", "usd", "more"].map((c, i) => `<span class="wf-c-${c}">${cells[i] || ""}</span>`).join("")}</div>`;
// The kind column's word: the span kind, with memory_write said as "write".
const OBS_KIND_ZH = {gate: "闸门", llm: "模型", tool: "工具", memory: "记忆", consolidation: "整理",
                     hook: "钩子", report: "报告", retrieval: "检索", memory_write: "写入", receipt: "回执"};
const obsKindLabel = kind => {
  const zh = typeof langZh === "function" && langZh();
  if (zh) return OBS_KIND_ZH[kind] || kind;
  return kind === "memory_write" ? "write" : kind;
};
function obsStepRow(t, key, s, i, total, child){
  const zh = typeof langZh === "function" && langZh();
  const kind = s.span || s.kind;
  const {name, detail} = obsStepName(s);
  const time = s.duration_ms != null ? secs(s.duration_ms) : (s.span_ms != null ? "~" + secs(s.span_ms) : "");
  const usd = s.kind === "llm" || s.usd != null ? obsUsd(s.usd) : "—";
  const open = OBS.open.has(`${key}|s${i}`);
  const more = detail.length ? uiButton(open
    ? (zh ? "详情 &#9662;" : "details &#9662;")
    : (zh ? "详情" : "details"), {level: "tertiary", size: "sm", onclick: `obsDetailToggle('${key}',${i})`}) : "";
  const at = s.at_ms != null && s.span_ms != null ? s.at_ms - s.span_ms : null;
  const row = obsGridRow(`wf-step${child ? " wf-child" : ""}${s.ok === false ? " wf-failed" : ""}`, obsRowId(key, "s" + i),
    [obsKindLabel(kind), name, obsAxisBar(at, s.span_ms, total, kind), obsHot(s.hot), time, usd, more]);
  return row + (open ? `<div class="wf-detail${child ? " wf-child" : ""}"><div class="wf-detail-body">${detail.map(x => `<div>${x}</div>`).join("")}</div></div>` : "");
}
// A loop's summary row: its model, how many tools it called, its failures,
// its span on the axis, its time and dollars, and its steps' hotspot labels.
function obsLoopRow(t, key, n, items, total){
  const zh = typeof langZh === "function" && langZh();
  const open = OBS.open.has(`${key}|l${n}`);
  const steps = items.map(([s]) => s);
  const llm = steps.find(s => s.kind === "llm") || {};
  const tools = steps.filter(s => s.kind === "tool" || s.kind === "memory").length;
  const errors = steps.filter(s => s.ok === false).length;
  const starts = steps.filter(s => s.at_ms != null && s.span_ms != null).map(s => s.at_ms - s.span_ms);
  const ends = steps.filter(s => s.at_ms != null).map(s => s.at_ms);
  const from = starts.length ? Math.min(...starts) : null, to = ends.length ? Math.max(...ends) : null;
  const ms = from != null && to != null ? to - from : null;
  const usd = steps.reduce((a, s) => a + (s.usd || 0), 0);
  const hot = [...new Set(steps.flatMap(s => s.hot || []))];
  const name = [`<code>${esc(llm.model || "")}</code>`,
                tools ? (zh ? `${tools} 次工具调用` : `${tools} tool${tools === 1 ? "" : "s"}`) : (zh ? "回复" : "reply"),
                errors ? (zh ? `${errors} 个错误` : `${errors} error${errors === 1 ? "" : "s"}`) : ""]
    .filter(Boolean).join(" · ");
  const head = uiButton(zh ? `${open ? "&#9662;" : "&#9656;"} 主循环 ${n}` : `${open ? "&#9662;" : "&#9656;"} loop ${n}`,
    {level: "tertiary", size: "sm", onclick: `obsLoopToggle('${key}',${n})`,
    attrs: `aria-expanded="${open}"`});
  const row = obsGridRow(`wf-loop${open ? " on" : ""}`, obsRowId(key, "l" + n),
    [head, name, obsAxisBar(from, ms, total, "llm"), obsHot(hot), ms != null ? "~" + secs(ms) : "", obsUsd(usd), ""]);
  return row + (open ? items.map(([s, i]) => obsStepRow(t, key, s, i, total, true)).join("") : "");
}
function obsWaterfall(t, key, total){
  const zh = typeof langZh === "function" && langZh();
  // the receipt is bookkeeping: the total row carries what it says
  const rows = [];
  t.steps.forEach((s, i) => {
    if (s.kind === "receipt") return;
    const last = rows[rows.length - 1];
    if (s.phase === "loop"){
      if (last && last.loop === s.loop) last.items.push([s, i]);
      else rows.push({loop: s.loop, items: [[s, i]]});
    } else rows.push({step: s, i});
  });
  const axis = obsGridRow("wf-axis", "", [zh ? "类型" : "kind", zh ? "名称" : "name",
    `<span class="wf-axis-ends"><span>0s</span><span>${total ? secs(total) : ""}</span></span>`, "",
    zh ? "耗时" : "time", "$", ""]);
  const receipt = [...t.steps].reverse().find(s => s.kind === "receipt");
  const credits = receipt && receipt.credits != null ? ` · ${obsNum(receipt.credits)} ${zh ? "积分" : "credits"}` : "";
  const foot = obsGridRow("wf-total", "", ["", `${zh ? "合计" : "total"}${credits}`,
    "", "", secs(t.latency_ms), obsUsd(t.usd) + (t.has_receipt && receipt && receipt.estimate === false ? "" : (zh ? " 估算" : " est")), ""]);
  const body = rows.map(r => r.items ? obsLoopRow(t, key, r.loop, r.items, total) : obsStepRow(t, key, r.step, r.i, total, false)).join("");
  return `<div class="wf" role="table">${axis}${body}${foot}</div>`;
}
// The one slot for a turn's badges, under the story line: today the scores
// spec 012 reads from `score` events; spec 015's pass/fail chips go here too.
// The badges slot under the story line: the turn's checks (spec 015, below).
function obsTurnBadges(t, key){
  return obsTurnChecks(t, key);
}
// The waterfall's head: the story line (each part opens its row), the badges
// slot, one notice per failure, and Open all / Close all.
function obsTurnHead(t, key){
  const zh = typeof langZh === "function" && langZh();
  const steps = t.steps;
  const parts = (t.story || []).map(p => {
    const text = esc(zh ? obsStoryText(p, zh) : p.text) + (p.part === "treg" ? " " + obsUsd(p.usd) : "");
    if (p.step == null && p.loop == null) return `<span>${text}</span>`;
    const s = p.step != null ? steps[p.step] : null;
    const loop = s ? (s.phase === "loop" ? s.loop : 0) : p.loop;
    return uiButton(text, {level: "tertiary", size: "sm", cls: "wf-part", onclick: `obsJump('${key}',${loop},${p.step != null ? p.step : "null"},false)`});
  });
  const tail = [secs(t.latency_ms), obsUsd(t.usd) + (t.has_receipt ? "" : (zh ? " 估算" : " est"))].join(" · ");
  const story = `<div class="wf-story">${parts.join(`<span class="wf-arrow">&rarr;</span>`)}<span class="wf-tail">· ${tail}</span></div>`;
  const errors = (t.errors || []).map(e => uiNotice("failed",
    `<code>${esc(e.tool)}</code>${e.endpoint_id ? ` <code>${esc(e.endpoint_id)}</code>` : ""} ${esc(e.error)}`,
    `<span class="meta">${zh
      ? (e.phase === "loop" ? `主循环 ${e.loop}` : e.phase === "after" ? "回复之后" : "主循环之前")
      : (e.phase === "loop" ? "loop " + e.loop : e.phase === "after" ? "after the reply" : "before the loop")}</span> `
      + uiButton(zh ? "查看" : "show", {level: "tertiary", size: "sm", onclick: `obsJump('${key}',${e.phase === "loop" ? e.loop : 0},${e.step},true)`}))).join("");
  const graph = t.graph ? (zh
      ? `工作流 ${esc(t.graph.workflow)}：${t.graph.path.map(esc).join(" &rarr; ")}${t.graph.ms != null ? " · " + secs(t.graph.ms) : ""} · `
      : `graph ${esc(t.graph.workflow)}: ${t.graph.path.map(esc).join(" &rarr; ")}${t.graph.ms != null ? " · " + secs(t.graph.ms) : ""} · `) : "";
  const where = t.turn_id
    ? (zh ? `轮次 <code>${esc(t.turn_id)}</code> · ` : `turn <code>${esc(t.turn_id)}</code> · `)
    : (zh ? "旧版追踪：没有轮次 ID 或工具耗时；时间按日志行之间的间隔测量 · "
          : "older trace: no turn id or tool durations; times are measured between lines · ");
  const tools = t.loops ? `<span class="wf-tools">${uiButton(zh ? "全部展开" : "Open all", {level: "tertiary", size: "sm", onclick: `obsAllLoops('${key}',${t.loops},true)`})}${
    uiButton(zh ? "全部收起" : "Close all", {level: "tertiary", size: "sm", onclick: `obsAllLoops('${key}',${t.loops},false)`})}</span>` : "";
  return story + obsTurnBadges(t, key) + errors + `<div class="wf-meta"><span class="meta">${graph}${where}${obsWhen(t.ts)}</span>${tools}</div>`;
}
function obsTurns(d){
  const zh = typeof langZh === "function" && langZh();
  const turns = d.turns || [];
  let h = obsCap("turns");
  if ((d.trace_errors||[]).length){
    h += d.trace_errors.map(e => uiNotice("failed", `${uiBadge(zh ? "追踪数据编码错误" : "trace encoding error", "bad")}
      <code>${esc(e.file)}</code>: ${esc(e.error)}`)).join("");
  }
  if (!turns.length) return h + uiCard(`<span class="empty">${zh
    ? "还没有追踪到任何轮次。给 Lingxi 发一条消息，它就会出现在这里。"
    : "no turns traced yet. Send Lingxi a message and it appears here."}</span>`);
  h += turns.map((t, i) => {
    const key = obsTurnKey(t, i);
    const open = OBS.open.has(key);
    const meta = [obsTurnChip(t), secs(t.latency_ms),
                  t.loops ? (zh ? `${t.loops} 次主循环` : `${t.loops} loop${t.loops === 1 ? "" : "s"}`) : "",
                  zh ? `${t.tool_calls} 次工具调用` : `${t.tool_calls} tool${t.tool_calls === 1 ? "" : "s"}`,
                  t.tokens_in || t.tokens_out ? (zh
                    ? `输入 ${obsTok(t.tokens_in)} / 输出 ${obsTok(t.tokens_out)}`
                    : `${obsTok(t.tokens_in)} in / ${obsTok(t.tokens_out)} out`) : "",
                  obsUsd(t.usd) + (t.has_receipt ? "" : (zh ? " 估算" : " est")),
                  t.gate ? (zh ? `闸门 ${esc(obsGateWord(t.gate, true))}` : `gate ${esc(t.gate)}`) : "",
                  t.unfinished ? (zh ? "尚未结束" : "never finished") : ""].filter(Boolean).join(" · ");
    const row = uiRow(`<span class="meta">${obsWhen(t.ts).slice(5,16)}</span>`,
      `${open ? "&#9662;" : "&#9656;"} ${esc(t.user_message || (zh ? "（无消息）" : "(no message)"))}`, meta,
      {onclick: `obsToggle('${key}')`, cls: open ? "on" : ""});
    if (!open) return row;
    // A failed step opens its loop the first time the turn is drawn open, so
    // a failure is never behind a closed row; after that, the reader decides.
    if (!OBS.drawn.has(key)){
      OBS.drawn.add(key);
      (t.errors || []).forEach(e => { if (e.phase === "loop") OBS.open.add(`${key}|l${e.loop}`); });
    }
    const total = Math.max(t.latency_ms || 0, ...t.steps.map(s => s.at_ms || 0)) || null;
    return row + uiCard(obsTurnHead(t, key) + obsWaterfall(t, key, total), {size: "sm", cls: "obs-wf"});
  }).join("");
  return h;
}

// ---------- Turn checks (spec 015): the five code checks on every turn, and
// the AI judge when someone asked for it. observability.build_turn() puts
// them in t.scores: source "code" with value 1 (pass), 0 (fail) or null
// (n/a), and source "judge" with a 0-1 score. They live in the dashboard
// only; the chat keeps its one receipt line under each reply.
const obsCheckName = n => {
  const zh = typeof langZh === "function" && langZh();
  const name = String(n || "");
  return esc(zh ? (OBS_CHECK_NAME_ZH[name] || name.replace(/_/g, " ")) : name.replace(/_/g, " "));
};
// The backend builds one-line diagnostics for the five code checks. Their
// shapes are finite; keep the Chinese page from showing English tooltips.
function obsNoteText(note){
  const zh = typeof langZh === "function" && langZh();
  const s = String(note || "");
  if (!zh || !s) return s;
  const fixed = {
    "the reply states no spend": "回复未说明花费",
    "not a research turn": "本轮不是调研任务",
    "older trace: reports were not traced": "旧追踪记录：没有报告保存的追踪",
    "the message asked for no report and one was saved": "消息没有要求报告，却保存了一份",
    "the message asked for no report": "消息没有要求报告",
    "one report saved": "已保存一份报告",
    "the report is in the reply; no Lingxi Memory to save it to": "报告已在回复中；没有可保存它的 Lingxi Memory",
    "answered from memory: no research tool ran and no save was asked": "直接凭记忆回答：没有运行调研工具，也没有要求保存",
    "a research turn with no report saved and none in the reply": "调研轮次没有保存报告，回复里也没有",
    "older trace: tool outputs may be cut": "旧追踪记录：工具输出可能被截断",
    "no tool call failed": "没有失败的工具调用",
    "no cost recorded": "未记录花费",
    "check error": "检查出错",
  };
  if (fixed[s]) return fixed[s];
  let m;
  if ((m = s.match(/^(\d+) of (\d+) numbers found in the turn's sources(?:; not found: (.*))?$/)))
    return `${m[1]} / ${m[2]} 个数字已在本轮来源中找到` + (m[3] ? `；未找到：${m[3]}` : "");
  if ((m = s.match(/^(\d+) number\(s\) in the reply; the check needs 3$/)))
    return `回复里有 ${m[1]} 个数字；检查需要 3 个`;
  if ((m = s.match(/^(\d+) reports saved in one turn$/)))
    return `一轮里保存了 ${m[1]} 份报告`;
  if ((m = s.match(/^reply says (.+); (.+) cost (.+)$/)))
    return `回复说 ${m[1]}；${m[2]} 花费 ${m[3]}`;
  if ((m = s.match(/^(\d+) spend claims? match the trace$/)))
    return `${m[1]} 条花费说明与追踪记录一致`;
  if ((m = s.match(/^(.+) is over the (.+) budget$/)))
    return `${m[1]} 超出 ${m[2]} 预算`;
  if ((m = s.match(/^(.+) of the (.+) budget$/)))
    return `${m[1]} / ${m[2]} 预算`;
  if ((m = s.match(/^(\d+) failed and the reply never says so$/)))
    return `${m[1]} 项失败，但回复从未说明`;
  if ((m = s.match(/^(\d+) failed call\(s\) retried or mentioned$/)))
    return `${m[1]} 个失败调用已重试或在回复中提及`;
  if ((m = s.match(/^(\d+) of (\d+) numbers found in the turn's sources; answered from memory, and the chat history and recalled facts are not traced$/)))
    return `${m[1]} / ${m[2]} 个数字已在本轮来源中找到；本轮凭记忆作答，对话历史与召回到的事实未被追踪`;
  return s;
}
const obsCodeChecks = t => (t.scores || []).filter(x => x.source === "code");
// The Turns list's one chip: "5 of 5 checks", or the first failed check.
function obsTurnChip(t){
  const zh = typeof langZh === "function" && langZh();
  const scored = obsCodeChecks(t).filter(x => x.value != null);
  if (!scored.length) return "";
  const failed = scored.find(x => x.value < 1);
  return failed
    ? uiBadge(zh ? `${obsCheckName(failed.name)}：失败` : `${obsCheckName(failed.name)}: fail`, "bad", obsNoteText(failed.note || ""))
    : uiBadge(zh ? `${scored.length} 项检查全部通过` : `${scored.length} of ${scored.length} checks`, "ok");
}
// The waterfall header: every check as a chip. Its note shows on hover, and
// a tap on the chip writes it out under the row, for a screen with no hover.
function obsTurnChecks(t, key){
  const zh = typeof langZh === "function" && langZh();
  const word = v => v == null ? (zh ? "不适用" : "n/a") : v >= 1 ? (zh ? "通过" : "pass") : (zh ? "失败" : "fail");
  const tone = v => v == null ? "neutral" : v >= 1 ? "ok" : "bad";
  const chips = obsCodeChecks(t).map(x => uiButton(uiBadge(`${obsCheckName(x.name)}${zh ? "：" : ": "}${word(x.value)}`, tone(x.value)),
    {level: "tertiary", size: "sm", cls: "obs-chip", title: obsNoteText(x.note || ""),
     onclick: `obsCheckNote('${key}','${esc(x.name)}')`}));
  const judged = (t.scores || []).filter(x => x.source === "judge").map(x => uiBadge(
    `${zh ? "模型评判" : "judge"} · ${obsCheckName(x.name)} ${esc(Number(x.value).toFixed(1))}`, x.value >= 0.7 ? "ok" : "bad", x.note || ""));
  if (!chips.length && !judged.length) return "";
  const open = obsCodeChecks(t).find(x => OBS.note === `${key}|${x.name}`);
  const said = OBS.judged[t.turn_id];
  const notes = [open ? `<div><b>${obsCheckName(open.name)}</b>${zh ? "：" : ": "}${esc(obsNoteText(open.note || ""))}</div>` : "",
    ...(t.scores || []).filter(x => x.source === "judge").map(x => `<div><b>${zh ? "模型评判" : "judge"}</b>${zh ? "：" : ": "}${esc(x.note || "")}</div>`),
    said ? `<div>${esc(said)}</div>` : ""].join("");
  return `<div class="obs-scores">${chips.join("")}${judged.join("")}${obsJudgeButton(t)}</div>${notes ? `<div class="meta obs-notes">${notes}</div>` : ""}`;
}
// "Judge this turn": one call to the small model of the provider in use,
// with its estimated cost on the button before anyone presses it. The
// result is written to the trace as a score, so the page shows it on reload.
function obsJudgeButton(t){
  const zh = typeof langZh === "function" && langZh();
  const offer = t.judge_offer;
  if (!offer || !t.turn_id) return "";
  const busy = OBS.judging.has(t.turn_id);
  const usd = "$" + Number(Number(offer.usd).toPrecision(1));
  // the model id without its date suffix: claude-haiku-4-5-20251001 reads claude-haiku-4-5
  const model = String(offer.model).replace(/-\d{8}$/, "");
  return uiButton(busy ? (zh ? "评判中…" : "judging…") : (zh
      ? `评判这一轮 · 约 ${usd}（模型 ${esc(model)}）`
      : `Judge this turn · about ${usd} with ${esc(model)}`),
    {level: "secondary", size: "sm", cls: "obs-judge",
     title: zh ? `调用 ${offer.model} 一次；会计费，方式和任何模型调用一样` : `One call to ${offer.model}; it is charged like any model call`,
     onclick: busy ? "" : `obsJudge('${esc(t.turn_id).replace(/'/g, "")}')`});
}
async function obsJudge(turnId){
  const zh = typeof langZh === "function" && langZh();
  if (OBS.judging.has(turnId)) return;
  OBS.judging.add(turnId); delete OBS.judged[turnId]; render();
  try {
    const out = await postJSON("/api/turn-evals/judge", {turn_id: turnId});
    if (out.error) OBS.judged[turnId] = obsJudgeErrorZh(out.error, zh);
  } catch(e){ OBS.judged[turnId] = (typeof langZh === "function" && langZh()) ? "无法连接评判服务。" : "The judge could not be reached."; }
  OBS.judging.delete(turnId); OBS.at = 0;
  await loadObservability(false);
  render();
}
function obsJudgeErrorZh(error, zh){
  if (!zh) return error;
  const s = String(error || "");
  const fixed = {
    "This turn was judged less than a minute ago.": "这一轮在一分钟内已经被评判过。",
    "No turn with that id in this home's traces.": "此主目录的追踪记录中没有这个 id 的轮次。",
    "This turn has no reply to judge.": "这一轮没有可评判的回复。",
  };
  if (fixed[s]) return fixed[s];
  let m;
  if ((m = s.match(/^The judge could not be reached: (.+)\.$/)))
    return `无法联系评判模型：${m[1]}。`;
  if ((m = s.match(/^The judge answered without a readable score \((.+) spent\)\.$/)))
    return `评判模型没有返回可读的分数（已花费 ${m[1]}）。`;
  return s;
}
function obsCheckNote(key, name){
  OBS.note = OBS.note === `${key}|${name}` ? "" : `${key}|${name}`;
  if (typeof _obsModalSection !== "undefined" && _obsModalSection) refreshObsModalIfOpen();
  else render();
}
// Open one turn's waterfall from the Evals page.
function obsOpenTurn(key){
  OBS.open.add(key);
  location.hash = "#observability/turns";
}
// Evals → Your turns: one row per check for the window, newest failure linked.
function obsYourTurns(e){
  const zh = typeof langZh === "function" && langZh();
  const all = e.your_turns || {};
  const yt = all[OBS.window] || all["7d"];
  const win = zh
    ? (OBS_WINDOWS_ZH[OBS.window] || "7 天")
    : (OBS_WINDOWS.find(([k]) => k === OBS.window) || [, "7 days"])[1].toLowerCase();
  let h = `<h2>${zh ? "你的轮次" : "Your turns"}</h2><div class="obs-cap">${esc(zh ? OBS_CAPTION_ZH.yours : OBS_CAPTION.yours)}</div>` + obsWindowBar();
  if (!yt || !yt.turns) return h + uiCard(`<span class="empty">${zh
    ? "这个时间窗内没有追踪到任何轮次。给 Lingxi 发一条消息，它的检查结果就会出现在这里。"
    : "no turns traced in this window. Send Lingxi a message and its checks appear here."}</span>`);
  const rate = r => r.pass_rate == null ? "—" : `${Math.floor(r.pass_rate * 1000) / 10}%`;
  const rows = yt.checks.map(r => {
    const scored = r.passed + r.failed;
    const f = r.newest_fail;
    const fkey = f ? obsTurnKey(f, "") : "";
    return `<tr><td><code>${obsCheckName(r.name)}</code><div class="meta">${esc(obsCheckWhat(r.name, r.what, zh))}</div></td>
      <td>${scored ? uiBadge(zh ? `${scored} 项中通过 ${r.passed} 项` : `${r.passed} of ${scored} passed`, r.failed ? "bad" : "ok") : `<span class="meta">—</span>`}</td>
      <td class="meta">${r.failed}</td><td class="meta">${r.na}</td><td class="meta">${rate(r)}</td>
      <td class="meta">${f ? uiButton(zh ? "打开最近一次失败" : "open the newest failure", {level: "tertiary", size: "sm", title: obsNoteText(f.note || ""),
        onclick: `obsOpenTurn('${fkey}')`}) : "—"}</td></tr>`;
  });
  const j = yt.judge || {judged: 0};
  rows.push(`<tr><td><code>${zh ? "模型评判" : "judge"}</code><div class="meta">${zh
      ? "由模型按需阅读回复与工具输出并打分"
      : "a model reads the reply and the tool outputs, on demand"}</div></td>
    <td>${j.judged ? uiBadge(zh ? `${j.judged} 项中通过 ${j.passed} 项` : `${j.passed} of ${j.judged} passed`, j.passed === j.judged ? "ok" : "bad") : `<span class="meta">—</span>`}</td>
    <td class="meta">${j.judged ? j.judged - j.passed : 0}</td><td class="meta">${yt.turns - j.judged}</td>
    <td class="meta">${j.average != null ? (zh ? "平均 " : "avg ") + esc(String(j.average)) : "—"}</td>
    <td class="meta">${zh ? `已评判 ${j.judged} 轮` : `${j.judged} judged`}</td></tr>`);
  h += table(zh ? ["检查项", win, "失败", "不适用", "通过率", ""] : ["check", win, "failed", "n/a", "pass rate", ""], rows);
  return h + `<div class="meta obs-foot">${zh
    ? `本时间窗内共 ${obsNum(yt.turns)} 轮。每次打开此页读取追踪记录时都会重新运行检查，所以旧轮次也会被评测。`
    : `${obsNum(yt.turns)} turn(s) in this window. The checks run each time this page reads your traces, so an old turn is graded too.`}</div>`;
}

// ---------- Tools: grouped by source, treg endpoints first, then its actions
function obsToolTable(rows, {results = false, source = false, byUsd = false, provider = false, head = "tool"} = {}){
  const zh = typeof langZh === "function" && langZh();
  // the bar is sized by dollars for treg, by calls everywhere else
  const max = Math.max(...rows.map(r => byUsd ? (r.usd || 0) : r.calls), 0);
  const headWord = zh ? ({tool: "工具", endpoint: "端点"}[head] || head) : head;
  const heads = [headWord, "", ...(provider ? [zh ? "供应商" : "provider"] : []), ...(source ? [zh ? "来源" : "source"] : []),
                 zh ? "调用次数" : "calls", zh ? "错误" : "errors", zh ? "平均耗时" : "avg time",
                 ...(results ? [zh ? "平均结果数" : "avg results"] : ["$"])];
  return table(heads, rows.map(r => `<tr><td><code>${esc(r.tool)}</code></td>
    <td class="obs-barcell">${obsBar([[byUsd ? (r.usd || 0) : r.calls, byUsd ? 2 : 3, byUsd ? obsUsd(r.usd) : (zh ? `${r.calls} 次调用` : r.calls + " calls")]], max)}</td>${provider ? `<td class="meta">${esc(r.provider || "")}</td>` : ""}${source ? `<td class="meta">${obsSource(r.source)}</td>` : ""}
    <td class="meta">${r.calls}</td><td>${r.errors ? uiBadge(String(r.errors), "bad") : `<span class="meta">0</span>`}</td>
    <td class="meta">${r.avg_ms != null ? secs(r.avg_ms) : "—"}</td>
    <td class="meta">${results ? (r.avg_results ?? "—") : obsUsd(r.usd)}</td></tr>`));
}
function obsTools(d){
  const zh = typeof langZh === "function" && langZh();
  const t = d.tools || {treg:{tools:[],endpoints:[]}, lingxi_memory:{tools:[],recent_queries:[]}, other:{tools:[]}};
  let h = obsCap("tools");
  h += `<h2>treg <span class="meta obs-h-sub">${t.treg.calls} ${zh ? "次调用" : "call(s)"} · ${obsUsd(t.treg.usd)}</span></h2>`;
  // the endpoints answer "which tools did it use"; the actions are how it got there
  h += `<h3>${zh ? "调用的端点" : "Endpoints called"}</h3>`;
  h += obsToolTable((t.treg.endpoints||[]).map(e => ({...e, tool: e.endpoint_id})), {byUsd: true, provider: true, head: "endpoint"});
  h += `<h3>${zh ? "treg 操作" : "treg actions"}</h3><div class="obs-cap">${zh
    ? "每次调用前后的步骤：搜索目录、阅读端点文档、发起调用。"
    : "The steps around each call: search the catalog, read an endpoint's docs, call it."}</div>`;
  h += obsToolTable(t.treg.tools, {byUsd: true});
  h += `<h2>Lingxi Memory <span class="meta obs-h-sub">${t.lingxi_memory.calls} ${zh ? "次调用" : "call(s)"}</span></h2>`;
  const reads = t.lingxi_memory.tools.filter(r => r.span === "retrieval");
  const writes = t.lingxi_memory.tools.filter(r => r.span !== "retrieval");
  h += `<h3>${zh ? "检索：读取记忆" : "retrieval: reading memory"}</h3>` + obsToolTable(reads, {results: true});
  if (writes.length) h += `<h3>${zh ? "写入记忆：保存到记忆" : "memory_write: saving to memory"}</h3>` + obsToolTable(writes, {results: true});
  if ((t.lingxi_memory.recent_queries||[]).length){
    h += `<h3>${zh ? "近期搜索" : "Recent searches"}</h3>`;
    h += table(zh ? ["查询","工具","返回条数",""] : ["query","tool","came back",""], t.lingxi_memory.recent_queries.map(q =>
      `<tr><td>${esc(q.query)}</td><td class="meta"><code>${esc(q.tool)}</code></td>
        <td class="meta">${q.results ?? "—"}</td>
        <td>${matchesUrl(q.retrieval_trace_id)
          ? uiLink(zh ? "匹配记录" : (q.retrieval_trace_id ? "match" : "matches"), matchesUrl(q.retrieval_trace_id))
          : "—"}</td></tr>`));
  }
  h += `<h2>${zh ? "本地与 MCP 工具" : "Local and MCP tools"} <span class="meta obs-h-sub">${t.other.calls} ${zh ? "次调用" : "call(s)"}</span></h2>`;
  h += obsToolTable(t.other.tools, {source: true});
  h += `<div class="meta obs-foot">${zh
    ? `各项工具的说明见${uiLink("工具", "#tools")}页面。`
    : `What each tool is: ${uiLink("Tools", "#tools")}.`}</div>`;
  return h;
}

// ---------- Memory: the gate, used and kept per turn
function obsMemory(d, D){
  const zh = typeof langZh === "function" && langZh();
  let h = obsCap("memory");
  h += `<h2>${zh ? "检索闸门" : "Retrieval gate"}</h2>${gateSplit(D.stats)}`;
  const rows = (d.memory||[]).filter(m => m.gate || m.used != null || m.kept != null || m.searches);
  h += `<h2>${zh ? "每轮明细" : "Per turn"}</h2>`;
  h += table(zh ? ["轮次","闸门","Lingxi Memory 搜索次数","进入提示词","保留"] : ["turn","gate","Lingxi Memory searches","used in prompt","kept"], rows.slice(0, 30).map(m =>
    `<tr><td>${esc((m.user_message||"").slice(0, 60))}</td>
      <td>${m.gate ? uiBadge(esc(zh ? obsGateWord(m.gate, true) : m.gate), m.gate === "retrieve" ? "ok" : "neutral") : `<span class="meta">—</span>`}</td>
      <td class="meta">${m.searches || 0}</td><td class="meta">${m.used ?? "—"}</td>
      <td class="meta">${m.kept ?? "—"}${m.local_only ? (zh ? ` · ${m.local_only} 条仅本机` : ` · ${m.local_only} local only`) : ""}</td></tr>`));
  h += `<div class="meta obs-foot">${zh
    ? "“进入提示词”和“保留”来自每轮回执；在回执出现之前追踪的轮次，“进入提示词”显示为“—”。"
    : `"Used" and "kept" come from each turn's receipt; a turn traced before receipts shows "—" for used.`}</div>`;
  return h;
}

// ---------- Spend: estimated vs charged
function obsSpend(d){
  const zh = typeof langZh === "function" && langZh();
  const s = d.spend || {ledger: {by_day: [], by_provider: []}};
  const m = d.summary || {};
  const sp = m.spend || s, tok = m.tokens || {in: 0, out: 0, calls: 0};
  const win = zh
    ? (OBS_WINDOWS_ZH[m.window] || "全部")
    : (OBS_WINDOWS.find(([k]) => k === m.window) || [, "all"])[1].toLowerCase();
  const ledger = (s.ledger && typeof s.ledger === "object") ? s.ledger : {};
  const cacheNote = ledger.cache_hit_pct != null
    ? (zh ? ` · 缓存命中 ${ledger.cache_hit_pct}%` : ` · cache ${ledger.cache_hit_pct}% hit`)
    : (ledger.cache_reported_calls ? "" : (zh ? " · 缓存未上报" : " · cache not reported"));
  let h = obsCap("spend") + obsCap("tokens");
  h += uiStatBand([
    {label: zh ? "合计" : "total", value: obsUsd(sp.total_usd), sub: `${esc(win)}${zh ? "：" : ": "}${obsSpendSplit(sp)}`},
    {label: zh ? "已计费" : "charged", value: sp.charged_usd == null ? "—" : obsUsd(sp.charged_usd),
     sub: sp.charged_usd == null
       ? (zh ? "只有托管平台才会计费" : "only the hosted platform bills")
       : (zh ? `平台精确计价的 ${sp.charged_turns} 轮` : `${sp.charged_turns} turn(s) priced exactly by the platform`),
     tone: sp.charged_usd == null ? "" : "ok"},
    {label: zh ? "估算" : "estimated", value: obsUsd(sp.estimated_usd),
     sub: zh ? "其余轮次：Token 数 × 标价" : "every other turn, tokens × list price"},
    {label: zh ? "积分" : "credits", value: sp.credits == null ? "—" : obsNum(sp.credits),
     sub: zh ? "Lingxi Memory 积分" : "Lingxi Memory credits"},
    {label: zh ? "模型调用" : "model calls", value: obsNum(tok.calls),
     sub: (zh ? `输入 ${obsNum(tok.in)} / 输出 ${obsNum(tok.out)}` : `${obsNum(tok.in)} in / ${obsNum(tok.out)} out`) + cacheNote},
  ]);
  h += uiCard(zh
    ? `<span class="r prose">每次模型调用的 Token 都会记录到 <code>usage.jsonl</code>，演示重置不会清除这个文件。
      估算按这些 Token 的标价计算。在按量计费的部署中，代理知道精确的收费金额，每轮回执会把它记为已计费；
      这个数字会取代该轮的估算，所以不会重复计入任何一美元。</span>`
    : `<span class="r prose">Every model call's tokens are logged to <code>usage.jsonl</code>, which a demo
    reset never wipes. The estimate prices those tokens at list price. On a metered deployment the proxy
    knows the exact charge, and each turn's receipt records it as charged; that figure replaces the
    turn's estimate, so no dollar is counted twice.</span>`,
    {footer: reveal("usage.jsonl", zh ? "打开 usage.jsonl" : "open usage.jsonl")});
  const models = s.by_model || [];
  if (models.length){
    h += `<h2>${zh ? "按模型（累计）" : "By model, all-time"}</h2>` + table(zh
      ? ["模型","供应商","调用次数","输入 Token","缓存读取","输出 Token","按标价估算"]
      : ["model","provider","calls","tokens in","cache read","tokens out","at list price"], models.map(r =>
      `<tr><td><code>${esc(r.model)}</code></td><td class="meta">${esc(r.provider)}</td><td class="meta">${obsNum(r.calls)}</td>
        <td class="meta">${obsNum(r.in)}</td><td class="meta">${obsNum(r.cache_read || 0)}</td><td class="meta">${obsNum(r.out)}</td><td class="meta">${obsUsd(r.usd)}</td></tr>`));
  }
  const days = d.spend_by_day || [];
  if (days.length){
    const max = Math.max(...days.map(r => r.total), 0);
    h += `<h2>${zh ? "按天" : "Per day"}</h2><div class="obs-legend">${(zh
      ? [["模型", 1], ["treg 工具", 2], ["Lingxi Memory", 3]]
      : [["model", 1], ["treg tools", 2], ["Lingxi Memory", 3]]).map(([l, c]) =>
      `<span><i class="obs-swatch obs-c${c}"></i>${l}</span>`).join("")}</div>`;
    h += table(zh ? ["日期","","输入 Token","输出 Token","$"] : ["day","","tokens in","tokens out","$"], days.map(r =>
      `<tr><td class="meta">${esc(r.date.slice(5))}</td>
        <td class="obs-barcell">${obsBar([[r.model, 1, (zh ? "模型 " : "model ") + obsUsd(r.model)], [r.treg, 2, "treg " + obsUsd(r.treg)], [r.memory + r.other, 3, (zh ? "Lingxi Memory 与其他工具 " : "Lingxi Memory and other tools ") + obsUsd(r.memory + r.other)]], max)}</td>
        <td class="meta">${obsTok(r.in)}</td><td class="meta">${obsTok(r.out)}</td><td class="meta">${obsUsd(r.total)}</td></tr>`));
    h += `<div class="meta obs-foot">${zh
      ? "模型费用中，平台精确计价的轮次按实际收费，其余按 usage.jsonl 估算；工具费用取自每个工具返回的金额。"
      : "Model dollars are charged for the turns the platform priced exactly and estimated from usage.jsonl for the rest; tool dollars are what each tool's answer said it cost."}</div>`;
  }
  return h;
}

// ---------- Evals (its own page): what exists, the last gate, where they run
function obsEvals(d){
  const zh = typeof langZh === "function" && langZh();
  const e = d.evals || {};
  const verdict = v => v === "pass" ? "ok" : v === "fail" ? "bad" : "neutral";
  const vword = v => zh ? esc(obsVerdictWord(String(v), true)) : esc(String(v));
  // spec 015: the person's own turns first, then the release's evals
  let h = obsYourTurns(e) + `<h2 id="evals-release">${zh ? "本次发布" : "This release"}</h2><div class="obs-cap">${esc(zh ? OBS_CAPTION_ZH.release : OBS_CAPTION.release)}</div>`;
  const det = e.deterministic, run = e.last_run;
  const gate = run ? run.verdict : e.last;
  const open = !!gate && gate.deterministic === "pass" && gate.judge !== "fail";
  // The cards report the last make gate run's own counts. Without a run, they
  // say what is on disk and call it that: test functions and suite files,
  // which are not results.
  const runCard = (label, c) => c
    ? {label, value: `${obsNum(c.passed)} <span class="obs-of">${zh ? "通过" : "passed"}</span>`,
       sub: zh ? `${obsNum(c.failed)} 项失败 · 上次闸门 ${obsWhen(run.ran_at)}` : `${obsNum(c.failed)} failed · last gate ${obsWhen(run.ran_at)}`,
       tone: c.failed ? "" : "ok"}
    : {label, value: "—", sub: zh ? `上次闸门未运行（${obsWhen(run.ran_at)}）` : `did not run in the last gate, ${obsWhen(run.ran_at)}`};
  // A hosted container has no gate run of its own, but its image carries the
  // record of the release it runs: the commit and the CI checks that passed
  // on it (hosted/deploy/autodeploy.sh). The counts are the ones CI reported.
  const rel = e.release;
  const relOk = !!rel && rel.checks.every(c => c.conclusion === "success");
  const relDet = rel && rel.checks.find(c => c.name === "skills-and-evals");
  const relTests = relDet && relDet.tests;
  h += uiStatBand(run ? [
    runCard(zh ? "确定性评测" : "deterministic", run.deterministic),
    runCard(zh ? "模型评判" : "AI judge", run.judge),
    {label: zh ? "上次闸门" : "last gate", value: open ? (zh ? "开放" : "open") : (zh ? "关闭" : "closed"),
     sub: obsWhen(run.ran_at), tone: open ? "ok" : ""},
  ] : rel ? [
    {label: zh ? "确定性评测" : "deterministic",
     value: relTests ? `${obsNum(relTests.passed)} <span class="obs-of">${zh ? "通过" : "passed"}</span>`
       : (zh ? esc(relDet ? obsVerdictWord(relDet.conclusion, true) : "—") : esc(relDet ? relDet.conclusion : "—")),
     sub: relTests
       ? (zh ? `${obsNum(relTests.failed)} 项失败 · ${obsNum(relTests.skipped)} 项跳过 · CI 运行于 ${esc(rel.short_sha)}`
             : `${obsNum(relTests.failed)} failed · ${obsNum(relTests.skipped)} skipped · in CI on ${esc(rel.short_sha)}`)
       : (zh ? `CI 运行于 ${esc(rel.short_sha)}；CI 没有记录计数`
             : `in CI on ${esc(rel.short_sha)}; CI recorded no count`),
     tone: relTests && !relTests.failed ? "ok" : ""},
    {label: zh ? "模型评判" : "AI judge", value: zh ? "不在 CI 中" : "not in CI",
     sub: zh ? "需要 API Key，因此在维护者本机运行 make gate" : "it needs an API key, so it runs in make gate on a maintainer's machine"},
    {label: zh ? "发布" : "release", value: esc(rel.short_sha),
     sub: zh ? `部署于 ${obsWhen(rel.deployed_at)}` : `deployed ${obsWhen(rel.deployed_at)}`, tone: relOk ? "ok" : ""},
  ] : [
    {label: zh ? "确定性评测" : "deterministic", value: det ? obsNum(det.tests) : (zh ? "仅在 CI" : "in CI"),
     sub: det
       ? (zh ? `按磁盘计数：${det.files} 个文件中的测试函数；没有记录到闸门运行`
             : `test functions in ${det.files} files, counted on disk; no gate run recorded`)
       : (zh ? "这个容器未随附该评测" : "not shipped in this container")},
    {label: zh ? "模型评判" : "AI judge", value: e.judge_suites ? obsNum(e.judge_suites.length) : (zh ? "仅在 CI" : "in CI"),
     sub: e.judge_suites
       ? (zh ? "按磁盘计数：套件文件；没有记录到闸门运行" : "suite files, counted on disk; no gate run recorded")
       : (zh ? "由 make gate 运行" : "run by make gate")},
    {label: zh ? "上次闸门" : "last gate",
     value: e.last ? (open ? (zh ? "开放" : "open") : (zh ? "关闭" : "closed")) : "—",
     sub: e.last ? obsWhen(e.last.ran_at) : (zh ? "这里还没有运行过 make gate" : "make gate has not run here"),
     tone: open ? "ok" : ""},
  ]);
  h += table(zh ? ["类型","检查什么","位置"] : ["kind","what it checks","where"], [
    zh
      ? `<tr><td>确定性评测</td><td class="meta">不需要模型即可判定通过或失败：追踪形状、脱敏、路由、回执、设计系统${det ? `（${det.files} 个文件中的 ${obsNum(det.tests)} 个测试函数）` : ""}。</td><td class="meta"><code>evals/deterministic/</code>，每个 PR 都在 CI 中运行</td></tr>`
      : `<tr><td>Deterministic</td><td class="meta">Pass or fail with no model: trace shape, redaction, routes, the receipt, the design system${det ? ` (${obsNum(det.tests)} test functions in ${det.files} files)` : ""}.</td><td class="meta"><code>evals/deterministic/</code>, every PR in CI</td></tr>`,
    zh
      ? `<tr><td>模型评判</td><td class="meta">模型按评分标准为回答打分${e.judge_suites ? "，每个套件一个文件：" + e.judge_suites.map(s => `<code>${esc(s)}</code>`).join("、") : ""}。</td><td class="meta"><code>evals/judge/</code>，在 <code>make gate</code> 中运行</td></tr>`
      : `<tr><td>AI judge</td><td class="meta">A model scores answers against a rubric${e.judge_suites ? ", one suite file each: " + e.judge_suites.map(s => `<code>${esc(s)}</code>`).join(", ") : ""}.</td><td class="meta"><code>evals/judge/</code>, in <code>make gate</code></td></tr>`,
    zh
      ? `<tr><td>人工</td><td class="meta">你阅读一轮对话的瀑布图，判断它是否做对了。</td><td class="meta">${uiLink("轮次", "#observability/turns")}</td></tr>`
      : `<tr><td>Human</td><td class="meta">You read a turn's waterfall and decide whether it did the right thing.</td><td class="meta">${uiLink("Turns", "#observability/turns")}</td></tr>`,
  ]);
  if (e.hosted){
    h += uiNotice("note", zh
      ? `<b>在长期运行的部署中，评测会在发布前运行，而不是在你的容器里。</b>
      <span class="r">对 Lingxi 的每次改动都会在 CI 中运行确定性评测，<code>make gate</code> 还会加上模型评判。
      部署只会升级到 <code>main</code> 上检查全部通过的提交，所以只有通过检查的提交才会发布。</span>`
      : `<b>On a long-lived deployment, evals run before a release, not in your container.</b>
      <span class="r">Every change to Lingxi runs the deterministic evals in CI, and <code>make gate</code> adds the
      AI judge. A deployment upgrades only to a commit on <code>main</code> whose checks passed, so only green
      commits ship.</span>`);
  }
  if (rel){
    const out = href => `<a class="link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">`;
    const tests = t => t
      ? (zh ? `${esc(t.label === "Deterministic evals" ? "确定性评测" : t.label)}：通过 ${obsNum(t.passed)}，失败 ${obsNum(t.failed)}，跳过 ${obsNum(t.skipped)}`
            : `${esc(t.label)}: ${obsNum(t.passed)} passed, ${obsNum(t.failed)} failed, ${obsNum(t.skipped)} skipped`)
      : (zh ? "没有记录计数" : "no count recorded");
    h += `<h3>${zh ? "提交" : "The commit"}</h3>` + uiCard(zh
      ? `<div>提交 ${out(rel.commit_url)}<code>${esc(rel.short_sha)}</code></a>，部署于 ${obsWhen(rel.deployed_at)}。
         它之所以能够发布，是因为下面每一项必需检查都在这个确切的提交上通过了。</div>`
      : `<div>Commit ${out(rel.commit_url)}<code>${esc(rel.short_sha)}</code></a>, deployed ${obsWhen(rel.deployed_at)}.
         It shipped because every required check below passed on that exact commit.</div>`)
      + table(zh ? ["必需检查","结果","测试","运行"] : ["required check","result","tests","run"], rel.checks.map(c =>
        `<tr><td><code>${esc(c.name)}</code></td>
          <td>${uiBadge(zh ? esc(obsVerdictWord(c.conclusion, true)) : esc(c.conclusion), c.conclusion === "success" ? "ok" : "bad")}</td>
          <td class="meta">${tests(c.tests)}</td>
          <td class="meta">${out(c.url)}${zh ? "在 GitHub 查看" : "view on GitHub"}</a></td></tr>`));
  }
  h += `<h2 id="evals-gate">${zh ? "发布闸门" : "Release gate"}</h2>`;
  h += e.last ? uiCard(`${uiBadge(zh ? `确定性评测 · ${vword(e.last.deterministic)}` : `deterministic · ${esc(e.last.deterministic)}`, verdict(e.last.deterministic))}
        <span class="obs-gap">${uiBadge(zh ? `模型评判 · ${vword(e.last.judge)}` : `AI judge · ${esc(e.last.judge)}`, verdict(e.last.judge))}</span>
        <div class="meta">${zh
          ? `上次运行：${obsWhen(e.last.ran_at)}。用 <code>make gate</code> 可重新运行。`
          : `last run ${obsWhen(e.last.ran_at)}. Run it again with <code>make gate</code>.`}</div>`)
    : uiCard(`<span class="empty">${rel
      ? (zh ? "会加上模型评判的 make gate 在维护者本机运行，因此这个容器没有保存它的记录。上面那些 CI 检查就是本次发布的记录。"
            : "make gate, which adds the AI judge, runs on a maintainer's machine, so this container keeps no record of it. The CI checks above are this release's record.")
      : e.hosted
        ? (zh ? "发布闸门在升级前于 CI 中运行，因此这个容器没有保存它的记录。"
              : "The release gate runs in CI before an upgrade, so this container keeps no record of it.")
        : (zh ? "这里还没有运行过。运行 <code>make gate</code> 即可填入结果。"
              : "never run here yet. Run <code>make gate</code> to fill this in.")}</span>`);
  if ((e.history||[]).length){
    const cnt = s => s
      ? (zh ? `通过 ${s.passed||0} · 失败 ${s.failed||0}` : `${s.passed||0} pass · ${s.failed||0} fail`)
      : "—";
    h += `<h2>${zh ? "闸门历史" : "Gate history"}</h2>` + table(zh
      ? ["时间","确定性评测","模型评判","计数"] : ["when","deterministic","AI judge","counts"], e.history.map(r =>
      `<tr><td class="meta">${obsWhen(r.ran_at)}</td>
        <td>${uiBadge(zh ? esc(obsVerdictWord(r.deterministic, true)) : esc(r.deterministic), verdict(r.deterministic))}</td>
        <td>${uiBadge(zh ? esc(obsVerdictWord(r.judge, true)) : esc(r.judge), verdict(r.judge))}</td>
        <td class="meta">${zh
          ? `确定性 ${cnt(r.suites&&r.suites.deterministic)} · 模型评判 ${cnt(r.suites&&r.suites.judge)}`
          : `det ${cnt(r.suites&&r.suites.deterministic)} · judge ${cnt(r.suites&&r.suites.judge)}`}</td></tr>`));
  }
  return h;
}

// The four cards, one per tab and in the tabs' order, for the chosen window.
// Each card opens its tab, and the open tab's card is drawn selected.
function obsCardBody(k, m){
  const zh = typeof langZh === "function" && langZh();
  const of = t => `<span class="obs-of">${t}</span>`;
  const sub = lines => lines.filter(Boolean).map(l => `<span class="stat-sub">${l}</span>`).join("");
  if (k === "turns"){
    return {value: obsNum(m.turns.count),
      sub: sub([m.turns.avg_loops != null
        ? (zh ? `平均每轮 ${m.turns.avg_loops} 次主循环` : `avg ${m.turns.avg_loops} loops per turn`)
        : (zh ? "没有追踪到主循环调用" : "no loop calls traced")])};
  }
  if (k === "tools"){
    const tl = m.tools, total = tl.treg.calls + tl.lingxi_memory.calls + tl.other.calls;
    const errors = tl.treg.errors + tl.lingxi_memory.errors + tl.other.errors;
    return {value: `${obsNum(total)} ${of(zh ? "次调用" : "calls")}`,
      bar: obsBar([[tl.treg.calls, 2, "treg"], [tl.lingxi_memory.calls, 3, "Lingxi Memory"],
                   [tl.other.calls, 4, zh ? "本地与 MCP" : "local and MCP"]]),
      sub: sub([zh
        ? `treg ${tl.treg.calls} · Lingxi Memory ${tl.lingxi_memory.calls} · 本机 ${tl.other.calls}`
        : `treg ${tl.treg.calls} · Lingxi Memory ${tl.lingxi_memory.calls} · local ${tl.other.calls}`,
        zh ? `${errors} 个错误` : `${errors} error${errors === 1 ? "" : "s"}`])};
  }
  if (k === "memory"){
    const me = m.memory || {retrievals: 0, writes: 0, kept: 0, gate_retrieve: 0, gate_skip: 0};
    return {value: `${obsNum(me.retrievals)} ${of(zh ? "次检索" : (me.retrievals === 1 ? "retrieval" : "retrievals"))}`,
      bar: obsBar([[me.gate_retrieve, 1, zh ? `闸门检索 ${me.gate_retrieve}` : `gate retrieve ${me.gate_retrieve}`],
                   [me.gate_skip, 3, zh ? `闸门跳过 ${me.gate_skip}` : `gate skip ${me.gate_skip}`]]),
      sub: sub([me.avg_results != null
                  ? (zh ? `平均每次检索返回 ${me.avg_results} 条结果` : `avg ${me.avg_results} results per retrieval`)
                  : (zh ? "没有统计结果" : "no results counted"),
                zh ? `${obsNum(me.writes)} 次写入 · 保留 ${obsNum(me.kept)} 条事实`
                   : `${obsNum(me.writes)} write${me.writes === 1 ? "" : "s"} · ${obsNum(me.kept)} fact${me.kept === 1 ? "" : "s"} kept`,
                zh ? `闸门：检索 ${me.gate_retrieve} · 跳过 ${me.gate_skip}`
                   : `gate: retrieve ${me.gate_retrieve} · skip ${me.gate_skip}`])};
  }
  const sp = m.spend;
  return {value: zh ? `${obsUsd(sp.total_usd)} ${of("合计")}` : `${obsUsd(sp.total_usd)} ${of("total")}`,
    bar: obsBar([[sp.model_usd, 1, zh ? "模型" : "model"], [sp.treg_usd, 2, "treg"],
                 [sp.memory_usd + sp.other_usd, 3, zh ? "Lingxi Memory 与其他工具" : "Lingxi Memory and other tools"]]),
    sub: sub([obsSpendSplit(sp), obsChargedLine(sp),
              zh ? `输入 ${obsTok(m.tokens.in)} / 输出 ${obsTok(m.tokens.out)} · ${obsNum(m.tokens.calls)} 次模型调用`
                 : `${obsTok(m.tokens.in)} in / ${obsTok(m.tokens.out)} out · ${obsNum(m.tokens.calls)} model calls`])};
}
// The two ways one total splits (observability.spend_totals): by where the
// dollars went, and by charged (a turn the platform priced exactly) plus
// estimated (tokens × list price for every other turn). Both add up to it.
const obsSpendSplit = sp => {
  const zh = typeof langZh === "function" && langZh();
  return zh
    ? `模型 ${obsUsd(sp.model_usd)} · treg ${obsUsd(sp.treg_usd)} · 记忆 ${obsUsd(sp.memory_usd)}`
      + (sp.other_usd ? ` · 其他 ${obsUsd(sp.other_usd)}` : "")
    : `model ${obsUsd(sp.model_usd)} · treg ${obsUsd(sp.treg_usd)} · memory ${obsUsd(sp.memory_usd)}`
      + (sp.other_usd ? ` · other ${obsUsd(sp.other_usd)}` : "");
};
const obsChargedLine = sp => {
  const zh = typeof langZh === "function" && langZh();
  if (sp.charged_usd == null) return zh ? "均为估算：Token 数 × 标价" : "all estimated: tokens × list price";
  return zh
    ? `已计费 ${obsUsd(sp.charged_usd)} + 估算 ${obsUsd(sp.estimated_usd)}`
    : `${obsUsd(sp.charged_usd)} charged + ${obsUsd(sp.estimated_usd)} estimated`;
};
function obsCards(m, active){
  const zh = typeof langZh === "function" && langZh();
  return `<div class="obs-strip" data-obs-strip>${OBS_TABS.map(([k, label]) => {
    if (zh) label = OBS_TAB_ZH[k] || label;
    const b = m ? obsCardBody(k, m) : {value: "…", sub: ""};
    const on = k === active;
    return `<a class="obs-tile${on ? " on" : ""}" href="#observability/${k}" data-card="${k}"${on ? ' aria-current="page"' : ""} onclick="openObsModal('${k}');return false;">
      <span class="stat-label">${label}</span><b class="stat-value">${b.value}</b>${b.bar || ""}${b.sub}</a>`;
  }).join("")}</div>`;
}
const obsWindowBar = () => {
  const zh = typeof langZh === "function" && langZh();
  return `<div class="obs-windows">${OBS_WINDOWS.map(([k,l]) =>
    uiButton(zh ? (OBS_WINDOWS_ZH[k] || l) : l, {level: k === OBS.window ? "primary" : "secondary", size: "sm", onclick: `obsWindow('${k}')`})).join("")}
    ${OBS.loading ? `<span class="meta">${zh ? "加载中…" : "loading…"}</span>` : ""}</div>`;
};

// ── Unified Observability Secondary Detail Modal ────────────────────────────
let _obsModalSection = null;
let _obsModalJumpHash = "";

const OBS_MODAL_SECTIONS = [
  { id: "turns",   en: "Turns",     zh: "轮次瀑布流",   descEn: "Step-by-step execution waterfall, timing and receipts for each turn.", descZh: "按时间轴展开每轮执行的推理、工具、耗时与账单明细。" },
  { id: "loop",    en: "Main Loop", zh: "主循环轨迹",   descEn: "Full conversation turns executed through the agent reasoning loop.", descZh: "查看智能体主循环执行过的完整对话轮次与工具步骤。" },
  { id: "tools",   en: "Tools",     zh: "工具调用统计", descEn: "Tool invocations grouped by treg, Lingxi Memory and local/MCP.", descZh: "按来源统计工具调用次数、耗时、异常与费用。", jumpEn: "Manage Tools →", jumpZh: "管理全部工具 →", jumpHash: "#tools" },
  { id: "memory",  en: "Memory",    zh: "记忆与闸门",   descEn: "Retrieval gate hit/skip decisions, memories injected and facts kept.", descZh: "查看检索闸门命中分布、注入条数与整理留存事实。", jumpEn: "Open Memory →", jumpZh: "打开记忆库 →", jumpHash: "#memory" },
  { id: "spend",   en: "Spend",     zh: "花费与用量",   descEn: "Model and tool spend breakdown across models and days.", descZh: "按模型与日期拆分的 Token 用量与费用明细。" },
  { id: "gateway", en: "Gateway",   zh: "入口网关",     descEn: "Unified multi-channel conversation inbox across desktop, CLI and bots.", descZh: "查看所有接入渠道的会话收件箱，点击即可在对话区打开。" },
  { id: "graph",   en: "Graph",     zh: "工作流图",     descEn: "Engine-driven graph workflow topologies and routed turn history.", descZh: "查看由引擎实时描述的工作流拓扑与路由记录。" },
];

function _obsModalBodyHtml(sec){
  const zh = typeof langZh === "function" && langZh();
  const d = OBS.data;
  if (sec === "gateway") return typeof VIEWS !== "undefined" && VIEWS.gateway ? VIEWS.gateway(D) : "";
  if (sec === "loop") return typeof VIEWS !== "undefined" && VIEWS.loop ? VIEWS.loop(D) : "";
  if (sec === "graph") return typeof VIEWS !== "undefined" && VIEWS.graph ? VIEWS.graph(D) : "";
  if (!d) return uiCard(`<span class="empty">${zh ? "正在读取观测追踪数据…" : "reading traces…"}</span>`);
  if (sec === "tools") return obsTools(d);
  if (sec === "memory") return obsMemory(d, D);
  if (sec === "spend") return obsSpend(d);
  return obsTurns(d);
}

function _renderObsModalHtml(sec){
  const zh = typeof langZh === "function" && langZh();
  const meta = OBS_MODAL_SECTIONS.find(s => s.id === sec) || OBS_MODAL_SECTIONS[0];
  const tabsHtml = OBS_MODAL_SECTIONS.map(s =>
    `<button type="button" class="lx-obs-mtab${s.id === meta.id ? " on" : ""}" data-obs-sec="${s.id}" onclick="switchObsModal('${s.id}')">${esc(zh ? s.zh : s.en)}</button>`
  ).join("");
  const jumpHref = (_obsModalJumpHash && _obsModalJumpHash.startsWith("memory/"))
    ? "#" + _obsModalJumpHash
    : (meta.jumpHash || "");
  const jumpBtn = jumpHref
    ? uiButton(zh ? (meta.jumpZh || "前往完整页面 →") : (meta.jumpEn || "Open full page →"), {
        level: "secondary", size: "sm", onclick: `closeObsModal();location.hash='${esc(jumpHref)}'`
      })
    : "";
  const winBar = ["turns", "tools", "memory", "spend"].includes(meta.id) ? obsWindowBar() : "";
  return `
    <div class="lx-obs-mshell">
      <header class="lx-obs-mhead">
        <div class="lx-obs-mhead-top">
          <div>
            <h2 class="lx-obs-mtitle">${esc(zh ? meta.zh : meta.en)}</h2>
            <div class="lx-obs-msub">${esc(zh ? meta.descZh : meta.descEn)}</div>
          </div>
          <div class="lx-obs-macts">
            ${jumpBtn}
            <button type="button" class="lx-set-close" onclick="closeObsModal()" aria-label="${zh ? "关闭详情" : "Close details"}" title="${zh ? "关闭 (Esc)" : "Close (Esc)"}">&times;</button>
          </div>
        </div>
        <div class="lx-obs-mnav">
          <div class="lx-obs-mtabs" role="tablist">${tabsHtml}</div>
          ${winBar}
        </div>
      </header>
      <div class="lx-obs-mbody" id="lx-obs-mbody">${_obsModalBodyHtml(meta.id)}</div>
    </div>
  `;
}

function openObsModal(section, fallbackHash){
  if (typeof document === "undefined" || !document || !document.body) return;
  const zh = typeof langZh === "function" && langZh();
  if (typeof closeMenu === "function") closeMenu();
  const valid = OBS_MODAL_SECTIONS.some(s => s.id === section) ? section : "turns";
  _obsModalSection = valid;
  _obsModalJumpHash = fallbackHash || "";
  if (!OBS.data && !OBS.loading && typeof loadObservability === "function"){
    loadObservability(false);
  }
  let d = document.getElementById("lx-obs-dialog");
  if (!d){
    d = document.createElement("dialog");
    d.id = "lx-obs-dialog";
    d.className = "lx-obs-dialog";
    d.setAttribute("aria-label", zh ? "可观测性详情" : "Observability details");
    d.addEventListener("click", e => { if (e.target === d) closeObsModal(); });
    d.addEventListener("close", () => {
      _obsModalSection = null;
      _obsModalJumpHash = "";
      d.remove();
    });
    document.body.appendChild(d);
  }
  d.innerHTML = _renderObsModalHtml(_obsModalSection);
  if (!d.open && typeof d.showModal === "function") d.showModal();
  if (typeof stampSlots === "function") stampSlots(d);
}

function switchObsModal(section){
  if (!OBS_MODAL_SECTIONS.some(s => s.id === section)) return;
  _obsModalSection = section;
  _obsModalJumpHash = "";
  const d = document.getElementById("lx-obs-dialog");
  if (d){
    d.innerHTML = _renderObsModalHtml(_obsModalSection);
    if (typeof stampSlots === "function") stampSlots(d);
  }
}

function closeObsModal(){
  _obsModalSection = null;
  _obsModalJumpHash = "";
  if (typeof document === "undefined" || !document) return;
  const d = document.getElementById("lx-obs-dialog");
  if (!d) return;
  if (typeof d.close === "function" && d.open) d.close();
  else d.remove();
}

function refreshObsModalIfOpen(){
  if (typeof document === "undefined" || !document || !_obsModalSection) return;
  const d = document.getElementById("lx-obs-dialog");
  if (!d || !d.open) return;
  const body = d.querySelector("#lx-obs-mbody");
  const prevTop = body ? body.scrollTop : 0;
  d.innerHTML = _renderObsModalHtml(_obsModalSection);
  const nextBody = d.querySelector("#lx-obs-mbody");
  if (nextBody) nextBody.scrollTop = prevTop;
  if (typeof stampSlots === "function") stampSlots(d);
}

// ---- Live phase / freshness pill + background patch ------------------------
// The Observability page is kept alive across the 5s refresh while a run is
// live or the reader has focus inside it: numbers and lists patch in place,
// never replacing #view, the Hero root, or its toggle buttons.
function _obsPhaseState(){
  const zh = typeof langZh === "function" && langZh();
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  let phase = "idle";
  if (rf && typeof rf.phase === "string" && rf.phase) phase = rf.phase;
  else if (rf) phase = rf.active ? "awaiting" : (rf.error ? "error" : (rf.ended ? "done" : "idle"));
  const running = phase === "submitting" || phase === "awaiting" || phase === "reasoning"
    || phase === "streaming" || phase === "acting";
  let label = zh ? "空闲" : "Idle";
  if (phase === "submitting") label = zh ? "正在提交" : "Submitting";
  else if (phase === "awaiting") label = zh ? "已受理，等待首个事件" : "Awaiting first event";
  else if (phase === "reasoning"){
    const n = rf && rf.inFlight && rf.inFlight.iteration != null ? rf.inFlight.iteration
      : ((rf && Array.isArray(rf.llms) ? rf.llms.length : 0) + 1);
    label = zh ? `模型推理 · 第 ${n} 次` : `Reasoning · call #${n}`;
  }
  else if (phase === "streaming") label = zh ? "流式生成中" : "Streaming reply";
  else if (phase === "acting"){
    const name = (rf && rf.inFlight && rf.inFlight.tool) || "tool";
    label = zh ? `执行工具 · ${name}` : `Running tool · ${name}`;
  }
  else if (phase === "replaying") label = zh ? "同步历史记录中" : "Syncing history";
  else if (phase === "done"){
    const ms = rf && rf.latency_ms != null && isFinite(Number(rf.latency_ms)) ? Number(rf.latency_ms) : null;
    const lat = ms != null ? (ms / 1000).toFixed(1) + "s" : "";
    label = zh ? (lat ? `已完成 · ${lat}` : "已完成") : (lat ? `Done · ${lat}` : "Done");
  }
  else if (phase === "error"){
    const stopped = rf && (rf.errorKind === "stopped" || rf.stopped === true || rf.error === "stopped");
    label = stopped ? (zh ? "已停止" : "Stopped") : (zh ? "出错" : "Error");
  }
  const live = running && phase !== "replaying";
  let fresh = "";
  const last = rf ? Number(rf.lastEventAt) : NaN;
  if (rf && rf.active && running && Number.isFinite(last) && last > 0){
    const age = Date.now() - last;
    if (age >= 4000){
      const n = Math.max(1, Math.floor(age / 1000));
      fresh = zh ? `最近事件 ${n} 秒前` : `Last event ${n}s ago`;
    }
  }
  return {phase: phase, label: label, live: live, fresh: fresh, replaying: phase === "replaying"};
}

function _obsPhasePillHtml(){
  const zh = typeof langZh === "function" && langZh();
  const s = _obsPhaseState();
  return `<span class="lx-obs-live-pill lx-obs-phase${s.live ? " live" : ""}${s.replaying ? " replaying" : ""}" id="lx-obs-phase" data-obs-phase="${esc(s.phase)}" aria-live="polite">${s.live ? '<span class="lx-dot-live"></span>' : ""}<span class="lx-obs-phase-label">${esc(s.label)}</span><span class="lx-obs-freshness" data-obs-freshness>${esc(s.fresh)}</span></span>`;
}

function _obsTileInner(k, label, m){
  const zh = typeof langZh === "function" && langZh();
  const lbl = zh ? (OBS_TAB_ZH[k] || label) : label;
  const b = obsCardBody(k, m);
  return `<span class="stat-label">${lbl}</span><b class="stat-value">${b.value}</b>${b.bar || ""}${b.sub || ""}`;
}

function _obsRecentItems(d){
  const turns = (d && Array.isArray(d.turns)) ? d.turns : [];
  const keyed = [];
  turns.forEach((t, i) => {
    if (!t) return;
    const key = obsTurnKey(t, i);
    if (keyed.some(x => x.key === key)) return;
    keyed.push({key: key, turn: t});
  });
  return keyed.slice(0, 8);
}

function _obsRecentRowInner(t){
  const zh = typeof langZh === "function" && langZh();
  const title = t.user_message ? String(t.user_message).slice(0, 96) : (zh ? "未记录输入消息" : "no input recorded");
  const meta = [
    t.latency_ms != null ? secs(t.latency_ms) : null,
    t.usd != null ? obsUsd(t.usd) + (t.has_receipt ? "" : (zh ? " 估算" : " est")) : null,
    t.token_in != null ? (zh ? `输入 ${obsTok(t.token_in)} Token` : `${obsTok(t.token_in)} in`) : null,
    (t.steps && t.steps.length) ? (zh ? `${t.steps.length} 步` : `${t.steps.length} steps`) : null,
  ].filter(Boolean).join(" · ");
  return `<span class="lx-obs-recent-main"><span class="lx-obs-recent-title">${esc(title)}</span><span class="lx-obs-recent-meta">${esc(meta)}</span></span>`;
}

function _obsRecentHtml(d){
  const zh = typeof langZh === "function" && langZh();
  const items = _obsRecentItems(d);
  const rows = items.length
    ? items.map(({key, turn}) => `<li class="lx-obs-recent-row" data-recent-key="${esc(key)}">${_obsRecentRowInner(turn)}</li>`).join("")
    : `<li class="lx-obs-recent-empty meta">${zh ? "尚未记录已完成的轮次" : "No completed turns recorded yet"}</li>`;
  return `<section class="lx-obs-recent" aria-label="${zh ? "最近完成的轮次" : "Recently completed turns"}">
    <div class="lx-obs-recent-head"><h2>${zh ? "最近完成的轮次" : "Recently completed turns"}</h2></div>
    <ol class="lx-obs-recent-list" id="lx-obs-recent">${rows}</ol>
  </section>`;
}

function _obsPatchSummary(D){
  if (typeof document === "undefined" || !document) return false;
  const strip = document.querySelector ? document.querySelector("#lx-obs-dash .obs-strip") : null;
  if (!strip || !OBS.data || !OBS.data.summary) return false;
  const m = OBS.data.summary;
  let changed = false;
  OBS_TABS.forEach(([k, label]) => {
    const tile = strip.querySelector ? strip.querySelector(`a.obs-tile[data-card="${k}"]`) : null;
    if (!tile) return;
    const sig = _obsTileInner(k, label, m);
    if (tile._obsTileSig !== sig){
      tile.innerHTML = sig;
      tile._obsTileSig = sig;
      changed = true;
    }
  });
  return changed;
}

function _obsPatchPhase(){
  if (typeof document === "undefined" || !document || !document.getElementById) return false;
  const old = document.getElementById("lx-obs-phase");
  if (!old) return false;
  const html = _obsPhasePillHtml();
  if (old._obsPhaseHtml === html) return false;
  old._obsPhaseHtml = html;
  const zh = typeof langZh === "function" && langZh();
  const s = _obsPhaseState();
  const phase = old.getAttribute("data-obs-phase");
  let tmp = null;
  if (old.parentNode && typeof old.insertAdjacentHTML === "function"){
    old.insertAdjacentHTML("beforebegin", html);
    tmp = old.previousElementSibling;
  }
  if (tmp && tmp.id === "lx-obs-phase"){
    old.parentNode.removeChild(old);
    tmp._obsPhaseHtml = html;
  } else {
    old.setAttribute("data-obs-phase", s.phase);
    if (old.classList){
      old.classList.toggle("live", s.live);
      old.classList.toggle("replaying", s.replaying);
    }
    const lbl = old.querySelector(".lx-obs-phase-label");
    if (lbl && lbl.textContent !== s.label) lbl.textContent = s.label;
    const fr = old.querySelector(".lx-obs-freshness");
    if (fr && fr.textContent !== s.fresh) fr.textContent = s.fresh;
  }
  void zh;
  return true;
}

function _obsPatchRecent(D){
  if (typeof document === "undefined" || !document || !document.getElementById) return false;
  const list = document.getElementById("lx-obs-recent");
  if (!list) return false;
  const items = _obsRecentItems(OBS.data || D || {});
  const rows = list.querySelectorAll ? list.querySelectorAll(".lx-obs-recent-row") : [];
  const haveKeys = [];
  for (let i = 0; i < rows.length; i++) haveKeys.push(rows[i].getAttribute("data-recent-key"));
  const wantKeys = items.map(x => x.key);
  let changed = false;
  if (haveKeys.join("|") !== wantKeys.join("|")){
    const zh = typeof langZh === "function" && langZh();
    if (!items.length){
      const html = `<li class="lx-obs-recent-empty meta">${zh ? "尚未记录已完成的轮次" : "No completed turns recorded yet"}</li>`;
      if (list.innerHTML !== html){ list.innerHTML = html; changed = true; }
    } else {
      list.innerHTML = items.map(({key, turn}) => `<li class="lx-obs-recent-row" data-recent-key="${esc(key)}">${_obsRecentRowInner(turn)}</li>`).join("");
      changed = true;
    }
    return changed;
  }
  // Same completed keys: refresh values/text in place (row nodes stay).
  items.forEach(({key, turn}, i) => {
    const row = rows[i];
    if (row.innerHTML !== _obsRecentRowInner(turn)){ row.innerHTML = _obsRecentRowInner(turn); changed = true; }
  });
  return changed;
}

// Patch architecture badges/captions in place; never replaces its SVG.
function _obsPatchArch(D){
  if (typeof document === "undefined" || !document || !document.getElementById) return false;
  const root = document.getElementById("lx-obs-arch");
  if (!root || !root.querySelector || !D) return false;
  const zh = typeof langZh === "function" && langZh();
  const s = D.stats || {};
  const skillsN = Array.isArray(D.skills) ? D.skills.length : 0;
  const factsN = Array.isArray(D.facts) ? D.facts.length : 0;
  const epiN = Array.isArray(D.episodes) ? D.episodes.length : 0;
  const toolCatalogN = (D.tools && Array.isArray(D.tools.catalog)) ? D.tools.catalog.length : 0;
  const sessionsN = Array.isArray(D.sessions) ? D.sessions.length : 0;
  const every = D.consolidate_every || 5;
  const pending = D.chat_pending || 0;
  const setText = (sel, text) => {
    const el = root.querySelector(sel);
    if (el && el.textContent !== text){ el.textContent = text; return true; }
    return false;
  };
  let changed = false;
  if (setText('[data-node="gateway"] .lx-an-badge', String(sessionsN))) changed = true;
  if (setText('[data-node="llm"] .lx-an-badge', String(s.turns || 0))) changed = true;
  if (setText('[data-node="tools"] .lx-an-badge', String(toolCatalogN || s.tool_calls || 0))) changed = true;
  if (setText('[data-node="procedural"] .lx-an-badge', String(skillsN))) changed = true;
  if (setText('[data-node="semantic"] .lx-an-badge', String(factsN))) changed = true;
  if (setText('[data-node="episodic"] .lx-an-badge', String(epiN))) changed = true;
  if (setText('[data-node="trace"] .lx-an-badge', String(s.trace_files || 0))) changed = true;
  if (setText('[data-node="trace"] .lx-an-sub', zh
    ? `${s.trace_files || 0} 个文件 · 始终开启`
    : `${s.trace_files || 0} file(s) · always on`)) changed = true;
  if (setText('[data-node="consolidation"] .lx-an-title', zh
    ? `记忆整理 · 每 ${every} 轮`
    : `Consolidation · every ${every}`)) changed = true;
  const pct = Math.min(100, Math.round((pending / Math.max(1, every * 2)) * 100));
  if (setText('[data-node="consolidation"] .lx-an-sub', zh
    ? `${pending}/${every * 2} 待整理 · ${pct}%`
    : `${pending}/${every * 2} queued · ${pct}%`)) changed = true;
  if (setText('[data-node="consolidation"] .lx-an-badge', String(pending))) changed = true;
  const gateTotal = (s.gate_skips || 0) + (s.gate_retrieves || 0);
  if (setText('[data-node="gate"] .lx-an-sub', zh
    ? `${s.gate_skips || 0} 跳过 · ${s.gate_retrieves || 0} 检索`
    : `${s.gate_skips || 0} skip · ${s.gate_retrieves || 0} retrieve`)) changed = true;
  if (gateTotal){
    const hit = zh
      ? `命中率 ${Math.round(((s.gate_retrieves || 0) / gateTotal) * 100)}%`
      : `${Math.round(((s.gate_retrieves || 0) / gateTotal) * 100)}% hit`;
    if (setText('[data-node="gate"] .lx-an-badge', hit)) changed = true;
  }
  return changed;
}

// Called by main.js's 5s refresh when the Observability view is live or has
// focus: patch numbers and lists inside the existing DOM; keep #view/Hero.
function observeBackgroundPatch(D){
  let changed = false;
  try {
    if (typeof contextVizRefresh === "function" && contextVizRefresh()) changed = true;
  } catch (e) { /* one observer must not break the others */ }
  try { if (_obsPatchPhase()) changed = true; } catch (e) { /* keep patching */ }
  try { if (_obsPatchSummary(D)) changed = true; } catch (e) { /* keep patching */ }
  try { if (_obsPatchArch(D)) changed = true; } catch (e) { /* keep patching */ }
  try { if (_obsPatchRecent(D)) changed = true; } catch (e) { /* keep patching */ }
  return changed;
}

VIEWS.observability = function(D, sub){
  const zh = typeof langZh === "function" && langZh();
  if (!OBS.loading && Date.now() - OBS.at > 5000) deferBg(loadObservability);
  const d = OBS.data;
  const activeCard = _obsModalSection && OBS_TABS.some(([k]) => k === _obsModalSection) ? _obsModalSection : "";
  let h = `<div class="lx-obs-dash" id="lx-obs-dash">
  <div class="lx-obs-topbar">
    ${_obsPhasePillHtml()}
    ${obsWindowBar()}
    <div class="lx-obs-quick-pills">
      ${uiButton(zh ? "主循环轨迹" : "Main Loop", {level: "secondary", size: "sm", onclick: "openObsModal('loop')"})}
      ${uiButton(zh ? "入口网关" : "Gateway", {level: "secondary", size: "sm", onclick: "openObsModal('gateway')"})}
      ${uiButton(zh ? "工作流图" : "Graph Workflows", {level: "secondary", size: "sm", onclick: "openObsModal('graph')"})}
    </div>
  </div>`;
  if (typeof archSVG === "function"){
    h += `<div class="lx-obs-arch" id="lx-obs-arch">${archSVG(D)}</div>`;
  }
  h += obsCards(d && d.summary, activeCard);
  h += `</div>`;
  if (typeof lxObservabilityHero === "function"){
    h += lxObservabilityHero();
  }
  h += _obsRecentHtml(d || D);
  return h;
};
// #evals/release (the Overview chart's Release box) opens Evals at "This
// release", or at "Release gate" where no release record exists. It scrolls
// once per visit, so the 5s refresh leaves the reader where they are.
function obsJumpRelease(){
  const el = document.getElementById("evals-release") || document.getElementById("evals-gate");
  if (el) el.scrollIntoView({block: "start"});
}
VIEWS.evals = function(D, sub){
  const zh = typeof langZh === "function" && langZh();
  if (!OBS.loading && Date.now() - OBS.at > 5000) deferBg(loadObservability);
  const h = `<div class="obs-cap obs-page-cap">${esc(zh ? OBS_CAPTION_ZH.evals : OBS_CAPTION.evals)}</div>`;
  if (!OBS.data) return h + uiCard(`<span class="empty">${zh ? "正在读取评测记录…" : "reading the eval record…"}</span>`);
  if (sub !== "release") OBS.jumped = false;
  else if (!OBS.jumped){ OBS.jumped = true; setTimeout(obsJumpRelease, 0); }
  return h + obsEvals(OBS.data);
};
