// Run with: node --test desktop/tests/runflow.test.mjs
// runflow.js is a classic dashboard script; drive it with tiny DOM stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/runflow.js"), "utf8");

function harness() {
  const watchers = [];
  const root = { innerHTML: "" };
  const ctx = {
    console, Math, Date, Number, String, Object, Array,
    window: { lingxiDaemonMode: false },
    turnWatchers: watchers,
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    langZh: () => false,
    renderMarkdown: (s) => String(s),
    document: { getElementById: (id) => (id === "runflow" ? root : null) },
  };
  vm.runInNewContext(source + "\n;globalThis.__runflow = RUNFLOW;", ctx, { filename: "runflow.js" });
  return { ctx, watchers, root };
}

test("runflow starts per turn and renders only values carried by events", () => {
  const h = harness();
  assert.equal(h.watchers.length, 1);
  const idle = h.ctx.runFlowCard();
  assert.match(idle, /Live run flow/);
  assert.match(idle, /id="rf-status" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(idle, /no LLM call counted yet/);

  h.ctx.runFlowBegin("how many meetings tomorrow?", "dashboard");
  const on = h.watchers[0];
  on({ kind: "gate", decision: "retrieve", reason: "calendar question" });
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 120, out: 18 } });
  on({ kind: "tool", tool: "list_events", duration_ms: 12, output: "2 events", call_id: "c1" });
  on({ kind: "text", delta: "Checking your calendar" });
  on({ kind: "llm", iteration: 2, stop_reason: "end_turn", usage: { in: 340, out: 42 }, duration_ms: 820, ttft_ms: 140, context: { messages: 2, chars: 2500 } });
  assert.equal(h.ctx.__runflow.active, true);
  assert.match(h.root.innerHTML, /rf-running/);
  assert.match(h.root.innerHTML, /2 call\(s\)/);
  assert.match(h.root.innerHTML, /last sent: 2 messages · 2\.5k chars \(characters, not a token estimate\)/);
  assert.match(h.root.innerHTML, /2 call\(s\) · end_turn · 820ms · first token 140ms/);
  assert.match(h.root.innerHTML, /1 tool call\(s\) · list_events · last 12ms/);
  on({ kind: "done", reply: "You have 2 meetings.", iterations: 2, latency_ms: 1500, model: "claude-test", usage: { in: 340, out: 42 } });

  assert.equal(h.ctx.__runflow.active, false);
  assert.equal(h.ctx.__runflow.error, null);
  assert.equal(h.ctx.__runflow.llms.length, 2);
  assert.equal(h.ctx.__runflow.tools.length, 1);
  const html = h.ctx.runFlowCard();
  assert.match(html, /rf-done/);
  assert.match(html, /claude-test/);
  assert.match(html, /1\.5s/);
  assert.match(html, /dashboard · 1\.5s · 2 iter/);
  assert.match(html, /input tokens by LLM call: 120 → 340 \(2 calls\)/);
  assert.match(html, /You have 2 meetings\./);
  assert.match(html, /Memory gate · retrieve/);
  assert.doesNotMatch(html, /\d+(\.\d+)?%/, "no fabricated window percentage");
  assert.match(h.root.innerHTML, /rf-done/, "live region refreshed in place");
});

test("a new turn resets prior flow; errors are shown without pretending success", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("first", "daemon");
  on({ kind: "llm", iteration: 1, stop_reason: "end_turn", usage: { in: 50, out: 5 } });
  on({ kind: "done", reply: "first reply", latency_ms: 900, model: "m1" });
  assert.match(h.ctx.runFlowCard(), /first reply/);

  h.ctx.runFlowBegin("second", "daemon");
  assert.equal(h.ctx.__runflow.llms.length, 0);
  assert.equal(h.ctx.__runflow.iterations, 0, "iteration count must not leak from previous turn");
  assert.equal(h.ctx.__runflow.reply, "");
  assert.equal(h.ctx.__runflow.active, true);
  on({ kind: "done", error: "provider timed out" });
  const html = h.ctx.runFlowCard();
  assert.match(html, /rf-error/);
  assert.match(html, /provider timed out/);
  assert.doesNotMatch(html, /first reply/);
});

test("missing provider token counts stay unknown rather than showing zero-percent truthiness", () => {
  const h = harness();
  h.ctx.runFlowBegin("x", "dashboard");
  h.watchers[0]({ kind: "llm", iteration: 1, stop_reason: "end_turn", usage: {} });
  h.watchers[0]({ kind: "done", reply: "ok", latency_ms: 200 });
  const html = h.ctx.runFlowCard();
  assert.match(html, /provider did not report input tokens/);
  assert.doesNotMatch(html, /0 → 0/, "unknown counts do not masquerade as a real zero-to-zero trend");
});

test("late events after done never resurrect the flow, and an unfinished turn can be ended explicitly", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("first", "dashboard");
  on({ kind: "llm", iteration: 1, stop_reason: "end_turn", usage: { in: 10, out: 2 } });
  on({ kind: "done", reply: "final", latency_ms: 100 });
  on({ kind: "text", delta: "late token" });
  on({ kind: "tool", tool: "late_tool", output: "x" });
  assert.equal(h.ctx.__runflow.active, false);
  assert.equal(h.ctx.__runflow.reply, "final");
  assert.equal(h.ctx.__runflow.stream, "");
  assert.equal(h.ctx.__runflow.tools.length, 0);

  h.ctx.runFlowBegin("aborted", "dashboard");
  on({ kind: "text", delta: "partial" });
  h.ctx.runFlowEnd({ error: "stopped" });
  assert.equal(h.ctx.__runflow.active, false);
  assert.match(h.ctx.runFlowCard(), /rf-error/);
});

test("a draft before a tool is discarded, and one final reply is shown after done", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("search", "daemon");
  on({ kind: "text", delta: "Let me look. " });
  assert.match(h.ctx.runFlowCard(), /Let me look\./);
  on({ kind: "tool", tool: "search_web", output: "ok", duration_ms: 9 });
  assert.equal(h.ctx.__runflow.stream, "");
  on({ kind: "text", delta: "Answer." });
  on({ kind: "done", reply: "Final answer.", latency_ms: 500 });
  const html = h.ctx.runFlowCard();
  assert.equal((html.match(/Final answer\./g) || []).length, 1);
  assert.doesNotMatch(html, /Let me look\./);
  assert.match(html, /id="rf-stream" hidden/, "the streaming region is hidden once done");
  assert.equal(h.ctx.__runflow.stream, "");
});

test("a missing token count is not plotted as zero alongside real counts", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("mixed", "dashboard");
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 120, out: 4 } });
  on({ kind: "llm", iteration: 2, stop_reason: "end_turn", usage: {} });
  on({ kind: "done", reply: "done" });
  const html = h.ctx.runFlowCard();
  assert.match(html, /input tokens by LLM call: 120 → \?, 1 unknown \(2 calls\)/);
  assert.equal((html.match(/<circle /g) || []).length, 1, "only the known call gets a data point");
  assert.doesNotMatch(html, /120 → 0/);
});

test("tool status summary exposes failures and marks duration as last, not total", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("tools", "dashboard");
  on({ kind: "tool", tool: "a", output: "ok", duration_ms: 5 });
  on({ kind: "tool", tool: "b", output: "Error: denied", duration_ms: 17 });
  on({ kind: "done", reply: "x" });
  const html = h.ctx.runFlowCard();
  assert.match(html, /2 tool call\(s\) · b · 1 failed\/denied · last 17ms/);
});

test("a done event carrying both error and reply shows only the error state", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("x", "daemon");
  on({ kind: "done", error: "provider failed", reply: "partial stale draft" });
  const html = h.ctx.runFlowCard();
  assert.match(html, /rf-error/);
  assert.match(html, /provider failed/);
  assert.doesNotMatch(html, /partial stale draft/);
  assert.match(html, /id="rf-final" hidden/);
});

test("explicit null timing is unknown, never rendered as zero milliseconds", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("x", "daemon");
  on({ kind: "llm", iteration: 1, stop_reason: "end_turn", usage: { in: 10, out: 2 }, duration_ms: null, ttft_ms: null });
  assert.doesNotMatch(h.ctx.runFlowCard(), /0ms/);
  on({ kind: "done", reply: "ok" });
  assert.doesNotMatch(h.ctx.runFlowCard(), /0ms/);
});

test("unknown token calls break the sparkline instead of connecting across a fake zero", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("gaps", "dashboard");
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 120, out: 3 } });
  on({ kind: "llm", iteration: 2, stop_reason: "tool_use", usage: { in: 150, out: 4 } });
  on({ kind: "llm", iteration: 3, stop_reason: "tool_use", usage: {} });
  on({ kind: "llm", iteration: 4, stop_reason: "end_turn", usage: { in: 240, out: 5 } });
  on({ kind: "done", reply: "ok" });
  const html = h.ctx.runFlowCard();
  assert.equal((html.match(/<circle /g) || []).length, 3, "unknown call gets no point");
  assert.equal((html.match(/<polyline /g) || []).length, 1, "only the two adjacent known calls are joined");
  assert.match(html, /input tokens by LLM call: 120 → 150 → \? → 240, 1 unknown \(4 calls\)/);
});

test("more than six calls still lists every input-token value in the context label", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("many", "dashboard");
  const seq = [100, 200, 150, 900, 300, 310, 320, 330];
  seq.forEach((v, i) => on({ kind: "llm", iteration: i + 1, stop_reason: "tool_use", usage: { in: v, out: 1 } }));
  on({ kind: "done", reply: "ok" });
  const html = h.ctx.runFlowCard();
  assert.match(html, /input tokens by LLM call: 100 → 200 → 150 → 900 → 300 → 310 → 320 → 330 \(8 calls\)/);
  assert.match(html, /900/, "middle peak is not hidden by first/last summary");
});

test("a route event recorded by runflow is visible in the gateway/gate summary", () => {
  const h = harness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("route me", "daemon");
  on({ kind: "gate", decision: "retrieve" });
  on({ kind: "route", target: "full", workflow: "triage", reason: "needs tools" });
  on({ kind: "done", reply: "ok" });
  assert.match(h.ctx.runFlowCard(), /Memory gate · retrieve · route triage/);
  assert.match(h.ctx.runFlowCard(), /route reason: needs tools/);
});

// --- WP-5b: the RUNFLOW contract used by palette.js and contextviz.js -------

// Same classic-script harness as above, with optional document.body classes
// and listener spies so the refresh notifications can be observed.
function contractHarness(options = {}) {
  const root = { innerHTML: "" };
  const watchers = [];
  const ctx = {
    console, Math, Date, Number, String, Object, Array,
    window: { lingxiDaemonMode: false },
    turnWatchers: watchers,
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    langZh: () => false,
    renderMarkdown: (s) => String(s),
  };
  if (options.withDocument !== false) {
    const body = options.body !== undefined
      ? options.body
      : { classList: { contains: (name) => (options.bodyClasses || []).includes(name) } };
    ctx.document = { getElementById: (id) => (id === "runflow" ? root : null), body };
  }
  if (options.updateChatTelemetry) ctx.updateChatTelemetry = options.updateChatTelemetry;
  if (options.contextVizRefresh) ctx.contextVizRefresh = options.contextVizRefresh;
  vm.runInNewContext(source + "\n;globalThis.__runflow = RUNFLOW;", ctx, { filename: "runflow.js" });
  return { ctx, watchers, root };
}

function rfPlain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("contract: begin resets stage, run_id, inFlight and trimmed and seeds an optional run id", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("first", "daemon");
  assert.equal(h.ctx.__runflow.active, true);
  assert.equal(h.ctx.__runflow.stage, "gate");
  assert.equal(h.ctx.__runflow.run_id, "");
  assert.equal(h.ctx.__runflow.inFlight, null);
  assert.deepEqual(rfPlain(h.ctx.__runflow.trimmed), []);
  assert.equal(h.ctx.__runflow.gateway, "daemon");

  on({ kind: "llm_start", run_id: "run-old", iteration: 1, context: { messages: 1, chars: 10 }, trimmed: [{ reason: "shrink", call_id: "c1", before_chars: 20, after_chars: 10 }] });
  on({ kind: "done", reply: "old reply", latency_ms: 50 });
  assert.equal(h.ctx.__runflow.run_id, "run-old");
  assert.equal(h.ctx.__runflow.trimmed.length, 1);
  assert.equal(h.ctx.__runflow.reply, "old reply");

  h.ctx.runFlowBegin("second", "dashboard", "run-seed");
  const rf = h.ctx.__runflow;
  assert.equal(rf.active, true);
  assert.equal(rf.stage, "gate");
  assert.equal(rf.run_id, "run-seed");
  assert.equal(rf.inFlight, null);
  assert.deepEqual(rfPlain(rf.trimmed), []);
  assert.deepEqual(rfPlain(rf.llms), []);
  assert.deepEqual(rfPlain(rf.tools), []);
  assert.equal(rf.reply, "");
  assert.equal(rf.error, null);
  assert.equal(rf.stream, "");
  assert.equal(rf.iterations, 0);
  assert.equal(rf.ended, 0);
  assert.equal(rf.gate, null);
  assert.equal(rf.route, null);
  assert.equal(rf.gateway, "dashboard");
  assert.equal(rf.prompt, "second");

  h.ctx.runFlowBegin("third", "daemon");
  assert.equal(h.ctx.__runflow.run_id, "", "a turn without a run id must not inherit the previous one");
  assert.equal(h.ctx.__runflow.inFlight, null);
});

test("contract: llm_start opens a provisional call with context and trimmed work", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("hello", "dashboard");
  on({ kind: "gate", decision: "retrieve" });
  assert.equal(h.ctx.__runflow.stage, "gate");
  const layers = { system: 1000, tools: 400, memory: 200, results: 800, chat: 100 };
  on({ kind: "llm_start", run_id: "run-1", iteration: 1, model: "claude-test", context: { messages: 3, chars: 2500, layers, accounting: "estimated" } });

  const rf = h.ctx.__runflow;
  assert.equal(rf.active, true);
  assert.equal(rf.stage, "llm");
  assert.equal(rf.run_id, "run-1");
  assert.equal(rf.inFlight.kind, "llm");
  assert.equal(rf.inFlight.iteration, 1);
  assert.equal(rf.inFlight.call_id, "");
  assert.ok(typeof rf.inFlight.startedAt === "number" && rf.inFlight.startedAt > 0);
  assert.equal(rf.inFlight.context.chars, 2500);
  assert.equal(rf.inFlight.context.messages, 3);
  assert.equal(rf.model, "claude-test");
  assert.equal(rf.llms.length, 1);
  const call = rf.llms[0];
  assert.equal(call.pending, true);
  assert.equal(call.iteration, 1);
  assert.equal(call.model, "claude-test");
  assert.equal(call.stop_reason, "");
  assert.equal(call.in, null);
  assert.equal(call.out, null);
  assert.equal(call.duration_ms, null);
  assert.equal(call.ttft_ms, null);
  assert.equal(call.context_messages, 3);
  assert.equal(call.context_chars, 2500);
  assert.deepEqual(rfPlain(call.context_layers), layers);
  assert.equal(call.accounting, "estimated");

  let html = h.ctx.runFlowCard();
  assert.match(html, /first LLM call in flight #1/);
  assert.match(html, /first LLM call in flight, no result reported yet/);
  assert.match(html, /last sent: 3 messages · 2\.5k chars \(characters, not a token estimate\)/);
  assert.doesNotMatch(html, /no LLM call counted yet/);
  assert.doesNotMatch(html, /<circle /, "a provisional call is not plotted as a completed count");
  assert.doesNotMatch(html, /\d+(?:\.\d+)?\s*%/);

  // A repeated start for the same pending iteration updates that slot instead of adding a call.
  on({ kind: "llm_start", iteration: 1, model: "claude-test", context: { messages: 4, chars: 2600, layers: { system: 1000 }, accounting: "estimated" } });
  assert.equal(h.ctx.__runflow.llms.length, 1);
  assert.equal(h.ctx.__runflow.llms[0].pending, true);
  assert.equal(h.ctx.__runflow.llms[0].context_messages, 4);
  assert.equal(h.ctx.__runflow.llms[0].context_layers.system, 1000);
});

test("contract: llm completion fills the provisional entry, clears in-flight and keeps start context when the completion omits it", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("hello", "dashboard");
  const layers = { system: 1000, tools: 400, memory: 200, results: 800, chat: 100 };
  on({ kind: "llm_start", run_id: "run-1", iteration: 1, model: "claude-test", context: { messages: 3, chars: 2500, layers, accounting: "estimated" } });
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 1200, out: 80 }, duration_ms: 820, ttft_ms: 140, model: "claude-test", context: { messages: 4, chars: 3000, layers: { system: 1100, tools: 450, memory: 200, results: 1100, chat: 150 }, accounting: "estimated" } });

  const rf = h.ctx.__runflow;
  assert.equal(rf.llms.length, 1, "the provisional entry is filled in, not duplicated");
  const first = rf.llms[0];
  assert.equal(first.pending, false);
  assert.equal(first.iteration, 1);
  assert.equal(first.stop_reason, "tool_use");
  assert.equal(first.in, 1200);
  assert.equal(first.out, 80);
  assert.equal(first.duration_ms, 820);
  assert.equal(first.ttft_ms, 140);
  assert.equal(first.context_messages, 4);
  assert.equal(first.context_chars, 3000);
  assert.equal(first.context_layers.results, 1100);
  assert.equal(first.accounting, "estimated");
  assert.equal(first.model, "claude-test");
  assert.equal(rf.inFlight, null);
  assert.equal(rf.stage, "llm");
  let html = h.ctx.runFlowCard();
  assert.match(html, /1 call\(s\) · tool_use · 820ms · first token 140ms/);
  assert.equal((html.match(/<circle /g) || []).length, 1);
  assert.doesNotMatch(html, /in flight/i);

  // Second call: its completion omits context and model, so the values carried
  // by its own start event stay attached to that call.
  const secondLayers = { system: 1200, tools: 500, memory: 250, results: 1200, chat: 200 };
  on({ kind: "llm_start", run_id: "run-1", iteration: 2, model: "claude-test", context: { messages: 5, chars: 3350, layers: secondLayers, accounting: "estimated" } });
  assert.equal(h.ctx.__runflow.llms.length, 2);
  assert.equal(h.ctx.__runflow.llms[1].pending, true);
  assert.equal(h.ctx.__runflow.inFlight.kind, "llm");
  assert.equal(h.ctx.__runflow.inFlight.iteration, 2);
  assert.equal(h.ctx.__runflow.inFlight.call_id, "");
  on({ kind: "llm", iteration: 2, stop_reason: "end_turn", usage: { in: 1400, out: 30 }, duration_ms: 640, ttft_ms: 90, model: "claude-test" });
  assert.equal(h.ctx.__runflow.llms.length, 2);
  const second = h.ctx.__runflow.llms[1];
  assert.equal(second.pending, false);
  assert.equal(second.in, 1400);
  assert.equal(second.out, 30);
  assert.equal(second.stop_reason, "end_turn");
  assert.equal(second.duration_ms, 640);
  assert.equal(second.ttft_ms, 90);
  assert.equal(second.context_messages, 5);
  assert.equal(second.context_chars, 3350);
  assert.deepEqual(rfPlain(second.context_layers), secondLayers);
  assert.equal(second.accounting, "estimated");
  assert.equal(second.model, "claude-test");
  assert.equal(h.ctx.__runflow.llms[0].context_messages, 4, "the first call's context is not overwritten");
  assert.equal(h.ctx.__runflow.inFlight, null);
  html = h.ctx.runFlowCard();
  assert.match(html, /2 call\(s\) · end_turn · 640ms · first token 90ms/);
  assert.equal((html.match(/<circle /g) || []).length, 2);
  assert.match(html, /input tokens by LLM call: 1\.2k → 1\.4k \(2 calls\)/);
});

test("contract: llm_start validates trimmed records and dedupes them across start events", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("trim", "dashboard");
  const first = { reason: "shrink", call_id: "c1", before_chars: 3000, after_chars: 2500 };
  const second = { reason: "cap", call_id: "c2", before_chars: "900", after_chars: "600" };
  on({
    kind: "llm_start", iteration: 1,
    trimmed: [
      first, { ...first }, second,
      { reason: "", call_id: "bad-reason", before_chars: 100, after_chars: 50 },
      { reason: "no-call-id", call_id: "", before_chars: 100, after_chars: 50 },
      { reason: "numeric-call-id", call_id: 7, before_chars: 100, after_chars: 50 },
      { reason: "no-before", call_id: "c3", after_chars: 50 },
      { reason: "no-after", call_id: "c4", before_chars: 100 },
      { reason: "non-numeric", call_id: "c5", before_chars: "many", after_chars: 5 },
      { reason: "infinite", call_id: "c6", before_chars: Infinity, after_chars: 5 },
      null, undefined, "trimmed",
    ],
  });
  assert.deepEqual(rfPlain(h.ctx.__runflow.trimmed), [
    { reason: "shrink", call_id: "c1", before_chars: 3000, after_chars: 2500 },
    { reason: "cap", call_id: "c2", before_chars: 900, after_chars: 600 },
  ]);
  const third = { reason: "count", call_id: "c7", before_chars: 400, after_chars: 320 };
  on({ kind: "llm_start", iteration: 2, trimmed: [first, third] });
  assert.deepEqual(rfPlain(h.ctx.__runflow.trimmed), [
    { reason: "shrink", call_id: "c1", before_chars: 3000, after_chars: 2500 },
    { reason: "cap", call_id: "c2", before_chars: 900, after_chars: 600 },
    { reason: "count", call_id: "c7", before_chars: 400, after_chars: 320 },
  ]);
  // A non-list or omitted trimmed payload leaves the records untouched.
  on({ kind: "llm_start", iteration: 3, trimmed: "not-a-list" });
  assert.equal(h.ctx.__runflow.trimmed.length, 3);
  assert.doesNotThrow(() => on({ kind: "llm_start", iteration: 4 }));
  assert.equal(h.ctx.__runflow.trimmed.length, 3);
});

test("contract: tool_start marks a named tool in flight but only a completed tool event grows tools[]", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("use a tool", "dashboard");
  on({ kind: "llm_start", iteration: 1, model: "claude-test", context: { messages: 1, chars: 100 } });
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 100, out: 10 } });
  on({ kind: "tool_start", tool: "calendar", iteration: 2, args: { query: "private meeting title" } });

  const rf = h.ctx.__runflow;
  assert.equal(rf.stage, "tool");
  assert.equal(rf.inFlight.kind, "tool");
  assert.equal(rf.inFlight.tool, "calendar");
  assert.equal(rf.inFlight.iteration, 2);
  assert.equal(rf.inFlight.call_id, "");
  assert.ok(typeof rf.inFlight.startedAt === "number" && rf.inFlight.startedAt > 0);
  assert.equal(rf.tools.length, 0, "a started tool is not a completed tool");
  assert.doesNotMatch(JSON.stringify(rf), /private meeting title|"args"/, "tool arguments are not kept");
  let html = h.ctx.runFlowCard();
  assert.match(html, /tool in flight: calendar #2/);
  assert.doesNotMatch(html, /1 tool call\(s\)/);

  on({ kind: "tool", tool: "calendar", output: "2 events", duration_ms: 12, call_id: "tc1" });
  assert.equal(rf.stage, "llm");
  assert.equal(rf.inFlight, null);
  assert.equal(rf.tools.length, 1);
  assert.deepEqual(rfPlain(rf.tools[0]), { tool: "calendar", status: "ok", duration_ms: 12, call_id: "tc1" });
  html = h.ctx.runFlowCard();
  assert.match(html, /1 tool call\(s\) · calendar · last 12ms/);
  assert.doesNotMatch(html, /tool in flight/);

  // A failed completion is still a completion and clears the flight record.
  on({ kind: "tool_start", tool: "search_web", iteration: 3 });
  assert.equal(rf.tools.length, 1);
  on({ kind: "tool", tool: "search_web", output: "Error: denied", duration_ms: 5 });
  assert.equal(rf.tools.length, 2);
  assert.equal(rf.tools[1].status, "error");
  assert.equal(rf.inFlight, null);
});

test("contract: done records done or error, clears in-flight, and every later event is ignored", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("finish", "dashboard");
  on({ kind: "gate", decision: "direct" });
  on({ kind: "llm_start", run_id: "run-7", iteration: 1, context: { messages: 1, chars: 80, layers: { system: 80 } }, trimmed: [{ reason: "shrink", call_id: "c1", before_chars: 200, after_chars: 80 }] });
  on({ kind: "tool_start", tool: "calendar", iteration: 1 });
  on({ kind: "done", reply: "All done.", latency_ms: 1200, model: "claude-test", iterations: 2 });

  let rf = h.ctx.__runflow;
  assert.equal(rf.active, false);
  assert.equal(rf.stage, "done");
  assert.equal(rf.error, null);
  assert.equal(rf.reply, "All done.");
  assert.equal(rf.inFlight, null);
  assert.ok(rf.ended > 0);
  assert.equal(rf.run_id, "run-7");
  assert.equal(rf.trimmed.length, 1);
  const frozen = JSON.stringify(rf);
  const frozenHtml = h.ctx.runFlowCard();

  const late = [
    { kind: "llm_start", run_id: "run-late", iteration: 2, context: { messages: 9, chars: 9999 }, trimmed: [{ reason: "late", call_id: "late", before_chars: 10, after_chars: 5 }] },
    { kind: "tool_start", tool: "late_tool", iteration: 2 },
    { kind: "tool", tool: "late_tool", output: "late", duration_ms: 1 },
    { kind: "llm", iteration: 2, usage: { in: 5, out: 1 }, context: { messages: 9, chars: 9999 } },
    { kind: "gate", decision: "retrieve" },
    { kind: "route", target: "late" },
    { kind: "text", delta: "late" },
    { kind: "done", reply: "late reply", error: "late error" },
  ];
  for (const ev of late) on(ev);
  assert.equal(JSON.stringify(h.ctx.__runflow), frozen, "late events mutate nothing after done");
  assert.equal(h.ctx.runFlowCard(), frozenHtml);

  h.ctx.runFlowBegin("fail", "daemon");
  on({ kind: "llm_start", run_id: "run-8", iteration: 1, context: { messages: 2, chars: 200 } });
  on({ kind: "tool_start", tool: "calendar", iteration: 1 });
  on({ kind: "done", error: "provider timed out", reply: "stale draft" });
  rf = h.ctx.__runflow;
  assert.equal(rf.active, false);
  assert.equal(rf.stage, "error");
  assert.equal(rf.error, "provider timed out");
  assert.equal(rf.reply, "", "an error never presents a stale reply as success");
  assert.equal(rf.inFlight, null);
  const html = h.ctx.runFlowCard();
  assert.match(html, /rf-error/);
  assert.match(html, /provider timed out/);
  assert.doesNotMatch(html, /stale draft/);
});

test("contract: runFlowRefresh notifies chat telemetry only in chat mode and contextVizRefresh whenever defined", () => {
  const calls = [];
  const chat = contractHarness({
    bodyClasses: ["mode-chat"],
    updateChatTelemetry: () => calls.push("telemetry"),
    contextVizRefresh: () => calls.push("viz"),
  });
  chat.ctx.runFlowRefresh();
  assert.deepEqual(calls, ["telemetry", "viz"]);
  chat.ctx.runFlowBegin("hi", "dashboard");
  assert.deepEqual(calls, ["telemetry", "viz", "telemetry", "viz"]);
  calls.length = 0;
  chat.watchers[0]({ kind: "llm_start", iteration: 1, context: { messages: 1, chars: 10 } });
  assert.deepEqual(calls, ["telemetry", "viz"]);

  const other = contractHarness({
    bodyClasses: ["mode-observability"],
    updateChatTelemetry: () => calls.push("telemetry"),
    contextVizRefresh: () => calls.push("viz"),
  });
  calls.length = 0;
  other.ctx.runFlowRefresh();
  other.ctx.runFlowBegin("hi", "dashboard");
  other.watchers[0]({ kind: "tool_start", tool: "calendar" });
  assert.deepEqual(calls, ["viz", "viz", "viz"], "the hero still refreshes outside chat; chat telemetry does not");

  // No document.body: skip chat telemetry safely, still refresh the hero.
  calls.length = 0;
  const noBody = contractHarness({
    body: null,
    updateChatTelemetry: () => calls.push("telemetry"),
    contextVizRefresh: () => calls.push("viz"),
  });
  assert.doesNotThrow(() => noBody.ctx.runFlowRefresh());
  assert.deepEqual(calls, ["viz"]);

  // No document at all: same.
  calls.length = 0;
  const noDocument = contractHarness({
    withDocument: false,
    updateChatTelemetry: () => calls.push("telemetry"),
    contextVizRefresh: () => calls.push("viz"),
  });
  assert.doesNotThrow(() => noDocument.ctx.runFlowBegin("hi", "dashboard"));
  assert.deepEqual(calls, ["viz"]);

  // No listeners defined: pages without palette or contextviz stay safe.
  const bare = contractHarness({ bodyClasses: ["mode-chat"] });
  assert.doesNotThrow(() => bare.ctx.runFlowBegin("hi", "dashboard"));
  assert.doesNotThrow(() => bare.ctx.runFlowOnEvent({ kind: "llm_start", iteration: 1, context: { messages: 1, chars: 10 } }));
  assert.equal(bare.ctx.__runflow.llms.length, 1);
});

test("contract: a throwing chat telemetry or context refresh never breaks the run card update", () => {
  let teleCalls = 0, vizCalls = 0;
  const h = contractHarness({
    bodyClasses: ["mode-chat"],
    updateChatTelemetry: () => { teleCalls++; throw new Error("telemetry exploded"); },
    contextVizRefresh: () => { vizCalls++; throw new Error("hero exploded"); },
  });
  assert.doesNotThrow(() => h.ctx.runFlowBegin("still works", "dashboard"));
  assert.equal(teleCalls, 1);
  assert.equal(vizCalls, 1);
  assert.doesNotThrow(() => h.watchers[0]({ kind: "llm_start", run_id: "run-x", iteration: 1, context: { messages: 2, chars: 200 } }));
  assert.equal(teleCalls, 2);
  assert.equal(vizCalls, 2);
  const rf = h.ctx.__runflow;
  assert.equal(rf.stage, "llm");
  assert.equal(rf.run_id, "run-x");
  assert.equal(rf.llms.length, 1);
  assert.match(h.root.innerHTML, /first LLM call in flight #1/);
});

test("contract: a completion-only LLM event still reports its model", () => {
  const h = harness();
  h.ctx.runFlowBegin("no start event", "dashboard");
  h.watchers[0]({ kind: "llm", iteration: 1, model: "claude-only-completion", stop_reason: "end_turn", usage: { in: 10, out: 2 } });
  assert.equal(h.ctx.__runflow.model, "claude-only-completion");
  assert.match(h.ctx.runFlowCard(), /claude-only-completion/);
});

test("contract: side calls (gate/triage/report) never become loop LLM calls", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("answer", "daemon");
  on({ kind: "llm_start", run_id: "run-main", iteration: 1, model: "main-model", context: { messages: 2, chars: 500, layers: { system: 500 } } });
  on({ kind: "llm", iteration: 1, model: "main-model", stop_reason: "end_turn", usage: { in: 120, out: 8 }, context: { messages: 2, chars: 500, layers: { system: 500 } } });
  // Envelope kind is "llm" for all of these; call_kind is the discriminator
  // preserved by the SSE/daemon boundary.
  on({ kind: "llm", call_kind: "gate", model: "small", usage: { in: 350, out: 4 } });
  on({ kind: "llm", call_kind: "report", model: "small", usage: { in: 900, out: 30 } });
  on({ kind: "llm_start", call_kind: "triage", model: "small", iteration: 2, context: { messages: 99, chars: 999 } });
  const rf = h.ctx.__runflow;
  assert.equal(rf.llms.length, 1);
  assert.equal(rf.model, "main-model");
  assert.equal(rf.llms[0].in, 120);
  assert.equal(rf.llms[0].context_chars, 500);
  assert.equal(rf.inFlight, null, "a side call must not leave an in-flight loop marker");
  assert.match(h.ctx.runFlowCard(), /input tokens by LLM call: 120 \(1 calls\)/);
});

test("contract: events from another run id do not leak, and reset clears a finished turn", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("thread A", "daemon", "run-a");
  on({ kind: "llm_start", run_id: "run-a", iteration: 1, model: "a", context: { messages: 1, chars: 10 } });
  // Late events from run-b arrive while run-a is active.
  on({ kind: "llm_start", run_id: "run-b", iteration: 2, model: "b", context: { messages: 9, chars: 9999 } });
  on({ kind: "done", run_id: "run-b", reply: "wrong thread" });
  assert.equal(h.ctx.__runflow.active, true);
  assert.equal(h.ctx.__runflow.run_id, "run-a");
  assert.equal(h.ctx.__runflow.llms.length, 1);
  assert.equal(h.ctx.__runflow.model, "a");
  on({ kind: "done", run_id: "run-a", reply: "right answer" });
  assert.equal(h.ctx.__runflow.reply, "right answer");
  assert.equal(h.ctx.__runflow.active, false);
  h.ctx.runFlowReset();
  const rf = h.ctx.__runflow;
  assert.equal(rf.active, false);
  assert.equal(rf.stage, "idle");
  assert.equal(rf.run_id, "");
  assert.equal(rf.reply, "");
  assert.equal(rf.llms.length, 0);
  assert.equal(rf.tools.length, 0);
  assert.equal(rf.inFlight, null);
});

// --- WP-B/F: explicit phase state machine, call attribution, motion guards ---

function phaseHarness(options = {}) {
  const watchers = [];
  const root = { innerHTML: "" };
  const counters = { raf: 0, timers: 0 };
  const clock = options.clock || { now: 1000 };
  const ctx = {
    console, Math, Number, String, Object, Array, JSON, Promise,
    Date: { now: () => clock.now },
    window: { lingxiDaemonMode: false },
    turnWatchers: watchers,
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    langZh: () => false,
    renderMarkdown: (s) => String(s),
    setTimeout: () => { counters.timers++; return 1; },
    clearTimeout: () => {},
    document: {
      hidden: !!options.hidden,
      documentElement: { dataset: { motion: options.motion || "" } },
      body: { classList: { contains: () => false } },
      addEventListener: () => {},
      getElementById: (id) => (id === "runflow" ? root : null),
    },
  };
  if (options.withRaf) {
    ctx.requestAnimationFrame = (fn) => { counters.raf++; return counters.raf; };
    ctx.cancelAnimationFrame = () => {};
  }
  if (options.motionCalm !== undefined) ctx.motionCalm = () => options.motionCalm;
  if (options.motionHidden !== undefined) ctx.motionHidden = () => options.motionHidden;
  vm.runInNewContext(source + "\n;globalThis.__runflow = RUNFLOW; globalThis.__phaseLabel = runFlowPhaseLabel; globalThis.__isLive = runFlowIsLive; globalThis.__setReplay = runFlowSetReplay; globalThis.__await = runFlowAwaiting; globalThis.__setRunId = runFlowSetRunId;", ctx, { filename: "runflow.js" });
  return { ctx, watchers, root, counters, clock };
}

test("phase: submitting -> awaiting -> reasoning -> streaming -> acting -> done only on real events", () => {
  const clock = { now: 1000 };
  const h = phaseHarness({ clock });
  const rf = h.ctx.__runflow;
  h.ctx.runFlowBegin("hello", "dashboard");
  assert.equal(rf.phase, "submitting");
  assert.equal(rf.livePhase, "submitting");
  assert.equal(rf.lastEventAt, 0);
  const seen = [rf.phase];
  const on = h.watchers[0];

  clock.now = 1100;
  on({ kind: "gate", decision: "retrieve" });
  seen.push(rf.phase);
  assert.equal(rf.phase, "awaiting");
  assert.equal(rf.lastEventAt, 1100);

  clock.now = 1200;
  on({
    kind: "llm_start", run_id: "run-1", iteration: 1, call_id: "call-llm-1", model: "m1",
    context: {
      messages: 2, chars: 1800, accounting: "estimated", unit: "chars",
      layers: { system: 800, tools: 400, memory: 100, results: 200, chat: 300 },
      layers_total_chars: 1800, window: 100000, window_source: "registry",
    },
  });
  seen.push(rf.phase);
  assert.equal(rf.phase, "reasoning");
  assert.equal(rf.lastEventAt, 1200);
  assert.equal(rf.inFlight.kind, "llm");
  assert.equal(rf.inFlight.iteration, 1);
  assert.equal(rf.inFlight.call_id, "call-llm-1");
  assert.equal(rf.inFlight.startedAt, 1200);
  assert.equal(rf.inFlight.context.chars, 1800);
  assert.equal(rf.inFlight.context.unit, "chars");
  assert.equal(rf.inFlight.context.layers_total_chars, 1800);
  assert.deepEqual(rfPlain(rf.inFlight.context.layers), { system: 800, tools: 400, memory: 100, results: 200, chat: 300 });
  assert.equal(rf.llms[0].call_id, "call-llm-1");
  assert.equal(rf.llms[0].context.chars, 1800);
  assert.equal(rf.llms[0].context_window, 100000);
  assert.match(h.ctx.__phaseLabel(), /Reasoning · call #1/);

  clock.now = 1300;
  on({ kind: "text", delta: "Hi" });
  seen.push(rf.phase);
  assert.equal(rf.phase, "streaming");
  assert.equal(rf.lastEventAt, 1300);
  assert.match(h.ctx.__phaseLabel(), /Streaming reply/);

  clock.now = 1400;
  on({ kind: "tool_start", tool: "calendar", call_id: "call-tool-1", iteration: 1 });
  seen.push(rf.phase);
  assert.equal(rf.phase, "acting");
  assert.equal(rf.lastEventAt, 1400);
  assert.equal(rf.inFlight.kind, "tool");
  assert.equal(rf.inFlight.tool, "calendar");
  assert.equal(rf.inFlight.call_id, "call-tool-1");
  assert.equal(rf.inFlight.iteration, 1);
  assert.equal(rf.inFlight.startedAt, 1400);
  assert.match(h.ctx.__phaseLabel(), /Running tool · calendar/);

  // A tool without structured status completes as ok and returns to awaiting.
  clock.now = 1500;
  on({ kind: "tool", tool: "calendar", call_id: "call-tool-1", status: "ok", duration_ms: 12, output: "ok" });
  assert.equal(rf.phase, "awaiting");
  assert.equal(rf.tools[0].call_id, "call-tool-1");
  assert.equal(rf.inFlight, null);

  clock.now = 1600;
  on({ kind: "done", reply: "Finished.", latency_ms: 1200, model: "m1" });
  seen.push(rf.phase);
  assert.deepEqual(seen, ["submitting", "awaiting", "reasoning", "streaming", "acting", "done"]);
  assert.equal(rf.active, false);
  assert.equal(rf.lastEventAt, 1600);
  const html = h.ctx.runFlowCard();
  assert.match(html, /data-phase="done"/);
  assert.doesNotMatch(html, /data-phase="idle"/);
  assert.equal(h.ctx.__phaseLabel(), "Done · 1.2s");
  assert.equal(h.ctx.__isLive(), false);

  // Late events cannot move the phase or freshness timestamp after done.
  clock.now = 9999;
  on({ kind: "text", delta: "late" });
  assert.equal(rf.phase, "done");
  assert.equal(rf.lastEventAt, 1600);
});

test("phase: seeded run id starts awaiting; replaying is visibly syncing, never Live", () => {
  const h = phaseHarness();
  const rf = h.ctx.__runflow;
  h.ctx.runFlowBegin("resume", "daemon", "run-seed");
  assert.equal(rf.phase, "awaiting");
  assert.equal(rf.run_id, "run-seed");
  const on = h.watchers[0];
  on({ kind: "llm_start", iteration: 1, call_id: "c1", context: { messages: 1, chars: 100, layers: { system: 100 } } });
  assert.equal(rf.phase, "reasoning");
  h.ctx.__setReplay(true);
  assert.equal(rf.phase, "replaying");
  assert.equal(h.ctx.__isLive(), false);
  const replayHtml = h.ctx.runFlowCard();
  assert.match(replayHtml, /Syncing history/);
  assert.doesNotMatch(replayHtml, /Live run flow/);
  assert.doesNotMatch(replayHtml, /rf-live/);
  assert.doesNotMatch(h.ctx.__phaseLabel(), /Live|Idle/);
  h.ctx.__setReplay(false);
  assert.equal(rf.phase, "reasoning", "after replay catches up the real in-flight phase resumes");
  assert.equal(h.ctx.__isLive(), true);
  assert.match(h.ctx.runFlowCard(), /Live run flow/);
});

test("motion: hidden or calm runflow schedules zero rAF/setTimeout and hidden does no DOM work", () => {
  const hidden = phaseHarness({ hidden: true, withRaf: true });
  hidden.ctx.runFlowBegin("hidden", "dashboard");
  hidden.watchers[0]({ kind: "llm_start", iteration: 1, call_id: "c1", context: { messages: 1, chars: 10 } });
  hidden.watchers[0]({ kind: "text", delta: "a" });
  hidden.watchers[0]({ kind: "done", reply: "a" });
  assert.equal(hidden.counters.raf, 0, "document.hidden never requests an animation frame");
  assert.equal(hidden.counters.timers, 0);
  assert.equal(hidden.root.innerHTML, "", "hidden page performs no DOM patch");
  hidden.ctx.document.hidden = false;
  hidden.ctx.runFlowRefresh();
  assert.equal(hidden.counters.raf, 0, "reconcile after unhide commits synchronously without rAF");
  assert.equal(hidden.counters.timers, 0);
  assert.match(hidden.root.innerHTML, /data-phase="done"/, "one reconcile reaches the latest state");

  const calm = phaseHarness({ withRaf: true, motionCalm: true });
  calm.ctx.runFlowBegin("calm", "dashboard");
  calm.watchers[0]({ kind: "llm_start", iteration: 1, call_id: "c1", context: { messages: 1, chars: 10 } });
  calm.watchers[0]({ kind: "text", delta: "x" });
  calm.watchers[0]({ kind: "done", reply: "x" });
  assert.equal(calm.counters.raf, 0, "calm mode lands synchronously without rAF");
  assert.equal(calm.counters.timers, 0);
  assert.match(calm.root.innerHTML, /data-phase="done"/);

  // Normal motion schedules via rAF (proving the spy would have seen it).
  const live = phaseHarness({ withRaf: true });
  live.ctx.runFlowBegin("motion", "dashboard");
  assert.equal(live.counters.raf, 1, "visible non-calm updates coalesce into one rAF");
  assert.equal(live.root.innerHTML, "");
  live.watchers[0]({ kind: "text", delta: "x" });
  assert.equal(live.counters.raf, 1, "a pending frame is not duplicated");
  assert.equal(live.counters.timers, 0);
});

test("tool: structured status, denied and error win over output text", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("tools", "dashboard");
  const cases = [
    [{ kind: "tool", tool: "a", status: "error", output: "friendly text", duration_ms: 7, call_id: "c1" }, "error"],
    [{ kind: "tool", tool: "b", status: "denied", output: "fine", call_id: "c2" }, "denied"],
    [{ kind: "tool", tool: "c", error: "boom", output: "almost ok", call_id: "c3" }, "error"],
    [{ kind: "tool", tool: "d", timed_out: true, output: "still ok text", call_id: "c4" }, "error"],
    [{ kind: "tool", tool: "e", status: "ok", output: "Error: only text", call_id: "c5" }, "ok"],
    [{ kind: "tool", tool: "f", output: "Error: fallback text", call_id: "c6" }, "error"],
  ];
  for (const [ev] of cases) {
    on({ kind: "tool_start", tool: ev.tool, call_id: ev.call_id, iteration: 1 });
    on(ev);
  }
  const rf = h.ctx.__runflow;
  assert.deepEqual(Array.from(rf.tools, (t) => t.status), cases.map(([, status]) => status));
  assert.deepEqual(Array.from(rf.tools, (t) => t.call_id), ["c1", "c2", "c3", "c4", "c5", "c6"]);
  assert.equal(rf.phase, "error", "a structured tool error leaves the visible phase in error");
  on({ kind: "done", reply: "ok", latency_ms: 50 });
  assert.equal(rf.phase, "done");
  assert.match(h.ctx.runFlowCard(), /6 tool call\(s\) · f · 5 failed\/denied/);
});

test("tool: a backend ok verdict is not mistaken for failure by output text", () => {
  const h = contractHarness();
  const on = h.watchers[0];
  h.ctx.runFlowBegin("read-only", "dashboard");
  const cases = [
    [{ kind: "tool", tool: "windows_FileSystem", ok: true, status: "ok",
       output: "File: D:/repo/a.py", call_id: "o1" }, "ok"],
    [{ kind: "tool", tool: "windows_FileSystem", ok: true,
       output: "File: D:/repo/b.py", call_id: "o2" }, "ok"],
    [{ kind: "tool", tool: "windows_FileSystem", ok: false,
       output: "File: D:/repo/c.py", call_id: "o3" }, "error"],
    [{ kind: "tool", tool: "legacy", output: "Error: old-style failure", call_id: "o4" }, "error"],
  ];
  for (const [ev] of cases) {
    on({ kind: "tool_start", tool: ev.tool, call_id: ev.call_id, iteration: 1 });
    on(ev);
  }
  const rf = h.ctx.__runflow;
  assert.deepEqual(Array.from(rf.tools, (t) => t.status), cases.map(([, status]) => status));
  assert.match(h.ctx.runFlowCard(), /4 tool call\(s\)/);
});
