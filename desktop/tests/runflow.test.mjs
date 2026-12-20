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
