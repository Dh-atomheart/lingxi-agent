// lingxi dashboard — live run flow and context growth (daemon-first visibility).
//
// Reads the same observer events the chat already receives: every value shown
// comes from that event stream (gate/route/tool/llm/text/done plus live
// llm_start/tool_start previews). It never invents a provider fallback or a
// context window limit, and it resets per turn. Honest context: provider
// reported input token counts are plotted per completed call; a call that has
// only started is provisional and is never drawn as a data point. Context chars
// are characters, not a token estimate.

const RUNFLOW = {
  active: false, gateway: "dashboard", started: 0, ended: 0,
  stage: "idle", run_id: "", inFlight: null, trimmed: [],
  gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
  latency_ms: null, model: "", daemon: false, prompt: "", iterations: 0,
};

function rfEsc(value){ return typeof esc === "function" ? esc(value) : String(value == null ? "" : value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function rfNum(n){
  n = Math.max(0, Number(n) || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}
function rfZh(){ return typeof langZh === "function" && langZh(); }
// The gate's decision is one of two words the memory layer writes; show the
// Chinese word in a Chinese label, and keep any unknown value verbatim.
function rfGateWord(decision){
  return decision === "retrieve" ? "检索" : decision === "skip" ? "跳过" : decision;
}
function rfFiniteNumber(value){
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== ""){
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function rfIteration(value, fallback){
  const n = rfFiniteNumber(value);
  return n == null || n === 0 ? fallback : n;
}

// Validate one trim record. Live start events must carry a real call id; a
// completion event may repeat the trim without one (older emitters did), so
// that path accepts a missing call id and dedupes by reason + sizes as well.
function normalizeTrimmed(raw, requireCallId){
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  if (!reason) return null;
  const before = rfFiniteNumber(raw.before_chars);
  const after = rfFiniteNumber(raw.after_chars);
  if (before == null || after == null) return null;
  let callId = "";
  if (typeof raw.call_id === "string") callId = raw.call_id.trim();
  else if (raw.call_id != null && raw.call_id !== "") return null;
  if (requireCallId && !callId) return null;
  return {reason: reason, call_id: callId, before_chars: before, after_chars: after};
}

function rfAddTrimmed(list, requireCallId){
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i++){
    const rec = normalizeTrimmed(list[i], requireCallId);
    if (!rec) continue;
    const exists = RUNFLOW.trimmed.some(prev => prev
      && prev.reason === rec.reason
      && prev.before_chars === rec.before_chars
      && prev.after_chars === rec.after_chars
      && (prev.call_id === rec.call_id || !rec.call_id || !prev.call_id));
    if (!exists) RUNFLOW.trimmed.push(rec);
  }
}

function rfReadContext(raw){
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const messages = rfFiniteNumber(raw.messages);
  const chars = rfFiniteNumber(raw.chars);
  const layers = raw.layers && typeof raw.layers === "object" && !Array.isArray(raw.layers)
    ? Object.assign({}, raw.layers) : null;
  const accounting = raw.accounting === "counted" ? "counted"
    : (raw.accounting === "estimated" ? "estimated" : "");
  return {messages: messages, chars: chars, layers: layers, accounting: accounting};
}

function rfSetContext(call, ctx){
  call.context_messages = ctx.messages;
  call.context_chars = ctx.chars;
  call.context_layers = ctx.layers;
  if (ctx.accounting) call.accounting = ctx.accounting;
}

function rfAccounting(ctx, inTok, fallback){
  if (ctx && ctx.accounting) return ctx.accounting;
  if (fallback) return fallback;
  return inTok != null ? "counted" : "estimated";
}

// Side calls (compaction, classification, etc.) can share the llm event kinds
// but must not appear as a loop iteration on the run card.
function rfMainCall(ev){
  const kind = ev.call_kind;
  return kind == null || kind === "" || kind === "loop" || kind === "final";
}

function runFlowReset(){
  Object.assign(RUNFLOW, {
    active: false, gateway: "dashboard", started: 0, ended: 0,
    stage: "idle", run_id: "", inFlight: null, trimmed: [],
    gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
    latency_ms: null, model: "", prompt: "", iterations: 0,
    daemon: !!(typeof window !== "undefined" && window && window.lingxiDaemonMode),
  });
  runFlowRefresh();
}

function runFlowSetRunId(id){
  RUNFLOW.run_id = id == null ? "" : String(id);
  runFlowRefresh();
}

function runFlowBegin(text, gateway, seedRunId){
  Object.assign(RUNFLOW, {
    active: true, gateway: gateway || "dashboard", started: Date.now(), ended: 0,
    stage: "gate", run_id: seedRunId ? String(seedRunId) : "",
    inFlight: null, trimmed: [], gate: null, route: null, llms: [], tools: [],
    stream: "", reply: "", error: null, latency_ms: null, model: "",
    prompt: text || "", iterations: 0,
    daemon: !!(typeof window !== "undefined" && window && window.lingxiDaemonMode),
  });
  runFlowRefresh();
}

function runFlowEnd(ev){
  if (!RUNFLOW.active) return;
  runFlowOnEvent(Object.assign({kind: "done"}, ev || {}));
}

let rfFrame = 0;

function runFlowOnEvent(ev){
  if (!ev || typeof ev !== "object") return;
  const kind = ev.kind;
  // A turn is bracketed by an explicit runFlowBegin (send or resume). Late
  // events after done must never resurrect or mutate the finished card.
  if (!RUNFLOW.active) return;
  // Side calls are ignored entirely: no model seed, trim, stage or counter.
  if ((kind === "llm" || kind === "llm_start") && !rfMainCall(ev)) return;
  // A run id carried by an event is adopted only while we have none; events
  // explicitly tagged for another run never leak into this card.
  if (ev.run_id != null && ev.run_id !== ""){
    const rid = String(ev.run_id);
    if (RUNFLOW.run_id && RUNFLOW.run_id !== rid) return;
    if (!RUNFLOW.run_id) RUNFLOW.run_id = rid;
  }
  if (kind === "gate"){
    RUNFLOW.stage = "gate";
    RUNFLOW.gate = {decision: ev.decision, reason: ev.reason};
  } else if (kind === "route"){
    RUNFLOW.route = {target: ev.target, workflow: ev.workflow, reason: ev.reason};
  } else if (kind === "triage"){
    RUNFLOW.route = Object.assign({}, RUNFLOW.route, {reason: ev.reason});
  } else if (kind === "llm_start"){
    RUNFLOW.stage = "llm";
    const iteration = rfIteration(ev.iteration, RUNFLOW.llms.length + 1);
    const ctx = rfReadContext(ev.context);
    const model = ev.model ? String(ev.model) : "";
    if (model) RUNFLOW.model = model;
    let call = null;
    for (let i = 0; i < RUNFLOW.llms.length; i++){
      const item = RUNFLOW.llms[i];
      if (item && item.pending && item.iteration === iteration){ call = item; break; }
    }
    if (!call){
      call = {
        pending: true, iteration: iteration, model: model, stop_reason: "",
        in: null, out: null, duration_ms: null, ttft_ms: null,
        context_messages: null, context_chars: null, context_layers: null,
        accounting: "estimated",
      };
      if (ctx) rfSetContext(call, ctx);
      RUNFLOW.llms.push(call);
    } else {
      // A repeated start for the same pending iteration updates that slot.
      call.pending = true;
      if (model) call.model = model;
      if (ctx) rfSetContext(call, ctx);
    }
    RUNFLOW.inFlight = {kind: "llm", iteration: iteration};
    rfAddTrimmed(ev.trimmed, true);
  } else if (kind === "llm"){
    RUNFLOW.stage = "llm";
    RUNFLOW.inFlight = null;
    rfAddTrimmed(ev.trimmed, false);
    const iteration = rfIteration(ev.iteration, RUNFLOW.llms.length + 1);
    const usage = (ev.usage && typeof ev.usage === "object") ? ev.usage : {};
    const inTok = rfFiniteNumber(usage.in);
    const outTok = rfFiniteNumber(usage.out);
    const cacheRead = rfFiniteNumber(
      usage.cache_read != null ? usage.cache_read
        : (usage.cache_read_input_tokens != null ? usage.cache_read_input_tokens : usage.cached_tokens)
    );
    const cacheWrite = rfFiniteNumber(
      usage.cache_creation != null ? usage.cache_creation : usage.cache_creation_input_tokens
    );
    const stopReason = ev.stop_reason || (ev.final_answer ? "final" : "");
    const duration = rfFiniteNumber(ev.duration_ms);
    const ttft = rfFiniteNumber(ev.ttft_ms);
    const ctx = rfReadContext(ev.context);
    const model = ev.model ? String(ev.model) : "";
    let call = null;
    for (let i = 0; i < RUNFLOW.llms.length; i++){
      const item = RUNFLOW.llms[i];
      if (item && item.pending && item.iteration === iteration){ call = item; break; }
    }
    if (call){
      call.pending = false;
      call.stop_reason = stopReason;
      call.in = inTok;
      call.out = outTok;
      call.cache_read = cacheRead;
      call.cache_write = cacheWrite;
      call.duration_ms = duration;
      call.ttft_ms = ttft;
      if (model) call.model = model;
      if (ctx) rfSetContext(call, ctx);
      if (!call.accounting) call.accounting = rfAccounting(ctx, inTok, "");
    } else {
      call = {
        pending: false, iteration: iteration, model: model,
        stop_reason: stopReason, in: inTok, out: outTok,
        cache_read: cacheRead, cache_write: cacheWrite,
        duration_ms: duration, ttft_ms: ttft,
        context_messages: ctx ? ctx.messages : null,
        context_chars: ctx ? ctx.chars : null,
        context_layers: ctx ? ctx.layers : null,
        accounting: rfAccounting(ctx, inTok, ""),
      };
      RUNFLOW.llms.push(call);
    }
    if (model) RUNFLOW.model = model;
  } else if (kind === "tool_start"){
    RUNFLOW.stage = "tool";
    const iteration = rfFiniteNumber(ev.iteration);
    // Never keep tool arguments or call ids in the live indicator.
    RUNFLOW.inFlight = {kind: "tool", tool: ev.tool || "", iteration: iteration == null ? 0 : iteration};
  } else if (kind === "text"){
    RUNFLOW.stage = "llm";
    RUNFLOW.stream += (ev.delta || "");
  } else if (kind === "tool"){
    RUNFLOW.stage = "llm";
    RUNFLOW.inFlight = null;
    const output = String(ev.output == null ? "" : ev.output);
    RUNFLOW.tools.push({
      tool: ev.tool || "",
      status: ev.denied ? "denied" : (output.toLowerCase().startsWith("error") ? "error" : "ok"),
      duration_ms: rfFiniteNumber(ev.duration_ms),
      call_id: ev.call_id == null ? "" : String(ev.call_id),
    });
    // After a tool result the next text is a new draft, not more of the old.
    RUNFLOW.stream = "";
  } else if (kind === "done"){
    RUNFLOW.active = false;
    RUNFLOW.inFlight = null;
    RUNFLOW.stage = ev.error ? "error" : "done";
    RUNFLOW.ended = Date.now();
    RUNFLOW.error = ev.error || null;
    // A terminal error wins: never present a stale/partial reply as success.
    RUNFLOW.reply = ev.error ? "" : (ev.reply || "");
    RUNFLOW.latency_ms = rfFiniteNumber(ev.latency_ms);
    RUNFLOW.model = ev.model ? String(ev.model) : (RUNFLOW.model || "");
    if (ev.iterations) RUNFLOW.iterations = ev.iterations;
    // The finished reply is authoritative; never show a streamed draft plus
    // the final answer, and never keep an interim draft before a tool call.
    RUNFLOW.stream = "";
  }
  runFlowRefresh();
}

function rfContextSvg(){
  const calls = Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : [];
  const completed = calls.filter(c => c && !c.pending);
  const lastCall = calls[calls.length - 1] || null;
  const sizeSpan = lastCall && lastCall.context_chars != null
    ? `<span class="rf-ctx-label">${rfZh() ? "最后发送：" : "last sent: "}${lastCall.context_messages != null ? lastCall.context_messages + (rfZh() ? " 条消息 · " : " messages · ") : ""}${rfNum(lastCall.context_chars)} ${rfZh() ? "字符（字符数，非 Token 估算）" : "chars (characters, not a token estimate)"}</span>`
    : "";
  if (!calls.length) return `<span class="meta">${rfZh() ? "尚无模型调用计数" : "no LLM call counted yet"}</span>`;
  if (!completed.length){
    if (RUNFLOW.active) return `<span class="meta">${rfZh() ? "首次模型调用进行中，尚无结果" : "first LLM call in flight, no result reported yet"}</span>` + sizeSpan;
    return `<span class="meta">${rfZh() ? "尚无模型调用计数" : "no LLM call counted yet"}</span>` + sizeSpan;
  }
  // Only completed calls are plotted. A provisional start has no result yet,
  // so it must not appear as an unknown (or fake zero) data point.
  const values = completed.map(c => c.in == null ? null : c.in);
  const known = values.map((v, i) => ({ v: v, i: i })).filter(x => x.v != null);
  if (!known.length) return `<span class="meta">${rfZh() ? "供应商未回报输入 Token" : "provider did not report input tokens"}</span>` + sizeSpan;
  const knownValues = known.map(x => x.v);
  const unknownCount = values.length - knownValues.length;
  const max = Math.max(1, ...knownValues);
  const w = 340, h = 46, pad = 4;
  const xAt = (i) => values.length === 1 ? w / 2 : pad + (i * (w - 2 * pad)) / (values.length - 1);
  const point = ({ v, i }) => {
    const x = xAt(i);
    const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
    return x.toFixed(1) + "," + y.toFixed(1);
  };
  // Break the line at unknown calls instead of drawing through a fabricated
  // zero; a segment needs at least two known adjacent calls to draw a line.
  const segments = [];
  let current = [];
  known.forEach((entry, idx) => {
    if (idx > 0 && known[idx - 1].i + 1 !== entry.i){
      segments.push(current); current = [];
    }
    current.push(entry);
  });
  if (current.length) segments.push(current);
  const lines = segments.filter(seg => seg.length > 1)
    .map(seg => `<polyline points="${seg.map(point).join(" ")}" fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke"/>`).join("");
  // List every call (including unknown markers) so a peak or drop in the
  // middle is never hidden by a first→last summary.
  const shown = values.map(v => v == null ? "?" : rfNum(v)).join(" → ");
  const suffix = unknownCount ? (rfZh() ? `，${unknownCount} 次未回报` : `, ${unknownCount} unknown`) : "";
  const label = rfZh()
    ? `每次 LLM 调用的输入 Token：${shown}${suffix}（共 ${values.length} 次）`
    : `input tokens by LLM call: ${shown}${suffix} (${values.length} calls)`;
  return `<svg class="rf-ctx-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${rfEsc(label)}" preserveAspectRatio="none">
    <title>${rfEsc(label)}</title>
    ${lines}
    ${known.map(({ v, i }) => {
      const x = xAt(i);
      const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2" fill="currentColor"/>`;
    }).join("")}
  </svg>
  <span class="rf-ctx-label">${rfEsc(label)}</span>${sizeSpan}`;
}

function rfFields(){
  const calls = Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : [];
  const lastLl = calls[calls.length - 1] || null;
  const finished = calls.filter(c => c && !c.pending);
  const lastDone = finished[finished.length - 1] || null;
  const lastTool = RUNFLOW.tools[RUNFLOW.tools.length - 1];
  const status = RUNFLOW.active ? "running" : (RUNFLOW.error ? "error" : (RUNFLOW.ended ? "done" : "idle"));
  const statusText = {
    running: rfZh() ? "运行中" : "running", error: rfZh() ? "出错" : "error",
    done: rfZh() ? "已完成" : "done", idle: rfZh() ? "空闲" : "idle",
  }[status];
  const routeName = RUNFLOW.route && (RUNFLOW.route.workflow || RUNFLOW.route.target);
  const routeSuffix = routeName ? (rfZh() ? ` · 路由 ${routeName}` : ` · route ${routeName}`) : "";
  const gateWord = RUNFLOW.gate ? (rfZh() ? rfGateWord(RUNFLOW.gate.decision || "?") : (RUNFLOW.gate.decision || "?")) : "";
  const gateLine = (RUNFLOW.gate
    ? `${rfZh() ? "检索闸门" : "Memory gate"} · ${gateWord}`
    : (rfZh() ? "等待闸门决定" : "waiting for gate decision")) + routeSuffix;
  const failedTools = RUNFLOW.tools.filter(t => t.status === "denied" || t.status === "error").length;
  const toolSummary = RUNFLOW.tools.length
    ? `${RUNFLOW.tools.length} ${rfZh() ? "次工具调用" : "tool call(s)"}${lastTool && lastTool.tool ? " · " + lastTool.tool : ""}${failedTools ? " · " + failedTools + (rfZh() ? " 次失败/拒绝" : " failed/denied") : ""}${lastTool && lastTool.duration_ms != null ? (rfZh() ? " · 最近 " : " · last ") + lastTool.duration_ms + "ms" : ""}`
    : "";
  const flightTool = RUNFLOW.inFlight && RUNFLOW.inFlight.kind === "tool" ? RUNFLOW.inFlight : null;
  const flightToolText = flightTool
    ? `${rfZh() ? "工具进行中" : "tool in flight"}: ${flightTool.tool || "tool"} #${flightTool.iteration || 0}`
    : "";
  const toolLine = toolSummary
    ? toolSummary + (flightToolText ? " · " + flightToolText : "")
    : (flightToolText || (rfZh() ? "尚未调用工具" : "no tool call yet"));
  const model = RUNFLOW.model || (rfZh() ? "由完成事件回报" : "reported by done event");
  const latency = (RUNFLOW.latency_ms != null ? ` · ${(RUNFLOW.latency_ms / 1000).toFixed(1)}s` : "")
    + (!RUNFLOW.active && RUNFLOW.iterations ? ` · ${RUNFLOW.iterations} ${rfZh() ? "次迭代" : "iter"}` : "");
  let llmLine = "";
  if (RUNFLOW.active && lastLl && lastLl.pending){
    // A provisional call has started but has no result yet. It is counted as a
    // call in flight, never as a completed call or a token data point.
    llmLine = calls.length === 1
      ? (rfZh()
          ? `首次 LLM 调用进行中 #${lastLl.iteration != null ? lastLl.iteration : 1}`
          : `first LLM call in flight #${lastLl.iteration != null ? lastLl.iteration : 1}`)
      : (rfZh()
          ? `${calls.length} 次调用 · LLM #${lastLl.iteration != null ? lastLl.iteration : 1} 进行中`
          : `${calls.length} call(s) · LLM #${lastLl.iteration != null ? lastLl.iteration : 1} in flight`);
  } else if (lastDone){
    llmLine = `${finished.length} ${rfZh() ? "次调用" : "call(s)"}${lastDone.stop_reason ? " · " + lastDone.stop_reason : ""}${lastDone.duration_ms != null ? " · " + lastDone.duration_ms + "ms" + (lastDone.ttft_ms != null ? (rfZh() ? " · 首字 " : " · first token ") + lastDone.ttft_ms + "ms" : "") : ""}`;
  } else if (calls.length){
    llmLine = `${calls.length} ${rfZh() ? "次调用" : "call(s)"}`;
  } else {
    llmLine = rfZh() ? "等待首次模型调用" : "waiting for first LLM call";
  }
  return {status, statusText, gateLine, toolLine, model, latency, llmLine};
}

function runFlowInner(){
  const f = rfFields();
  const promptText = RUNFLOW.prompt ? `${rfZh() ? "输入：" : "prompt: "}${RUNFLOW.prompt.slice(0, 180)}${RUNFLOW.prompt.length > 180 ? "…" : ""}` : "";
  const reasonText = RUNFLOW.route && RUNFLOW.route.reason ? String(RUNFLOW.route.reason)
    : (RUNFLOW.gate && RUNFLOW.gate.reason ? String(RUNFLOW.gate.reason) : "");
  const streamOn = !!(RUNFLOW.active && RUNFLOW.stream);
  const finalOn = !!(!RUNFLOW.active && !RUNFLOW.error && RUNFLOW.reply);
  const errOn = !!(!RUNFLOW.active && RUNFLOW.error);
  return `<div class="rf-head"><b>${rfZh() ? "实时运行链路" : "Live run flow"}</b>
      <span class="rf-status rf-${f.status}" id="rf-status" role="status" aria-live="polite" aria-atomic="true">${f.statusText}</span>
      <span class="meta" id="rf-headmeta">${rfEsc(RUNFLOW.gateway + f.latency)}</span></div>
    <div class="meta rf-prompt" id="rf-prompt" data-i18n-skip${promptText ? "" : " hidden"}>${rfEsc(promptText)}</div>
    <div class="meta rf-prompt" id="rf-reason" data-i18n-skip${reasonText ? "" : " hidden"}>${reasonText ? rfEsc((rfZh() ? "路由原因：" : "route reason: ") + reasonText.slice(0, 240)) : ""}</div>
    <div class="rf-grid">
      <div class="rf-node" data-rf="gateway"><span class="meta">${rfZh() ? "网关" : "Gateway"}</span><b id="rf-gateway-b" data-i18n-skip>${rfEsc(RUNFLOW.gateway)}</b><small id="rf-gate">${rfEsc(f.gateLine)}</small></div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" id="rf-arrow-1" aria-hidden="true"><i></i></div>
      <div class="rf-loop">
        <div class="rf-node" data-rf="llm"><span class="meta">${rfZh() ? "思考" : "Reason"}</span><b>LLM</b><small id="rf-llm">${rfEsc(f.llmLine)}</small></div>
        <div class="rf-swap" aria-hidden="true">⇄</div>
        <div class="rf-node" data-rf="tools"><span class="meta">${rfZh() ? "行动" : "Act"}</span><b>${rfZh() ? "工具" : "Tools"}</b><small id="rf-tool">${rfEsc(f.toolLine)}</small></div>
      </div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" id="rf-arrow-2" aria-hidden="true"><i></i></div>
      <div class="rf-node" data-rf="provider"><span class="meta">${rfZh() ? "供应商 / 模型" : "Provider / model"}</span><b id="rf-model-b" data-i18n-skip>${rfEsc(f.model)}</b><small>${rfZh() ? "来自事件回报，不猜测回退" : "from event records, no guessed fallback"}</small></div>
    </div>
    <div class="rf-context" id="rf-context" data-rf="context">${rfContextSvg()}</div>
    <div class="meta rf-foot">${rfZh() ? "每个数字来自本次运行的事件记录；窗口大小未知时不显示百分比。" : "Every number comes from this run's recorded events; no window percentage when the window size is unknown."}</div>
    <div class="meta rf-error" id="rf-error" data-i18n-skip${errOn ? "" : " hidden"}>${errOn ? rfEsc(RUNFLOW.error) : ""}</div>
    <div class="rf-stream" id="rf-stream"${streamOn ? "" : " hidden"}><span class="meta">${rfZh() ? "回复流" : "reply stream"}</span><div class="r rf-stream-body" id="rf-stream-body">${streamOn ? renderMarkdown(RUNFLOW.stream) : ""}</div></div>
    <div class="rf-stream" id="rf-final"${finalOn ? "" : " hidden"}><span class="meta">${rfZh() ? "最终回复" : "final reply"}</span><div class="r" id="rf-final-body">${finalOn ? renderMarkdown(RUNFLOW.reply) : ""}</div></div>`;
}

function runFlowCard(){
  return `<h2 style="margin-top:var(--space-6)">${rfZh() ? "实时运行链路（研究预览）" : "Live run flow (research preview)"}</h2>
    <section class="runflow" id="runflow" aria-label="${rfZh() ? "实时运行链路" : "Live run flow"}">${runFlowInner()}</section>`;
}

function runFlowPatch(){
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
  const el = document.getElementById("runflow");
  if (!el) return;
  if (typeof el.querySelector !== "function"){ el.innerHTML = runFlowInner(); return; }
  const q = (id) => el.querySelector("#" + id);
  const text = (id, value) => { const n = q(id); if (n && n.textContent !== value) n.textContent = value; };
  const f = rfFields();
  const st = q("rf-status");
  if (st){ const cls = "rf-status rf-" + f.status; if (st.className !== cls) st.className = cls; if (st.textContent !== f.statusText) st.textContent = f.statusText; }
  text("rf-headmeta", RUNFLOW.gateway + f.latency);
  const promptText = RUNFLOW.prompt ? `${rfZh() ? "输入：" : "prompt: "}${RUNFLOW.prompt.slice(0, 180)}${RUNFLOW.prompt.length > 180 ? "…" : ""}` : "";
  const pr = q("rf-prompt"); if (pr){ pr.hidden = !promptText; if (promptText) text("rf-prompt", promptText); else if (pr.textContent) pr.textContent = ""; }
  const reasonText = RUNFLOW.route && RUNFLOW.route.reason ? String(RUNFLOW.route.reason)
    : (RUNFLOW.gate && RUNFLOW.gate.reason ? String(RUNFLOW.gate.reason) : "");
  const rr = q("rf-reason");
  if (rr){
    rr.hidden = !reasonText;
    if (reasonText) text("rf-reason", (rfZh() ? "路由原因：" : "route reason: ") + reasonText.slice(0, 240));
    else if (rr.textContent) rr.textContent = "";
  }
  text("rf-gateway-b", RUNFLOW.gateway);
  text("rf-gate", f.gateLine);
  text("rf-llm", f.llmLine);
  text("rf-tool", f.toolLine);
  text("rf-model-b", f.model);
  ["rf-arrow-1", "rf-arrow-2"].forEach((id) => { const a = q(id); if (a && a.classList) a.classList.toggle("rf-live", RUNFLOW.active); });
  const ctx = q("rf-context");
  const ctxSig = (rfZh() ? "zh" : "en") + "|" + JSON.stringify((Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : []).map(l => [
    l.pending ? 1 : 0,
    l.in == null ? null : l.in,
    l.context_messages == null ? null : l.context_messages,
    l.context_chars == null ? null : l.context_chars,
    l.context_layers || null,
    l.accounting || "",
  ]));
  if (ctx && el._rfCtxSig !== ctxSig){ el._rfCtxSig = ctxSig; ctx.innerHTML = rfContextSvg(); }
  const errText = (!RUNFLOW.active && RUNFLOW.error) ? String(RUNFLOW.error) : "";
  const err = q("rf-error");
  if (err){ err.hidden = !errText; if (errText) text("rf-error", errText); else if (err.textContent) err.textContent = ""; }
  const stream = RUNFLOW.active ? (RUNFLOW.stream || "") : "";
  const sw = q("rf-stream"), sb = q("rf-stream-body");
  if (sw && sb){
    sw.hidden = !stream;
    if (!stream){ if (el._rfStream !== ""){ sb.textContent = ""; el._rfStream = ""; } }
    else if (el._rfStream === undefined){ el._rfStream = stream; sb.textContent = stream; }
    else if (stream !== el._rfStream){
      const old = el._rfStream;
      if (stream.startsWith(old) && typeof document.createTextNode === "function"){
        if (stream.length > old.length) sb.appendChild(document.createTextNode(stream.slice(old.length)));
      } else sb.textContent = stream;
      el._rfStream = stream;
    }
  }
  const final = (!RUNFLOW.active && !RUNFLOW.error && RUNFLOW.reply) ? String(RUNFLOW.reply) : "";
  const fw = q("rf-final"), fb = q("rf-final-body");
  if (fw && fb){
    fw.hidden = !final;
    if (!final){ if (el._rfFinal){ fb.textContent = ""; el._rfFinal = ""; } }
    else if (el._rfFinal !== final){ fb.innerHTML = renderMarkdown(final); el._rfFinal = final; }
  }
}

function runFlowNotifyPeers(){
  try {
    if (typeof document !== "undefined" && document && document.body && document.body.classList
        && document.body.classList.contains("mode-chat") && typeof updateChatTelemetry === "function"){
      updateChatTelemetry();
    }
  } catch (e) { /* one observer must not break the run card or the other observer */ }
  try {
    if (typeof contextVizRefresh === "function") contextVizRefresh();
  } catch (e) { /* same for the observability hero */ }
}

function runFlowRefresh(){
  // Coalesce token-by-token updates into at most one DOM patch per frame.
  // Without rAF (Node tests) patch immediately so behaviour is deterministic.
  if (typeof requestAnimationFrame !== "function"){ runFlowPatch(); runFlowNotifyPeers(); return; }
  if (rfFrame) return;
  rfFrame = requestAnimationFrame(() => { rfFrame = 0; runFlowPatch(); runFlowNotifyPeers(); });
}

if (typeof turnWatchers !== "undefined") turnWatchers.push(runFlowOnEvent);
