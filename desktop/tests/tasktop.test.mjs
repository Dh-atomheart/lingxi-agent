// Run with: node --test desktop/tests/tasktop.test.mjs
// Pure TaskTop model, width-aware layout, fold stability and camera math.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/tasktop.js"), "utf8");

function harness(options = {}) {
  const counters = { timers: 0, raf: 0, fetch: 0 };
  const ctx = {
    console, Math, Date, Number, String, Object, Array, JSON, Map, Set, Promise,
    state: undefined,
    langZh: options.langZh || (() => false),
    setTimeout: () => { counters.timers++; return 1; },
    clearTimeout: () => {},
    setInterval: () => { counters.timers++; return 1; },
    requestAnimationFrame: () => { counters.raf++; return 1; },
    fetch: () => { counters.fetch++; throw new Error("no network in pure model"); },
    document: {
      hidden: false,
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: { dataset: { motion: "full" } },
    },
    window: { addEventListener: () => {} },
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(source + "\n;globalThis.__tt = {" +
    "taskTopInitial, taskTopFromDescribe, taskTopReduce, taskTopFoldSettled, taskTopSignature," +
    "taskTopNodes, taskTopEdges, taskTopLayout, bandColsFor, fitTransform, clampTf," +
    "taskTopZoomAt, taskTopPanBy, taskTopEdgePath, taskTopEdgeGeom, taskTopTurn, taskTopFromRunFlow," +
    "taskTopFoldSettled, taskTopApplyWorkflow, taskTopWorkflow, taskTopRender, runLineHtml, runTreeHtml," +
    "TASKTOP_KINDS, TASKTOP_STATUSES, TASKTOP_GEOM, ttToolStatus};", ctx, { filename: "tasktop.js" });
  return { ctx, tt: ctx.__tt, counters };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

function turnEvents(runId = "run-1") {
  return [
    { kind: "turn_start", run_id: runId, source: "chat", created_at: 1000 },
    {
      kind: "llm_start", run_id: runId, iteration: 1, call_id: "llm-c1", model: "m1", created_at: 1010,
      context: { messages: 2, chars: 800, layers: { system: 500, chat: 300 }, accounting: "estimated", unit: "chars", layers_total_chars: 800 },
    },
    { kind: "llm", run_id: runId, iteration: 1, call_id: "llm-c1", stop_reason: "tool_use", usage: { in: 100, out: 20 }, duration_ms: 300, ttft_ms: 50, created_at: 1300 },
    { kind: "tool_start", run_id: runId, tool: "calendar", call_id: "call-1", iteration: 1, args: { secret: "SECRET-ARGS" }, created_at: 1310 },
    { kind: "tool", run_id: runId, tool: "calendar", call_id: "call-1", output: "SECRET-OUTPUT", duration_ms: 12, status: "ok", created_at: 1322 },
    {
      kind: "llm_start", run_id: runId, iteration: 2, call_id: "llm-c2", model: "m1", created_at: 1330,
      context: { messages: 4, chars: 1200, layers: { system: 500, tools: 100, chat: 600 }, accounting: "estimated", unit: "chars", layers_total_chars: 1200 },
    },
    { kind: "llm", run_id: runId, iteration: 2, call_id: "llm-c2", stop_reason: "end_turn", usage: { in: 250, out: 40 }, duration_ms: 400, ttft_ms: 60, created_at: 1730 },
    { kind: "done", run_id: runId, reply: "SECRET-REPLY", latency_ms: 730, model: "m1", created_at: 1740 },
  ];
}

function sequentialState(h, runId = "run-1") {
  let state = h.tt.taskTopInitial();
  for (const ev of turnEvents(runId)) state = h.tt.taskTopReduce(state, ev, "chat");
  return state;
}

test("empty model has zero nodes/edges and pure helpers start no timers or requests", () => {
  const h = harness();
  const empty = h.tt.taskTopInitial();
  assert.equal(empty.schema, "lingxi.tasktop/1");
  assert.equal(h.tt.taskTopNodes(empty).length, 0);
  assert.equal(h.tt.taskTopEdges(empty).length, 0);
  const layout = h.tt.taskTopLayout(empty, 360);
  assert.equal(layout.mode, "empty");
  assert.deepEqual(plain(layout.nodes), []);
  assert.deepEqual(plain(layout.edges), []);
  assert.equal(layout.bandCols, 2);
  const turn = h.tt.taskTopTurn({ active: false, phase: "idle", ended: 0, llms: [], tools: [], inFlight: null });
  assert.equal(turn.run, null);
  assert.equal(h.tt.taskTopNodes(turn).length, 0);
  assert.equal(h.counters.timers, 0);
  assert.equal(h.counters.raf, 0);
  assert.equal(h.counters.fetch, 0);
  // Unknown events are ignored without cloning or side effects.
  assert.equal(h.tt.taskTopReduce(empty, { kind: "heartbeat" }, "chat"), empty);
  assert.equal(h.tt.taskTopSignature(empty), h.tt.taskTopSignature(h.tt.taskTopInitial()));
});

test("sequential turn reduces to llm:1 -> tool:c1 -> llm:2 without args/output", () => {
  const h = harness();
  const state = sequentialState(h);
  const run = state.run;
  assert.equal(run.id, "run-1");
  assert.equal(run.status, "done");
  assert.deepEqual(plain(run.nodes.map((n) => n.id)), ["llm:1", "tool:call-1", "llm:2"]);
  assert.deepEqual(plain(run.nodes.map((n) => n.kind)), ["llm", "tool", "llm"]);
  assert.ok(run.nodes.every((n) => n.status === "done"));
  const [llm1, tool, llm2] = run.nodes;
  assert.equal(llm1.iteration, 1);
  assert.equal(llm1.callId, "llm-c1");
  assert.equal(llm1.durationMs, 300);
  assert.equal(llm1.ttftMs, 50);
  assert.deepEqual(plain(llm1.usage), { in: 100, out: 20, cacheRead: null, cacheWrite: null });
  assert.equal(llm1.context.chars, 800);
  assert.equal(tool.id, "tool:call-1");
  assert.equal(tool.name, "calendar");
  assert.equal(tool.durationMs, 12);
  assert.equal(tool.status, "done");
  assert.equal(llm2.iteration, 2);
  assert.equal(llm2.context.chars, 1200);
  // Sequence edges stay ordered: root -> each node in arrival order.
  const seq = run.edges.filter((e) => e.kind === "sequence");
  assert.deepEqual(plain(seq.map((e) => [e.from, e.to])), [
    ["run-1", "llm:1"], ["run-1", "tool:call-1"], ["run-1", "llm:2"],
  ]);
  assert.deepEqual(plain(seq.map((e) => e.order)), [1, 2, 3]);
  // Privacy: no tool args, tool output, reply body or arbitrary raw keys in model.
  const dumped = JSON.stringify(state);
  for (const secret of ["SECRET-ARGS", "SECRET-OUTPUT", "SECRET-REPLY"]) {
    assert.equal(dumped.includes(secret), false, `secret leaked into TaskTop model: ${secret}`);
  }
  assert.equal(/\bargs\b|\boutput\b/.test(dumped), false);
  for (const node of run.nodes) {
    assert.ok(h.tt.TASKTOP_KINDS.includes(node.kind));
    assert.ok(h.tt.TASKTOP_STATUSES.includes(node.status));
  }
  // Late events after done never mutate or resurrect.
  const frozen = JSON.stringify(state);
  assert.equal(h.tt.taskTopReduce(state, { kind: "tool_start", tool: "late", call_id: "x" }, "chat"), state);
  assert.equal(JSON.stringify(state), frozen);
});

test("taskTopTurn projects RUNFLOW truthfully and keeps fold/phase fields", () => {
  const h = harness();
  const rf = {
    active: false, ended: 1740, phase: "done", run_id: "run-9", gateway: "daemon",
    startedAt: 1000, lastEventAt: 1740, latency_ms: 730, model: "m1",
    llms: [
      { pending: false, iteration: 1, call_id: "c1", model: "m1", in: 100, out: 20, duration_ms: 300, ttft_ms: 50, stop_reason: "tool_use", context: { messages: 2, chars: 800, layers: { system: 500, chat: 300 }, accounting: "estimated", unit: "chars" } },
      { pending: false, iteration: 2, call_id: "c2", model: "m1", in: 250, out: 40, duration_ms: 400, ttft_ms: 60, stop_reason: "end_turn" },
    ],
    tools: [{ tool: "calendar", status: "ok", duration_ms: 12, call_id: "c1" }],
    inFlight: null,
  };
  const state = h.tt.taskTopTurn(rf);
  assert.equal(state.run.id, "run-9");
  assert.equal(state.run.status, "done");
  assert.equal(state.run.idKind, "daemon");
  assert.equal(state.run.durationMs, 730);
  assert.deepEqual(plain(state.run.nodes.map((n) => n.id)), ["llm:1", "tool:c1", "llm:2"]);
  assert.equal(state.run.nodes[0].context.chars, 800);
  assert.equal(state.run.nodes[1].callId, "c1");
  const stopped = h.tt.taskTopTurn({
    active: false, ended: 50, phase: "error", error: "cancelled", errorKind: "stopped", stopped: true,
    run_id: "run-stop", llms: [], tools: [], inFlight: null, lastEventAt: 50,
  });
  assert.equal(stopped.run.status, "stopped", "a cancelled turn is stopped, never done");
  assert.notEqual(stopped.run.status, "done");
});

test("parallel triage/gather waves mark running nodes, routes select and exclude targets", () => {
  const h = harness();
  const triage = {
    name: "triage",
    nodes: [
      { name: "classify", kind: "llm" },
      { name: "check_calendar", kind: "tool" },
      { name: "full_agent", kind: "agent" },
    ],
    edges: [
      { src: "START", dst: "classify", conditional: false },
      { src: "classify", dst: "check_calendar", conditional: true },
      { src: "classify", dst: "full_agent", conditional: true },
      { src: "check_calendar", dst: "END", conditional: false },
      { src: "full_agent", dst: "END", conditional: false },
    ],
  };
  const gather = {
    name: "gather",
    nodes: ["scan_a", "scan_b", "scan_c", "scan_d", "synthesize"].map((name) => ({ name, kind: "tool" })),
    edges: [
      { src: "START", dst: "scan_a", conditional: false },
      { src: "START", dst: "scan_b", conditional: false },
      { src: "START", dst: "scan_c", conditional: false },
      { src: "START", dst: "scan_d", conditional: false },
      { src: "scan_a", dst: "synthesize", conditional: false },
      { src: "scan_b", dst: "synthesize", conditional: false },
      { src: "scan_c", dst: "synthesize", conditional: false },
      { src: "scan_d", dst: "synthesize", conditional: false },
      { src: "synthesize", dst: "END", conditional: false },
    ],
  };
  let state = h.tt.taskTopFromDescribe([triage, gather]);
  const ev = (kind, extra) => ({ kind, workflow: "triage", run_id: "abcdef123456", ...extra });
  state = h.tt.taskTopReduce(state, ev("graph_start", { nodes: ["classify", "check_calendar", "full_agent"], created_at: 1000 }), "graph_stream");
  assert.equal(state.workflowRuns.length, 1);
  const wfRun = state.workflowRuns[0];
  assert.equal(wfRun.id, "wfrun:abcdef123456");
  assert.equal(wfRun.idKind, "workflow");
  const declared = wfRun.nodes.filter((n) => n.visit === 0);
  assert.ok(declared.length >= 2 && declared.every((n) => n.status === "declared"), "unstarted nodes stay declared");
  state = h.tt.taskTopReduce(state, ev("node_start", { node: "classify", visit: 1, wave: 0, created_at: 1010 }), "graph_stream");
  state = h.tt.taskTopReduce(state, ev("node_end", { node: "classify", visit: 1, wave: 0, ms: 80, keys: [], error: null, created_at: 1090 }), "graph_stream");
  state = h.tt.taskTopReduce(state, ev("route", { router: "classify", target: "check_calendar", reason: "calendar question", created_at: 1100 }), "graph_stream");
  const wr = state.workflowRuns[0];
  const byName = {};
  for (const n of wr.nodes) if (!byName[n.name] || (n.visit || 0) > (byName[n.name].visit || 0)) byName[n.name] = n;
  assert.equal(byName.classify.status, "done");
  assert.equal(byName.full_agent.status, "not_selected");
  const edges = {};
  for (const e of wr.edges) edges[`${e.src}>${e.dst}`] = e;
  assert.equal(edges["classify>check_calendar"].status, "selected");
  assert.equal(edges["classify>check_calendar"].selected, true);
  assert.equal(edges["classify>full_agent"].status, "not_selected");
  assert.equal(edges["classify>full_agent"].notSelected, true);
  assert.deepEqual(plain(wr.selectedTargets), ["check_calendar"]);
  state = h.tt.taskTopReduce(state, ev("node_start", { node: "check_calendar", visit: 1, wave: 1, created_at: 1110 }), "graph_stream");
  assert.equal(state.workflowRuns[0].nodes.find((n) => n.name === "check_calendar" && n.visit === 1).status, "running");

  // Gather: two nodes in the same wave are both running at once; synthesis waits.
  const gv = (kind, extra) => ({ kind, workflow: "gather", run_id: "gatherrun01", ...extra });
  let gs = h.tt.taskTopReduce(state, gv("graph_start", { nodes: gather.nodes.map((n) => n.name), created_at: 2000 }), "graph_stream");
  gs = h.tt.taskTopReduce(gs, gv("node_start", { node: "scan_a", visit: 1, wave: 0, created_at: 2010 }), "graph_stream");
  gs = h.tt.taskTopReduce(gs, gv("node_start", { node: "scan_b", visit: 1, wave: 0, created_at: 2011 }), "graph_stream");
  const gw = gs.workflowRuns[gs.workflowRuns.length - 1];
  const running = gw.nodes.filter((n) => n.status === "running");
  assert.deepEqual(plain(running.map((n) => n.name)).sort(), ["scan_a", "scan_b"]);
  assert.ok(running.every((n) => n.wave === 0), "parallel nodes share the same wave number");
  assert.equal(gw.nodes.find((n) => n.name === "synthesize").status, "declared");
  gs = h.tt.taskTopReduce(gs, gv("node_start", { node: "scan_c", visit: 1, wave: 0, created_at: 2012 }), "graph_stream");
  assert.equal(gs.workflowRuns[gs.workflowRuns.length - 1].nodes.filter((n) => n.status === "running").length, 3);
  // graph_end closes the run and turns never-reached declared nodes into not_reached.
  gs = h.tt.taskTopReduce(gs, gv("graph_end", { ms: 500, steps: 3, path: ["scan_a", "scan_b", "scan_c"], error: null, created_at: 2500 }), "graph_stream");
  const endedWf = gs.workflowRuns[gs.workflowRuns.length - 1];
  assert.equal(endedWf.status, "done");
  assert.equal(endedWf.nodes.find((n) => n.name === "synthesize").status, "not_reached");
  assert.equal(h.tt.taskTopLayout(gs, 360).bandCols, 2);
  assert.ok(h.tt.taskTopLayout(gs, 360).waveFrames.length >= 1, "workflow waves carry wave frame geometry");
});

test("cancelled/interrupted maps to stopped and never done", () => {
  const h = harness();
  let state = h.tt.taskTopInitial();
  state = h.tt.taskTopReduce(state, { kind: "turn_start", run_id: "run-c", created_at: 1 }, "chat");
  state = h.tt.taskTopReduce(state, { kind: "llm_start", run_id: "run-c", iteration: 1, call_id: "c1", created_at: 2 }, "chat");
  const running = h.tt.taskTopReduce(state, { kind: "run_cancelled", run_id: "run-c", error: "cancelled by user", created_at: 3 }, "chat");
  assert.equal(running.run.status, "stopped");
  assert.equal(running.run.errorKind, "stopped");
  assert.equal(running.run.nodes.find((n) => n.id === "llm:1").status, "stopped");
  let interrupted = h.tt.taskTopInitial();
  interrupted = h.tt.taskTopReduce(interrupted, { kind: "turn_start", run_id: "run-i", created_at: 1 }, "chat");
  interrupted = h.tt.taskTopReduce(interrupted, { kind: "run_interrupted", run_id: "run-i", error: "interrupted", created_at: 2 }, "chat");
  assert.equal(interrupted.run.status, "stopped");
  let doneCancelled = h.tt.taskTopInitial();
  doneCancelled = h.tt.taskTopReduce(doneCancelled, { kind: "turn_start", run_id: "run-d", created_at: 1 }, "chat");
  doneCancelled = h.tt.taskTopReduce(doneCancelled, { kind: "done", run_id: "run-d", error: "cancelled", created_at: 2 }, "chat");
  assert.equal(doneCancelled.run.status, "stopped");
  assert.notEqual(doneCancelled.run.status, "done");
});

test("subagent nodes attach only to a real delegate_task call with parent_call_id", () => {
  const h = harness();
  let state = h.tt.taskTopInitial();
  state = h.tt.taskTopReduce(state, { kind: "turn_start", run_id: "run-s", created_at: 1 }, "chat");
  state = h.tt.taskTopReduce(state, { kind: "tool_start", run_id: "run-s", tool: "delegate_task", call_id: "call-del", iteration: 1, created_at: 2 }, "chat");
  const noParent = h.tt.taskTopReduce(state, { kind: "subagent_start", run_id: "run-s", agent: "pi", model: "m1", created_at: 3 }, "chat");
  assert.equal(noParent, state, "no parent_call_id never fabricates a subagent branch");
  const unknownParent = h.tt.taskTopReduce(state, { kind: "subagent_start", run_id: "run-s", agent: "pi", parent_call_id: "missing", created_at: 3 }, "chat");
  assert.equal(unknownParent, state, "an unattached parent id never fabricates a subagent branch");
  // A non-delegate tool call cannot own a subagent.
  const other = h.tt.taskTopReduce(state, { kind: "tool_start", run_id: "run-s", tool: "calendar", call_id: "call-cal", iteration: 1, created_at: 3 }, "chat");
  const wrongParent = h.tt.taskTopReduce(other, { kind: "subagent_start", run_id: "run-s", agent: "pi", parent_call_id: "call-cal", created_at: 4 }, "chat");
  assert.equal(wrongParent, other, "only delegate_task may spawn a subagent node");

  state = h.tt.taskTopReduce(state, {
    kind: "subagent_start", run_id: "run-s", agent: "pi", parent_call_id: "call-del",
    model: "m1", slug: "delegate-abcd", created_at: 10,
  }, "chat");
  let sub = state.run.nodes.find((n) => n.kind === "subagent");
  assert.ok(sub, "subagent_start with matching parent_call_id creates the node");
  assert.equal(sub.id, "sub:call-del");
  assert.equal(sub.status, "running");
  assert.equal(sub.parentId, "tool:call-del");
  assert.equal(sub.parentCallId, "call-del");
  const spawn = state.run.edges.find((e) => e.kind === "spawn");
  assert.deepEqual(plain([spawn.from, spawn.to, spawn.id]), ["tool:call-del", "sub:call-del", "spawn:tool:call-del:sub:call-del"]);
  state = h.tt.taskTopReduce(state, {
    kind: "subagent_end", run_id: "run-s", agent: "pi", parent_call_id: "call-del",
    status: "done", duration_ms: 42, error: null, workspace_rel: "20261222-1/ws", created_at: 52,
  }, "chat");
  sub = state.run.nodes.find((n) => n.id === "sub:call-del");
  assert.equal(sub.kind, "subagent");
  assert.equal(sub.status, "done");
  assert.equal(sub.durationMs, 42);
  assert.equal(sub.workspaceRel, "20261222-1/ws");
  assert.equal(state.run.nodes.filter((n) => n.kind === "subagent").length, 1, "subagent_end updates the same node");
  assert.equal(state.run.edges.filter((e) => e.kind === "spawn").length, 1, "spawn edge is not duplicated");
});

test("bandColsFor and fitTransform/clampTf/zoom/pan camera math are exact", () => {
  const h = harness();
  const { bandColsFor, fitTransform, clampTf, taskTopZoomAt, taskTopPanBy, taskTopEdgePath, taskTopEdgeGeom } = h.tt;
  assert.equal(bandColsFor(360), 2);
  assert.equal(bandColsFor(720), 4);
  assert.equal(bandColsFor(1200), 4);
  assert.equal(bandColsFor(200), 1);
  assert.equal(bandColsFor(0), 2);

  const fit = fitTransform({ w: 360, h: 500 }, { width: 208, height: 300 });
  assert.equal(fit.k, 1.25, "fit clamps to FIT_MAX_SCALE");
  assert.equal(fit.x, 50);
  assert.equal(fit.y, 62.5);
  const wide = fitTransform({ w: 360, h: 500 }, { width: 100, height: 100 });
  assert.equal(wide.k, 1.25);
  assert.equal(wide.x, 117.5);
  assert.equal(wide.y, 187.5);
  const tiny = fitTransform({ w: 400, h: 400 }, { width: 1000, height: 1000 });
  assert.equal(tiny.k, 0.78, "fit clamps to FIT_MIN_SCALE");
  assert.ok(Math.abs(tiny.x - (400 - 1000 * 0.78) / 2) < 1e-9);
  assert.deepEqual(plain(fitTransform({ w: 0, h: 400 }, { width: 100, height: 100 })), { x: 0, y: 0, k: 1 });

  const clamped = clampTf({ x: 9999, y: 9999, k: 9 }, { w: 400, h: 400 }, { w: 200, h: 200 });
  assert.equal(clamped.k, 1.85);
  assert.equal(clamped.x, 328, "rightmost x keeps 72px visible");
  assert.equal(clamped.y, 328, "bottommost y keeps 72px visible");
  const left = clampTf({ x: -9999, y: -9999, k: 0.01 }, { w: 400, h: 400 }, { w: 200, h: 200 });
  assert.equal(left.k, 0.45);
  assert.ok(Math.abs(left.x - (72 - 200 * 0.45)) < 1e-9);
  assert.ok(Math.abs(left.y - (72 - 200 * 0.45)) < 1e-9);
  const custom = clampTf({ x: 500, y: 500, k: 1 }, { w: 400, h: 400 }, { w: 200, h: 200 }, { margin: 10 });
  assert.equal(custom.x, 390);
  assert.equal(custom.y, 390);

  const zoomed = taskTopZoomAt({ x: 0, y: 0, k: 1 }, 2, { x: 100, y: 50 });
  assert.equal(zoomed.k, 1.85, "zoom clamps to ZOOM_MAX");
  assert.ok(Math.abs(zoomed.x - (100 - 100 * 1.85)) < 1e-9);
  assert.ok(Math.abs(zoomed.y - (50 - 50 * 1.85)) < 1e-9);
  // The world point under the cursor stays under the cursor.
  const worldX = (100 - 0) / 1;
  const worldY = (50 - 0) / 1;
  assert.ok(Math.abs(zoomed.x + worldX * zoomed.k - 100) < 1e-9);
  assert.ok(Math.abs(zoomed.y + worldY * zoomed.k - 50) < 1e-9);
  const out = taskTopZoomAt({ x: 5, y: 7, k: 1 }, 0.1, { x: 50, y: 50 });
  assert.equal(out.k, 0.45, "zoom clamps to ZOOM_MIN");
  assert.deepEqual(plain(taskTopPanBy({ x: 10, y: 20, k: 1.2 }, 5, -7)), { x: 15, y: 13, k: 1.2 });

  const from = { x: 0, y: 0, w: 100, h: 50 };
  const to = { x: 20, y: 200, w: 100, h: 50 };
  assert.deepEqual(plain(taskTopEdgeGeom(from, to)), { x1: 50, y1: 50, x2: 70, y2: 200, stub: 8 });
  assert.equal(taskTopEdgePath(from, to), "M50 50 C50 58 70 192 70 200");
  assert.equal(taskTopEdgePath({ x: 0, y: 0, w: 100, h: 50 }, { x: 20, y: 62, w: 100, h: 50 }), "M50 50 C50 54 70 58 70 62");
});

test("taskTopLayout keeps nodes inside bounds, uses two columns at 360px and derives edge paths", () => {
  const h = harness();
  const state = sequentialState(h);
  const layout = h.tt.taskTopLayout(state, 360);
  assert.equal(layout.bandCols, 2);
  assert.equal(layout.mode, "turn");
  assert.deepEqual(plain(layout.nodes.map((n) => n.id)), ["run-1", "llm:1", "tool:call-1", "llm:2"]);
  for (const node of layout.nodes) {
    for (const key of ["x", "y", "w", "h"]) assert.ok(Number.isFinite(node[key]), `${node.id}.${key}`);
    assert.ok(node.x >= 0 && node.y >= 0, `${node.id} starts inside the padded canvas`);
    assert.ok(node.x + node.w <= layout.width + 1e-6, `${node.id} right edge within canvas`);
    assert.ok(node.y + node.h <= layout.height + 1e-6, `${node.id} bottom edge within canvas`);
    assert.equal(node.w, 184);
  }
  // With two columns, sequential children fill a row of two before wrapping.
  const llm1 = layout.boxes["llm:1"], tool = layout.boxes["tool:call-1"], llm2 = layout.boxes["llm:2"];
  assert.equal(llm1.y, tool.y, "first two children share the first band row");
  assert.ok(llm2.y > llm1.y, "third child wraps to the next band row");
  assert.ok(tool.x > llm1.x);
  assert.equal(layout.edges.length, 3);
  for (const edge of layout.edges) {
    assert.match(edge.d, /^M[-\d.]+ [-\d.]+ C/);
    assert.ok(Number.isFinite(edge.x1) && Number.isFinite(edge.y2));
  }
  assert.equal(layout.width > 0 && layout.height > 0, true);
  // Narrow/tall content never collides horizontally: boxes don't overlap.
  const boxes = layout.nodes.map((n) => layout.boxes[n.id]);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    assert.equal(overlap, false, `boxes ${i} and ${j} overlap`);
  }
  // A wider container gets more columns (4 at 720).
  const wideLayout = h.tt.taskTopLayout(state, 720);
  assert.equal(wideLayout.bandCols, 4);
});

test("fold settled stable id fold:<parentId>:done survives member changes", () => {
  const h = harness();
  const state = sequentialState(h);
  const folded = h.tt.taskTopFoldSettled(state);
  assert.equal(folded.run.nodes.length, 1);
  const fold = folded.run.nodes[0];
  assert.equal(fold.kind, "fold");
  assert.equal(fold.id, "fold:run-1:done");
  assert.equal(fold.parentId, "run-1");
  assert.equal(fold.status, "done");
  assert.equal(fold.count, 3);
  assert.deepEqual(plain(fold.memberIds), ["llm:1", "tool:call-1", "llm:2"]);
  assert.deepEqual(plain(folded.run.edges.map((e) => [e.from, e.to, e.kind])), [["run-1", "fold:run-1:done", "sequence"]]);

  // Add one more settled step before folding: same fold id, updated member list.
  let more = sequentialState(h);
  more = h.tt.taskTopReduce(more, { kind: "tool_start", run_id: "run-1", tool: "list_events", call_id: "call-2", iteration: 2, created_at: 1800 }, "chat");
  more = h.tt.taskTopReduce(more, { kind: "tool", run_id: "run-1", tool: "list_events", call_id: "call-2", status: "ok", duration_ms: 9, created_at: 1809 }, "chat");
  const foldedMore = h.tt.taskTopFoldSettled(more);
  const fold2 = foldedMore.run.nodes[0];
  assert.equal(fold2.id, "fold:run-1:done", "fold group id depends only on parent id");
  assert.equal(fold2.count, 4);
  assert.ok(fold2.memberIds.includes("tool:call-2"));
  // Same fold id across a fresh run with the same parent; a different parent gets its own id.
  const stateB = sequentialState(h, "run-1");
  assert.equal(h.tt.taskTopFoldSettled(stateB).run.nodes[0].id, "fold:run-1:done");
  const stateC = sequentialState(h, "run-2");
  assert.equal(h.tt.taskTopFoldSettled(stateC).run.nodes[0].id, "fold:run-2:done");
  // An active run is never folded.
  let active = h.tt.taskTopInitial();
  active = h.tt.taskTopReduce(active, { kind: "turn_start", run_id: "run-a", created_at: 1 }, "chat");
  active = h.tt.taskTopReduce(active, { kind: "llm_start", run_id: "run-a", iteration: 1, call_id: "c1", created_at: 2 }, "chat");
  const notFolded = h.tt.taskTopFoldSettled(active);
  assert.equal(notFolded.run.nodes.some((n) => n.kind === "fold"), false);
});

test("equal signatures suppress republishing and text deltas do not thrash the model", () => {
  const h = harness();
  let state = h.tt.taskTopInitial();
  state = h.tt.taskTopReduce(state, { kind: "turn_start", run_id: "run-sig", created_at: 1 }, "chat");
  state = h.tt.taskTopReduce(state, { kind: "llm_start", run_id: "run-sig", iteration: 1, call_id: "c1", model: "m1", created_at: 2 }, "chat");
  state = h.tt.taskTopReduce(state, { kind: "text", run_id: "run-sig", delta: "Hello", created_at: 10 }, "chat");
  assert.equal(state.run.phase, "streaming");
  const sig = h.tt.taskTopSignature(state);
  const next = h.tt.taskTopReduce(state, { kind: "text", run_id: "run-sig", delta: " world", created_at: 20 }, "chat");
  assert.equal(h.tt.taskTopSignature(next), sig, "a streaming text delta leaves the signature unchanged");
  assert.equal(next.run.nodes.length, state.run.nodes.length);
  assert.equal(next.lastEventAt, 20, "freshness timestamp still advances");
  assert.equal(next.eventSeq, state.eventSeq + 1);
  const clone = JSON.parse(JSON.stringify(state));
  assert.equal(h.tt.taskTopSignature(clone), sig, "equal-valued models produce equal signatures");
  // Key insertion order does not change the signature.
  const reordered = { workflowRuns: state.workflowRuns, run: state.run, recentRuns: state.recentRuns, workflows: state.workflows, eventSeq: state.eventSeq, lastEventAt: state.lastEventAt, schema: state.schema };
  assert.equal(h.tt.taskTopSignature(reordered), sig);
  const changed = h.tt.taskTopReduce(state, { kind: "tool_start", run_id: "run-sig", tool: "calendar", call_id: "c9", iteration: 1, created_at: 30 }, "chat");
  assert.notEqual(h.tt.taskTopSignature(changed), sig, "a real new step changes the signature");
  // Rendering helpers consume the same model: RunLine is an ordered list and
  // every task node is present in the RunTree outline.
  const line = h.tt.runLineHtml(state);
  assert.match(line, /<ol/);
  assert.match(line, /m1/);
  assert.match(line, /data-node-id="llm:1"/);
  assert.doesNotMatch(line, /defined\(/);
  const tree = h.tt.runTreeHtml(changed);
  assert.match(tree, /role="tree"/);
  assert.match(tree, /calendar/);
});

test("explicit tool verdict beats words in the output body", () => {
  const h = harness();
  assert.equal(h.tt.ttToolStatus({ status: "ok", ok: true, output: "Error: a title, not a verdict" }), "done");
  assert.equal(h.tt.ttToolStatus({ ok: true, output: "Error rate: 0.2%" }), "done");
  assert.equal(h.tt.ttToolStatus({ ok: false, output: "All good." }), "error");
  assert.equal(h.tt.ttToolStatus({ denied: true, ok: false, output: "A plugin stopped it" }), "error");
  assert.equal(h.tt.ttToolStatus({ output: "Error: legacy" }), "error");
  assert.equal(h.tt.ttToolStatus({ output: "File: notes\nfailed jobs were discussed" }), "done");
});
