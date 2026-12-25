// Run with: node --test desktop/tests/contextviz.test.mjs
// Honest context accounting, Squarified treemap geometry, dual-meaning 400
// cells, keyed DOM identity/focus and signature-short-circuited refreshes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, "../../lingxi/ops/static/js");
const runflowSrc = readFileSync(join(jsDir, "runflow.js"), "utf8");
const contextvizSrc = readFileSync(join(jsDir, "contextviz.js"), "utf8");
const paletteSrc = readFileSync(join(jsDir, "palette.js"), "utf8");

const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function memoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    contains: (c) => set.has(c),
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function makeSvgNode() {
  return { innerHTML: "", _cvPanelSig: undefined, _cvAllocSig: undefined, _cvTmKeys: undefined };
}

function makeCtxEl() {
  const nodes = new Map();
  function plainNode() {
    return {
      textContent: "", _attrs: {}, classList: makeClassList(),
      get hidden() { return Object.prototype.hasOwnProperty.call(this._attrs, "hidden"); },
      set hidden(v) { if (v) this._attrs.hidden = ""; else delete this._attrs.hidden; },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
      removeAttribute(k) { delete this._attrs[k]; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
  }
  for (const sel of [
    "[data-cv-badge]", "[data-cv-provider]", "[data-cv-sub]", "[data-cv-empty]",
    "[data-cv-delta]", "[data-cv-capnote]", "[data-cv-headroom]",
  ]) nodes.set(sel, plainNode());
  for (const mode of ["treemap", "grid400"]) {
    const btn = plainNode();
    btn._attrs["aria-pressed"] = mode === "treemap" ? "true" : "false";
    nodes.set(`button[data-cv-mode="${mode}"]`, btn);
    nodes.set(`[data-cv-panel="${mode}"]`, plainNode());
  }
  nodes.set('svg[data-cv-svg="treemap"]', makeSvgNode());
  nodes.set('svg[data-cv-svg="grid400"]', makeSvgNode());
  const legend = {
    innerHTML: "", _cvKeys: undefined, _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
    getAttribute(k) { return this._attrs[k] ?? null; },
  };
  const details = {
    innerHTML: "", _cvKeys: undefined, _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
    getAttribute(k) { return this._attrs[k] ?? null; },
  };
  nodes.set("[data-cv-legend]", legend);
  nodes.set("[data-cv-details]", details);
  const el = {
    _attrs: {}, _html: "", htmlWrites: 0, nodes,
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); this.htmlWrites++; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector(sel) { return nodes.get(sel) || null; },
    querySelectorAll() { return []; },
  };
  return el;
}

function contextStateHarness(options = {}) {
  const root = { _attrs: {}, setAttribute(k, v) { this._attrs[k] = String(v); }, removeAttribute(k) { delete this._attrs[k]; } };
  const flowEl = { innerHTML: "" };
  const ctxEl = makeCtxEl();
  const trendEl = { innerHTML: "" };
  const dom = {
    "lx-context-viz": root, "lx-hero-flow": flowEl, "lx-hero-ctx": ctxEl, "lx-hero-trend": trendEl,
  };
  const store = memoryStorage(options.storage || {});
  const ctx = {
    console, Math, Date, Number, String, Object, Array, JSON, Map, Set,
    window: { lingxiDaemonMode: false },
    localStorage: store,
    langZh: () => !!options.zh,
    esc: escHtml,
    OBS: undefined,
    document: {
      hidden: false,
      body: { classList: { contains: () => false } },
      getElementById: (id) => dom[id] || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    RUNFLOW: options.runflow || {
      active: false, ended: 1, phase: "done", run_id: "", inFlight: null,
      llms: [], tools: [], trimmed: [], stream: "", reply: "", error: null,
      latency_ms: null, model: "", gateway: "dashboard", replay: false,
    },
  };
  vm.runInNewContext(
    contextvizSrc + "\n;globalThis.__cv = {" +
      "lxSquarify, lxAllocate400, lxContextCardInner, lxTrendCardInner, _cvCurrentState," +
      "_cvLabelTier, _cvGridModel, _cvRefreshSig, _cvBadgeText, _cvProviderPill," +
      "setContextVizMode, contextVizRefresh, lxCvTrace, lxObservabilityHero" +
      "};" +
      "globalThis.__counts = {ctxInner: 0, card: 0};" +
      "const __origCtxInner = _cvContextInner;" +
      "_cvContextInner = function(s, o){ __counts.ctxInner++; return __origCtxInner(s, o); };" +
      "const __origCard = lxContextCardInner;" +
      "lxContextCardInner = function(s){ __counts.card++; return __origCard(s); };" +
      "globalThis.__setMode = function(m){ _cvMode = m === 'grid400' ? 'grid400' : 'treemap'; };",
    ctx, { filename: "contextviz.js" });
  return { ctx, cv: ctx.__cv, counts: ctx.__counts, dom, root, ctxEl, flowEl, trendEl, store };
}

function runnerHarness() {
  const watchers = [];
  const dom = {
    "lx-chat-telemetry": { innerHTML: "" },
    "lx-workspaces": { innerHTML: "" },
    "lx-ws-crumb": { textContent: "" },
    "lx-ws-chip-name": { textContent: "" },
    "lx-chat-title": { textContent: "" },
    "lx-hero-flow": { innerHTML: "" },
    "lx-hero-ctx": makeCtxEl(),
    "lx-hero-trend": { innerHTML: "" },
    "lx-context-viz": { setAttribute() {}, removeAttribute() {} },
  };
  const ctx = {
    console, Math, Date, Number, String, Object, Array, JSON, Map, Set,
    window: { lingxiDaemonMode: false },
    localStorage: memoryStorage(),
    D: {
      home: "C:/Users/demo/.lingxi-agent",
      settings: { model: "deepseek-v4.1-flash", provider: "deepseek" },
      stats: { turns: 3 }, facts: [1, 2], episodes: [1],
      sessions: [
        { id: "s1", title: "Weekly Sync", messages: 4, sources: ["dashboard"] },
        { id: "s2", title: "Phone note", messages: 2, sources: ["telegram"] },
      ],
    },
    SESSION: "s1", CHAT: [],
    turnWatchers: watchers,
    esc: escHtml,
    langZh: () => false,
    renderMarkdown: (s) => String(s),
    document: {
      hidden: false,
      body: { classList: { contains: (c) => c === "mode-chat" } },
      getElementById: (id) => dom[id] || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
  vm.runInNewContext(
    runflowSrc + "\n" + contextvizSrc + "\n" + paletteSrc + "\n" +
      "globalThis.__rf = RUNFLOW;" +
      "globalThis.__counts = {ctxInner: 0, card: 0};" +
      "const __origCtxInner = _cvContextInner;" +
      "_cvContextInner = function(s, o){ __counts.ctxInner++; return __origCtxInner(s, o); };" +
      "const __origCard = lxContextCardInner;" +
      "lxContextCardInner = function(s){ __counts.card++; return __origCard(s); };",
    ctx, { filename: "contextviz.js" });
  return { ctx, watchers, dom, counts: ctx.__counts };
}

test("RUNFLOW telemetry bar keeps char estimates and provider tokens in separate slots", () => {
  const { ctx, watchers, dom } = runnerHarness();
  ctx.renderWorkspaces();
  assert.match(dom["lx-workspaces"].innerHTML, /\.lingxi-agent/);
  assert.match(dom["lx-workspaces"].innerHTML, /Weekly Sync/);
  assert.match(dom["lx-workspaces"].innerHTML, /telegram/);

  ctx.runFlowBegin("check schedule", "daemon");
  const on = watchers[0];
  on({
    kind: "llm_start", run_id: "run_abcdef1234", iteration: 1, model: "deepseek-v4.1-flash",
    context: { messages: 2, chars: 1800, layers: { system: 600, tools: 400, memory: 200, results: 0, chat: 600 }, accounting: "estimated", unit: "chars", layers_total_chars: 1800 },
  });
  assert.equal(ctx.__rf.stage, "llm");
  assert.equal(ctx.__rf.run_id, "run_abcdef1234");
  assert.match(dom["lx-chat-telemetry"].innerHTML, /data-tele="session"/);
  assert.match(dom["lx-chat-telemetry"].innerHTML, /is-live/);
  assert.match(dom["lx-chat-telemetry"].innerHTML, /1\.8k chars/);
  assert.equal(dom["lx-chat-title"].textContent, "Weekly Sync");

  on({ kind: "tool_start", tool: "list_events", call_id: "c1", iteration: 1 });
  assert.equal(ctx.__rf.stage, "tool");
  on({ kind: "tool", tool: "list_events", duration_ms: 42, output: "ok", call_id: "c1" });
  on({
    kind: "llm", iteration: 2, stop_reason: "end_turn", usage: { in: 512, out: 64 },
    duration_ms: 600, ttft_ms: 115,
    context: { messages: 4, chars: 2400, layers: { system: 600, tools: 400, memory: 200, results: 600, chat: 600 }, accounting: "estimated", unit: "chars", layers_total_chars: 2400 },
    trimmed: [{ reason: "shrink_seen", before_chars: 5000, after_chars: 2100 }],
  });
  on({ kind: "done", reply: "All clear", latency_ms: 950, model: "deepseek-v4.1-flash" });
  assert.equal(ctx.__rf.stage, "done");
  assert.match(dom["lx-chat-telemetry"].innerHTML, /512 tok/);
  assert.match(dom["lx-chat-telemetry"].innerHTML, /576 · cache —/);
});

test("estimated chars and provider input tokens render as distinct honest badges", () => {
  const runflow = {
    active: false, ended: 1, phase: "done", run_id: "run-1", inFlight: null, tools: [], trimmed: [],
    llms: [{
      pending: false, iteration: 1, in: 1200, out: 80, model: "m1",
      context_messages: 2, context_chars: 15000, context_layers: null,
      context_layers_total_chars: 17300, accounting: "estimated", context_unit: "chars",
      context_window: null, context_window_source: null,
      context: {
        messages: 2, chars: 15000, accounting: "estimated", unit: "chars",
        layers: { system: 10000, tools: 2300, memory: 1000, results: 2000, chat: 2000 },
        layers_total_chars: 17300, window: null, window_source: null,
      },
    }],
  };
  const h = contextStateHarness({ runflow });
  const state = h.cv._cvCurrentState();
  assert.equal(state.layersTotalChars, 17300);
  assert.equal(state.chars, 15000);
  assert.equal(state.countedIn, 1200);
  assert.equal(state.countedOut, 80);
  assert.equal(state.unit, "chars");
  assert.equal(state.accounting, "estimated");
  const html = h.cv.lxContextCardInner();
  assert.match(html, /data-cv-badge[^>]*>Estimated · 17\.3k chars</);
  assert.match(html, /data-cv-provider[^>]*>Provider input · 1\.2k tok</);
  assert.doesNotMatch(html, /Counted/);
  assert.doesNotMatch(html, /Counted · 1\.2k tok/);
  assert.match(html, /5 layers total 17,300 chars \(includes 2,300 chars tool schemas\)/);
  // A provider-reported number alone never relabels the estimated layers as Counted.
  assert.match(html, /Estimated · 17\.3k chars/);
  assert.match(html, /Provider input · 1\.2k tok/);

  const zh = contextStateHarness({ runflow, zh: true });
  const zhHtml = zh.cv.lxContextCardInner();
  assert.match(zhHtml, /data-cv-badge[^>]*>按字符估算 · 17\.3k 字符</);
  assert.match(zhHtml, /data-cv-provider[^>]*>供应商输入 · 1\.2k Token</);
  assert.doesNotMatch(zhHtml, /已计数|Counted/);
});

test("Counted badge only appears for token-unit counted context, not estimated chars", () => {
  const runflow = {
    active: false, ended: 1, phase: "done", run_id: "run-t", inFlight: null, tools: [], trimmed: [],
    llms: [{
      pending: false, iteration: 1, in: 900, out: 40, model: "m1",
      context: { messages: 1, chars: 1200, accounting: "counted", unit: "tokens", layers: { system: 1200 }, layers_total_chars: 1200, window: 10000, window_source: "provider" },
    }],
  };
  const counted = contextStateHarness({ runflow });
  const countedHtml = counted.cv.lxContextCardInner();
  assert.match(countedHtml, /Counted · 1\.2k tok/);
  assert.match(countedHtml, /Provider input · 900 tok/);
  // Estimated chars plus a declared token window must still stay Estimated.
  const estimated = JSON.parse(JSON.stringify(runflow));
  estimated.llms[0].context.accounting = "estimated";
  estimated.llms[0].context.unit = "chars";
  const est = contextStateHarness({ runflow: estimated });
  const estHtml = est.cv.lxContextCardInner();
  assert.match(estHtml, /Estimated · 1\.2k chars/);
  assert.doesNotMatch(estHtml, /Counted/);
  assert.match(estHtml, /Provider input · 900 tok/);
});

test("lxSquarify keeps extreme layer ratios in bounds with readable minimum short edges", () => {
  const h = contextStateHarness();
  const items = [
    { key: "system", label: "system", cls: "lx-seg-sys", value: 50000 },
    { key: "tools", label: "tools", cls: "lx-seg-tools", value: 10000 },
    { key: "memory", label: "memory", cls: "lx-seg-mem", value: 40 },
    { key: "results", label: "results", cls: "lx-seg-res", value: 20 },
    { key: "chat", label: "chat", cls: "lx-seg-chat", value: 10 },
  ];
  const rects = h.cv.lxSquarify(items, { x: 0, y: 0, w: 400, h: 88 });
  assert.equal(rects.length, 5);
  for (const r of rects) {
    for (const k of ["x", "y", "w", "h", "value"]) assert.ok(Number.isFinite(r[k]), `${r.key}.${k}=${r[k]}`);
    assert.ok(r.w >= 0 && r.h >= 0, "no negative dimensions");
    assert.ok(r.x >= -1e-6 && r.y >= -1e-6, "inside top-left bound");
    assert.ok(r.x + r.w <= 400 + 1e-6, `${r.key} inside right bound`);
    assert.ok(r.y + r.h <= 88 + 1e-6, `${r.key} inside bottom bound`);
    assert.ok(Math.min(r.w, r.h) >= 18 - 0.05, `${r.key} short edge ${Math.min(r.w, r.h)} >= MIN_EDGE 18`);
    assert.equal(r.rawValue, r.value);
  }
  const byKey = Object.fromEntries(rects.map((r) => [r.key, r]));
  assert.deepEqual(items.map((it) => byKey[it.key].value), [50000, 10000, 40, 20, 10],
    "geometry protects readability but keeps raw values");
  // Tiny tiles must not receive text; only w>=68&&h>=34 gets names, >=42&&h>=22 gets abbreviation.
  for (const r of rects) {
    const tier = h.cv._cvLabelTier(r);
    if (r.w >= 68 && r.h >= 34) assert.equal(tier, "full", `${r.key} ${r.w}x${r.h}`);
    else if (r.w >= 42 && r.h >= 22) assert.equal(tier, "short", `${r.key} ${r.w}x${r.h}`);
    else assert.equal(tier, "none", `${r.key} ${r.w}x${r.h}`);

    const html = h.cv.lxContextCardInner({
      layers: { system: 50000, tools: 10000, memory: 40, results: 20, chat: 10 },
      chars: 60070, unit: "chars", accounting: "estimated", windowTokens: null, countedIn: null,
      llms: [], rf: {}, phase: "done",
    });
    for (const m of html.matchAll(/<g class="lx-tm-tile[^"]*" data-layer-key="([^"]+)" data-tier="([^"]+)"[^>]*>(.*?)<\/g>/g)) {
      const tier = m[2];
      const hasText = /<text /.test(m[3]);
      assert.equal(hasText, tier !== "none", `${m[1]} tier ${tier} text=${hasText}`);
    }
  }
  assert.equal(h.cv.lxSquarify([], { x: 0, y: 0, w: 400, h: 88 }).length, 0);
  assert.equal(h.cv.lxSquarify(items, { x: 0, y: 0, w: 0, h: 88 }).length, 0);
});

test("lxAllocate400: composition always 400 with min 1/nonzero and no free; window mode splits used/free", () => {
  const h = contextStateHarness();
  const layers = { system: 50000, tools: 10000, memory: 40, results: 20, chat: 10 };
  const comp = h.cv.lxAllocate400(Object.entries(layers).map(([key, value]) => ({ key, label: key, cls: "lx-seg-" + key, value })));
  assert.equal(comp.length, 400);
  assert.equal(comp.filter((c) => c.free || c.key === "free").length, 0, "composition has no free cells");
  for (const key of Object.keys(layers)) {
    assert.ok(comp.filter((c) => c.key === key).length >= 1, `${key} gets at least one cell`);
  }
  const stateComp = { layers, unit: "chars", accounting: "estimated", windowTokens: 10000, countedIn: 2500, llms: [] };
  const cellsFromState = h.cv.lxAllocate400(stateComp);
  assert.equal(cellsFromState.length, 400);
  assert.equal(cellsFromState.filter((c) => c.free).length, 0,
    "a token window with char-unit layers stays a composition chart");
  const gmComp = h.cv._cvGridModel(stateComp);
  assert.equal(gmComp.branch, "composition");
  assert.equal(gmComp.subtitle, "Composition · 400 cells");
  assert.equal(gmComp.cells.length, 400);

  const windowState = {
    layers: { system: 1000, tools: 500 },
    unit: "tokens", accounting: "counted", windowTokens: 10000, countedIn: 2500,
    windowSource: "provider", llms: [],
  };
  const cells = h.cv.lxAllocate400(windowState);
  assert.equal(cells.length, 400);
  const free = cells.filter((c) => c.free === true || c.key === "free");
  const used = cells.filter((c) => !(c.free === true || c.key === "free"));
  assert.equal(used.length, 100, "2500 / 10000 * 400 = 100 used cells");
  assert.equal(free.length, 300, "the remaining 300 cells are rendered free");
  assert.ok(used.every((c) => c.key === "system" || c.key === "tools"));
  assert.ok(used.some((c) => c.key === "system") && used.some((c) => c.key === "tools"));
  assert.ok(free.every((c) => c.cls === "lx-cell-free"));
  const gm = h.cv._cvGridModel(windowState, []);
  assert.equal(gm.branch, "window");
  assert.equal(gm.used + gm.free, 400);
  assert.match(gm.subtitle, /Window usage · 1 cell = 0\.25% of 10000 tok/);
  assert.match(gm.subtitle, /provider/);
  assert.match(gm.capacityNote, /provider-reported input tokens/);
  // Rendered grid has exactly 400 rects with 300 .lx-cell-free.
  h.ctx.__setMode("grid400");
  const gridHtml = h.cv.lxContextCardInner(windowState);
  assert.equal((gridHtml.match(/<rect /g) || []).length, 400);
  assert.equal((gridHtml.match(/lx-cell-free/g) || []).length, 300);
  assert.match(gridHtml, /Window usage · 1 cell = 0\.25% of 10000 tok/);
});

test("mode switch preserves button DOM identity and aria-pressed without template recompute", () => {
  const h = contextStateHarness();
  assert.equal(h.cv.contextVizRefresh(), true, "first refresh paints the hero");
  const btnT = h.ctxEl.nodes.get('button[data-cv-mode="treemap"]');
  const btnG = h.ctxEl.nodes.get('button[data-cv-mode="grid400"]');
  assert.equal(btnT.getAttribute("aria-pressed"), "true");
  assert.equal(btnG.getAttribute("aria-pressed"), "false");
  const htmlWrites = h.ctxEl.htmlWrites;
  const innerBefore = h.counts.ctxInner;
  h.ctxEl._html = "marker";
  h.cv.setContextVizMode("grid400");
  assert.equal(h.ctxEl.nodes.get('button[data-cv-mode="treemap"]'), btnT, "Tiles button DOM node survives");
  assert.equal(h.ctxEl.nodes.get('button[data-cv-mode="grid400"]'), btnG, "400-cell button DOM node survives");
  assert.equal(btnT.getAttribute("aria-pressed"), "false");
  assert.equal(btnG.getAttribute("aria-pressed"), "true");
  assert.equal(h.ctxEl.nodes.get("[data-cv-panel=\"treemap\"]").hidden, true);
  assert.equal(h.ctxEl.nodes.get("[data-cv-panel=\"grid400\"]").hidden, false);
  assert.equal(h.ctxEl.htmlWrites, htmlWrites, "mode toggle never replaces the card innerHTML");
  assert.equal(h.counts.ctxInner, innerBefore, "mode toggle patches existing DOM, no template recompute");
  assert.equal(h.ctxEl._html, "marker");
  assert.equal(h.store.getItem("lxContextVizMode"), "grid400");
  h.cv.setContextVizMode("treemap");
  assert.equal(h.ctxEl.nodes.get('button[data-cv-mode="treemap"]'), btnT);
  assert.equal(h.ctxEl.nodes.get('button[data-cv-mode="grid400"]'), btnG);
  assert.equal(btnT.getAttribute("aria-pressed"), "true");
  assert.equal(btnG.getAttribute("aria-pressed"), "false");
  assert.equal(h.counts.ctxInner, innerBefore);
  assert.equal(h.ctxEl.htmlWrites, htmlWrites);
});

test("500 streaming text deltas cause zero context-card template recomputes", () => {
  const { ctx, watchers, counts, dom } = runnerHarness();
  const on = watchers[0];
  ctx.runFlowBegin("stream me", "dashboard");
  on({
    kind: "llm_start", run_id: "run-stream", iteration: 1, call_id: "c1", model: "m1",
    context: {
      messages: 2, chars: 15000, accounting: "estimated", unit: "chars",
      layers: { system: 10000, tools: 2300, memory: 1000, results: 2000, chat: 2000 }, layers_total_chars: 17300,
    },
  });
  const ctxCardBefore = dom["lx-hero-ctx"].innerHTML;
  const htmlWritesBefore = dom["lx-hero-ctx"].htmlWrites;
  const before = { ...counts };
  for (let i = 0; i < 500; i++) on({ kind: "text", delta: "a" });
  assert.equal(ctx.__rf.stream.length, 500, "all deltas still accumulated into the stream buffer");
  assert.equal(counts.card, before.card, "no lxContextCardInner recompute across 500 deltas");
  assert.equal(counts.ctxInner, before.ctxInner, "no _cvContextInner template compute across 500 deltas");
  assert.equal(dom["lx-hero-ctx"].innerHTML, ctxCardBefore, "hero context DOM is untouched");
  assert.equal(dom["lx-hero-ctx"].htmlWrites, htmlWritesBefore, "zero innerHTML writes to the context card");
  // A real context/usage change patches values in place (still no template
  // recompute and still no innerHTML replacement on the focusable card).
  on({
    kind: "llm", iteration: 1, call_id: "c1", stop_reason: "tool_use", usage: { in: 1200, out: 30 },
    duration_ms: 100, ttft_ms: 20,
    context: { messages: 3, chars: 16000, accounting: "estimated", unit: "chars", layers: { system: 10000, tools: 2300, memory: 1000, results: 2700, chat: 2000 }, layers_total_chars: 18000 },
  });
  assert.equal(counts.card, before.card, "keyed DOM patches never recompute the card template");
  assert.equal(dom["lx-hero-ctx"].htmlWrites, htmlWritesBefore, "keyed patch does not replace the card innerHTML");
  assert.equal(dom["lx-hero-ctx"].nodes.get("[data-cv-badge]").textContent, "Estimated · 18k chars");
  assert.equal(dom["lx-hero-ctx"].nodes.get("[data-cv-provider]").textContent, "Provider input · 1.2k tok");
});

test("trim honesty: message body trimmed -2,900 chars with sent +400 chars, no token savings claim", () => {
  const runflow = {
    active: false, ended: 1, phase: "done", run_id: "run-trim", inFlight: null, tools: [],
    trimmed: [
      { reason: "shrink_seen", call_id: "call_1", before_chars: 5000, after_chars: 2100 },
    ],
    llms: [
      {
        pending: false, iteration: 1, call_id: "c1", in: 800, out: 20,
        context_messages: 2, context_chars: 8000, accounting: "estimated", context_unit: "chars",
        context_layers: { system: 2000, tools: 400, memory: 500, results: 3000, chat: 2100 },
        context_layers_total_chars: 8000,
        trims: [{ reason: "shrink_seen", call_id: "call_1", before_chars: 5000, after_chars: 2100 }],
      },
      {
        pending: false, iteration: 2, call_id: "c2", in: 1400, out: 30,
        context_messages: 4, context_chars: 8400, accounting: "estimated", context_unit: "chars",
        context_layers: { system: 2000, tools: 400, memory: 500, results: 3400, chat: 2100 },
        context_layers_total_chars: 8400,
        trims: [],
      },
    ],
  };
  const h = contextStateHarness({ runflow });
  const trend = h.cv.lxTrendCardInner();
  assert.match(trend, /Message body trimmed 5000 -> 2100 chars \(-2,900 chars, shrink_seen\)/);
  assert.match(trend, /-2,900 chars/);
  assert.match(trend, /Sent chars: 8000 -> 8400 \(\+400 chars\)/);
  assert.match(trend, /Message body trimmed/);
  assert.doesNotMatch(trend, /saved 2,900 tokens|saves 2,900 tokens/i);
  assert.doesNotMatch(trend, /\d+% of (?:the )?window|window \d+%/i);
  assert.doesNotMatch(trend, /2900 tok/);
  const html = h.cv.lxContextCardInner();
  assert.match(html, /Estimated · 8\.4k chars/);
  assert.match(html, /Provider input · 1\.4k tok/);
});
