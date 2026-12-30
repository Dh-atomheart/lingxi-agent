// lingxi dashboard — daemon run client (durable turns).
//
// In daemon mode sends go through POST /api/v1/runs and the page reads the
// run's persisted events by cursor. A reload resumes an in-flight run and
// replays a finished one; the plain browser cockpit never loads this path and
// keeps using /api/chat/stream directly. All fetch calls live in functions
// declared as "user" in test_dashboard_background_header.py NETWORK_CALLERS.

const DAEMON_ACTIVE_RUN_KEY = "lingxi-active-run";
let daemonRunId = null;

// Resolve a session once at submit. An old caller with no current session gets
// the same deterministic legacy ID the server resolves for an omitted field.
function runSessionId(explicit){
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  try {
    if (typeof D !== "undefined" && D && D.current_session) return String(D.current_session);
  } catch(e){}
  return "default";
}
function daemonRunHintKey(sessionId){
  return DAEMON_ACTIVE_RUN_KEY + ":" + encodeURIComponent(runSessionId(sessionId));
}
function runBelongsTo(run, expected){
  return !expected || !run || !run.session_id || run.session_id === expected;
}

function runFlowReplayState(on){
  try {
    if (typeof runFlowSetReplay === "function") runFlowSetReplay(!!on);
    else if (typeof RUNFLOW !== "undefined" && RUNFLOW) RUNFLOW.replay = !!on;
  } catch(e){}
}

function runFlowReplayDone(){
  try {
    if (typeof RUNFLOW !== "undefined" && RUNFLOW && RUNFLOW.replay && typeof runFlowSetReplay === "function"){
      runFlowSetReplay(false);
    }
  } catch(e){}
}

function daemonRunIdemKey(){
  try { if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID(); } catch(e){}
  return "run-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

function rememberDaemonRun(runId, text, started, sessionId, key){
  try {
    const value = JSON.stringify({
      id: runId, key: key || null, text: text, started: started || Date.now(), session: sessionId || null,
    });
    localStorage.setItem(DAEMON_ACTIVE_RUN_KEY, value);
    localStorage.setItem(daemonRunHintKey(sessionId), value);
  } catch(e){}
}
function rememberDaemonPending(key, text, started, sessionId){
  try {
    const value = JSON.stringify({
      id: null, key: key, text: text, started: started || Date.now(), session: sessionId || null,
    });
    localStorage.setItem(DAEMON_ACTIVE_RUN_KEY, value);
    localStorage.setItem(daemonRunHintKey(sessionId), value);
  } catch(e){}
}
function forgetDaemonRun(runId, key, sessionId){
  try {
    const keys = [DAEMON_ACTIVE_RUN_KEY];
    if (sessionId) keys.unshift(daemonRunHintKey(sessionId));
    keys.forEach(function(k){
      const saved = JSON.parse(localStorage.getItem(k) || "null");
      if (!saved || (runId && saved.id === runId) || (key && saved.key === key)) localStorage.removeItem(k);
    });
  } catch(e){}
}
function savedDaemonRun(sessionId){
  try {
    if (sessionId !== undefined) {
      const scoped = localStorage.getItem(daemonRunHintKey(sessionId));
      if (scoped) return JSON.parse(scoped);
    }
    return JSON.parse(localStorage.getItem(DAEMON_ACTIVE_RUN_KEY) || "null");
  } catch(e){ return null; }
}

// A terminal run without its own error text falls back to the protocol status;
// show the reader a Chinese word for the statuses the daemon defines instead of
// leaving that word inside a Chinese error line. Unknown statuses stay raw.
function runStatusLabel(status){
  const zh = typeof langZh === "function" && langZh();
  if (!zh) return status;
  return ({
    queued: "排队中", running: "运行中", done: "已完成", error: "运行出错",
    interrupted: "运行被中断", cancelled: "运行已取消",
  }[status] || status);
}

function maybeNotifyRun(run){
  if (!run || !window.lingxiDaemonMode || typeof document === "undefined" || !document.hidden) return;
  // The user asked to cancel this run: never announce it as a ready reply.
  if (run.status === "cancelled") return;
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return;
  const zh = typeof langZh === "function" && langZh();
  const failed = run.status === "error" || run.status === "interrupted";
  const title = zh ? (failed ? "Lingxi 运行需要处理" : "Lingxi 回复已就绪")
    : (failed ? "Lingxi run needs attention" : "Lingxi reply ready");
  // Fixed generic copy only: no prompt/reply/token ever enters a notification.
  const body = zh ? (failed ? "打开 Lingxi 查看错误详情。" : "打开 Lingxi 查看回复。")
    : (failed ? "Open Lingxi to see what went wrong." : "Open Lingxi to read the reply.");
  try {
    const opts = { title: title.slice(0, 80), body: body.slice(0, 240) };
    Promise.resolve(internals.invoke("plugin:notification|notify", { options: opts })).catch(() => {});
  } catch(e){ /* notification is best-effort when the OS blocks it */ }
}

async function runSubmit(text, idemKey, sessionId){
  sessionId = runSessionId(sessionId);
  const res = await fetch("/api/v1/runs", {
    method: "POST",
    headers: {"Content-Type": "application/json", "Idempotency-Key": idemKey},
    body: JSON.stringify({message: text, idempotency_key: idemKey, source: "dashboard", session_id: sessionId}),
  });
  let body = {};
  try { body = await res.json(); } catch(e){}
  if (!res.ok){
    const error = new Error((body && (body.message || body.error)) || ("HTTP " + res.status));
    error.rejected = true;
    error.httpStatus = res.status;
    throw error;
  }
  return body.run;
}

async function runGet(runId){
  const res = await fetch("/api/v1/runs/" + encodeURIComponent(runId));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("HTTP " + res.status);
  const body = await res.json().catch(() => null);
  return body && body.run || null;
}

async function runPollEvents(runId, after, timeoutSeconds, signal){
  const url = "/api/v1/runs/" + encodeURIComponent(runId) + "/events?after=" + after
    + "&wait=1&timeout=" + timeoutSeconds;
  const res = await fetch(url, {signal});
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error((body && (body.message || body.error)) || ("HTTP " + res.status));
  return body;
}

async function runCancel(runId){
  try {
    const res = await fetch("/api/v1/runs/" + encodeURIComponent(runId) + "/cancel", {
      method: "POST", headers: {"Content-Type": "application/json"}, body: "{}",
    });
    const body = await res.json().catch(() => null);
    return res.ok && body ? body.run : null;
  } catch(e) { return null; }
}

// Start one durable turn from a user send. If Stop is pressed while the POST
// is still in flight, the run id is not known yet; once it comes back we
// immediately request cancellation so it cannot keep working invisibly.
async function runStartTurn(text, pending, signal){
  const key = daemonRunIdemKey();
  const sessionId = runSessionId();
  // Persist the idempotency key BEFORE the POST: a lost response/reload can
  // safely repeat the same submit and get the original run, never a duplicate.
  rememberDaemonPending(key, text, pending && pending.started, sessionId);
  let run;
  try {
    run = await runSubmit(text, key, sessionId);
  } catch(e) {
    // Explicit 4xx/5xx rejection means no run was created: clear the hint.
    // Only an uncertain network/timeout outcome keeps it for idempotent retry.
    if (e && e.rejected) forgetDaemonRun(null, key, sessionId);
    throw e;
  }
  if (!runBelongsTo(run, sessionId)) {
    forgetDaemonRun(run.id, key, sessionId);
    throw new Error("The run service returned a run for a different session.");
  }
  daemonRunId = run.id;
  if (typeof runFlowSetRunId === "function" && typeof RUNFLOW !== "undefined" && RUNFLOW.active){
    runFlowSetRunId(run.id);
  }
  rememberDaemonRun(run.id, text, pending && pending.started, sessionId, key);
  let consumeSignal = signal;
  if (signal && signal.aborted){
    const state = await runCancel(run.id);
    if (state && state.terminal && state.status === "cancelled"){
      forgetDaemonRun(run.id, key, sessionId);
      daemonRunId = null;
      return false;
    }
    // The run may have finished before cancel arrived or been only flagged:
    // restore the live card and read real terminal events to completion.
    if (pending){
      pending.pending = true;
      if (pending.reply === "Cancellation requested." || pending.reply === "（已请求取消）") pending.reply = "";
    }
    // Cancel was only flagged (or failed): keep reading to the terminal event.
    consumeSignal = undefined;
  }
  let terminal = false;
  try {
    const end = await runConsume(run.id, pending, consumeSignal, sessionId);
    terminal = !!(end && end.terminal);
  } finally {
    // A dropped poll is not a finished run: keep the local hint so a reload
    // can resume it instead of forgetting it silently.
    if (terminal) forgetDaemonRun(run.id, key, sessionId);
    daemonRunId = null;
  }
  return true;
}

// Read one durable run from cursor 0 to its terminal state, feeding the same
// applyStreamEvent the legacy SSE path uses. Reconnect is just calling this
// again with a later cursor; every event carries its monotonically increasing seq.
async function runConsume(runId, pending, signal, expectedSession){
  const zh = typeof langZh === "function" && langZh();
  let after = 0;
  let sawDone = false;
  for (;;){
    const batch = await runPollEvents(runId, after, 20, signal);
    if (signal && signal.aborted) return null;
    if (!runBelongsTo(batch.run, expectedSession)) {
      throw new Error("This run belongs to a different session and was not applied here.");
    }
    for (const ev of batch.events || []){
      if (expectedSession && ev.session_id && ev.session_id !== expectedSession) {
        throw new Error("A run event belongs to a different session and was not applied here.");
      }
      if (typeof ev.seq === "number") after = Math.max(after, ev.seq);
      if (ev.kind === "run_error" || ev.kind === "run_cancelled" || ev.kind === "run_interrupted"){
        if (!sawDone){
          if (ev.kind === "run_cancelled"){
            const doneEv = {kind: "done", reply: zh ? "（已取消）" : "Cancelled.", stopped: true, errorKind: "stopped"};
            applyStreamEvent(pending, doneEv);
            if (typeof tellWatchers === "function") tellWatchers(doneEv);
          } else {
            const doneEv = {kind: "done", error: ev.error || (ev.kind === "run_interrupted" ? (zh ? "运行被中断。" : "Run was interrupted.") : ev.kind),
              stopped: ev.kind === "run_interrupted", errorKind: ev.kind === "run_interrupted" ? "stopped" : "error"};
            applyStreamEvent(pending, doneEv);
            if (typeof tellWatchers === "function") tellWatchers(doneEv);
          }
          sawDone = true;
        }
        continue;
      }
      if (ev.kind === "done") sawDone = true;
      applyStreamEvent(pending, ev);
      if (typeof tellWatchers === "function") tellWatchers(ev);
      syncChatLogs();
    }
    // The persisted backlog for this poll is applied: if the run is still
    // active we are caught up and return to the real live phase.
    if (batch.run && !batch.run.terminal) runFlowReplayDone();
    if (batch.run && batch.run.terminal){
      if (!sawDone){
        const terminalStopped = batch.run.status === "cancelled" || batch.run.status === "interrupted";
        const doneEv = {kind: "done", error: batch.run.error || runStatusLabel(batch.run.status),
          stopped: terminalStopped, errorKind: terminalStopped ? "stopped" : "error"};
        applyStreamEvent(pending, doneEv);
        if (typeof tellWatchers === "function") tellWatchers(doneEv);
      }
      if (typeof maybeNotifyRun === "function") maybeNotifyRun(batch.run);
      return batch.run;
    }
  }
}

async function resumeDaemonRun(){
  if (!window.lingxiDaemonMode || typeof applyStreamEvent !== "function") return;
  const currentSession = runSessionId();
  let saved = savedDaemonRun(currentSession);
  if (!saved) return;
  // A legacy hint may predate session capture. Resolve it once, here, and
  // persist that choice before any request, so later reloads cannot move it.
  if (!saved.session){
    saved.session = currentSession;
    if (saved.id) rememberDaemonRun(saved.id, saved.text, saved.started, saved.session, saved.key);
    else if (saved.key) rememberDaemonPending(saved.key, saved.text, saved.started, saved.session);
  }
  // Never re-submit or fetch another session's run in the current chat.
  if (saved.session !== currentSession) return;
  if (!saved.id && saved.key && saved.text){
    // The POST response was lost before a run id was recorded. Re-submitting
    // with the SAME persisted key is idempotent: it yields the original run.
    try {
      const recovered = await runSubmit(saved.text, saved.key, saved.session);
      if (!runBelongsTo(recovered, saved.session)) throw new Error("different session");
      saved.id = recovered.id;
      rememberDaemonRun(recovered.id, saved.text, saved.started, saved.session, saved.key);
    } catch(e){
      if (e && e.rejected) forgetDaemonRun(null, saved.key, saved.session);
      return;
    }
  }
  if (!saved.id) return;
  let run = null;
  try { run = await runGet(saved.id); } catch(e){ return; }
  if (!run){
    forgetDaemonRun(saved.id, null, saved.session);
    if (typeof toast === "function"){
      const zh = typeof langZh === "function" && langZh();
      toast(zh ? "该运行已不存在（历史可能已裁剪）；如需重试请重新发送。"
        : "That run is no longer available (history may have been pruned); send a new request to try again.");
    }
    return;
  }
  if (!runBelongsTo(run, saved.session)) return;
  if (CHAT.some(m => m.pending)) return;
  if (run.status === "queued" || run.status === "running"){
    const text = saved.text || "";
    if (typeof runFlowBegin === "function") runFlowBegin(text, "daemon", saved.id);
    runFlowReplayState(true);
    if (text && !(CHAT.length && CHAT[CHAT.length - 1].role === "user" && CHAT[CHAT.length - 1].text === text)){
      CHAT.push({role: "user", text: text});
    }
    const pending = {role: "lingxi", pending: true, stream: "", started: saved.started || Date.now()};
    CHAT.push(pending);
    syncChatLogs();
    daemonRunId = saved.id;
    setStreaming(pending);
    turnAbort = typeof AbortController === "function" ? new AbortController() : null;
    let terminal = false;
    try {
      const end = await runConsume(saved.id, pending, turnAbort ? turnAbort.signal : undefined, saved.session);
      terminal = !!(end && end.terminal);
    } catch(e){
      if (!isAbort(e)){
        const why = ((typeof langZh === "function" && langZh()) ? "出错：" : "Error: ")
          + ((e && e.message) || String(e));
        Object.assign(pending, {pending: false, reply: why});
        if (typeof runFlowEnd === "function") runFlowEnd({error: why});
      }
    }
    runFlowReplayDone();
    pending.pending = false;
    daemonRunId = null;
    turnAbort = null;
    setStreaming(null);
    // Transient poll failure: keep the saved hint so the next reload retries.
    if (terminal) forgetDaemonRun(saved.id, null, saved.session);
    syncChatLogs();
    return;
  }
  // Finished while the page was closed: replay the stored reply once, then forget.
  if (saved.text || run.status === "done"){
    const text = saved.text || "";
    // Normal completion persists the user+assistant exchange into chat history.
    // If restoreDock already restored that exchange, replaying would duplicate
    // it; only forget the hint.
    let alreadyInHistory = false;
    if (text){
      for (let i = CHAT.length - 1; i >= 0; i--){
        if (CHAT[i].role === "user" && CHAT[i].text === text){
          for (let j = i + 1; j < CHAT.length; j++){
            if (CHAT[j].role === "lingxi" && !CHAT[j].pending && (CHAT[j].reply || "").trim()) alreadyInHistory = true;
          }
          break;
        }
      }
    }
    if (alreadyInHistory && run.status === "done"){
      forgetDaemonRun(saved.id, saved.key, saved.session);
      return;
    }
    if (alreadyInHistory && run.status === "cancelled"){
      // Running cancel after the turn answered did persist its exchange; a
      // queued cancel or an older identical prompt did not. Only skip replay
      // when this run's own events contain a done reply.
      try {
        const probe = await runPollEvents(saved.id, 0, 0);
        if ((probe.events || []).some(ev => ev.kind === "done" && ev.reply)) {
          forgetDaemonRun(saved.id, saved.key, saved.session);
          return;
        }
      } catch(e){ /* fall through and replay the terminal events */ }
    }
    if (typeof runFlowBegin === "function") runFlowBegin(text, "daemon", saved.id);
    runFlowReplayState(true);
    if (text && !(CHAT.length && CHAT[CHAT.length - 1].role === "user" && CHAT[CHAT.length - 1].text === text)){
      CHAT.push({role: "user", text: text});
    }
    const pending = {role: "lingxi", pending: true, stream: "", started: saved.started || Date.now()};
    CHAT.push(pending);
    try {
      const batch = await runPollEvents(saved.id, 0, 0);
      if (!runBelongsTo(batch.run, saved.session)) throw new Error("This run belongs to a different session.");
      let sawDone = false;
      for (const ev of batch.events || []){
        if (ev.session_id && ev.session_id !== saved.session) {
          throw new Error("A run event belongs to a different session.");
        }
        if (ev.kind === "run_error" || ev.kind === "run_cancelled" || ev.kind === "run_interrupted"){
          if (!sawDone){
            if (ev.kind === "run_cancelled"){
              const doneEv = {kind: "done", reply: (typeof langZh === "function" && langZh()) ? "（已取消）" : "Cancelled.",
                stopped: true, errorKind: "stopped"};
              applyStreamEvent(pending, doneEv);
              if (typeof tellWatchers === "function") tellWatchers(doneEv);
            } else {
              const doneEv = {kind: "done", error: ev.error || (ev.kind === "run_interrupted"
                ? ((typeof langZh === "function" && langZh()) ? "运行被中断。" : "Run was interrupted.") : ev.kind),
                stopped: ev.kind === "run_interrupted", errorKind: ev.kind === "run_interrupted" ? "stopped" : "error"};
              applyStreamEvent(pending, doneEv);
              if (typeof tellWatchers === "function") tellWatchers(doneEv);
            }
            sawDone = true;
          }
        } else {
          if (ev.kind === "done") sawDone = true;
          applyStreamEvent(pending, ev);
          if (typeof tellWatchers === "function") tellWatchers(ev);
        }
      }
      if (pending.pending){
        const terminalStopped = run.status === "cancelled" || run.status === "interrupted";
        const doneEv = {kind: "done", error: run.error || ((typeof langZh === "function" && langZh())
          ? "运行状态：" + runStatusLabel(run.status) : "run " + run.status),
          stopped: terminalStopped, errorKind: terminalStopped ? "stopped" : "error"};
        applyStreamEvent(pending, doneEv);
        if (typeof tellWatchers === "function") tellWatchers(doneEv);
      }
      if (typeof maybeNotifyRun === "function") maybeNotifyRun(run);
    } catch(e){
      const why = ((typeof langZh === "function" && langZh()) ? "出错：" : "Error: ")
        + ((e && e.message) || String(e));
      Object.assign(pending, {pending: false, reply: why});
      if (typeof runFlowEnd === "function") runFlowEnd({error: why});
    }
    runFlowReplayDone();
    pending.pending = false;
    forgetDaemonRun(saved.id, null, saved.session);
    syncChatLogs();
  } else {
    forgetDaemonRun(saved.id, null, saved.session);
  }
}
