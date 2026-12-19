// lingxi dashboard — live run flow and context growth (daemon-first visibility).
//
// Reads the same observer events the chat already receives: every value shown
// comes from that event stream (gate/tool/llm/text/done). It never invents a
// provider fallback or a context window limit, and it resets per turn. Honest
// context: each llm event carries the provider-reported input token count for
// that call; the sparkline is those counts in call order (no guessed window %).

const RUNFLOW = {
  active: false, gateway: "dashboard", started: 0, ended: 0,
  gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
  latency_ms: null, model: "", daemon: false,
};

function rfEsc(value){ return typeof esc === "function" ? esc(value) : String(value == null ? "" : value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function rfNum(n){
  n = Math.max(0, Number(n) || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}
function rfZh(){ return typeof langZh === "function" && langZh(); }

function runFlowBegin(text, gateway){
  Object.assign(RUNFLOW, {
    active: true, gateway: gateway || "dashboard", started: Date.now(), ended: 0,
    gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
    latency_ms: null, model: "", prompt: text || "", daemon: !!window.lingxiDaemonMode,
  });
  runFlowRefresh();
}

function runFlowEnd(ev){
  if (!RUNFLOW.active) return;
  runFlowOnEvent(Object.assign({kind: "done"}, ev || {}));
}

let rfFrame = 0;
function runFlowPatch(){
  const el = document.getElementById("runflow");
  if (el) el.innerHTML = runFlowInner();
}

function runFlowOnEvent(ev){
  if (!ev || typeof ev !== "object") return;
  const kind = ev.kind;
  // A turn is bracketed by an explicit runFlowBegin (send or resume). Late
  // events after done must never resurrect or mutate the finished card.
  if (!RUNFLOW.active) return;
  if (kind === "gate") RUNFLOW.gate = {decision: ev.decision, reason: ev.reason};
  else if (kind === "route") RUNFLOW.route = {target: ev.target, workflow: ev.workflow, reason: ev.reason};
  else if (kind === "triage") RUNFLOW.route = Object.assign({}, RUNFLOW.route, {reason: ev.reason});
  else if (kind === "text") RUNFLOW.stream += (ev.delta || "");
  else if (kind === "tool"){
    RUNFLOW.tools.push({tool: ev.tool, status: ev.denied ? "denied" : (String(ev.output || "").toLowerCase().startsWith("error") ? "error" : "ok"), duration_ms: ev.duration_ms, call_id: ev.call_id});
    // After a tool result the next text is a new draft, not more of the old.
    RUNFLOW.stream = "";
  }
  else if (kind === "llm"){
    const u = ev.usage || {};
    const inTok = (u.in == null || !Number.isFinite(Number(u.in))) ? null : Number(u.in);
    const outTok = (u.out == null || !Number.isFinite(Number(u.out))) ? null : Number(u.out);
    RUNFLOW.llms.push({iteration: ev.iteration, stop_reason: ev.stop_reason || (ev.final_answer ? "final" : ""), in: inTok, out: outTok});
  } else if (kind === "done"){
    RUNFLOW.active = false;
    RUNFLOW.ended = Date.now();
    RUNFLOW.error = ev.error || null;
    RUNFLOW.reply = ev.reply || "";
    RUNFLOW.latency_ms = ev.latency_ms != null ? ev.latency_ms : null;
    RUNFLOW.model = ev.model || RUNFLOW.model || "";
    if (ev.iterations) RUNFLOW.iterations = ev.iterations;
    // The finished reply is authoritative; never show a streamed draft plus
    // the final answer, and never keep an interim draft before a tool call.
    RUNFLOW.stream = "";
  }
  runFlowRefresh();
}

function rfContextSvg(){
  const calls = RUNFLOW.llms;
  if (!calls.length) return `<span class="meta">${rfZh() ? "尚无模型调用计数" : "no LLM call counted yet"}</span>`;
  const values = calls.map(c => c.in);
  const known = values.map((v, i) => ({ v: v, i: i })).filter(x => x.v != null);
  if (!known.length) return `<span class="meta">${rfZh() ? "供应商未回报输入 token" : "provider did not report input tokens"}</span>`;
  const knownValues = known.map(x => x.v);
  const unknownCount = values.length - knownValues.length;
  const max = Math.max(1, ...knownValues);
  const w = 340, h = 46, pad = 4;
  const xAt = (i) => values.length === 1 ? w / 2 : pad + (i * (w - 2 * pad)) / (values.length - 1);
  const pts = known.map(({ v, i }) => {
    const x = xAt(i);
    const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
    return x.toFixed(1) + "," + y.toFixed(1);
  }).join(" ");
  const shown = values.length <= 6
    ? values.map(v => v == null ? "?" : rfNum(v)).join(" → ")
    : `${rfNum(knownValues[0])} → ${rfNum(knownValues[knownValues.length - 1])}`;
  const suffix = unknownCount ? (rfZh() ? `，${unknownCount} 次未回报` : `, ${unknownCount} unknown`) : "";
  const label = rfZh()
    ? `每次 LLM 调用的输入 token：${shown}${suffix}（共 ${values.length} 次）`
    : `input tokens by LLM call: ${shown}${suffix} (${values.length} calls)`;
  return `<svg class="rf-ctx-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${rfEsc(label)}" preserveAspectRatio="none">
    <title>${rfEsc(label)}</title>
    <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke"/>
    ${known.map(({ v, i }) => {
      const x = xAt(i);
      const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2" fill="currentColor"/>`;
    }).join("")}
  </svg>
  <span class="rf-ctx-label">${rfEsc(label)}</span>`;
}

function runFlowInner(){
  const lastLl = RUNFLOW.llms[RUNFLOW.llms.length - 1];
  const lastTool = RUNFLOW.tools[RUNFLOW.tools.length - 1];
  const status = RUNFLOW.active ? "running" : (RUNFLOW.error ? "error" : (RUNFLOW.ended ? "done" : "idle"));
  const statusText = {
    running: rfZh() ? "运行中" : "running", error: rfZh() ? "出错" : "error",
    done: rfZh() ? "已完成" : "done", idle: rfZh() ? "空闲" : "idle",
  }[status];
  const gateLine = RUNFLOW.gate
    ? `${rfZh() ? "记忆闸门" : "Memory gate"} · ${rfEsc(RUNFLOW.gate.decision || "?")}`
    : (rfZh() ? "等待闸门决定" : "waiting for gate decision");
  const failedTools = RUNFLOW.tools.filter(t => t.status === "denied" || t.status === "error").length;
  const toolLine = RUNFLOW.tools.length
    ? `${RUNFLOW.tools.length} ${rfZh() ? "次工具调用" : "tool call(s)"}${failedTools ? " · " + failedTools + (rfZh() ? " 次失败/拒绝" : " failed/denied") : ""}${lastTool && lastTool.duration_ms != null ? (rfZh() ? " · 最近 " : " · last ") + rfEsc(lastTool.duration_ms) + "ms" : ""}`
    : (rfZh() ? "尚未调用工具" : "no tool call yet");
  const model = RUNFLOW.model || (rfZh() ? "由完成事件回报" : "reported by done event");
  const latency = RUNFLOW.latency_ms != null ? ` · ${(RUNFLOW.latency_ms / 1000).toFixed(1)}s` : "";
  const llmLine = RUNFLOW.llms.length
    ? `${RUNFLOW.llms.length} ${rfZh() ? "次调用" : "call(s)"}${lastLl && lastLl.stop_reason ? " · " + rfEsc(lastLl.stop_reason) : ""}`
    : (rfZh() ? "等待首次模型调用" : "waiting for first LLM call");
  const context = `${rfContextSvg()}`;
  const stream = RUNFLOW.active && RUNFLOW.stream ? `<div class="rf-stream"><span class="meta">${rfZh() ? "回复流" : "reply stream"}</span><div class="r">${renderMarkdown(RUNFLOW.stream)}</div></div>` : "";
  const final = !RUNFLOW.active && RUNFLOW.reply ? `<div class="rf-stream"><span class="meta">${rfZh() ? "最终回复" : "final reply"}</span><div class="r">${renderMarkdown(RUNFLOW.reply)}</div></div>` : "";
  const errLine = !RUNFLOW.active && RUNFLOW.error ? `<div class="meta rf-error">${rfEsc(RUNFLOW.error)}</div>` : "";
  const prompt = RUNFLOW.prompt ? `<div class="meta rf-prompt">${rfZh() ? "输入" : "prompt"}: ${rfEsc(RUNFLOW.prompt.slice(0, 180))}${RUNFLOW.prompt.length > 180 ? "…" : ""}</div>` : "";
  return `<div class="rf-head"><b>${rfZh() ? "实时运行链路" : "Live run flow"}</b>
      <span class="rf-status rf-${status}" role="status">${statusText}</span>
      <span class="meta">${rfEsc(RUNFLOW.gateway)}${latency}</span></div>
    ${prompt}
    <div class="rf-grid">
      <div class="rf-node" data-rf="gateway"><span class="meta">${rfZh() ? "入口" : "Gateway"}</span><b>${rfEsc(RUNFLOW.gateway)}</b><small>${gateLine}</small></div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" aria-hidden="true"><i></i></div>
      <div class="rf-loop">
        <div class="rf-node" data-rf="llm"><span class="meta">${rfZh() ? "思考" : "Reason"}</span><b>LLM</b><small>${llmLine}</small></div>
        <div class="rf-swap" aria-hidden="true">⇄</div>
        <div class="rf-node" data-rf="tools"><span class="meta">${rfZh() ? "行动" : "Act"}</span><b>${rfZh() ? "工具" : "Tools"}</b><small>${toolLine}</small></div>
      </div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" aria-hidden="true"><i></i></div>
      <div class="rf-node" data-rf="provider"><span class="meta">${rfZh() ? "供应商 / 模型" : "Provider / model"}</span><b>${rfEsc(model)}</b><small>${rfZh() ? "来自事件回报，不猜测回退" : "from event records, no guessed fallback"}</small></div>
    </div>
    <div class="rf-context" data-rf="context">${context}</div>
    <div class="meta rf-foot">${rfZh() ? "每个数字来自本次运行的事件记录；窗口大小未知时不显示百分比。" : "Every number comes from this run's recorded events; no window percentage when the window size is unknown."}</div>
    ${errLine}${stream}${final}`;
}

function runFlowCard(){
  return `<h2 style="margin-top:var(--space-6)">${rfZh() ? "实时运行链路（研究预览）" : "Live run flow (research preview)"}</h2>
    <section class="runflow" id="runflow" aria-label="${rfZh() ? "实时运行链路" : "Live run flow"}">${runFlowInner()}</section>`;
}

function runFlowRefresh(){
  // Coalesce token-by-token updates into at most one DOM patch per frame.
  // Without rAF (Node tests) patch immediately so behaviour is deterministic.
  if (typeof requestAnimationFrame !== "function"){ runFlowPatch(); return; }
  if (rfFrame) return;
  rfFrame = requestAnimationFrame(() => { rfFrame = 0; runFlowPatch(); });
}

if (typeof turnWatchers !== "undefined") turnWatchers.push(runFlowOnEvent);
