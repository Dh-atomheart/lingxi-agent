// lingxi dashboard — Interactive, data-driven Architecture Diagram + live stage animation.
// Classic <script>, shared global scope (no build step, no modules).

function _archZh(){
  return typeof langZh === "function" && langZh();
}

function archSVG(d){
  const zh = _archZh();
  const s = (d && d.stats) || {gate_skips: 0, gate_retrieves: 0, trace_files: 0, tool_calls: 0, turns: 0};
  const skillsN = (d && Array.isArray(d.skills)) ? d.skills.length : 0;
  const factsN = (d && Array.isArray(d.facts)) ? d.facts.length : 0;
  const epiN = (d && Array.isArray(d.episodes)) ? d.episodes.length : 0;
  const toolCatalogN = (d && d.tools && Array.isArray(d.tools.catalog)) ? d.tools.catalog.length : 0;
  const every = (d && d.consolidate_every) || 5;
  const pending = (d && d.chat_pending) || 0;
  const sessionsN = (d && Array.isArray(d.sessions)) ? d.sessions.length : 0;

  const nodeCard = (x, y, w, h, title, sub, badge, onclickExpr, cls = "", nid = "") => `
    <g class="node lx-an ${cls}" ${nid ? `data-node="${nid}"` : ""} ${onclickExpr ? `onclick="${onclickExpr}"` : ""}>
      <rect class="bx lx-an-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="11"/>
      <rect class="lx-an-bar" x="${x}" y="${y}" width="4" height="${h}" rx="2"/>
      <text class="nt lx-an-title" x="${x + 16}" y="${y + 24}">${title}</text>
      ${badge ? `<text class="lx-an-badge" x="${x + w - 12}" y="${y + 23}" text-anchor="end">${badge}</text>` : ""}
      ${sub ? `<text class="ns lx-an-sub" x="${x + 16}" y="${y + 44}">${sub}</text>` : ""}
    </g>`;

  const groupLbl = (x, y, text) => `<text class="grp lx-an-grp" x="${x}" y="${y}">${text}</text>`;
  const edge = (pathD, cls = "", eid = "") =>
    `<path class="flow lx-ae ${cls}" ${eid ? `data-edge="${eid}"` : ""} d="${pathD}" marker-end="url(#lx-arr)"/>`;
  const edgeLbl = (x, y, text, anchor = "start") =>
    `<text class="fl lx-ae-lbl" x="${x}" y="${y}" text-anchor="${anchor}">${text}</text>`;

  const gateTotal = (s.gate_skips || 0) + (s.gate_retrieves || 0);
  const gateSub = `${s.gate_skips || 0} ${zh ? "跳过" : "skip"} · ${s.gate_retrieves || 0} ${zh ? "检索" : "retrieve"}`;
  const consolPct = Math.min(100, Math.round((pending / Math.max(1, every * 2)) * 100));

  return `
  <div class="lx-arch-shell">
    <div class="lx-arch-toolbar">
      <div class="lx-arch-legend">
        <span class="lx-arch-leg"><i class="lx-arch-dot lx-arch-dot-live"></i>${zh ? "实时事件流" : "Live event pulse"}</span>
        <span class="lx-arch-leg"><i class="lx-arch-dot lx-arch-dot-mem"></i>${zh ? "按需记忆检索" : "Gated memory path"}</span>
        <span class="lx-arch-leg"><i class="lx-arch-dot lx-arch-dot-ops"></i>${zh ? "可观测与评测闭环" : "Ops &amp; Evals feedback"}</span>
      </div>
      <div class="lx-arch-tools">
        <span class="arch-status"></span>
        ${typeof uiButton === "function"
          ? uiButton(zh ? "工作流图" : "Graph workflows", {level: "secondary", size: "sm", onclick: "archOpenNode('graph','graph')"})
          : `<button type="button" class="btn btn-secondary btn-sm" onclick="archOpenNode('graph','graph')">Graph workflows</button>`}
        ${typeof uiButton === "function"
          ? uiButton(zh ? "演示运行链路" : "Simulate flow", {level: "secondary", size: "sm", onclick: "archPreviewPulse()"})
          : `<button type="button" class="btn btn-secondary btn-sm" onclick="archPreviewPulse()">Simulate flow</button>`}
      </div>
    </div>
    <div class="lx-arch-canvas">
      <svg viewBox="0 0 1060 616" class="arch lx-arch-svg" role="img" aria-label="${zh ? "灵犀系统动态架构图" : "Lingxi live architecture diagram"}">
        <defs>
          <marker id="lx-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M0 1.2 L9 5 L0 8.8 z" class="head"/>
          </marker>
        </defs>

        <!-- HARNESS CONTAINER -->
        <rect class="container lx-an-zone" x="14" y="24" width="690" height="576" rx="16"/>
        ${groupLbl(28, 46, zh ? "运行时 —— 本地执行 · 单轮即时装配" : "HARNESS — runs locally · ephemeral turn runtime")}

        <!-- TOP EXECUTION PIPELINE: Gateway -> Working Memory -> Loop -> Reply -->
        ${nodeCard(32, 78, 134, 62, zh ? "网关" : "Gateway", zh ? "桌面端 · 命令行 · 语音" : "desktop · cli · voice", `${sessionsN}`, "archOpenNode('gateway','gateway')", "lx-an-primary", "gateway")}
        ${edge("M166 109 L196 109", "", "e-gw-wm")}
        ${nodeCard(198, 78, 150, 62, zh ? "工作记忆" : "Working memory", zh ? "每轮动态装配" : "assembled per turn", "", "archOpenNode('memory','memory/overview')", "", "wm")}

        <!-- LOOP GROUP -->
        <rect class="loopbox lx-an-loop" x="374" y="64" width="182" height="176" rx="14"/>
        ${groupLbl(388, 82, zh ? "主循环" : "LOOP")}
        ${nodeCard(388, 92, 154, 58, zh ? "模型推理" : "LLM agent", zh ? "规划与思考" : "reason & plan", `${s.turns || 0}`, "archOpenNode('loop','loop')", "lx-an-accent", "llm")}
        ${nodeCard(388, 168, 154, 58, zh ? "工具调用" : "Tools", zh ? "执行动作" : "act & invoke", `${toolCatalogN || s.tool_calls || 0}`, "archOpenNode('tools','tools')", "", "tools")}
        ${edge("M452 150 L452 166", "lx-ae-loop", "")}
        ${edge("M478 168 L478 152", "lx-ae-loop", "")}
        ${edgeLbl(486, 162, zh ? "执行" : "act")}
        ${edge("M348 109 L374 109", "", "e-wm-loop")}

        <!-- REPLY -->
        ${edge("M556 112 L578 112", "", "")}
        ${nodeCard(580, 82, 108, 60, zh ? "最终回复" : "Reply", zh ? "流式返回" : "back to you", "", "archOpenNode('turns','loop')", "", "reply")}

        <!-- Reply returns through the same Gateway -->
        <path class="flow lx-ae lx-ae-return" data-edge="e-reply-gw" d="M634 82 C634 52 622 46 588 46 L132 46 C104 46 99 54 99 78" marker-end="url(#lx-arr)"/>
        ${edgeLbl(366, 40, zh ? "经原渠道返回" : "reply out same gateway", "middle")}

        <!-- Reply saved for consolidation -->
        <path class="flow lx-ae dash" data-edge="e-reply-save" d="M666 142 C680 160 680 210 680 546 L466 546" marker-end="url(#lx-arr)"/>
        ${edgeLbl(674, 290, zh ? "归档" : "save", "end")}

        <!-- RETRIEVAL GATE (HERO DECISION) -->
        <g class="gate node lx-an-gate" data-node="gate" onclick="archOpenNode('memory','memory/overview')">
          <path class="lx-gate-diamond" d="M273 226 L360 274 L273 322 L186 274 Z"/>
          <text class="nt lx-an-title" x="273" y="269" text-anchor="middle">${zh ? "检索闸门" : "Retrieval gate"}</text>
          <text class="ns lx-an-sub" x="273" y="288" text-anchor="middle">${esc(gateSub)}</text>
          ${gateTotal ? `<text class="lx-an-badge" x="273" y="305" text-anchor="middle">${zh ? `命中率 ${Math.round((s.gate_retrieves || 0) / gateTotal * 100)}%` : `${Math.round((s.gate_retrieves || 0) / gateTotal * 100)}% hit`}</text>` : ""}
        </g>
        ${edge("M273 226 L273 142", "dash", "e-gate-wm")}
        ${edgeLbl(282, 188, zh ? "仅在需要时注入" : "only if needed")}

        <!-- MEMORY THREE PILLARS -->
        <rect class="memgroup lx-an-memzone" x="32" y="366" width="626" height="122" rx="14"/>
        ${groupLbl(46, 388, zh ? "记忆 —— 三大支柱" : "MEMORY — three pillars")}
        ${edge("M138 404 L244 310", "dash", "e-gate-proc")}
        ${edge("M342 404 L278 322", "dash", "e-gate-sem")}
        ${edge("M548 404 L302 310", "dash", "e-gate-epi")}
        ${nodeCard(48, 404, 186, 68, zh ? "程序记忆" : "Procedural", zh ? "SKILL.md · 行动指南" : "SKILL.md · how to act", `${skillsN}`, "archOpenNode('memory','memory/skills')", "", "procedural")}
        ${nodeCard(250, 404, 188, 68, zh ? "语义记忆 · FTS5" : "Semantic · FTS5", zh ? "长期稳定事实" : "durable facts", `${factsN}`, "archOpenNode('memory','memory/semantic')", "", "semantic")}
        ${nodeCard(454, 404, 188, 68, zh ? "情景记忆" : "Episodic", zh ? "按日摘要沉淀" : "dated summaries", `${epiN}`, "archOpenNode('memory','memory/episodic')", "", "episodic")}

        <!-- CONSOLIDATION -->
        ${nodeCard(48, 514, 416, 64, zh ? `记忆整理 · 每 ${every} 轮` : `Consolidation · every ${every}`, `${pending}/${every * 2} ${zh ? "待整理" : "queued"} · ${consolPct}%`, `${pending}`, "archOpenNode('memory','memory/consolidation')", "", "consolidation")}
        ${edge("M344 514 L344 474", "", "e-consol-sem")}
        ${edgeLbl(354, 498, zh ? "提炼写入" : "distill")}

        <!-- LLM OPS PANEL -->
        <rect class="container ops lx-an-opszone" x="726" y="24" width="318" height="414" rx="16"/>
        ${groupLbl(744, 50, zh ? "模型运维 —— 观测 · 评判 · 发布" : "LLM OPS — watch, judge, ship")}
        ${edgeLbl(744, 68, zh ? "观测每轮运行 · 持续迭代系统" : "observes each run · improves the agent", "start")}
        <path class="flow lx-ae" data-edge="e-reply-trace" d="M688 112 C710 112 720 112 744 112" marker-end="url(#lx-arr)"/>
        ${nodeCard(744, 86, 282, 62, zh ? "追踪" : "Trace", zh ? `${s.trace_files || 0} 个文件 · 始终开启` : `${s.trace_files || 0} file(s) · always on`, `${s.trace_files || 0}`, "archOpenNode('turns','observability/turns')", "", "trace")}
        <path class="flow lx-ae" data-edge="e-trace-observe" d="M885 148 L885 166" marker-end="url(#lx-arr)"/>
        ${nodeCard(744, 168, 282, 62, zh ? "可观测性" : "Observability", archObserveTabs(), "", "location.hash='observability'", "lx-an-primary", "observe")}
        <path class="flow lx-ae" data-edge="e-observe-evals" d="M885 230 L885 248" marker-end="url(#lx-arr)"/>
        ${nodeCard(744, 250, 282, 62, zh ? "评测" : "Evals", archEvalsLine(d), "", "location.hash='evals'", "", "evals")}
        <path class="flow lx-ae" data-edge="e-evals-release" d="M885 312 L885 330" marker-end="url(#lx-arr)"/>
        ${nodeCard(744, 332, 282, 62, zh ? "发布迭代" : "Release", zh ? "新提示词 · 新模型 · 新配置" : "new prompt · model · config", "", "location.hash='evals/release'", "", "release")}
        <path class="flow lx-ae dash" data-edge="e-release-loop" d="M744 363 L602 363 C578 363 568 352 568 328 L568 216 C568 202 562 196 556 196" marker-end="url(#lx-arr)"/>
        ${edgeLbl(578, 290, zh ? "新提示词 · 新模型" : "prompt · model", "start")}
      </svg>
    </div>
  </div>`;
}

function archObserveTabs(){
  const zh = _archZh();
  return [["turns", zh ? "轮次" : "Turns"], ["tools", zh ? "工具" : "Tools"],
          ["memory", zh ? "记忆" : "Memory"], ["spend", zh ? "花费" : "Spend"]].map(([k, label]) =>
    `<tspan class="nlink" data-tab="${k}" onclick="archGo(event,'observability/${k}')">${label}</tspan>`).join(" · ");
}

function archOpenNode(section, fallbackHash){
  if (typeof openObsModal === "function"){
    openObsModal(section, fallbackHash);
    return;
  }
  if (fallbackHash) location.hash = fallbackHash;
}

function archGo(e, view){
  e.stopPropagation();
  if (typeof view === "string" && view.startsWith("observability/") && typeof openObsModal === "function"){
    openObsModal(view.slice("observability/".length), view);
    return;
  }
  location.hash = view;
}

function archEvalsLine(d){
  const zh = _archZh();
  const r = d && d.eval_report;
  const yt = typeof OBS !== "undefined" && OBS.data && ((OBS.data.evals || {}).your_turns || {})["7d"];
  if (typeof OBS !== "undefined" && !OBS.data && !OBS.loading && typeof deferBg === "function") deferBg(loadObservability);
  const word = v => zh
    ? esc({pass:"通过", fail:"失败", skipped:"跳过", missing:"缺失"}[String(v)] || String(v))
    : esc(String(v));
  if (yt && yt.turns_scored){
    if (!zh){
      const gate = r ? `det ${esc(String(r.deterministic))} · judge ${esc(String(r.judge))}` : "run make gate";
      return `your turns ${yt.turns_passed}/${yt.turns_scored} · ${gate}`;
    }
    const gate = r ? `确定性评测 ${word(r.deterministic)} · 模型评判 ${word(r.judge)}` : "运行 make gate";
    return `你的轮次 ${yt.turns_passed}/${yt.turns_scored} · ${gate}`;
  }
  if (!zh){
    return r ? `release gate: det ${esc(String(r.deterministic))} · judge ${esc(String(r.judge))}` : "release gate: run make gate";
  }
  return r ? `发布闸门：确定性评测 ${word(r.deterministic)} · 模型评判 ${word(r.judge)}` : "发布闸门：运行 make gate";
}

// Stage map used ONLY by the explicit demo preview (archPreviewPulse). Live
// highlighting reads RUNFLOW.phase directly through archSyncLive() below.
const STAGE = {
  turn_start:    {nodes:["gateway","wm"],             edges:["e-gw-wm"],                                   label:"message in"},
  gate:          {nodes:["gate"],                     edges:["e-gate-wm"],                                 label:"retrieval gate"},
  llm:           {nodes:["llm"],                      edges:["e-wm-loop"],                                 label:"agent reasons"},
  tool:          {nodes:["tools"],                    edges:[],                                            label:"tool runs"},
  turn_end:      {nodes:["reply","trace","observe"],  edges:["e-reply-gw","e-reply-trace","e-reply-save"], label:"reply & trace"},
  consolidation: {nodes:["consolidation","semantic"], edges:["e-consol-sem"],                              label:"consolidating memory"},
};
let evCursor = null;
var _previewing = false;
let _archPreviewIdx = 0, _archPreviewTimer = null;
const _archHotTimers = new Set();
const _ARCH_PREVIEW_STEPS = [
  {type: "turn_start"},
  {type: "gate", decision: "retrieve"},
  {type: "llm"},
  {type: "tool"},
  {type: "turn_end"},
  {type: "consolidation"},
];

function _archEsc(value){
  return typeof esc === "function" ? esc(value) : String(value == null ? "" : value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

// Safe accessor: diagram tests and pages without runflow.js still load.
function _archRunflow(){
  try {
    return (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  } catch (e) { return null; }
}

function _archCalm(){
  try {
    if (typeof motionCalm === "function" && motionCalm()) return true;
  } catch (e) { /* default to motion */ }
  return false;
}

function _archHidden(){
  try {
    return typeof document !== "undefined" && document && document.hidden === true;
  } catch (e) { return false; }
}

function archIsPreviewing(){ return !!_previewing; }

function hot(sel, cls, ms){
  document.querySelectorAll(sel).forEach(el => {
    el.classList.add(cls);
    if (_archCalm()) return;
    const tid = setTimeout(()=>el.classList.remove(cls), ms);
    _archHotTimers.add(tid);
  });
}

function animateStage(ev){
  if (typeof GRAPH_KINDS !== "undefined" && GRAPH_KINDS.has(ev.type)) return animateGraphStage(ev);
  const spec = STAGE[ev.type];
  if (!spec || !document.querySelector(".arch")) return;
  const zh = _archZh();
  const labels = zh ? {
    turn_start: "收到消息", gate: "检索闸门", llm: "智能体推理", tool: "工具执行",
    turn_end: "回复并写入追踪", consolidation: "整理记忆",
  } : {};
  const label = zh ? (labels[ev.type] || spec.label) : spec.label;
  document.querySelectorAll(".arch-status").forEach(st => {
    const html = `<span class="live-dot"></span>${_archEsc(label)}`;
    if (st._archHtml !== html){ st.innerHTML = html; st._archHtml = html; }
  });
  spec.nodes.forEach(n => hot(`[data-node="${n}"]`, "hot", 1000));
  spec.edges.forEach(e => hot(`[data-edge="${e}"]`, "live", 1000));
  if (ev.type === "gate" && ev.decision === "retrieve"){
    ["procedural","semantic","episodic"].forEach(n => hot(`[data-node="${n}"]`, "hot", 1000));
    ["e-gate-proc","e-gate-sem","e-gate-epi"].forEach(e => hot(`[data-edge="${e}"]`, "live", 1000));
  }
}

function _archClearHotTimers(){
  _archHotTimers.forEach(tid => { try { clearTimeout(tid); } catch (e) { /* ignore */ } });
  _archHotTimers.clear();
}

function _archClearClasses(){
  if (typeof document === "undefined" || !document || !document.querySelectorAll) return;
  document.querySelectorAll(".arch .hot, .arch .live, .arch .done, .arch .lx-ae-err").forEach(el => {
    el.classList.remove("hot", "live", "done", "lx-ae-err");
  });
  document.querySelectorAll(".arch-svg, svg.arch").forEach(svg => {
    svg.classList.remove("is-replaying", "is-error", "is-done", "is-previewing");
  });
}

function _archSetStatus(html){
  if (typeof document === "undefined" || !document || !document.querySelectorAll) return;
  document.querySelectorAll(".arch-status").forEach(st => {
    if (st._archHtml !== html){ st.innerHTML = html; st._archHtml = html; }
  });
}

// Stop the explicitly labelled preview: clears its timer and visuals. Never
// touches RUNFLOW.
function cancelArchPreview(){
  if (_archPreviewTimer != null){ try { clearTimeout(_archPreviewTimer); } catch (e) { /* ignore */ } }
  _archPreviewTimer = null;
  _previewing = false;
  _archPreviewIdx = 0;
  _archClearHotTimers();
  _archClearClasses();
  _archSetStatus("");
  _archLastSyncKey = "";
  _archIdleKey = "";
  _archIdleActive = false;
}

function archPreviewPulse(){
  if (typeof document === "undefined" || !document || _archHidden()) return;
  const rf = _archRunflow();
  // Real live work always wins over the demo; never interrupt it or write RUNFLOW.
  if (rf && rf.active){ cancelArchPreview(); return; }
  if (_previewing) return;
  if (typeof document.querySelector !== "function" || !document.querySelector(".arch")) return;
  _previewing = true;
  _archPreviewIdx = 0;
  _archLastSyncKey = "";
  _archIdleKey = "";
  _archIdleActive = false;
  const svg = document.querySelector(".arch");
  if (svg && svg.classList) svg.classList.add("is-previewing");
  if (_archCalm()){
    // Reduced motion: step through synchronously with no timers, then settle.
    _ARCH_PREVIEW_STEPS.forEach(step => {
      const spec = STAGE[step.type];
      if (!spec) return;
      const zh = _archZh();
      const labels = zh ? {turn_start:"收到消息", gate:"检索闸门", llm:"智能体推理", tool:"工具执行", turn_end:"回复并写入追踪", consolidation:"整理记忆"} : {};
      const label = zh ? (labels[step.type] || spec.label) : spec.label;
      _archSetStatus(_archEsc(label));
      spec.nodes.forEach(n => document.querySelectorAll(`[data-node="${n}"]`).forEach(el => el.classList.add("hot")));
      spec.edges.forEach(e => document.querySelectorAll(`[data-edge="${e}"]`).forEach(el => el.classList.add("live")));
    });
    _archClearClasses();
    _archSetStatus("");
    _previewing = false;
    _archPreviewIdx = 0;
    return;
  }
  playNext();
}

function playNext(){
  if (!_previewing || _archHidden()){ cancelArchPreview(); return; }
  const rf = _archRunflow();
  if (rf && rf.active){ cancelArchPreview(); archSyncLive(); return; }
  if (_archPreviewIdx >= _ARCH_PREVIEW_STEPS.length){
    _previewing = false;
    _archPreviewTimer = null;
    _archPreviewIdx = 0;
    _archClearClasses();
    _archSetStatus("");
    _archLastSyncKey = "";
    return;
  }
  const step = _ARCH_PREVIEW_STEPS[_archPreviewIdx++];
  animateStage(Object.assign({}, step));
  _archPreviewTimer = setTimeout(playNext, 620);
}

// ---- Live highlighting mapped directly from RUNFLOW.phase -----------------
// No replay queue, no serial 620ms cadence: each RUNFLOW change is reflected as
// the current phase (or quiet when idle/done). Read-only observer of RUNFLOW.
let _archLastSyncKey = "";
let _archIdleKey = "";
let _archIdleActive = false;

function _archPhaseOf(rf){
  if (!rf) return "idle";
  if (typeof rf.phase === "string" && rf.phase) return rf.phase;
  if (rf.active) return rf.stage === "tool" ? "acting" : (rf.stage === "llm" ? "reasoning" : "awaiting");
  return rf.error ? "error" : (rf.ended ? "done" : "idle");
}

function _archApplyPhase(phase, rf, zh){
  _archClearClasses();
  const svg = document.querySelector(".arch");
  const hot = (n, cls) => document.querySelectorAll(`[data-node="${n}"]`).forEach(el => el.classList.add(cls || "hot"));
  const liveEdge = e => document.querySelectorAll(`[data-edge="${e}"]`).forEach(el => el.classList.add("live"));
  const replaying = phase === "replaying";
  const err = phase === "error";
  if (svg && svg.classList){
    if (replaying) svg.classList.add("is-replaying");
    if (err) svg.classList.add("is-error");
    if (phase === "done") svg.classList.add("is-done");
  }
  let label = "";
  if (phase === "submitting"){
    label = zh ? "正在提交" : "Submitting";
    hot("gateway");
  } else if (phase === "awaiting"){
    label = zh ? "已受理，等待首个事件" : "Awaiting first event";
    hot("gateway"); liveEdge("e-gw-wm");
  } else if (phase === "reasoning"){
    const n = rf && rf.inFlight && rf.inFlight.iteration != null ? rf.inFlight.iteration : 1;
    label = zh ? `模型推理 · 第 ${n} 次` : `Reasoning · call #${n}`;
    hot("llm"); liveEdge("e-wm-loop");
  } else if (phase === "streaming"){
    label = zh ? "流式生成中" : "Streaming reply";
    hot("reply"); liveEdge("e-reply-gw");
  } else if (phase === "acting"){
    const name = (rf && rf.inFlight && rf.inFlight.tool) || "tool";
    label = zh ? `执行工具 · ${name}` : `Running tool · ${name}`;
    hot("tools");
  } else if (replaying){
    label = zh ? "同步历史记录中" : "Syncing history";
  } else if (phase === "done"){
    const ms = rf && rf.latency_ms != null && isFinite(Number(rf.latency_ms)) ? Number(rf.latency_ms) : null;
    const lat = ms != null ? (ms / 1000).toFixed(1) + "s" : "";
    label = zh ? (lat ? `已完成 · ${lat}` : "已完成") : (lat ? `Done · ${lat}` : "Done");
  } else if (err){
    const stopped = rf && (rf.errorKind === "stopped" || rf.stopped === true || rf.error === "stopped");
    label = stopped ? (zh ? "已停止" : "Stopped") : (zh ? "出错" : "Error");
    if (rf && rf.inFlight && rf.inFlight.kind === "tool") hot("tools", "lx-ae-err");
    else hot("gateway", "lx-ae-err");
  }
  const running = phase === "submitting" || phase === "awaiting" || phase === "reasoning"
    || phase === "streaming" || phase === "acting";
  _archSetStatus(label ? (running ? '<span class="live-dot"></span>' : "") + _archEsc(label) : "");
}

// Cheap, memoized sync from RUNFLOW.phase. Callable from pollEvents, a single
// window event from runflow.js, or a 1s tick; it never schedules its own timer.
function archSyncLive(){
  if (_archHidden()) return false;
  try {
    const rf = _archRunflow();
    if (rf && rf.active && _previewing) cancelArchPreview();
    if (_previewing) return false;
    if (!document.querySelector || !document.querySelector(".arch")) return false;
    const phase = _archPhaseOf(rf);
    if (phase === "idle" && _archIdleActive) return false;
    const inF = rf && rf.inFlight ? rf.inFlight : null;
    const zh = _archZh();
    const key = [phase, rf && rf.active ? 1 : 0, rf && rf.run_id != null ? rf.run_id : "",
      inF && inF.kind || "", inF && inF.iteration != null ? inF.iteration : "", inF && inF.tool || "",
      rf && rf.errorKind || "", rf && rf.error || "", rf && rf.replay ? 1 : 0,
      rf && rf.latency_ms != null ? rf.latency_ms : "", zh ? 1 : 0].join("|");
    if (key === _archLastSyncKey) return false;
    _archLastSyncKey = key;
    _archIdleKey = "";
    _archIdleActive = false;
    _archApplyPhase(phase, rf, zh);
    return true;
  } catch (e) { return false; }
}

// /api/events is a static sync for turns from other entry points (CLI, voice,
// Telegram) when this tab is idle. It never queues an animation or sets a timer.
function archSyncIdleEvents(events){
  if (!Array.isArray(events) || !events.length) return false;
  if (_archHidden() || _previewing) return false;
  const rf = _archRunflow();
  if (rf && (rf.active || rf.replay || rf.ended || (rf.phase && rf.phase !== "idle"))) return false;
  let ev = null;
  for (let i = events.length - 1; i >= 0; i--){
    const e = events[i];
    if (e && (e.type === "turn_end" || e.type === "consolidation") && STAGE[e.type]){ ev = e; break; }
  }
  if (!ev || !document.querySelector || !document.querySelector(".arch")) return false;
  const zh = _archZh();
    const key = [ev.type, ev.decision || "", ev.ts || "", ev.turn_id || "", zh ? 1 : 0].join("|");
    if (key === _archIdleKey) return false;
    _archIdleKey = key;
    _archIdleActive = true;
    _archLastSyncKey = "";
  _archClearClasses();
  const spec = STAGE[ev.type];
  spec.nodes.forEach(n => document.querySelectorAll(`[data-node="${n}"]`).forEach(el => el.classList.add("done")));
  spec.edges.forEach(e => document.querySelectorAll(`[data-edge="${e}"]`).forEach(el => el.classList.add("done")));
  const labels = zh ? {turn_end: "回复并写入追踪", consolidation: "整理记忆"} : {};
  const label = zh ? (labels[ev.type] || spec.label) : spec.label;
  _archSetStatus(_archEsc(label));
  return true;
}

async function pollEvents(background = false){
  try {
    const r = await (await fetch("/api/events" + (evCursor == null ? "" : "?cursor=" + evCursor),
      background ? {headers: BG} : undefined)).json();
    if (evCursor != null && Array.isArray(r.events) && r.events.length){
      try { archSyncIdleEvents(r.events); } catch (e) { /* static sync only */ }
    }
    evCursor = r.cursor;
  } catch(e){ /* server busy */ }
  try { archSyncLive(); } catch (e) { /* phase sync is best-effort */ }
}

// runflow.js announces phase changes on this one window event; the listener
// only updates existing diagram classes/text and schedules nothing.
if (typeof window !== "undefined" && window && typeof window.addEventListener === "function"){
  try {
    window.addEventListener("lx-runflow-change", () => {
      try { archSyncLive(); } catch (e) { /* keep the page alive */ }
    });
  } catch (e) { /* listener optional */ }
}
