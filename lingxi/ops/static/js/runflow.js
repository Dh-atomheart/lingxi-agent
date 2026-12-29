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
  stage: "idle", phase: "idle", livePhase: "idle", replay: false, run_id: "",
  inFlight: null, trimmed: [], pendingTrims: [], arrival: [],
  gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
  latency_ms: null, model: "", daemon: false, prompt: "", iterations: 0,
  lastEventAt: 0, startedAt: 0, acceptedAt: 0, errorKind: null, stopped: false,
};

const RF_PHASES = ["idle", "submitting", "awaiting", "reasoning", "streaming", "acting", "replaying", "done", "error"];

function rfSetLivePhase(phase){
  if (RF_PHASES.indexOf(phase) < 0) return;
  RUNFLOW.livePhase = phase;
  if (!RUNFLOW.replay) RUNFLOW.phase = phase;
}

function rfIsStoppedText(text){
  if (text == null) return false;
  return /^(stopped|cancelled|canceled|interrupted|aborted)\b|已取消|已停止|被中断|已请求取消/i.test(String(text).trim());
}

function rfDerivePhase(){
  if (!RUNFLOW.active){
    if (RUNFLOW.error) return "error";
    if (RUNFLOW.ended) return "done";
    return "idle";
  }
  if (RUNFLOW.inFlight && RUNFLOW.inFlight.kind === "llm") return "reasoning";
  if (RUNFLOW.inFlight && RUNFLOW.inFlight.kind === "tool") return "acting";
  if (RUNFLOW.stream) return "streaming";
  const lp = RUNFLOW.livePhase;
  if (lp && lp !== "idle" && lp !== "replaying") return lp;
  return RUNFLOW.acceptedAt ? "awaiting" : "submitting";
}

function runFlowPhaseLabel(phaseOrRun, maybeRun){
  let rf = RUNFLOW;
  if (typeof phaseOrRun === "string"){
    rf = Object.assign({}, maybeRun || RUNFLOW, {phase: phaseOrRun});
  } else if (phaseOrRun && typeof phaseOrRun === "object"){
    rf = phaseOrRun;
  }
  const zh = rfZh();
  const phase = rf && rf.phase ? rf.phase : "idle";
  if (phase === "idle") return zh ? "空闲" : "Idle";
  if (phase === "submitting") return zh ? "正在提交" : "Submitting";
  if (phase === "awaiting") return zh ? "已受理，等待首个事件" : "Awaiting first event";
  if (phase === "reasoning"){
    const flight = rf && rf.inFlight && rf.inFlight.iteration != null ? rf.inFlight.iteration : null;
    let iter = flight;
    if (iter == null && rf && Array.isArray(rf.llms) && rf.llms.length) iter = rf.llms[rf.llms.length - 1].iteration;
    if (iter == null) iter = 1;
    return zh ? `模型推理 · 第 ${iter} 次` : `Reasoning · call #${iter}`;
  }
  if (phase === "streaming") return zh ? "流式生成中" : "Streaming reply";
  if (phase === "acting"){
    const tool = rf && rf.inFlight && rf.inFlight.tool ? rf.inFlight.tool : "";
    return zh ? `执行工具${tool ? " · " + tool : ""}` : `Running tool${tool ? " · " + tool : ""}`;
  }
  if (phase === "replaying") return zh ? "同步历史记录中" : "Syncing history";
  if (phase === "done"){
    const ms = rf ? rfFiniteNumber(rf.latency_ms) : null;
    const suffix = ms != null ? " · " + (ms / 1000).toFixed(1) + "s" : "";
    return zh ? "已完成" + suffix : "Done" + suffix;
  }
  if (phase === "error"){
    const stopped = !!(rf && (rf.errorKind === "stopped" || rf.stopped || rfIsStoppedText(rf.error)));
    return zh ? (stopped ? "已停止" : "出错") : (stopped ? "Stopped" : "Error");
  }
  return zh ? "空闲" : "Idle";
}

function runFlowIsLive(){
  return !!(RUNFLOW.active && !RUNFLOW.replay);
}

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

function rfTrimExists(list, rec){
  return list.some(prev => prev
    && prev.reason === rec.reason
    && prev.before_chars === rec.before_chars
    && prev.after_chars === rec.after_chars
    && (prev.call_id === rec.call_id || !rec.call_id || !prev.call_id));
}

function rfBindTrim(call, rec){
  if (!call || !rec) return;
  if (!Array.isArray(call.trims)) call.trims = [];
  if (!rfTrimExists(call.trims, rec)) call.trims.push(rec);
}

function rfArrivalAdd(entry){
  if (!entry) return;
  if (!Array.isArray(RUNFLOW.arrival)) RUNFLOW.arrival = [];
  if (entry.key){
    for (let i = 0; i < RUNFLOW.arrival.length; i++){
      const prev = RUNFLOW.arrival[i];
      if (prev && prev.kind === entry.kind && prev.key === entry.key) return;
    }
  }
  RUNFLOW.arrival.push(entry);
}

function rfArrivalToolEnd(ev, index){
  const cid = ev && ev.call_id != null ? String(ev.call_id) : "";
  const toolName = ev && ev.tool ? String(ev.tool) : "";
  if (!Array.isArray(RUNFLOW.arrival)) RUNFLOW.arrival = [];
  let entry = null;
  if (cid){
    for (let i = 0; i < RUNFLOW.arrival.length; i++){
      const a = RUNFLOW.arrival[i];
      if (a && a.kind === "tool" && a.call_id === cid){ entry = a; break; }
    }
  }
  if (!entry){
    for (let i = RUNFLOW.arrival.length - 1; i >= 0; i--){
      const a = RUNFLOW.arrival[i];
      if (a && a.kind === "tool" && a.index == null && (!a.tool || !toolName || a.tool === toolName)){ entry = a; break; }
    }
  }
  if (!entry){
    entry = {kind: "tool", key: cid ? "call:" + cid : "", call_id: cid, tool: toolName, index: null};
    RUNFLOW.arrival.push(entry);
  }
  entry.index = index;
  if (cid) entry.call_id = cid;
  if (toolName) entry.tool = toolName;
}

function rfAddTrimmed(list, requireCallId, targetCall){
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i++){
    const rec = normalizeTrimmed(list[i], requireCallId);
    if (!rec) continue;
    let stored = rec;
    for (let j = 0; j < RUNFLOW.trimmed.length; j++){
      const prev = RUNFLOW.trimmed[j];
      if (prev && prev.reason === rec.reason && prev.before_chars === rec.before_chars
          && prev.after_chars === rec.after_chars
          && (prev.call_id === rec.call_id || !rec.call_id || !prev.call_id)){
        stored = prev; break;
      }
    }
    if (stored === rec && !rfTrimExists(RUNFLOW.trimmed, rec)) RUNFLOW.trimmed.push(rec);
    if (targetCall) rfBindTrim(targetCall, stored);
  }
}

function rfFindCallByCallId(id){
  const cid = id == null ? "" : String(id);
  if (!cid) return null;
  const calls = Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : [];
  for (let i = calls.length - 1; i >= 0; i--){
    if (calls[i] && calls[i].call_id === cid) return calls[i];
  }
  return null;
}

function rfFindPendingCall(iteration){
  const calls = Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : [];
  for (let i = 0; i < calls.length; i++){
    if (calls[i] && calls[i].pending && calls[i].iteration === iteration) return calls[i];
  }
  return null;
}

function rfFlushPendingTrims(call){
  if (!call || !Array.isArray(RUNFLOW.pendingTrims) || !RUNFLOW.pendingTrims.length) return;
  const list = RUNFLOW.pendingTrims.slice();
  RUNFLOW.pendingTrims = [];
  for (let i = 0; i < list.length; i++) rfBindTrim(call, list[i]);
}

function rfReadContext(raw){
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const messages = rfFiniteNumber(raw.messages);
  const chars = rfFiniteNumber(raw.chars);
  const layers = raw.layers && typeof raw.layers === "object" && !Array.isArray(raw.layers)
    ? Object.assign({}, raw.layers) : null;
  const accounting = raw.accounting === "counted" ? "counted"
    : (raw.accounting === "estimated" ? "estimated" : "");
  const unit = typeof raw.unit === "string" && raw.unit ? raw.unit : "";
  let windowVal = rfFiniteNumber(raw.window);
  if (windowVal == null || windowVal <= 0) windowVal = null;
  const windowSource = raw.window_source != null && raw.window_source !== "" ? String(raw.window_source) : null;
  let layersTotal = rfFiniteNumber(raw.layers_total_chars);
  if (layersTotal == null && layers){
    let sum = 0, any = false;
    for (const k in layers){
      if (!Object.prototype.hasOwnProperty.call(layers, k)) continue;
      const n = rfFiniteNumber(layers[k]);
      if (n != null){ sum += n; any = true; }
    }
    if (any) layersTotal = sum;
  }
  return {
    messages: messages, chars: chars, layers: layers, accounting: accounting,
    unit: unit, window: windowVal, window_source: windowSource,
    layers_total_chars: layersTotal,
  };
}

function rfSetContext(call, ctx){
  call.context = ctx;
  call.context_messages = ctx.messages;
  call.context_chars = ctx.chars;
  call.context_layers = ctx.layers;
  if (ctx.accounting) call.accounting = ctx.accounting;
  if (ctx.unit) call.context_unit = ctx.unit;
  call.context_window = ctx.window;
  call.context_window_source = ctx.window_source;
  call.context_layers_total_chars = ctx.layers_total_chars;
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
    stage: "idle", phase: "idle", livePhase: "idle", replay: false, run_id: "",
    inFlight: null, trimmed: [], pendingTrims: [], arrival: [],
    gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
    latency_ms: null, model: "", prompt: "", iterations: 0,
    lastEventAt: 0, startedAt: 0, acceptedAt: 0, errorKind: null, stopped: false,
    daemon: !!(typeof window !== "undefined" && window && window.lingxiDaemonMode),
  });
  try { if (typeof taskTopOnEvent === "function") taskTopOnEvent({kind: "reset"}); } catch(e){}
  runFlowRefresh();
}

function runFlowSetRunId(id){
  RUNFLOW.run_id = id == null ? "" : String(id);
  if (RUNFLOW.active && RUNFLOW.run_id && (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle"
      || RUNFLOW.livePhase === "awaiting" || !RUNFLOW.lastEventAt)){
    if (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle" || !RUNFLOW.lastEventAt){
      rfSetLivePhase("awaiting");
    }
    if (!RUNFLOW.acceptedAt) RUNFLOW.acceptedAt = Date.now();
  }
  try {
    if (RUNFLOW.run_id && typeof taskTopOnEvent === "function"){
      taskTopOnEvent({kind: "run_id", run_id: RUNFLOW.run_id, gateway: RUNFLOW.gateway},
        RUNFLOW.gateway === "daemon" ? "daemon" : "chat");
    }
  } catch(e){}
  runFlowRefresh();
}

function runFlowAwaiting(){
  if (!RUNFLOW.active) return;
  if (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle" || !RUNFLOW.lastEventAt){
    rfSetLivePhase("awaiting");
    if (!RUNFLOW.acceptedAt) RUNFLOW.acceptedAt = Date.now();
    runFlowRefresh();
  }
}

function runFlowSetPhase(phase){
  if (RF_PHASES.indexOf(phase) < 0) return;
  RUNFLOW.livePhase = phase;
  RUNFLOW.phase = RUNFLOW.replay && phase !== "replaying" ? "replaying" : phase;
  runFlowRefresh();
}

function runFlowSetReplay(on){
  RUNFLOW.replay = !!on;
  if (RUNFLOW.replay){
    RUNFLOW.phase = "replaying";
  } else if (RUNFLOW.active){
    RUNFLOW.phase = rfDerivePhase();
  } else if (RUNFLOW.ended){
    RUNFLOW.phase = RUNFLOW.livePhase === "done" || RUNFLOW.livePhase === "error"
      ? RUNFLOW.livePhase : (RUNFLOW.error ? "error" : "done");
  } else {
    RUNFLOW.phase = "idle";
  }
  runFlowRefresh();
}

function runFlowBegin(text, gateway, seedRunId){
  const now = Date.now();
  const hasSeed = !!(seedRunId != null && String(seedRunId) !== "");
  const initialPhase = hasSeed ? "awaiting" : "submitting";
  Object.assign(RUNFLOW, {
    active: true, gateway: gateway || "dashboard", started: now, ended: 0,
    stage: "gate", phase: initialPhase, livePhase: initialPhase, replay: false,
    run_id: hasSeed ? String(seedRunId) : "",
    inFlight: null, trimmed: [], pendingTrims: [], arrival: [], gate: null, route: null, llms: [], tools: [],
    stream: "", reply: "", error: null, latency_ms: null, model: "",
    prompt: text || "", iterations: 0,
    lastEventAt: 0, startedAt: now, acceptedAt: hasSeed ? now : 0,
    errorKind: null, stopped: false,
    daemon: !!(typeof window !== "undefined" && window && window.lingxiDaemonMode),
  });
  try {
    if (typeof taskTopOnEvent === "function"){
      taskTopOnEvent({kind: "turn_start", phase: initialPhase, gateway: gateway || "dashboard",
        run_id: hasSeed ? String(seedRunId) : ""}, (gateway || "dashboard") === "daemon" ? "daemon" : "chat");
    }
  } catch(e){}
  runFlowRefresh();
}

function runFlowEnd(ev){
  if (!RUNFLOW.active) return;
  runFlowOnEvent(Object.assign({kind: "done"}, ev || {}));
}

let rfFrame = 0;
let rfDeferred = false;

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
  const now = Date.now();
  RUNFLOW.lastEventAt = now;
  if (!RUNFLOW.acceptedAt) RUNFLOW.acceptedAt = now;
  if (kind === "gate"){
    RUNFLOW.stage = "gate";
    RUNFLOW.gate = {decision: ev.decision, reason: ev.reason};
    if (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle" || RUNFLOW.livePhase === "awaiting")
      rfSetLivePhase("awaiting");
  } else if (kind === "route"){
    RUNFLOW.route = {target: ev.target, workflow: ev.workflow, reason: ev.reason};
    if (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle" || RUNFLOW.livePhase === "awaiting")
      rfSetLivePhase("awaiting");
  } else if (kind === "triage"){
    RUNFLOW.route = Object.assign({}, RUNFLOW.route, {reason: ev.reason});
    if (RUNFLOW.livePhase === "submitting" || RUNFLOW.livePhase === "idle" || RUNFLOW.livePhase === "awaiting")
      rfSetLivePhase("awaiting");
  } else if (kind === "llm_start"){
    RUNFLOW.stage = "llm";
    const iteration = rfIteration(ev.iteration, RUNFLOW.llms.length + 1);
    const ctx = rfReadContext(ev.context);
    const model = ev.model ? String(ev.model) : "";
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    if (model) RUNFLOW.model = model;
    let call = rfFindPendingCall(iteration);
    if (!call && callId){
      for (let i = 0; i < RUNFLOW.llms.length; i++){
        const item = RUNFLOW.llms[i];
        if (item && item.pending && item.call_id === callId){ call = item; break; }
      }
    }
    if (!call){
      call = {
        pending: true, iteration: iteration, model: model, stop_reason: "",
        call_id: callId, trims: [], context: null,
        in: null, out: null, duration_ms: null, ttft_ms: null,
        cache_read: null, cache_write: null, reasoning: null,
        cost: null, list_cost: null, allowance: null,
        cost_estimated: null, billing_source: "",
        context_messages: null, context_chars: null, context_layers: null,
        accounting: "estimated", context_unit: "", context_window: null,
        context_window_source: null, context_layers_total_chars: null,
      };
      if (ctx) rfSetContext(call, ctx);
      RUNFLOW.llms.push(call);
    } else {
      // A repeated start for the same pending iteration updates that slot.
      call.pending = true;
      if (callId) call.call_id = callId;
      if (model) call.model = model;
      if (ctx) rfSetContext(call, ctx);
    }
    rfFlushPendingTrims(call);
    rfAddTrimmed(ev.trimmed, true, call);
    rfArrivalAdd({kind: "llm", key: "llm:" + iteration, iteration: iteration});
    RUNFLOW.inFlight = {
      kind: "llm", iteration: iteration, call_id: call.call_id || callId,
      startedAt: now, context: ctx,
    };
    rfSetLivePhase("reasoning");
  } else if (kind === "llm"){
    RUNFLOW.stage = "llm";
    RUNFLOW.inFlight = null;
    const iteration = rfIteration(ev.iteration, RUNFLOW.llms.length + 1);
    const callId = ev.call_id != null ? String(ev.call_id) : "";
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
    const normalizedCacheWrite = rfFiniteNumber(
      usage.cache_write != null ? usage.cache_write : usage.cache_creation_input_tokens
    );
    const reasoning = rfFiniteNumber(usage.reasoning);
    const cost = rfFiniteNumber(usage.cost != null ? usage.cost : ev.cost_usd);
    const listCost = rfFiniteNumber(usage.list_cost != null ? usage.list_cost : cost);
    const allowance = rfFiniteNumber(usage.allowance);
    const costEstimated = usage.cost_estimated === true ? true
      : (usage.cost_estimated === false ? false : (cost != null && usage.cost_reported !== true ? null : null));
    const billingSource = typeof usage.billing_source === "string" ? usage.billing_source : "";
    const stopReason = ev.stop_reason || (ev.final_answer ? "final" : "");
    const duration = rfFiniteNumber(ev.duration_ms);
    const ttft = rfFiniteNumber(ev.ttft_ms);
    const ctx = rfReadContext(ev.context);
    const model = ev.model ? String(ev.model) : "";
    let call = rfFindPendingCall(iteration);
    if (!call && callId){
      for (let i = 0; i < RUNFLOW.llms.length; i++){
        const item = RUNFLOW.llms[i];
        if (item && item.pending && item.call_id === callId){ call = item; break; }
      }
    }
    if (call){
      call.pending = false;
      call.stop_reason = stopReason;
      call.in = inTok;
      call.out = outTok;
      call.cache_read = cacheRead;
      call.cache_write = normalizedCacheWrite != null ? normalizedCacheWrite : cacheWrite;
      call.reasoning = reasoning;
      call.cost = cost;
      call.list_cost = listCost;
      call.allowance = allowance;
      call.cost_estimated = costEstimated;
      call.billing_source = billingSource;
      call.duration_ms = duration;
      call.ttft_ms = ttft;
      if (model) call.model = model;
      if (callId) call.call_id = callId;
      if (ctx) rfSetContext(call, ctx);
      if (!call.accounting) call.accounting = rfAccounting(ctx, inTok, "");
    } else {
      call = {
        pending: false, iteration: iteration, model: model,
        call_id: callId, trims: [], context: null,
        stop_reason: stopReason, in: inTok, out: outTok,
        cache_read: cacheRead,
        cache_write: normalizedCacheWrite != null ? normalizedCacheWrite : cacheWrite,
        reasoning: reasoning, cost: cost, list_cost: listCost, allowance: allowance,
        cost_estimated: costEstimated, billing_source: billingSource,
        duration_ms: duration, ttft_ms: ttft,
        context_messages: ctx ? ctx.messages : null,
        context_chars: ctx ? ctx.chars : null,
        context_layers: ctx ? ctx.layers : null,
        context_unit: ctx ? ctx.unit : "",
        context_window: ctx ? ctx.window : null,
        context_window_source: ctx ? ctx.window_source : null,
        context_layers_total_chars: ctx ? ctx.layers_total_chars : null,
        accounting: rfAccounting(ctx, inTok, ""),
      };
      if (ctx) call.context = ctx;
      RUNFLOW.llms.push(call);
    }
    rfFlushPendingTrims(call);
    rfAddTrimmed(ev.trimmed, false, call);
    rfArrivalAdd({kind: "llm", key: "llm:" + iteration, iteration: iteration});
    if (model) RUNFLOW.model = model;
    rfSetLivePhase("awaiting");
  } else if (kind === "tool_start"){
    RUNFLOW.stage = "tool";
    const iteration = rfFiniteNumber(ev.iteration);
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    // Never keep tool arguments; call_id attributes a running child event.
    RUNFLOW.inFlight = {
      kind: "tool", tool: ev.tool || "", call_id: callId,
      iteration: iteration == null ? 0 : iteration, startedAt: now,
    };
    rfArrivalAdd({kind: "tool", key: callId ? "call:" + callId : "", call_id: callId,
      tool: ev.tool || "", iteration: iteration == null ? 0 : iteration, index: null});
    rfSetLivePhase("acting");
  } else if (kind === "text"){
    RUNFLOW.stage = "llm";
    RUNFLOW.stream += (ev.delta || "");
    rfSetLivePhase("streaming");
  } else if (kind === "tool"){
    RUNFLOW.stage = "llm";
    RUNFLOW.inFlight = null;
    const output = String(ev.output == null ? "" : ev.output);
    const structured = ev.status != null || ev.ok === true || ev.ok === false
      || ev.denied === true || ev.timed_out === true || ev.error != null;
    let status;
    if (ev.status === "denied" || ev.denied === true)
      status = "denied";
    else if (ev.status === "error" || ev.ok === false || ev.timed_out === true || ev.error)
      status = "error";
    else if (ev.status === "stopped" || ev.status === "cancelled" || ev.status === "interrupted")
      status = "error";
    else if (ev.ok === true || ev.status === "ok" || ev.status === "done" || ev.status === "success")
      status = "ok";
    else if (!structured && output.toLowerCase().startsWith("error"))
      status = "error";
    else
      status = "ok";
    const toolIndex = RUNFLOW.tools.length;
    RUNFLOW.tools.push({
      tool: ev.tool || "",
      status: status,
      duration_ms: rfFiniteNumber(ev.duration_ms),
      call_id: ev.call_id == null ? "" : String(ev.call_id),
    });
    rfArrivalToolEnd(ev, toolIndex);
    // After a tool result the next text is a new draft, not more of the old.
    RUNFLOW.stream = "";
    rfSetLivePhase(status === "error" || status === "denied" ? "error" : "awaiting");
  } else if (kind === "trimmed"){
    const rawList = Array.isArray(ev.trimmed) ? ev.trimmed : [ev];
    for (let i = 0; i < rawList.length; i++){
      const rec = normalizeTrimmed(rawList[i], false);
      if (!rec) continue;
      let target = rec.call_id ? rfFindCallByCallId(rec.call_id) : null;
      if (!target && RUNFLOW.inFlight && RUNFLOW.inFlight.kind === "llm"){
        target = rfFindPendingCall(RUNFLOW.inFlight.iteration);
      }
      if (!target){
        const calls = Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : [];
        for (let j = calls.length - 1; j >= 0; j--){
          if (calls[j] && calls[j].pending){ target = calls[j]; break; }
        }
      }
      rfAddTrimmed([rec], false, target);
      if (!target){
        if (!Array.isArray(RUNFLOW.pendingTrims)) RUNFLOW.pendingTrims = [];
        if (!rfTrimExists(RUNFLOW.pendingTrims, rec)) RUNFLOW.pendingTrims.push(rec);
      }
    }
  } else if (kind === "done"){
    RUNFLOW.active = false;
    RUNFLOW.inFlight = null;
    RUNFLOW.stage = ev.error ? "error" : "done";
    const stopped = ev.stopped === true || ev.errorKind === "stopped"
      || ev.status === "stopped" || ev.status === "cancelled" || ev.status === "interrupted"
      || rfIsStoppedText(ev.error);
    RUNFLOW.ended = now;
    RUNFLOW.error = ev.error || (stopped ? (ev.reply || (rfZh() ? "已停止" : "Stopped")) : null);
    RUNFLOW.errorKind = RUNFLOW.error ? (stopped ? "stopped" : "error") : null;
    RUNFLOW.stopped = !!(RUNFLOW.error && stopped);
    // A terminal error wins: never present a stale/partial reply as success.
    RUNFLOW.reply = ev.error ? "" : (ev.reply || "");
    RUNFLOW.latency_ms = rfFiniteNumber(ev.latency_ms);
    RUNFLOW.model = ev.model ? String(ev.model) : (RUNFLOW.model || "");
    if (ev.iterations) RUNFLOW.iterations = ev.iterations;
    // The finished reply is authoritative; never show a streamed draft plus
    // the final answer, and never keep an interim draft before a tool call.
    RUNFLOW.stream = "";
    rfSetLivePhase(RUNFLOW.error ? "error" : "done");
  }
  if (!RUNFLOW.replay) RUNFLOW.phase = RUNFLOW.livePhase;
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
  return {status, statusText, gateLine, toolLine, model, latency, llmLine,
    phase: RUNFLOW.phase || "idle", phaseLabel: runFlowPhaseLabel(RUNFLOW)};
}

function runFlowInner(){
  const f = rfFields();
  const promptText = RUNFLOW.prompt ? `${rfZh() ? "输入：" : "prompt: "}${RUNFLOW.prompt.slice(0, 180)}${RUNFLOW.prompt.length > 180 ? "…" : ""}` : "";
  const reasonText = RUNFLOW.route && RUNFLOW.route.reason ? String(RUNFLOW.route.reason)
    : (RUNFLOW.gate && RUNFLOW.gate.reason ? String(RUNFLOW.gate.reason) : "");
  const streamOn = !!(RUNFLOW.active && RUNFLOW.stream);
  const finalOn = !!(!RUNFLOW.active && !RUNFLOW.error && RUNFLOW.reply);
  const errOn = !!(!RUNFLOW.active && RUNFLOW.error);
  const live = !!(RUNFLOW.active && !RUNFLOW.replay);
  return `<div class="rf-head"><b>${RUNFLOW.replay ? (rfZh() ? "同步历史记录" : "Syncing history") : (rfZh() ? "实时运行链路" : "Live run flow")}</b>
      <span class="rf-status rf-${f.status}" id="rf-status" role="status" aria-live="polite" aria-atomic="true" data-phase="${rfEsc(RUNFLOW.phase || "idle")}" data-replay="${RUNFLOW.replay ? "1" : "0"}">${f.statusText}</span>
      <span class="meta" id="rf-headmeta">${rfEsc(RUNFLOW.gateway + f.latency)}</span></div>
    <div class="meta rf-prompt" id="rf-prompt" data-i18n-skip${promptText ? "" : " hidden"}>${rfEsc(promptText)}</div>
    <div class="meta rf-prompt" id="rf-reason" data-i18n-skip${reasonText ? "" : " hidden"}>${reasonText ? rfEsc((rfZh() ? "路由原因：" : "route reason: ") + reasonText.slice(0, 240)) : ""}</div>
    <div class="rf-grid">
      <div class="rf-node" data-rf="gateway"><span class="meta">${rfZh() ? "网关" : "Gateway"}</span><b id="rf-gateway-b" data-i18n-skip>${rfEsc(RUNFLOW.gateway)}</b><small id="rf-gate">${rfEsc(f.gateLine)}</small></div>
      <div class="rf-arrow ${live ? "rf-live" : ""}" id="rf-arrow-1" aria-hidden="true"><i></i></div>
      <div class="rf-loop">
        <div class="rf-node" data-rf="llm"><span class="meta">${rfZh() ? "思考" : "Reason"}</span><b>LLM</b><small id="rf-llm">${rfEsc(f.llmLine)}</small></div>
        <div class="rf-swap" aria-hidden="true">⇄</div>
        <div class="rf-node" data-rf="tools"><span class="meta">${rfZh() ? "行动" : "Act"}</span><b>${rfZh() ? "工具" : "Tools"}</b><small id="rf-tool">${rfEsc(f.toolLine)}</small></div>
      </div>
      <div class="rf-arrow ${live ? "rf-live" : ""}" id="rf-arrow-2" aria-hidden="true"><i></i></div>
      <div class="rf-node" data-rf="provider"><span class="meta">${rfZh() ? "供应商 / 模型" : "Provider / model"}</span><b id="rf-model-b" data-i18n-skip>${rfEsc(f.model)}</b><small>${rfZh() ? "来自事件回报，不猜测回退" : "from event records, no guessed fallback"}</small></div>
    </div>
    <div class="rf-context" id="rf-context" data-rf="context">${rfContextSvg()}</div>
    <div class="meta rf-foot">${rfZh() ? "每个数字来自本次运行的事件记录；窗口大小未知时不显示百分比。" : "Every number comes from this run's recorded events; no window percentage when the window size is unknown."}</div>
    <div class="meta rf-error" id="rf-error" data-i18n-skip${errOn ? "" : " hidden"}>${errOn ? rfEsc(RUNFLOW.error) : ""}</div>
    <div class="rf-stream" id="rf-stream"${streamOn ? "" : " hidden"}><span class="meta">${rfZh() ? "回复流" : "reply stream"}</span><div class="r rf-stream-body" id="rf-stream-body">${streamOn ? renderMarkdown(RUNFLOW.stream) : ""}</div></div>
    <div class="rf-stream" id="rf-final"${finalOn ? "" : " hidden"}><span class="meta">${rfZh() ? "最终回复" : "final reply"}</span><div class="r" id="rf-final-body">${finalOn ? renderMarkdown(RUNFLOW.reply) : ""}</div></div>`;
}

function runFlowCard(){
  return `<h2 style="margin-top:var(--space-6)">${RUNFLOW.replay ? (rfZh() ? "同步历史记录（回放）" : "Syncing history (replay)") : (rfZh() ? "实时运行链路（研究预览）" : "Live run flow (research preview)")}</h2>
    <section class="runflow" id="runflow" aria-label="${RUNFLOW.replay ? (rfZh() ? "同步历史记录" : "Syncing history") : (rfZh() ? "实时运行链路" : "Live run flow")}">${runFlowInner()}</section>`;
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
  if (st){
    const cls = "rf-status rf-" + f.status;
    if (st.className !== cls) st.className = cls;
    if (st.textContent !== f.statusText) st.textContent = f.statusText;
    if (typeof st.setAttribute === "function"){
      st.setAttribute("data-phase", RUNFLOW.phase || "idle");
      st.setAttribute("data-replay", RUNFLOW.replay ? "1" : "0");
    }
  }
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
  const live = !!(RUNFLOW.active && !RUNFLOW.replay);
  ["rf-arrow-1", "rf-arrow-2"].forEach((id) => { const a = q(id); if (a && a.classList) a.classList.toggle("rf-live", live); });
  const ctx = q("rf-context");
  const ctxSig = (rfZh() ? "zh" : "en") + "|" + JSON.stringify((Array.isArray(RUNFLOW.llms) ? RUNFLOW.llms : []).map(l => [
    l.pending ? 1 : 0,
    l.in == null ? null : l.in,
    l.context_messages == null ? null : l.context_messages,
    l.context_chars == null ? null : l.context_chars,
    l.context_layers || null,
    l.accounting || "",
    l.call_id || "",
    l.context_unit || "",
    l.context_window == null ? null : l.context_window,
    l.context_window_source || "",
    l.context_layers_total_chars == null ? null : l.context_layers_total_chars,
    Array.isArray(l.trims) ? l.trims.length : 0,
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
  try {
    if (typeof window !== "undefined" && window && typeof window.dispatchEvent === "function"
        && typeof CustomEvent === "function"){
      window.dispatchEvent(new CustomEvent("lx-runflow-change", {detail: RUNFLOW}));
    }
  } catch (e) {}
  try {
    if (typeof window !== "undefined" && window && typeof window.lxTaskTopNotify === "function"){
      window.lxTaskTopNotify(RUNFLOW);
    }
  } catch (e) {}
}

function rfMotionHiddenNow(){
  try {
    if (typeof motionHidden === "function") return motionHidden();
    if (typeof document !== "undefined" && document && document.hidden === true) return true;
  } catch(e){}
  return false;
}
function rfMotionCalmNow(){
  try {
    if (typeof motionCalm === "function") return motionCalm();
    if (typeof document !== "undefined" && document && document.documentElement && document.documentElement.dataset
        && document.documentElement.dataset.motion === "reduce") return true;
  } catch(e){}
  return false;
}
function rfCancelFrame(){
  if (rfFrame && typeof cancelAnimationFrame === "function"){
    try { cancelAnimationFrame(rfFrame); } catch(e){}
  }
  rfFrame = 0;
}
function rfCommitNow(){
  rfCancelFrame();
  rfDeferred = false;
  runFlowPatch();
  runFlowNotifyPeers();
}
function rfOnMotionChange(ev){
  const hidden = ev && typeof ev.hidden === "boolean" ? ev.hidden : rfMotionHiddenNow();
  if (hidden){ rfCancelFrame(); return; }
  if (rfDeferred || rfFrame || (ev && ev.calm)) rfCommitNow();
}

function runFlowRefresh(){
  // Coalesce token-by-token updates into at most one DOM patch per frame.
  // Hidden pages do no DOM work and schedule no rAF; calm skips animation
  // frames and lands synchronously. Without rAF (Node tests) patch immediately.
  if (rfMotionHiddenNow()){ rfCancelFrame(); rfDeferred = true; return; }
  if (rfMotionCalmNow() || typeof requestAnimationFrame !== "function"){
    rfCommitNow();
    return;
  }
  if (rfFrame) return;
  if (rfDeferred){ rfCommitNow(); return; }
  rfFrame = requestAnimationFrame(() => {
    rfFrame = 0;
    if (rfMotionHiddenNow()){ rfDeferred = true; return; }
    runFlowPatch();
    runFlowNotifyPeers();
  });
}

if (typeof turnWatchers !== "undefined") turnWatchers.push(runFlowOnEvent);
try {
  if (typeof onMotionCalmChange === "function") onMotionCalmChange(rfOnMotionChange);
  else if (typeof document !== "undefined" && document && typeof document.addEventListener === "function")
    document.addEventListener("visibilitychange", rfOnMotionChange);
} catch (e) {}
