// Run with: node --test desktop/tests/contextviz.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const runflowSrc = readFileSync(join(here, "../../lingxi/ops/static/js/runflow.js"), "utf8");
const contextvizSrc = readFileSync(join(here, "../../lingxi/ops/static/js/contextviz.js"), "utf8");
const paletteSrc = readFileSync(join(here, "../../lingxi/ops/static/js/palette.js"), "utf8");

function makeHarness() {
  const watchers = [];
  const dom = {
    "lx-telemetry-strip": { innerHTML: "" },
    "lx-workspaces": { innerHTML: "" },
    "lx-ws-crumb": { textContent: "" },
    "lx-ws-chip-name": { textContent: "" },
    "lx-chat-title": { textContent: "" },
    "lx-hero-flow": { innerHTML: "" },
    "lx-hero-ctx": { innerHTML: "" },
    "lx-hero-trend": { innerHTML: "" },
  };
  const ctx = {
    console, Math, Date, Number, String, Object, Array, Map,
    window: { lingxiDaemonMode: false },
    D: {
      home: "C:/Users/demo/.lingxi-agent",
      settings: { model: "deepseek-v4.1-flash", provider: "deepseek" },
      stats: { turns: 3 },
      facts: [1, 2],
      episodes: [1],
      sessions: [
        { id: "s1", title: "Weekly Sync", messages: 4, sources: ["dashboard"] },
        { id: "s2", title: "Phone note", messages: 2, sources: ["telegram"] },
      ],
    },
    SESSION: "s1",
    CHAT: [],
    turnWatchers: watchers,
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    langZh: () => false,
    renderMarkdown: (s) => String(s),
    document: {
      hidden: false,
      body: { classList: { contains: (c) => c === "mode-chat" } },
      getElementById: (id) => dom[id] || null,
      querySelectorAll: () => [],
    },
  };
  vm.runInNewContext(runflowSrc + "\n" + contextvizSrc + "\n" + paletteSrc + "\n;globalThis.__rf = RUNFLOW;", ctx);
  return { ctx, watchers, dom };
}

test("RUNFLOW handles llm_start, tool_start, context layers, and refreshes below-composer telemetry hover cards & workspaces", () => {
  const { ctx, watchers, dom } = makeHarness();
  ctx.renderWorkspaces();
  assert.match(dom["lx-workspaces"].innerHTML, /\.lingxi-agent/);
  assert.match(dom["lx-workspaces"].innerHTML, /Weekly Sync/);
  assert.match(dom["lx-workspaces"].innerHTML, /telegram/);

  ctx.runFlowBegin("check schedule", "daemon");
  const on = watchers[0];
  on({
    kind: "llm_start",
    run_id: "run_abcdef1234",
    iteration: 1,
    model: "deepseek-v4.1-flash",
    context: { messages: 2, chars: 1800, layers: { system: 600, tools: 400, memory: 200, results: 0, chat: 600 }, accounting: "estimated" },
  });
  assert.equal(ctx.__rf.stage, "llm");
  assert.equal(ctx.__rf.run_id, "run_abcdef1234");
  assert.match(dom["lx-telemetry-strip"].innerHTML, /Live · run_abcdef/);
  assert.match(dom["lx-telemetry-strip"].innerHTML, /Estimated · chars/);
  assert.match(dom["lx-telemetry-strip"].innerHTML, /lx-hover-card/);
  assert.equal(dom["lx-chat-title"].textContent, "Weekly Sync");

  on({ kind: "tool_start", tool: "list_events", call_id: "c1", iteration: 1 });
  assert.equal(ctx.__rf.stage, "tool");
  on({ kind: "tool", tool: "list_events", duration_ms: 42, output: "ok", call_id: "c1" });
  on({
    kind: "llm",
    iteration: 2,
    stop_reason: "end_turn",
    usage: { in: 512, out: 64 },
    duration_ms: 600,
    ttft_ms: 115,
    context: { messages: 4, chars: 2400, layers: { system: 600, tools: 400, memory: 200, results: 600, chat: 600 }, accounting: "estimated" },
    trimmed: [{ reason: "shrink_seen", before_chars: 5000, after_chars: 2100 }],
  });
  on({ kind: "done", reply: "All clear", latency_ms: 950, model: "deepseek-v4.1-flash" });

  assert.equal(ctx.__rf.stage, "done");
  assert.match(dom["lx-telemetry-strip"].innerHTML, /list_events/);
  assert.match(dom["lx-telemetry-strip"].innerHTML, /42ms/);
  assert.match(dom["lx-telemetry-strip"].innerHTML, /115ms/);
  assert.match(dom["lx-telemetry-strip"].innerHTML, /Counted · tok/);
});

test("lxSquarify and lxAllocate400 render Tiles and exact 400-cell breakdown honestly", () => {
  const { ctx } = makeHarness();
  const layers = [
    { key: "system", label: "system", cls: "lx-seg-sys", value: 600 },
    { key: "tools", label: "tools", cls: "lx-seg-tools", value: 400 },
    { key: "memory", label: "memory", cls: "lx-seg-mem", value: 200 },
    { key: "results", label: "results", cls: "lx-seg-res", value: 500 },
    { key: "chat", label: "chat", cls: "lx-seg-chat", value: 300 },
  ];
  const rects = ctx.lxSquarify(layers, 400, 88);
  assert.equal(rects.length, 5);
  const cells = ctx.lxAllocate400(layers);
  assert.equal(cells.length, 400);

  ctx.runFlowBegin("ctx test", "dashboard");
  ctx.turnWatchers[0]({
    kind: "llm",
    iteration: 1,
    usage: { in: 1200, out: 30 },
    context: { messages: 3, chars: 2000, layers: { system: 600, tools: 400, memory: 200, results: 500, chat: 300 } },
    trimmed: [{ reason: "shrink_seen", before_chars: 4500, after_chars: 2000 }],
  });
  const treemapHtml = ctx.lxContextCardInner();
  assert.match(treemapHtml, /lx-treemap-svg/);
  assert.match(treemapHtml, /Counted · 1\.2k tok/);
  ctx.setContextVizMode("grid400");
  const gridHtml = ctx.lxContextCardInner();
  assert.match(gridHtml, /lx-grid400-svg/);
  assert.equal((gridHtml.match(/<rect /g) || []).length, 400);

  const trendHtml = ctx.lxTrendCardInner();
  assert.match(trendHtml, /2\.5k chars trimmed \(shrink_seen\)/);
});
