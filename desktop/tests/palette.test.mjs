// Run with: node --test desktop/tests/palette.test.mjs
// palette.js is a classic dashboard script. Drive its Inspector, palette
// builder and chat-first helpers with tiny document stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/palette.js"), "utf8");

const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function memoryStorage(initial) {
  const store = new Map(Object.entries(initial || {}));
  return {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
  };
}

function makeClassList(initial) {
  const names = new Set(initial || []);
  return {
    contains(name) { return names.has(name); },
    add(name) { names.add(name); },
    remove(name) { names.delete(name); },
    toggle(name, force) {
      if (force === undefined) {
        if (names.has(name)) { names.delete(name); return false; }
        names.add(name);
        return true;
      }
      if (force) { names.add(name); return true; }
      names.delete(name);
      return false;
    },
  };
}

function makeBox() {
  return {
    _html: "",
    writes: 0,
    get innerHTML() { return this._html; },
    set innerHTML(value) { this._html = value; this.writes++; },
  };
}

function count(text, pattern) {
  return (text.match(pattern) || []).length;
}

function harness(options = {}) {
  const ctx = {
    console,
    esc: escHtml,
    langZh: typeof options.langZh === "function" ? options.langZh : () => !!options.langZh,
    localStorage: options.localStorage || memoryStorage(),
  };
  if (options.document !== undefined) ctx.document = options.document;
  if (options.window !== undefined) ctx.window = options.window;
  if (options.D !== undefined) ctx.D = options.D;
  if (options.RUNFLOW !== undefined) ctx.RUNFLOW = options.RUNFLOW;
  if (options.runflowState !== undefined) ctx.runflowState = options.runflowState;
  if (options.CHAT !== undefined) ctx.CHAT = options.CHAT;
  if (options.providerCardStatus) ctx.providerCardStatus = options.providerCardStatus;
  if (options.switchTo) ctx.switchTo = options.switchTo;
  if (options.location) ctx.location = options.location;
  if (options.openConversation) ctx.openConversation = options.openConversation;
  if (options.SESSION !== undefined) ctx.SESSION = options.SESSION;
  vm.runInNewContext(
    source + "\n;globalThis.__pal = { updateChatTelemetry, _computeChatTelemetry, _chatTelePopoverHtml, _palStage, _buildPaletteItems, renderChatWelcome, renderSubnav, syncPrimaryNav, _jsq, _loadWsStore, _sessionFolderKey, assignSessionToFolder, onNewSessionCreated, openWorkspaceThread };",
    ctx,
    { filename: "palette.js" },
  );
  return { ctx, pal: ctx.__pal, storage: ctx.localStorage };
}

function telemetryHarness(options = {}) {
  const box = makeBox();
  const document = { getElementById: (id) => (id === "lx-chat-telemetry" ? box : null) };
  const h = harness({ ...options, document });
  return { ...h, box };
}

test("updateChatTelemetry renders 4 centered clickable pills and honest popovers", () => {
  const h = telemetryHarness({
    D: {
      settings: { provider: "anthropic", model: "claude-live" },
      stats: { turns: 3, tool_calls: 2, latency_avg: 1200, tokens_in: 1500, tokens_out: 300 },
      usage: { total_cost: 0.0123 },
      facts: [{}, {}],
      episodes: [{}],
    },
    CHAT: [{ role: "user", text: "hi" }, { role: "lingxi", reply: "hello" }],
    RUNFLOW: {
      active: true, stage: "llm", run_id: "run-9", inFlight: { kind: "llm", iteration: 2 },
      llms: [
        { pending: false, in: 1000, out: 100, cache_read: 200, cache_write: 50, reasoning: 10, duration_ms: 2100, ttft_ms: 100, context_messages: 2, context_chars: 900, accounting: "counted", context_layers: { system: 100, tools: 50 }, cost: 0.0012, list_cost: 0.0018, cost_estimated: true },
        { pending: false, in: 1600, out: 50, cache_read: 400, cache_write: 0, reasoning: 20, duration_ms: 1100, ttft_ms: 100, context_messages: 6, context_chars: 4321, accounting: "counted", context_layers: { system: 1000, tools: 400, memory: 120, results: 2800, chat: 1 }, context_window: 128000, context_window_source: "registry", cost: 0.0020, list_cost: 0.0025, cost_estimated: true },
      ],
      tools: [{ tool: "calendar", duration_ms: 12, status: "ok" }],
    },
  });

  assert.doesNotThrow(() => h.pal.updateChatTelemetry());
  const html = h.box.innerHTML;
  assert.equal(h.box.writes, 1);
  assert.match(html, /data-tele="session"/);
  assert.match(html, /data-tele="tokens"/);
  assert.match(html, /data-tele="context"/);
  assert.match(html, /data-tele="cost"/);
  // Real TPS: (100+50) / ((2000+1000)/1000) = 50.0 t/s
  assert.match(html, /50\.0 t\/s/);
  // Real cache hit: 600 / (total input 1000 + 1600) = 23%
  assert.match(html, /cache 23%/);
  assert.match(html, /2\.8k · cache 23%/);
  assert.match(html, /1\.6k \/ 128k · 1\.3%/);
  assert.match(html, /~\$0\.0032/);

  // Identical state skips redundant DOM writes.
  h.pal.updateChatTelemetry();
  assert.equal(h.box.writes, 1);

  const m = h.pal._computeChatTelemetry();
  assert.equal(m.totalTok, 2750);
  assert.equal(m.cacheHitPct, 23);
  assert.equal(m.cacheRead, 600);
  assert.equal(m.cacheWrite, 50);
  assert.equal(m.reasoning, 30);
  assert.equal(m.contextPct, 1.3);
  assert.ok(Math.abs(m.sessionCost - 0.0032) < 1e-12);
  assert.equal(m.sessionListCost, 0.0043);
  const sessPop = h.pal._chatTelePopoverHtml("session", m);
  assert.match(sessPop, /50\.0 tok\/s/);
  assert.match(sessPop, /claude-live/);
  assert.match(sessPop, /Steps \(model calls\)/);

  const tokPop = h.pal._chatTelePopoverHtml("tokens", m);
  assert.match(tokPop, /23%/);
  assert.match(tokPop, /600/);
  assert.match(tokPop, /2,750/);
  assert.match(tokPop, /All-time at list/);
  assert.match(tokPop, /\$0\.0123/);

  const ctxPop = h.pal._chatTelePopoverHtml("context", m);
  assert.match(ctxPop, /Counted · tok/);
  assert.match(ctxPop, /4,321/);
  assert.match(ctxPop, /128,000 Token/);
  assert.match(ctxPop, /1\.3%/);
  assert.match(ctxPop, /lx-seg-sys/);

  const costPop = h.pal._chatTelePopoverHtml("cost", m);
  assert.match(costPop, /Cost &amp; Budget|Cost & Budget/);
  assert.match(costPop, /\$0\.0032/);
  assert.match(costPop, /\$0\.0043/);
  assert.match(costPop, /\$0\.0123/);
});

test("chat telemetry keeps unknown TPS, cache rate and context layers honest", () => {
  const h = telemetryHarness({ D: { settings: { provider: "anthropic" }, stats: { turns: 0 } } });
  assert.doesNotThrow(() => h.pal.updateChatTelemetry());
  const html = h.box.innerHTML;
  assert.match(html, /0 turns · 0 steps · —/);
  assert.match(html, /cache —/);
  const m = h.pal._computeChatTelemetry();
  assert.equal(m.tps, null);
  assert.equal(m.cacheHitPct, null);
  const ctxPop = h.pal._chatTelePopoverHtml("context", m);
  assert.match(ctxPop, /Context layer breakdown appears after a turn/);
  assert.doesNotMatch(ctxPop, /<div class="lx-ctx-bar"[^>]*><i /);

  // _palStage fallback mapping remains intact.
  const stage = h.pal._palStage;
  assert.equal(stage({ stage: "tool" }), "tool");
  assert.equal(stage({ stage: "done", active: true }), "done");
  assert.equal(stage({ stage: "bogus", inFlight: { kind: "tool" }, active: true }), "tool");
  assert.equal(stage({ active: true }), "gate");
  assert.equal(stage({ error: "x" }), "error");
  assert.equal(stage({ ended: 123 }), "done");
  assert.equal(stage(null), "idle");
});

test("session telemetry uses completed-turn snapshots and saved context after reload", () => {
  const h = telemetryHarness({
    D: {
      settings: { provider: "opencode_go", model: "deepseek-v4.1-flash" },
      stats: { turns: 99, tool_calls: 77, tokens_in: 999999, tokens_out: 99999 },
      usage: {
        calls: 8, total_in: 5000, total_out: 200, total_cost: 0.0042,
        total_billed: 0, billed_calls: 8, total_allowance: 0.0009,
        allowance_calls: 8, effective_cost: 0.0009, total_cache_read: 3200,
        total_cache_write: 0, total_reasoning: 40, cache_reported_calls: 8,
        cache_input_tokens: 5000, cache_hit_pct: 64,
      },
      session_usage: {
        session_id: "s-1", turns: 2, steps: 4, tool_calls: 3, calls: 6,
        total_in: 4000, total_out: 160, total_cache_read: 2400,
        total_cache_write: 100, total_reasoning: 30, cache_reported_calls: 6,
        cache_input_tokens: 4000, cache_hit_pct: 60, total_cost: 0.0026,
        total_billed: 0, billed_calls: 6, total_allowance: 0.0006,
        allowance_calls: 6, effective_cost: 0.0006,
        last_latency_ms: 900, avg_latency_ms: 1100,
        last_model: "deepseek-v4.1-flash",
        last_context: { tokens: 1800, chars: 5200, messages: 8,
          window: 1000000, window_source: "provider", accounting: "counted",
          unit: "chars", cache_read: 1500, layers: { system: 800, chat: 500 } },
      },
    },
  });
  h.pal.updateChatTelemetry();
  const html = h.box.innerHTML;
  assert.match(html, /2 turns · 4 steps · —/);
  assert.match(html, /4\.2k · cache 60%/);
  assert.match(html, /1\.8k \/ 1M · 0\.2%/);
  // The opencode_go plan reports $0 cash but consumes allowance: the cost pill
  // shows the allowance, not a misleading "$0.00".
  assert.match(html, /data-tele="cost"[^>]*>[\s\S]*?<span class="lx-ct-lbl">Budget<\/span>[\s\S]*?\$0\.0006/);

  const m = h.pal._computeChatTelemetry();
  assert.equal(m.turnsCount, 2, "all-time turn count must not leak into the session");
  assert.equal(m.stepsCount, 4);
  assert.equal(m.toolCount, 3);
  assert.equal(m.cacheHitPct, 60);
  assert.equal(m.countedIn, 1800);
  assert.equal(m.contextPct, 0.2);
  assert.equal(m.sessionCost, 0.0006);
  assert.equal(m.sessionCostLabel, "额度");
  assert.equal(m.sessionCostEstimated, false);
  const ctxPop = h.pal._chatTelePopoverHtml("context", m);
  assert.match(ctxPop, /last completed turn/i);
  assert.match(ctxPop, /Counted · tok/);
  assert.match(ctxPop, /1,800/);
  const costPop = h.pal._chatTelePopoverHtml("cost", m);
  assert.match(costPop, /allowance/i);
  assert.match(costPop, /\$0\.0006/);
});

test("palette lists only enabled pinned models and never advertises a Ctrl+N shortcut", () => {
  const switched = [];
  const h = harness({
    D: {
      settings: {
        provider: "anthropic", model: "claude-a", disabled_providers: ["disabled"],
        pinned: [
          { provider: "anthropic", model: "claude-a" },
          { provider: "openai", model: "gpt-b" },
          { provider: "disabled", model: "bad-model" },
          { provider: "unknown", model: "unknown-model" },
          { provider: "absent", model: "absent-model" },
        ],
      },
      providers: [{ key: "anthropic" }, { key: "openai" }, { key: "disabled" }, { key: "unknown" }],
    },
    providerCardStatus: (card) => card.key === "unknown" ? "missing key" : "enabled",
    switchTo: (...args) => switched.push(args),
  });
  const items = Array.from(h.pal._buildPaletteItems());
  const modelItems = items.filter((item) => item.group === "Switch model");
  assert.deepEqual(modelItems.map((item) => item.label), ["claude-a", "gpt-b"]);
  assert.equal(modelItems[0].sub, "active");
  assert.equal(modelItems[1].sub, "openai");
  assert.ok(modelItems[0].search.includes("anthropic claude-a"));
  assert.ok(modelItems[1].search.includes("openai gpt-b"));
  assert.ok(!items.some((item) => /bad-model|unknown-model|absent-model/.test(item.label + " " + item.search)));
  modelItems[1].run();
  assert.deepEqual(switched, [["openai", "gpt-b"]]);

  const newChat = items.find((item) => item.label === "New chat");
  assert.ok(newChat);
  assert.equal(newChat.sub, "", "New chat does not advertise a shortcut the keyboard handler never implements");
  assert.doesNotMatch(
    JSON.stringify(items.map((item) => ({ label: item.label, sub: item.sub, search: item.search }))),
    /ctrl\s*\+\s*n/i,
  );
  assert.ok(items.find((item) => item.label === "Open Settings"));
  assert.equal(items.find((item) => item.label === "Toggle inspector"), undefined);
});

test("chat welcome removes a stale card outside chat and in non-empty chats", () => {
  function fixture(modeChat, hasWelcome, chat) {
    const state = { removed: 0, created: 0, appended: [] };
    const log = {
      welcome: hasWelcome ? { remove() { state.removed++; log.welcome = null; } } : null,
      querySelector(selector) { return selector === ".lx-welcome" ? this.welcome : null; },
      appendChild(node) { state.appended.push(node); this.welcome = node; },
    };
    const body = { classList: makeClassList([modeChat ? "mode-chat" : "mode-observability"]) };
    const document = {
      body,
      getElementById: (id) => (id === "docklog" ? log : null),
      createElement(tag) { state.created++; return { tag, className: "", innerHTML: "" }; },
    };
    const h = harness({ document, D: {}, CHAT: chat });
    h.pal.renderChatWelcome();
    return { state, log };
  }

  const outside = fixture(false, true, []);
  assert.equal(outside.state.removed, 1, "a stale welcome card is removed outside chat mode");
  assert.equal(outside.state.created, 0);
  assert.equal(outside.state.appended.length, 0);
  assert.equal(outside.log.welcome, null);

  const busy = fixture(true, true, [{ role: "user", text: "hello" }]);
  assert.equal(busy.state.removed, 1, "a welcome card left behind in a conversation is removed");
  assert.equal(busy.state.created, 0);
  assert.equal(busy.state.appended.length, 0);

  const empty = fixture(true, false, []);
  assert.equal(empty.state.created, 1);
  assert.equal(empty.state.appended.length, 1);
  const card = empty.state.appended[0];
  assert.equal(card.className, "lx-welcome");
  assert.match(card.innerHTML, /How can I help today\?/);
  assert.match(card.innerHTML, /Press Ctrl\+K for commands/);
  assert.equal(count(card.innerHTML, /class="lx-starter"/g), 4);

  const existing = fixture(true, true, []);
  assert.equal(existing.state.created, 0, "an existing welcome card is not duplicated");
  assert.equal(existing.state.appended.length, 0);
  assert.equal(existing.state.removed, 0);
});

test("subnav groups secondary routes under the matching primary nav item", () => {
  const el = { hidden: true, innerHTML: "" };
  const document = { getElementById: (id) => (id === "lx-subnav" ? el : null) };
  let zh = false;
  const h = harness({ document, langZh: () => zh });
  const pal = h.pal;

  pal.renderSubnav("observability", null);
  assert.equal(el.hidden, true, "observability is unified into a single screen without a 5-tab subnav");
  assert.equal(el.innerHTML, "");

  pal.renderSubnav("gateway", null);
  assert.equal(el.hidden, true);

  pal.renderSubnav("compare", "memory");
  assert.equal(count(el.innerHTML, /<a /g), 4);
  assert.equal(count(el.innerHTML, /class="on"/g), 1);
  assert.match(el.innerHTML, /<a href="#compare\/memory" class="on">Memory race<\/a>/);
  pal.renderSubnav("compare", "models");
  assert.match(el.innerHTML, /<a href="#compare\/models" class="on">Model race<\/a>/);
  pal.renderSubnav("judgment", null);
  assert.match(el.innerHTML, /<a href="#judgment" class="on">Judgment race<\/a>/);
  pal.renderSubnav("evals", null);
  assert.match(el.innerHTML, /<a href="#evals" class="on">Evals<\/a>/);

  pal.renderSubnav("models", null);
  assert.equal(count(el.innerHTML, /<a /g), 3);
  assert.match(el.innerHTML, /<a href="#models" class="on">Models<\/a>/);
  pal.renderSubnav("connections", null);
  assert.match(el.innerHTML, /<a href="#connections" class="on">Connections<\/a>/);
  pal.renderSubnav("tools", null);
  assert.match(el.innerHTML, /<a href="#tools" class="on">Tools<\/a>/);

  pal.renderSubnav("chat", null);
  assert.equal(el.hidden, true);
  assert.equal(el.innerHTML, "");

  zh = true;
  pal.renderSubnav("tools", null);
  assert.equal(el.hidden, false);
  assert.match(el.innerHTML, /<a href="#tools" class="on">工具与技能<\/a>/);
  assert.match(el.innerHTML, /<a href="#connections" class="">外部连接<\/a>/);
  zh = false;
});

test("primary nav highlight follows grouped secondary routes", () => {
  const views = ["chat", "observability", "overview", "gateway", "loop", "graph", "evals", "compare", "judgment", "memory", "tools", "connections", "settings", "models", "database"];
  const anchors = views.map((view) => ({ dataset: { v: view }, classList: makeClassList() }));
  const document = {
    querySelectorAll(selector) {
      assert.equal(selector, "#nav > a[data-v]");
      return anchors;
    },
  };
  const h = harness({ document });
  const expected = {
    chat: "chat", observability: "observability", overview: "observability", gateway: "observability",
    loop: "observability", graph: "observability", evals: "evals", compare: "evals", judgment: "evals",
    memory: "memory", tools: "tools", connections: "tools", settings: "settings", models: "settings", database: "settings",
  };
  for (const [view, primary] of Object.entries(expected)) {
    h.pal.syncPrimaryNav(view);
    const active = anchors.filter((anchor) => anchor.classList.contains("on")).map((anchor) => anchor.dataset.v);
    assert.deepEqual(active, [primary], `view ${view} should light the ${primary} primary nav item`);
  }
});

test("inline-handler arguments survive quotes, HTML and newlines", () => {
  const h = harness();
  const decode = (s) => s
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  for (const value of ["plain", "x');globalThis.pwned=true;//", 'a"b<c>&d', "line1\nline2\\"]) {
    const attr = h.pal._jsq(value);
    assert.doesNotMatch(attr, /[<>"']/);
    assert.equal(JSON.parse(decode(attr)), value);
  }
});

test("workspace folder assignment is explicit, survives channel inference, and follows opened threads", async () => {
  const document = { getElementById: () => null };
  const h = harness({
    document,
    localStorage: memoryStorage({
      lxWorkspacesV1: JSON.stringify({ folders: [{ id: "ws_a", name: "A" }], assign: {}, active: "ws_a" }),
    }),
  });
  // "+ New chat" from any entry point assigns the new session to the active folder.
  h.pal.onNewSessionCreated("new-1");
  assert.equal(h.pal._sessionFolderKey({ id: "new-1", sources: ["telegram"] }, h.pal._loadWsStore()), "ws_a");

  // Selecting the default folder must beat the telegram source inference.
  h.pal.assignSessionToFolder("new-1", "default");
  assert.equal(h.pal._sessionFolderKey({ id: "new-1", sources: ["telegram"] }, h.pal._loadWsStore()), "default");

  // Opening a thread makes its own folder active, so the crumb and highlight agree.
  const opened = [];
  const box = { innerHTML: "", onclick: null };
  const h2 = harness({
    document: { getElementById: (id) => id === "lx-workspaces" ? box : null },
    localStorage: memoryStorage({
      lxWorkspacesV1: JSON.stringify({ folders: [{ id: "ws_a", name: "A" }], assign: {}, active: "ws_a" }),
    }),
    D: {
      home: "C:/tmp/.lingxi-agent",
      settings: {},
      sessions: [{ id: "s2", title: "Phone note", messages: 2, sources: ["telegram"] }],
    },
    SESSION: "s1",
    location: { hash: "#observability" },
    openConversation: async (id) => { opened.push(id); },
  });
  await h2.pal.openWorkspaceThread("s2");
  assert.deepEqual(opened, ["s2"]);
  assert.equal(h2.storage.getItem("lxWorkspacesV1").includes('"active":"ch:telegram"'), true);
  assert.equal(h2.ctx.location.hash, "#chat");
  assert.match(box.innerHTML, /data-ws-action="open" data-ws-id="s2"/);
  assert.doesNotMatch(box.innerHTML, /onclick="openWorkspaceThread/);
});
