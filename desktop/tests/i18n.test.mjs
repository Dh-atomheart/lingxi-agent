// Run with: node --test desktop/tests/i18n.test.mjs
// Behaviour of the dashboard's Chinese DOM layer, without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, "../../lingxi/ops/static/js");
const engineSrc = readFileSync(join(staticDir, "i18n.js"), "utf8");
const catalogSrc = readFileSync(join(staticDir, "i18n-zh.js"), "utf8");

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    dump: () => Object.fromEntries(data),
  };
}

function load(options = {}) {
  const storage = options.storage || memoryStorage();
  const session = options.session || memoryStorage();
  let reloads = 0;
  const ctx = {
    console,
    localStorage: storage,
    sessionStorage: session,
    navigator: options.navigator === undefined ? { languages: ["zh-CN"], language: "zh-CN" } : options.navigator,
    location: { reload() { reloads++; } },
    requestAnimationFrame: (fn) => fn(),
    D: options.D,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(
    engineSrc + "\n" + catalogSrc + "\n" +
      "globalThis.__i18n = { browserLang, detectLang, adoptServerLang, t, tExact, translateTextNode, i18nSkipped, i18nAttrSkipped, serverTextZh, get LANG(){ return LANG; }, LANG_KEY };",
    ctx,
  );
  return { ctx, i18n: ctx.__i18n, storage, session, reloads: () => reloads };
}

function el(tag, classes = [], attrs = {}) {
  const set = new Set(classes);
  return {
    nodeType: 1,
    tagName: tag,
    id: attrs.id || "",
    parentElement: attrs.parent || null,
    classList: { contains: (c) => set.has(c), length: set.size },
    hasAttribute: (a) => Object.hasOwn(attrs, a),
    getAttribute: (a) => attrs[a],
  };
}

test("a zh-CN browser stays Chinese when the daemon only has its default English language", () => {
  const { i18n, storage, reloads } = load();
  assert.equal(i18n.browserLang(), "zh");
  assert.equal(i18n.LANG, "zh");
  i18n.adoptServerLang({ lang: "en", lang_explicit: false });
  assert.equal(i18n.LANG, "zh");
  assert.equal(reloads(), 0, "must not reload into English");
  assert.equal(storage.getItem(i18n.LANG_KEY), null, "must not persist a language choice");
});

test("an explicit server LINGXI_LANG still wins over the browser once", () => {
  const { i18n, storage, reloads } = load();
  i18n.adoptServerLang({ lang: "en", lang_explicit: true });
  assert.equal(reloads(), 1);
  assert.equal(i18n.LANG, "en");
  assert.equal(storage.getItem(i18n.LANG_KEY), "en");
});

test("an English browser takes a defaulted server Chinese only when no browser language exists", () => {
  const en = load({ navigator: { languages: ["en-US"], language: "en-US" } });
  assert.equal(en.i18n.LANG, "en");
  en.i18n.adoptServerLang({ lang: "zh", lang_explicit: true });
  assert.equal(en.i18n.LANG, "zh");

  const bare = load({ navigator: { languages: [], language: "" } });
  assert.equal(bare.i18n.browserLang(), null);
  assert.equal(bare.i18n.LANG, "en");
  bare.i18n.adoptServerLang({ lang: "zh", lang_explicit: false });
  assert.equal(bare.i18n.LANG, "zh");
});

test("a stored choice beats browser and server languages", () => {
  const storage = memoryStorage();
  storage.setItem("lingxi-lang", "en");
  const { i18n } = load({ storage });
  assert.equal(i18n.LANG, "en");
  i18n.adoptServerLang({ lang: "zh", lang_explicit: true });
  assert.equal(i18n.LANG, "en");
  assert.equal(storage.getItem("lingxi-lang"), "en");
});

test("t() applies number/shape patterns and trims keys", () => {
  const { i18n } = load();
  assert.equal(i18n.t("3 facts"), "3 条事实");
  assert.equal(i18n.t("  Save  "), "保存");
  assert.equal(i18n.t("a sentence nobody translated"), "a sentence nobody translated");
});

test("multi-line template text nodes keep surrounding whitespace and translate wholly", () => {
  const { i18n } = load();
  const node = { nodeValue: "\n  A key you paste here is written to\n" };
  i18n.translateTextNode(node);
  assert.equal(node.nodeValue, "\n  你填入的密钥会写入\n");
});

test("model output, code and data containers stay untranslated while chat chrome does not", () => {
  const { i18n } = load();
  const r = el("div", ["r"]);
  const bubble = el("div", ["bubble"]);
  const code = el("code", []);
  const chatlog = el("div", ["chatlog"]);
  const meta = el("div", ["meta"]);
  const title = el("span", ["lx-ws-tname"]);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: r })), true);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: bubble })), true);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: code })), true);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: title })), true);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: meta })), false);
  assert.equal(i18n.i18nSkipped(el("span", [], { parent: chatlog })), false,
    "the chat log container itself must not be skipped");
  // An element inside .chatlog but not inside .r/.bubble is chat chrome.
  const inside = el("button", ["btn"], { parent: chatlog });
  assert.equal(i18n.i18nSkipped(inside), false);
  // Attributes on the chat log itself (aria-label) still translate.
  assert.equal(i18n.i18nAttrSkipped(chatlog), false);
});

test("known server error sentences are localized only in Chinese mode", () => {
  const zh = load();
  assert.equal(zh.i18n.serverTextZh("Type a SELECT query."), "请输入 SELECT 查询。");
  assert.equal(zh.i18n.serverTextZh("no task #7"), "没有任务 #7。");
  assert.match(zh.i18n.serverTextZh("unknown preset 'x' — known: a, b"), /未知预设/);
  assert.match(zh.i18n.serverTextZh("boom: something technical"), /^boom: something technical$/);

  const en = load({ navigator: { languages: ["en-US"], language: "en-US" } });
  assert.equal(en.i18n.serverTextZh("Type a SELECT query."), "Type a SELECT query.");
});
