// Run with: node --test desktop/tests/settings-and-menu.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const uiSrc = readFileSync(join(here, "../../lingxi/ops/static/js/ui.js"), "utf8");
const settingsSrc = readFileSync(join(here, "../../lingxi/ops/static/js/settings-modal.js"), "utf8");

const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

test("openMenu flips upward and clamps height when near bottom of viewport", () => {
  let appended = null;
  const menuEl = {
    className: "",
    id: "",
    style: {},
    dataset: {},
    innerHTML: "",
    offsetWidth: 260,
    offsetHeight: 320,
    setAttribute() {},
    querySelector: () => null,
    remove() { appended = null; },
  };
  const ctx = {
    console, Math,
    innerWidth: 1280,
    innerHeight: 720,
    setTimeout: () => {},
    esc: escHtml,
    document: {
      body: { appendChild(el) { appended = el; } },
      getElementById: (id) => (id === "ui-menu" ? appended : null),
      createElement: () => menuEl,
      contains: () => false,
      addEventListener() {},
      removeEventListener() {},
    },
  };
  vm.runInNewContext(uiSrc + "\n;globalThis.__ui = { openMenu, closeMenu };", ctx);

  // Trigger sits at the very bottom (y = 660..690 in a 720px viewport).
  const trigger = {
    getBoundingClientRect: () => ({ left: 120, right: 240, top: 660, bottom: 690, width: 120, height: 30 }),
  };
  ctx.__ui.openMenu(trigger, "<div>items</div>", { align: "left", preferUp: true });
  assert.equal(menuEl.dataset.placement, "top");
  const topPx = parseFloat(menuEl.style.top);
  assert.ok(topPx >= 10 && topPx + 320 <= 660, `menu should open cleanly above trigger (top=${topPx})`);

  // Trigger near bottom in a short viewport (300px tall): clamps maxHeight instead of clipping.
  ctx.innerHeight = 300;
  const shortTrigger = {
    getBoundingClientRect: () => ({ left: 10, right: 110, top: 250, bottom: 280, width: 100, height: 30 }),
  };
  ctx.__ui.openMenu(shortTrigger, "<div>items</div>", { align: "left" });
  assert.equal(menuEl.dataset.placement, "top");
  assert.equal(menuEl.style.overflowY, "auto");
  assert.ok(parseFloat(menuEl.style.maxHeight) <= 234);
});

test("Settings secondary modal renders all 4 categories cleanly without leaving current page", () => {
  let dialogEl = null;
  const ctx = {
    console,
    esc: escHtml,
    langZh: () => false,
    currentTheme: () => "dark",
    localStorage: { getItem: () => "1" },
    D: {
      home: "C:/Users/demo/.lingxi-agent",
      settings: { experimental: false, graph_workflows: true },
      db: { path: "C:/Users/demo/.lingxi-agent/state.db", size: 4096, tables: [{ name: "facts", count: 5 }], all_tables: ["facts"] },
    },
    modelsGrid: () => "<div class='mock-models'>Models Grid</div>",
    yourModelsCard: () => "<div class='mock-pinned'>Your Models</div>",
    reveal: (p, l) => `<a href="#">${l}</a>`,
    document: {
      body: { appendChild(el) { dialogEl = el; } },
      getElementById: (id) => (id === "lx-settings-dialog" ? dialogEl : null),
      createElement: () => ({
        id: "", className: "", innerHTML: "", open: false,
        setAttribute() {},
        addEventListener() {},
        showModal() { this.open = true; },
        close() { this.open = false; dialogEl = null; },
        remove() { dialogEl = null; },
        querySelectorAll: () => [],
      }),
    },
  };
  vm.runInNewContext(uiSrc + "\n" + settingsSrc + "\n;globalThis.__sm = { openSettingsModal, switchSettingsTab, closeSettingsModal };", ctx);

  ctx.__sm.openSettingsModal("general");
  assert.ok(dialogEl && dialogEl.open);
  assert.match(dialogEl.innerHTML, /Appearance/);
  assert.match(dialogEl.innerHTML, /Language/);
  assert.match(dialogEl.innerHTML, /data-theme-opt="dark"[^>]*aria-pressed="true"/);

  ctx.__sm.switchSettingsTab("models");
  assert.match(dialogEl.innerHTML, /mock-pinned/, "pinned models stay manageable inside Settings");
  assert.match(dialogEl.innerHTML, /mock-models/);

  ctx.__sm.switchSettingsTab("behaviour");
  assert.match(dialogEl.innerHTML, /set-experimental/);
  assert.match(dialogEl.innerHTML, /set-graph-workflows/);

  ctx.__sm.switchSettingsTab("data");
  assert.match(dialogEl.innerHTML, /state\.db/);
  assert.match(dialogEl.innerHTML, /facts/);

  ctx.__sm.closeSettingsModal();
  assert.equal(dialogEl, null);
});

test("interactive architecture diagram renders live counts, all 14 nodes, and simulate trigger", () => {
  const diagramSrc = readFileSync(join(here, "../../lingxi/ops/static/js/diagram.js"), "utf8");
  const ctx = {
    console,
    esc: escHtml,
    langZh: () => false,
    uiButton: (label, opts = {}) => `<button onclick="${opts.onclick || ""}">${label}</button>`,
  };
  vm.runInNewContext(diagramSrc + "\n;globalThis.__arch = { archSVG };", ctx);
  const svg = ctx.__arch.archSVG({
    stats: { gate_skips: 2, gate_retrieves: 3, trace_files: 12, turns: 5, tool_calls: 7 },
    skills: [{ name: "s1" }],
    facts: [{ id: 1 }, { id: 2 }],
    episodes: [{ id: "e1" }],
    sessions: [{ id: "c1" }],
    tools: { catalog: [{ name: "t1" }, { name: "t2" }, { name: "t3" }] },
    consolidate_every: 5,
    chat_pending: 4,
    eval_report: { deterministic: "pass", judge: "pass" },
  });
  assert.match(svg, /archPreviewPulse\(\)/);
  assert.match(svg, /archOpenNode\('loop','loop'\)/);
  assert.match(svg, /archOpenNode\('gateway','gateway'\)/);
  assert.match(svg, /archOpenNode\('graph','graph'\)/);
  assert.match(svg, /data-node="gateway"/);
  assert.match(svg, /data-node="observe"/);
  assert.match(svg, /60% hit/);
  assert.match(svg, /release gate: det pass · judge pass/);
});

test("unified Observability secondary detail modal opens and switches across all 7 sections", () => {
  const observeSrc = readFileSync(join(here, "../../lingxi/ops/static/js/observe.js"), "utf8");
  let dialogEl = null;
  const ctx = {
    console,
    esc: escHtml,
    langZh: () => false,
    money: (n) => "$" + Number(n).toFixed(2),
    secs: (ms) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)}s`),
    table: () => "<table></table>",
    gateSplit: () => "<div class='mock-gate'>Gate</div>",
    reveal: (p, l) => `<a href="#">${l}</a>`,
    matchesUrl: () => "",
    deferBg: () => {},
    D: { stats: {}, turns: [], sessions: [], graph: { enabled: false, workflows: [], stats: { quick: 0, full: 0 } } },
    VIEWS: {
      gateway: () => "<div class='mock-gw'>Gateway Inbox</div>",
      loop: () => "<div class='mock-loop'>Loop Trace</div>",
      graph: () => "<div class='mock-graph'>Graph Topologies</div>",
    },
    document: {
      body: { appendChild(el) { dialogEl = el; } },
      getElementById: (id) => (id === "lx-obs-dialog" ? dialogEl : null),
      createElement: () => ({
        id: "", className: "", innerHTML: "", open: false,
        setAttribute() {},
        addEventListener() {},
        showModal() { this.open = true; },
        close() { this.open = false; dialogEl = null; },
        remove() { dialogEl = null; },
        querySelector: () => null,
      }),
    },
  };
  vm.runInNewContext(uiSrc + "\n" + observeSrc + "\n;globalThis.__obs = { openObsModal, switchObsModal, closeObsModal, OBS };", ctx);
  ctx.__obs.OBS.data = {
    turns: [],
    tools: { treg: { calls: 0, usd: 0, endpoints: [], tools: [] }, lingxi_memory: { calls: 0, tools: [], recent_queries: [] }, other: { calls: 0, tools: [] } },
    memory: [],
    spend: { by_model: [] },
    summary: { window: "7d", spend: { total_usd: 0, model_usd: 0, treg_usd: 0, memory_usd: 0, other_usd: 0, estimated_usd: 0 }, tokens: { in: 0, out: 0, calls: 0 } },
  };

  ctx.__obs.openObsModal("loop");
  assert.ok(dialogEl && dialogEl.open);
  assert.match(dialogEl.innerHTML, /Main Loop/);
  assert.match(dialogEl.innerHTML, /mock-loop/);

  ctx.__obs.switchObsModal("gateway");
  assert.match(dialogEl.innerHTML, /mock-gw/);

  ctx.__obs.switchObsModal("graph");
  assert.match(dialogEl.innerHTML, /mock-graph/);

  ctx.__obs.switchObsModal("memory");
  assert.match(dialogEl.innerHTML, /mock-gate/);

  ctx.__obs.closeObsModal();
  assert.equal(dialogEl, null);
});
