// Run with: node --test desktop/tests/schedule-ui.test.mjs
// The empty Schedule tab used to return before the "New task" form, so its own
// "or add one below" card was a dead end and the form was unreachable until a
// task already existed. Drive the real view function with tiny UI stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/views.js"), "utf8");

function viewHarness() {
  const ctx = {
    console,
    window: {},
    document: { body: { classList: { contains: () => false } }, getElementById: () => null },
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    langZh: () => false,
    reveal: (name) => name,
    uiCard: (body) => `<div class="card">${body}</div>`,
    uiBadge: (text) => `<span class="badge">${text}</span>`,
    uiButton: (label, opts = {}) => `<button${opts.onclick ? ` onclick="${opts.onclick}"` : ""}>${label}</button>`,
    uiLink: (label, href) => `<a href="${href}">${label}</a>`,
    uiNotice: (level, html) => `<div class="notice">${html}</div>`,
    uiTable: () => "",
    uiTabs: () => "",
    t: (s) => s,
    D: { home: "C:/tmp/.lingxi-agent", settings: {} },
    editing: false,
  };
  vm.runInNewContext(source + "\n;globalThis.__scheduleView = scheduleView;", ctx, { filename: "views.js" });
  return ctx;
}

test("the empty Schedule tab still offers the New task form", () => {
  const ctx = viewHarness();
  const html = ctx.__scheduleView({ tasks: [] });
  assert.match(html, /No scheduled tasks yet/);
  assert.match(html, /id="sch-prompt"/);
  assert.match(html, /id="sch-when"/);
  assert.match(html, /id="sch-until"/);
  assert.match(html, /onclick="scheduleCreate\(\)"/);
});

test("an existing task renders its controls and the form stays available", () => {
  const ctx = viewHarness();
  const html = ctx.__scheduleView({
    tasks: [{ id: 3, enabled: true, schedule: "daily:07:30", next_run_at: "2026-12-23 07:30:00", prompt: "Morning brief" }],
  });
  assert.match(html, /Morning brief/);
  assert.match(html, /scheduleAct\('pause',3\)/);
  assert.match(html, /scheduleAct\('run',3\)/);
  assert.match(html, /scheduleAct\('remove',3\)/);
  assert.match(html, /id="sch-prompt"/);
});
