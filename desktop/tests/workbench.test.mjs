// Run with: node --test desktop/tests/workbench.test.mjs
// The workbench shell registry, file-viewer priority, tab mount discipline,
// multi-lane Git graph helper and the unobstructed selection menu geometry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, "../../lingxi/ops/static/js");
const wbSrc = readFileSync(join(jsDir, "workbench.js"), "utf8");
const selSrc = readFileSync(join(jsDir, "selection-menu.js"), "utf8");

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    dump: () => Object.fromEntries(data),
  };
}

function makeClassList(initial = []) {
  const names = new Set(initial);
  return {
    contains: (n) => names.has(n),
    add: (n) => names.add(n),
    remove: (n) => names.delete(n),
    toggle: (n, force) => {
      const on = force === undefined ? !names.has(n) : !!force;
      if (on) names.add(n); else names.delete(n);
      return on;
    },
  };
}

function makeEl(tag = "div") {
  const listeners = new Map();
  const attrs = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    id: "",
    hidden: false,
    _html: "",
    textContent: "",
    dataset: {},
    style: { setProperty(k, v) { this[k] = v; } },
    classList: makeClassList(),
    children: [],
    parentNode: null,
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    listeners,
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    insertBefore(child) { this.children.unshift(child); child.parentNode = this; return child; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains() { return false; },
    closest() { return null; },
    focus() {},
  };
  return node;
}

function wbHarness() {
  const els = new Map();
  for (const id of [
    "lx-workbench", "lx-wb-tabs", "lx-wb-body", "lx-wb-drawer", "wb-resizer",
    "lx-wb-scrim", "lx-wb-toggle", "lx-wb-gear", "lx-wb-close", "lx-wb-toggle-badge",
    "lingxi-toast",
  ]) {
    const el = makeEl("div");
    el.id = id;
    els.set(id, el);
  }
  const body = makeEl("body");
  const bodyClasses = makeClassList(["mode-chat"]);
  body.classList = bodyClasses;
  const document = {
    body,
    documentElement: makeEl("html"),
    readyState: "complete",
    getElementById: (id) => els.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const window = {
    innerWidth: 1280,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const ctx = {
    console, Math, Date, Number, String, Object, Array, JSON, Promise, Error, AbortController,
    window, document, localStorage: memoryStorage(), location: { hash: "#chat" },
    langZh: () => false,
    esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    turnWatchers: [],
    setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(wbSrc + "\n" + selSrc + "\n;globalThis.__wb = LX_WORKBENCH; globalThis.__pos = selectionMenuPosition;", ctx, { filename: "workbench.js" });
  return { ctx, els, body, bodyClasses, wb: ctx.__wb, elsMap: els };
}

test("LX_WORKBENCH registry adds, removes and gets tabs in declared order", () => {
  const h = wbHarness();
  const offA = h.wb.registerTab({ id: "tasks", order: 20, labelEn: "Tasks", labelZh: "任务", mount() {} });
  h.wb.registerTab({ id: "files", order: 10, labelEn: "Files", labelZh: "文件", mount() {} });
  h.wb.registerTab({ id: "changes", order: 30, labelEn: "Changes", labelZh: "变更", mount() {} });
  assert.equal(typeof offA, "function", "registerTab returns an unregister function");
  assert.deepEqual(Array.from(h.wb.listTabs(), (t) => t.id), ["files", "tasks", "changes"]);
  assert.equal(h.wb.getTab("tasks").labelZh, "任务");
  assert.equal(h.wb.getTab("missing"), null);
  assert.equal(h.wb.unregisterTab("files"), true);
  assert.equal(h.wb.unregisterTab("files"), false);
  assert.deepEqual(Array.from(h.wb.listTabs(), (t) => t.id), ["tasks", "changes"]);
  offA();
  assert.equal(h.wb.getTab("tasks"), null);
  assert.deepEqual(Array.from(h.wb.listTabs(), (t) => t.id), ["changes"]);
  // Registering the same id again replaces it rather than duplicating.
  h.wb.registerTab({ id: "changes", order: 1, labelEn: "Changes v2", mount() {} });
  assert.equal(h.wb.listTabs().filter((t) => t.id === "changes").length, 1);
  assert.equal(h.wb.getTab("changes").labelEn, "Changes v2");
  assert.throws(() => h.wb.registerTab({ labelEn: "no id" }), /id is required/);
});

test("file viewers resolve by extension and priority (.jsonl/.md/.py and generic fallback)", () => {
  const h = wbHarness();
  h.wb.registerFileViewer({ id: "text", priority: 1, exts: [".txt", ".py", ".jsonl", ".md"], render: () => "text" });
  h.wb.registerFileViewer({ id: "markdown", priority: 20, exts: [".md"], render: () => "md" });
  h.wb.registerFileViewer({ id: "jsonl", priority: 30, exts: [".jsonl"], render: () => "cards" });
  h.wb.registerFileViewer({
    id: "custom", priority: 40, match: (info) => /^report/i.test(info.name || ""), render: () => "report",
  });
  assert.equal(h.wb.matchFileViewer("notes/README.md").id, "markdown");
  assert.equal(h.wb.matchFileViewer("traces/turn.jsonl").id, "jsonl");
  assert.equal(h.wb.matchFileViewer("tools/echo.py").id, "text");
  assert.equal(h.wb.matchFileViewer("report-2026.txt").id, "custom", "a higher-priority match predicate wins");
  assert.equal(h.wb.matchFileViewer("image.png"), null);
  const ordered = Array.from(h.wb.listFileViewers(), (v) => v.id);
  assert.deepEqual(ordered, ["custom", "jsonl", "markdown", "text"], "viewers sort by descending priority");
  assert.equal(h.wb.unregisterFileViewer("jsonl"), true);
  assert.equal(h.wb.matchFileViewer("traces/turn.jsonl").id, "text");
  assert.equal(h.wb.unregisterFileViewer("jsonl"), false);
  assert.throws(() => h.wb.registerFileViewer({ id: "bad" }), /render are required/);
});

test("only the active, open workbench tab is mounted; switching unmounts and aborts it", () => {
  const h = wbHarness();
  const calls = [];
  h.wb.registerTab({
    id: "tasks", order: 1, labelEn: "Tasks",
    mount(root, ctx) { calls.push(["mount", "tasks"]); ctx.onCleanup(() => calls.push(["cleanup", "tasks"])); },
    patch(ctx, reason) { calls.push(["patch", "tasks", reason]); },
    unmount() { calls.push(["unmount", "tasks"]); },
  });
  h.wb.registerTab({
    id: "files", order: 2, labelEn: "Files",
    mount(root, ctx) { calls.push(["mount", "files"]); ctx.onCleanup(() => calls.push(["cleanup", "files"])); },
    patch(ctx, reason) { calls.push(["patch", "files", reason]); },
    unmount() { calls.push(["unmount", "files"]); },
  });
  h.wb.init();
  assert.deepEqual(calls, [], "with the workbench closed no tab mounts");
  h.wb.openTab("files");
  assert.deepEqual(calls, [["mount", "files"]], "opening the workbench mounts only the active tab");
  assert.equal(h.els.get("lx-wb-body").dataset.wbActive, "files");
  h.wb.openTab("tasks");
  assert.deepEqual(calls.slice(1), [["unmount", "files"], ["cleanup", "files"], ["mount", "tasks"]]);
  assert.equal(h.els.get("lx-wb-body").dataset.wbActive, "tasks");
  h.wb.toggle(false);
  assert.deepEqual(calls.slice(-2), [["unmount", "tasks"], ["cleanup", "tasks"]]);
  assert.equal(h.els.get("lx-workbench").hidden, true);
  h.els.get("lx-wb-body").innerHTML = "stale";
  h.wb.openTab("files");
  assert.equal(calls.at(-1)[0], "mount");
  assert.equal(calls.at(-1)[1], "files");
  assert.equal(h.els.get("lx-workbench").hidden, false);
});

test("an async beforeLeave is awaited before tab switch, hide, or view change", async () => {
  const h = wbHarness();
  const calls = [];
  let resolveLeave = null;
  h.wb.registerTab({
    id: "files", order: 1, labelEn: "Files",
    mount() { calls.push("mount"); },
    unmount() { calls.push("unmount"); },
    beforeLeave() {
      calls.push("guard");
      return new Promise((resolve) => { resolveLeave = resolve; });
    },
  });
  h.wb.registerTab({
    id: "tasks", order: 2, labelEn: "Tasks",
    mount() { calls.push("mount-tasks"); },
  });
  h.wb.init();
  h.wb.openTab("files");
  const switching = h.wb.openTab("tasks");
  assert.equal(calls.at(-1), "guard");
  assert.equal(h.wb.openTab("tasks"), false, "a second transition is rejected while waiting");
  assert.equal(h.els.get("lx-wb-body").dataset.wbActive, "files");
  resolveLeave(false);
  assert.equal(await switching, false);
  assert.equal(h.els.get("lx-wb-body").dataset.wbActive, "files");
  assert.equal(calls.includes("mount-tasks"), false);

  const hiding = h.wb.toggle(false);
  resolveLeave(false);
  assert.equal(await hiding, false);
  assert.equal(h.els.get("lx-workbench").hidden, false);
  const hidingAgain = h.wb.toggle(false);
  resolveLeave(true);
  assert.equal(await hidingAgain, true);
  assert.equal(h.els.get("lx-workbench").hidden, true);
  assert.equal(calls.at(-1), "unmount");
  h.wb.openTab("files");
  const viewChange = h.wb.syncView("tasks");
  resolveLeave(false);
  assert.equal(await viewChange, false, "view change waits and honors Cancel");
  const viewChangeAgain = h.wb.syncView("tasks");
  resolveLeave(true);
  assert.equal(await viewChangeAgain, true);
});

test("selectionMenuPosition never intersects the selection: top tight, bottom tight, multiline", () => {
  const h = wbHarness();
  const pos = h.ctx.__pos;
  const overlaps = (menu, sel) => menu.top < sel.bottom && menu.bottom > sel.top
    && menu.left < sel.right && menu.right > sel.left;
  const cases = [
    { name: "top tight", sel: { top: 6, bottom: 30, left: 80, right: 240 }, viewport: { width: 800, height: 600 }, menu: { width: 280, height: 40 } },
    { name: "bottom tight", sel: { top: 548, bottom: 592, left: 60, right: 260 }, viewport: { width: 800, height: 600 }, menu: { width: 280, height: 40 } },
    { name: "multiline block", sel: { top: 200, bottom: 340, left: 40, right: 700 }, viewport: { width: 800, height: 600 }, menu: { width: 300, height: 44 } },
    { name: "bottom edge large selection", sel: { top: 300, bottom: 594, left: 10, right: 790 }, viewport: { width: 800, height: 600 }, menu: { width: 300, height: 44 } },
    { name: "top edge large selection", sel: { top: 2, bottom: 420, left: 10, right: 790 }, viewport: { width: 800, height: 600 }, menu: { width: 300, height: 44 } },
  ];
  for (const c of cases) {
    const m = pos(c.sel, c.viewport, c.menu);
    for (const key of ["left", "top", "width", "height", "right", "bottom"]) {
      assert.ok(Number.isFinite(m[key]), `${c.name}: ${key} must be finite`);
    }
    assert.ok(m.width >= 0 && m.height >= 0, `${c.name}: non-negative size`);
    assert.ok(m.left >= 0 && m.right <= c.viewport.width + 0.001, `${c.name}: horizontal bounds`);
    assert.ok(m.top >= 0 && m.bottom <= c.viewport.height + 0.001, `${c.name}: vertical bounds`);
    assert.equal(overlaps(m, c.sel), false,
      `${c.name}: menu ${JSON.stringify(m)} must not intersect selection ${JSON.stringify(c.sel)}`);
  }
  const top = pos(cases[0].sel, cases[0].viewport, cases[0].menu);
  assert.equal(top.placement, "below", "a selection against the top edge cannot fit a menu above it");
  assert.ok(top.top >= cases[0].sel.bottom + 8 - 0.001, "below placement sits 8px under the selection");
  const bottom = pos(cases[1].sel, cases[1].viewport, cases[1].menu);
  assert.equal(bottom.placement, "above", "fits above when there is room high on screen");
  assert.ok(bottom.bottom <= cases[1].sel.top - 8 + 0.001, "above placement sits 8px above the selection");
  const tight = pos({ top: 6, bottom: 34, left: 40, right: 300 }, { width: 800, height: 52 }, { width: 280, height: 40 });
  assert.equal(overlaps(tight, { top: 6, bottom: 34, left: 40, right: 300 }), false);
  const tightBottom = pos({ top: 10, bottom: 42, left: 40, right: 300 }, { width: 800, height: 70 }, { width: 280, height: 40 });
  assert.equal(overlaps(tightBottom, { top: 10, bottom: 42, left: 40, right: 300 }), false);
});

test("Files reg delegates every editor exit to the awaited leave guard", () => {
  const src = readFileSync(join(jsDir, "workbench-files.js"), "utf8");
  assert.match(src, /beforeLeave:\s*function\(ctx, reason\)/);
  for (const reason of [
    "open-file", "cross-tab-open", "root-switch", "back-to-files", "reload", "refresh",
  ]) {
    assert.ok(src.includes(`leaveThen("${reason}"`), `missing awaited guard for ${reason}`);
  }
  assert.ok(src.includes('window, "beforeunload"'));
  assert.ok(src.includes('data-wb-unsaved="save"') && src.includes('data-wb-unsaved="discard"'));
  assert.ok(src.includes('full: true'));
  assert.ok(src.includes("expected_revision_sha256"));
  assert.ok(src.includes("newlineInfo(full.content"));
  assert.ok(src.includes("storageText(submitted, edit.newline"));
  assert.ok(src.includes("await discardDraft(draftBeforeSave, edit)"));
  assert.ok(src.indexOf("var draftBeforeSave = draftIdentity(edit)")
    < src.indexOf("edit.revision_sha256 = res.revision_sha256"),
  "draft cleanup must capture the pre-save revision before mutating the editor");
  assert.ok(src.includes("LX_WB_DIRTY.createSerialQueue"));
  assert.ok(src.includes('store.candidates("workspace", path, edit.editorId)'),
    "hot-exit restore must be isolated to the current window/editor id");
  assert.ok(src.includes("sessionStorage") && src.includes("windowEditorId()"));
  assert.ok(!src.includes("S.edit.dirty && !window.confirm"),
    "no editor exit may bypass the shared three-way guard");
});

test("Side Chat sends only ids to the model and forks with an idempotency key", () => {
  const src = readFileSync(join(jsDir, "workbench-sidechat.js"), "utf8");
  assert.ok(src.includes("parent_session_id: parent, request_key: requestKey"));
  assert.ok(src.includes('postJSON("/api/chat", { session_id: threadId, message: text, side: true })'));
  assert.ok(!src.includes('anchor: t.anchor'));
  assert.ok(!src.includes('res.anchor'));
  assert.ok(!/postJSON\("\/api\/chat"[^\n]*(parent_session_id|anchor)/.test(src));
  assert.ok(src.includes("res.side_context"), "per-turn inclusion/truncation evidence stays visible");
  assert.ok(src.includes("No empty side thread was opened"), "a failed fork cannot masquerade as context");
  assert.ok(!src.includes('data-side-action="blank"'), "no blank-thread send path may remain");
  assert.ok(src.includes("function threadReady(t)") && src.includes("!threadReady(t)"));
  assert.ok(src.includes("await forkThread({ draft: draft })"),
    "Ask Side must create a real fork when no usable thread exists");
});

test("gitAssignLanes gives multiple branches and a merge distinct lanes with no collision", () => {
  const gitPath = join(jsDir, "workbench-git.js");
  assert.equal(existsSync(gitPath), true, "workbench-git.js must define gitAssignLanes");
  const gitSrc = readFileSync(gitPath, "utf8");
  const ctx = {
    console, Math, Number, String, Object, Array, JSON, Date, Map, Set,
    document: { getElementById: () => null, addEventListener: () => {}, querySelectorAll: () => [] },
    window: { addEventListener: () => {} },
    localStorage: memoryStorage(), langZh: () => false,
    esc: (s) => String(s), setInterval, clearInterval, setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(gitSrc + "\n;globalThis.__lanes = gitAssignLanes;", ctx, { filename: "workbench-git.js" });
  const assign = ctx.__lanes;
  assert.equal(typeof assign, "function");
  // Newest first: main c5 merges feature c4 whose branch starts at c3 (c3..c4);
  // c3 forks from c2 and main continues c2 -> c1.
  const commits = [
    { hash: "c5", parents: ["c4", "c3"] },
    { hash: "c4", parents: ["c2"] },
    { hash: "c3", parents: ["c2"] },
    { hash: "c2", parents: ["c1"] },
    { hash: "c1", parents: [] },
  ];
  const out = assign(commits);
  assert.equal(out.length, commits.length, "every commit gets a lane");
  for (const item of out) {
    assert.ok(Number.isInteger(item.lane) && item.lane >= 0, `lane must be a non-negative integer: ${JSON.stringify(item)}`);
    assert.ok(item.lane < 8, "lanes stay within the 8-colour palette");
  }
  const byHash = Object.fromEntries(out.map((x) => [x.hash, x]));
  assert.equal(byHash.c5.lane, 0, "first/HEAD commit takes lane 0");
  assert.equal(byHash.c4.lane, 0, "first parent continues straight down the same lane");
  assert.notEqual(byHash.c3.lane, byHash.c4.lane, "second parent of a merge gets its own lane");
  assert.equal(byHash.c2.lane, 0, "after merge, shared ancestor follows the lane that continues through it");
  assert.equal(byHash.c1.lane, 0);
  // Same-lane siblings must not sit at the same row in a lane unless sequential.
  const lanesAtRow = new Map();
  for (const item of out) {
    const keys = Array.isArray(item.lanes) ? item.lanes : null;
    if (keys) assert.equal(new Set(keys).size, keys.length, "parallel edges use distinct lanes");
  }
  // A linear history uses only lane 0.
  const linear = assign([{ hash: "b", parents: ["a"] }, { hash: "a", parents: [] }]);
  assert.deepEqual(Array.from(linear, (x) => x.lane), [0, 0]);
});
