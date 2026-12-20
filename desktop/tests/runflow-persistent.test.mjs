// Run with: node --test desktop/tests/runflow-persistent.test.mjs
// Exercises runFlowPatch against persistent DOM nodes (no innerHTML rebuild).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/runflow.js"), "utf8");

function harness() {
  const nodes = new Map();
  const ids = ["rf-status", "rf-headmeta", "rf-prompt", "rf-gateway-b", "rf-gate", "rf-llm", "rf-tool",
    "rf-model-b", "rf-arrow-1", "rf-arrow-2", "rf-context", "rf-error", "rf-stream", "rf-stream-body",
    "rf-final", "rf-final-body"];
  for (const id of ids) {
    nodes.set(id, {
      id, textContent: "", className: "", hidden: false, innerHTML: "", children: [],
      classList: { live: null, toggle(cls, on) { if (cls === "rf-live") this.live = on; } },
      appendChild(node) { this.children.push(node); this.textContent += node.textContent; },
      remove() {},
    });
  }
  const root = {
    innerHTML: "untouched",
    querySelector(sel) { return nodes.get(sel.replace(/^#/, "")) || null; },
  };
  const ctx = {
    console, Math, Date, Number, String, Object, Array,
    window: { lingxiDaemonMode: false }, turnWatchers: [],
    esc: (s) => String(s == null ? "" : s), langZh: () => false,
    renderMarkdown: (s) => "<p>" + s + "</p>",
    document: { getElementById: (id) => (id === "runflow" ? root : null), createTextNode: (t) => ({ textContent: t }) },
  };
  vm.runInNewContext(source, ctx, { filename: "runflow.js" });
  return { ctx, nodes, root };
}

test("live patches keep the same status/SVG/stream nodes and append text incrementally", () => {
  const h = harness();
  const on = h.ctx.runFlowOnEvent;
  h.ctx.runFlowBegin("请问日程", "daemon");
  on({ kind: "gate", decision: "retrieve" });
  on({ kind: "llm", iteration: 1, stop_reason: "tool_use", usage: { in: 1200, out: 80 } });
  on({ kind: "tool", tool: "calendar", output: "ok", duration_ms: 14 });
  on({ kind: "text", delta: "Hello" });

  const status = h.nodes.get("rf-status");
  const ctx = h.nodes.get("rf-context");
  const stream = h.nodes.get("rf-stream-body");
  assert.equal(status.textContent, "running");
  assert.equal(status.className, "rf-status rf-running");
  assert.equal(stream.textContent, "Hello");
  assert.equal(stream.children.length, 1);
  assert.match(ctx.innerHTML, /<circle /);
  assert.equal(h.nodes.get("rf-arrow-1").classList.live, true);
  assert.equal(h.nodes.get("rf-tool").textContent, "1 tool call(s) · calendar · last 14ms");
  assert.equal(h.root.innerHTML, "untouched", "never replaces the whole card innerHTML");

  on({ kind: "text", delta: " world" });
  assert.equal(h.nodes.get("rf-status"), status, "status live region stays the same DOM node");
  assert.equal(h.nodes.get("rf-context"), ctx, "SVG context node stays the same element");
  assert.equal(h.nodes.get("rf-stream-body"), stream, "stream node stays the same element");
  assert.equal(stream.textContent, "Hello world");
  assert.equal(stream.children.length, 2, "only the new token delta is appended");
  const ctxBefore = ctx.innerHTML;
  on({ kind: "text", delta: "!" });
  assert.equal(ctx.innerHTML, ctxBefore, "text tokens do not rebuild the context SVG");

  on({ kind: "llm", iteration: 2, stop_reason: "end_turn", usage: { in: 1500, out: 12 } });
  assert.notEqual(ctx.innerHTML, ctxBefore, "a new LLM count repaints only the context region");
  assert.match(ctx.innerHTML, /<circle /);

  on({ kind: "done", reply: "final answer", latency_ms: 1200, model: "m1" });
  assert.equal(status.textContent, "done");
  assert.equal(status.className, "rf-status rf-done");
  assert.equal(h.nodes.get("rf-stream").hidden, true, "streaming region hides at done");
  assert.equal(stream.textContent, "", "stream buffer clears after done");
  assert.equal(h.nodes.get("rf-final").hidden, false);
  assert.equal(h.nodes.get("rf-final-body").innerHTML, "<p>final answer</p>");
  assert.equal(h.nodes.get("rf-arrow-1").classList.live, false);

  const beforeLate = h.root.innerHTML;
  on({ kind: "text", delta: "late" });
  assert.equal(status.textContent, "done");
  assert.equal(h.nodes.get("rf-final-body").innerHTML, "<p>final answer</p>");
  assert.equal(h.root.innerHTML, beforeLate);
});
