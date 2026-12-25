// Run with: node --test desktop/tests/chat-experience.test.mjs
// Pure contracts for the Alma-inspired message experience: activity folding,
// keyed entry marks, and the composer caret's motion classification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, "../../lingxi/ops/static/js", name), "utf8");

function harness() {
  const ctx = {
    console,
    toolSummary: (x) => x.summary || "",
    toolCost: (x) => x.cost || null,
    enc: (s) => String(s == null ? "" : s),
    money: (n) => "$" + Number(n).toFixed(2),
    langZh: () => false,
    lxSparkHtml: (phase) => `<span class="lx-spark lx-spark-${phase}"></span>`,
    renderMarkdown: (s) => `<div class="mdp">${s}</div>`,
    uiButton: (label, o = {}) => `<button type="button" class="${o.cls || ""}" onclick="${o.onclick || ""}" ${o.attrs || ""}>${label}</button>`,
    teleFooter: (t) => `<div class="meta tele">${t.latency_ms || 0}s</div>`,
    receiptBlock: (r) => r ? `<div class="receipt">${r.total}</div>` : "",
    reportCard: () => "",
    usedList: () => "",
    keptList: () => "",
    CHAT: [],
  };
  ctx.esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  vm.createContext(ctx);
  vm.runInContext(read("composer-motion.js"), ctx, { filename: "composer-motion.js" });
  vm.runInContext(read("chat-experience.js"), ctx, { filename: "chat-experience.js" });
  ctx.LX_CHAT_UI = vm.runInContext("LX_CHAT_UI", ctx);
  return ctx;
}

test("composer caret classifies fast prediction, slow typing, paste, delete and newlines", () => {
  const c = harness();
  assert.equal(c.lxCaretTypedMove("", "a", -1), "pointer", "first keystroke glides + trails");
  assert.equal(c.lxCaretTypedMove("a", "ab", 70), "typed", "fast small edit snaps");
  assert.equal(c.lxCaretTypedMove("ab", "abc", 160), "pointer", "slow typing glides");
  assert.equal(c.lxCaretTypedMove("a", "a long paste", 40), "pointer", "paste beyond prediction glides");
  assert.equal(c.lxCaretTypedMove("abc", "ab", 80), "typed", "fast small Backspace snaps");
  assert.equal(c.lxCaretTypedMove("abc", "ab", 200), "key", "slow Backspace snaps with trail");
  assert.equal(c.lxCaretTypedMove("a", "a\n", 50), "pointer", "line change snaps (no predicted move)");
  assert.equal(c.lxCaretTypedMove("", "\u{1F642}", 50), "typed", "runes, not UTF-16 units");
  assert.equal(c.lxCaretTypedMove("\u{1F642}\u{1F642}", "\u{1F642}", 50), "typed",
    "one emoji removed is one rune, not two UTF-16 units");
});

test("caret trail is directional, capped at 96px and absent below one pixel", () => {
  const c = harness();
  assert.deepEqual({ ...c.lxCaretTrailGeometry(10, 34) }, { x: 10, width: 24, right: true });
  assert.deepEqual({ ...c.lxCaretTrailGeometry(34, 10) }, { x: 10, width: 24, right: false });
  assert.deepEqual({ ...c.lxCaretTrailGeometry(0, 200) }, { x: 104, width: 96, right: true });
  assert.equal(c.lxCaretTrailGeometry(10, 10.4), null);
  assert.equal(c.lxCaretTrailGeometry(10, 10), null);
});

test("activity fold opens while a tool runs, closes when the answer starts, stays closed when done", () => {
  const c = harness();
  const tools = [
    { tool: "memory_search", status: "ok", summary: "found 2", duration_ms: 620 },
    { tool: "web_search", status: "ok", summary: "3 sources", duration_ms: 860 },
  ];
  let m = { pending: true, stream: "", tools };
  let model = c.lxChatActivityModel(m);
  assert.equal(model.hasActivity, true);
  assert.equal(model.defaultOpen, true, "waiting between tools keeps the rail visible");
  assert.equal(model.totalMs, 1480);
  assert.equal(model.failed, 0);

  m = { pending: true, stream: "", tools, activeTool: { tool: "read_file", call_id: "c3" } };
  model = c.lxChatActivityModel(m);
  assert.equal(model.steps.length, 3);
  assert.equal(model.steps[2].status, "running");
  assert.equal(model.active.tool, "read_file");
  assert.equal(model.defaultOpen, true);

  m = { pending: true, stream: "Answer starts", tools };
  model = c.lxChatActivityModel(m);
  assert.equal(model.defaultOpen, false, "answer stream collapses the tool rail");
  assert.equal(model.live, true);
  assert.equal(model.steps.length, 2, "the steps stay mounted for the reader to open");

  m = { pending: false, stream: "", tools: [tools[0], { tool: "bash", status: "error", summary: "boom" }] };
  model = c.lxChatActivityModel(m);
  assert.equal(model.live, false);
  assert.equal(model.defaultOpen, false, "settled turns are folded");
  assert.equal(model.failed, 1);

  m = { pending: true, stream: "", tools: [] };
  model = c.lxChatActivityModel(m);
  assert.equal(model.hasActivity, false, "thinking without tool facts creates no fake step rows");
});

test("pending tool_start renders one running row; completed answer renders no card wrapper", () => {
  const c = harness();
  c.langZh = () => true;
  const pending = {
    role: "lingxi", pending: true, started: Date.now() - 1200,
    activeTool: { tool: "web_search" }, tools: [],
  };
  let model = c.lxChatActivityModel(pending);
  let html = c.lxChatActivityHtml(pending, 3, model);
  assert.match(html, /class="lx-fold lx-act is-open is-live"/);
  assert.match(html, /正在运行 web_search/);
  assert.match(html, /lx-step-running/);
  assert.doesNotMatch(html, /lx-step-pre/, "a running call has no output yet");

  const done = {
    role: "lingxi", pending: false, reply: "Final answer",
    tools: [{ tool: "web_search", status: "ok", output: "found", summary: "found", args: { q: "x" }, duration_ms: 820 }],
    latency_ms: 1500, iterations: 2, model: "claude-test", at: 1,
  };
  model = c.lxChatActivityModel(done);
  html = c.lxChatActivityHtml(done, 3, model);
  assert.match(html, /class="lx-fold lx-act"/);
  assert.doesNotMatch(html, /is-open/, "settled activity starts folded");
  assert.match(html, /lx-step-ok lx-fold/);
  assert.match(html, /820ms/);
  const body = c.lxChatLogHtml.call ? (c.CHAT = [
    { role: "user", text: "hello" }, done,
  ], c.lxChatLogHtml()) : "";
  assert.match(body, /class="lx-msg lx-msg-user"/);
  assert.match(body, /class="[^"]*\bbubble\b/);
  assert.match(body, /class="lx-msg lx-msg-assistant"/);
  assert.doesNotMatch(body, /class="card/);
  assert.doesNotMatch(body, /class="card reply"/);
});

test("clicking a fold stores the reader's override so a later patch keeps it", () => {
  const c = harness();
  const key = "t:2:act";
  assert.equal(c.lxChatFoldOpen(key, true), true, "fallback opens while live");
  c.LX_CHAT_UI.folds[key] = false;
  assert.equal(c.lxChatFoldOpen(key, true), false, "reader closed it");
  c.LX_CHAT_UI.folds[key] = true;
  assert.equal(c.lxChatFoldOpen(key, false), true, "reader opened it");
});

test("local send marks user and assistant keys without touching older turns", () => {
  const c = harness();
  c.CHAT = [
    { role: "user", text: "one" }, { role: "lingxi", reply: "r1" },
    { role: "user", text: "two" }, { role: "lingxi", pending: true },
  ];
  c.lxChatMarkEntry(2, 4);
  assert.deepEqual(Object.keys(c.LX_CHAT_UI.entryKeys).sort(), ["a:3", "u:2"]);
});

test("user text is escaped in the bubble and carried safely by the copy button", () => {
  const c = harness();
  const html = c.lxChatUserHtml({ role: "user", text: '<img src=x onerror="alert(1)">', at: null });
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(html, /<img /);
  assert.match(html, /data-text="&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;"/);
});
