// Node: node --test desktop/tests/workbench-sidechat.test.mjs
// Side Chat must never invent a server side-session id or send from a local-only
// thread. The DOM is a tiny stand-in; the fork/send protocol is the real code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/workbench-sidechat.js"), "utf8");

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

function fakeElement(action) {
  return {
    innerHTML: "", hidden: false, value: "", disabled: false, textContent: "",
    className: "", scrollTop: 0, scrollHeight: 0,
    focus() {}, setSelectionRange() {},
    getAttribute: (name) => (name === "data-side-action" ? action : null),
  };
}

function harness({ storage = {}, fork = null, failFork = null } = {}) {
  let tab = null;
  const elements = {
    ".lx-side": fakeElement(),
    "[data-side-threads]": fakeElement(),
    "[data-side-msgs]": fakeElement(),
    "[data-side-input]": fakeElement(),
    '[data-side-action="send"]': fakeElement("send"),
    "[data-side-empty]": fakeElement(),
    "[data-side-chat]": fakeElement(),
    "[data-side-notice]": fakeElement(),
    "[data-side-scope]": fakeElement(),
  };
  const root = {
    innerHTML: "", listeners: {},
    querySelector: (selector) => elements[selector] || null,
  };
  const calls = { wb: [], posts: [] };
  const ctx = {
    console, JSON, Object, Array, Number, String, Math, Date, Promise, Error,
    localStorage: memoryStorage(storage),
    LX_WORKBENCH: {
      toast() {},
      registerTab(def) { tab = def; },
    },
    wbCall: async (method, params) => {
      calls.wb.push({ method, params });
      if (failFork) throw failFork;
      return fork || {
        session_id: "side:server:new", parent_session_id: "session-A",
        title: "Side chat",
        context: {
          cutoff_message_id: 2, snapshot_sha256: "abc123", total_turns: 1,
          stored_turns: 1, omitted_turns: 0, truncated: false,
        },
      };
    },
    postJSON: async (url, body) => { calls.posts.push({ url, body }); return { reply: "ok" }; },
    workbenchOpenTab() {},
    langZh: () => false,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  const context = Object.assign(ctx, {
    ctx: { signal: undefined, listen(target, type, fn) { target.listeners[type] = fn; } },
  });
  vm.runInNewContext(source, context, { filename: "workbench-sidechat.js" });
  return {
    api: context.LX_WB_SIDECHAT, tab, root, elements, calls,
    mount() { tab.mount(root, context.ctx); },
    threads() {
      const raw = context.localStorage.getItem("lxWorkbenchSideChatsV1");
      return raw ? JSON.parse(raw) : { threads: {}, order: [], activeId: null };
    },
  };
}

test("Ask Side creates a real server fork and opens no blank/local side thread", async () => {
  const h = harness();
  h.mount();
  assert.equal(h.root.innerHTML.includes('data-side-action="blank"'), false);
  assert.equal(h.root.innerHTML.includes("Blank side chat"), false);
  await h.api.ask("quoted passage");
  const fork = h.calls.wb.find((c) => c.method === "sidechat.fork");
  assert.ok(fork && fork.params.request_key);
  assert.equal(fork.params.parent_session_id, "default");
  const store = h.threads();
  assert.deepEqual(Array.from(store.order), ["side:server:new"]);
  assert.equal(store.threads["side:server:new"].context.snapshot_sha256, "abc123");
  assert.match(h.elements["[data-side-input]"].value, /quoted passage/);
  assert.equal(h.calls.posts.length, 0, "Ask Side itself must not send to /api/chat");
});

test("a legacy local thread cannot send; Ask Side forks a real replacement", async () => {
  const legacy = {
    threads: {
      "side:local:old": { id: "side:local:old", parent: "session-A", title: "Old",
        anchor: [{ role: "user", content: "preview" }], context: null, messages: [] },
    },
    order: ["side:local:old"], activeId: "side:local:old",
  };
  const h = harness({ storage: { lxWorkbenchSideChatsV1: JSON.stringify(legacy) } });
  h.mount();
  const send = h.elements['[data-side-action="send"]'];
  assert.equal(send.disabled, true);
  h.root.listeners.click({ target: { closest: () => send } });
  await Promise.resolve();
  assert.equal(h.calls.posts.length, 0, "legacy thread remains viewable but cannot call the model");
  assert.match(h.elements["[data-side-notice]"].textContent, /no server snapshot/i);
  await h.api.ask("new question");
  const store = h.threads();
  assert.equal(store.activeId, "side:server:new");
  assert.equal(store.threads["side:local:old"].messages.length, 0, "legacy thread was not mutated");
  assert.ok(store.threads["side:server:new"].context.snapshot_sha256);
  const ask = h.calls.wb.find((c) => c.method === "sidechat.fork");
  assert.ok(ask && ask.params.request_key);
});

test("a failed Ask Side fork creates no fake local thread and keeps the draft", async () => {
  const h = harness({ failFork: Object.assign(new Error("server unavailable"), { code: "network_error" }) });
  h.mount();
  await h.api.ask("keep this draft");
  assert.deepEqual(h.threads().order, []);
  assert.match(h.elements["[data-side-input]"].value, /keep this draft/);
  assert.match(h.elements["[data-side-notice]"].textContent, /could not create/i);
  assert.equal(h.calls.posts.length, 0);
});
