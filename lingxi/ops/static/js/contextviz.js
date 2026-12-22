// lingxi dashboard — Mockup D Observability Hero (Live Routing Flow, Context Breakdown, Trend).
// Classic <script>, shared global scope (no build step, no modules).
// Honest observability: never fabricates window percentages, breaks sparklines on null,
// distinguishes Estimated (chars) vs Counted (provider tokens), pauses motion when hidden.

let _cvMode = "treemap"; // "treemap" | "grid400"
try {
  if (typeof localStorage !== "undefined" && localStorage.getItem("lxContextVizMode") === "grid400") {
    _cvMode = "grid400";
  }
} catch (e) { /* storage unavailable */ }

function _cvZh(){
  return typeof langZh === "function" && langZh();
}

function _cvEsc(v){
  return typeof esc === "function" ? esc(v) : String(v == null ? "" : v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function _cvNum(n){
  const x = Number(n);
  if (!Number.isFinite(x)) return "—";
  if (x >= 1e6) return (x / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (x >= 1e3) return (x / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(x));
}

function setContextVizMode(mode){
  _cvMode = mode === "grid400" ? "grid400" : "treemap";
  try { localStorage.setItem("lxContextVizMode", _cvMode); } catch (e) { /* ignore */ }
  contextVizRefresh();
}

// Bruls/Huizing/van Wijk-style proportional horizontal/vertical slice treemap layout.
function lxSquarify(items, w, h){
  const clean = items.filter(it => it.value > 0).sort((a, b) => b.value - a.value);
  const total = clean.reduce((s, it) => s + it.value, 0);
  if (!total || w <= 0 || h <= 0) return [];
  const out = [];
  let x = 0, y = 0, rw = w, rh = h, rem = total;
  for (let i = 0; i < clean.length; i++){
    const it = clean[i];
    const frac = it.value / rem;
    if (rw >= rh){
      const bw = i === clean.length - 1 ? rw : rw * frac;
      out.push({key: it.key, label: it.label, value: it.value, cls: it.cls, x, y, w: bw, h: rh});
      x += bw; rw -= bw;
    } else {
      const bh = i === clean.length - 1 ? rh : rh * frac;
      out.push({key: it.key, label: it.label, value: it.value, cls: it.cls, x, y, w: rw, h: bh});
      y += bh; rh -= bh;
    }
    rem -= it.value;
  }
  return out;
}

// Allocate exactly 400 cells (50x8) proportionally across non-empty layers using largest remainder.
function lxAllocate400(items){
  const clean = items.filter(it => it.value > 0);
  const total = clean.reduce((s, it) => s + it.value, 0);
  if (!total) return [];
  const raw = clean.map(it => {
    const exact = (it.value / total) * 400;
    return {key: it.key, label: it.label, cls: it.cls, count: Math.floor(exact), frac: exact - Math.floor(exact)};
  });
  let used = raw.reduce((s, r) => s + r.count, 0);
  const byFrac = raw.slice().sort((a, b) => b.frac - a.frac);
  for (let i = 0; used < 400 && i < byFrac.length; i++, used++){
    byFrac[i].count += 1;
  }
  const cells = [];
  raw.forEach(r => {
    for (let i = 0; i < r.count; i++) cells.push({key: r.key, label: r.label, cls: r.cls});
  });
  return cells;
}

function _cvCurrentState(){
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  const llms = (rf && Array.isArray(rf.llms)) ? rf.llms : [];
  const lastLl = llms.length ? llms[llms.length - 1] : null;
  const inflightCtx = (rf && rf.inFlight && rf.inFlight.context) ? rf.inFlight.context : null;
  let layers = (lastLl && lastLl.context_layers) || (inflightCtx && inflightCtx.layers) || null;
  let chars = (lastLl && lastLl.context_chars != null) ? lastLl.context_chars
    : (inflightCtx && inflightCtx.chars != null ? inflightCtx.chars : null);
  let countedIn = (lastLl && lastLl.in != null) ? lastLl.in : null;

  // Fall back to latest observability turn's LLM step if RUNFLOW is idle with no turn yet.
  if (!layers && !countedIn && typeof OBS !== "undefined" && OBS && OBS.data && Array.isArray(OBS.data.turns)){
    for (let i = 0; i < OBS.data.turns.length; i++){
      const steps = OBS.data.turns[i].steps || [];
      for (let j = steps.length - 1; j >= 0; j--){
        const s = steps[j];
        if (s.kind === "llm"){
          if (s.in != null && s.in > 0) countedIn = s.in;
          if (s.context && s.context.layers) layers = s.context.layers;
          if (s.context && s.context.chars != null) chars = s.context.chars;
          break;
        }
      }
      if (layers || countedIn != null) break;
    }
  }
  return {rf, llms, lastLl, layers, chars, countedIn};
}

function lxHeroFlowInner(){
  const zh = _cvZh();
  const {rf, llms, lastLl} = _cvCurrentState();
  const active = !!(rf && rf.active);
  const stage = rf ? (rf.stage || (active ? "llm" : (rf.ended ? "done" : "idle"))) : "idle";
  const gw = (rf && rf.gateway) || "dashboard";
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const lastTool = tools.length ? tools[tools.length - 1] : null;
  const gate = rf && rf.gate ? rf.gate : null;
  const model = (rf && rf.model) || (typeof D !== "undefined" && D && D.settings && D.settings.model) || "—";
  const runId = rf && rf.run_id ? rf.run_id.slice(0, 10) : "";
  const gwName = zh && gw === "dashboard" ? "仪表盘" : gw;
  const gateWord = d => zh ? ({retrieve: "检索", skip: "跳过"}[d] || d || "?") : (d || "?");
  const statusLabel = active
    ? (zh ? "实时" : "Live") + (runId ? ` · ${runId}` : "")
    : (rf && rf.error ? (zh ? "出错" : "Error") : (zh ? "空闲" : "Idle"));

  const llmMeta = llms.length
    ? `${zh ? "模型" : "LLM"} #${llms.length}${lastLl && lastLl.ttft_ms != null ? ` · TTFT ${lastLl.ttft_ms}ms` : (lastLl && lastLl.duration_ms != null ? ` · ${lastLl.duration_ms}ms` : "")}`
    : (active && rf.inFlight && rf.inFlight.kind === "llm" ? `${zh ? "模型" : "LLM"} #${rf.inFlight.iteration || 1}…` : (zh ? "空闲" : "Idle"));
  const toolMeta = tools.length
    ? `${tools.length} · ${(lastTool && lastTool.tool) || "tool"}${lastTool && lastTool.duration_ms != null ? ` · ${lastTool.duration_ms}ms` : ""}`
    : (active && rf.inFlight && rf.inFlight.kind === "tool" ? `${rf.inFlight.tool || "tool"}…` : (zh ? "无工具调用" : "No tools"));
  const memMeta = gate ? (zh ? `闸门：${gateWord(gate.decision)}` : `gate: ${gate.decision || "?"}`) : (zh ? "闸门空闲" : "Gate idle");

  const errCls = rf && rf.error ? " lx-hf-err" : "";
  const linkCls = active ? " live" : "";

  const gatewaySmall = "";
  const memorySmall = "";
  const providerSmall = rf && rf.latency_ms != null ? (rf.latency_ms / 1000).toFixed(1) + "s" : "";

  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "实时运行链路" : "Live Routing Flow"}</div>
      <span class="lx-insp-pill${active ? " live" : ""}">${active ? '<span class="lx-dot-live"></span>' : ""}${_cvEsc(statusLabel)}</span>
    </div>
    <div class="lx-hf-stage${errCls}">
      <div class="lx-hf-nodes">
        <div class="lx-hf-node${active && (stage === "gateway" || stage === "gate") ? " hot" : ""}">
          <span class="lx-hf-k">${zh ? "网关" : "Gateway"}</span>
          <b>${_cvEsc(gwName)}</b>
          ${gatewaySmall}
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node lx-hf-node-wide${active && (stage === "llm" || stage === "tool") ? " hot" : ""}">
          <span class="lx-hf-k">${zh ? "主循环" : "Loop"}</span>
          <b>${_cvEsc(llmMeta)}</b>
          <small>${_cvEsc(toolMeta)}</small>
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node${active && stage === "gate" ? " hot" : ""}">
          <span class="lx-hf-k">${zh ? "记忆" : "Memory"}</span>
          <b>${_cvEsc(memMeta)}</b>
          ${memorySmall}
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node${stage === "done" ? " hot" : ""}">
          <span class="lx-hf-k">${zh ? "供应商" : "Provider"}</span>
          <b>${_cvEsc(model)}</b>
          ${providerSmall ? `<small>${_cvEsc(providerSmall)}</small>` : ""}
        </div>
      </div>
    </div>
  `;
}

function lxContextCardInner(){
  const zh = _cvZh();
  const {layers, chars, countedIn} = _cvCurrentState();
  const badge = countedIn != null
    ? (zh ? `已计数 · ${_cvNum(countedIn)} Token` : `Counted · ${_cvNum(countedIn)} tok`)
    : (chars != null ? (zh ? `估算 · ${_cvNum(chars)} 字符` : `Estimated · ${_cvNum(chars)} chars`) : (zh ? "暂无上下文" : "No context yet"));

  const defs = zh
    ? [
        {key: "system",  label: "系统",     cls: "lx-seg-sys"},
        {key: "tools",   label: "工具",     cls: "lx-seg-tools"},
        {key: "memory",  label: "记忆",     cls: "lx-seg-mem"},
        {key: "results", label: "结果", cls: "lx-seg-res"},
        {key: "chat",    label: "对话",     cls: "lx-seg-chat"},
      ]
    : [
        {key: "system",  label: "system",  cls: "lx-seg-sys"},
        {key: "tools",   label: "tools",   cls: "lx-seg-tools"},
        {key: "memory",  label: "memory",  cls: "lx-seg-mem"},
        {key: "results", label: "results", cls: "lx-seg-res"},
        {key: "chat",    label: "chat",    cls: "lx-seg-chat"},
      ];
  const items = layers
    ? defs.map(d => ({...d, value: Math.max(0, Number(layers[d.key] || 0))})).filter(d => d.value > 0)
    : [];

  let body = "";
  if (!items.length){
    body = `<div class="lx-cv-empty">${zh ? "暂无上下文数据" : "No context data yet"}</div>`;
  } else if (_cvMode === "grid400"){
    const cells = lxAllocate400(items);
    const rects = cells.map((c, idx) => {
      const col = idx % 50, row = Math.floor(idx / 50);
      return `<rect class="${c.cls}" x="${col * 8 + 1}" y="${row * 10 + 1}" width="6" height="8" rx="1"><title>${_cvEsc(c.label)}</title></rect>`;
    }).join("");
    body = `<svg class="lx-grid400-svg" viewBox="0 0 400 80" role="img" aria-label="${zh ? "400 格上下文窗口分布" : "400-cell context breakdown"}">${rects}</svg>`;
  } else {
    const rects = lxSquarify(items, 400, 88);
    const total = items.reduce((s, it) => s + it.value, 0);
    const svgRects = rects.map(r => {
      const pct = Math.round((r.value / total) * 100);
      return `<g>
        <rect class="lx-tm-rect ${r.cls}" x="${(r.x + 1).toFixed(1)}" y="${(r.y + 1).toFixed(1)}" width="${Math.max(2, r.w - 2).toFixed(1)}" height="${Math.max(2, r.h - 2).toFixed(1)}" rx="3">
          <title>${zh ? `${_cvEsc(r.label)}：${_cvNum(r.value)} 字符（占已计量分层的 ${pct}%）` : `${_cvEsc(r.label)}: ${_cvNum(r.value)} chars (${pct}% of measured layers)`}</title>
        </rect>
      </g>`;
    }).join("");
    body = `<svg class="lx-treemap-svg" viewBox="0 0 400 88" role="img" aria-label="${zh ? "上下文窗口瓦片图" : "Squarified context treemap"}">${svgRects}</svg>`;
  }

  const legend = items.length
    ? `<div class="lx-cv-legend">${items.map(it => `<span class="lx-cv-leg-item"><i class="lx-cv-sw ${it.cls}"></i>${_cvEsc(it.label)} <code>${_cvNum(it.value)}</code></span>`).join("")}</div>`
    : "";

  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "上下文窗口分布" : "Context Breakdown"}</div>
      <div class="lx-cv-actions">
        <span class="lx-insp-pill">${_cvEsc(badge)}</span>
        <div class="lx-seg-toggle" role="group" aria-label="${zh ? "上下文视图模式" : "Context view mode"}">
          <button type="button" class="${_cvMode === "treemap" ? "on" : ""}" aria-pressed="${_cvMode === "treemap" ? "true" : "false"}" onclick="setContextVizMode('treemap')">${zh ? "瓦片" : "Tiles"}</button>
          <button type="button" class="${_cvMode === "grid400" ? "on" : ""}" aria-pressed="${_cvMode === "grid400" ? "true" : "false"}" onclick="setContextVizMode('grid400')">${zh ? "400 格" : "400-cell"}</button>
        </div>
      </div>
    </div>
    ${body}
    ${legend}
  `;
}

function lxTrendCardInner(){
  const zh = _cvZh();
  const {rf, llms} = _cvCurrentState();
  let series = llms.map(l => l.in);
  let unit = zh ? "Token" : "tok";
  let sourceLabel = zh ? "本次运行的调用序列" : "Current run calls";
  if (!series.length && typeof OBS !== "undefined" && OBS && OBS.data && Array.isArray(OBS.data.turns)){
    series = OBS.data.turns.slice(0, 12).reverse().map(t => (t.tokens_in > 0 ? t.tokens_in : null));
    sourceLabel = zh ? "近期轮次的输入 Token" : "Recent turns input tokens";
  }
  const known = series.map((v, i) => ({v, i})).filter(x => x.v != null && Number.isFinite(x.v));
  const trimmed = (rf && Array.isArray(rf.trimmed)) ? rf.trimmed : [];
  const trimSaved = trimmed.reduce((s, r) => s + Math.max(0, (r.before_chars || 0) - (r.after_chars || 0)), 0);
  const reasonWord = r => zh ? ({shrink_seen: "裁剪已见结果", shrink_read: "裁剪已读结果", trim: "裁剪"}[r] || r) : r;
  const reasons = trimmed.map(r => reasonWord(r.reason)).filter((v, i, a) => a.indexOf(v) === i);
  const trimNote = trimSaved > 0
    ? (zh
        ? `已裁剪 ${_cvNum(trimSaved)} 字符（${reasons.join("、")}）`
        : `-${_cvNum(trimSaved)} chars trimmed (${reasons.join(", ")})`)
    : "";

  let chart = `<div class="lx-cv-empty">${zh ? "尚无已上报的输入 Token 计数。" : "No reported input token counts yet."}</div>`;
  if (known.length){
    const w = 360, h = 88, pad = 8;
    const maxV = Math.max(1, ...known.map(x => x.v));
    const xAt = i => series.length === 1 ? w / 2 : pad + (i * (w - pad * 2)) / (series.length - 1);
    const yAt = v => h - pad - (Math.max(0, v) / maxV) * (h - pad * 2);
    const segs = [];
    let cur = [];
    known.forEach((pt, idx) => {
      if (idx > 0 && known[idx - 1].i + 1 !== pt.i){ segs.push(cur); cur = []; }
      cur.push(pt);
    });
    if (cur.length) segs.push(cur);
    const polylines = segs.filter(s => s.length > 1)
      .map(s => `<polyline class="lx-trend-line" points="${s.map(p => `${xAt(p.i).toFixed(1)},${yAt(p.v).toFixed(1)}`).join(" ")}"/>`).join("");
    const dots = known.map(p => `<circle class="lx-trend-dot" cx="${xAt(p.i).toFixed(1)}" cy="${yAt(p.v).toFixed(1)}" r="2.8"><title>${_cvNum(p.v)} ${unit}</title></circle>`).join("");
    chart = `<svg class="lx-trend-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${_cvEsc(sourceLabel)}">
      <line class="lx-trend-grid" x1="0" y1="${pad}" x2="${w}" y2="${pad}"/>
      <line class="lx-trend-grid" x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}"/>
      <line class="lx-trend-grid" x1="0" y1="${h - pad}" x2="${w}" y2="${h - pad}"/>
      ${polylines}${dots}
    </svg>`;
  }

  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "跨请求上下文趋势" : "Context Trend"}</div>
      <span class="lx-insp-pill">${_cvEsc(sourceLabel)}</span>
    </div>
    ${chart}
    <div class="lx-cv-foot">
      <span>${known.length ? (zh ? `峰值：${_cvNum(Math.max(...known.map(x => x.v)))} ${unit}` : `Peak: ${_cvNum(Math.max(...known.map(x => x.v)))} ${unit}`) : "—"}</span>
      ${trimNote ? `<span>${_cvEsc(trimNote)}</span>` : ""}
    </div>
  `;
}

function lxObservabilityHero(){
  const zh = _cvZh();
  return `<section class="lx-obs-hero" id="lx-context-viz" aria-label="${zh ? "实时运行链路与上下文可观测性" : "Live routing and context observability"}">
    <div class="lx-hero-card" id="lx-hero-flow">${lxHeroFlowInner()}</div>
    <div class="lx-ctx-split">
      <div class="lx-hero-card" id="lx-hero-ctx">${lxContextCardInner()}</div>
      <div class="lx-hero-card" id="lx-hero-trend">${lxTrendCardInner()}</div>
    </div>
  </section>`;
}

function contextVizRefresh(){
  if (typeof document === "undefined" || document.hidden) return;
  // Patch only when the rendered state changed. Rebuilding these cards on
  // every streamed token restarted the live connector animation and destroyed
  // the focus/hover of the Tiles toggle while a turn was running.
  const put = (id, html) => {
    const el = document.getElementById(id);
    if (!el || el._cvHtml === html) return;
    el.innerHTML = html;
    el._cvHtml = html;
  };
  put("lx-hero-flow", lxHeroFlowInner());
  put("lx-hero-ctx", lxContextCardInner());
  put("lx-hero-trend", lxTrendCardInner());
}
