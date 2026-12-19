// Run with: node --test desktop/tests/daemon-client.test.mjs
// The dashboard has no build step or JS dependency; Node's built-in test
// runner executes the classic script against small browser-shaped stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/daemon-client.js"), "utf8");

function boot({
  href = "http://127.0.0.1:43111/?bootstrap=one-time-nonce",
  metaToken = "secret",
  storage = new Map(),
  brokenStorage = false,
} = {}) {
  const calls = [];
  let replaced = null;
  let removed = 0;
  const location = new URL(href);
  const meta = metaToken === null ? null : {
    getAttribute: (name) => (name === "content" ? metaToken : null),
    remove: () => { removed += 1; },
  };
  const sessionStorage = {
    getItem: (k) => {
      if (brokenStorage) throw new Error("storage disabled");
      return storage.has(k) ? storage.get(k) : null;
    },
    setItem: (k, v) => {
      if (brokenStorage) throw new Error("storage disabled");
      storage.set(k, String(v));
    },
    removeItem: (k) => {
      if (brokenStorage) throw new Error("storage disabled");
      storage.delete(k);
    },
  };
  const context = { URL, URLSearchParams, Headers, Request, console, window: null };
  context.window = {
    location: { href: location.href, origin: location.origin, hash: location.hash, search: location.search },
    sessionStorage,
    history: { replaceState: (_s, _t, url) => { replaced = url; } },
    fetch: async (input, init) => {
      calls.push({ input, init, headers: init && init.headers ? new Headers(init.headers) : null });
      return { ok: true };
    },
  };
  context.document = { querySelector: (sel) => (sel === 'meta[name="lingxi-daemon-token"]' ? meta : null) };
  vm.runInNewContext(source, context, { filename: "daemon-client.js" });
  return { win: context.window, calls, storage, replaced: () => replaced, metaRemoved: () => removed };
}

test("bootstrap meta token moves into sessionStorage, disappears from DOM/URL, and authenticates API fetches", async () => {
  const first = boot({ href: "http://127.0.0.1:43111/?bootstrap=one-time-nonce&x=1" });
  assert.equal(first.replaced(), "/?x=1");
  assert.equal(first.metaRemoved(), 1);
  assert.equal(first.storage.get("lingxi-daemon-token"), "secret");
  await first.win.fetch("/api/data");
  await first.win.fetch("/api/chat/stream", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  await first.win.fetch(new Request("http://127.0.0.1:43111/api/session?action=state", { headers: { "X-Test": "1" } }));
  assert.equal(first.calls.length, 3);
  for (const call of first.calls) assert.equal(call.headers.get("X-Lingxi-Token"), "secret");
  assert.equal(first.calls[1].headers.get("Content-Type"), "application/json");
  assert.equal(first.calls[1].init.method, "POST");
  assert.equal(first.calls[2].headers.get("X-Test"), "1");
});

test("a reload with no meta (spent nonce) still authenticates from sessionStorage", async () => {
  const storage = new Map();
  boot({ storage }); // first document consumes the one-time nonce + meta
  const reloaded = boot({ metaToken: null, href: "http://127.0.0.1:43111/", storage });
  await reloaded.win.fetch("/api/events?cursor=1");
  assert.equal(reloaded.calls.length, 1);
  assert.equal(reloaded.calls[0].headers.get("X-Lingxi-Token"), "secret");
  assert.equal(reloaded.replaced(), null, "nothing to strip after a plain reload");
  assert.equal(reloaded.metaRemoved(), 0);
});

test("legacy fragment/query token is never trusted; only the server meta can bootstrap", async () => {
  const fragmentOnly = boot({ metaToken: null, href: "http://127.0.0.1:43111/#token=legacy-secret" });
  assert.equal(fragmentOnly.storage.size, 0);
  assert.equal(fragmentOnly.replaced(), null);
  const queryOnly = boot({ metaToken: null, href: "http://127.0.0.1:43111/?token=query-secret" });
  assert.equal(queryOnly.storage.size, 0);
  assert.equal(queryOnly.calls.length, 0);
});

test("static and cross-origin requests never receive the token", async () => {
  const { win, calls } = boot();
  await win.fetch("/static/js/util.js");
  await win.fetch("/apiary/not-api");
  await win.fetch("https://example.com/api/data");
  assert.equal(calls.length, 3);
  for (const call of calls) assert.equal(call.headers, null);
});

test("an ordinary dashboard page is left exactly as it was", async () => {
  const { win, calls, storage } = boot({ metaToken: null, href: "http://localhost:7777/" });
  assert.equal(typeof win.fetch, "function");
  await win.fetch("/api/data");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers, null);
  assert.equal(storage.size, 0);
});

test("invalid URLs fall through to native fetch instead of throwing synchronously", async () => {
  const { win, calls } = boot();
  await win.fetch("http://[::1/api/data");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, "http://[::1/api/data");
  assert.equal(calls[0].init, undefined);
});

test("a blocked sessionStorage still lets the one-time meta token authenticate this load", async () => {
  const { win, calls, storage } = boot({ brokenStorage: true });
  assert.equal(storage.size, 0);
  await win.fetch("/api/data");
  assert.equal(calls[0].headers.get("X-Lingxi-Token"), "secret");
  const plain = boot({ metaToken: null, href: "http://127.0.0.1:43111/", brokenStorage: true });
  await plain.win.fetch("/api/data");
  assert.equal(plain.calls[0].headers, null);
});
