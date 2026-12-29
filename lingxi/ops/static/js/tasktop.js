// lingxi dashboard — pure TaskTop model, width-aware layout, camera math and
// accessible renderers. Classic script; no fetch, timers, rAF or dependencies.
//
// Declared topology and observed events stay separate. Nodes only carry safe
// metadata (names, status, counts, durations, token usage, error summaries);
// tool arguments, outputs and message bodies never enter the model.

const TASKTOP_SCHEMA = "lingxi.tasktop/1";
const TASKTOP_KINDS = ["run", "llm", "tool", "workflow.run", "workflow.node", "subagent", "fold"];
const TASKTOP_STATUSES = ["queued", "running", "done", "error", "stopped", "declared", "not_selected", "not_reached", "unknown"];
const TASKTOP_GEOM = {
  NODE_W: 184, NODE_BASE_H: 76, NODE_SUB_H: 18,
  GAP_X: 24, GAP_Y: 44, PAD: 16,
  FIT_MIN_SCALE: 0.78, FIT_MAX_SCALE: 1.25,
  ZOOM_MIN: 0.45, ZOOM_MAX: 1.85,
  VISIBLE_EDGE: 72,
};
const TASKTOP_TERMINAL = {done: 1, error: 1, stopped: 1, not_selected: 1, not_reached: 1, unknown: 1};
const TASKTOP_WF_NODE_KINDS = {fn: 1, tool: 1, llm: 1, agent: 1, router: 1, boundary: 1};

function ttEsc(value){
  return String(value == null ? "" : value).replace(/[&<>"']/g, function(c){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];
  });
}
function ttFinite(value){
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== ""){
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function ttInt(value, fallback){
  const n = ttFinite(value);
  return n == null ? fallback : n;
}
function ttStr(value, max){
  if (value == null) return "";
  const s = String(value);
  return max && s.length > max ? s.slice(0, max) : s;
}
function ttSummary(value, max){
  const s = ttStr(value, max || 240).trim();
  return s || null;
}
function ttClone(value){
  if (value == null) return value;
  try { return JSON.parse(JSON.stringify(value)); } catch(e){ return value; }
}
function ttZh(){ return typeof langZh === "function" && langZh(); }
function ttTime(ev){
  if (!ev) return 0;
  let t = ev.created_at != null ? ev.created_at : (ev.at != null ? ev.at : ev.timestamp);
  if (typeof t === "string" && t.trim() !== ""){
    const n = Number(t);
    if (Number.isFinite(n)) return n;
    const parsed = Date.parse(t);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const num = ttFinite(t);
  return num == null ? 0 : num;
}
function ttStable(value){
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(ttStable).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map(function(k){ return JSON.stringify(k) + ":" + ttStable(value[k]); }).join(",") + "}";
}
function ttClamp(n, lo, hi){ return Math.min(hi, Math.max(lo, n)); }
function ttIsStoppedText(text){
  if (text == null) return false;
  return /^(stopped|cancelled|canceled|interrupted|aborted)\b|已取消|已停止|被中断|已请求取消/i.test(String(text).trim());
}
function ttStatusLabel(status, zh){
  const z = zh == null ? ttZh() : zh;
  const en = {
    queued: "Queued", running: "Running", done: "Done", error: "Error", stopped: "Stopped",
    declared: "Declared", not_selected: "Not selected", not_reached: "Not reached", unknown: "Unknown",
  };
  const cn = {
    queued: "排队中", running: "运行中", done: "已完成", error: "出错", stopped: "已停止",
    declared: "未开始（仅结构）", not_selected: "未选择", not_reached: "未执行", unknown: "状态未知",
  };
  return (z ? cn : en)[status] || String(status || "");
}

// --- safe node constructors -------------------------------------------------
function ttMakeNode(partial){
  const n = {
    id: String(partial.id), kind: partial.kind, label: ttStr(partial.label || partial.name || partial.id),
    status: partial.status || "unknown",
    iteration: ttFinite(partial.iteration), visit: ttFinite(partial.visit), wave: ttFinite(partial.wave),
    startedAt: ttFinite(partial.startedAt), endedAt: ttFinite(partial.endedAt),
    durationMs: ttFinite(partial.durationMs), ttftMs: ttFinite(partial.ttftMs),
    usage: partial.usage && typeof partial.usage === "object" ? partial.usage : null,
    errorSummary: ttSummary(partial.errorSummary, 240),
  };
  if (partial.callId != null && partial.callId !== "") n.callId = String(partial.callId);
  if (partial.name != null && partial.name !== "") n.name = String(partial.name);
  if (partial.model != null && partial.model !== "") n.model = String(partial.model);
  if (partial.provisional != null) n.provisional = !!partial.provisional;
  if (partial.stopReason != null && partial.stopReason !== "") n.stopReason = String(partial.stopReason);
  if (partial.parentId != null && partial.parentId !== "") n.parentId = String(partial.parentId);
  if (partial.parentCallId != null && partial.parentCallId !== "") n.parentCallId = String(partial.parentCallId);
  if (partial.workspaceRel != null && partial.workspaceRel !== "") n.workspaceRel = ttStr(partial.workspaceRel, 240);
  if (partial.agent != null && partial.agent !== "") n.agent = String(partial.agent);
  if (partial.workflow != null && partial.workflow !== "") n.workflow = String(partial.workflow);
  if (partial.nodeKind != null && partial.nodeKind !== "") n.nodeKind = String(partial.nodeKind);
  if (partial.context && typeof partial.context === "object") n.context = partial.context;
  if (Array.isArray(partial.memberIds)) n.memberIds = partial.memberIds.slice();
  if (partial.count != null && Number.isFinite(Number(partial.count))) n.count = Number(partial.count);
  if (partial.source != null && partial.source !== "") n.source = String(partial.source);
  if (partial.phase != null && partial.phase !== "") n.phase = String(partial.phase);
  if (partial.replay != null) n.replay = !!partial.replay;
  if (partial.derivedId != null) n.derivedId = !!partial.derivedId;
  return n;
}

function ttReadContext(raw){
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const layers = raw.layers && typeof raw.layers === "object" && !Array.isArray(raw.layers)
    ? Object.assign({}, raw.layers) : null;
  const out = {
    messages: ttFinite(raw.messages), chars: ttFinite(raw.chars), layers: layers,
    accounting: raw.accounting === "counted" ? "counted" : (raw.accounting === "estimated" ? "estimated" : ""),
    unit: typeof raw.unit === "string" ? raw.unit : "",
    window: (ttFinite(raw.window) != null && ttFinite(raw.window) > 0) ? ttFinite(raw.window) : null,
    window_source: raw.window_source != null && raw.window_source !== "" ? String(raw.window_source) : null,
  };
  let total = ttFinite(raw.layers_total_chars);
  if (total == null && layers){
    let sum = 0, any = false;
    for (const k in layers){
      if (!Object.prototype.hasOwnProperty.call(layers, k)) continue;
      const n = ttFinite(layers[k]);
      if (n != null){ sum += n; any = true; }
    }
    if (any) total = sum;
  }
  out.layers_total_chars = total;
  return out;
}
function ttReadUsage(raw){
  if (!raw || typeof raw !== "object") return null;
  const inTok = ttFinite(raw.in);
  const outTok = ttFinite(raw.out);
  const cacheRead = ttFinite(raw.cache_read != null ? raw.cache_read
    : (raw.cacheRead != null ? raw.cacheRead : raw.cache_read_input_tokens));
  const cacheWrite = ttFinite(raw.cache_write != null ? raw.cache_write
    : (raw.cacheWrite != null ? raw.cacheWrite : raw.cache_creation));
  if (inTok == null && outTok == null && cacheRead == null && cacheWrite == null) return null;
  return {in: inTok, out: outTok, cacheRead: cacheRead, cacheWrite: cacheWrite};
}

function ttMergeContext(prev, next){
  if (!next) return prev || null;
  if (!prev) return next;
  const out = Object.assign({}, prev, next);
  const keys = ["messages", "chars", "layers", "accounting", "unit", "window", "window_source", "layers_total_chars"];
  for (let i = 0; i < keys.length; i++){
    const k = keys[i];
    if ((out[k] == null || out[k] === "") && prev[k] != null && prev[k] !== "") out[k] = prev[k];
  }
  return out;
}

function ttNormalizeWorkflow(wf){
  if (!wf || typeof wf !== "object") return null;
  const name = ttStr(wf.name);
  if (!name) return null;
  const nodes = [];
  const seen = {};
  const rawNodes = Array.isArray(wf.nodes) ? wf.nodes : [];
  for (let i = 0; i < rawNodes.length; i++){
    const rn = rawNodes[i];
    const n = typeof rn === "string" ? {name: rn, kind: ""} : rn;
    if (!n || !ttStr(n.name)) continue;
    const nm = ttStr(n.name);
    if (seen[nm]) continue;
    seen[nm] = 1;
    nodes.push({name: nm, kind: ttStr(n.kind || "fn")});
  }
  const edges = [];
  const rawEdges = Array.isArray(wf.edges) ? wf.edges : [];
  for (let i = 0; i < rawEdges.length; i++){
    const e = rawEdges[i];
    if (!e || !ttStr(e.src) || !ttStr(e.dst)) continue;
    edges.push({src: ttStr(e.src), dst: ttStr(e.dst), conditional: !!e.conditional});
  }
  return {name: name, nodes: nodes, edges: edges};
}

function taskTopInitial(){
  return {
    schema: TASKTOP_SCHEMA, workflows: {}, recentRuns: [],
    run: null, workflowRuns: [], lastEventAt: 0, eventSeq: 0,
  };
}

function taskTopFromDescribe(workflowsOrGraph, runs){
  const state = taskTopInitial();
  let list = workflowsOrGraph;
  if (workflowsOrGraph && !Array.isArray(workflowsOrGraph) && typeof workflowsOrGraph === "object"){
    if (Array.isArray(workflowsOrGraph.workflows)) list = workflowsOrGraph.workflows;
    else if (workflowsOrGraph.name) list = [workflowsOrGraph];
    else list = [];
  }
  if (Array.isArray(list)){
    for (let i = 0; i < list.length; i++){
      const wf = ttNormalizeWorkflow(list[i]);
      if (wf) state.workflows[wf.name] = wf;
    }
  }
  if (Array.isArray(runs)){
    state.recentRuns = runs.slice(0, 8).map(function(r){
      if (!r || typeof r !== "object") return null;
      const o = {workflow: ttStr(r.workflow)};
      if (ttFinite(r.ms) != null) o.ms = ttFinite(r.ms);
      if (ttFinite(r.steps) != null) o.steps = ttFinite(r.steps);
      if (ttFinite(r.at) != null) o.at = ttFinite(r.at);
      return o;
    }).filter(Boolean);
  }
  return state;
}

function ttApplyDescribe(state, ev){
  const next = ttClone(state) || taskTopInitial();
  next.schema = TASKTOP_SCHEMA;
  if (!next.workflows) next.workflows = {};
  let list = ev && ev.workflows;
  if (ev && ev.graph && Array.isArray(ev.graph.workflows)) list = ev.graph.workflows;
  if (ev && ev.graph && Array.isArray(ev.graph.runs)) next.recentRuns = taskTopFromDescribe([], ev.graph.runs).recentRuns;
  if (Array.isArray(list)){
    const map = {};
    for (let i = 0; i < list.length; i++){
      const wf = ttNormalizeWorkflow(list[i]);
      if (wf) map[wf.name] = wf;
    }
    next.workflows = map;
  }
  next.lastEventAt = ttTime(ev) || next.lastEventAt;
  next.eventSeq = (next.eventSeq || 0) + 1;
  return next;
}

// --- turn / workflow helpers ------------------------------------------------
function ttWorkflowFromEvent(state, workflow, ev){
  if (state.workflows && state.workflows[workflow]) return ttClone(state.workflows[workflow]);
  const nodes = [];
  const seen = {};
  if (ev && Array.isArray(ev.nodes)){
    for (let i = 0; i < ev.nodes.length; i++){
      const raw = ev.nodes[i];
      const name = typeof raw === "string" ? raw : (raw && raw.name ? String(raw.name) : "");
      if (!name || name === "START" || name === "END" || seen[name]) continue;
      seen[name] = 1;
      nodes.push({name: name, kind: raw && raw.kind ? String(raw.kind) : "fn"});
    }
  }
  return {name: workflow, nodes: nodes, edges: []};
}

function ttNewWorkflowRun(state, workflow, ev, source){
  const topo = ttWorkflowFromEvent(state, workflow, ev);
  const time = ttTime(ev);
  const run = {
    id: ev && ev.run_id != null && ev.run_id !== "" ? "wfrun:" + String(ev.run_id) : "local:wf:" + workflow + ":" + (state.eventSeq + 1),
    idKind: ev && ev.run_id != null && ev.run_id !== "" ? "workflow" : "local",
    kind: "workflow.run", workflow: workflow, label: workflow || "workflow",
    status: "running", phase: "awaiting", source: source || "graph_stream",
    replay: false, startedAt: time, endedAt: null, durationMs: null,
    error: null, errorSummary: null, lastEventAt: time, openWave: null, nextWave: 0,
    seenSeqs: [], routes: [], selectedTargets: [], topology: topo,
    nodes: [], edges: [], root: null,
  };
  for (let i = 0; i < topo.nodes.length; i++){
    const n = topo.nodes[i];
    run.nodes.push(ttMakeNode({
      id: "wf:" + (workflow || "wf") + ":" + n.name + "#0", kind: "workflow.node",
      label: n.name, name: n.name, visit: 0, wave: null, status: "declared",
      nodeKind: n.kind, workflow: workflow, parentId: run.id, source: run.source,
    }));
  }
  for (let i = 0; i < topo.edges.length; i++){
    const e = topo.edges[i];
    run.edges.push({
      id: "wf-edge:" + workflow + ":" + e.src + ">" + e.dst + (e.conditional ? ":c" : ""),
      src: e.src, dst: e.dst, conditional: !!e.conditional, status: "declared",
      selected: false, notSelected: false,
    });
  }
  ttSyncWorkflowRoot(run);
  state.workflowRuns.push(run);
  if (state.workflowRuns.length > 8) state.workflowRuns = state.workflowRuns.slice(-8);
  return run;
}

function ttSyncWorkflowRoot(run){
  run.root = ttMakeNode({
    id: run.id, kind: "workflow.run", label: run.workflow || run.label || "workflow",
    status: run.status, phase: run.phase, source: run.source, replay: run.replay,
    startedAt: run.startedAt, endedAt: run.endedAt, durationMs: run.durationMs,
    errorSummary: run.errorSummary,
  });
}

function ttFindActiveWorkflowRun(state, workflow, ev){
  const runs = state.workflowRuns || [];
  const rid = ev && ev.run_id != null && ev.run_id !== "" ? "wfrun:" + String(ev.run_id) : "";
  if (rid){
    for (let i = runs.length - 1; i >= 0; i--){
      if (runs[i].id === rid) return runs[i];
    }
  }
  for (let i = runs.length - 1; i >= 0; i--){
    const r = runs[i];
    if (!workflow || r.workflow === workflow){
      if (!TASKTOP_TERMINAL[r.status]) return r;
      if (!workflow) return r;
    }
  }
  return null;
}

function ttEnsureWorkflowRun(state, workflow, ev, source){
  const run = ttFindActiveWorkflowRun(state, workflow, ev);
  if (run) return run;
  return ttNewWorkflowRun(state, workflow || "", ev || {}, source);
}

function ttWfFindNodeIndex(run, name, visit){
  for (let i = 0; i < run.nodes.length; i++){
    const n = run.nodes[i];
    if (n && n.name === name && n.visit === visit) return i;
  }
  return -1;
}

function ttRecordSeq(holder, ev){
  if (!ev || ev.seq == null) return false;
  const seq = ttFinite(ev.seq);
  if (seq == null) return false;
  if (!Array.isArray(holder.seenSeqs)) holder.seenSeqs = [];
  if (holder.seenSeqs.indexOf(seq) >= 0) return true;
  holder.seenSeqs.push(seq);
  if (holder.seenSeqs.length > 512) holder.seenSeqs = holder.seenSeqs.slice(-256);
  return false;
}

function ttEnsureRun(state, ev, source, opts){
  opts = opts || {};
  if (state.run) return state.run;
  const time = ttTime(ev);
  const rid = ev && ev.run_id != null && ev.run_id !== "" ? String(ev.run_id) : "local:turn:" + (state.eventSeq + 1);
  const run = {
    id: rid, idKind: ev && ev.run_id != null && ev.run_id !== "" ? (source === "daemon" ? "daemon" : "run") : "local",
    kind: "run", label: "Run", status: opts.status || "running", phase: opts.phase || "awaiting",
    source: source || (ev && ev.source) || "chat", replay: false,
    startedAt: time || null, endedAt: null, durationMs: null, error: null, errorSummary: null,
    errorKind: null, seenSeqs: [], nodes: [], edges: [],
  };
  state.run = run;
  return run;
}

function ttAdoptRunId(state, ev, source){
  const run = state.run;
  if (!run) return;
  if (ev && ev.run_id != null && ev.run_id !== ""){
    const rid = String(ev.run_id);
    if (run.id !== rid && run.idKind === "local"){
      const old = run.id;
      run.id = rid;
      run.idKind = source === "daemon" ? "daemon" : "run";
      for (let i = 0; i < run.edges.length; i++){
        if (run.edges[i].from === old) run.edges[i].from = rid;
      }
      for (let i = 0; i < run.nodes.length; i++){
        if (run.nodes[i].parentId === old) run.nodes[i].parentId = rid;
      }
    }
  }
}

function ttRunIdMismatch(state, ev){
  if (!ev || ev.run_id == null || ev.run_id === "") return false;
  const run = state.run;
  if (!run) return false;
  const rid = String(ev.run_id);
  return run.idKind !== "local" && run.id !== rid;
}

function ttFindTurnNode(run, id){
  for (let i = 0; i < run.nodes.length; i++){
    if (run.nodes[i].id === id) return run.nodes[i];
  }
  return null;
}

function ttUpsertTurnNode(run, partial, isNewOnly){
  let n = ttFindTurnNode(run, partial.id);
  if (n){
    if (!isNewOnly){
      const updated = ttMakeNode(Object.assign({}, n, partial));
      // preserve caller-supplied fields that were omitted in partial
      const idx = run.nodes.indexOf(n);
      run.nodes[idx] = updated;
      n = updated;
    }
    return n;
  }
  n = ttMakeNode(Object.assign({parentId: run.id}, partial));
  run.nodes.push(n);
  ttAddRunEdge(run, {id: "seq:" + run.id + ":" + n.id, from: run.id, to: n.id, kind: "sequence", order: run.edges.length + 1});
  return n;
}

function ttAddRunEdge(run, edge){
  if (!run || !edge) return null;
  for (let i = 0; i < run.edges.length; i++){
    if (run.edges[i].id === edge.id) return run.edges[i];
  }
  edge.order = edge.order != null ? edge.order : run.edges.length + 1;
  run.edges.push(edge);
  return edge;
}

function ttTurnPhase(run, phase, status){
  if (run){
    if (phase) run.phase = phase;
    if (status) run.status = status;
  }
}
function ttMarkRootError(run, status, errorText, errorKind){
  run.status = status;
  run.phase = status === "error" || status === "stopped" ? "error" : "done";
  run.errorKind = errorKind || (status === "stopped" ? "stopped" : (status === "error" ? "error" : null));
  run.error = errorText || null;
  run.errorSummary = ttSummary(errorText, 240);
}

function ttToolStatus(ev){
  const output = ttStr(ev.output == null ? "" : ev.output);
  const structured = ev.status != null || ev.ok === true || ev.ok === false
    || ev.denied != null || ev.timed_out != null || ev.error != null;
  if (ev.status === "stopped" || ev.status === "cancelled" || ev.status === "interrupted") return "stopped";
  if (ev.status === "error" || ev.status === "denied" || ev.denied === true
      || ev.ok === false || ev.timed_out === true || ev.error) return "error";
  if (ev.status === "ok" || ev.status === "done" || ev.status === "success" || ev.ok === true) return "done";
  if (!structured && output.toLowerCase().startsWith("error")) return "error";
  return "done";
}
function ttToolErrorSummary(ev, status){
  if (status !== "error" && status !== "stopped") return null;
  if (ev.error) return ttSummary(ev.error, 240);
  if (ev.denied === true || ev.status === "denied") return "denied";
  if (ev.timed_out === true) return "timed out";
  if (status === "stopped") return "stopped";
  return ev.status ? ttSummary(ev.status, 240) : "error";
}

function ttFindRunningTool(run, name, iteration){
  for (let i = run.nodes.length - 1; i >= 0; i--){
    const n = run.nodes[i];
    if (!n || n.kind !== "tool" || n.status !== "running") continue;
    if (name && n.name !== name) continue;
    if (iteration != null && n.iteration != null && n.iteration !== iteration) continue;
    return n;
  }
  return null;
}

function ttHandleTurnEvent(state, ev, kind, source){
  // terminal guard for late turn events
  let continuation = false;
  if (state.run && TASKTOP_TERMINAL[state.run.status] && kind !== "turn_start" && kind !== "run_start" && kind !== "begin"){
    const sameRun = ev.run_id != null && ev.run_id !== "" && String(ev.run_id) === state.run.id;
    const later = ttTime(ev) > (state.run.endedAt || 0);
    if (state.run.status === "done" && sameRun && later && (kind === "tool_start" || kind === "tool")){
      continuation = true;
    } else {
      return state;
    }
  }
  if (ttRunIdMismatch(state, ev)) return state;
  if (state.run && (source === "daemon" || ev.run_id != null) && ev.seq != null){
    const seq = ttFinite(ev.seq);
    if (seq != null && Array.isArray(state.run.seenSeqs) && state.run.seenSeqs.indexOf(seq) >= 0) return state;
  }
  const next = ttClone(state);
  const time = ttTime(ev);

  if (kind === "turn_start" || kind === "run_start" || kind === "begin"){
    const rid = ev.run_id != null && ev.run_id !== "" ? String(ev.run_id) : "local:turn:" + ((next.eventSeq || 0) + 1);
    next.run = {
      id: rid, idKind: ev.run_id != null && ev.run_id !== "" ? (source === "daemon" ? "daemon" : "run") : "local",
      kind: "run", label: "Run", status: "running",
      phase: ev.phase || (ev.run_id ? "awaiting" : "submitting"), source: source || "chat", replay: false,
      startedAt: time || null, endedAt: null, durationMs: null, error: null, errorSummary: null,
      errorKind: null, seenSeqs: [], nodes: [], edges: [],
    };
    if (ev.seq != null) ttRecordSeq(next.run, ev);
    next.lastEventAt = time || next.lastEventAt;
    next.eventSeq = (next.eventSeq || 0) + 1;
    return next;
  }

  let run = ttEnsureRun(next, ev, source, {phase: kind === "text" ? "streaming" : "awaiting"});
  ttAdoptRunId(next, ev, source);
  if (ev.seq != null) ttRecordSeq(run, ev);

  if (kind === "llm_start"){
    const iteration = ttInt(ev.iteration, (function(){
      let mx = 0;
      for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].kind === "llm" && run.nodes[i].iteration != null) mx = Math.max(mx, run.nodes[i].iteration);
      return mx + 1;
    })());
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    const model = ttStr(ev.model);
    const ctx = ttReadContext(ev.context);
    const label = model || ("LLM #" + iteration);
    const existing = ttFindTurnNode(run, "llm:" + iteration);
    const node = ttUpsertTurnNode(run, {
      id: "llm:" + iteration, kind: "llm", label: label, name: "llm",
      status: "running", iteration: iteration, callId: callId, model: model,
      provisional: true, context: ttMergeContext(existing && existing.context, ctx),
      startedAt: time || (existing && existing.startedAt) || null,
      endedAt: null, durationMs: null, ttftMs: null, usage: null, errorSummary: null,
      parentId: run.id, source: source || run.source,
    });
    ttTurnPhase(run, "reasoning", "running");
  } else if (kind === "llm"){
    const iteration = ttInt(ev.iteration, (function(){
      let mx = 0;
      for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].kind === "llm" && run.nodes[i].iteration != null) mx = Math.max(mx, run.nodes[i].iteration);
      return mx + 1;
    })());
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    let existing = ttFindTurnNode(run, "llm:" + iteration);
    if (!existing && callId){
      for (let i = 0; i < run.nodes.length; i++){
        if (run.nodes[i].kind === "llm" && run.nodes[i].callId === callId){ existing = run.nodes[i]; break; }
      }
    }
    const model = ttStr(ev.model) || (existing && existing.model) || "";
    const ctx = ttReadContext(ev.context);
    const usage = ttReadUsage(ev.usage);
    const duration = ttFinite(ev.duration_ms);
    const ttft = ttFinite(ev.ttft_ms);
    const stopReason = ttStr(ev.stop_reason || (ev.final_answer ? "final" : ""));
    const status = ev.error ? "error" : "done";
    const node = ttUpsertTurnNode(run, {
      id: existing ? existing.id : "llm:" + iteration, kind: "llm", label: model || ("LLM #" + iteration),
      name: "llm", status: status, iteration: iteration, callId: callId || (existing && existing.callId) || "",
      model: model, provisional: false, context: ttMergeContext(existing && existing.context, ctx),
      startedAt: (existing && existing.startedAt) || null, endedAt: time || null,
      durationMs: duration, ttftMs: ttft, usage: usage, errorSummary: ev.error ? ttSummary(ev.error) : null,
      stopReason: stopReason, parentId: run.id, source: source || run.source,
    });
    ttTurnPhase(run, "awaiting", "running");
  } else if (kind === "tool_start"){
    const iteration = ttInt(ev.iteration, 0) || 0;
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    const name = ttStr(ev.tool);
    const existing = callId ? ttFindTurnNode(run, "tool:" + callId) : ttFindRunningTool(run, name, iteration);
    ttUpsertTurnNode(run, {
      id: existing ? existing.id : (callId ? "tool:" + callId : "tool:" + iteration + ":" + (next.eventSeq + 1)),
      kind: "tool", label: name || "tool", name: name, status: "running",
      iteration: iteration, callId: callId, startedAt: time || (existing && existing.startedAt) || null,
      endedAt: null, durationMs: null, errorSummary: null,
      parentId: run.id, source: source || run.source,
      derivedId: !callId ? true : undefined,
    });
    ttTurnPhase(run, "acting", "running");
  } else if (kind === "text"){
    ttTurnPhase(run, "streaming", "running");
  } else if (kind === "tool"){
    const iteration = ttInt(ev.iteration, 0) || 0;
    const callId = ev.call_id != null ? String(ev.call_id) : "";
    const name = ttStr(ev.tool);
    let existing = callId ? ttFindTurnNode(run, "tool:" + callId) : ttFindRunningTool(run, name, iteration);
    const status = ttToolStatus(ev);
    const err = ttToolErrorSummary(ev, status);
    const duration = ttFinite(ev.duration_ms);
    const workspace = ttStr(ev.workspace_rel || ev.workspaceRel);
    ttUpsertTurnNode(run, {
      id: existing ? existing.id : (callId ? "tool:" + callId : "tool:" + iteration + ":" + (next.eventSeq + 1)),
      kind: "tool", label: name || (existing && existing.label) || "tool", name: name || (existing && existing.name) || "",
      status: status, iteration: iteration, callId: callId || (existing && existing.callId) || "",
      startedAt: (existing && existing.startedAt) || null, endedAt: time || null,
      durationMs: duration, errorSummary: err, workspaceRel: workspace || (existing && existing.workspaceRel),
      parentId: run.id, source: source || run.source,
      derivedId: !callId && !existing ? true : (existing && existing.derivedId) || undefined,
    });
    ttTurnPhase(run, status === "error" || status === "stopped" ? "error" : "awaiting", "running");
  } else if (kind === "done"){
    const stopped = ev.stopped === true || ev.errorKind === "stopped" || ev.status === "stopped"
      || ev.status === "cancelled" || ev.status === "interrupted" || ttIsStoppedText(ev.error);
    const errText = ev.error != null && ev.error !== "" ? String(ev.error) : (stopped ? "stopped" : "");
    const status = stopped ? "stopped" : (errText ? "error" : "done");
    ttMarkRootError(run, status, status === "done" ? null : errText, stopped ? "stopped" : (status === "error" ? "error" : null));
    run.endedAt = time || null;
    run.durationMs = ttFinite(ev.latency_ms);
    run.errorKind = status === "done" ? null : run.errorKind;
    for (let i = 0; i < run.nodes.length; i++){
      const n = run.nodes[i];
      if (n.status === "running"){
        n.status = stopped ? "stopped" : (status === "error" ? "unknown" : "unknown");
        if (status === "error") n.errorSummary = n.errorSummary || "run ended before node completion";
      }
    }
  } else if (kind === "run_cancelled" || kind === "run_interrupted"){
    ttMarkRootError(run, "stopped", ev.error || (kind === "run_interrupted" ? "interrupted" : "cancelled"), "stopped");
    run.endedAt = time || null;
    for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].status === "running") run.nodes[i].status = "stopped";
  } else if (kind === "run_error" || kind === "error"){
    ttMarkRootError(run, "error", ev.error || "run_error", "error");
    run.endedAt = time || null;
    for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].status === "running") run.nodes[i].status = "unknown";
  } else if (kind === "subagent_start" || kind === "subagent_end"){
    const parentCall = ev.parent_call_id != null ? String(ev.parent_call_id) : "";
    if (!parentCall) return state;
    let parent = null;
    for (let i = 0; i < run.nodes.length; i++){
      const n = run.nodes[i];
      if (n.kind === "tool" && n.callId === parentCall){ parent = n; break; }
    }
    if (!parent || parent.name !== "delegate_task") return state;
    const agent = ttStr(ev.agent || "pi");
    const subId = "sub:" + parentCall;
    let sub = ttFindTurnNode(run, subId);
    if (kind === "subagent_start"){
      const created = ttUpsertTurnNode(run, {
        id: subId, kind: "subagent", label: agent, name: agent, agent: agent,
        parentId: parent.id, parentCallId: parentCall, status: "running",
        model: ttStr(ev.model), workspaceRel: ttStr(ev.workspace_rel || ev.workspaceRel || ev.slug),
        startedAt: time || (sub && sub.startedAt) || null, endedAt: null,
        durationMs: null, errorSummary: null, source: source || run.source,
      });
      ttAddRunEdge(run, {id: "spawn:" + parent.id + ":" + created.id, from: parent.id, to: created.id, kind: "spawn"});
      ttTurnPhase(run, "acting", "running");
    } else {
      const st = ev.status === "error" || ev.error ? "error"
        : ((ev.status === "stopped" || ev.status === "cancelled" || ev.status === "interrupted") ? "stopped" : "done");
      const created = ttUpsertTurnNode(run, {
        id: subId, kind: "subagent", label: agent || (sub && sub.label) || "pi",
        name: agent || (sub && sub.name) || "pi", agent: agent || (sub && sub.agent) || "pi",
        parentId: parent.id, parentCallId: parentCall, status: st,
        model: ttStr(ev.model) || (sub && sub.model) || "",
        workspaceRel: ttStr(ev.workspace_rel || ev.workspaceRel) || (sub && sub.workspaceRel) || "",
        startedAt: (sub && sub.startedAt) || null, endedAt: time || null,
        durationMs: ttFinite(ev.duration_ms), errorSummary: ev.error ? ttSummary(ev.error) : null,
        source: source || run.source,
      });
      ttAddRunEdge(run, {id: "spawn:" + parent.id + ":" + created.id, from: parent.id, to: created.id, kind: "spawn"});
    }
  } else {
    return state;
  }
  if (continuation){
    // A persisted tail item observed after the terminal root keeps the root
    // settled while the observed node itself remains in the model.
    run.status = state.run.status;
    run.phase = state.run.phase;
    run.endedAt = state.run.endedAt;
    run.durationMs = state.run.durationMs;
    run.error = state.run.error;
    run.errorSummary = state.run.errorSummary;
    run.errorKind = state.run.errorKind;
  }
  next.lastEventAt = time || next.lastEventAt;
  next.eventSeq = (next.eventSeq || 0) + 1;
  return next;
}

// --- workflow graph reducer -------------------------------------------------
function ttWfNodeById(run, id){
  for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].id === id) return run.nodes[i];
  return null;
}
function ttWfNodeUpsert(run, partial, replaceVisitZero){
  let idx = -1;
  for (let i = 0; i < run.nodes.length; i++){
    const n = run.nodes[i];
    if (n.id === partial.id){ idx = i; break; }
  }
  if (idx < 0 && replaceVisitZero && partial.name && partial.visit !== 0){
    const zero = ttWfFindNodeIndex(run, partial.name, 0);
    if (zero >= 0) idx = zero;
  }
  if (idx >= 0){
    const prev = run.nodes[idx];
    const merged = ttMakeNode(Object.assign({}, prev, partial));
    // omitted optional fields in partial should not erase useful existing ones
    if (merged.iteration == null && prev.iteration != null) merged.iteration = prev.iteration;
    run.nodes[idx] = merged;
    return merged;
  }
  const n = ttMakeNode(partial);
  run.nodes.push(n);
  return n;
}

function ttHandleGraphEvent(state, ev, kind, source){
  const workflow = ttStr(ev.workflow);
  if (!workflow && kind !== "graph_start") return state;
  if (kind !== "graph_start"){
    const existing = ttFindActiveWorkflowRun(state, workflow, ev);
    if (ev.seq != null && existing){
      const seq = ttFinite(ev.seq);
      if (seq != null && Array.isArray(existing.seenSeqs) && existing.seenSeqs.indexOf(seq) >= 0) return state;
    }
  }
  const next = ttClone(state);
  const time = ttTime(ev);
  let run;
  if (kind === "graph_start"){
    run = ttNewWorkflowRun(next, workflow, ev, source || "graph_stream");
    if (ev.seq != null) ttRecordSeq(run, ev);
    run.startedAt = time || null;
    ttSyncWorkflowRoot(run);
    next.lastEventAt = time || next.lastEventAt;
    next.eventSeq = (next.eventSeq || 0) + 1;
    return next;
  }
  run = ttEnsureWorkflowRun(next, workflow, ev, source || "graph_stream");
  if (ev.seq != null) ttRecordSeq(run, ev);

  if (kind === "node_start"){
    const name = ttStr(ev.node);
    if (!name) return state;
    let visit = ttInt(ev.visit, 1);
    if (visit == null || visit < 1) visit = 1;
    let wave = ttFinite(ev.wave);
    if (wave == null){
      if (run.openWave != null) wave = run.openWave;
      else { wave = run.nextWave || 0; run.openWave = wave; }
      run.nextWave = Math.max(run.nextWave || 0, wave + 1);
    } else {
      run.openWave = wave;
      run.nextWave = Math.max(run.nextWave || 0, wave + 1);
    }
    const node = ttWfNodeUpsert(run, {
      id: "wf:" + workflow + ":" + name + "#" + visit, kind: "workflow.node", label: name,
      name: name, visit: visit, wave: wave, status: "running", workflow: workflow,
      startedAt: time || null, endedAt: null, durationMs: null, ttftMs: null,
      usage: null, errorSummary: null, parentId: run.id, source: source || run.source,
      nodeKind: run.topology && run.topology.nodes ? (function(){
        for (let i = 0; i < run.topology.nodes.length; i++) if (run.topology.nodes[i].name === name) return run.topology.nodes[i].kind;
        return "";
      })() : "",
    }, true);
    run.status = "running";
    run.phase = "reasoning";
    run.errorSummary = null;
  } else if (kind === "node_end"){
    const name = ttStr(ev.node);
    if (!name) return state;
    let visit = ttInt(ev.visit, null);
    if (visit == null){
      let mx = 0;
      for (let i = 0; i < run.nodes.length; i++) if (run.nodes[i].name === name && run.nodes[i].visit > mx) mx = run.nodes[i].visit;
      visit = mx || 1;
    }
    const status = ev.error ? "error" : "done";
    const duration = ttFinite(ev.ms);
    ttWfNodeUpsert(run, {
      id: "wf:" + workflow + ":" + name + "#" + visit, kind: "workflow.node", label: name,
      name: name, visit: visit, wave: ttFinite(ev.wave), status: status, workflow: workflow,
      endedAt: time || null, durationMs: duration, errorSummary: ev.error ? ttSummary(ev.error) : null,
      parentId: run.id, source: source || run.source,
    }, true);
    run.openWave = null;
    run.status = "running";
    run.phase = "awaiting";
  } else if (kind === "route"){
    const router = ttStr(ev.router);
    const target = ttStr(ev.target);
    const reason = ttStr(ev.reason);
    run.routes.push({router: router, target: target, reason: reason});
    if (target) run.selectedTargets.push(target);
    for (let i = 0; i < run.edges.length; i++){
      const e = run.edges[i];
      if (!e.conditional || (router && e.src !== router)) continue;
      if (e.dst === target){
        e.status = "selected"; e.selected = true; e.notSelected = false;
      } else {
        e.status = "not_selected"; e.selected = false; e.notSelected = true;
        for (let j = 0; j < run.nodes.length; j++){
          const n = run.nodes[j];
          if (n.name === e.dst && (n.status === "declared" || n.status === "not_selected")){
            n.status = "not_selected";
          }
        }
      }
    }
    run.status = "running";
    run.phase = "reasoning";
  } else if (kind === "graph_end"){
    run.status = ev.error ? "error" : "done";
    run.phase = ev.error ? "error" : "done";
    run.error = ev.error ? String(ev.error) : null;
    run.errorSummary = ev.error ? ttSummary(ev.error) : null;
    run.durationMs = ttFinite(ev.ms);
    run.endedAt = time || null;
    run.openWave = null;
    for (let i = 0; i < run.nodes.length; i++){
      const n = run.nodes[i];
      if (n.status === "declared") n.status = "not_reached";
      else if (n.status === "running") n.status = "unknown";
    }
    ttSyncWorkflowRoot(run);
  } else {
    return state;
  }
  ttSyncWorkflowRoot(run);
  next.lastEventAt = time || next.lastEventAt;
  next.eventSeq = (next.eventSeq || 0) + 1;
  return next;
}

function taskTopReduce(state, ev, source){
  if (!state || state.schema !== TASKTOP_SCHEMA){
    state = taskTopInitial();
  }
  if (!ev || typeof ev !== "object") return state;
  const kind = String(ev.kind || ev.type || "");
  if (!kind) return state;
  const src = source || ev.source || "";
  if (kind === "describe" || kind === "workflows"){
    return ttApplyDescribe(state, ev);
  }
  if (kind === "reset"){
    const next = ttClone(state) || taskTopInitial();
    next.run = null; next.workflowRuns = []; next.eventSeq = (next.eventSeq || 0) + 1;
    return next;
  }
  if (kind === "graph_start" || kind === "node_start" || kind === "node_end" || kind === "route" || kind === "graph_end"){
    if (kind === "route" && !ev.router && src !== "graph_stream") return state;
    return ttHandleGraphEvent(state, ev, kind, src || "graph_stream");
  }
  const turnKinds = {
    turn_start: 1, run_start: 1, begin: 1, llm_start: 1, llm: 1, tool_start: 1, tool: 1,
    text: 1, done: 1, run_error: 1, error: 1, run_cancelled: 1, run_interrupted: 1,
    subagent_start: 1, subagent_end: 1, run_id: 1,
  };
  if (!turnKinds[kind]) return state;
  if (kind === "run_id"){
    if (!state.run || ev.run_id == null || ev.run_id === "") return state;
    const next = ttClone(state);
    ttAdoptRunId(next, {run_id: ev.run_id}, src === "daemon" || (ev.gateway === "daemon") ? "daemon" : "run");
    next.eventSeq = (next.eventSeq || 0) + 1;
    return next;
  }
  // High-frequency text deltas after streaming is already shown: no clone of
  // the node graph and an unchanged signature, so callers skip DOM work.
  if (kind === "text" && state.run && state.run.status === "running" && state.run.phase === "streaming"){
    if (ttRunIdMismatch(state, ev)) return state;
    const t = ttTime(ev);
    const copy = Object.assign({}, state, {lastEventAt: t || state.lastEventAt, eventSeq: (state.eventSeq || 0) + 1});
    return copy;
  }
  return ttHandleTurnEvent(state, ev, kind, src || "chat");
}

// --- fold settled branches --------------------------------------------------
function ttAllTerminal(nodes){
  if (!nodes.length) return false;
  for (let i = 0; i < nodes.length; i++){
    if (!TASKTOP_TERMINAL[nodes[i].status]) return false;
  }
  return true;
}
function ttFoldGroupStatus(nodes){
  let anyError = false, anyStopped = false;
  for (let i = 0; i < nodes.length; i++){
    if (nodes[i].status === "error") anyError = true;
    else if (nodes[i].status === "stopped") anyStopped = true;
  }
  return anyError ? "error" : (anyStopped ? "stopped" : "done");
}
function ttMakeFoldNode(parentId, members, status){
  return ttMakeNode({
    id: "fold:" + parentId + ":done", kind: "fold",
    label: members.length + " steps", status: status || ttFoldGroupStatus(members),
    parentId: parentId, memberIds: members.map(function(n){ return n.id; }),
    count: members.length, iteration: null, visit: null, wave: null,
    startedAt: null, endedAt: null, durationMs: null, ttftMs: null, usage: null,
    errorSummary: null,
  });
}

function taskTopFoldSettled(modelOrState){
  const st = ttClone(ttAsState(modelOrState));
  if (!st) return st;
  function foldContainer(container, parentId, isRoot){
    if (!container || !Array.isArray(container.nodes)) return false;
    if (isRoot){
      if (!TASKTOP_TERMINAL[container.status]) return false;
      if (!container.nodes.length || !ttAllTerminal(container.nodes)) return false;
      const members = container.nodes.slice();
      const fold = ttMakeFoldNode(parentId, members, ttFoldGroupStatus(members));
      container.nodes = [fold];
      container.edges = [{id: "fold-edge:" + parentId, from: parentId, to: fold.id, kind: "sequence", order: 1}];
      return true;
    }
    // fold settled children under completed tool/other parents
    let changedAny = false;
    const parents = {};
    for (let i = 0; i < container.nodes.length; i++){
      const n = container.nodes[i];
      if (n.parentId && n.parentId !== parentId) parents[n.parentId] = true;
    }
    for (const pid in parents){
      if (!Object.prototype.hasOwnProperty.call(parents, pid)) continue;
      const parentNode = container.nodes.filter(function(n){ return n.id === pid; })[0];
      if (!parentNode || !TASKTOP_TERMINAL[parentNode.status]) continue;
      const kids = container.nodes.filter(function(n){ return n.parentId === pid && n.kind !== "fold"; });
      if (!kids.length || !ttAllTerminal(kids)) continue;
      const fold = ttMakeFoldNode(pid, kids, ttFoldGroupStatus(kids));
      const kidIds = {};
      kids.forEach(function(k){ kidIds[k.id] = 1; });
      const out = [];
      let inserted = false;
      for (let i = 0; i < container.nodes.length; i++){
        const n = container.nodes[i];
        if (kidIds[n.id]){
          if (!inserted){ out.push(fold); inserted = true; }
        } else out.push(n);
      }
      container.nodes = out;
      container.edges = (container.edges || []).filter(function(e){
        if (!e) return false;
        if (e.kind === "spawn" && e.from === pid) return false;
        return !(kidIds[e.to]);
      });
      container.edges.push({id: "fold-edge:" + pid, from: pid, to: fold.id, kind: "sequence", order: (container.edges || []).length + 1});
      changedAny = true;
    }
    return changedAny;
  }
  if (st.run) foldContainer(st.run, st.run.id, true);
  for (let i = 0; i < (st.workflowRuns || []).length; i++){
    const wr = st.workflowRuns[i];
    if (!TASKTOP_TERMINAL[wr.status]) continue;
    if (!wr.nodes || !wr.nodes.length || !ttAllTerminal(wr.nodes)) continue;
    const members = wr.nodes.slice();
    const fold = ttMakeFoldNode(wr.id, members, ttFoldGroupStatus(members));
    wr.nodes = [fold];
    wr.edges = [];
    // keep topology for reference; rendered topology edges resolve only present nodes
  }
  return st;
}

function taskTopNodes(modelOrState){
  const st = ttAsState(modelOrState);
  const out = [];
  if (st.run) out.push(st.run);
  if (st.run && Array.isArray(st.run.nodes)) for (let i = 0; i < st.run.nodes.length; i++) out.push(st.run.nodes[i]);
  for (let i = 0; i < (st.workflowRuns || []).length; i++){
    const wr = st.workflowRuns[i];
    if (wr.root) out.push(wr.root);
    if (Array.isArray(wr.nodes)) for (let j = 0; j < wr.nodes.length; j++) out.push(wr.nodes[j]);
  }
  return out;
}
function taskTopEdges(modelOrState){
  const st = ttAsState(modelOrState);
  const out = [];
  if (st.run && Array.isArray(st.run.edges)) for (let i = 0; i < st.run.edges.length; i++) out.push(st.run.edges[i]);
  for (let i = 0; i < (st.workflowRuns || []).length; i++){
    const wr = st.workflowRuns[i];
    if (Array.isArray(wr.edges)) for (let j = 0; j < wr.edges.length; j++) out.push(wr.edges[j]);
  }
  return out;
}

// --- signatures -------------------------------------------------------------
function ttCanonNode(n){
  if (!n) return null;
  const o = {};
  const keys = Object.keys(n).filter(function(k){
    return k !== "seenSeqs" && k !== "x" && k !== "y" && k !== "w" && k !== "h" && k !== "box";
  }).sort();
  for (let i = 0; i < keys.length; i++){
    const k = keys[i];
    if (k === "lastEventAt" || k === "eventSeq") continue;
    o[k] = n[k];
  }
  return o;
}
function ttCanonRun(run){
  if (!run) return null;
  const o = {};
  const keys = Object.keys(run).filter(function(k){
    return k !== "seenSeqs" && k !== "lastEventAt" && k !== "nodes" && k !== "edges";
  }).sort();
  for (let i = 0; i < keys.length; i++) o[keys[i]] = run[keys[i]];
  o.nodes = (run.nodes || []).map(ttCanonNode);
  o.edges = (run.edges || []).slice().sort(function(a, b){ return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0); });
  return o;
}
function ttCanonWfRun(wr){
  if (!wr) return null;
  const o = {};
  const keys = Object.keys(wr).filter(function(k){
    return k !== "seenSeqs" && k !== "lastEventAt" && k !== "nodes" && k !== "edges" && k !== "openWave" && k !== "nextWave" && k !== "root";
  }).sort();
  for (let i = 0; i < keys.length; i++) o[keys[i]] = wr[keys[i]];
  o.nodes = (wr.nodes || []).map(ttCanonNode);
  o.edges = (wr.edges || []).slice().sort(function(a, b){ return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0); });
  return o;
}
function taskTopSignature(modelOrState){
  const st = ttAsState(modelOrState);
  const canon = {
    schema: st.schema,
    workflows: st.workflows || {},
    recentRuns: st.recentRuns || [],
    run: ttCanonRun(st.run),
    workflowRuns: (st.workflowRuns || []).map(ttCanonWfRun),
  };
  return ttStable(canon);
}

// --- layout -----------------------------------------------------------------
function bandColsFor(containerWidth){
  const width = ttFinite(containerWidth);
  const w = width != null && width > 0 ? width : 360;
  if (w < 220) return 1;
  const usable = w / TASKTOP_GEOM.FIT_MIN_SCALE - TASKTOP_GEOM.PAD * 2;
  let cols = Math.floor((usable + TASKTOP_GEOM.GAP_X) / (TASKTOP_GEOM.NODE_W + TASKTOP_GEOM.GAP_X));
  if (!Number.isFinite(cols)) cols = 1;
  return ttClamp(cols, 1, 4);
}

function ttNodeSubtext(node){
  if (!node) return "";
  if (node.kind === "llm"){
    if (node.status === "running" && node.provisional) return node.model || "in flight";
    const bits = [];
    if (node.durationMs != null) bits.push(node.durationMs + "ms");
    if (node.ttftMs != null) bits.push("ttft " + node.ttftMs + "ms");
    if (node.usage && node.usage.in != null) bits.push(node.usage.in + " in");
    if (node.errorSummary) bits.push(node.errorSummary);
    if (bits.length) return bits.join(" · ");
    return node.model || "";
  }
  if (node.kind === "tool"){
    if (node.status === "running") return "in flight";
    const bits = [];
    if (node.durationMs != null) bits.push(node.durationMs + "ms");
    if (node.errorSummary) bits.push(node.errorSummary);
    if (node.workspaceRel) bits.push(node.workspaceRel);
    return bits.join(" · ");
  }
  if (node.kind === "workflow.node"){
    if (node.errorSummary) return node.errorSummary;
    if (node.durationMs != null) return node.durationMs + "ms";
    if (node.wave != null) return "wave " + node.wave;
    return "";
  }
  if (node.kind === "subagent"){
    const bits = [];
    if (node.durationMs != null) bits.push(node.durationMs + "ms");
    if (node.errorSummary) bits.push(node.errorSummary);
    if (node.workspaceRel) bits.push(node.workspaceRel);
    return bits.join(" · ") || node.model || "";
  }
  if (node.kind === "run" || node.kind === "workflow.run"){
    if (node.errorSummary) return node.errorSummary;
    if (node.durationMs != null) return node.durationMs + "ms";
    if (node.phase) return node.phase;
    return "";
  }
  return "";
}
function ttNodeHeight(node){
  return TASKTOP_GEOM.NODE_BASE_H + (ttNodeSubtext(node) ? TASKTOP_GEOM.NODE_SUB_H : 0);
}

function taskTopEdgeGeom(fromBox, toBox){
  const f = fromBox || {x: 0, y: 0, w: 0, h: 0};
  const t = toBox || {x: 0, y: 0, w: 0, h: 0};
  const x1 = (ttFinite(f.x) || 0) + (ttFinite(f.w) || 0) / 2;
  const y1 = (ttFinite(f.y) || 0) + (ttFinite(f.h) || 0);
  const x2 = (ttFinite(t.x) || 0) + (ttFinite(t.w) || 0) / 2;
  const y2 = ttFinite(t.y) || 0;
  const stub = Math.min(8, Math.max(0, y2 - y1) / 3);
  return {x1: x1, y1: y1, x2: x2, y2: y2, stub: stub};
}
function ttFmt(n){
  const v = Math.round(n * 100) / 100;
  return String(Object.is(v, -0) ? 0 : v);
}
function taskTopEdgePath(fromBox, toBox){
  const g = taskTopEdgeGeom(fromBox, toBox);
  return "M" + ttFmt(g.x1) + " " + ttFmt(g.y1)
    + " C" + ttFmt(g.x1) + " " + ttFmt(g.y1 + g.stub)
    + " " + ttFmt(g.x2) + " " + ttFmt(g.y2 - g.stub)
    + " " + ttFmt(g.x2) + " " + ttFmt(g.y2);
}

function ttLayoutTurnGroup(state, maxCols){
  const run = state.run;
  if (!run) return null;
  const nodesOut = {};
  const bands = [];
  const rootNode = ttMakeNode(run);
  const rootH = ttNodeHeight(rootNode);
  const rootBox = {x: -TASKTOP_GEOM.NODE_W / 2, y: 0, w: TASKTOP_GEOM.NODE_W, h: rootH};
  const boxes = {};
  const nodeMap = {};
  boxes[rootNode.id] = rootBox;
  nodeMap[rootNode.id] = rootNode;

  // Subagents and folded branches hang under their parent; all other observed
  // steps hang from the run root in arrival order.
  const top = [];
  const childMap = {};
  for (let i = 0; i < run.nodes.length; i++){
    const n = run.nodes[i];
    if (n.parentId && n.parentId !== run.id){
      if (!childMap[n.parentId]) childMap[n.parentId] = [];
      childMap[n.parentId].push(n);
    } else top.push(n);
  }
  const nodeById = {};
  for (let i = 0; i < run.nodes.length; i++) nodeById[run.nodes[i].id] = run.nodes[i];

  // Bottom-up subtree sizes using an explicit stack (no recursion).
  const W = {}, H = {}, post = [];
  const stack = [];
  for (let i = top.length - 1; i >= 0; i--) stack.push({id: top[i].id, expanded: false});
  while (stack.length){
    const f = stack.pop();
    const kids = childMap[f.id] || [];
    if (!f.expanded){
      stack.push({id: f.id, expanded: true});
      for (let i = kids.length - 1; i >= 0; i--) stack.push({id: kids[i].id, expanded: false});
    } else post.push(f.id);
  }
  for (let i = 0; i < post.length; i++){
    const id = post[i];
    const node = nodeById[id];
    const nh = node ? ttNodeHeight(node) : TASKTOP_GEOM.NODE_BASE_H;
    const kids = childMap[id] || [];
    let maxRowW = 0, totalChildH = 0;
    for (let r = 0; r < kids.length; r += maxCols){
      let rw = 0, rh = 0;
      for (let c = r; c < Math.min(r + maxCols, kids.length); c++){
        const cid = kids[c].id;
        rw += (W[cid] != null ? W[cid] : TASKTOP_GEOM.NODE_W) + (c > r ? TASKTOP_GEOM.GAP_X : 0);
        rh = Math.max(rh, H[cid] != null ? H[cid] : TASKTOP_GEOM.NODE_BASE_H);
      }
      maxRowW = Math.max(maxRowW, rw);
      totalChildH += rh + (r > 0 ? TASKTOP_GEOM.GAP_Y : 0);
    }
    W[id] = Math.max(TASKTOP_GEOM.NODE_W, maxRowW);
    H[id] = nh + (kids.length ? TASKTOP_GEOM.GAP_Y + totalChildH : 0);
  }

  // Sibling steps band by maxCols; each slot reserves its whole subtree width.
  let cursor = rootH + TASKTOP_GEOM.GAP_Y;
  for (let start = 0; start < top.length; start += maxCols){
    const row = top.slice(start, start + maxCols);
    let rowW = 0, rowH = 0;
    for (let c = 0; c < row.length; c++){
      const cid = row[c].id;
      rowW += (W[cid] != null ? W[cid] : TASKTOP_GEOM.NODE_W) + (c ? TASKTOP_GEOM.GAP_X : 0);
      rowH = Math.max(rowH, H[cid] != null ? H[cid] : TASKTOP_GEOM.NODE_BASE_H);
    }
    let sx = -rowW / 2;
    const rowTop = cursor;
    bands.push({kind: "step-row", y: rowTop, height: rowH, nodeIds: row.map(function(n){ return n.id; })});
    for (let c = 0; c < row.length; c++){
      const cid = row[c].id;
      const cw = W[cid] != null ? W[cid] : TASKTOP_GEOM.NODE_W;
      const placeStack = [{id: cid, centerX: sx + cw / 2, y: rowTop}];
      while (placeStack.length){
        const item = placeStack.pop();
        const id = item.id;
        const node = nodeById[id];
        if (!node) continue;
        const nh = ttNodeHeight(node);
        boxes[id] = {x: item.centerX - TASKTOP_GEOM.NODE_W / 2, y: item.y, w: TASKTOP_GEOM.NODE_W, h: nh};
        nodeMap[id] = node;
        const kids = childMap[id] || [];
        let rowY = item.y + nh + TASKTOP_GEOM.GAP_Y;
        for (let r = 0; r < kids.length; r += maxCols){
          const kidRow = kids.slice(r, r + maxCols);
          let krw = 0, krh = 0;
          for (let j = 0; j < kidRow.length; j++){
            const kid = kidRow[j].id;
            krw += (W[kid] != null ? W[kid] : TASKTOP_GEOM.NODE_W) + (j ? TASKTOP_GEOM.GAP_X : 0);
            krh = Math.max(krh, H[kid] != null ? H[kid] : TASKTOP_GEOM.NODE_BASE_H);
          }
          let ksx = item.centerX - krw / 2;
          for (let j = 0; j < kidRow.length; j++){
            const kid = kidRow[j].id;
            const kw = W[kid] != null ? W[kid] : TASKTOP_GEOM.NODE_W;
            placeStack.push({id: kid, centerX: ksx + kw / 2, y: rowY});
            ksx += kw + TASKTOP_GEOM.GAP_X;
          }
          rowY += krh + TASKTOP_GEOM.GAP_Y;
        }
      }
      sx += cw + TASKTOP_GEOM.GAP_X;
    }
    cursor += rowH + TASKTOP_GEOM.GAP_Y;
  }
  // Include any node not reached above (defensive; e.g. orphan subagent)
  for (let i = 0; i < run.nodes.length; i++){
    const n = run.nodes[i];
    if (!boxes[n.id]){
      boxes[n.id] = {x: -TASKTOP_GEOM.NODE_W / 2, y: cursor, w: TASKTOP_GEOM.NODE_W, h: ttNodeHeight(n)};
      nodeMap[n.id] = n;
      cursor += ttNodeHeight(n) + TASKTOP_GEOM.GAP_Y;
    }
  }
  // Edges: sequence from root to top-level nodes plus declared run edges and spawns.
  const edgeList = [];
  const seenEdges = {};
  function pushEdge(edge){
    if (!edge || !edge.from || !edge.to) return;
    if (!boxes[edge.from] || !boxes[edge.to]) return;
    const key = edge.from + ">" + edge.to + ">" + edge.kind;
    if (seenEdges[key]) return;
    seenEdges[key] = 1;
    const g = taskTopEdgeGeom(boxes[edge.from], boxes[edge.to]);
    edgeList.push({
      id: edge.id || key, from: edge.from, to: edge.to, kind: edge.kind || "sequence",
      conditional: !!edge.conditional, status: edge.status || "declared",
      selected: !!edge.selected, notSelected: !!edge.notSelected, order: edge.order || edgeList.length + 1,
      x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, stub: g.stub,
      d: taskTopEdgePath(boxes[edge.from], boxes[edge.to]),
    });
  }
  if (run.edges && run.edges.length){
    for (let i = 0; i < run.edges.length; i++) pushEdge(run.edges[i]);
  } else {
    for (let i = 0; i < top.length; i++){
      pushEdge({id: "seq:" + run.id + ":" + top[i].id, from: run.id, to: top[i].id, kind: "sequence"});
    }
  }
  for (const pid in childMap){
    if (!Object.prototype.hasOwnProperty.call(childMap, pid)) continue;
    for (let i = 0; i < childMap[pid].length; i++){
      const c = childMap[pid][i];
      pushEdge({id: (c.kind === "fold" ? "fold-edge:" : "spawn:") + pid + ":" + c.id, from: pid, to: c.id,
        kind: c.kind === "fold" ? "fold" : "spawn"});
    }
  }
  // Ensure every top-level node has a sequence edge from the root even if run.edges
  // were simplified.
  for (let i = 0; i < top.length; i++){
    pushEdge({id: "seq:" + run.id + ":" + top[i].id, from: run.id, to: top[i].id, kind: "sequence"});
  }
  const nodeList = [];
  nodeList.push(rootNode);
  for (let i = 0; i < run.nodes.length; i++){
    if (boxes[run.nodes[i].id]) nodeList.push(nodeMap[run.nodes[i].id] || run.nodes[i]);
  }
  return {kind: "turn", nodes: nodeList, boxes: boxes, edges: edgeList, waveFrames: [], bands: bands, height: cursor - TASKTOP_GEOM.GAP_Y};
}

function ttWorkflowLayers(wr){
  const topo = wr.topology || {nodes: [], edges: []};
  const names = [];
  const seen = {};
  for (let i = 0; i < (topo.nodes || []).length; i++){
    const n = topo.nodes[i];
    if (n && n.name && !seen[n.name]){ seen[n.name] = 1; names.push(n.name); }
  }
  for (let i = 0; i < wr.nodes.length; i++){
    const n = wr.nodes[i];
    if (n && n.name && !seen[n.name] && n.kind === "workflow.node"){ seen[n.name] = 1; names.push(n.name); }
  }
  const layer = {};
  for (let i = 0; i < names.length; i++) layer[names[i]] = 0;
  const edges = (topo.edges || []).concat(wr.edges || []);
  for (let pass = 0; pass < names.length + 1; pass++){
    let changed = false;
    for (let i = 0; i < edges.length; i++){
      const e = edges[i];
      if (!e || !e.src || !e.dst) continue;
      if (e.src === "START" || e.dst === "END" || !Object.prototype.hasOwnProperty.call(layer, e.dst)) continue;
      const srcLayer = Object.prototype.hasOwnProperty.call(layer, e.src) ? layer[e.src] : 0;
      const nextLayer = srcLayer + 1;
      if (layer[e.dst] < nextLayer){ layer[e.dst] = nextLayer; changed = true; }
    }
    if (!changed) break;
  }
  const topoIndex = {};
  for (let i = 0; i < names.length; i++) topoIndex[names[i]] = i;
  return {layer: layer, topoIndex: topoIndex};
}

function ttLayoutWorkflowGroup(wr, maxCols){
  const rootNode = wr.root || {
    id: wr.id, kind: "workflow.run", label: wr.workflow || wr.label || "workflow",
    status: wr.status, phase: wr.phase, source: wr.source, replay: wr.replay,
    startedAt: wr.startedAt, endedAt: wr.endedAt, durationMs: wr.durationMs, errorSummary: wr.errorSummary,
  };
  rootNode.kind = "workflow.run";
  const rootH = ttNodeHeight(rootNode);
  const rootBox = {x: -TASKTOP_GEOM.NODE_W / 2, y: 0, w: TASKTOP_GEOM.NODE_W, h: rootH};
  const boxes = {}; const nodeMap = {};
  boxes[rootNode.id] = rootBox; nodeMap[rootNode.id] = rootNode;
  const layers = ttWorkflowLayers(wr);
  const groupMap = {};
  for (let i = 0; i < wr.nodes.length; i++){
    const n = wr.nodes[i];
    let l = ttFinite(n.wave);
    if (l == null) l = layers.layer[n.name] != null ? layers.layer[n.name] : 0;
    if (!groupMap[l]) groupMap[l] = [];
    groupMap[l].push(n);
  }
  const layerKeys = Object.keys(groupMap).map(Number).sort(function(a, b){ return a - b; });
  // Within a layer: topology order, then visit, then id (stable).
  for (let i = 0; i < layerKeys.length; i++){
    const arr = groupMap[layerKeys[i]];
    arr.sort(function(a, b){
      const ai = layers.topoIndex[a.name] != null ? layers.topoIndex[a.name] : 9999;
      const bi = layers.topoIndex[b.name] != null ? layers.topoIndex[b.name] : 9999;
      if (ai !== bi) return ai - bi;
      const av = a.visit != null ? a.visit : 0, bv = b.visit != null ? b.visit : 0;
      if (av !== bv) return av - bv;
      return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
    });
  }
  let cursorY = rootH + TASKTOP_GEOM.GAP_Y;
  const waveFrames = [];
  const bands = [];
  for (let li = 0; li < layerKeys.length; li++){
    const layerKey = layerKeys[li];
    const arr = groupMap[layerKey];
    const rows = [];
    for (let k = 0; k < arr.length; k += maxCols) rows.push(arr.slice(k, k + maxCols));
    const layerStartY = cursorY;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let r = 0; r < rows.length; r++){
      const row = rows[r];
      let rowW = row.length * TASKTOP_GEOM.NODE_W + (row.length - 1) * TASKTOP_GEOM.GAP_X;
      let x = -rowW / 2;
      let rowH = 0;
      for (let c = 0; c < row.length; c++){
        const n = row[c];
        const h = ttNodeHeight(n);
        const box = {x: x, y: cursorY, w: TASKTOP_GEOM.NODE_W, h: h};
        boxes[n.id] = box; nodeMap[n.id] = n;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x + TASKTOP_GEOM.NODE_W);
        minY = Math.min(minY, cursorY); maxY = Math.max(maxY, cursorY + h);
        x += TASKTOP_GEOM.NODE_W + TASKTOP_GEOM.GAP_X;
        rowH = Math.max(rowH, h);
      }
      bands.push({kind: "wave", layer: layerKey, y: cursorY, height: rowH, nodeIds: row.map(function(n){ return n.id; })});
      cursorY += rowH + TASKTOP_GEOM.GAP_Y;
    }
    if (isFinite(minX)){
      const frameWaves = arr.map(function(n){ return n.wave; }).filter(function(v){ return v != null; });
      const wfWave = frameWaves.length === arr.length && frameWaves.every(function(v){ return v === frameWaves[0]; }) ? frameWaves[0] : layerKey;
      waveFrames.push({workflow: wr.workflow || "", wave: wfWave, layer: layerKey,
        x: minX - 8, y: minY - 8, w: (maxX - minX) + 16, h: (maxY - minY) + 16,
        nodeIds: arr.map(function(n){ return n.id; })});
    }
    // row gap already added after each row; remove trailing gap before next layer spacing
  }
  const edgeList = [];
  // root -> first layer nodes (only when there are nodes)
  const firstLayerNodes = layerKeys.length ? groupMap[layerKeys[0]] : [];
  for (let i = 0; i < firstLayerNodes.length; i++){
    const n = firstLayerNodes[i];
    if (!boxes[n.id]) continue;
    const g = taskTopEdgeGeom(rootBox, boxes[n.id]);
    edgeList.push({id: "wf-root:" + wr.id + ":" + n.id, from: rootNode.id, to: n.id, kind: "sequence",
      conditional: false, status: "declared", selected: false, notSelected: false, order: edgeList.length + 1,
      x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, stub: g.stub, d: taskTopEdgePath(rootBox, boxes[n.id])});
  }
  const byName = {};
  for (let i = 0; i < wr.nodes.length; i++){
    const n = wr.nodes[i];
    if (!boxes[n.id] || !n.name) continue;
    if (!byName[n.name]) byName[n.name] = [];
    byName[n.name].push(n);
  }
  for (const name in byName){
    if (!Object.prototype.hasOwnProperty.call(byName, name)) continue;
    byName[name].sort(function(a, b){ return (a.visit || 0) - (b.visit || 0); });
  }
  const topoEdges = (wr.topology && wr.topology.edges) || [];
  for (let i = 0; i < topoEdges.length; i++){
    const te = topoEdges[i];
    if (!te || te.src === "START" || te.dst === "END") continue;
    if (te.dst === "START" || te.src === "END") continue;
    const srcs = byName[te.src] || [];
    const dsts = byName[te.dst] || [];
    if (!srcs.length || !dsts.length) continue;
    let wfEdge = null;
    for (let j = 0; j < wr.edges.length; j++){
      const e = wr.edges[j];
      if (e.src === te.src && e.dst === te.dst && !!e.conditional === !!te.conditional){ wfEdge = e; break; }
    }
    const status = wfEdge ? wfEdge.status : "declared";
    for (let d = 0; d < dsts.length; d++){
      const dn = dsts[d];
      let sn = srcs[0];
      for (let s = 0; s < srcs.length; s++){
        if ((srcs[s].visit || 0) <= (dn.visit || 0)) sn = srcs[s];
      }
      if (!sn || !boxes[sn.id] || !boxes[dn.id]) continue;
      const g = taskTopEdgeGeom(boxes[sn.id], boxes[dn.id]);
      edgeList.push({
        id: "wf-edge:" + wr.id + ":" + sn.id + ">" + dn.id, from: sn.id, to: dn.id, kind: "topology",
        workflow: wr.workflow || "", conditional: !!te.conditional, status: status,
        selected: status === "selected", notSelected: status === "not_selected",
        order: edgeList.length + 1, x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, stub: g.stub,
        d: taskTopEdgePath(boxes[sn.id], boxes[dn.id]),
      });
    }
  }
  const nodeList = [rootNode];
  for (let i = 0; i < wr.nodes.length; i++) if (boxes[wr.nodes[i].id]) nodeList.push(nodeMap[wr.nodes[i].id] || wr.nodes[i]);
  return {kind: "workflow", workflowRunId: wr.id, nodes: nodeList, boxes: boxes, edges: edgeList,
    waveFrames: waveFrames, bands: bands, height: Math.max(rootH, cursorY - TASKTOP_GEOM.GAP_Y)};
}

function taskTopLayout(modelOrState, containerWidth, opts){
  opts = opts || {};
  let state = ttAsState(modelOrState);
  if (opts.fold) state = taskTopFoldSettled(state);
  const width = ttFinite(containerWidth);
  const cw = width != null && width > 0 ? width : 360;
  const maxCols = bandColsFor(cw);
  const groups = [];
  if (state.run) groups.push(ttLayoutTurnGroup(state, maxCols));
  for (let i = 0; i < (state.workflowRuns || []).length; i++){
    const g = ttLayoutWorkflowGroup(state.workflowRuns[i], maxCols);
    if (g) groups.push(g);
  }
  if (!groups.length){
    return {mode: "empty", bandCols: maxCols, width: 0, height: 0, nodes: [], boxes: {}, edges: [],
      waveFrames: [], bands: []};
  }
  // Stack groups with a gap, centering each horizontally at x = 0.
  let gCursor = 0;
  let minX = Infinity, maxX = -Infinity;
  const gap = TASKTOP_GEOM.GAP_Y * 1.25;
  for (let gi = 0; gi < groups.length; gi++){
    const g = groups[gi];
    let gMinX = Infinity, gMaxX = -Infinity, gMinY = Infinity, gMaxY = -Infinity;
    for (const id in g.boxes){
      if (!Object.prototype.hasOwnProperty.call(g.boxes, id)) continue;
      const b = g.boxes[id];
      gMinX = Math.min(gMinX, b.x); gMaxX = Math.max(gMaxX, b.x + b.w);
      gMinY = Math.min(gMinY, b.y); gMaxY = Math.max(gMaxY, b.y + b.h);
    }
    for (let i = 0; i < g.waveFrames.length; i++){
      const f = g.waveFrames[i];
      gMinX = Math.min(gMinX, f.x); gMaxX = Math.max(gMaxX, f.x + f.w);
      gMinY = Math.min(gMinY, f.y); gMaxY = Math.max(gMaxY, f.y + f.h);
    }
    // shift group vertically into stack and horizontally so its group center stays near 0
    const dy = gCursor - gMinY;
    for (const id in g.boxes){
      if (!Object.prototype.hasOwnProperty.call(g.boxes, id)) continue;
      g.boxes[id].y += dy;
    }
    for (let i = 0; i < g.waveFrames.length; i++) g.waveFrames[i].y += dy;
    for (let i = 0; i < g.bands.length; i++) g.bands[i].y += dy;
    // recompute local horizontal bounds for global width calculation
    for (const id in g.boxes){
      if (!Object.prototype.hasOwnProperty.call(g.boxes, id)) continue;
      const b = g.boxes[id];
      minX = Math.min(minX, b.x); maxX = Math.max(maxX, b.x + b.w);
    }
    for (let i = 0; i < g.waveFrames.length; i++){
      minX = Math.min(minX, g.waveFrames[i].x);
      maxX = Math.max(maxX, g.waveFrames[i].x + g.waveFrames[i].w);
    }
    g._top = gCursor;
    g._bottom = gCursor + (gMaxY - gMinY);
    gCursor = g._bottom + gap;
    g._offsetY = dy;
  }
  const shiftX = -minX + TASKTOP_GEOM.PAD;
  const shiftY = TASKTOP_GEOM.PAD;
  const totalWidth = (maxX - minX) + TASKTOP_GEOM.PAD * 2;
  const totalHeight = (gCursor - gap) + TASKTOP_GEOM.PAD * 2;
  const layout = {
    mode: groups.length === 1 ? groups[0].kind : "mixed",
    bandCols: maxCols, width: totalWidth, height: totalHeight,
    nodes: [], boxes: {}, edges: [], waveFrames: [], bands: [],
  };
  for (let gi = 0; gi < groups.length; gi++){
    const g = groups[gi];
    for (let i = 0; i < g.nodes.length; i++){
      const src = g.nodes[i];
      const b = g.boxes[src.id];
      if (!b) continue;
      const x = b.x + shiftX, y = b.y + shiftY, w = b.w, h = b.h;
      layout.boxes[src.id] = {x: x, y: y, w: w, h: h};
      const ln = Object.assign({}, src, {x: x, y: y, w: w, h: h, box: {x: x, y: y, w: w, h: h}});
      layout.nodes.push(ln);
    }
    for (let i = 0; i < g.edges.length; i++){
      const e = g.edges[i];
      const fb = layout.boxes[e.from], tb = layout.boxes[e.to];
      if (!fb || !tb) continue;
      const gg = taskTopEdgeGeom(fb, tb);
      layout.edges.push(Object.assign({}, e, {
        x1: gg.x1, y1: gg.y1, x2: gg.x2, y2: gg.y2, stub: gg.stub,
        d: taskTopEdgePath(fb, tb),
      }));
    }
    for (let i = 0; i < g.waveFrames.length; i++){
      const f = g.waveFrames[i];
      layout.waveFrames.push(Object.assign({}, f, {x: f.x + shiftX, y: f.y + shiftY}));
    }
    for (let i = 0; i < g.bands.length; i++){
      const b = g.bands[i];
      layout.bands.push(Object.assign({}, b, {y: b.y + shiftY}));
    }
  }
  return layout;
}

// --- camera and canvas-space tween -----------------------------------------
function ttDim(o, k1, k2){
  if (!o || typeof o !== "object") return 0;
  const a = ttFinite(o[k1]);
  if (a != null) return a;
  const b = ttFinite(o[k2]);
  return b != null ? b : 0;
}
function fitTransform(viewport, content, opts){
  const vw = ttDim(viewport, "w", "width");
  const vh = ttDim(viewport, "h", "height");
  const cw = ttDim(content, "width", "w") || ttDim(content, "w", "width");
  const ch = ttDim(content, "height", "h") || ttDim(content, "h", "height");
  if (!(vw > 0 && vh > 0 && cw > 0 && ch > 0)) return {x: 0, y: 0, k: 1};
  let k = Math.min(vw / cw, vh / ch);
  const minK = opts && ttFinite(opts.minK) != null ? ttFinite(opts.minK) : TASKTOP_GEOM.FIT_MIN_SCALE;
  const maxK = opts && ttFinite(opts.maxK) != null ? ttFinite(opts.maxK) : TASKTOP_GEOM.FIT_MAX_SCALE;
  k = ttClamp(k, minK, maxK);
  return {x: (vw - cw * k) / 2, y: (vh - ch * k) / 2, k: k};
}
function clampTf(tf, viewport, content, opts){
  tf = tf || {}; viewport = viewport || {}; content = content || {};
  const vw = ttDim(viewport, "w", "width");
  const vh = ttDim(viewport, "h", "height");
  const cw = ttDim(content, "width", "w");
  const ch = ttDim(content, "height", "h");
  let k = ttFinite(tf.k);
  if (k == null || k <= 0) k = 1;
  k = ttClamp(k, TASKTOP_GEOM.ZOOM_MIN, TASKTOP_GEOM.ZOOM_MAX);
  let x = ttFinite(tf.x); if (x == null) x = 0;
  let y = ttFinite(tf.y); if (y == null) y = 0;
  const margin = opts && ttFinite(opts.margin) != null ? ttFinite(opts.margin) : TASKTOP_GEOM.VISIBLE_EDGE;
  if (vw > 0 && cw > 0){
    const visW = cw * k;
    const lo = margin - visW;
    const hi = vw - margin;
    if (lo <= hi) x = ttClamp(x, lo, hi);
    else x = (vw - visW) / 2;
  }
  if (vh > 0 && ch > 0){
    const visH = ch * k;
    const lo = margin - visH;
    const hi = vh - margin;
    if (lo <= hi) y = ttClamp(y, lo, hi);
    else y = (vh - visH) / 2;
  }
  return {x: x, y: y, k: k};
}
function taskTopZoomAt(tf, factor, cursor){
  tf = tf || {};
  const k0 = ttFinite(tf.k) && ttFinite(tf.k) > 0 ? ttFinite(tf.k) : 1;
  const f = ttFinite(factor);
  const k1 = ttClamp(k0 * (f == null ? 1 : f), TASKTOP_GEOM.ZOOM_MIN, TASKTOP_GEOM.ZOOM_MAX);
  const cx = cursor ? (ttFinite(cursor.x) || 0) : 0;
  const cy = cursor ? (ttFinite(cursor.y) || 0) : 0;
  const x0 = ttFinite(tf.x) || 0;
  const y0 = ttFinite(tf.y) || 0;
  const wx = (cx - x0) / k0;
  const wy = (cy - y0) / k0;
  return {x: cx - wx * k1, y: cy - wy * k1, k: k1};
}
function taskTopPanBy(tf, dx, dy){
  tf = tf || {};
  return {
    x: (ttFinite(tf.x) || 0) + (ttFinite(dx) || 0),
    y: (ttFinite(tf.y) || 0) + (ttFinite(dy) || 0),
    k: ttFinite(tf.k) && ttFinite(tf.k) > 0 ? ttFinite(tf.k) : 1,
  };
}
function taskTopEaseOut(p){
  const t = ttClamp(ttFinite(p) == null ? 1 : ttFinite(p), 0, 1);
  return 1 - Math.pow(1 - t, 3);
}
function ttTweenProgress(p, opts){
  if (opts && opts.calm) return 1;
  try { if (typeof motionCalm === "function" && motionCalm()) return 1; } catch(e){}
  const raw = ttFinite(p);
  return raw == null ? 1 : ttClamp(raw, 0, 1);
}
function ttLerp(a, b, e){ return a + (b - a) * e; }
function ttTweenBox(from, to, e){
  const f = from || to || {x: 0, y: 0, w: 0, h: 0};
  return {
    x: ttLerp(ttFinite(f.x) || 0, ttFinite(to && to.x) || 0, e),
    y: ttLerp(ttFinite(f.y) || 0, ttFinite(to && to.y) || 0, e),
    w: ttLerp(ttFinite(f.w) || 0, ttFinite(to && to.w) || 0, e),
    h: ttLerp(ttFinite(f.h) || 0, ttFinite(to && to.h) || 0, e),
  };
}
function taskTopTween(from, to, progress, opts){
  const e = taskTopEaseOut(ttTweenProgress(progress, opts));
  if (from && to && from.boxes && to.boxes){
    const boxes = {};
    const nodes = (to.nodes || []).map(function(n){
      const tb = to.boxes[n.id] || {x: n.x || 0, y: n.y || 0, w: n.w || 0, h: n.h || 0};
      const fb = from.boxes[n.id] || tb;
      const b = ttTweenBox(fb, tb, e);
      boxes[n.id] = b;
      return Object.assign({}, n, b, {box: b});
    });
    const edges = (to.edges || []).map(function(ed){
      const fb = boxes[ed.from], tb = boxes[ed.to];
      if (!fb || !tb) return Object.assign({}, ed);
      const g = taskTopEdgeGeom(fb, tb);
      return Object.assign({}, ed, {x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2, stub: g.stub, d: taskTopEdgePath(fb, tb)});
    });
    const waveFrames = (to.waveFrames || []).map(function(f, i){
      const prev = from.waveFrames && from.waveFrames[i] ? from.waveFrames[i] : f;
      return Object.assign({}, f, {
        x: ttLerp(ttFinite(prev.x) || 0, ttFinite(f.x) || 0, e),
        y: ttLerp(ttFinite(prev.y) || 0, ttFinite(f.y) || 0, e),
        w: ttLerp(ttFinite(prev.w) || 0, ttFinite(f.w) || 0, e),
        h: ttLerp(ttFinite(prev.h) || 0, ttFinite(f.h) || 0, e),
      });
    });
    return Object.assign({}, to, {boxes: boxes, nodes: nodes, edges: edges, waveFrames: waveFrames});
  }
  if (from && to && typeof from === "object" && typeof to === "object"){
    const b = ttTweenBox(from, to, e);
    return Object.assign({}, from, to, b);
  }
  return to != null ? to : from;
}

// --- input normalisation and live snapshot ---------------------------------
function taskTopFromRunFlow(rf){
  if (!rf || typeof rf !== "object") return taskTopInitial();
  const phase = rf.phase || "idle";
  const active = !!rf.active;
  const hasData = active || !!rf.ended || (Array.isArray(rf.llms) && rf.llms.length)
    || (Array.isArray(rf.tools) && rf.tools.length) || (phase !== "idle") || !!rf.error;
  if (!hasData) return taskTopInitial();
  const state = taskTopInitial();
  const stopped = rf.errorKind === "stopped" || rf.stopped === true;
  const status = active ? ((phase === "submitting" || phase === "awaiting") ? "queued" : "running")
    : (rf.error ? (stopped ? "stopped" : "error") : (rf.ended ? "done" : "queued"));
  const run = {
    id: rf.run_id ? String(rf.run_id) : (rf.startedAt ? "local:turn:" + rf.startedAt : "local:turn:0"),
    idKind: rf.run_id ? (rf.gateway === "daemon" ? "daemon" : "run") : "local",
    kind: "run", label: "Run", status: status, phase: phase, source: rf.gateway || "runflow",
    replay: !!rf.replay, startedAt: ttFinite(rf.startedAt != null ? rf.startedAt : rf.started) || null,
    endedAt: ttFinite(rf.ended) || null, durationMs: ttFinite(rf.latency_ms),
    error: rf.error != null ? String(rf.error) : null,
    errorSummary: rf.error != null ? ttSummary(rf.error) : null,
    errorKind: rf.errorKind || (rf.error ? (stopped ? "stopped" : "error") : null),
    seenSeqs: [], nodes: [], edges: [],
  };
  let order = 0;
  function addNode(node){
    run.nodes.push(node);
    order += 1;
    run.edges.push({id: "seq:" + run.id + ":" + node.id, from: run.id, to: node.id, kind: "sequence", order: order});
  }
  const calls = Array.isArray(rf.llms) ? rf.llms : [];
  const tools = Array.isArray(rf.tools) ? rf.tools : [];
  const usedCalls = {}, usedTools = {};
  function addLlmCall(i){
    const c = calls[i];
    if (!c || usedCalls[i]) return;
    usedCalls[i] = 1;
    const iter = ttFinite(c.iteration);
    const usage = (!c.pending && (ttFinite(c.in) != null || ttFinite(c.out) != null)) ? {
      in: ttFinite(c.in), out: ttFinite(c.out),
      cacheRead: ttFinite(c.cache_read != null ? c.cache_read : c.cacheRead),
      cacheWrite: ttFinite(c.cache_write != null ? c.cache_write : c.cacheWrite),
    } : null;
    const ctx = c.context || (c.context_chars != null || c.context_layers || c.context_messages != null ? {
      messages: c.context_messages, chars: c.context_chars, layers: c.context_layers || null,
      accounting: c.accounting || "", unit: c.context_unit || "",
      window: c.context_window != null ? c.context_window : null,
      window_source: c.context_window_source != null ? c.context_window_source : null,
      layers_total_chars: c.context_layers_total_chars != null ? c.context_layers_total_chars : null,
    } : null);
    addNode(ttMakeNode({
      id: "llm:" + (iter != null ? iter : (i + 1)), kind: "llm",
      label: c.model || ("LLM #" + (iter != null ? iter : (i + 1))), name: "llm",
      status: c.pending ? (active ? "running" : "unknown") : "done",
      iteration: iter, callId: c.call_id || "", model: c.model || "", provisional: !!c.pending,
      context: ctx, startedAt: null, endedAt: null, durationMs: ttFinite(c.duration_ms),
      ttftMs: ttFinite(c.ttft_ms), usage: usage, stopReason: c.stop_reason || "",
      parentId: run.id, source: run.source,
    }));
  }
  function addToolRecord(i){
    const t = tools[i];
    if (!t || usedTools[i]) return;
    usedTools[i] = 1;
    const st = t.status === "denied" || t.status === "error" ? "error"
      : (t.status === "stopped" ? "stopped" : "done");
    addNode(ttMakeNode({
      id: "tool:" + (t.call_id ? String(t.call_id) : "t" + i), kind: "tool",
      label: t.tool || "tool", name: t.tool || "", status: st, iteration: null,
      callId: t.call_id || "", durationMs: ttFinite(t.duration_ms),
      errorSummary: st === "error" ? (t.status === "denied" ? "denied" : "error") : null,
      parentId: run.id, source: run.source,
    }));
  }
  function addLiveTool(entry){
    if (!active || !rf.inFlight || rf.inFlight.kind !== "tool") return;
    const cid = entry && entry.call_id ? entry.call_id : (rf.inFlight.call_id || "");
    const name = entry && entry.tool ? entry.tool : (rf.inFlight.tool || "");
    const iter = entry && entry.iteration != null ? ttFinite(entry.iteration) : ttFinite(rf.inFlight.iteration);
    const exists = run.nodes.some(function(n){
      return n.kind === "tool" && n.status === "running"
        && ((cid && n.callId === cid) || (!cid && n.label === name && n.iteration === iter));
    });
    if (exists) return;
    addNode(ttMakeNode({
      id: cid ? "tool:" + cid : "tool:" + (iter || 0) + ":live", kind: "tool",
      label: name || "tool", name: name || "", status: "running",
      iteration: iter, callId: cid, startedAt: ttFinite(rf.inFlight.startedAt) || null,
      endedAt: null, durationMs: null, errorSummary: null, parentId: run.id, source: run.source,
    }));
  }
  const arrival = Array.isArray(rf.arrival) ? rf.arrival : [];
  if (arrival.length){
    for (let a = 0; a < arrival.length; a++){
      const entry = arrival[a];
      if (!entry) continue;
      if (entry.kind === "llm"){
        let found = -1;
        for (let i = 0; i < calls.length; i++){
          if (usedCalls[i] || !calls[i]) continue;
          const iter = ttFinite(calls[i].iteration);
          if (entry.iteration != null && iter === ttFinite(entry.iteration)){ found = i; break; }
        }
        if (found >= 0) addLlmCall(found);
      } else if (entry.kind === "tool"){
        let found = -1;
        if (entry.index != null && tools[entry.index] && !usedTools[entry.index]) found = entry.index;
        if (found < 0 && entry.call_id){
          for (let i = 0; i < tools.length; i++){
            if (!usedTools[i] && tools[i] && String(tools[i].call_id || "") === String(entry.call_id)){ found = i; break; }
          }
        }
        if (found < 0 && entry.tool){
          for (let i = 0; i < tools.length; i++){
            if (!usedTools[i] && tools[i] && String(tools[i].tool || "") === String(entry.tool)){ found = i; break; }
          }
        }
        if (found >= 0) addToolRecord(found);
        else addLiveTool(entry);
      }
    }
    for (let i = 0; i < calls.length; i++) addLlmCall(i);
    for (let i = 0; i < tools.length; i++) addToolRecord(i);
  } else {
    // No arrival log (manual snapshot): attach each tool after the LLM call
    // whose call_id it matches; unmatched tools stay after the call list.
    const afterCalls = calls.map(function(){ return []; });
    const dangling = [];
    for (let ti = 0; ti < tools.length; ti++){
      const t = tools[ti];
      if (!t) continue;
      let anchor = -1;
      if (t.call_id != null && t.call_id !== ""){
        for (let j = calls.length - 1; j >= 0; j--){
          if (calls[j] && calls[j].call_id != null && String(calls[j].call_id) === String(t.call_id)){ anchor = j; break; }
        }
      }
      if (anchor < 0 && t.iteration != null){
        for (let j = calls.length - 1; j >= 0; j--){
          if (calls[j] && ttFinite(calls[j].iteration) === ttFinite(t.iteration)){ anchor = j; break; }
        }
      }
      if (anchor >= 0) afterCalls[anchor].push(ti);
      else dangling.push(ti);
    }
    for (let j = 0; j < calls.length; j++){
      addLlmCall(j);
      for (let k = 0; k < afterCalls[j].length; k++) addToolRecord(afterCalls[j][k]);
    }
    for (let k = 0; k < dangling.length; k++) addToolRecord(dangling[k]);
  }
  if (active && rf.inFlight && rf.inFlight.kind === "tool"){
    addLiveTool(null);
  }
  if (active && rf.inFlight && rf.inFlight.kind === "llm"){
    const iter = ttFinite(rf.inFlight.iteration);
    const exists = run.nodes.some(function(n){ return n.kind === "llm" && n.status === "running" && (iter == null || n.iteration === iter); });
    if (!exists){
      addNode(ttMakeNode({
        id: "llm:" + (iter != null ? iter : (run.nodes.length + 1)), kind: "llm",
        label: "LLM #" + (iter != null ? iter : 1), name: "llm", status: "running",
        iteration: iter, callId: rf.inFlight.call_id || "", provisional: true,
        context: ttReadContext(rf.inFlight.context), startedAt: ttFinite(rf.inFlight.startedAt) || null,
        endedAt: null, durationMs: null, ttftMs: null, usage: null, errorSummary: null,
        parentId: run.id, source: run.source,
      }));
    }
  }
  state.run = run;
  state.lastEventAt = ttFinite(rf.lastEventAt) || 0;
  return state;
}

function ttAsState(modelOrState){
  if (modelOrState == null || modelOrState === undefined){
    if (typeof RUNFLOW !== "undefined" && RUNFLOW) return taskTopFromRunFlow(RUNFLOW);
    return taskTopInitial();
  }
  if (typeof modelOrState === "string") return taskTopInitial();
  if (modelOrState.schema === TASKTOP_SCHEMA) return modelOrState;
  if (Array.isArray(modelOrState.llms) || Array.isArray(modelOrState.tools) || "inFlight" in modelOrState || "phase" in modelOrState)
    return taskTopFromRunFlow(modelOrState);
  if (modelOrState.run !== undefined && Array.isArray(modelOrState.workflowRuns)) return modelOrState;
  return taskTopInitial();
}

// --- renderers --------------------------------------------------------------
function ttNodeAria(node){
  const st = ttStatusLabel(node.status);
  let t = node.label + " · " + st;
  if (node.kind === "llm" && node.iteration != null) t += " · call #" + node.iteration;
  if (node.kind === "tool" && node.errorSummary) t += " · " + node.errorSummary;
  return t;
}
function ttRenderLineNode(node, childrenMap, level){
  const sub = ttNodeSubtext(node);
  const kids = childrenMap[node.id] || [];
  let html = '<li class="lx-tg-step lx-tg-kind-' + ttEsc(node.kind) + ' lx-tg-status-' + ttEsc(node.status)
    + '" data-node-id="' + ttEsc(node.id) + '" data-kind="' + ttEsc(node.kind) + '" data-status="' + ttEsc(node.status)
    + '" data-level="' + (level || 1) + '">'
    + '<span class="lx-tg-step-main"><span class="lx-tg-step-label">' + ttEsc(node.label) + '</span>'
    + '<span class="lx-tg-step-status">' + ttEsc(ttStatusLabel(node.status)) + '</span></span>';
  if (sub) html += '<span class="lx-tg-step-sub">' + ttEsc(sub) + '</span>';
  if (kids.length){
    html += '<ol class="lx-tg-sublist" role="list">';
    for (let i = 0; i < kids.length; i++) html += ttRenderLineNode(kids[i], childrenMap, (level || 1) + 1);
    html += '</ol>';
  }
  return html + '</li>';
}
function runLineHtml(modelOrState){
  const st = ttAsState(modelOrState);
  const hasRun = !!(st.run && ((st.run.nodes || []).length || st.run.status === "running" || st.run.status === "queued"));
  const wfs = (st.workflowRuns || []).filter(function(w){ return w && Array.isArray(w.nodes) && w.nodes.length; });
  if (!hasRun && !wfs.length){
    return '<div class="lx-tg lx-tg-line lx-tg-empty" role="status">' + (ttZh() ? "当前没有运行中的任务" : "No active task") + '</div>';
  }
  const zh = ttZh();
  let html = '<div class="lx-tg lx-tg-line" data-view="line">';
  if (st.run && ((st.run.nodes || []).length || st.run.status === "running" || st.run.status === "queued")){
    html += '<div class="lx-tg-line-head" role="status" aria-live="polite" aria-atomic="true" data-node-id="' + ttEsc(st.run.id)
      + '" data-status="' + ttEsc(st.run.status) + '"><span class="lx-tg-line-title">' + ttEsc(st.run.label || (zh ? "运行" : "Run"))
      + '</span><span class="lx-tg-line-status">' + ttEsc(ttStatusLabel(st.run.status)) + '</span></div>';
    const childrenMap = {};
    for (let i = 0; i < st.run.nodes.length; i++){
      const n = st.run.nodes[i];
      const pid = n.parentId && n.parentId !== st.run.id ? n.parentId : "";
      if (pid){ if (!childrenMap[pid]) childrenMap[pid] = []; childrenMap[pid].push(n); }
    }
    const tops = st.run.nodes.filter(function(n){ return !n.parentId || n.parentId === st.run.id; });
    if (!tops.length && !(st.run.nodes || []).length){
      html += '<div class="lx-tg-line-wait meta">' + (zh ? "等待首个事件" : "Awaiting first event") + '</div>';
    } else {
      html += '<ol class="lx-tg-line-list" role="list">';
      for (let i = 0; i < tops.length; i++) html += ttRenderLineNode(tops[i], childrenMap, 1);
      html += '</ol>';
    }
  }
  for (let wi = 0; wi < wfs.length; wi++){
    const wr = wfs[wi];
    html += '<div class="lx-tg-line-head" role="status" aria-live="polite" aria-atomic="true" data-node-id="' + ttEsc(wr.id)
      + '" data-status="' + ttEsc(wr.status) + '"><span class="lx-tg-line-title">' + ttEsc(wr.workflow || wr.label || "workflow")
      + '</span><span class="lx-tg-line-status">' + ttEsc(ttStatusLabel(wr.status)) + '</span></div>';
    html += '<ol class="lx-tg-line-list" role="list">';
    for (let i = 0; i < wr.nodes.length; i++){
      const n = wr.nodes[i];
      html += ttRenderLineNode(n, {}, 1);
    }
    html += '</ol>';
  }
  return html + '</div>';
}

function ttTreeItem(node, childrenMap, level){
  const kids = childrenMap[node.id] || [];
  let html = '<li class="lx-tg-tree-item lx-tg-kind-' + ttEsc(node.kind) + ' lx-tg-status-' + ttEsc(node.status)
    + '" role="treeitem" tabindex="0" aria-level="' + (level || 1) + '" aria-expanded="' + (kids.length ? "true" : "false")
    + '" data-node-id="' + ttEsc(node.id) + '" data-kind="' + ttEsc(node.kind) + '" data-status="' + ttEsc(node.status) + '">'
    + '<span class="lx-tg-tree-label">' + ttEsc(node.label) + '</span>'
    + '<span class="lx-tg-tree-status">' + ttEsc(ttStatusLabel(node.status)) + '</span>';
  if (kids.length){
    html += '<ul class="lx-tg-tree-list lx-tg-tree-group" role="group">';
    for (let i = 0; i < kids.length; i++) html += ttTreeItem(kids[i], childrenMap, (level || 1) + 1);
    html += '</ul>';
  }
  return html + '</li>';
}
function runTreeHtml(modelOrState, opts){
  const st = ttAsState(modelOrState);
  const hasRun = !!(st.run && ((st.run.nodes || []).length || st.run.status === "running" || st.run.status === "queued"));
  const wfs = (st.workflowRuns || []).filter(function(w){ return w && Array.isArray(w.nodes) && w.nodes.length; });
  if (!hasRun && !wfs.length){
    return '<div class="lx-tg lx-tg-tree lx-tg-empty" role="status">' + (ttZh() ? "当前没有运行中的任务" : "No active task") + '</div>';
  }
  const zh = ttZh();
  let html = '<div class="lx-tg lx-tg-tree" data-view="tree" role="tree" aria-label="'
    + (zh ? "任务大纲" : "Task outline") + '"><ul class="lx-tg-tree-list" role="group">';
  if (st.run && ((st.run.nodes || []).length || st.run.status === "running" || st.run.status === "queued")){
    const childrenMap = {};
    for (let i = 0; i < st.run.nodes.length; i++){
      const n = st.run.nodes[i];
      const pid = n.parentId && n.parentId !== st.run.id ? n.parentId : "";
      if (pid){ if (!childrenMap[pid]) childrenMap[pid] = []; childrenMap[pid].push(n); }
    }
    const tops = st.run.nodes.filter(function(n){ return !n.parentId || n.parentId === st.run.id; });
    const rootNode = Object.assign({}, st.run, {label: st.run.label || (zh ? "运行" : "Run")});
    let rootHtml = '<li class="lx-tg-tree-item lx-tg-kind-run lx-tg-status-' + ttEsc(rootNode.status)
      + '" role="treeitem" tabindex="0" aria-level="1" aria-expanded="true" data-node-id="' + ttEsc(rootNode.id)
      + '" data-kind="run" data-status="' + ttEsc(rootNode.status) + '">'
      + '<span class="lx-tg-tree-label">' + ttEsc(rootNode.label) + '</span>'
      + '<span class="lx-tg-tree-status">' + ttEsc(ttStatusLabel(rootNode.status)) + '</span>';
    if (tops.length){
      rootHtml += '<ul class="lx-tg-tree-list lx-tg-tree-group" role="group">';
      for (let i = 0; i < tops.length; i++){
        // recursively include subagents under their parent tool
        rootHtml += ttTreeItem(tops[i], childrenMap, 2);
      }
      rootHtml += '</ul>';
    }
    html += rootHtml + '</li>';
  }
  for (let wi = 0; wi < wfs.length; wi++){
    const wr = wfs[wi];
    let item = '<li class="lx-tg-tree-item lx-tg-kind-workflow.run lx-tg-status-' + ttEsc(wr.status)
      + '" role="treeitem" tabindex="0" aria-level="1" aria-expanded="true" data-node-id="' + ttEsc(wr.id)
      + '" data-kind="workflow.run" data-status="' + ttEsc(wr.status) + '">'
      + '<span class="lx-tg-tree-label">' + ttEsc(wr.workflow || wr.label || "workflow") + '</span>'
      + '<span class="lx-tg-tree-status">' + ttEsc(ttStatusLabel(wr.status)) + '</span>'
      + '<ul class="lx-tg-tree-list lx-tg-tree-group" role="group">';
    for (let i = 0; i < wr.nodes.length; i++) item += ttTreeItem(wr.nodes[i], {}, 2);
    item += '</ul></li>';
    html += item;
  }
  return html + '</ul></div>';
}

function ttTransformAttr(tf){
  const x = tf && ttFinite(tf.x) != null ? ttFinite(tf.x) : 0;
  const y = tf && ttFinite(tf.y) != null ? ttFinite(tf.y) : 0;
  const k = tf && ttFinite(tf.k) != null && ttFinite(tf.k) > 0 ? ttFinite(tf.k) : 1;
  return {x: x, y: y, k: k};
}
function runGraphHtml(modelOrState, opts){
  opts = opts || {};
  const width = ttFinite(opts.width != null ? opts.width : opts.containerWidth);
  const layout = opts.layout || taskTopLayout(modelOrState, width != null ? width : 360, opts);
  if (!layout.nodes.length){
    return '<div class="lx-tg lx-tg-graph lx-tg-empty" role="status">' + (ttZh() ? "当前没有运行中的任务" : "No active task") + '</div>';
  }
  const tf = ttTransformAttr(opts.transform);
  const zh = ttZh();
  let html = '<div class="lx-tg lx-tg-graph" data-view="graph" data-mode="' + ttEsc(layout.mode) + '" data-width="'
    + ttFmt(layout.width) + '" data-height="' + ttFmt(layout.height) + '">'
    + '<div class="lx-tg-viewport" style="height:' + ttFmt(Math.max(220, Math.min(520, layout.height + 24))) + 'px" role="group" tabindex="0" aria-label="' + (zh ? "任务运行图" : "Task run graph") + '">'
    + '<div class="lx-tg-inner" data-tx="' + ttFmt(tf.x) + '" data-ty="' + ttFmt(tf.y) + '" data-scale="' + ttFmt(tf.k)
    + '" style="transform:translate(' + ttFmt(tf.x) + 'px, ' + ttFmt(tf.y) + 'px) scale(' + ttFmt(tf.k) + ')">';
  html += '<svg class="lx-tg-edges" width="' + ttFmt(layout.width) + '" height="' + ttFmt(layout.height)
    + '" viewBox="0 0 ' + ttFmt(layout.width) + ' ' + ttFmt(layout.height) + '" aria-hidden="true" focusable="false">'
    + '<defs><marker id="lx-tg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
    + '<path d="M0 0 L10 5 L0 10 z" fill="currentColor"/></marker></defs>';
  for (let i = 0; i < layout.waveFrames.length; i++){
    const f = layout.waveFrames[i];
    html += '<rect class="lx-tg-wave-frame" data-workflow="' + ttEsc(f.workflow) + '" data-wave="' + ttEsc(f.wave)
      + '" x="' + ttFmt(f.x) + '" y="' + ttFmt(f.y) + '" width="' + ttFmt(f.w) + '" height="' + ttFmt(f.h)
      + '" fill="none" stroke="currentColor" stroke-width="1" stroke-dasharray="3 3"/>';
  }
  for (let i = 0; i < layout.edges.length; i++){
    const ed = layout.edges[i];
    const cls = "lx-tg-edge lx-tg-edge-" + ttEsc(ed.kind) + " lx-tg-edge-" + ttEsc(ed.status || "declared")
      + (ed.conditional ? " lx-tg-edge-conditional" : "") + (ed.selected ? " lx-tg-edge-selected" : "")
      + (ed.notSelected ? " lx-tg-edge-not_selected" : "");
    html += '<path class="' + cls + '" data-edge-id="' + ttEsc(ed.id) + '" data-from="' + ttEsc(ed.from)
      + '" data-to="' + ttEsc(ed.to) + '" data-kind="' + ttEsc(ed.kind) + '" data-status="' + ttEsc(ed.status || "declared")
      + '" d="' + ttEsc(ed.d) + '" fill="none" stroke="currentColor" stroke-width="1.5" marker-end="url(#lx-tg-arrow)"/>';
  }
  html += '</svg><div class="lx-tg-nodes">';
  for (let i = 0; i < layout.nodes.length; i++){
    const n = layout.nodes[i];
    const sub = ttNodeSubtext(n);
    html += '<div class="lx-tg-node lx-tg-kind-' + ttEsc(n.kind) + ' lx-tg-status-' + ttEsc(n.status)
      + '" data-node-id="' + ttEsc(n.id) + '" data-kind="' + ttEsc(n.kind) + '" data-status="' + ttEsc(n.status)
      + '" data-x="' + ttFmt(n.x) + '" data-y="' + ttFmt(n.y) + '" data-w="' + ttFmt(n.w) + '" data-h="' + ttFmt(n.h)
      + '" tabindex="-1" role="group" aria-label="' + ttEsc(ttNodeAria(n)) + '" style="left:' + ttFmt(n.x)
      + 'px;top:' + ttFmt(n.y) + 'px;width:' + ttFmt(n.w) + 'px;height:' + ttFmt(n.h) + 'px">'
      + '<span class="lx-tg-node-label">' + ttEsc(n.label) + '</span>'
      + '<span class="lx-tg-node-status">' + ttEsc(ttStatusLabel(n.status)) + '</span>'
      + (sub ? '<span class="lx-tg-node-sub">' + ttEsc(sub) + '</span>' : '')
      + '</div>';
  }
  html += '</div></div></div></div>';
  return html;
}

function taskTopControlsHtml(view){
  const zh = ttZh();
  const current = view || "graph";
  const labels = {graph: zh ? "图" : "Graph", tree: zh ? "树" : "Tree", line: zh ? "步骤" : "Steps"};
  let html = '<div class="lx-tg-controls" role="group" aria-label="' + (zh ? "视图切换" : "View") + '">';
  ["graph", "tree", "line"].forEach(function(v){
    const on = v === current;
    html += '<button type="button" class="lx-tg-viewbtn' + (on ? " is-active" : "") + '" data-lx-tg-view="' + v
      + '" aria-pressed="' + (on ? "true" : "false") + '">' + labels[v] + '</button>';
  });
  return html + '</div>';
}

function taskTopRender(modelOrState, opts){
  opts = opts || {};
  const view = opts.view || "graph";
  if (view === "line") return runLineHtml(modelOrState);
  if (view === "tree") return runTreeHtml(modelOrState, opts);
  return runGraphHtml(modelOrState, opts);
}

function taskTopHasLive(modelOrState){
  const st = ttAsState(modelOrState);
  if (!st) return false;
  if (st.run && (st.run.status === "running" || st.run.status === "queued" || st.run.replay)) return true;
  if (st.run && (st.run.nodes || []).some(function(n){ return n.status === "running"; })) return true;
  for (let i = 0; i < (st.workflowRuns || []).length; i++){
    const w = st.workflowRuns[i];
    if (w.status === "running" || w.status === "queued" || w.replay) return true;
    if ((w.nodes || []).some(function(n){ return n.status === "running"; })) return true;
  }
  return false;
}

var TASKTOP_PENDING = [];
var TASKTOP_VIS_BOUND = false;
function ttMotionHidden(){
  try { if (typeof motionHidden === "function") return motionHidden(); } catch(e){}
  try { if (typeof document !== "undefined" && document && document.hidden === true) return true; } catch(e){}
  return false;
}
function ttFlushPending(){
  if (ttMotionHidden()) return;
  const list = TASKTOP_PENDING.slice();
  TASKTOP_PENDING.length = 0;
  for (let i = 0; i < list.length; i++){
    try { taskTopPatch(list[i].el, list[i].model, list[i].opts); } catch(e){}
  }
}
function ttBindVisibility(){
  if (TASKTOP_VIS_BOUND) return;
  TASKTOP_VIS_BOUND = true;
  try {
    if (typeof onMotionCalmChange === "function"){
      onMotionCalmChange(function(ev){ if (ev && ev.hidden) return; ttFlushPending(); });
      return;
    }
  } catch(e){}
  try {
    if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
      document.addEventListener("visibilitychange", function(){ if (!ttMotionHidden()) ttFlushPending(); });
    }
  } catch(e){}
}

function taskTopPatch(el, modelOrState, opts){
  if (!el) return false;
  opts = opts || {};
  if (ttMotionHidden()){
    ttBindVisibility();
    let found = false;
    for (let i = 0; i < TASKTOP_PENDING.length; i++) if (TASKTOP_PENDING[i].el === el){ TASKTOP_PENDING[i] = {el: el, model: modelOrState, opts: opts}; found = true; break; }
    if (!found) TASKTOP_PENDING.push({el: el, model: modelOrState, opts: opts});
    return false;
  }
  const state = ttAsState(modelOrState);
  const sig = taskTopSignature(state);
  const view = opts.view || el._lxTgView || "graph";
  const width = ttFinite(opts.width != null ? opts.width : opts.containerWidth);
  const key = sig + "|" + view + "|" + (width != null ? width : 360);
  if (el._lxTgKey === key && el._lxTgView === view){
    if (view === "graph"){
      const tf = ttTransformAttr(opts.transform);
      const inner = typeof el.querySelector === "function" ? el.querySelector(".lx-tg-inner") : null;
      if (inner){
        inner.style.transform = "translate(" + ttFmt(tf.x) + "px, " + ttFmt(tf.y) + "px) scale(" + ttFmt(tf.k) + ")";
        if (typeof inner.setAttribute === "function"){
          inner.setAttribute("data-tx", ttFmt(tf.x));
          inner.setAttribute("data-ty", ttFmt(tf.y));
          inner.setAttribute("data-scale", ttFmt(tf.k));
        }
      }
    }
    return false;
  }
  // Keyed graph patch when the node set is unchanged: keep DOM node identity.
  if (view === "graph" && el._lxTgView === "graph" && typeof el.querySelectorAll === "function" && typeof el.getAttribute === "function"){
    const layout = taskTopLayout(state, width != null ? width : 360, opts);
    const domNodes = el.querySelectorAll(".lx-tg-node");
    if (domNodes && domNodes.length === layout.nodes.length && domNodes.length > 0){
      const map = {};
      let allFound = true;
      for (let i = 0; i < domNodes.length; i++){
        const id = domNodes[i].getAttribute("data-node-id");
        if (!id || !layout.boxes[id]){ allFound = false; break; }
        map[id] = domNodes[i];
      }
      if (allFound){
        for (let i = 0; i < layout.nodes.length; i++){
          const n = layout.nodes[i];
          const nodeEl = map[n.id];
          if (!nodeEl) continue;
          nodeEl.className = "lx-tg-node lx-tg-kind-" + n.kind + " lx-tg-status-" + n.status;
          if (typeof nodeEl.setAttribute === "function"){
            nodeEl.setAttribute("data-status", n.status);
            nodeEl.setAttribute("aria-label", ttNodeAria(n));
          }
          if (nodeEl.style){
            nodeEl.style.left = ttFmt(n.x) + "px"; nodeEl.style.top = ttFmt(n.y) + "px";
            nodeEl.style.width = ttFmt(n.w) + "px"; nodeEl.style.height = ttFmt(n.h) + "px";
          }
          const labelEl = typeof nodeEl.querySelector === "function" ? nodeEl.querySelector(".lx-tg-node-label") : null;
          if (labelEl && labelEl.textContent !== n.label) labelEl.textContent = n.label;
          const stEl = typeof nodeEl.querySelector === "function" ? nodeEl.querySelector(".lx-tg-node-status") : null;
          const stText = ttStatusLabel(n.status);
          if (stEl && stEl.textContent !== stText) stEl.textContent = stText;
          const sub = ttNodeSubtext(n);
          const subEl = typeof nodeEl.querySelector === "function" ? nodeEl.querySelector(".lx-tg-node-sub") : null;
          if (subEl && subEl.textContent !== sub) subEl.textContent = sub;
        }
        const edgeEls = el.querySelectorAll(".lx-tg-edge");
        if (edgeEls && edgeEls.length === layout.edges.length){
          for (let i = 0; i < layout.edges.length; i++){
            const ed = layout.edges[i];
            const eEl = edgeEls[i];
            const eid = eEl.getAttribute ? eEl.getAttribute("data-edge-id") : "";
            if (eid && eid !== ed.id) break;
            if (eEl.setAttribute){
              eEl.setAttribute("d", ed.d);
              eEl.setAttribute("data-status", ed.status || "declared");
            }
            if (eEl.classList && eEl.classList.toggle){
              eEl.classList.toggle("lx-tg-edge-selected", !!ed.selected);
              eEl.classList.toggle("lx-tg-edge-not_selected", !!ed.notSelected);
            }
          }
        }
        // transform update
        const tf = ttTransformAttr(opts.transform);
        const inner = typeof el.querySelector === "function" ? el.querySelector(".lx-tg-inner") : null;
        if (inner && inner.style){
          inner.style.transform = "translate(" + ttFmt(tf.x) + "px, " + ttFmt(tf.y) + "px) scale(" + ttFmt(tf.k) + ")";
        }
        el._lxTgKey = key; el._lxTgView = view;
        return true;
      }
    }
  }
  el.innerHTML = taskTopRender(state, Object.assign({}, opts, {view: view, width: width != null ? width : 360}));
  el._lxTgKey = key;
  el._lxTgView = view;
  if (el.setAttribute){
    el.setAttribute("data-lx-tg-view", view);
    el.setAttribute("data-lx-tg-sig", sig);
  }
  return true;
}

function taskTopRefresh(elOrId, modelOrState, opts){
  let el = elOrId;
  try {
    if (typeof elOrId === "string" && typeof document !== "undefined" && document && typeof document.getElementById === "function")
      el = document.getElementById(elOrId);
  } catch(e){ el = null; }
  if (!el) return false;
  const model = modelOrState !== undefined ? modelOrState : (typeof RUNFLOW !== "undefined" ? RUNFLOW : taskTopInitial());
  return taskTopPatch(el, model, opts);
}

// --- live store convenience (pure reducer stays the source of truth) --------
var TASKTOP_LIVE = taskTopInitial();
var TASKTOP_SUBS = [];

function ttNotifyLive(model){
  const subs = TASKTOP_SUBS.slice();
  for (let i = 0; i < subs.length; i++){
    try { subs[i](model); } catch(e){}
  }
  try {
    if (typeof window !== "undefined" && window && typeof window.dispatchEvent === "function"
        && typeof CustomEvent === "function"){
      window.dispatchEvent(new CustomEvent("lx-tasktop-change", {detail: model}));
    }
  } catch(e){}
  try {
    if (typeof window !== "undefined" && window && typeof window.lxTaskTopNotify === "function"){
      window.lxTaskTopNotify(model);
    }
  } catch(e){}
}
function onTaskTopChange(fn){
  if (typeof fn !== "function") return function(){};
  TASKTOP_SUBS.push(fn);
  return function(){
    const i = TASKTOP_SUBS.indexOf(fn);
    if (i >= 0) TASKTOP_SUBS.splice(i, 1);
  };
}
function taskTopState(){ return TASKTOP_LIVE; }
function taskTopOnEvent(ev, source){
  const before = taskTopSignature(TASKTOP_LIVE);
  const next = taskTopReduce(TASKTOP_LIVE, ev, source);
  if (next !== TASKTOP_LIVE){
    TASKTOP_LIVE = next;
    const after = taskTopSignature(TASKTOP_LIVE);
    if (after !== before) ttNotifyLive(TASKTOP_LIVE);
  }
  return TASKTOP_LIVE;
}
function taskTopReset(next){
  TASKTOP_LIVE = next && next.schema === TASKTOP_SCHEMA ? next : taskTopInitial();
  ttNotifyLive(TASKTOP_LIVE);
  return TASKTOP_LIVE;
}
function taskTopSetDescribe(workflowsOrGraph, runs){
  const state = taskTopFromDescribe(workflowsOrGraph, runs);
  const before = taskTopSignature(TASKTOP_LIVE);
  const next = ttClone(TASKTOP_LIVE) || taskTopInitial();
  next.workflows = state.workflows;
  if (runs !== undefined) next.recentRuns = state.recentRuns;
  TASKTOP_LIVE = next;
  if (taskTopSignature(TASKTOP_LIVE) !== before) ttNotifyLive(TASKTOP_LIVE);
  return TASKTOP_LIVE;
}
function taskTopApplyWorkflow(state, ev, source){
  return taskTopReduce(state, ev, source || "graph_stream");
}
function taskTopTurn(runflow){
  return taskTopFromRunFlow(runflow);
}
function taskTopWorkflow(workflows, events){
  let st = taskTopFromDescribe(workflows);
  if (Array.isArray(events)){
    for (let i = 0; i < events.length; i++) st = taskTopReduce(st, events[i], "graph_stream");
  }
  return st;
}

var TaskTop = {
  schema: TASKTOP_SCHEMA, geom: TASKTOP_GEOM,
  initial: taskTopInitial, fromDescribe: taskTopFromDescribe, reduce: taskTopReduce,
  onEvent: taskTopOnEvent, state: taskTopState, reset: taskTopReset,
  setDescribe: taskTopSetDescribe, onChange: onTaskTopChange,
  signature: taskTopSignature, layout: taskTopLayout, edgePath: taskTopEdgePath,
  bandColsFor: bandColsFor, fitTransform: fitTransform, clampTf: clampTf,
  zoomAt: taskTopZoomAt, panBy: taskTopPanBy, tween: taskTopTween,
  foldSettled: taskTopFoldSettled, nodes: taskTopNodes, edges: taskTopEdges,
  runLineHtml: runLineHtml, runGraphHtml: runGraphHtml, runTreeHtml: runTreeHtml,
  render: taskTopRender, controlsHtml: taskTopControlsHtml,
  patch: taskTopPatch, refresh: taskTopRefresh, hasLive: taskTopHasLive,
  fromRunFlow: taskTopFromRunFlow,
};
