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
    source + "\n;globalThis.__pal = { updateInspector, toggleInspector, _palStage, _buildPaletteItems, renderChatWelcome, renderSubnav, syncPrimaryNav, _jsq, _loadWsStore, _sessionFolderKey, assignSessionToFolder, onNewSessionCreated, openWorkspaceThread };",
    ctx,
    { filename: "palette.js" },
  );
  return { ctx, pal: ctx.__pal, storage: ctx.localStorage };
}

function inspectorHarness(options = {}) {
  const box = makeBox();
  const document = { getElementById: (id) => (id === "lx-inspector-body" ? box : null) };
  const h = harness({ ...options, document });
  return { ...h, box };
}

test("updateInspector reads RUNFLOW and the latest call context instead of unknown globals", () => {
  const h = inspectorHarness({
    D: { settings: { provider: "anthropic", model: "claude-live" }, stats: { turns: 3 }, facts: [{}, {}], episodes: [{}] },
    RUNFLOW: {
      active: true, stage: "llm", run_id: "run-9", inFlight: { kind: "llm", iteration: 2 },
      llms: [
        { context_messages: 2, context_chars: 900, accounting: "estimated", context_layers: { system: 100, tools: 50 } },
        { context_messages: 6, context_chars: 4321, accounting: "estimated", context_layers: { system: 1000, tools: 400, memory: 120, results: 2800, chat: 1 } },
      ],
      tools: [{ tool: "calendar", duration_ms: 12, status: "ok" }],
      lastContext: { context_messages: 777, context_chars: 77777, accounting: "counted" },
    },
    // Decoys with the names an earlier palette draft mistakenly read.
    runflowState: { active: false, stage: "done", run_id: "decoy-run", llms: [{ context_messages: 999, context_chars: 999999, accounting: "counted" }], tools: [] },
  });

  assert.doesNotThrow(() => h.pal.updateInspector());
  const html = h.box.innerHTML;
  assert.equal(h.box.writes, 1);
  assert.match(html, /<span>Run flow<\/span>/);
  assert.match(html, /LLM #2 in flight/);
  assert.match(html, /<span>Stage<\/span><code>LLM<\/code>/);
  assert.match(html, /<span>Run<\/span><code>run-9<\/code>/);
  assert.match(html, /Estimated · chars/);
  assert.match(html, /<span>Last call<\/span>\s*<code>6 messages · 4,321 chars<\/code>/);
  assert.match(html, /<div class="meta">system 1k · tools 400 · memory 120 · results 2.8k · chat 1<\/div>/);
  assert.match(html, /<span>calendar<\/span><code>12ms<\/code>/);
  assert.match(html, /claude-live/);
  assert.doesNotMatch(html, /decoy-run|999,999|777 messages|Counted/, "the decoy globals are ignored");

  // The last llm entry can be a provisional llm_start: it still carries the
  // measured context, while missing layers must say so instead of drawing a bar.
  h.ctx.RUNFLOW = {
    active: true, stage: "llm", run_id: "run-10", inFlight: { kind: "llm", iteration: 3 },
    llms: [{ context_messages: 3, context_chars: 1500, accounting: "estimated", context_layers: null }],
    tools: [],
  };
  h.pal.updateInspector();
  assert.equal(h.box.writes, 2);
  const provisional = h.box.innerHTML;
  assert.match(provisional, /<span>Last call<\/span>\s*<code>3 messages · 1,500 chars<\/code>/);
  assert.doesNotMatch(provisional, /6 messages|4,321 chars/);
  assert.match(provisional, /Context layer split not reported/);
  assert.match(provisional, /aria-label="context layers not reported"/);
});

test("inspector falls back from a missing stage, keeps duration_ms ?? ms, and skips unchanged rebuilds", () => {
  const h = inspectorHarness({
    D: { settings: {} },
    RUNFLOW: {
      active: true,
      inFlight: { kind: "tool", tool: "calendar", iteration: 2 },
      tools: [
        { tool: "calendar", duration_ms: 42 },
        { tool: "zero", duration_ms: 0, ms: 9 },
        { tool: "legacy", ms: 17 },
        { tool: "missing" },
      ],
    },
  });
  assert.doesNotThrow(() => h.pal.updateInspector());
  let html = h.box.innerHTML;
  assert.match(html, /<span>Stage<\/span><code>Tools<\/code>/);
  assert.match(html, /tool calendar #2/);
  assert.match(html, /<span>calendar<\/span><code>42ms<\/code>/);
  assert.match(html, /<span>zero<\/span><code>0ms<\/code>/, "duration_ms: 0 is a real value, not missing");
  assert.match(html, /<span>legacy<\/span><code>17ms<\/code>/);
  assert.match(html, /<span>missing<\/span><code>—<\/code>/);
  assert.doesNotMatch(html, />9ms</, "the legacy ms value is not used when duration_ms exists");
  assert.match(html, /<span>Memory<\/span><code>0<\/code>/, "missing D.stats/facts render as zero rather than throwing");

  // The fallback mapping reads only fields that older RUNFLOW state had.
  const stage = h.pal._palStage;
  assert.equal(stage({ stage: "tool" }), "tool");
  assert.equal(stage({ stage: "done", active: true }), "done", "an explicit valid stage wins");
  assert.equal(stage({ stage: "bogus", inFlight: { kind: "tool" }, active: true }), "tool");
  assert.equal(stage({ stage: "bogus", inFlight: { kind: "llm" }, active: true }), "llm");
  assert.equal(stage({ active: true }), "gate");
  assert.equal(stage({ error: "x" }), "error");
  assert.equal(stage({ ended: 123 }), "done");
  assert.equal(stage(null), "idle");
  assert.equal(stage({ stage: "bogus" }), "idle");

  h.pal.updateInspector();
  assert.equal(h.box.writes, 1, "an identical state does not rebuild the panel");
  h.ctx.RUNFLOW.stream = "token by token";
  h.ctx.RUNFLOW.prompt = "streaming prompt";
  h.pal.updateInspector();
  assert.equal(h.box.writes, 1, "streaming text is not part of the inspector state");

  h.ctx.RUNFLOW.tools[0].duration_ms = 99;
  h.pal.updateInspector();
  assert.equal(h.box.writes, 2, "a changed tool duration rebuilds the panel");
  html = h.box.innerHTML;
  assert.match(html, /<span>calendar<\/span><code>99ms<\/code>/);
  assert.doesNotMatch(html, />42ms</);

  h.ctx.RUNFLOW.run_id = "run-new";
  h.pal.updateInspector();
  assert.equal(h.box.writes, 3);
  h.ctx.RUNFLOW.stage = "llm";
  h.pal.updateInspector();
  assert.equal(h.box.writes, 4);
  assert.match(h.box.innerHTML, /<span>Stage<\/span><code>LLM<\/code>/);
  assert.doesNotThrow(() => h.pal.updateInspector());
  assert.equal(h.box.writes, 4);
});

test("inspector shows idle and missing-context states without inventing values", () => {
  const h = inspectorHarness({ D: { settings: { provider: "anthropic" }, stats: { turns: 1 } } });
  assert.doesNotThrow(() => h.pal.updateInspector());
  let html = h.box.innerHTML;
  assert.match(html, /Idle/);
  assert.match(html, /No turn context yet/);
  assert.match(html, /No tools called yet/);
  assert.match(html, /<span>chars<\/span>/);
  assert.match(html, /Context layer split not reported/);
  assert.doesNotMatch(html, /Counted|Estimated/);

  h.ctx.RUNFLOW = { active: false, error: "boom", llms: [{ context_messages: 2, context_chars: null }], tools: [] };
  h.pal.updateInspector();
  html = h.box.innerHTML;
  assert.match(html, /<span>Stage<\/span><code>Error<\/code>/);
  assert.match(html, /2 messages/);
  assert.doesNotMatch(html, /2 messages · /, "no character count is invented when it was not reported");
  assert.match(html, /<span>chars<\/span>/);

  h.ctx.RUNFLOW = {
    active: false, stage: "done", tools: [],
    llms: [{
      context_messages: 1, context_chars: 5, accounting: "estimated",
      context_layers: { system: NaN, tools: -5, memory: 0, results: null },
    }],
  };
  h.pal.updateInspector();
  html = h.box.innerHTML;
  assert.match(html, /Estimated · chars/);
  assert.match(html, /Context layer split not reported/);
  assert.doesNotMatch(html, /<div class="lx-ctx-bar"[^>]*><i /, "no bar segments are drawn from unusable layer values");

  // Missing DOM targets and missing D are safe no-ops.
  const noBox = harness({ document: { getElementById: () => null }, D: { settings: {} } });
  assert.doesNotThrow(() => noBox.pal.updateInspector());
  const noData = inspectorHarness();
  assert.doesNotThrow(() => noData.pal.updateInspector());
  assert.equal(noData.box.writes, 0);
});

test("toggleInspector only flips and persists the panel inside the chat workspace", () => {
  const storage = memoryStorage();
  const body = { classList: makeClassList(["mode-chat"]) };
  const chat = harness({
    document: { body },
    localStorage: storage,
    window: { matchMedia: () => ({ matches: false }) },
  });
  chat.pal.toggleInspector();
  assert.equal(body.classList.contains("inspector-closed"), true);
  assert.equal(storage.getItem("lxInspectorClosed"), "1");
  chat.pal.toggleInspector();
  assert.equal(body.classList.contains("inspector-closed"), false);
  assert.equal(storage.getItem("lxInspectorClosed"), "0");

  const otherStorage = memoryStorage();
  const otherBody = { classList: makeClassList(["mode-observability"]) };
  const other = harness({
    document: { body: otherBody },
    localStorage: otherStorage,
    window: { matchMedia: () => ({ matches: false }) },
  });
  other.pal.toggleInspector();
  other.pal.toggleInspector();
  assert.equal(otherBody.classList.contains("inspector-closed"), false);
  assert.equal(otherStorage.getItem("lxInspectorClosed"), null, "outside chat the shortcut must not write a preference");

  // Below 1080px the responsive layout hides the inspector: do not flip it invisibly.
  const narrowBody = { classList: makeClassList(["mode-chat"]) };
  const narrowStorage = memoryStorage();
  const narrow = harness({
    document: { body: narrowBody },
    localStorage: narrowStorage,
    window: { matchMedia: (query) => ({ matches: /1080/.test(query) }) },
  });
  narrow.pal.toggleInspector();
  assert.equal(narrowBody.classList.contains("inspector-closed"), false);
  assert.equal(narrowStorage.getItem("lxInspectorClosed"), null);

  const noDocument = harness();
  assert.doesNotThrow(() => noDocument.pal.toggleInspector());
  const noBody = harness({ document: { body: null } });
  assert.doesNotThrow(() => noBody.pal.toggleInspector());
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
  assert.equal(items.find((item) => item.label === "Toggle inspector").sub, "Ctrl+I");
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
  assert.equal(el.hidden, false);
  assert.equal(count(el.innerHTML, /<a /g), 5);
  assert.equal(count(el.innerHTML, /class="on"/g), 1);
  assert.match(el.innerHTML, /<a href="#observability" class="on">Observability<\/a>/);
  assert.match(el.innerHTML, /<a href="#graph" class="">Graph<\/a>/);

  pal.renderSubnav("gateway", null);
  assert.equal(count(el.innerHTML, /class="on"/g), 1);
  assert.match(el.innerHTML, /<a href="#gateway" class="on">Gateway<\/a>/);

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
