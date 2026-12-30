// Node: node --test desktop/tests/workbench-dirty.test.mjs
// The editor leave guard and hot-exit journal have no DOM dependency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../../lingxi/ops/static/js/workbench-dirty.js"), "utf8");

function harness() {
  const ctx = { console, Promise, JSON, Object, Array, Number, String, Date, Math };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx, { filename: "workbench-dirty.js" });
  return ctx.LX_WB_DIRTY;
}

test("dirty is a baseline comparison, not a one-way 'typed forever' flag", () => {
  const dirty = harness();
  const edit = { content: "changed", baseline: "base" };
  assert.equal(dirty.editorDirty(edit), true);
  edit.content = "base";
  assert.equal(dirty.editorDirty(edit), false);
});

test("guard Cancel and Save failure leave the draft; Discard is the only drop", async () => {
  const dirty = harness();
  const edit = { content: "new", baseline: "old" };
  let saveCalls = 0, discardCalls = 0;
  const guard = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => "cancel",
    save: async () => { saveCalls += 1; edit.baseline = edit.content; return true; },
    onDiscard: () => { discardCalls += 1; },
  });
  assert.equal(await guard.leave("back"), false);
  assert.equal(edit.content, "new");
  assert.equal(saveCalls + discardCalls, 0);

  const failed = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => "save",
    save: async () => false,
  });
  assert.equal(await failed.leave("hide"), false);
  assert.equal(edit.content, "new");

  const discarded = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => "discard",
    onDiscard: () => { discardCalls += 1; },
  });
  assert.equal(await discarded.leave("hide"), true);
  assert.equal(discardCalls, 1);
});

test("save success blocks navigation when typing arrives during the save", async () => {
  const dirty = harness();
  const edit = { content: "first", baseline: "base" };
  let release;
  const save = new Promise((resolve) => { release = resolve; });
  const guard = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => "save",
    save: async () => {
      edit.baseline = "first";
      await save;
      return true;
    },
  });
  const leaving = guard.leave("open-file");
  await Promise.resolve();
  await Promise.resolve();
  edit.content = "typed after save started";
  const second = guard.leave("root-switch");
  assert.equal(second, false, "a second transition cannot join an in-flight guard");
  release();
  assert.equal(await leaving, false, "still dirty after save; navigation stays blocked");
});

test("leaving during an in-flight save does not prompt again once it is clean", async () => {
  const dirty = harness();
  const edit = { content: "latest", baseline: "old" };
  let saveCalls = 0, discardCalls = 0, finish;
  edit.savingPromise = new Promise((resolve) => { finish = resolve; });
  const guard = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => { saveCalls += 1; return "discard"; },
    save: async () => true,
    onDiscard: () => { discardCalls += 1; },
  });
  const leaving = guard.leave("open-file");
  edit.baseline = edit.content;
  finish();
  assert.equal(await leaving, true, "the completed save allows navigation");
  assert.equal(saveCalls, 0, "a clean editor has nothing left to ask about");
  assert.equal(discardCalls, 0, "a clean editor must not discard its saved content");
});

test("guard rejects a stale editor when the current editor identity changed", async () => {
  const dirty = harness();
  let edit = { content: "A", baseline: "base" };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const guard = dirty.createGuard({
    currentEditor: () => edit,
    choose: async () => gate.then(() => "discard"),
    save: async () => true,
  });
  const leaving = guard.leave("hide");
  edit = { content: "B", baseline: "base" };
  release();
  assert.equal(await leaving, false);
});

test("hot-exit drafts are keyed by root/path/revision/editor and isolate windows", async () => {
  const dirty = harness();
  const records = new Map();
  const adapter = {
    put: async (record) => { records.set(record.key, record); },
    remove: async (key) => { records.delete(key); },
    list: async () => Array.from(records.values()),
  };
  const store = dirty.createDraftStore(adapter, () => 10);
  const base = { root: "workspace", path: "a.txt", revision_sha256: "rev1", encoding: "gb18030",
    has_bom: false, mtime_ms: 7, baseline: "old" };
  const a = { ...base, editorId: "win-A", content: "draft A" };
  const b = { ...base, editorId: "win-B", content: "draft B" };
  await store.put(a);
  await store.put(b);
  const candidatesA = await store.candidates("workspace", "a.txt", "win-A");
  const candidatesB = await store.candidates("workspace", "a.txt", "win-B");
  assert.deepEqual(candidatesA.map((r) => r.content), ["draft A"]);
  assert.deepEqual(candidatesB.map((r) => r.content), ["draft B"]);
  assert.equal((await store.candidates("workspace", "a.txt")).length, 0,
    "a caller without a window/editor id must not see any draft");
  await store.remove(a);
  assert.equal((await store.candidates("workspace", "a.txt", "win-A")).length, 0);
  const left = await store.candidates("workspace", "a.txt", "win-B");
  assert.deepEqual(left.map((r) => [r.editorId, r.revision_sha256]), [["win-B", "rev1"]]);
  assert.notEqual(
    dirty.draftKey("workspace", "a.txt", "rev1", "win-A"),
    dirty.draftKey("deliverables", "a.txt", "rev1", "win-A"),
  );
  assert.notEqual(
    dirty.draftKey("workspace", "a.txt", "rev1", "win-A"),
    dirty.draftKey("workspace", "a.txt", "rev2", "win-A"),
  );
});

test("a clean editor is never journaled, and local fallback survives reload", async () => {
  const dirty = harness();
  const data = new Map();
  const storage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
  const store = dirty.createDraftStore(dirty.localAdapter(storage), () => 3);
  const clean = { editorId: "e0", root: "workspace", path: "x", revision_sha256: "r",
    content: "same", baseline: "same" };
  assert.equal(await store.put(clean), false);
  assert.deepEqual(await store.candidates("workspace", "x", "e0"), []);
  const edit = { ...clean, editorId: "e1", content: "unsaved" };
  assert.equal(await store.put(edit), true);
  const reloaded = dirty.createDraftStore(dirty.localAdapter(storage), () => 3);
  const restored = await reloaded.candidates("workspace", "x", "e1");
  assert.equal(restored.length, 1);
  assert.equal(restored[0].content, "unsaved");
  assert.equal(restored[0].encoding, undefined);
});

test("a restored draft from an older revision is marked as a save conflict", () => {
  const dirty = harness();
  const current = "rev-current";
  assert.equal(dirty.restorePlan([], current), null);
  const same = dirty.restorePlan([{ revision_sha256: current, content: "draft" }], current);
  assert.equal(same.sameRevision, true);
  assert.equal(same.conflict, false);
  const stale = dirty.restorePlan([{ revision_sha256: "rev-old", content: "draft" }], current);
  assert.equal(stale.sameRevision, false);
  assert.equal(stale.conflict, true);
  assert.equal(stale.draft.content, "draft", "the old draft is retained for explicit handling");
});

test("newline metadata distinguishes CRLF, LF, and lossy mixed files", () => {
  const dirty = harness();
  assert.deepEqual({ ...dirty.newlineInfo("a\r\nb\r\n") }, {
    style: "crlf", eol: "\r\n", supported: true,
  });
  assert.deepEqual({ ...dirty.newlineInfo("a\nb\n") }, {
    style: "lf", eol: "\n", supported: true,
  });
  assert.equal(dirty.newlineInfo("a\r\nb\n").style, "mixed");
  assert.equal(dirty.newlineInfo("a\r\nb\n").supported, false);
  assert.equal(dirty.newlineInfo("a\rb").supported, false, "bare CR is not lossless in a textarea");
  assert.equal(dirty.newlineInfo("single line").style, "none");
  // This is the browser textarea model: load as LF, edit, then restore the
  // file's original line ending only when encoding the request body.
  const editor = dirty.toEditorText("a\r\nb\r\n");
  assert.equal(editor, "a\nb\n");
  assert.equal(dirty.toStorageText("a\nchanged\n", "\r\n"), "a\r\nchanged\r\n");
  assert.equal(dirty.toStorageText("a\nchanged\n", "\n"), "a\nchanged\n");
});

test("drafts remember newline metadata so a hot-exit restore can save CRLF", async () => {
  const dirty = harness();
  const records = [];
  const store = dirty.createDraftStore({
    put: async (record) => { records.push(record); },
    remove: async () => {},
    list: async () => records,
  });
  const edit = {
    editorId: "win", root: "workspace", path: "crlf.txt", revision_sha256: "r",
    mtime_ms: 1, encoding: "utf-8-sig", has_bom: true, newline: "\r\n",
    newline_style: "crlf", content: "changed\n", baseline: "old\n",
  };
  await store.put(edit);
  assert.equal(records[0].newline, "\r\n");
  assert.equal(records[0].newline_style, "crlf");
  assert.equal(records[0].has_bom, true);
});

test("a save cleanup captures the pre-save draft identity, not the new revision", async () => {
  const dirty = harness();
  const edit = {
    root: "workspace", path: "a.txt", revision_sha256: "old", editorId: "win",
    content: "new", baseline: "old", encoding: "utf-8", mtime_ms: 1,
  };
  const records = new Map();
  const store = dirty.createDraftStore({
    put: async (record) => { records.set(record.key, record); },
    remove: async (key) => { records.delete(key); },
    list: async () => [],
  });
  await store.put(edit);
  const before = dirty.draftIdentity(edit);
  edit.revision_sha256 = "new"; // as saveEdit does after fs.write succeeds
  await store.remove(before);  // discardDraft must use the old identity
  assert.equal(records.size, 0);
});

test("a rejected draft operation does not poison later backups or removals", async () => {
  const dirty = harness();
  const finish = dirty.createSerialQueue();
  const calls = [];
  const first = finish(async () => {
    calls.push("first");
    throw new Error("storage quota");
  });
  const second = finish(async () => { calls.push("second"); return "ok"; });
  await assert.rejects(first, /quota/);
  assert.equal(await second, "ok");
  assert.deepEqual(calls, ["first", "second"]);

  const records = new Map();
  const adapter = {
    put: async (record) => {
      if (record.editorId === "fails") throw new Error("quota");
      records.set(record.key, record);
    },
    remove: async (key) => { records.delete(key); },
    list: async () => Array.from(records.values()),
  };
  const store = dirty.createDraftStore(adapter);
  const bad = { editorId: "fails", root: "workspace", path: "a", revision_sha256: "r",
    content: "bad", baseline: "base" };
  await assert.rejects(() => store.put(bad), /quota/);
  const good = { ...bad, editorId: "works", content: "good" };
  assert.equal(await store.put(good), true);
  assert.equal((await store.candidates("workspace", "a", "works")).length, 1);
});
