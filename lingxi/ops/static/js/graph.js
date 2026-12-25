// lingxi dashboard — graph workflows: the topology chart + its live animation.
// Split out: classic <script>, shared global scope. Load order: static/README.md.
//
// The chart is DATA-DRIVEN: it renders Graph.describe() served in /api/data
// (d.graph.workflows), so the picture is provably the topology the engine
// runs — the anti-drift lesson learned from archSVG's byte-freeze. Never
// hand-edit a workflow's shape here; change the workflow and this follows.
// Ids are namespaced "g-" so they can never collide with archSVG's ids.

// --- layered layout: START at the left, each node one column after its
// furthest predecessor. Small graphs only (triage is 5 nodes) — no library.
function graphLayout(wf){
  const names = ["START", ...wf.nodes.map(n => n.name), "END"];
  const layer = {START: 0};
  for (let pass = 0; pass < names.length; pass++)     // relax until stable
    wf.edges.forEach(e => {
      const src = layer[e.src] ?? 0;
      layer[e.dst] = Math.max(layer[e.dst] ?? 0, src + 1);
    });
  const cols = [];
  names.forEach(n => {
    if (layer[n] == null) layer[n] = 0;
    (cols[layer[n]] = cols[layer[n]] || []).push(n);
  });
  return {layer, cols: cols.filter(c => c && c.length)};
}

function graphSVG(wf, opts = {}){
  const zh = typeof langZh === "function" && langZh();
  const {cols} = graphLayout(wf);
  const kinds = Object.fromEntries(wf.nodes.map(n => [n.name, n.kind]));
  const W = 168, H = 52, GX = 74, GY = 22, PAD = 14;
  const height = Math.max(...cols.map(c => c.length)) * (H + GY) - GY + PAD * 2;
  const width = cols.length * (W + GX) - GX + PAD * 2;
  const pos = {};
  cols.forEach((col, ci) => col.forEach((n, ri) => {
    const colH = col.length * (H + GY) - GY;
    pos[n] = {x: PAD + ci * (W + GX), y: PAD + (height - PAD * 2 - colH) / 2 + ri * (H + GY)};
  }));
  // Ids carry the workflow name. START and END exist in EVERY workflow, so on a
  // page showing two charts an un-namespaced `g-START` lit both of them at once
  // — and hot() deliberately hits every match, so the bug looked like a feature.
  const nid = n => `g-${wf.name}-${n}`;
  // Both labels used to overclaim. "local read" was true for triage's calendar
  // peek and false for gather's scan_github (a subprocess) and scan_web (the
  // network) — what tool nodes share is that NO MODEL RUNS. And "small model"
  // was true of triage's classify and false of gather's synthesize, which uses
  // the main one; the kind alone does not know which, so do not claim.
  const SUB = zh
    ? {llm: "一次模型调用", agent: "整个主循环作为一个节点", tool: "纯代码，不调模型", fn: ""}
    : {llm: "one model call", agent: "THE loop, as a node", tool: "code, no model", fn: ""};
  const nodeBox = n => {
    const p = pos[n];
    if (n === "START" || n === "END"){
      const label = zh ? (n === "START" ? "开始" : "结束") : n;
      return `<g class="node" data-node="${nid(n)}">
        <rect class="bx" x="${p.x + W/2 - 34}" y="${p.y + H/2 - 15}" width="68" height="30" rx="15"/>
        <text class="nt" x="${p.x + W/2}" y="${p.y + H/2 + 5}" text-anchor="middle" style="font-size:var(--text-xs)">${label}</text></g>`;
    }
    const sub = SUB[kinds[n]] || "";
    return `<g class="node" data-node="${nid(n)}">
      <rect class="bx" x="${p.x}" y="${p.y}" width="${W}" height="${H}" rx="9"/>
      <text class="nt" x="${p.x + 12}" y="${p.y + 22}">${esc(n)}</text>
      ${sub ? `<text class="ns" x="${p.x + 12}" y="${p.y + 39}">${sub}</text>` : ""}</g>`;
  };
  const edgeLine = e => {
    const a = pos[e.src], b = pos[e.dst];
    const x1 = a.x + (e.src === "START" ? W/2 + 34 : W), y1 = a.y + H/2;
    const x2 = b.x + (e.dst === "END" ? W/2 - 34 : 0), y2 = b.y + H/2;
    const mx = (x1 + x2) / 2;
    return `<path class="flow${e.conditional ? " dash" : ""}" data-edge="g-${wf.name}-${e.src}-${e.dst}"
      d="M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}" marker-end="url(#garr)"/>`;
  };
  return `<div style="overflow-x:auto"><svg viewBox="0 0 ${width} ${height}" class="arch graphchart"
      style="max-width:${width}px" role="img"${zh ? ` aria-label="工作流拓扑图"` : ""}>
    <defs><marker id="garr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7"
      orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" class="head"/></marker></defs>
    ${wf.edges.map(edgeLine).join("")}
    ${["START", ...wf.nodes.map(n => n.name), "END"].map(nodeBox).join("")}
  </svg></div>`;
}

// Which workflow is running RIGHT NOW, set by graph_start and cleared by
// graph_end. The Overview panel used to read the last COMPLETED run, so during
// a gather it still showed triage — and since animateGraphStage only lights a
// chart that is on screen, nothing lit up either. One wrong chart caused both
// bugs: you saw the old shape, and you saw it stay dark.
let GRAPH_LIVE = null;
// The workflow to keep showing once a run ENDS. Without it the panel fell back
// to d.graph.runs[0] the instant graph_end fired — and that payload is only
// refreshed by the /api/data poll, so for one beat it still named the PREVIOUS
// run. Observed as: swap to gather, flick back to triage, then back to gather
// when the poll caught up. Remembering locally means the panel never shows a
// workflow older than the one it just watched.
let GRAPH_SHOWN = null;

// --- TaskTop state for workflow runs --------------------------------------
// GRAPH_TOP is the pure TaskTop state for the manual graph run; graph events
// are reduced into it, laid out by taskTopLayout, and rendered through the
// shared runGraphHtml / runTreeHtml renderers. graphRun below stays as the
// compact summary record for graphRunPanel (same fields as before).
let GRAPH_TOP = null;
let graphViewMode = "graph";
let graphFoldSettled = false;
let graphElapsedTimer = null;

let graphRun = {running: false, workflow: "", nodes: {}, order: [], waves: [], startedAt: 0, endedAt: 0,
                digest: "", draft: "", error: "", totalMs: null, ticker: null,
                legSeq: 0};

function _gtHas(name){
  return typeof globalThis !== "undefined" && typeof globalThis[name] === "function";
}
function _gtAvailable(){
  return typeof taskTopReduce === "function" && typeof taskTopLayout === "function"
    && typeof runGraphHtml === "function" && typeof taskTopInitial === "function";
}
function _gtZh(){ return typeof langZh === "function" && langZh(); }

function _gtInitial(){
  try {
    if (typeof taskTopInitial === "function") return taskTopInitial();
  } catch (e) { /* fall through */ }
  return {schema: "lingxi.tasktop/1", workflows: {}, recentRuns: [], run: null, workflowRuns: [], lastEventAt: 0, eventSeq: 0};
}

function graphResetRun(workflow){
  graphRun = {running: true, workflow: workflow || "", nodes: {}, order: [], waves: [], startedAt: Date.now(), endedAt: 0,
              digest: "", draft: "", error: "", totalMs: null, ticker: null, legSeq: 0};
  let st = _gtInitial();
  try {
    if (typeof taskTopFromDescribe === "function" && typeof D !== "undefined" && D && D.graph){
      st = taskTopFromDescribe(D.graph);
    }
  } catch (e) { st = _gtInitial(); }
  GRAPH_TOP = st;
  if (workflow){ GRAPH_LIVE = workflow; GRAPH_SHOWN = workflow; }
}

function _graphLegacyApply(ev){
  const R = graphRun;
  const k = ev.kind || ev.type;
  if (k === "graph_start"){
    if (ev.workflow) R.workflow = ev.workflow;
    R.order = ev.nodes || [];
    R.order.forEach(n => { R.nodes[n] = {status: "waiting"}; });
  } else if (k === "node_start"){
    const open = R.waves[R.waves.length - 1];
    if (open && !open.closed) open.nodes.push(ev.node);
    else R.waves.push({nodes: [ev.node], closed: false});
    const now = (typeof performance !== "undefined" && performance && typeof performance.now === "function") ? performance.now() : Date.now();
    R.nodes[ev.node] = {status: "running", startedAt: now};
  } else if (k === "node_end"){
    const w = R.waves[R.waves.length - 1];
    if (w) w.closed = true;
    R.nodes[ev.node] = {status: ev.error ? "error" : "done", ms: ev.ms,
                        keys: ev.keys || [], error: ev.error || ""};
  } else if (k === "route"){
    R.route = {target: ev.target, reason: ev.reason};
  } else if (k === "graph_end"){
    R.running = false; R.totalMs = ev.ms;
  } else if (k === "done"){
    R.running = false;
    R.digest = ev.digest || ""; R.draft = ev.draft_path || ""; R.error = ev.error || "";
  }
}

// Reduce one stream event into both the legacy summary and the pure TaskTop
// state. No DOM work and no whole-page render happens here.
function graphApplyEvent(ev){
  if (!ev || typeof ev !== "object") return null;
  const k = ev.kind || ev.type || "";
  if (!k) return null;
  const norm = Object.assign({}, ev, {kind: k});
  _graphLegacyApply(norm);
  if (_gtAvailable() && (k === "graph_start" || k === "node_start" || k === "node_end" || k === "route" || k === "graph_end")){
    try {
      const base = GRAPH_TOP || _gtInitial();
      const next = taskTopReduce(base, norm, "graph_stream");
      if (next) GRAPH_TOP = next;
    } catch (e) { /* keep the legacy summary alive if the reducer rejects an event */ }
  }
  return GRAPH_TOP;
}

// --- TaskTop-backed graph/tree card ----------------------------------------
function _graphTopHasNodes(model){
  if (!model) return false;
  if (model.run && Array.isArray(model.run.nodes) && model.run.nodes.length) return true;
  if (Array.isArray(model.workflowRuns)){
    for (let i = 0; i < model.workflowRuns.length; i++){
      const w = model.workflowRuns[i];
      if (w && Array.isArray(w.nodes) && w.nodes.length) return true;
    }
  }
  return false;
}

function _graphTopBaseModel(){
  if (_graphTopHasNodes(GRAPH_TOP)) return GRAPH_TOP;
  if (typeof taskTopFromRunFlow === "function" && typeof RUNFLOW !== "undefined" && RUNFLOW){
    try {
      const live = taskTopFromRunFlow(RUNFLOW);
      if (_graphTopHasNodes(live)) return live;
      return GRAPH_TOP || live;
    } catch (e) { /* fall back to GRAPH_TOP */ }
  }
  return GRAPH_TOP || _gtInitial();
}

function _graphTopModel(){
  const base = _graphTopBaseModel();
  if (graphFoldSettled && typeof taskTopFoldSettled === "function" && _graphTopHasNodes(base)){
    try { return taskTopFoldSettled(base); } catch (e) { return base; }
  }
  return base;
}

function _graphContainerWidth(){
  try {
    if (typeof document !== "undefined" && document && typeof document.getElementById === "function"){
      const host = document.getElementById("lx-graph-top");
      const w = host && (host.clientWidth || (host.getBoundingClientRect && host.getBoundingClientRect().width));
      if (w && isFinite(w) && w > 0) return Math.max(300, Math.round(w));
    }
  } catch (e) { /* fall through to default */ }
  return 640;
}

function _graphTopRender(model, view, width){
  const v = view === "tree" ? "tree" : "graph";
  const w = width || 640;
  const zh = _gtZh();
  try {
    if (v === "tree" && typeof runTreeHtml === "function") return runTreeHtml(model, {width: w});
    if (v === "graph" && typeof runGraphHtml === "function") return runGraphHtml(model, {width: w});
  } catch (e) { /* fall through to empty */ }
  return `<div class="lx-tg lx-tg-empty lx-tg-fallback" role="status">${zh ? "任务拓扑暂不可用" : "Task topology unavailable"}</div>`;
}

function _graphElapsedText(){
  const start = graphRun.startedAt || 0;
  const end = graphRun.endedAt || 0;
  if (!start) return "";
  const ms = Math.max(0, (end || Date.now()) - start);
  return (ms / 1000).toFixed(1) + "s";
}

function _graphPatchElapsed(){
  const text = _graphElapsedText();
  try {
    if (typeof document !== "undefined" && document && typeof document.querySelectorAll === "function"){
      document.querySelectorAll(".lx-graph-elapsed, .lx-tt-elapsed").forEach(el => {
        if (el && el.textContent !== text) el.textContent = text;
      });
    }
  } catch (e) { /* text only */ }
}

function graphTickElapsed(){
  graphElapsedTimer = null;
  graphRun.ticker = null;
  if (!graphRun.running || typeof document === "undefined" || !document || document.hidden){
    return;
  }
  _graphPatchElapsed();
  graphStartElapsed();
}

function graphStartElapsed(){
  if (graphElapsedTimer != null) return;
  if (typeof setTimeout !== "function") return;
  if (!graphRun.running) return;
  if (typeof document !== "undefined" && document && document.hidden) return;
  graphElapsedTimer = setTimeout(graphTickElapsed, 1000);
  graphRun.ticker = graphElapsedTimer;
}

function graphStopElapsed(){
  if (graphElapsedTimer != null){
    try { clearTimeout(graphElapsedTimer); } catch (e) { /* ignore */ }
  }
  graphElapsedTimer = null;
  graphRun.ticker = null;
}

function graphTopCard(){
  const zh = _gtZh();
  const model = _graphTopModel();
  const view = graphViewMode === "tree" ? "tree" : "graph";
  const width = _graphContainerWidth();
  const inner = _graphTopRender(model, view, width);
  const onG = view === "graph", onT = view === "tree";
  return `<section class="lx-graph-top" id="lx-graph-top" data-graph-view="${view}" aria-label="${zh ? "实时任务拓扑" : "Live task topology"}">
    <div class="lx-gt-toolbar">
      <div class="lx-tg-controls" role="group" aria-label="${zh ? "图与树切换" : "Graph and tree view"}">
        <button type="button" class="lx-tg-viewbtn${onG ? " is-active" : ""}" data-lx-tg-view="graph" aria-pressed="${onG ? "true" : "false"}" onclick="graphSetView('graph')">${zh ? "图" : "Graph"}</button>
        <button type="button" class="lx-tg-viewbtn${onT ? " is-active" : ""}" data-lx-tg-view="tree" aria-pressed="${onT ? "true" : "false"}" onclick="graphSetView('tree')">${zh ? "树" : "Tree"}</button>
      </div>
      <button type="button" class="lx-gt-foldbtn${graphFoldSettled ? " is-active" : ""}" data-graph-fold aria-pressed="${graphFoldSettled ? "true" : "false"}" onclick="graphToggleFold()">${zh ? "折叠已结算" : "Fold settled"}</button>
      <span class="lx-graph-elapsed lx-tt-elapsed" data-graph-elapsed aria-live="off">${graphRun.running ? _graphElapsedText() : ""}</span>
    </div>
    <div class="lx-graph-top-body" id="lx-graph-top-body" data-lx-tg-view="${view}">${inner}</div>
  </section>`;
}

// Patch the TaskTop card in place (keyed graph nodes are preserved by
// taskTopPatch). Falls back to a string render when tasktop.js is absent.
function graphRefreshTop(force){
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
  const host = document.getElementById("lx-graph-top");
  const body = document.getElementById("lx-graph-top-body");
  if (!host || !body) return false;
  const view = graphViewMode === "tree" ? "tree" : "graph";
  host.setAttribute("data-graph-view", view);
  if (typeof host.querySelectorAll === "function"){
    host.querySelectorAll("[data-lx-tg-view]").forEach(btn => {
      const on = btn.getAttribute("data-lx-tg-view") === view;
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      if (btn.classList) btn.classList.toggle("is-active", on);
    });
    const foldBtn = host.querySelector("[data-graph-fold]");
    if (foldBtn){
      foldBtn.setAttribute("aria-pressed", graphFoldSettled ? "true" : "false");
      if (foldBtn.classList) foldBtn.classList.toggle("is-active", graphFoldSettled);
    }
  }
  const model = _graphTopModel();
  const width = _graphContainerWidth();
  let changed = false;
  try {
    if (typeof taskTopPatch === "function"){
      changed = taskTopPatch(body, model, {view: view, width: width}) || false;
      if (force && !changed){ body.innerHTML = _graphTopRender(model, view, width); changed = true; }
    } else {
      body.innerHTML = _graphTopRender(model, view, width);
      changed = true;
    }
  } catch (e) {
    try { body.innerHTML = _graphTopRender(model, view, width); changed = true; } catch (e2) { /* ignore */ }
  }
  _graphPatchElapsed();
  return changed;
}

function graphSetView(view){
  const next = view === "tree" ? "tree" : "graph";
  if (graphViewMode === next) return graphViewMode;
  graphViewMode = next;
  graphRefreshTop(true);
  return graphViewMode;
}

function graphToggleFold(){
  graphFoldSettled = !graphFoldSettled;
  graphRefreshTop(true);
  return graphFoldSettled;
}

function graphFoldContent(force){
  graphFoldSettled = force === undefined ? !graphFoldSettled : !!force;
  graphRefreshTop(true);
  return graphFoldSettled;
}

// --- manual run: /api/graph/stream, reduced event by event ----------------
async function runGraph(workflow){
  if (graphRun.running) return;
  graphResetRun(workflow);
  graphStartElapsed();
  _graphPatchElapsed();
  if (typeof render === "function") render();
  graphRefreshTop(true);
  try {
    const res = await fetch("/api/graph/stream", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({workflow}),
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;){
      const {value, done} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream: true});
      const parts = buf.split("\n\n");
      buf = parts.pop();
      for (const p of parts){
        const line = p.trim();
        if (!line.startsWith("data:")) continue;
        try { graphApplyEvent(JSON.parse(line.slice(5))); } catch (e) { /* partial frame */ }
        graphRefreshTop();
        _graphPatchRunPanel();
      }
    }
  } catch (e){
    graphRun.error = String(e);
  } finally {
    graphRun.running = false;
    graphRun.endedAt = graphRun.endedAt || Date.now();
    graphStopElapsed();
    graphRefreshTop();
    _graphPatchRunPanel();
  }
}

function graphLive(name){
  if (GRAPH_LIVE === name) return;
  if (name) GRAPH_SHOWN = name;
  GRAPH_LIVE = name;
  // Only patch the TaskTop card; never rebuild the whole page from a graph event.
  graphRefreshTop();
}

// Old entry point kept for callers that still forward live graph events:
// route them through the same pure reducer and patch the TaskTop card.
const GRAPH_KINDS = new Set(["graph_start", "node_start", "node_end", "route", "graph_end"]);
function animateGraphStage(ev){
  if (!ev || typeof ev !== "object") return;
  const kind = ev.kind || ev.type;
  if (!GRAPH_KINDS.has(kind)) return;
  graphApplyEvent(Object.assign({}, ev, {kind: kind}));
  graphRefreshTop();
}

function graphCol(name){
  const zh = typeof langZh === "function" && langZh();
  const n = graphRun.nodes[name] || {status: "waiting"};
  if (n.status === "waiting")
    return `<div class="cmp-col" style="opacity:.5"><div class="cmp-h"><b>${esc(name)}</b></div>
      <div class="meta">${zh ? "排队中" : "queued"}</div></div>`;
  if (n.status === "running"){
    const el = ((performance.now() - n.startedAt) / 1000).toFixed(1);
    return `<div class="cmp-col"><div class="cmp-h"><b>${esc(name)}</b></div>
      <div class="meta"><span class="live-dot"></span>${zh ? `${el} 秒` : `${el}s`}</div></div>`;
  }
  if (n.status === "error")
    return `<div class="cmp-col err"><div class="cmp-h"><b>${esc(name)}</b></div>
      <div class="meta">${esc(n.error)}</div></div>`;
  const wave = graphRun.waves.find(w => w.nodes.includes(name));
  const peers = (wave ? wave.nodes : [name]).map(x => (graphRun.nodes[x] || {}).ms || 0);
  const slowest = Math.max(...peers, 1);
  const pct = Math.round((n.ms || 0) / slowest * 100);
  const waited = slowest - (n.ms || 0);
  return `<div class="cmp-col"><div class="cmp-h"><b>${esc(name)}</b>
      ${uiBadge(`${n.ms}ms`, "value")}</div>
    <div class="wavebar"><i class="lx-wavefill" style="width:${pct}%"></i></div>
    <div class="meta">${waited > 20 && peers.length > 1
      ? (zh ? `在同步屏障等了 ${(waited/1000).toFixed(1)} 秒` : `waited ${(waited/1000).toFixed(1)}s at the barrier`)
      : (peers.length > 1 ? (zh ? "决定了这一波的节奏" : "set the pace for this wave") : "")}</div>
    <div class="meta">${(n.keys || []).map(k => uiBadge(esc(k), "value")).join(" ")}</div>
  </div>`;
}

function _graphRunPanelInner(){
  const zh = typeof langZh === "function" && langZh();
  const R = graphRun;
  const btn = uiButton(R.running ? (zh ? "运行中…" : "running…") : (zh ? "运行汇总" : "Run gather"),
    {level: "primary", onclick: "runGraph('gather')", attrs: R.running ? "disabled" : ""});
  const title = zh
    ? `<h2>运行它 —— 看这一波并行 <span class="meta" style="font-weight:400">
    上图展示的是形状；下面这些卡片展示它正在发生</span></h2>`
    : `<h2>Run it — watch the wave <span class="meta" style="font-weight:400">
    the chart shows the shape; these cards show it happening</span></h2>`;
  let h = `${btn}
    <span class="meta" style="margin-left:var(--space-2)">${zh
      ? `同时抓取 GitHub、网页、你的日历和记忆。只提出建议：摘要会放进发件箱。`
      : `fetches GitHub, the web, your calendar and your
    memory — together. Proposes only: the digest lands in the outbox.`}</span>`;
  if (R.error) h += `<div class="meta lx-graph-error" style="margin-top:var(--space-2)">${esc(R.error)}</div>`;
  R.waves.forEach((w, i) => {
    const done = w.nodes.filter(n => (R.nodes[n] || {}).ms != null);
    const slowest = done.length ? Math.max(...done.map(n => R.nodes[n].ms)) : 0;
    const sum = done.reduce((a, n) => a + R.nodes[n].ms, 0);
    h += `<div class="meta" style="margin:var(--space-3) 0 calc(var(--spacing) * 1.5)">${zh
      ? `第 ${i + 1} 波 · ${w.nodes.length} 个节点${slowest ? ` · ${(slowest/1000).toFixed(1)} 秒`
          + (w.nodes.length > 1 ? `（串行执行需要 ${(sum/1000).toFixed(1)} 秒）` : "") : ""}`
      : `wave ${i + 1} · ${w.nodes.length}
      node${w.nodes.length > 1 ? "s" : ""}${slowest ? ` · ${(slowest/1000).toFixed(1)}s`
      + (w.nodes.length > 1 ? ` (in sequence it would be ${(sum/1000).toFixed(1)}s)` : "") : ""}`}</div>
      <div class="cmp-grid">${w.nodes.map(graphCol).join("")}</div>`;
  });
  if (R.totalMs) h += zh
    ? `<div class="meta" style="margin-top:var(--space-3)">耗时 ${(R.totalMs/1000).toFixed(1)} 秒${R.draft ? ` · 已保存到 <code>${esc(R.draft)}</code>` : ""}</div>`
    : `<div class="meta" style="margin-top:var(--space-3)">finished in
    ${(R.totalMs/1000).toFixed(1)}s${R.draft ? ` · saved to <code>${esc(R.draft)}</code>` : ""}</div>`;
  if (R.digest) h += `<div style="margin-top:var(--space-2)">${uiCard(renderMarkdown(R.digest))}</div>`;
  return title + uiCard(h);
}

function graphRunPanel(){
  return `<section id="lx-graph-runpanel" class="lx-graph-runpanel">${_graphRunPanelInner()}</section>`;
}

function _graphPatchRunPanel(){
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
  const el = document.getElementById("lx-graph-runpanel");
  if (!el || typeof el.querySelector !== "function") return false;
  const html = _graphRunPanelInner();
  if (el._graphRunHtml === html) return false;
  el.innerHTML = html;
  el._graphRunHtml = html;
  return true;
}

// --- the compact Overview panel: the harness auto-decides, this reflects it.
function graphPanel(d){
  const zh = typeof langZh === "function" && langZh();
  const g = d.graph || {enabled: false, workflows: [], runs: [], stats: {quick: 0, full: 0}};
  const showing = GRAPH_LIVE || GRAPH_SHOWN || ((g.runs || [])[0] || {}).workflow;
  const last = (g.runs || [])[0];
  const wf = (g.workflows || []).find(w => w && w.name === showing)
             || (g.workflows || [])[0];
  const tot = g.stats.quick + g.stats.full;
  const split = splitFigures(zh ? "快速通道" : "Quick", g.stats.quick, zh ? "完整主循环" : "Full", g.stats.full,
      zh ? `共 ${tot} 个工作流轮次` : `of ${tot} graph turns`)
    + `<div class="meta" style="margin:calc(var(--spacing) * 1.5) 0 var(--space-2)">${!tot
      ? (zh ? "还没有工作流轮次 —— 接下来每条消息都会先经过这里" : "no graph turns yet — every message will route here once it's on")
      : (zh ? `${g.stats.quick} 次由小模型单独作答 —— 主循环根本没有启动` : `${g.stats.quick} answered by the small model alone — the loop never woke`)}</div>`;
  if (!g.enabled && !last)
    return uiCard(`<div class="meta">${zh
      ? `每条消息的工作流入口现在是 <b>关闭</b> —— 每一轮对话都走上面那个经典主循环。
      到 ${uiLink("行为", "#settings")} 打开 <b>工作流</b>，就能让每条消息先经过分诊。
      你自己启动的工作流（比如 <code>make gather</code>）不需要这个开关 ——
      ${uiLink("在这里查看", "#graph")}。`
      : `The per-message graph door is <b>off</b> — every chat turn
      runs the classic loop above. Switch on <b>graph workflows</b> in
      ${uiLink("Behaviour", "#settings")} to triage each message first.
      Workflows you run yourself, like <code>make gather</code>, do not need the flag —
      ${uiLink("see them here", "#graph")}.`}</div>`);
  const when = GRAPH_LIVE
    ? (zh ? `<span class="live-dot"></span><b>${esc(GRAPH_LIVE)}</b> 正在运行` : `<span class="live-dot"></span><b>${esc(GRAPH_LIVE)}</b> running now`)
    : last
    ? (zh
        ? `上次运行：<b>${esc(last.workflow || "")}</b>${last.ms ? ` · ${(last.ms/1000).toFixed(1)}s` : ""}${
            last.steps ? ` · ${last.steps} 个节点` : ""}`
        : `last run: <b>${esc(last.workflow || "")}</b>${last.ms ? ` · ${(last.ms/1000).toFixed(1)}s` : ""}${
            last.steps ? ` · ${last.steps} nodes` : ""}`)
    : (zh ? "实时 —— 有轮次流经时节点会亮起" : "live — nodes light up as a turn flows through");
  const liveModel = _graphTopBaseModel();
  const hasTop = _graphTopHasNodes(liveModel);
  let body = g.enabled ? split : "";
  body += (hasTop && (g.enabled || GRAPH_LIVE || graphRun.running))
    ? graphTopCard()
    : (wf ? graphSVG(wf) : "");
  body += `<div class="meta" style="margin-top:var(--space-2)">${when} · ${uiLink(zh ? "查看完整过程" : "Open the full story", "#graph")}</div>`;
  return uiCard(body);
}

// Visibility / motion hygiene: the elapsed text timer runs only while a graph
// run is active and the tab is visible; hiding the tab stops it immediately.
if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
  try {
    document.addEventListener("visibilitychange", function(){
      if (!graphRun.running){ graphStopElapsed(); return; }
      if (document.hidden){ graphStopElapsed(); return; }
      graphStartElapsed();
      _graphPatchElapsed();
      graphRefreshTop();
    });
  } catch (e) { /* listener optional */ }
}
if (typeof window !== "undefined" && window && typeof window.addEventListener === "function"){
  try {
    window.addEventListener("lx-tasktop-change", function(){ graphRefreshTop(); });
  } catch (e) { /* listener optional */ }
}
