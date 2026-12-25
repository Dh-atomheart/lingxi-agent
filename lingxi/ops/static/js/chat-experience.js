// lingxi dashboard — message experience: a keyed, stream-safe chat log with
// Alma-inspired layout and motion, plus the composer's custom caret.
//
// Plain classic script, no dependencies. Message rows keep their DOM identity
// while a reply streams: only the slot whose content changed is patched. This
// is what lets a running tool fold close smoothly when the answer starts, and
// why toggling a fold does not get undone by the next token.

// State shared by every surface that draws CHAT. Folds are keyed by turn and
// survive a repaint because a full history reload can arrive at any time.
const LX_CHAT_UI = {
  folds: Object.create(null),
  entryKeys: Object.create(null),
};

function lxChatZh(){ return typeof langZh === "function" && langZh(); }

function lxChatFoldOpen(key, fallback){
  const v = LX_CHAT_UI.folds[key];
  return typeof v === "boolean" ? v : !!fallback;
}

function lxChatMarkEntry(from, to){
  for (let i = from; i < to; i++){
    const key = (CHAT[i] && CHAT[i].role === "user" ? "u:" : "a:") + i;
    LX_CHAT_UI.entryKeys[key] = key;
  }
}

function lxChatTimeLabel(at){
  if (at == null || at === "") return "";
  const d = new Date(at);
  if (isNaN(d.getTime())) return "";
  try { return d.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}); }
  catch(e){ return ""; }
}

function lxChatDurationLabel(ms){
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return n + "ms";
  if (n < 10000) return (n / 1000).toFixed(1) + "s";
  const secs = Math.round(n / 1000);
  if (secs < 60) return secs + "s";
  const m = Math.floor(secs / 60), s = secs % 60;
  return m + "m " + (s < 10 ? "0" : "") + s + "s";
}

function lxChatElapsed(started){
  if (!started) return "";
  const n = Math.max(0, Date.now() - started);
  return n >= 1000 ? lxChatDurationLabel(n) : "";
}

function lxChatStepSummary(x){
  try {
    if (typeof toolSummary === "function"){
      const s = toolSummary(x);
      if (s) return String(s);
    }
  } catch(e){}
  return x && x.summary ? String(x.summary) : "";
}

function lxChatStepStatus(x){
  if (x === "error" || x === "failed" || x === "denied" || x === "ok") return x === "failed" ? "error" : x;
  if (x === "running") return x;
  return "ok";
}

// Pure model of the activity fold. It only reads real events: tool calls,
// their result, and the one tool currently in flight. It never invents a
// reasoning trace the model did not send.
function lxChatActivityModel(m){
  const tools = Array.isArray(m && m.tools) ? m.tools : [];
  const steps = tools.map((x, j) => ({
    index: j,
    tool: String((x && x.tool) || "tool"),
    status: lxChatStepStatus(x && x.status),
    summary: lxChatStepSummary(x),
    duration_ms: x && x.duration_ms != null && Number.isFinite(Number(x.duration_ms))
      ? Number(x.duration_ms) : null,
    args: x ? x.args : undefined,
    output: x ? x.output : undefined,
    cost: typeof toolCost === "function" ? toolCost(x) : null,
    call_id: (x && x.call_id) || "",
  }));
  const active = m && m.pending && m.activeTool ? {
    index: steps.length,
    tool: String(m.activeTool.tool || "tool"),
    status: "running",
    summary: "",
    duration_ms: null,
    args: undefined,
    output: undefined,
    cost: null,
    call_id: m.activeTool.call_id || "",
  } : null;
  if (active) steps.push(active);
  let totalMs = 0;
  for (const x of tools){
    const n = x && x.duration_ms != null ? Number(x.duration_ms) : NaN;
    if (Number.isFinite(n) && n >= 0) totalMs += n;
  }
  const failed = steps.filter(s => s.status === "error" || s.status === "denied").length;
  const live = !!(m && m.pending);
  const streamingText = !!(m && m.stream && String(m.stream).length);
  // Open while a tool is genuinely running, or between tools while the model
  // has not started writing. The answer starting collapses it; a completed
  // turn stays folded unless the reader opens it.
  const defaultOpen = live && (!!active || (!streamingText && tools.length > 0));
  return {
    steps, active, live, streamingText, totalMs, failed, defaultOpen,
    hasActivity: steps.length > 0,
  };
}

function lxChatChevron(){
  return '<svg class="lx-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function lxChatSparkHtml(phase){
  if (typeof lxSparkHtml === "function") return lxSparkHtml(phase);
  return '<span class="lx-live-dot" aria-hidden="true"></span>';
}

function lxChatStepMark(status){
  if (status === "running") return '<span class="lx-spin" aria-hidden="true"></span>';
  if (status === "error" || status === "denied")
    return '<span class="lx-step-dot is-bad" aria-hidden="true"></span>';
  return '<span class="lx-step-dot" aria-hidden="true"></span>';
}

function lxChatStepDetail(step){
  if (step.status === "running") return "";
  const hasOutput = step.output !== undefined && step.output !== null && String(step.output) !== "";
  const hasArgs = step.args !== undefined && step.args !== null;
  return hasOutput || hasArgs;
}

function lxChatStepDetailText(step){
  const zh = lxChatZh();
  let args = "";
  if (step.args !== undefined && step.args !== null){
    try { args = typeof step.args === "string" ? step.args : JSON.stringify(step.args, null, 2); }
    catch(e){ args = String(step.args); }
  }
  const out = step.output == null ? "" : String(step.output);
  return (zh ? "参数" : "args") + "\n" + (args || "—") + "\n\n" +
    (zh ? "输出" : "output") + "\n" + (out || "—");
}

function lxChatStepHtml(step, turnIdx){
  const key = "t:" + turnIdx + ":s:" + step.index;
  const detail = lxChatStepDetail(step);
  const open = detail && lxChatFoldOpen(key, false);
  const zh = lxChatZh();
  const name = esc(step.tool), summary = esc(step.summary);
  const dur = step.duration_ms != null ? lxChatDurationLabel(step.duration_ms) : "";
  const cost = step.cost ? (step.cost.usd != null ? money(step.cost.usd) : "") : "";
  const bodyId = "lx-step-body-" + turnIdx + "-" + step.index;
  const headInner = lxChatStepMark(step.status) +
    '<code class="lx-step-name" data-i18n-skip>' + name + "</code>" +
    (summary ? '<span class="lx-step-summary" data-i18n-skip>' + summary + "</span>" : '<span class="lx-step-summary"></span>') +
    (dur ? '<span class="lx-step-duration">' + esc(dur) + "</span>" : "") +
    (cost ? '<span class="lx-step-cost" data-i18n-skip>' + esc(cost) + "</span>" : "") +
    (detail ? lxChatChevron() : "");
  const head = detail
    ? '<button type="button" class="lx-step-head lx-fold-head" data-lx-fold="' + esc(key) +
      '" aria-expanded="' + (open ? "true" : "false") + '" aria-controls="' + bodyId + '">' +
      headInner + "</button>"
    : '<div class="lx-step-head">' + headInner + "</div>";
  let body = "";
  if (detail){
    body = '<div class="lx-fold-body" id="' + bodyId + '" aria-hidden="' + (open ? "false" : "true") + '">' +
      '<div class="lx-fold-inner"><pre class="lx-step-pre" data-i18n-skip>' +
      esc(lxChatStepDetailText(step)) + "</pre></div></div>";
  }
  return '<div class="lx-step lx-step-' + step.status + (detail ? " lx-fold" : "") +
    (open ? " is-open" : "") + '" data-lx-step="' + step.index + '">' + head + body + "</div>";
}

function lxChatActivityHeadParts(model, m){
  const zh = lxChatZh();
  let label = "", meta = "";
  if (model.active){
    label = zh ? "正在运行 " + model.active.tool : "Running " + model.active.tool;
  } else if (model.live && !model.streamingText){
    const n = model.steps.length;
    label = zh ? `已调用 ${n} 个工具，等待模型` : `${n} tool${n === 1 ? "" : "s"} used · waiting`;
  } else {
    const n = model.steps.length;
    label = zh ? `${n} 个工具调用` : `${n} tool call${n === 1 ? "" : "s"}`;
  }
  const bits = [];
  const liveElapsed = model.live && m && m.started ? lxChatElapsed(m.started) : "";
  if (liveElapsed) bits.push(liveElapsed);
  else if (model.totalMs > 0) bits.push(lxChatDurationLabel(model.totalMs));
  if (model.failed) bits.push(zh ? `${model.failed} 个失败` : `${model.failed} failed`);
  meta = bits.join(" · ");
  return {phase: model.live ? (model.active ? "acting" : "reasoning") : "done", label, meta};
}

function lxChatActivityHeadInner(model, m){
  const p = lxChatActivityHeadParts(model, m);
  return '<span class="lx-act-icon" data-phase="' + esc(p.phase) + '">' +
    lxChatSparkHtml(p.phase) + "</span>" +
    '<span class="lx-act-label">' + esc(p.label) + "</span>" +
    '<span class="lx-act-meta"' + (p.meta ? "" : " hidden") + ">" + esc(p.meta) + "</span>" +
    lxChatChevron();
}

function lxChatActivityHtml(m, turnIdx, model){
  const key = "t:" + turnIdx + ":act";
  if (!model.hasActivity){
    if (m.pending && !model.streamingText){
      const zh = lxChatZh();
      const el = lxChatElapsed(m.started);
      return '<div class="lx-live-row">' + lxChatSparkHtml("reasoning") +
        '<span class="lx-live-label">' + (zh ? "思考中" : "Thinking") + "</span>" +
        (el ? '<span class="lx-live-clock">' + esc(el) + "</span>" : "") + "</div>";
    }
    return "";
  }
  const open = lxChatFoldOpen(key, model.defaultOpen);
  const bodyId = "lx-act-body-" + turnIdx;
  return '<div class="lx-fold lx-act' + (open ? " is-open" : "") +
    (model.live ? " is-live" : "") + '" data-lx-act="' + turnIdx + '">' +
    '<button type="button" class="lx-fold-head lx-act-head" data-lx-fold="' + esc(key) +
    '" aria-expanded="' + (open ? "true" : "false") + '" aria-controls="' + bodyId + '">' +
    '<span class="lx-act-head-inner">' + lxChatActivityHeadInner(model, m) + "</span></button>" +
    '<div class="lx-fold-body" id="' + bodyId + '" aria-hidden="' + (open ? "false" : "true") + '">' +
    '<div class="lx-fold-inner"><div class="lx-steps">' +
    model.steps.map(s => lxChatStepHtml(s, turnIdx)).join("") +
    "</div></div></div></div>";
}

function lxChatStepSig(model){
  return model.steps.map(s =>
    [s.tool, s.status, s.duration_ms == null ? "" : s.duration_ms, s.summary,
     s.cost && s.cost.usd != null ? s.cost.usd : "", s.output == null ? "" : String(s.output).length]
      .join("\u001f")).join("\u001e");
}

function lxChatTopHtml(m){
  const zh = lxChatZh();
  const bits = [];
  if (m.graph && m.graph.route){
    const r = m.graph.route === "quick" ? (zh ? "快速" : "quick") : (zh ? "完整" : "full");
    bits.push('<span class="lx-tag" data-i18n-skip>' + esc(zh ? "工作流 · " + r : "graph · " + r) + "</span>");
  }
  if (m.gate && (m.gate.decision || m.gate.reason)){
    const d = m.gate.decision === "retrieve" ? (zh ? "检索" : "retrieve")
      : m.gate.decision === "skip" ? (zh ? "跳过" : "skip") : (m.gate.decision || "");
    bits.push('<span class="lx-tag' + (m.gate.decision === "retrieve" ? " is-live" : "") +
      '" data-i18n-skip>' + esc(zh ? "记忆闸门 · " + d : "gate · " + d) + "</span>");
  }
  const nodes = m.nodes || {};
  for (const name of Object.keys(nodes)){
    const st = nodes[name] || {};
    const v = st.status === "running" ? " is-live" : "";
    const tail = st.ms != null ? " " + st.ms + "ms" : "";
    bits.push('<span class="lx-tag' + v + '" data-i18n-skip>' + esc(name + tail) + "</span>");
  }
  if (m.pending && m.cancelling){
    bits.push('<span class="lx-tag is-warn">' + (zh
      ? "正在取消：本回合将在模型返回后结束"
      : "Cancelling: this turn finishes first") + "</span>");
  }
  let reason = (m.gate && m.gate.reason) || (m.graph && m.graph.reason) || "";
  if (reason) bits.push('<span class="lx-tag-reason" data-i18n-skip>' + esc(reason) + "</span>");
  return bits.length ? '<div class="lx-msg-tags">' + bits.join("") + "</div>" : "";
}

function lxChatReplyHtml(m){
  if (m.pending){
    const stream = m.stream == null ? "" : String(m.stream);
    if (!stream) return "";
    return '<div class="r lx-prose lx-reply is-streaming">' + renderMarkdown(stream) + "</div>";
  }
  const reply = m.reply == null ? "" : String(m.reply);
  if (!reply) return "";
  return '<div class="r lx-prose lx-reply">' + renderMarkdown(reply) + "</div>";
}

function lxChatHasMeta(m){
  return m.latency_ms != null || m.iterations != null || !!m.model ||
    !!m.receipt;
}

function lxChatCopyButton(text, label, title){
  const t = text == null ? "" : String(text);
  if (!t) return "";
  return uiButton(label, {
    level: "tertiary", size: "sm", cls: "lx-copy-btn",
    onclick: "copyMsg(this)", title,
    attrs: 'data-text="' + esc(t) + '" aria-label="' + esc(title) + '"',
  });
}

function lxChatFooterHtml(m){
  const zh = lxChatZh();
  let info = "";
  if (lxChatHasMeta(m)){
    const tele = typeof teleFooter === "function" ? teleFooter(m) : "";
    const rec = m.receipt && typeof receiptBlock === "function" ? receiptBlock(m.receipt) : "";
    info = tele + rec;
  }
  const time = lxChatTimeLabel(m.at);
  const copy = lxChatCopyButton(m.reply,
    zh ? "复制" : "Copy", zh ? "复制回复" : "Copy reply");
  return '<div class="lx-foot">' +
    '<div class="lx-foot-info">' + info + "</div>" +
    '<div class="lx-foot-actions">' +
    (time ? '<time class="lx-foot-time">' + esc(time) + "</time>" : "") +
    copy + "</div></div>";
}

function lxChatAfterHtml(m){
  if (m.pending) return "";
  let out = "";
  if (typeof reportCard === "function") out += reportCard(m.report);
  if (typeof usedList === "function") out += usedList(m.used);
  if (typeof keptList === "function") out += keptList(m.consolidation);
  if (Array.isArray(m.notices))
    out += m.notices.map(n => '<div class="meta lx-plugin-notice" data-i18n-skip>' + esc(n) + "</div>").join("");
  out += lxChatFooterHtml(m);
  return out;
}

function lxChatUserHtml(m){
  const zh = lxChatZh();
  const text = m.text == null ? "" : String(m.text);
  const time = lxChatTimeLabel(m.at);
  const copy = lxChatCopyButton(text, zh ? "复制" : "Copy", zh ? "复制消息" : "Copy message");
  return '<div class="lx-user-bubble bubble" data-i18n-skip>' + esc(text) + "</div>" +
    '<div class="lx-user-foot">' +
    (time ? '<time class="lx-foot-time">' + esc(time) + "</time>" : "") +
    copy + "</div>";
}

function lxChatUserId(m){ return "u:" + m; }

// --- keyed DOM patching -----------------------------------------------------

function lxChatSetSlot(slot, html){
  const next = html || "";
  if (slot._lxHtml === next) return false;
  slot.innerHTML = next;
  slot._lxHtml = next;
  slot.hidden = !next;
  return true;
}

function lxChatEnsureAssistant(el){
  if (el._lxAssistant) return el._lxAssistant;
  if (el.classList){
    el.classList.add("lx-msg", "lx-msg-assistant");
  }
  el.innerHTML = '<div class="lx-msg-top"></div><div class="lx-act-slot"></div>' +
    '<div class="lx-reply-slot"></div><div class="lx-after-slot"></div>';
  const slots = {
    top: el.children[0], act: el.children[1],
    reply: el.children[2], after: el.children[3],
  };
  slots.top.hidden = true; slots.act.hidden = true;
  slots.reply.hidden = true; slots.after.hidden = true;
  el._lxAssistant = slots;
  return slots;
}

function lxChatEnsureUser(el){
  if (el._lxUser) return el._lxUser;
  if (el.classList){
    el.classList.add("lx-msg", "lx-msg-user");
  }
  el._lxUser = {sig: ""};
  return el._lxUser;
}

function lxChatPatchAssistant(el, m, idx){
  const slots = lxChatEnsureAssistant(el);
  el.classList.toggle("is-pending", !!m.pending);
  el.classList.toggle("is-error", !m.pending && typeof m.reply === "string" &&
    /^(Error:|出错：)/.test(m.reply));
  el.dataset.msgKey = "a:" + idx;
  // Top tags are discrete facts. They update only on a real change.
  lxChatSetSlot(slots.top, lxChatTopHtml(m));
  // Reply text streams token by token; the slot node itself never moves.
  lxChatSetSlot(slots.reply, lxChatReplyHtml(m));
  // Activity is patched in place so its fold can animate closed when the
  // answer starts or the turn finishes.
  lxChatPatchActivity(slots.act, m, idx);
  lxChatSetSlot(slots.after, lxChatAfterHtml(m));
}

function lxChatPatchActivity(slot, m, idx){
  const model = lxChatActivityModel(m);
  const sig = lxChatStepSig(model) + "|" + (model.hasActivity ? "1" : "0");
  const key = "t:" + idx + ":act";
  let act = slot.querySelector(".lx-act");
  if (!model.hasActivity){
    slot._lxAct = null;
    slot._lxSig = "";
    const live = (m.pending && !model.streamingText) ? lxChatActivityHtml(m, idx, model) : "";
    lxChatSetSlot(slot, live);
    return;
  }
  if (slot._lxSig !== sig || !act){
    // Tool set/status changed: rebuild the header and the step rail. The
    // `.lx-act` wrapper is created fresh here; subsequent state-only changes
    // (answer starts, turn ends) take the in-place branch below and animate.
    lxChatSetSlot(slot, lxChatActivityHtml(m, idx, model));
    slot._lxSig = sig;
    act = slot.querySelector(".lx-act");
    if (act) slot._lxAct = act;
    return;
  }
  if (!slot._lxAct || !slot._lxAct.isConnected) slot._lxAct = act;
  act = slot._lxAct;
  act.classList.toggle("is-live", model.live);
  const open = lxChatFoldOpen(key, model.defaultOpen);
  act.classList.toggle("is-open", open);
  const head = act.querySelector(".lx-act-head");
  const inner = head && head.querySelector(".lx-act-head-inner");
  if (inner){
    // Update the three facts independently: replacing the whole header every
    // second would restart the spark animation on every clock tick.
    const p = lxChatActivityHeadParts(model, m);
    const icon = inner.querySelector(".lx-act-icon");
    if (icon && icon.getAttribute("data-phase") !== p.phase){
      icon.setAttribute("data-phase", p.phase);
      icon.innerHTML = lxChatSparkHtml(p.phase);
    }
    const label = inner.querySelector(".lx-act-label");
    if (label && label.textContent !== p.label) label.textContent = p.label;
    const meta = inner.querySelector(".lx-act-meta");
    if (meta){
      if (meta.textContent !== p.meta) meta.textContent = p.meta;
      meta.hidden = !p.meta;
    }
  }
  if (head){
    head.setAttribute("aria-expanded", open ? "true" : "false");
    const body = act.querySelector(".lx-fold-body");
    if (body) body.setAttribute("aria-hidden", open ? "false" : "true");
  }
}

function lxChatPatchUser(el, m){
  const u = lxChatEnsureUser(el);
  const sig = String(m.text == null ? "" : m.text) + "\u001f" + (m.at == null ? "" : String(m.at));
  if (u.sig === sig) return;
  u.sig = sig;
  el.innerHTML = lxChatUserHtml(m);
}

function lxChatToggleFold(btn){
  if (!btn || !btn.closest) return;
  const box = btn.closest(".lx-fold");
  if (!box) return;
  const open = !box.classList.contains("is-open");
  box.classList.toggle("is-open", open);
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  const body = box.querySelector(":scope > .lx-fold-body") || box.querySelector(".lx-fold-body");
  if (body) body.setAttribute("aria-hidden", open ? "false" : "true");
  const key = btn.getAttribute("data-lx-fold");
  if (key) LX_CHAT_UI.folds[key] = open;
}

let lxChatDelegated = false;
function lxChatBindDelegates(){
  if (lxChatDelegated || typeof document === "undefined" || !document.addEventListener) return;
  lxChatDelegated = true;
  document.addEventListener("click", function(ev){
    const t = ev.target;
    const btn = t && t.closest ? t.closest("[data-lx-fold]") : null;
    if (!btn) return;
    if (!btn.closest(".chatlog")) return;
    lxChatToggleFold(btn);
  });
  try {
    if (typeof onMotionCalmChange === "function") onMotionCalmChange(function(){
      // An in-flight glide/trail must stop immediately when calm is enabled.
      document.querySelectorAll(".lx-caret-trail").forEach(n => n.remove());
    });
    if (typeof window !== "undefined" && window.addEventListener){
      window.addEventListener("resize", function(){
        document.querySelectorAll(".chatlog").forEach(function(log){
          if (!log._lxState) return;
          lxChatUpdateJump(log, !log._lxState.stick || log._lxState.jumping);
        });
      });
    }
  } catch(e){}
}

function lxChatJumpSettle(log, api){
  if (log._lxState === api && log._lxState.jumping){
    log._lxState.jumping = false;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight <= 48;
    log._lxState.stick = near;
    lxChatUpdateJump(log, near);
  }
}

function lxChatEnsureJump(log){
  if (log._lxJump && log._lxJump.isConnected) return log._lxJump;
  const dock = log.closest ? log.closest("#dock") : null;
  const parent = dock || log.parentElement;
  if (!parent || !document.createElement) return null;
  const zh = lxChatZh();
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "lx-chat-jump";
  btn.setAttribute("aria-label", zh ? "跳到最新消息" : "Jump to latest message");
  btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 3v10M4 9l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg><span>' +
    (zh ? "跳到最新" : "Jump to latest") + "</span>";
  btn.onclick = function(){
    const api = log._lxState || {};
    api.stick = true;
    api.jumping = true;
    try {
      if (typeof log.scrollTo === "function")
        log.scrollTo({top: log.scrollHeight, behavior: motionCalm() ? "auto" : "smooth"});
      else log.scrollTop = log.scrollHeight;
    } catch(e){ log.scrollTop = log.scrollHeight; }
    lxChatUpdateJump(log, true);
    setTimeout(function(){ lxChatJumpSettle(log, api); }, 460);
  };
  parent.appendChild(btn);
  log._lxJump = btn;
  return btn;
}

function lxChatUpdateJump(log, forceHide){
  const btn = lxChatEnsureJump(log);
  if (!btn) return;
  let show = false;
  if (!forceHide && log.clientHeight > 0){
    const st = log._lxState || {};
    show = !st.stick;
  }
  if (!show){
    btn.classList.remove("on");
    btn.setAttribute("tabindex", "-1");
    btn.setAttribute("aria-hidden", "true");
    return;
  }
  const dock = log.closest ? log.closest("#dock") : null;
  if (dock){
    const lr = log.getBoundingClientRect();
    const left = lr.left + lr.width / 2;
    const bottom = Math.max(12, (window.innerHeight || 0) - lr.bottom + 10);
    btn.style.left = Math.round(left) + "px";
    btn.style.bottom = Math.round(bottom) + "px";
    btn.style.top = "auto";
  }
  btn.classList.add("on");
  btn.removeAttribute("tabindex");
  btn.removeAttribute("aria-hidden");
}

function lxChatBindLog(log){
  if (log._lxBound) return;
  log._lxBound = true;
  log.addEventListener("scroll", function(){
    const st = log._lxState;
    if (!st) return;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight <= 48;
    if (st.jumping){
      if (!near) return;
      st.jumping = false;
    }
    st.stick = near;
    lxChatUpdateJump(log, near);
  }, {passive: true});
  log.addEventListener("animationend", function(ev){
    const t = ev.target;
    if (t && t.classList && t.classList.contains("lx-msg-enter")) t.classList.remove("lx-msg-enter");
  });
}

function lxChatSyncLogs(){
  lxChatBindDelegates();
  if (typeof document === "undefined" || !document.querySelectorAll) return;
  const logs = document.querySelectorAll(".chatlog");
  for (let li = 0; li < logs.length; li++){
    const log = logs[li];
    lxChatBindLog(log);
    const prev = log._lxState || {mounted: false, msgs: [], keys: [], stick: true};
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight <= 48;
    const msgs = typeof CHAT !== "undefined" ? CHAT : [];
    const rows = [];
    for (let i = 0; i < msgs.length; i++){
      const m = msgs[i];
      const key = (m.role === "user" ? "u:" : "a:") + i;
      rows.push({key, m, i});
    }
    const samePrefix = prev.msgs.length > 0
      ? prev.msgs.every((m, i) => msgs[i] === m) : true;
    const grew = msgs.length > prev.msgs.length;
    const newTurn = !!prev.mounted && samePrefix && grew;
    const switched = !!prev.mounted && prev.msgs.length > 0 && msgs[0] !== prev.msgs[0];
    const localSend = rows.some(r => LX_CHAT_UI.entryKeys[r.key] !== undefined);

    const byKey = Object.create(null);
    for (let c = 0; c < log.children.length; c++){
      const n = log.children[c];
      if (n.dataset && n.dataset.msgKey) byKey[n.dataset.msgKey] = n;
    }
    const keep = Object.create(null);
    const ordered = [];
    for (let i = 0; i < rows.length; i++){
      const r = rows[i];
      let el = byKey[r.key];
      const fresh = !el;
      if (!el){
        el = document.createElement("article");
        el.dataset.msgKey = r.key;
        if (prev.mounted && LX_CHAT_UI.entryKeys[r.key] !== undefined) el.classList.add("lx-msg-enter");
        delete LX_CHAT_UI.entryKeys[r.key];
      }
      if (r.m.role === "user") lxChatPatchUser(el, r.m);
      else lxChatPatchAssistant(el, r.m, r.i);
      keep[r.key] = true;
      ordered.push(el);
      if (fresh && el.parentElement !== log) { /* inserted below */ }
    }
    // Remove rows that left the conversation.
    for (let c = log.children.length - 1; c >= 0; c--){
      const n = log.children[c];
      const k = n.dataset && n.dataset.msgKey;
      if (!k || !keep[k]) n.remove();
    }
    // Insert/move only when the order actually differs, so existing nodes
    // (and any focused button inside them) stay where they are.
    for (let i = 0; i < ordered.length; i++){
      const want = ordered[i], have = log.children[i];
      if (have !== want) log.insertBefore(want, have || null);
    }

    const wasEmpty = prev.mounted && prev.msgs.length === 0;
    const jumpInFlight = !!prev.jumping && prev.stick;
    const stick = !prev.mounted || switched || atBottom || newTurn || localSend || wasEmpty ||
      jumpInFlight;
    const nextState = {mounted: true, msgs: msgs.slice(), keys: rows.map(r => r.key),
      stick, jumping: jumpInFlight};
    log._lxState = nextState;
    if (stick){
      log.scrollTop = log.scrollHeight;
      lxChatUpdateJump(log, true);
    } else {
      lxChatUpdateJump(log, false);
    }
    // The composer's edge ring is a state indicator, not decoration: it is
    // present exactly while this conversation has a pending turn.
    const pending = msgs.some(m => m && m.pending);
    document.querySelectorAll(".chatbar").forEach(c => c.classList.toggle("is-streaming", pending));
    const input = document.getElementById("dmsg");
    if (log.setAttribute) log.setAttribute("aria-busy", pending ? "true" : "false");
    if (input && input.setAttribute) input.setAttribute("aria-busy", pending ? "true" : "false");
  }
}

// Pure helper kept for deterministic tests: the rendered log must put a user
// message in a bubble and an assistant reply outside any boxed card.
function lxChatLogHtml(){
  const rows = [];
  const msgs = typeof CHAT !== "undefined" ? CHAT : [];
  for (let i = 0; i < msgs.length; i++){
    const m = msgs[i];
    if (m.role === "user")
      rows.push('<article class="lx-msg lx-msg-user" data-msg-key="u:' + i + '">' + lxChatUserHtml(m) + "</article>");
    else {
      const model = lxChatActivityModel(m);
      rows.push('<article class="lx-msg lx-msg-assistant" data-msg-key="a:' + i + '">' +
        lxChatTopHtml(m) + lxChatActivityHtml(m, i, model) +
        lxChatReplyHtml(m) + lxChatAfterHtml(m) + "</article>");
    }
  }
  return rows.join("");
}

try { lxChatBindDelegates(); } catch(e){}
