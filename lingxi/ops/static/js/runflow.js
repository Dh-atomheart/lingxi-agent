// lingxi dashboard — live run flow and context growth (daemon-first visibility).
//
// Reads the same observer events the chat already receives: every value shown
// comes from that event stream (gate/tool/llm/text/done). It never invents a
// provider fallback or a context window limit, and it resets per turn. Honest
// context: each llm event carries the provider-reported input token count for
// that call; the sparkline is those counts in call order (no guessed window %).

const RUNFLOW = {
  active: false, gateway: "dashboard", started: 0, ended: 0,
  gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
  latency_ms: null, model: "", daemon: false,
};

function rfEsc(value){ return typeof esc === "function" ? esc(value) : String(value == null ? "" : value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function rfNum(n){
  n = Math.max(0, Number(n) || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}
function rfZh(){ return typeof langZh === "function" && langZh(); }

function runFlowBegin(text, gateway){
  Object.assign(RUNFLOW, {
    active: true, gateway: gateway || "dashboard", started: Date.now(), ended: 0,
    gate: null, route: null, llms: [], tools: [], stream: "", reply: "", error: null,
    latency_ms: null, model: "", prompt: text || "", daemon: !!window.lingxiDaemonMode,
    iterations: 0,
  });
  runFlowRefresh();
}

function runFlowEnd(ev){
  if (!RUNFLOW.active) return;
  runFlowOnEvent(Object.assign({kind: "done"}, ev || {}));
}

let rfFrame = 0;

function runFlowOnEvent(ev){
  if (!ev || typeof ev !== "object") return;
  const kind = ev.kind;
  // A turn is bracketed by an explicit runFlowBegin (send or resume). Late
  // events after done must never resurrect or mutate the finished card.
  if (!RUNFLOW.active) return;
  if (kind === "gate") RUNFLOW.gate = {decision: ev.decision, reason: ev.reason};
  else if (kind === "route") RUNFLOW.route = {target: ev.target, workflow: ev.workflow, reason: ev.reason};
  else if (kind === "triage") RUNFLOW.route = Object.assign({}, RUNFLOW.route, {reason: ev.reason});
  else if (kind === "text") RUNFLOW.stream += (ev.delta || "");
  else if (kind === "tool"){
    RUNFLOW.tools.push({tool: ev.tool, status: ev.denied ? "denied" : (String(ev.output || "").toLowerCase().startsWith("error") ? "error" : "ok"), duration_ms: ev.duration_ms, call_id: ev.call_id});
    // After a tool result the next text is a new draft, not more of the old.
    RUNFLOW.stream = "";
  }
  else if (kind === "llm"){
    const u = ev.usage || {};
    const inTok = (u.in == null || !Number.isFinite(Number(u.in))) ? null : Number(u.in);
    const outTok = (u.out == null || !Number.isFinite(Number(u.out))) ? null : Number(u.out);
    RUNFLOW.llms.push({iteration: ev.iteration, stop_reason: ev.stop_reason || (ev.final_answer ? "final" : ""), in: inTok, out: outTok,
      duration_ms: ev.duration_ms == null || !Number.isFinite(Number(ev.duration_ms)) ? null : Number(ev.duration_ms),
      ttft_ms: ev.ttft_ms == null || !Number.isFinite(Number(ev.ttft_ms)) ? null : Number(ev.ttft_ms),
      context_messages: ev.context && ev.context.messages != null ? Number(ev.context.messages) : null,
      context_chars: ev.context && ev.context.chars != null ? Number(ev.context.chars) : null});
  } else if (kind === "done"){
    RUNFLOW.active = false;
    RUNFLOW.ended = Date.now();
    RUNFLOW.error = ev.error || null;
    // A terminal error wins: never present a stale/partial reply as success.
    RUNFLOW.reply = ev.error ? "" : (ev.reply || "");
    RUNFLOW.latency_ms = ev.latency_ms != null ? ev.latency_ms : null;
    RUNFLOW.model = ev.model || RUNFLOW.model || "";
    if (ev.iterations) RUNFLOW.iterations = ev.iterations;
    // The finished reply is authoritative; never show a streamed draft plus
    // the final answer, and never keep an interim draft before a tool call.
    RUNFLOW.stream = "";
  }
  runFlowRefresh();
}

function rfContextSvg(){
  const calls = RUNFLOW.llms;
  const lastCall = calls[calls.length - 1];
  const sizeSpan = lastCall && lastCall.context_chars != null
    ? `<span class="rf-ctx-label">${rfZh() ? "最后发送：" : "last sent: "}${lastCall.context_messages != null ? lastCall.context_messages + (rfZh() ? " 条消息 · " : " messages · ") : ""}${rfNum(lastCall.context_chars)} ${rfZh() ? "字符（字符数，非 token 估算）" : "chars (characters, not a token estimate)"}</span>`
    : "";
  if (!calls.length) return `<span class="meta">${rfZh() ? "尚无模型调用计数" : "no LLM call counted yet"}</span>`;
  const values = calls.map(c => c.in);
  const known = values.map((v, i) => ({ v: v, i: i })).filter(x => x.v != null);
  if (!known.length) return `<span class="meta">${rfZh() ? "供应商未回报输入 token" : "provider did not report input tokens"}</span>` + sizeSpan;
  const knownValues = known.map(x => x.v);
  const unknownCount = values.length - knownValues.length;
  const max = Math.max(1, ...knownValues);
  const w = 340, h = 46, pad = 4;
  const xAt = (i) => values.length === 1 ? w / 2 : pad + (i * (w - 2 * pad)) / (values.length - 1);
  const point = ({ v, i }) => {
    const x = xAt(i);
    const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
    return x.toFixed(1) + "," + y.toFixed(1);
  };
  // Break the line at unknown calls instead of drawing through a fabricated
  // zero; a segment needs at least two known adjacent calls to draw a line.
  const segments = [];
  let current = [];
  known.forEach((entry, idx) => {
    if (idx > 0 && known[idx - 1].i + 1 !== entry.i){
      segments.push(current); current = [];
    }
    current.push(entry);
  });
  if (current.length) segments.push(current);
  const lines = segments.filter(seg => seg.length > 1)
    .map(seg => `<polyline points="${seg.map(point).join(" ")}" fill="none" stroke="currentColor" stroke-width="1.75" vector-effect="non-scaling-stroke"/>`).join("");
  // List every call (including unknown markers) so a peak or drop in the
  // middle is never hidden by a first→last summary.
  const shown = values.map(v => v == null ? "?" : rfNum(v)).join(" → ");
  const suffix = unknownCount ? (rfZh() ? `，${unknownCount} 次未回报` : `, ${unknownCount} unknown`) : "";
  const label = rfZh()
    ? `每次 LLM 调用的输入 token：${shown}${suffix}（共 ${values.length} 次）`
    : `input tokens by LLM call: ${shown}${suffix} (${values.length} calls)`;
  return `<svg class="rf-ctx-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${rfEsc(label)}" preserveAspectRatio="none">
    <title>${rfEsc(label)}</title>
    ${lines}
    ${known.map(({ v, i }) => {
      const x = xAt(i);
      const y = h - pad - (Math.max(0, v) / max) * (h - 2 * pad);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2" fill="currentColor"/>`;
    }).join("")}
  </svg>
  <span class="rf-ctx-label">${rfEsc(label)}</span>${sizeSpan}`;
}

function rfFields(){
  const lastLl = RUNFLOW.llms[RUNFLOW.llms.length - 1];
  const lastTool = RUNFLOW.tools[RUNFLOW.tools.length - 1];
  const status = RUNFLOW.active ? "running" : (RUNFLOW.error ? "error" : (RUNFLOW.ended ? "done" : "idle"));
  const statusText = {
    running: rfZh() ? "运行中" : "running", error: rfZh() ? "出错" : "error",
    done: rfZh() ? "已完成" : "done", idle: rfZh() ? "空闲" : "idle",
  }[status];
  const routeName = RUNFLOW.route && (RUNFLOW.route.workflow || RUNFLOW.route.target);
  const routeSuffix = routeName ? (rfZh() ? ` · 路由 ${routeName}` : ` · route ${routeName}`) : "";
  const gateLine = (RUNFLOW.gate
    ? `${rfZh() ? "记忆闸门" : "Memory gate"} · ${RUNFLOW.gate.decision || "?"}`
    : (rfZh() ? "等待闸门决定" : "waiting for gate decision")) + routeSuffix;
  const failedTools = RUNFLOW.tools.filter(t => t.status === "denied" || t.status === "error").length;
  const toolLine = RUNFLOW.tools.length
    ? `${RUNFLOW.tools.length} ${rfZh() ? "次工具调用" : "tool call(s)"}${lastTool && lastTool.tool ? " · " + lastTool.tool : ""}${failedTools ? " · " + failedTools + (rfZh() ? " 次失败/拒绝" : " failed/denied") : ""}${lastTool && lastTool.duration_ms != null ? (rfZh() ? " · 最近 " : " · last ") + lastTool.duration_ms + "ms" : ""}`
    : (rfZh() ? "尚未调用工具" : "no tool call yet");
  const model = RUNFLOW.model || (rfZh() ? "由完成事件回报" : "reported by done event");
  const latency = (RUNFLOW.latency_ms != null ? ` · ${(RUNFLOW.latency_ms / 1000).toFixed(1)}s` : "")
    + (!RUNFLOW.active && RUNFLOW.iterations ? ` · ${RUNFLOW.iterations} ${rfZh() ? "轮" : "iter"}` : "");
  const llmLine = RUNFLOW.llms.length
    ? `${RUNFLOW.llms.length} ${rfZh() ? "次调用" : "call(s)"}${lastLl && lastLl.stop_reason ? " · " + lastLl.stop_reason : ""}${lastLl && lastLl.duration_ms != null ? " · " + lastLl.duration_ms + "ms" + (lastLl.ttft_ms != null ? (rfZh() ? " · 首字 " : " · first token ") + lastLl.ttft_ms + "ms" : "") : ""}`
    : (rfZh() ? "等待首次模型调用" : "waiting for first LLM call");
  return {status, statusText, gateLine, toolLine, model, latency, llmLine};
}

function runFlowInner(){
  const f = rfFields();
  const promptText = RUNFLOW.prompt ? `${rfZh() ? "输入" : "prompt"}: ${RUNFLOW.prompt.slice(0, 180)}${RUNFLOW.prompt.length > 180 ? "…" : ""}` : "";
  const reasonText = RUNFLOW.route && RUNFLOW.route.reason ? String(RUNFLOW.route.reason)
    : (RUNFLOW.gate && RUNFLOW.gate.reason ? String(RUNFLOW.gate.reason) : "");
  const streamOn = !!(RUNFLOW.active && RUNFLOW.stream);
  const finalOn = !!(!RUNFLOW.active && RUNFLOW.reply);
  const errOn = !!(!RUNFLOW.active && RUNFLOW.error);
  return `<div class="rf-head"><b>${rfZh() ? "实时运行链路" : "Live run flow"}</b>
      <span class="rf-status rf-${f.status}" id="rf-status" role="status" aria-live="polite" aria-atomic="true">${f.statusText}</span>
      <span class="meta" id="rf-headmeta">${rfEsc(RUNFLOW.gateway + f.latency)}</span></div>
    <div class="meta rf-prompt" id="rf-prompt"${promptText ? "" : " hidden"}>${rfEsc(promptText)}</div>
    <div class="meta rf-prompt" id="rf-reason"${reasonText ? "" : " hidden"}>${reasonText ? rfEsc((rfZh() ? "路由原因：" : "route reason: ") + reasonText.slice(0, 240)) : ""}</div>
    <div class="rf-grid">
      <div class="rf-node" data-rf="gateway"><span class="meta">${rfZh() ? "入口" : "Gateway"}</span><b id="rf-gateway-b">${rfEsc(RUNFLOW.gateway)}</b><small id="rf-gate">${rfEsc(f.gateLine)}</small></div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" id="rf-arrow-1" aria-hidden="true"><i></i></div>
      <div class="rf-loop">
        <div class="rf-node" data-rf="llm"><span class="meta">${rfZh() ? "思考" : "Reason"}</span><b>LLM</b><small id="rf-llm">${rfEsc(f.llmLine)}</small></div>
        <div class="rf-swap" aria-hidden="true">⇄</div>
        <div class="rf-node" data-rf="tools"><span class="meta">${rfZh() ? "行动" : "Act"}</span><b>${rfZh() ? "工具" : "Tools"}</b><small id="rf-tool">${rfEsc(f.toolLine)}</small></div>
      </div>
      <div class="rf-arrow ${RUNFLOW.active ? "rf-live" : ""}" id="rf-arrow-2" aria-hidden="true"><i></i></div>
      <div class="rf-node" data-rf="provider"><span class="meta">${rfZh() ? "供应商 / 模型" : "Provider / model"}</span><b id="rf-model-b">${rfEsc(f.model)}</b><small>${rfZh() ? "来自事件回报，不猜测回退" : "from event records, no guessed fallback"}</small></div>
    </div>
    <div class="rf-context" id="rf-context" data-rf="context">${rfContextSvg()}</div>
    <div class="meta rf-foot">${rfZh() ? "每个数字来自本次运行的事件记录；窗口大小未知时不显示百分比。" : "Every number comes from this run's recorded events; no window percentage when the window size is unknown."}</div>
    <div class="meta rf-error" id="rf-error"${errOn ? "" : " hidden"}>${errOn ? rfEsc(RUNFLOW.error) : ""}</div>
    <div class="rf-stream" id="rf-stream"${streamOn ? "" : " hidden"}><span class="meta">${rfZh() ? "回复流" : "reply stream"}</span><div class="r rf-stream-body" id="rf-stream-body">${streamOn ? renderMarkdown(RUNFLOW.stream) : ""}</div></div>
    <div class="rf-stream" id="rf-final"${finalOn ? "" : " hidden"}><span class="meta">${rfZh() ? "最终回复" : "final reply"}</span><div class="r" id="rf-final-body">${finalOn ? renderMarkdown(RUNFLOW.reply) : ""}</div></div>`;
}

function runFlowCard(){
  return `<h2 style="margin-top:var(--space-6)">${rfZh() ? "实时运行链路（研究预览）" : "Live run flow (research preview)"}</h2>
    <section class="runflow" id="runflow" aria-label="${rfZh() ? "实时运行链路" : "Live run flow"}">${runFlowInner()}</section>`;
}

function runFlowPatch(){
  const el = document.getElementById("runflow");
  if (!el) return;
  if (typeof el.querySelector !== "function"){ el.innerHTML = runFlowInner(); return; }
  const q = (id) => el.querySelector("#" + id);
  const text = (id, value) => { const n = q(id); if (n && n.textContent !== value) n.textContent = value; };
  const f = rfFields();
  const st = q("rf-status");
  if (st){ const cls = "rf-status rf-" + f.status; if (st.className !== cls) st.className = cls; if (st.textContent !== f.statusText) st.textContent = f.statusText; }
  text("rf-headmeta", RUNFLOW.gateway + f.latency);
  const promptText = RUNFLOW.prompt ? `${rfZh() ? "输入" : "prompt"}: ${RUNFLOW.prompt.slice(0, 180)}${RUNFLOW.prompt.length > 180 ? "…" : ""}` : "";
  const pr = q("rf-prompt"); if (pr){ pr.hidden = !promptText; if (promptText) text("rf-prompt", promptText); }
  const reasonText = RUNFLOW.route && RUNFLOW.route.reason ? String(RUNFLOW.route.reason)
    : (RUNFLOW.gate && RUNFLOW.gate.reason ? String(RUNFLOW.gate.reason) : "");
  const rr = q("rf-reason");
  if (rr){
    rr.hidden = !reasonText;
    if (reasonText) text("rf-reason", (rfZh() ? "路由原因：" : "route reason: ") + reasonText.slice(0, 240));
  }
  text("rf-gateway-b", RUNFLOW.gateway);
  text("rf-gate", f.gateLine);
  text("rf-llm", f.llmLine);
  text("rf-tool", f.toolLine);
  text("rf-model-b", f.model);
  ["rf-arrow-1", "rf-arrow-2"].forEach((id) => { const a = q(id); if (a) a.classList.toggle("rf-live", RUNFLOW.active); });
  const ctx = q("rf-context");
  const lastLl = RUNFLOW.llms[RUNFLOW.llms.length - 1] || {};
  const ctxSig = (rfZh() ? "zh" : "en") + "|" + RUNFLOW.llms.map(l => l.in == null ? "n" : l.in).join(",")
    + "|" + (lastLl.context_messages == null ? "n" : lastLl.context_messages) + "|" + (lastLl.context_chars == null ? "n" : lastLl.context_chars);
  if (ctx && el._rfCtxSig !== ctxSig){ el._rfCtxSig = ctxSig; ctx.innerHTML = rfContextSvg(); }
  const errText = (!RUNFLOW.active && RUNFLOW.error) ? String(RUNFLOW.error) : "";
  const err = q("rf-error"); if (err){ err.hidden = !errText; if (errText) text("rf-error", errText); }
  const stream = RUNFLOW.active ? (RUNFLOW.stream || "") : "";
  const sw = q("rf-stream"), sb = q("rf-stream-body");
  if (sw && sb){
    sw.hidden = !stream;
    if (!stream){ if (el._rfStream !== ""){ sb.textContent = ""; el._rfStream = ""; } }
    else if (el._rfStream === undefined){ el._rfStream = stream; sb.textContent = stream; }
    else if (stream !== el._rfStream){
      const old = el._rfStream;
      if (stream.startsWith(old) && typeof document.createTextNode === "function"){
        if (stream.length > old.length) sb.appendChild(document.createTextNode(stream.slice(old.length)));
      } else sb.textContent = stream;
      el._rfStream = stream;
    }
  }
  const final = (!RUNFLOW.active && RUNFLOW.reply) ? String(RUNFLOW.reply) : "";
  const fw = q("rf-final"), fb = q("rf-final-body");
  if (fw && fb){
    fw.hidden = !final;
    if (!final){ if (el._rfFinal){ fb.textContent = ""; el._rfFinal = ""; } }
    else if (el._rfFinal !== final){ fb.innerHTML = renderMarkdown(final); el._rfFinal = final; }
  }
}

function runFlowRefresh(){
  // Coalesce token-by-token updates into at most one DOM patch per frame.
  // Without rAF (Node tests) patch immediately so behaviour is deterministic.
  if (typeof requestAnimationFrame !== "function"){ runFlowPatch(); return; }
  if (rfFrame) return;
  rfFrame = requestAnimationFrame(() => { rfFrame = 0; runFlowPatch(); });
}

if (typeof turnWatchers !== "undefined") turnWatchers.push(runFlowOnEvent);
