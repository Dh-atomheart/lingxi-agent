// Run with: node --test desktop/tests/runs-client.test.mjs
// Exercises the daemon-run dashboard client against stub browser globals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../../lingxi/ops/static/js/runs.js"), "utf8");
const renderSource = readFileSync(join(here, "../../lingxi/ops/static/js/render.js"), "utf8");

function harness(fetchImpl) {
  const store = new Map();
  const applied = [];
  const ctx = {
    console, JSON, Math, Date, Error, encodeURIComponent, Object, Array, String,
    CHAT: [],
    applied,
    syncChatLogs: () => {},
    tellWatchers: () => {},
    setStreaming: () => {},
    isAbort: (e) => !!e && e.name === "AbortError",
    turnAbort: null,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: fetchImpl,
    applyStreamEvent: (pending, ev) => {
      applied.push(ev);
      if (ev.kind === "text") pending.stream = (pending.stream || "") + ev.delta;
      else if (ev.kind === "done") {
        pending.pending = false;
        pending.reply = ev.error ? "Error: " + ev.error : ev.reply;
      }
    },
  };
  ctx.window = ctx;
  ctx.crypto = { randomUUID: () => "uuid-test-key" };
  vm.runInNewContext(source, ctx, { filename: "runs.js" });
  return { ctx, store, applied };
}

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const tick = () => new Promise((r) => setTimeout(r, 0));

test("runSubmit posts an idempotent run and surfaces server errors", async () => {
  const calls = [];
  const h = harness(async (url, init) => {
    calls.push({ url, init });
    return reply(201, { ok: true, run: { id: "run_aaaaaaaaaaaaaaaa", status: "queued" } });
  });
  const run = await h.ctx.runSubmit("hello", "key-1");
  assert.equal(run.id, "run_aaaaaaaaaaaaaaaa");
  assert.equal(calls[0].url, "/api/v1/runs");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Idempotency-Key"], "key-1");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    message: "hello", idempotency_key: "key-1", source: "dashboard", session_id: "default",
  });
  const bad = harness(async () => reply(503, { error: "unavailable", message: "run service is stopping" }));
  await assert.rejects(() => bad.ctx.runSubmit("x", "key"), /stopping/);
});

test("resume follows run events by cursor, applies text/done and forgets finished state", async () => {
  const calls = [];
  const h = harness(async (url) => {
    calls.push(url);
    if (url === "/api/v1/runs/run_bbbbbbbbbbbbbbbb") {
      return reply(200, { ok: true, run: { id: "run_bbbbbbbbbbbbbbbb", status: "running", terminal: false } });
    }
    if (url.includes("after=0&")) {
      return reply(200, {
        ok: true, run: { id: "run_bbbbbbbbbbbbbbbb", status: "running", terminal: false },
        events: [{ seq: 1, kind: "gate", decision: "keep" }, { seq: 2, kind: "text", delta: "Hel" }], last_seq: 2,
      });
    }
    if (url.includes("after=2&")) {
      return reply(200, {
        ok: true, run: { id: "run_bbbbbbbbbbbbbbbb", status: "done", terminal: true, final: { reply: "Hello" } },
        events: [{ seq: 3, kind: "text", delta: "lo" }, { seq: 4, kind: "done", reply: "Hello" }], last_seq: 4,
      });
    }
    throw new Error("unexpected url " + url);
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.CHAT.push({ role: "user", text: "old message" }, { role: "lingxi", reply: "old reply" });
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_bbbbbbbbbbbbbbbb", text: "please answer", started: 123 }));
  await h.ctx.resumeDaemonRun();
  assert.equal(calls[0], "/api/v1/runs/run_bbbbbbbbbbbbbbbb");
  assert.ok(calls[1].includes("/events?after=0&wait=1"));
  assert.ok(calls[2].includes("/events?after=2&wait=1"));
  assert.deepEqual(h.ctx.CHAT.map((m) => m.role), ["user", "lingxi", "user", "lingxi"]);
  assert.equal(h.ctx.CHAT[2].text, "please answer");
  assert.equal(h.ctx.CHAT[3].reply, "Hello");
  assert.equal(h.ctx.CHAT[3].pending, false);
  assert.equal(h.store.has("lingxi-active-run"), false);
  assert.deepEqual(h.applied.map((e) => e.kind), ["gate", "text", "text", "done"]);
});

test("a terminal error run is shown as an error card and non-daemon pages do nothing", async () => {
  const h = harness(async (url) => {
    if (url.includes("/events")) {
      return reply(200, {
        ok: true, run: { id: "run_cccccccccccccccc", status: "error", terminal: true, error: "boom" },
        events: [{ seq: 1, kind: "run_error", error: "boom" }], last_seq: 1,
      });
    }
    return reply(200, { ok: true, run: { id: "run_cccccccccccccccc", status: "error", terminal: true, error: "boom" } });
  });
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_cccccccccccccccc", text: "do it", started: 1 }));
  h.ctx.lingxiDaemonMode = false;
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT.length, 0, "plain dashboard must not touch local run state");
  h.ctx.lingxiDaemonMode = true;
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT.length, 2);
  assert.match(h.ctx.CHAT[1].reply, /boom/);
  assert.equal(h.store.has("lingxi-active-run"), false);
});

test("runConsume translates daemon error events onto the legacy done shape", async () => {
  const h = harness(async () => reply(200, {
    ok: true, run: { id: "run_dddddddddddddddd", status: "cancelled", terminal: true, error: "cancelled" },
    events: [{ seq: 1, kind: "run_cancelled", error: "cancelled" }], last_seq: 1,
  }));
  const pending = { pending: true, stream: "" };
  await h.ctx.runConsume("run_dddddddddddddddd", pending, undefined);
  assert.equal(pending.pending, false);
  assert.match(pending.reply, /Cancelled/);
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].kind, "done");
  assert.equal(h.applied[0].reply, "Cancelled.");
});

test("a finished reply survives a later run_cancelled in the same or next batch", async () => {
  let polls = 0;
  const h = harness(async (url) => {
    polls += 1;
    if (polls === 1) {
      return reply(200, {
        ok: true, run: { id: "run_eeeeeeeeeeeeeeee", status: "running", terminal: false },
        events: [{ seq: 1, kind: "done", reply: "kept reply" }], last_seq: 1,
      });
    }
    if (polls === 2) {
      return reply(200, {
        ok: true, run: { id: "run_eeeeeeeeeeeeeeee", status: "cancelled", terminal: true },
        events: [{ seq: 2, kind: "run_cancelled", error: "cancelled" }], last_seq: 2,
      });
    }
    return reply(200, {
      ok: true, run: { id: "run_ffffffffffffffff", status: "cancelled", terminal: true },
      events: [{ seq: 1, kind: "done", reply: "finished before stop" }, { seq: 2, kind: "run_cancelled" }], last_seq: 2,
    });
  });
  const pending = { pending: true, stream: "" };
  await h.ctx.runConsume("run_eeeeeeeeeeeeeeee", pending, undefined);
  assert.equal(pending.reply, "kept reply");
  assert.deepEqual(h.applied.map((e) => e.kind), ["done"]);
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_ffffffffffffffff", text: "finished", started: 1 }));
  h.ctx.lingxiDaemonMode = true;
  h.ctx.CHAT.length = 0;
  h.applied.length = 0;
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT[1].reply, "finished before stop");
  assert.equal(h.store.has("lingxi-active-run"), false);
});

test("Stop during the submit POST cancels the created run as soon as its id returns", async () => {
  const calls = [];
  let finishPost;
  const postGate = new Promise((resolve) => { finishPost = resolve; });
  const h = harness(async (url, init) => {
    calls.push({ url, method: init && init.method });
    if (url === "/api/v1/runs") {
      await postGate;
      return reply(201, { ok: true, run: { id: "run_1111111111111111", status: "queued" } });
    }
    if (url.endsWith("/cancel")) return reply(200, { ok: true, run: { id: "run_1111111111111111", status: "cancelled", terminal: true } });
    throw new Error("unexpected " + url);
  });
  const signal = { aborted: false };
  const pending = { pending: true, stream: "", started: 1 };
  const running = h.ctx.runStartTurn("will stop", pending, signal);
  signal.aborted = true; // user presses Stop while the POST is still in flight
  finishPost();
  assert.equal(await running, false);
  assert.deepEqual(calls, [
    { url: "/api/v1/runs", method: "POST" },
    { url: "/api/v1/runs/run_1111111111111111/cancel", method: "POST" },
  ]);
  assert.equal(h.store.has("lingxi-active-run"), false);
  assert.equal(calls.some((c) => c.url.includes("/events")), false, "a cancelled submit window never starts polling");
});

test("a transient poll error while resuming keeps the saved hint for the next reload", async () => {
  let gets = 0;
  const h = harness(async (url) => {
    if (url === "/api/v1/runs/run_2222222222222222") {
      return reply(200, { ok: true, run: { id: "run_2222222222222222", status: "running", terminal: false } });
    }
    if (url.includes("/events")) {
      gets += 1;
      throw new TypeError("fetch failed: transient");
    }
    throw new Error("unexpected " + url);
  });
  h.ctx.lingxiDaemonMode = true;
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_2222222222222222", text: "still running", started: 1 }));
  await h.ctx.resumeDaemonRun();
  assert.equal(gets, 1);
  assert.equal(h.store.has("lingxi-active-run"), true, "must not forget an unfinished run after a transient error");
  assert.equal(h.ctx.CHAT[1].pending, false);
  assert.match(h.ctx.CHAT[1].reply, /transient/);
});

test("a finished run already persisted in restored history is not replayed twice", async () => {
  let eventCalls = 0;
  const h = harness(async (url) => {
    if (url.includes("/events")) {
      eventCalls += 1;
      return reply(200, { ok: true, run: { status: "done", terminal: true }, events: [], last_seq: 0 });
    }
    return reply(200, { ok: true, run: { id: "run_3333333333333333", status: "done", terminal: true, final: { reply: "answer" } } });
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.CHAT.push(
    { role: "user", text: "already saved question" },
    { role: "lingxi", reply: "already saved answer" },
  );
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_3333333333333333", key: "k", text: "already saved question", started: 1 }));
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT.length, 2, "no duplicate user/assistant cards");
  assert.equal(eventCalls, 0, "nothing to replay when history already has the exchange");
  assert.equal(h.store.has("lingxi-active-run"), false);
});

test("after submit-window Stop, a cancel that only flags a running turn keeps reading until terminal", async () => {
  const calls = [];
  let finishPost;
  const gate = new Promise((r) => { finishPost = r; });
  const h = harness(async (url) => {
    calls.push(url);
    if (url === "/api/v1/runs") {
      await gate;
      return reply(201, { ok: true, run: { id: "run_4444444444444444", status: "queued" } });
    }
    if (url.endsWith("/cancel")) {
      return reply(200, { ok: true, run: { id: "run_4444444444444444", status: "running", terminal: false } });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true, run: { id: "run_4444444444444444", status: "cancelled", terminal: true },
        events: [{ seq: 1, kind: "done", reply: "still completed" }, { seq: 2, kind: "run_cancelled" }], last_seq: 2,
      });
    }
    throw new Error("unexpected " + url);
  });
  const signal = { aborted: false };
  const pending = { pending: true, stream: "", started: 1 };
  const running = h.ctx.runStartTurn("stop me", pending, signal);
  signal.aborted = true;
  finishPost();
  assert.equal(await running, true);
  assert.deepEqual(calls.map((u) => u.split("?")[0]), [
    "/api/v1/runs", "/api/v1/runs/run_4444444444444444/cancel", "/api/v1/runs/run_4444444444444444/events",
  ]);
  assert.equal(pending.reply, "still completed");
  assert.equal(h.store.has("lingxi-active-run"), false, "hint survives until terminal, then clears");
});

test("the idempotency key is persisted before the submit POST and reused after a reload", async () => {
  let seenKey = null;
  let storedDuringPost = false;
  const h = harness(async (url, init) => {
    if (url === "/api/v1/runs") {
      seenKey = JSON.parse(init.body).idempotency_key;
      storedDuringPost = h.store.has("lingxi-active-run");
      throw new TypeError("connection reset after request was sent");
    }
    throw new Error("unexpected " + url);
  });
  const pending = { pending: true, stream: "", started: 1 };
  await assert.rejects(() => h.ctx.runStartTurn("maybe sent", pending, undefined), /connection reset/);
  assert.equal(storedDuringPost, true, "the key/hint exists before POST resolves");
  const saved = JSON.parse(h.store.get("lingxi-active-run"));
  assert.equal(saved.id, null);
  assert.equal(saved.key, seenKey);

  // Simulated reload: POST lost its response. Resume reuses the SAME key.
  const h2 = harness(async (url, init) => {
    if (url === "/api/v1/runs") {
      assert.equal(JSON.parse(init.body).idempotency_key, seenKey);
      return reply(200, { ok: true, created: false, run: { id: "run_5555555555555555", status: "done", terminal: true } });
    }
    if (url === "/api/v1/runs/run_5555555555555555") {
      return reply(200, { ok: true, run: { id: "run_5555555555555555", status: "done", terminal: true } });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true, run: { id: "run_5555555555555555", status: "done", terminal: true },
        events: [{ seq: 1, kind: "done", reply: "original run" }], last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  h2.ctx.lingxiDaemonMode = true;
  h2.store.set("lingxi-active-run", JSON.stringify(saved));
  await h2.ctx.resumeDaemonRun();
  assert.equal(h2.ctx.CHAT[1].reply, "original run");
  assert.equal(h2.store.has("lingxi-active-run"), false);
});

test("submit-window Stop when cancel finds the run already done still reads the real reply", async () => {
  const calls = [];
  let finishPost;
  const gate = new Promise((r) => { finishPost = r; });
  const h = harness(async (url) => {
    calls.push(url);
    if (url === "/api/v1/runs") {
      await gate;
      return reply(201, { ok: true, run: { id: "run_6666666666666666", status: "queued" } });
    }
    if (url.endsWith("/cancel")) {
      return reply(200, { ok: true, run: { id: "run_6666666666666666", status: "done", terminal: true } });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true, run: { id: "run_6666666666666666", status: "done", terminal: true },
        events: [{ seq: 1, kind: "done", reply: "finished before cancel arrived" }], last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  const signal = { aborted: false };
  const pending = { pending: false, stream: "", reply: "Cancellation requested.", started: 1 };
  const running = h.ctx.runStartTurn("finished fast", pending, signal);
  signal.aborted = true;
  finishPost();
  assert.equal(await running, true);
  assert.equal(pending.reply, "finished before cancel arrived");
  assert.equal(pending.pending, false);
  assert.deepEqual(calls.map((u) => u.split("?")[0]), [
    "/api/v1/runs", "/api/v1/runs/run_6666666666666666/cancel", "/api/v1/runs/run_6666666666666666/events",
  ]);
  assert.equal(h.store.has("lingxi-active-run"), false);
});

test("history reconciliation never hides an error run just because an old success has the same prompt", async () => {
  const h = harness(async (url) => {
    if (url === "/api/v1/runs/run_7777777777777777") {
      return reply(200, { ok: true, run: { id: "run_7777777777777777", status: "error", terminal: true, error: "provider failed" } });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true, run: { id: "run_7777777777777777", status: "error", terminal: true, error: "provider failed" },
        events: [{ seq: 1, kind: "run_error", error: "provider failed" }], last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.CHAT.push({ role: "user", text: "repeat me" }, { role: "lingxi", reply: "old success" });
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_7777777777777777", key: "k", text: "repeat me", started: 1 }));
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT.length, 4, "the failed new attempt must be shown, not hidden behind old history");
  assert.match(h.ctx.CHAT[3].reply, /provider failed/);
  assert.equal(h.store.has("lingxi-active-run"), false);
});

test("an explicit submit rejection clears the hint and is never executed later on reload", async () => {
  const h = harness(async (url) => {
    if (url === "/api/v1/runs") return reply(429, { error: "too_many_runs", message: "too many active runs" });
    throw new Error("unexpected " + url);
  });
  await assert.rejects(
    () => h.ctx.runStartTurn("not accepted", { pending: true, stream: "", started: 1 }, undefined),
    /too many active runs/,
  );
  assert.equal(h.store.has("lingxi-active-run"), false, "a rejected submit must not leave a retry hint");
  h.ctx.lingxiDaemonMode = true;
  await h.ctx.resumeDaemonRun();
  assert.equal(h.ctx.CHAT.length, 0);
});

test("a pending-key hint from another session does zero network work on reload", async () => {
  let calls = 0;
  const h = harness(async () => {
    calls += 1;
    throw new Error("must not be called");
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.D = { current_session: "session-B" };
  h.store.set("lingxi-active-run", JSON.stringify({
    id: null, key: "key-A", text: "message from session A", started: 1, session: "session-A",
  }));
  await h.ctx.resumeDaemonRun();
  assert.equal(calls, 0, "session mismatch is checked before any POST/GET");
  assert.equal(h.ctx.CHAT.length, 0);
  assert.equal(h.store.has("lingxi-active-run"), true, "session A's hint stays for session A");
});

test("hidden daemon run completion invokes native notification with generic copy only", async () => {
  const calls = [];
  const h = harness(async () => {
    return reply(200, {
      ok: true, run: { id: "run_8888888888888888", status: "done", terminal: true },
      events: [{ seq: 1, kind: "done", reply: "secret reply text" }], last_seq: 1,
    });
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.__TAURI_INTERNALS__ = { invoke: (cmd, args) => { calls.push({ cmd, args }); return Promise.resolve(); } };
  h.ctx.document = { hidden: false };
  h.ctx.maybeNotifyRun({ status: "done" });
  assert.equal(calls.length, 0, "foreground completion must not spam");
  h.ctx.document.hidden = true;
  h.ctx.maybeNotifyRun({ status: "done" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "plugin:notification|notify");
  assert.match(calls[0].args.options.title, /Lingxi/);
  assert.equal(Object.keys(calls[0].args).sort().join(","), "options");
  assert.equal(Object.keys(calls[0].args.options).sort().join(","), "body,title");
  assert.doesNotMatch(JSON.stringify(calls[0].args), /secret reply text/);
  h.ctx.maybeNotifyRun({ status: "error" });
  assert.equal(calls.length, 2);
  assert.match(calls[1].args.options.title, /attention/);
  h.ctx.maybeNotifyRun({ status: "cancelled" });
  assert.equal(calls.length, 2, "explicitly cancelled runs do not notify as ready/attention");
  h.ctx.lingxiDaemonMode = false;
  h.ctx.maybeNotifyRun({ status: "error" });
  assert.equal(calls.length, 2, "plain dashboard never invokes native IPC");
});

test("resuming a pruned/missing run clears the hint and tells the user", async () => {
  const toasts = [];
  const h = harness(async () => reply(404, { error: "not_found" }));
  h.ctx.lingxiDaemonMode = true;
  h.ctx.toast = (msg) => toasts.push(msg);
  h.store.set("lingxi-active-run", JSON.stringify({ id: "run_9999999999999999", key: "k", text: "old", started: 1 }));
  await h.ctx.resumeDaemonRun();
  assert.equal(h.store.has("lingxi-active-run"), false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /no longer available|pruned/);
  assert.equal(h.ctx.CHAT.length, 0);
});

test("run submit captures session A before the window switches and keeps reply attribution", async () => {
  let posted = null;
  const h = harness(async (url, init) => {
    if (url === "/api/v1/runs") {
      posted = JSON.parse(init.body);
      h.ctx.D.current_session = "session-B"; // another window actions win mid-submit
      return reply(201, {
        ok: true, run: { id: "run_aaaaaaaaaaaaaaaa", status: "queued", session_id: "session-A" },
      });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true,
        run: { id: "run_aaaaaaaaaaaaaaaa", status: "done", terminal: true, session_id: "session-A" },
        events: [{ seq: 1, kind: "done", reply: "answer for A", session_id: "session-A" }],
        last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  h.ctx.D = { current_session: "session-A" };
  const pending = { pending: true, stream: "", started: 1 };
  await h.ctx.runStartTurn("question", pending, undefined);
  assert.equal(posted.session_id, "session-A");
  assert.equal(pending.reply, "answer for A");
  assert.equal(h.store.has("lingxi-active-run"), false);
  assert.equal(h.store.has("lingxi-active-run:session-A"), false);
});

test("run events for another session are rejected before they reach the UI", async () => {
  const h = harness(async (url) => {
    if (url === "/api/v1/runs") {
      return reply(201, {
        ok: true, run: { id: "run_bbbbbbbbbbbbbbbb", status: "queued", session_id: "session-A" },
      });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true,
        run: { id: "run_bbbbbbbbbbbbbbbb", status: "done", terminal: true, session_id: "session-A" },
        events: [{ seq: 1, kind: "done", reply: "wrong session", session_id: "session-B" }],
        last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  h.ctx.D = { current_session: "session-A" };
  const pending = { pending: true, stream: "", started: 1 };
  await assert.rejects(
    () => h.ctx.runStartTurn("question", pending, undefined),
    /different session/,
  );
  assert.deepEqual(h.applied, []);
  assert.equal(pending.reply, undefined);
});

test("a legacy missing session hint resolves once at resume and is sent on the retry", async () => {
  let posted = null;
  const h = harness(async (url, init) => {
    if (url === "/api/v1/runs") {
      posted = JSON.parse(init.body);
      return reply(201, {
        ok: true, run: { id: "run_cccccccccccccccc", status: "running", session_id: "session-A" },
      });
    }
    if (url === "/api/v1/runs/run_cccccccccccccccc") {
      return reply(200, {
        ok: true, run: { id: "run_cccccccccccccccc", status: "running", session_id: "session-A" },
      });
    }
    if (url.includes("/events")) {
      return reply(200, {
        ok: true,
        run: { id: "run_cccccccccccccccc", status: "done", terminal: true, session_id: "session-A" },
        events: [{ seq: 1, kind: "done", reply: "recovered", session_id: "session-A" }],
        last_seq: 1,
      });
    }
    throw new Error("unexpected " + url);
  });
  h.ctx.lingxiDaemonMode = true;
  h.ctx.D = { current_session: "session-A" };
  h.store.set("lingxi-active-run", JSON.stringify({
    id: null, key: "legacy-key", text: "legacy question", started: 1,
  }));
  await h.ctx.resumeDaemonRun();
  assert.equal(posted.session_id, "session-A");
  assert.equal(posted.idempotency_key, "legacy-key");
  assert.equal(h.ctx.CHAT[1].reply, "recovered");
});

test("the compatibility send path captures the same session before runSubmit", () => {
  assert.match(
    renderSource,
    /const runSession = typeof runSessionId === "function" \? runSessionId\(\) : "default";[\s\S]*?runSubmit\(text, daemonRunIdemKey\(\), runSession\)/,
  );
  assert.match(renderSource, /runConsume\(run\.id, pending, signal, runSession\)/);
  assert.match(renderSource, /rememberDaemonRun\(run\.id, text, started, runSession\)/);
});
