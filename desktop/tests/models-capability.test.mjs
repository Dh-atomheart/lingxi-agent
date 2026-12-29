// Model selection: known-incompatible entries are view-only, unknown entries
// warn once, and a live probe runs only when its button is clicked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/models.js"), "utf8");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function storage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

function harness(options = {}) {
  const ctx = {
    console, esc, langZh: () => !!options.zh, localStorage: storage(),
    window: {
      confirm: (message) => { ctx.confirms.push(message); return ctx.confirmAnswer; },
      alert: (message) => ctx.alerts.push(message),
    },
    confirms: [], alerts: [], confirmAnswer: true,
    posts: [], refreshes: 0,
    postJSON: async (url, body) => {
      ctx.posts.push({ url, body });
      return options.postReply ? options.postReply(url, body) : { ok: true };
    },
    refresh: async () => { ctx.refreshes += 1; },
    toastMsg: (message) => ctx.toasts.push(message),
    toasts: [],
    D: options.D || { settings: { provider: "openai", model: "gpt-5.5",
                                   small_model: "gpt-4.1-mini", pinned: [] }, providers: [] },
    uiBadge: (text, variant, title) => `<badge data-variant="${variant}" title="${esc(title || "")}">${text}</badge>`,
    uiButton: (label, opts = {}) => `<button onclick="${opts.onclick || ""}" ${opts.attrs || ""}>${label}</button>`,
    document: options.document || { getElementById: () => null },
  };
  const out = `
    globalThis.__m = {
      modelBlockedForGate, modelBlockedForMain, modelBlockedText, modelHasPassedProbe,
      modelNeedsUnverifiedAck, confirmMainModelSelection, modelHealthBadge, modelTestButton,
      modelRow, switchModel, testModel, applyModelProbe, renderModelPickerItems,
      selectModelPicker, setupModelPickers,
      setCatalog(c){ modelCatalog = c; }, getCatalog(){ return modelCatalog; },
      setModal(models, provider){ _modalModels = models; _modalModelsProvider = provider || ""; },
    };`;
  vm.runInNewContext(source + out, ctx, { filename: "models.js" });
  return ctx;
}

const unknown = { id: "future-model", chat: null, tools: null, blocked_for_main: false,
                  blocked_reason: "", probe: null };
const toolsFalse = { id: "chat-only", chat: null, tools: false, blocked_for_main: true,
                     blocked_reason: "Catalog says no tools", probe: null };
const responsesOnly = { id: "gpt-5.6-sol", chat: true, tools: null, blocked_for_main: true,
                         blocked_reason: "Requires OpenAI Responses API", probe: null };
const passed = { ...unknown, probe: { ok: true, tools_verified: true,
  checked_at: "2026-12-29T00:00:00Z", error: "" } };
const failed = { ...unknown, probe: { ok: false, checked_at: "2026-12-29T00:00:00Z",
                                       error: "rate limited" } };

test("known-incompatible models are display-only; unknown models warn and still render", () => {
  const h = harness();
  const st = { provider: "openai", model: "gpt-5.5", small_model: "gpt-4.1-mini", pinned: [] };
  const blockedMain = h.__m.modelBlockedForMain(toolsFalse);
  const blockedGate = h.__m.modelBlockedForGate(toolsFalse);
  assert.equal(blockedMain, true);
  assert.equal(blockedGate, true);
  assert.match(h.__m.modelBlockedText(toolsFalse), /tool/i);
  assert.equal(h.__m.modelBlockedForMain(responsesOnly), true);
  assert.equal(h.__m.modelBlockedForGate(responsesOnly), false);
  assert.match(h.__m.modelBlockedText(responsesOnly), /Responses/);
  assert.equal(h.__m.modelBlockedForMain(unknown), false);
  assert.match(h.__m.modelHealthBadge(unknown), /untested/);
  assert.match(h.__m.modelHealthBadge(passed), /loop test passed/);
  assert.match(h.__m.modelHealthBadge(failed), /test failed/);
  assert.match(h.__m.modelHealthBadge({ ...unknown, probe: {
    ok: true, checked_at: "2026-12-29T00:00:00Z", error: "" } }), /tools untested/);
  assert.match(h.__m.modelHealthBadge({ ...unknown, probe: {
    ok: true, tools_verified: true, checked_at: "2026-12-29T00:00:00Z",
    valid: false, error: "" } }), /expired/);

  const blockedHtml = h.__m.modelRow(toolsFalse, st);
  assert.match(blockedHtml, /view only/);
  assert.doesNotMatch(blockedHtml, /switchModel\(/);
  assert.doesNotMatch(blockedHtml, /testModel\(/);
  assert.equal(h.posts.length, 0, "rendering must not call the probe endpoint");

  const unknownHtml = h.__m.modelRow(unknown, st);
  assert.match(unknownHtml, /untested/);
  assert.match(unknownHtml, /switchModel\(/);
  assert.match(unknownHtml, /testModel\(/);
});

test("first unknown main-model selection confirms once and remembers only after yes", () => {
  const h = harness();
  h.__m.setCatalog({ provider: "openai", models: [unknown] });
  h.confirmAnswer = false;
  assert.equal(h.__m.confirmMainModelSelection("openai", "future-model"), false);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.localStorage.getItem("lingxi-unverified-ack:openai:future-model"), null);

  h.confirmAnswer = true;
  assert.equal(h.__m.confirmMainModelSelection("openai", "future-model"), true);
  assert.equal(h.confirms.length, 2);
  assert.equal(h.localStorage.getItem("lingxi-unverified-ack:openai:future-model"), "1");
  assert.equal(h.__m.confirmMainModelSelection("openai", "future-model"), true);
  assert.equal(h.confirms.length, 2, "the remembered choice does not ask again");

  h.__m.setCatalog({ provider: "openai", models: [passed] });
  h.localStorage.removeItem("lingxi-unverified-ack:openai:future-model");
  assert.equal(h.__m.confirmMainModelSelection("openai", "future-model"), true);
  assert.equal(h.confirms.length, 2, "a passed live test needs no unverified confirmation");
});

test("switchModel refuses blocked models and applies main confirmation before POST", async () => {
  const h = harness({
    document: { getElementById: (id) => id === "free-switch-msg" ? { textContent: "" } : null },
  });
  h.__m.setCatalog({ provider: "openai", models: [unknown, toolsFalse] });
  h.confirmAnswer = false;
  await h.__m.switchModel("future-model", false);
  assert.equal(h.posts.length, 0);
  assert.equal(h.confirms.length, 1);
  h.confirmAnswer = true;
  await h.__m.switchModel("future-model", false);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, "/api/providers");
  assert.equal(h.posts[0].body.model, "future-model");
  assert.equal(h.posts[0].body.small_model, "gpt-4.1-mini");
  h.posts.length = 0;
  h.__m.setCatalog({ provider: "openai", models: [unknown, toolsFalse] });
  await h.__m.switchModel("chat-only", false);
  assert.equal(h.posts.length, 0, "a known-incompatible model never reaches POST");
});

test("testModel posts only on invocation, saves the probe locally and clears ack on failure", async () => {
  let reply = { ok: true, probe: { ok: true, checked_at: "2026-12-29T00:00:00Z", error: "" } };
  const h = harness({
    document: { getElementById: () => null },
    postReply: () => reply,
  });
  h.__m.setCatalog({ provider: "openai", models: [{ ...unknown }] });
  h.D.settings.pinned = [{ provider: "openai", model: "future-model", probe: null }];
  h.localStorage.setItem("lingxi-unverified-ack:openai:future-model", "1");
  const r = await h.__m.testModel("openai", "future-model");
  assert.equal(r.ok, true);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, "/api/models/test");
  assert.equal(h.posts[0].body.provider, "openai");
  assert.equal(h.posts[0].body.model, "future-model");
  assert.equal(h.__m.getCatalog().models[0].probe.ok, true);
  assert.equal(h.D.settings.pinned[0].probe.ok, true);
  assert.equal(h.localStorage.getItem("lingxi-unverified-ack:openai:future-model"), "1");

  reply = { ok: false, error: "rate limited",
            probe: { ok: false, checked_at: "2026-12-29T00:00:05Z", error: "rate limited" } };
  await h.__m.testModel("openai", "future-model");
  assert.equal(h.__m.getCatalog().models[0].probe.ok, false);
  assert.equal(h.localStorage.getItem("lingxi-unverified-ack:openai:future-model"), null);

  // Rendering alone still posts nothing.
  const before = h.posts.length;
  h.__m.modelRow(unknown, { provider: "openai", model: "gpt-5.5", small_model: "gpt-4.1-mini", pinned: [] });
  assert.equal(h.posts.length, before);
});

test("the provider modal marks blocked/untested entries and refuses a blocked selection", () => {
  const items = { innerHTML: "" }, meta = { textContent: "" }, input = { value: "keep", focus(){} };
  const h = harness({
    document: { getElementById: (id) => ({
      "pm-model-items": items, "pm-model-meta": meta, "pm-model": input,
    }[id] || null) },
  });
  h.__m.setModal([toolsFalse, unknown], "openai");
  h.__m.renderModelPickerItems("pm-model", "");
  assert.match(items.innerHTML, /aria-disabled="true"/);
  assert.match(items.innerHTML, /unavailable/);
  assert.match(items.innerHTML, /untested/);
  h.__m.selectModelPicker("pm-model", "chat-only");
  assert.equal(input.value, "keep");
  assert.match(meta.textContent, /tool/i);
});
