// lingxi dashboard — Observability Hero (Live Routing Flow, Context Breakdown, Trend).
// Classic <script>, shared global scope (no build step, no modules).
// Honest observability: never fabricates window percentages, breaks trend lines on
// null, and keeps three separate claims: characters estimated per layer, provider
// reported input tokens, and counted token accounting only when the data is tokens.

let _cvMode = "treemap"; // "treemap" | "grid400"
try {
  if (typeof localStorage !== "undefined" && localStorage.getItem("lxContextVizMode") === "grid400") {
    _cvMode = "grid400";
  }
} catch (e) { /* storage unavailable */ }

let _cvFocusKey = "";
let _cvLastRefreshSig = null;

function _cvZh(){
  return typeof langZh === "function" && langZh();
}

function _cvEsc(v){
  return typeof esc === "function" ? esc(v) : String(v == null ? "" : v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function _cvFinite(v){
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== ""){
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function _cvNum(n){
  const x = _cvFinite(n);
  if (x == null) return "—";
  const a = Math.abs(x);
  if (a >= 1e6) return (x / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (a >= 1e3) return (x / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(x));
}

// Exact integer with thousands separators, deterministic in Node and browsers.
function _cvInt(n){
  const x = _cvFinite(n);
  if (x == null) return "—";
  const neg = x < 0;
  const s = String(Math.round(Math.abs(x))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return neg ? "-" + s : s;
}

function _cvRaw(n){
  const x = _cvFinite(n);
  return x == null ? "—" : String(Math.round(x));
}

function _cvPctText(pct){
  if (!Number.isFinite(pct) || pct <= 0) return "0%";
  if (pct < 0.1) return "<0.1%";
  if (pct >= 10) return Math.round(pct) + "%";
  return Math.round(pct * 10) / 10 + "%";
}

function _cvDefs(zh){
  return zh
    ? [
        {key: "system",  label: "系统", cls: "lx-seg-sys"},
        {key: "tools",   label: "工具", cls: "lx-seg-tools"},
        {key: "memory",  label: "记忆", cls: "lx-seg-mem"},
        {key: "results", label: "结果", cls: "lx-seg-res"},
        {key: "chat",    label: "对话", cls: "lx-seg-chat"},
      ]
    : [
        {key: "system",  label: "system", cls: "lx-seg-sys"},
        {key: "tools",   label: "tools",  cls: "lx-seg-tools"},
        {key: "memory",  label: "memory", cls: "lx-seg-mem"},
        {key: "results", label: "results", cls: "lx-seg-res"},
        {key: "chat",    label: "chat",   cls: "lx-seg-chat"},
      ];
}

// ---- Treemap: Bruls, Huizing & van Wijk squarified layout -----------------
// Geometry may be readability-lifted so tiny layers stay visible; labels and
// every share/legend/detail still report the raw values.
function _lxWorst(row, side){
  let sum = 0, rMax = 0, rMin = Infinity;
  for (let i = 0; i < row.length; i++){
    const a = row[i];
    sum += a;
    if (a > rMax) rMax = a;
    if (a < rMin) rMin = a;
  }
  if (!(sum > 0) || !(side > 0) || !(rMin > 0)) return Infinity;
  const s2 = side * side, sum2 = sum * sum;
  return Math.max((s2 * rMax) / sum2, sum2 / (s2 * rMin));
}

function _lxLayout(areas, rx, ry, rw, rh){
  const n = areas.length;
  const out = new Array(n);
  let x = rx, y = ry, w = rw, h = rh;
  let i = 0;
  while (i < n){
    const side = Math.min(w, h);
    if (!(side > 0)) break;
    let end = i + 1;
    let rowSum = areas[i];
    let best = _lxWorst([areas[i]], side);
    while (end < n){
      const cand = areas.slice(i, end + 1);
      const wc = _lxWorst(cand, side);
      if (wc <= best){ best = wc; end++; rowSum += areas[end - 1]; }
      else break;
    }
    if (!(rowSum > 0)) break;
    if (w >= h){
      const strip = (rowSum / (w * h)) * w;
      let oy = y;
      for (let k = i; k < end; k++){
        const ah = (areas[k] / rowSum) * h;
        out[k] = {x: x, y: oy, w: strip, h: ah};
        oy += ah;
      }
      x += strip; w -= strip;
    } else {
      const strip = (rowSum / (w * h)) * h;
      let ox = x;
      for (let k = i; k < end; k++){
        const aw = (areas[k] / rowSum) * w;
        out[k] = {x: ox, y: y, w: aw, h: strip};
        ox += aw;
      }
      y += strip; h -= strip;
    }
    i = end;
  }
  for (let k = 0; k < n; k++){
    if (!out[k]) out[k] = {x: x, y: y, w: 0, h: 0};
  }
  return out;
}

function lxSquarify(items, rect, opts){
  if (typeof rect === "number"){
    rect = {x: 0, y: 0, w: rect, h: typeof opts === "number" ? opts : 0};
    opts = null;
  }
  opts = (opts && typeof opts === "object") ? opts : {};
  rect = rect || {};
  const rx = _cvFinite(rect.x) || 0;
  const ry = _cvFinite(rect.y) || 0;
  const W = _cvFinite(rect.w) || 0;
  const H = _cvFinite(rect.h) || 0;
  if (!(W > 0) || !(H > 0) || !Array.isArray(items) || !items.length) return [];
  const clean = [];
  items.forEach((it, idx) => {
    if (!it || typeof it !== "object") return;
    const v = _cvFinite(it.value);
    if (v != null && v > 0) clean.push({it: it, value: v, idx: idx});
  });
  if (!clean.length) return [];
  clean.sort((a, b) => (b.value - a.value) || (a.idx - b.idx));
  const A = W * H;
  const TILE_FLOOR = Math.min(640, A * 0.045);
  const MIN_EDGE = 18;
  const rawTotal = clean.reduce((s, c) => s + c.value, 0);
  const normalize = arr => {
    const sum = arr.reduce((s, v) => s + Math.max(0, v), 0);
    if (!(sum > 0)) return arr.map(() => A / arr.length);
    return arr.map(v => (Math.max(0, v) / sum) * A);
  };
  let areas = normalize(clean.map(c => c.value));
  let boxes = _lxLayout(areas, rx, ry, W, H);
  const MAX_ITER = 6;
  for (let iter = 0; iter < MAX_ITER; iter++){
    let changed = false;
    const next = areas.slice();
    for (let k = 0; k < clean.length; k++){
      const b = boxes[k];
      const shortEdge = Math.min(b.w, b.h);
      if (areas[k] < TILE_FLOOR && areas[k] < A){
        next[k] = Math.max(next[k], TILE_FLOOR);
        changed = true;
      }
      if (shortEdge < MIN_EDGE){
        const factor = shortEdge > 0.0001 ? (MIN_EDGE / shortEdge) * 1.05 : 0;
        const target = factor > 1 ? areas[k] * factor : MIN_EDGE * MIN_EDGE;
        next[k] = Math.max(next[k], target);
        changed = true;
      }
    }
    if (!changed) break;
    areas = normalize(next);
    boxes = _lxLayout(areas, rx, ry, W, H);
  }
  // Final numerical safety: clamp into bounds, never NaN or negative.
  const out = [];
  for (let k = 0; k < clean.length; k++){
    const b = boxes[k];
    const x = Math.max(rx, Math.min(rx + W, Number.isFinite(b.x) ? b.x : rx));
    const y = Math.max(ry, Math.min(ry + H, Number.isFinite(b.y) ? b.y : ry));
    const w = Math.max(0, Math.min(rx + W - x, Number.isFinite(b.w) ? b.w : 0));
    const h = Math.max(0, Math.min(ry + H - y, Number.isFinite(b.h) ? b.h : 0));
    const src = clean[k].it;
    const value = clean[k].value;
    const merged = {};
    Object.keys(src).forEach(key => { merged[key] = src[key]; });
    merged.key = src.key;
    merged.label = src.label != null ? src.label : String(src.key || "");
    merged.cls = src.cls || "";
    merged.value = value;
    merged.rawValue = value;
    merged.share = rawTotal > 0 ? value / rawTotal : 0;
    merged.x = x; merged.y = y; merged.w = w; merged.h = h;
    out.push(merged);
  }
  return out;
}

function _cvLabelTier(box){
  const w = Number(box && box.w) || 0, h = Number(box && box.h) || 0;
  if (w >= 68 && h >= 34) return "full";
  if (w >= 42 && h >= 22) return "short";
  return "none";
}

// ---- 400-cell waffle: dual semantics --------------------------------------
// Largest-remainder allocation; when minOne is set every positive item gets at
// least one cell as long as capacity allows it.
function _cvAllocCounts(items, capacity, minOne){
  const n = items.length;
  const counts = new Array(n).fill(0);
  const cap = Math.max(0, Math.floor(_cvFinite(capacity) || 0));
  if (!n || !cap) return counts;
  const positive = [];
  let total = 0;
  for (let i = 0; i < n; i++){
    const v = _cvFinite(items[i] && items[i].value);
    if (v != null && v > 0){ positive.push({i: i, v: v}); total += v; }
  }
  if (!positive.length || !(total > 0)) return counts;
  const exact = new Array(n).fill(0);
  const frac = new Array(n).fill(0);
  let sum = 0;
  positive.forEach(p => {
    const e = (p.v / total) * cap;
    exact[p.i] = e;
    counts[p.i] = Math.floor(e);
    frac[p.i] = e - counts[p.i];
    sum += counts[p.i];
  });
  let need = cap - sum;
  if (minOne && cap >= positive.length){
    const zeros = positive.filter(p => counts[p.i] === 0).sort((a, b) => (frac[b.i] - frac[a.i]) || (b.v - a.v) || (a.i - b.i));
    zeros.forEach(z => {
      if (counts[z.i] > 0) return;
      if (need > 0){ counts[z.i] = 1; need--; }
      else {
        // Borrow from the largest allocation so the total and the one-cell
        // floor both hold even when tiny layers outnumber the remainder.
        let big = -1;
        positive.forEach(p => { if (counts[p.i] > 1 && (big < 0 || counts[p.i] > counts[big])) big = p.i; });
        if (big >= 0){ counts[big]--; counts[z.i] = 1; }
      }
    });
  }
  if (need > 0){
    const order = positive.slice().sort((a, b) => (frac[b.i] - frac[a.i]) || (b.v - a.v) || (a.i - b.i));
    for (let k = 0; k < order.length && need > 0; k++, need--) counts[order[k].i] += 1;
    // If any remainder still exists, keep feeding the largest fractional shares.
    let guard = 0;
    while (need > 0 && guard++ < cap){ order.forEach(o => { if (need > 0){ counts[o.i]++; need--; } }); }
  }
  while (need < 0){
    let big = -1;
    positive.forEach(p => { if (counts[p.i] > 1 && (big < 0 || counts[p.i] > counts[big])) big = p.i; });
    if (big < 0) break;
    counts[big]--; need++;
  }
  return counts;
}

function _cvItems(state){
  const layers = state && state.layers;
  if (!layers || typeof layers !== "object") return [];
  return _cvDefs(_cvZh()).map(d => {
    const v = _cvFinite(layers[d.key]);
    return {key: d.key, label: d.label, cls: d.cls, value: v != null && v > 0 ? v : 0};
  }).filter(d => d.value > 0);
}

function _cvGridModel(state, items){
  const zh = _cvZh();
  const list = Array.isArray(items) ? items : _cvItems(state);
  const win = _cvFinite(state && state.windowTokens);
  const countedIn = state ? _cvFinite(state.countedIn) : null;
  const tokenSemantics = !!(state && state.unit === "tokens");
  const totalRaw = list.reduce((s, it) => s + it.value, 0);
  if (win != null && win > 0 && countedIn != null && tokenSemantics){
    const used = Math.min(400, Math.max(countedIn > 0 ? 1 : 0, Math.round((countedIn / win) * 400)));
    const free = 400 - used;
    const cells = [];
    if (list.length){
      const counts = _cvAllocCounts(list, used, true);
      list.forEach((it, i) => {
        for (let k = 0; k < counts[i]; k++) cells.push({key: it.key, label: it.label, cls: it.cls, free: false});
      });
    } else {
      for (let k = 0; k < used; k++) cells.push({key: "used", label: zh ? "已用容量" : "used capacity", cls: "lx-grid-used", free: false});
    }
    while (cells.length < used) cells.push({key: "used", label: zh ? "已用容量" : "used capacity", cls: "lx-grid-used", free: false});
    const freeLabel = zh ? "未用容量" : "free capacity";
    for (let k = 0; k < free; k++) cells.push({key: "free", label: freeLabel, cls: "lx-cell-free", free: true});
    const src = state.windowSource ? String(state.windowSource) : "";
    const winTxt = _cvRaw(win);
    const subtitle = zh
      ? `窗口用量 · 1 格 = ${winTxt} Token 的 0.25%${src ? `（${src}）` : ""}`
      : `Window usage · 1 cell = 0.25% of ${winTxt} tok${src ? ` (${src})` : ""}`;
    const capacityNote = zh
      ? "总容量按供应商实测 Token；内部色块按发送层比例映射。"
      : "Capacity from provider-reported input tokens; inner cells map the sent layers' proportions.";
    let headroom = "";
    const remaining = Math.max(0, win - countedIn);
    if (remaining > 0 || countedIn > win){
      const ins = [];
      const calls = Array.isArray(state.llms) ? state.llms : [];
      for (let i = 0; i < calls.length; i++){
        const c = calls[i];
        if (!c || c.pending === true) continue;
        const v = _cvFinite(c.in);
        if (v != null) ins.push(v);
      }
      const growth = [];
      for (let i = 1; i < ins.length; i++){ const d = ins[i] - ins[i - 1]; if (d > 0) growth.push(d); }
      const remainTxt = zh ? `剩余 ${_cvInt(remaining)} Token` : `Remaining ${_cvInt(remaining)} tok`;
      if (growth.length && remaining > 0){
        growth.sort((a, b) => a - b);
        const mid = Math.floor(growth.length / 2);
        const median = growth.length % 2 ? growth[mid] : (growth[mid - 1] + growth[mid]) / 2;
        const turns = median > 0 ? Math.max(1, Math.floor(remaining / median)) : 0;
        headroom = zh
          ? `${remainTxt} · 约可再发送 ${turns} 轮（按相邻请求正增长中位数 ${_cvInt(median)}）`
          : `${remainTxt} · ~${turns} turns headroom (median positive growth ${_cvInt(median)})`;
      } else {
        headroom = remainTxt;
      }
    }
    return {branch: "window", cells: cells, used: used, free: free, totalRaw: totalRaw,
      subtitle: subtitle, capacityNote: capacityNote, headroom: headroom};
  }
  // Composition semantics: every nonzero layer >= 1 cell, no free cells, always 400.
  if (!list.length){
    return {branch: "composition", cells: [], used: 0, free: 0, totalRaw: totalRaw,
      subtitle: zh ? "构成占比 · 400 格" : "Composition · 400 cells", capacityNote: "", headroom: ""};
  }
  const counts = _cvAllocCounts(list, 400, true);
  const cells = [];
  list.forEach((it, i) => {
    for (let k = 0; k < counts[i]; k++) cells.push({key: it.key, label: it.label, cls: it.cls, free: false});
  });
  return {branch: "composition", cells: cells, used: cells.length, free: 0, totalRaw: totalRaw,
    subtitle: zh ? "构成占比 · 400 格" : "Composition · 400 cells", capacityNote: "", headroom: ""};
}

function lxAllocate400(stateOrItems){
  if (Array.isArray(stateOrItems)){
    const items = stateOrItems.filter(it => it && _cvFinite(it.value) > 0).map(it => ({
      key: it.key, label: it.label != null ? it.label : String(it.key || ""), cls: it.cls || "", value: _cvFinite(it.value)
    }));
    if (!items.length) return [];
    return _cvGridModel({unit: "chars", windowTokens: null, countedIn: null}, items).cells;
  }
  const state = stateOrItems || {};
  return _cvGridModel(state, _cvItems(state)).cells;
}

// ---- One read-only state snapshot shared by every card --------------------
function _cvCtxFields(ctx){
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  let layers = null;
  if (ctx.layers && typeof ctx.layers === "object" && !Array.isArray(ctx.layers)){
    const mapped = {};
    let any = false;
    Object.keys(ctx.layers).forEach(k => {
      const v = _cvFinite(ctx.layers[k]);
      if (v != null){ mapped[k] = Math.max(0, v); any = true; }
    });
    if (any) layers = mapped;
  }
  const chars = _cvFinite(ctx.chars);
  const messages = _cvFinite(ctx.messages);
  const explicit = _cvFinite(ctx.layers_total_chars != null ? ctx.layers_total_chars : ctx.layersTotalChars);
  const winRaw = ctx.window != null ? ctx.window : (ctx.window_tokens != null ? ctx.window_tokens : ctx.windowTokens);
  const win = _cvFinite(winRaw);
  const srcRaw = ctx.window_source != null ? ctx.window_source : ctx.windowSource;
  const src = srcRaw == null || srcRaw === "" ? null : String(srcRaw);
  const acc = ctx.accounting === "counted" ? "counted" : (ctx.accounting === "estimated" ? "estimated" : "");
  const unit = ctx.unit === "tokens" ? "tokens" : (ctx.unit === "chars" ? "chars" : "");
  if (!layers && chars == null && messages == null && explicit == null && win == null && src == null && !acc && !unit) return null;
  return {layers: layers, chars: chars, messages: messages, explicitTotal: explicit,
    windowTokens: win, windowSource: src, accounting: acc, unit: unit};
}

function _cvCallFields(c){
  if (!c || typeof c !== "object") return null;
  const inner = _cvCtxFields(c.context);
  let layers = null;
  if (c.context_layers && typeof c.context_layers === "object"){
    const mapped = {};
    let any = false;
    Object.keys(c.context_layers).forEach(k => {
      const v = _cvFinite(c.context_layers[k]);
      if (v != null){ mapped[k] = Math.max(0, v); any = true; }
    });
    if (any) layers = mapped;
  }
  if (!layers && inner) layers = inner.layers;
  const chars = _cvFinite(c.context_chars != null ? c.context_chars : (inner ? inner.chars : null));
  const messages = _cvFinite(c.context_messages != null ? c.context_messages : (inner ? inner.messages : null));
  const explicit = _cvFinite(c.context_layers_total_chars != null ? c.context_layers_total_chars : (inner ? inner.explicitTotal : null));
  const win = _cvFinite(c.context_window != null ? c.context_window : (inner ? inner.windowTokens : null));
  const srcRaw = c.context_window_source != null ? c.context_window_source : (inner ? inner.windowSource : null);
  const src = srcRaw == null || srcRaw === "" ? null : String(srcRaw);
  const acc = (inner && inner.accounting) || (c.accounting === "counted" || c.accounting === "estimated" ? c.accounting : "");
  const unit = (inner && inner.unit) || (c.context_unit === "tokens" || c.context_unit === "chars" ? c.context_unit : "");
  if (!layers && chars == null && messages == null && explicit == null && win == null && src == null && !acc && !unit) return null;
  return {layers: layers, chars: chars, messages: messages, explicitTotal: explicit,
    windowTokens: win, windowSource: src, accounting: acc, unit: unit};
}

function _cvCurrentState(){
  const rf = (typeof RUNFLOW !== "undefined" && RUNFLOW) ? RUNFLOW : null;
  const llms = (rf && Array.isArray(rf.llms)) ? rf.llms : [];
  const lastLl = llms.length ? llms[llms.length - 1] : null;
  const inFlightContext = (rf && rf.inFlight && rf.inFlight.context && typeof rf.inFlight.context === "object")
    ? rf.inFlight.context : null;

  // Latest context snapshot: an in-flight start's context first, else the last
  // call carrying context fields (pending or completed).
  let chosen = _cvCtxFields(inFlightContext);
  if (!chosen || (!chosen.layers && chosen.chars == null && chosen.explicitTotal == null)){
    for (let i = llms.length - 1; i >= 0; i--){
      const f = _cvCallFields(llms[i]);
      if (f && (f.layers || f.chars != null || f.explicitTotal != null)){ chosen = f; break; }
    }
  }

  // Provider-reported usage: only a completed call's own numbers, never inferred.
  let lastDone = null;
  for (let i = llms.length - 1; i >= 0; i--){
    const c = llms[i];
    if (c && c.pending !== true){ lastDone = c; break; }
  }
  let countedIn = null, countedOut = null, cacheRead = null;
  if (lastDone){
    countedIn = _cvFinite(lastDone.in);
    countedOut = _cvFinite(lastDone.out);
    const crRaw = lastDone.cache_read != null ? lastDone.cache_read
      : (lastDone.cache_read_input_tokens != null ? lastDone.cache_read_input_tokens
      : (lastDone.cached_tokens != null ? lastDone.cached_tokens
      : (lastDone.context && lastDone.context.cache_read)));
    cacheRead = _cvFinite(crRaw);
  }

  // Fallback to the most recent recorded turn only when RUNFLOW has no context
  // and no completed call to show.
  if ((!chosen || (!chosen.layers && chosen.chars == null && chosen.explicitTotal == null)) && !lastDone
      && typeof OBS !== "undefined" && OBS && OBS.data && Array.isArray(OBS.data.turns)){
    let step = null;
    for (let i = 0; i < OBS.data.turns.length && !step; i++){
      const steps = OBS.data.turns[i].steps || [];
      for (let j = steps.length - 1; j >= 0; j--){
        if (steps[j] && steps[j].kind === "llm"){ step = steps[j]; break; }
      }
    }
    if (step){
      const fromObs = _cvCtxFields(step.context) || _cvCallFields(step);
      if (fromObs){
        chosen = chosen ? Object.assign({}, fromObs, chosen) : fromObs;
        countedIn = _cvFinite(step.in);
        countedOut = _cvFinite(step.out);
        cacheRead = _cvFinite(step.cache_read != null ? step.cache_read : step.cache_read_input_tokens);
      }
    }
  }

  const layers = chosen ? chosen.layers : null;
  let layersTotalChars = chosen ? chosen.explicitTotal : null;
  if (layersTotalChars == null && layers){
    let sum = 0, any = false;
    Object.keys(layers).forEach(k => { sum += layers[k]; any = true; });
    if (any) layersTotalChars = sum;
  }
  const chars = chosen ? chosen.chars : null;
  const messages = chosen ? chosen.messages : null;
  const unit = chosen && chosen.unit ? chosen.unit : "chars";
  const accounting = chosen && chosen.accounting ? chosen.accounting : "estimated";
  const windowTokens = chosen ? chosen.windowTokens : null;
  const windowSource = chosen ? chosen.windowSource : null;

  let phase = "idle";
  if (rf && typeof rf.phase === "string" && rf.phase) phase = rf.phase;
  else if (rf) phase = rf.active ? (rf.stage === "tool" ? "acting" : (rf.stage === "llm" ? "reasoning" : "awaiting"))
    : (rf.error ? "error" : (rf.ended ? "done" : "idle"));

  return {rf: rf, phase: phase, llms: llms, lastLl: lastLl, inFlightContext: inFlightContext,
    layers: layers, layersTotalChars: layersTotalChars, chars: chars, messages: messages,
    accounting: accounting, unit: unit, windowTokens: windowTokens, windowSource: windowSource,
    countedIn: countedIn, countedOut: countedOut, cacheRead: cacheRead};
}

function _cvUnitWord(zh, unit){
  if (unit === "tokens") return zh ? "Token" : "tok";
  return zh ? "字符" : "chars";
}

function _cvBadgeText(state){
  const zh = _cvZh();
  const val = state.layersTotalChars != null ? state.layersTotalChars : state.chars;
  if (state.unit === "tokens" && state.accounting === "counted" && val != null){
    return zh ? `已计数 · ${_cvNum(val)} Token` : `Counted · ${_cvNum(val)} tok`;
  }
  if (val != null) return zh ? `按字符估算 · ${_cvNum(val)} 字符` : `Estimated · ${_cvNum(val)} chars`;
  return zh ? "暂无上下文" : "No context yet";
}

function _cvProviderPill(state){
  const zh = _cvZh();
  if (state.countedIn != null){
    return zh ? `供应商输入 · ${_cvNum(state.countedIn)} Token` : `Provider input · ${_cvNum(state.countedIn)} tok`;
  }
  const rf = state.rf;
  const llms = state.llms || [];
  const anyDone = llms.some(c => c && c.pending !== true);
  const inFlightLlm = !!(rf && rf.inFlight && rf.inFlight.kind === "llm") || state.phase === "reasoning";
  if (rf && rf.active && !anyDone && inFlightLlm){
    const c = state.chars != null ? state.chars : state.layersTotalChars;
    if (c != null) return zh ? `在途预览 · ${_cvNum(c)} 字符` : `Live preview · ${_cvNum(c)} chars`;
    return zh ? "在途预览" : "Live preview";
  }
  return "";
}

function _cvDeltaNote(state){
  if (!state.layers || state.layersTotalChars == null || state.chars == null) return "";
  if (state.layersTotalChars === state.chars) return "";
  const zh = _cvZh();
  const keys = Object.keys(state.layers);
  const n = keys.length;
  const tools = state.layers.tools != null ? state.layers.tools : 0;
  return zh
    ? `${n} 层合计 ${_cvInt(state.layersTotalChars)} 字符（含 ${_cvInt(tools)} 字符工具 schema）`
    : `${n} layers total ${_cvInt(state.layersTotalChars)} chars (includes ${_cvInt(tools)} chars tool schemas)`;
}

// ---- Rendering: treemap tiles, grid cells, legend, detail rows ------------
function _cvTileInner(r, tier, zh, unitWord, pctText){
  if (tier === "none") return "";
  const label = String(r.label == null ? "" : r.label);
  const x0 = r.x + 6;
  if (tier === "short"){
    const abbr = zh ? label.slice(0, 2) : label.slice(0, 3);
    const y = r.y + Math.min(r.h - 4, r.h / 2 + 3.5);
    return `<text class="lx-tm-abbr" x="${x0.toFixed(1)}" y="${y.toFixed(1)}">${_cvEsc(abbr)}</text>`;
  }
  const maxChars = Math.max(3, Math.floor((r.w - 12) / 6.2));
  const name = label.length > maxChars ? label.slice(0, Math.max(1, maxChars - 1)) + "…" : label;
  const vFull = `${_cvNum(r.value)} ${unitWord}`;
  const vTxt = vFull.length <= maxChars ? vFull : _cvNum(r.value);
  const y1 = r.y + Math.min(16, Math.max(11, r.h / 2 - 1));
  const y2 = Math.min(r.y + r.h - 5, y1 + Math.min(14, Math.max(11, r.h - 22)));
  return `<text class="lx-tm-name" x="${x0.toFixed(1)}" y="${y1.toFixed(1)}">${_cvEsc(name)}</text>`
    + `<text class="lx-tm-val" x="${x0.toFixed(1)}" y="${y2.toFixed(1)}">${_cvEsc(vTxt)}</text>`;
}

function _cvTileAria(r, state, zh, pctText){
  const raw = _cvInt(r.value);
  if (state.unit === "tokens" && state.accounting === "counted"){
    return zh ? `${r.label}：${raw} Token（占已计量分层 ${pctText}）` : `${r.label}: ${raw} tok (${pctText} of measured layers)`;
  }
  return zh ? `${r.label}：${raw} 字符（占已计量分层 ${pctText}）` : `${r.label}: ${raw} chars (${pctText} of measured layers)`;
}

function _cvTreemapHtml(state, rects, total, zh){
  const unitWord = _cvUnitWord(zh, state.unit);
  return rects.map(r => {
    const tier = _cvLabelTier(r);
    const pct = total > 0 ? (r.value / total) * 100 : 0;
    const pctText = _cvPctText(pct);
    const aria = _cvTileAria(r, state, zh, pctText);
    const titleTxt = `${aria} · ${_cvInt(r.value)} raw`;
    const rect = `<rect class="lx-tm-rect ${r.cls}" data-layer-key="${_cvEsc(r.key)}" x="${r.x.toFixed(2)}" y="${r.y.toFixed(2)}" width="${Math.max(0, r.w).toFixed(2)}" height="${Math.max(0, r.h).toFixed(2)}" rx="3"><title>${_cvEsc(titleTxt)}</title></rect>`;
    const texts = _cvTileInner(r, tier, zh, unitWord, pctText);
    return `<g class="lx-tm-tile lx-tm-${tier}" data-layer-key="${_cvEsc(r.key)}" data-tier="${tier}" tabindex="0" aria-label="${_cvEsc(aria)}">${rect}${texts}</g>`;
  }).join("");
}

function _cvGridHtml(cells, zh){
  return cells.map((c, idx) => {
    const col = idx % 50, row = Math.floor(idx / 50);
    const x = col * 8 + 1, y = row * 10 + 1;
    if (c.free){
      return `<rect class="lx-grid-cell lx-cell-free" data-cell="${idx}" data-free="1" x="${x}" y="${y}" width="6" height="8" rx="1"><title>${_cvEsc(c.label)}</title></rect>`;
    }
    const title = c.key === "used" ? c.label : c.label;
    const keyAttr = c.key === "used" ? "" : ` data-layer-key="${_cvEsc(c.key)}"`;
    return `<rect class="lx-grid-cell ${c.cls}"${keyAttr} data-cell="${idx}" x="${x}" y="${y}" width="6" height="8" rx="1"><title>${_cvEsc(title)}</title></rect>`;
  }).join("");
}

function _cvLegendHtml(items, zh, state){
  return items.map(it => {
    const unitWord = _cvUnitWord(zh, state.unit);
    const raw = state.unit === "tokens" && state.accounting === "counted" ? `${_cvInt(it.value)} tok` : `${_cvInt(it.value)} chars`;
    const aria = zh ? `${it.label}：${raw}` : `${it.label}: ${raw}`;
    return `<button type="button" class="lx-cv-leg-btn lx-cv-leg-item" data-layer-key="${_cvEsc(it.key)}" data-legend aria-label="${_cvEsc(aria)}"><i class="lx-cv-sw ${it.cls}" aria-hidden="true"></i><span class="lx-cv-leg-name">${_cvEsc(it.label)}</span> <code class="lx-cv-leg-val" data-raw-value="${it.value}">${_cvNum(it.value)}</code></button>`;
  }).join("");
}

function _cvDetailHtml(it, total, zh, state){
  const unitWord = _cvUnitWord(zh, state.unit);
  const share = total > 0 ? (it.value / total) * 100 : 0;
  const pctText = _cvPctText(share);
  const valTxt = `${_cvInt(it.value)} ${unitWord}`;
  const aria = zh ? `${it.label}：${valTxt}，占已计量分层 ${pctText}` : `${it.label}: ${valTxt}, ${pctText} of measured layers`;
  return `<div class="lx-cv-detail-row" data-layer-key="${_cvEsc(it.key)}" data-detail role="listitem" tabindex="0" aria-label="${_cvEsc(aria)}"><i class="lx-cv-sw ${it.cls}" aria-hidden="true"></i><span class="lx-cv-detail-name">${_cvEsc(it.label)}</span><span class="lx-cv-detail-val" data-raw-value="${it.value}">${_cvEsc(valTxt)}</span><span class="lx-cv-detail-pct">${pctText}</span></div>`;
}

function _cvTreemapSubtitle(zh){
  return zh ? "面积经可读性保护，标签与占比为原始值" : "Tiles keep a readability floor; labels and shares stay raw";
}

// activeOnly keeps the string form focused on the current view (exactly one set
// of tiles/cells in the returned markup); the DOM skeleton patches both panels
// in place so switching modes never replaces the toggle buttons.
function _cvContextInner(state, opts){
  const zh = _cvZh();
  opts = opts || {};
  const items = _cvItems(state);
  const total = items.reduce((s, it) => s + it.value, 0);
  const badge = _cvBadgeText(state);
  const provider = _cvProviderPill(state);
  const deltaNote = _cvDeltaNote(state);
  const gm = _cvGridModel(state, items);
  const active = _cvMode === "grid400" ? "grid400" : "treemap";
  const tmRects = lxSquarify(items, {x: 1, y: 1, w: 398, h: 86});
  const tmHtml = active === "treemap" ? _cvTreemapHtml(state, tmRects, total, zh) : "";
  const gridHtml = active === "grid400" ? _cvGridHtml(gm.cells, zh) : "";
  const subtitle = active === "grid400" ? gm.subtitle : _cvTreemapSubtitle(zh);
  const emptyText = zh ? "暂无上下文数据" : "No context data yet";
  const hiddenLegend = items.length ? "" : " hidden";
  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "上下文窗口分布" : "Context Breakdown"}</div>
      <div class="lx-cv-actions">
        <span class="lx-insp-pill lx-cv-badge" data-cv-badge>${_cvEsc(badge)}</span>
        <span class="lx-insp-pill lx-cv-provider" data-cv-provider${provider ? "" : " hidden"}>${_cvEsc(provider)}</span>
        <div class="lx-seg-toggle" role="group" aria-label="${zh ? "上下文视图模式" : "Context view mode"}">
          <button type="button" class="${active === "treemap" ? "on" : ""}" data-cv-mode="treemap" aria-pressed="${active === "treemap" ? "true" : "false"}" onclick="setContextVizMode('treemap')">${zh ? "瓦片" : "Tiles"}</button>
          <button type="button" class="${active === "grid400" ? "on" : ""}" data-cv-mode="grid400" aria-pressed="${active === "grid400" ? "true" : "false"}" onclick="setContextVizMode('grid400')">${zh ? "400 格" : "400-cell"}</button>
        </div>
      </div>
    </div>
    <div class="lx-cv-sub" data-cv-sub>${_cvEsc(subtitle)}</div>
    <div class="lx-cv-body" data-cv-body>
      <div class="lx-cv-panel" data-cv-panel="treemap"${active === "treemap" ? "" : " hidden"}>
        <svg class="lx-treemap-svg" data-cv-svg="treemap" viewBox="0 0 400 88" role="img" aria-label="${zh ? "上下文窗口瓦片图" : "Squarified context treemap"}">${tmHtml}</svg>
      </div>
      <div class="lx-cv-panel" data-cv-panel="grid400"${active === "grid400" ? "" : " hidden"}>
        <svg class="lx-grid400-svg" data-cv-svg="grid400" viewBox="0 0 400 80" role="img" aria-label="${zh ? "400 格上下文窗口分布" : "400-cell context breakdown"}">${gridHtml}</svg>
      </div>
      <div class="lx-cv-empty" data-cv-empty${items.length ? " hidden" : ""}>${_cvEsc(emptyText)}</div>
    </div>
    <div class="lx-cv-notes">
      <div class="lx-cv-delta" data-cv-delta${deltaNote ? "" : " hidden"}>${_cvEsc(deltaNote)}</div>
      <div class="lx-cv-capnote" data-cv-capnote${gm.capacityNote ? "" : " hidden"}>${_cvEsc(gm.capacityNote)}</div>
      <div class="lx-cv-headroom" data-cv-headroom${gm.headroom ? "" : " hidden"}>${_cvEsc(gm.headroom)}</div>
    </div>
    <div class="lx-cv-legend" data-cv-legend role="group" aria-label="${zh ? "分层图例" : "Layer legend"}"${hiddenLegend}>${_cvLegendHtml(items, zh, state)}</div>
    <div class="lx-cv-details" data-cv-details role="list"${hiddenLegend}>${items.map(it => _cvDetailHtml(it, total, zh, state)).join("")}</div>
  `;
}

function lxContextCardInner(state){
  return _cvContextInner(state || _cvCurrentState(), {activeOnly: true});
}

// ---- Keyed DOM patching for the context card ------------------------------
function _cvSetHidden(el, hidden){
  if (!el) return;
  if (hidden) el.setAttribute("hidden", ""); else el.removeAttribute("hidden");
}

function _cvParseNodeFragment(html){
  if (typeof document === "undefined" || !document || typeof document.createElementNS !== "function") return null;
  try {
    const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
    g.innerHTML = html;
    return g;
  } catch (e) { return null; }
}

function _cvPanelSig(state, items, which){
  const vals = items.map(it => it.key + ":" + it.value).join(",");
  if (which === "treemap") return "tm|" + langKey() + "|" + vals + "|" + state.unit + "|" + state.accounting;
  const gm = _cvGridModel(state, items);
  return "gr|" + langKey() + "|" + vals + "|" + state.unit + "|" + state.accounting + "|" + gm.branch + "|" + (state.windowTokens == null ? "" : state.windowTokens) + "|" + (state.countedIn == null ? "" : state.countedIn);
}

function _cvPatchTreemapSvg(svg, state, items, total, zh){
  if (!svg || typeof svg.querySelector !== "function") return;
  const rects = lxSquarify(items, {x: 1, y: 1, w: 398, h: 86});
  const wantKeys = rects.map(r => r.key).join("|");
  const existing = svg.querySelectorAll ? svg.querySelectorAll("g.lx-tm-tile") : [];
  const haveKeys = [];
  for (let i = 0; i < existing.length; i++) haveKeys.push(existing[i].getAttribute("data-layer-key"));
  if (haveKeys.join("|") !== wantKeys || !rects.length){
    svg.innerHTML = _cvTreemapHtml(state, rects, total, zh);
    svg._cvTmKeys = wantKeys;
    return;
  }
  if (!rects.length){ svg.innerHTML = ""; svg._cvTmKeys = ""; return; }
  const unitWord = _cvUnitWord(zh, state.unit);
  rects.forEach(r => {
    const g = svg.querySelector(`g.lx-tm-tile[data-layer-key="${r.key}"]`);
    if (!g) return;
    const pct = total > 0 ? (r.value / total) * 100 : 0;
    const pctText = _cvPctText(pct);
    const aria = _cvTileAria(r, state, zh, pctText);
    const tier = _cvLabelTier(r);
    const rect = g.querySelector("rect");
    if (rect){
      rect.setAttribute("x", r.x.toFixed(2));
      rect.setAttribute("y", r.y.toFixed(2));
      rect.setAttribute("width", Math.max(0, r.w).toFixed(2));
      rect.setAttribute("height", Math.max(0, r.h).toFixed(2));
      const title = rect.querySelector("title");
      if (title) title.textContent = `${aria} · ${_cvInt(r.value)} raw`;
    }
    if (g.getAttribute("data-tier") !== tier){
      g.outerHTML = _cvTileGroupHtml(r, state, zh, unitWord, pctText, aria, tier);
      return;
    }
    g.setAttribute("aria-label", aria);
    if (tier === "full"){
      const maxChars = Math.max(3, Math.floor((r.w - 12) / 6.2));
      const label = String(r.label == null ? "" : r.label);
      const name = label.length > maxChars ? label.slice(0, Math.max(1, maxChars - 1)) + "…" : label;
      const vFull = `${_cvNum(r.value)} ${unitWord}`;
      const vTxt = vFull.length <= maxChars ? vFull : _cvNum(r.value);
      const x0 = r.x + 6;
      const y1 = r.y + Math.min(16, Math.max(11, r.h / 2 - 1));
      const y2 = Math.min(r.y + r.h - 5, y1 + Math.min(14, Math.max(11, r.h - 22)));
      const nameEl = g.querySelector("text.lx-tm-name");
      if (nameEl){ nameEl.setAttribute("x", x0.toFixed(1)); nameEl.setAttribute("y", y1.toFixed(1)); if (nameEl.textContent !== name) nameEl.textContent = name; }
      const valEl = g.querySelector("text.lx-tm-val");
      if (valEl){ valEl.setAttribute("x", x0.toFixed(1)); valEl.setAttribute("y", y2.toFixed(1)); if (valEl.textContent !== vTxt) valEl.textContent = vTxt; }
    } else if (tier === "short"){
      const abbrEl = g.querySelector("text.lx-tm-abbr");
      const label = String(r.label == null ? "" : r.label);
      const abbr = zh ? label.slice(0, 2) : label.slice(0, 3);
      if (abbrEl){
        abbrEl.setAttribute("x", (r.x + 6).toFixed(1));
        abbrEl.setAttribute("y", (r.y + Math.min(r.h - 4, r.h / 2 + 3.5)).toFixed(1));
        if (abbrEl.textContent !== abbr) abbrEl.textContent = abbr;
      }
    }
  });
  svg._cvTmKeys = wantKeys;
}

function _cvTileGroupHtml(r, state, zh, unitWord, pctText, aria, tier){
  const titleTxt = `${aria} · ${_cvInt(r.value)} raw`;
  const rect = `<rect class="lx-tm-rect ${r.cls}" data-layer-key="${_cvEsc(r.key)}" x="${r.x.toFixed(2)}" y="${r.y.toFixed(2)}" width="${Math.max(0, r.w).toFixed(2)}" height="${Math.max(0, r.h).toFixed(2)}" rx="3"><title>${_cvEsc(titleTxt)}</title></rect>`;
  return `<g class="lx-tm-tile lx-tm-${tier}" data-layer-key="${_cvEsc(r.key)}" data-tier="${tier}" tabindex="0" aria-label="${_cvEsc(aria)}">${rect}${_cvTileInner(r, tier, zh, unitWord, pctText)}</g>`;
}

function _cvPatchGridSvg(svg, state, items, zh){
  if (!svg || typeof svg.querySelectorAll !== "function") return;
  const gm = _cvGridModel(state, items);
  const cells = gm.cells;
  const sig = _cvAllocSig(state, items, gm);
  if (svg._cvAllocSig === sig && svg.querySelectorAll("rect[data-cell]").length === cells.length) return;
  if (!cells.length){
    svg.innerHTML = "";
    svg._cvAllocSig = sig;
    return;
  }
  const rects = svg.querySelectorAll("rect[data-cell]");
  if (rects.length !== cells.length){
    svg.innerHTML = _cvGridHtml(cells, zh);
    svg._cvAllocSig = sig;
    return;
  }
  for (let idx = 0; idx < cells.length; idx++){
    const c = cells[idx];
    const rect = rects[idx];
    if (c.free){
      rect.setAttribute("class", "lx-grid-cell lx-cell-free");
      rect.removeAttribute("data-layer-key");
      rect.setAttribute("data-free", "1");
    } else {
      rect.setAttribute("class", "lx-grid-cell " + (c.cls || ""));
      if (c.key && c.key !== "used") rect.setAttribute("data-layer-key", c.key); else rect.removeAttribute("data-layer-key");
      rect.removeAttribute("data-free");
    }
    const title = rect.querySelector("title");
    if (title && title.textContent !== c.label) title.textContent = c.label;
  }
  svg._cvAllocSig = sig;
}

function _cvAllocSig(state, items, gm){
  return [langKey(), state.unit, state.accounting, gm.branch, state.windowTokens == null ? "" : state.windowTokens,
    state.countedIn == null ? "" : state.countedIn, items.map(it => it.key + ":" + it.value).join(",")].join("|");
}

function langKey(){ return _cvZh() ? "zh" : "en"; }

function _cvSkelSig(){ return langKey() + "|ctx-v3"; }

function _cvApplyCtxCard(el, state){
  const zh = _cvZh();
  const items = _cvItems(state);
  const total = items.reduce((s, it) => s + it.value, 0);
  const gm = _cvGridModel(state, items);
  const tmSub = _cvTreemapSubtitle(zh);
  const active = _cvMode === "grid400" ? "grid400" : "treemap";
  const setText = (sel, text) => { const n = el.querySelector(sel); if (n && n.textContent !== text) n.textContent = text; };
  const setHidden = (sel, hidden) => { const n = el.querySelector(sel); if (n) _cvSetHidden(n, !!hidden); };
  el.setAttribute("data-cv-mode", active);
  setText("[data-cv-badge]", _cvBadgeText(state));
  const provider = _cvProviderPill(state);
  const pv = el.querySelector("[data-cv-provider]");
  if (pv){ if (pv.textContent !== provider) pv.textContent = provider; _cvSetHidden(pv, !provider); }
  const btnTm = el.querySelector('button[data-cv-mode="treemap"]');
  const btnGr = el.querySelector('button[data-cv-mode="grid400"]');
  if (btnTm){
    const on = active === "treemap";
    btnTm.setAttribute("aria-pressed", on ? "true" : "false");
    if (btnTm.classList) btnTm.classList.toggle("on", on);
  }
  if (btnGr){
    const on = active === "grid400";
    btnGr.setAttribute("aria-pressed", on ? "true" : "false");
    if (btnGr.classList) btnGr.classList.toggle("on", on);
  }
  setText("[data-cv-sub]", active === "grid400" ? gm.subtitle : tmSub);
  const panelTm = el.querySelector('[data-cv-panel="treemap"]');
  const panelGr = el.querySelector('[data-cv-panel="grid400"]');
  _cvSetHidden(panelTm, active !== "treemap");
  _cvSetHidden(panelGr, active !== "grid400");
  const emptyEl = el.querySelector("[data-cv-empty]");
  if (emptyEl){
    _cvSetHidden(emptyEl, items.length > 0);
    if (!items.length){ const t = zh ? "暂无上下文数据" : "No context data yet"; if (emptyEl.textContent !== t) emptyEl.textContent = t; }
  }
  // Panels: both SVGs are filled/updated in place so a mode switch only flips
  // hidden attributes and the buttons' aria-pressed state.
  const tmSvg = el.querySelector('svg[data-cv-svg="treemap"]');
  const grSvg = el.querySelector('svg[data-cv-svg="grid400"]');
  if (tmSvg){
    const sig = _cvPanelSig(state, items, "treemap");
    if (tmSvg._cvPanelSig !== sig){
      _cvPatchTreemapSvg(tmSvg, state, items, total, zh);
      tmSvg._cvPanelSig = sig;
    }
  }
  if (grSvg){
    const sig = _cvPanelSig(state, items, "grid");
    if (grSvg._cvPanelSig !== sig){
      _cvPatchGridSvg(grSvg, state, items, zh);
      grSvg._cvPanelSig = sig;
    }
  }
  const delta = _cvDeltaNote(state);
  setText("[data-cv-delta]", delta);
  setHidden("[data-cv-delta]", !delta);
  setText("[data-cv-capnote]", gm.capacityNote);
  setHidden("[data-cv-capnote]", !gm.capacityNote);
  setText("[data-cv-headroom]", gm.headroom);
  setHidden("[data-cv-headroom]", !gm.headroom);
  // Legend buttons: keyed by data-layer-key; keep nodes and focus while values change.
  const leg = el.querySelector("[data-cv-legend]");
  if (leg){
    _cvSetHidden(leg, !items.length);
    const keysSig = items.map(it => it.key + ":" + it.cls).join("|");
    if (leg._cvKeys !== keysSig || typeof leg.querySelector !== "function"){
      leg.innerHTML = _cvLegendHtml(items, zh, state);
      leg._cvKeys = keysSig;
    } else {
      items.forEach(it => {
        const b = leg.querySelector(`[data-layer-key="${it.key}"]`);
        if (!b) return;
        const val = b.querySelector(".lx-cv-leg-val");
        if (val){ if (val.textContent !== _cvNum(it.value)) val.textContent = _cvNum(it.value); val.setAttribute("data-raw-value", String(it.value)); }
        const raw = state.unit === "tokens" && state.accounting === "counted" ? `${_cvInt(it.value)} tok` : `${_cvInt(it.value)} chars`;
        const aria = zh ? `${it.label}：${raw}` : `${it.label}: ${raw}`;
        if (b.getAttribute("aria-label") !== aria) b.setAttribute("aria-label", aria);
      });
    }
  }
  const det = el.querySelector("[data-cv-details]");
  if (det){
    _cvSetHidden(det, !items.length);
    const keysSig = items.map(it => it.key + ":" + it.cls).join("|");
    if (det._cvKeys !== keysSig || typeof det.querySelector !== "function"){
      det.innerHTML = items.map(it => _cvDetailHtml(it, total, zh, state)).join("");
      det._cvKeys = keysSig;
    } else {
      const unitWord = _cvUnitWord(zh, state.unit);
      items.forEach(it => {
        const row = det.querySelector(`[data-layer-key="${it.key}"]`);
        if (!row) return;
        const share = total > 0 ? (it.value / total) * 100 : 0;
        const pctText = _cvPctText(share);
        const valTxt = `${_cvInt(it.value)} ${unitWord}`;
        const v = row.querySelector(".lx-cv-detail-val");
        if (v){ if (v.textContent !== valTxt) v.textContent = valTxt; v.setAttribute("data-raw-value", String(it.value)); }
        const p = row.querySelector(".lx-cv-detail-pct");
        if (p && p.textContent !== pctText) p.textContent = pctText;
        const aria = zh ? `${it.label}：${valTxt}，占已计量分层 ${pctText}` : `${it.label}: ${valTxt}, ${pctText} of measured layers`;
        if (row.getAttribute("aria-label") !== aria) row.setAttribute("aria-label", aria);
      });
    }
  }
}

function _cvPatchContextCard(el, state){
  if (!el) return;
  if (typeof el.querySelector !== "function" || typeof el.setAttribute !== "function"){
    // Minimal fake DOM (unit tests): fall back to an HTML string memo.
    const html = _cvContextInner(state, {activeOnly: true});
    if (el._cvHtml !== html){ el.innerHTML = html; el._cvHtml = html; }
    return;
  }
  const skel = _cvSkelSig();
  let rebuilt = false;
  if (el.getAttribute("data-cv-skel") !== skel || !el.querySelector("[data-cv-badge]")){
    el.innerHTML = _cvContextInner(state, {activeOnly: true});
    el.setAttribute("data-cv-skel", skel);
    rebuilt = true;
    void rebuilt;
  }
  _cvApplyCtxCard(el, state);
  const root = typeof document !== "undefined" && document && typeof document.getElementById === "function" ? document.getElementById("lx-context-viz") : null;
  if (root && _cvFocusKey) _cvSetFocus(root, _cvFocusKey);
}

// ---- Live routing flow card ------------------------------------------------
function _cvPhaseInfo(state){
  const zh = _cvZh();
  const rf = state.rf || {};
  const phase = state.phase || "idle";
  const llms = state.llms || [];
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const running = phase === "submitting" || phase === "awaiting" || phase === "reasoning"
    || phase === "streaming" || phase === "acting";
  let label = zh ? "空闲" : "Idle";
  if (phase === "submitting") label = zh ? "正在提交" : "Submitting";
  else if (phase === "awaiting") label = zh ? "已受理，等待首个事件" : "Awaiting first event";
  else if (phase === "reasoning"){
    const n = rf.inFlight && rf.inFlight.iteration != null ? rf.inFlight.iteration : llms.length + 1;
    label = zh ? `模型推理 · 第 ${n} 次` : `Reasoning · call #${n}`;
  }
  else if (phase === "streaming") label = zh ? "流式生成中" : "Streaming reply";
  else if (phase === "acting"){
    const name = (rf.inFlight && rf.inFlight.tool) || (tools.length && tools[tools.length - 1].tool) || "tool";
    label = zh ? `执行工具 · ${name}` : `Running tool · ${name}`;
  }
  else if (phase === "replaying") label = zh ? "同步历史记录中" : "Syncing history";
  else if (phase === "done"){
    const ms = _cvFinite(rf.latency_ms);
    const lat = ms != null ? (ms / 1000).toFixed(1) + "s" : "";
    label = zh ? (lat ? `已完成 · ${lat}` : "已完成") : (lat ? `Done · ${lat}` : "Done");
  }
  else if (phase === "error"){
    const stopped = rf.errorKind === "stopped" || rf.stopped === true || rf.error === "stopped";
    label = stopped ? (zh ? "已停止" : "Stopped") : (zh ? "出错" : "Error");
  }
  return {phase: phase, label: label, running: running, replaying: phase === "replaying",
    live: running && phase !== "replaying"};
}

function _cvFreshness(state){
  const zh = _cvZh();
  const rf = state.rf;
  const info = _cvPhaseInfo(state);
  if (!rf || !rf.active || !info.running) return {quiet: false, text: ""};
  const last = _cvFinite(rf.lastEventAt);
  if (last == null) return {quiet: false, text: ""};
  const age = Date.now() - last;
  if (age < 4000) return {quiet: false, text: ""};
  const n = Math.max(1, Math.floor(age / 1000));
  return {quiet: true, text: zh ? `最近事件 ${n} 秒前` : `Last event ${n}s ago`};
}

function _cvFlowInner(state){
  const zh = _cvZh();
  const rf = state.rf || null;
  const llms = state.llms || [];
  const lastLl = state.lastLl || null;
  const tools = (rf && Array.isArray(rf.tools)) ? rf.tools : [];
  const lastTool = tools.length ? tools[tools.length - 1] : null;
  const gate = rf && rf.gate ? rf.gate : null;
  const model = (rf && rf.model) || (typeof D !== "undefined" && D && D.settings && D.settings.model) || "—";
  const phase = state.phase || "idle";
  const info = _cvPhaseInfo(state);
  const fresh = _cvFreshness(state);
  const gw = (rf && rf.gateway) || "dashboard";
  const runId = rf && rf.run_id ? String(rf.run_id).slice(0, 10) : "";
  const gwName = zh && gw === "dashboard" ? "仪表盘" : gw;
  const gateWord = d => zh ? ({retrieve: "检索", skip: "跳过"}[d] || d || "?") : (d || "?");
  const lastDone = (() => {
    for (let i = llms.length - 1; i >= 0; i--){ const c = llms[i]; if (c && c.pending !== true) return c; }
    return null;
  })();
  const llmMeta = llms.length
    ? (zh ? "模型" : "LLM") + ` #${llms.length}`
      + (lastDone && lastDone.ttft_ms != null ? ` · TTFT ${lastDone.ttft_ms}ms`
        : (lastDone && lastDone.duration_ms != null ? ` · ${lastDone.duration_ms}ms` : ""))
    : (info.running && rf && rf.inFlight && rf.inFlight.kind === "llm"
      ? (zh ? "模型" : "LLM") + ` #${rf.inFlight.iteration || llms.length + 1}…`
      : (phase === "reasoning" ? (zh ? "模型" : "LLM") + ` #${llms.length + 1}…` : (zh ? "空闲" : "Idle")));
  const flightTool = rf && rf.inFlight && rf.inFlight.kind === "tool" ? rf.inFlight : null;
  const toolMeta = tools.length
    ? `${tools.length} · ${(lastTool && lastTool.tool) || "tool"}${lastTool && lastTool.duration_ms != null ? ` · ${lastTool.duration_ms}ms` : ""}`
    : (flightTool ? `${flightTool.tool || "tool"}…` : (zh ? "无工具调用" : "No tools"));
  const memMeta = gate ? (zh ? `闸门：${gateWord(gate.decision)}` : `gate: ${gate.decision || "?"}`) : (zh ? "闸门空闲" : "Gate idle");
  const errCls = (rf && rf.error) || phase === "error" ? " lx-hf-err" : "";
  const quietCls = fresh.quiet ? " is-quiet" : "";
  const linkCls = info.live ? " live" : (info.replaying ? " replaying" : "");
  const hotGate = phase === "submitting" || phase === "awaiting";
  const hotLoop = phase === "reasoning" || phase === "streaming" || phase === "acting" || phase === "replaying";
  const hotProvider = phase === "reasoning" || phase === "streaming";
  const providerSmall = rf && rf.latency_ms != null ? (rf.latency_ms / 1000).toFixed(1) + "s" : "";
  const replayNote = info.replaying ? ` <span class="lx-hf-replay" data-hero-replay>${zh ? "历史同步" : "history sync"}</span>` : "";
  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "实时运行链路" : "Live Routing Flow"}</div>
      <div class="lx-hf-pills">
        <span class="lx-insp-pill lx-hero-phase${info.live ? " live" : ""}${info.replaying ? " replaying" : ""}" data-hero-phase="${_cvEsc(phase)}">${info.live ? '<span class="lx-dot-live"></span>' : ""}${_cvEsc(info.label)}</span>
        ${runId ? `<span class="lx-hero-runid" data-hero-runid>${_cvEsc(runId)}</span>` : ""}
        ${replayNote}
      </div>
    </div>
    <div class="lx-hf-stage${errCls}${quietCls}" data-hero-stage data-phase="${_cvEsc(phase)}">
      <span class="lx-hero-freshness" data-hero-freshness aria-live="off">${_cvEsc(fresh.text)}</span>
      <div class="lx-hf-nodes">
        <div class="lx-hf-node${hotGate ? " hot" : ""}" data-hf-node="gateway">
          <span class="lx-hf-k">${zh ? "网关" : "Gateway"}</span>
          <b>${_cvEsc(gwName)}</b>
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node lx-hf-node-wide${hotLoop ? " hot" : ""}" data-hf-node="loop">
          <span class="lx-hf-k">${zh ? "主循环" : "Loop"}</span>
          <b>${_cvEsc(llmMeta)}</b>
          <small>${_cvEsc(toolMeta)}</small>
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node" data-hf-node="memory">
          <span class="lx-hf-k">${zh ? "记忆" : "Memory"}</span>
          <b>${_cvEsc(memMeta)}</b>
        </div>
        <div class="lx-hf-link${linkCls}" aria-hidden="true"></div>
        <div class="lx-hf-node${hotProvider ? " hot" : ""}" data-hf-node="provider">
          <span class="lx-hf-k">${zh ? "供应商" : "Provider"}</span>
          <b>${_cvEsc(model)}</b>
          ${providerSmall ? `<small>${_cvEsc(providerSmall)}</small>` : ""}
        </div>
      </div>
    </div>
  `;
}

function lxHeroFlowInner(state){
  return _cvFlowInner(state || _cvCurrentState());
}

// ---- Trend card: only real completed input tokens; trims and sent deltas ---
function _cvCompletedIn(c){
  if (!c || typeof c !== "object" || c.pending === true) return null;
  return _cvFinite(c.in);
}

function _cvCallContextChars(c){
  if (!c || typeof c !== "object") return null;
  const flat = _cvFinite(c.context_chars);
  if (flat != null) return flat;
  if (c.context && typeof c.context === "object") return _cvFinite(c.context.chars);
  return null;
}

function _cvCallTrims(c){
  return (c && Array.isArray(c.trims)) ? c.trims.filter(t => t && typeof t === "object") : [];
}

function _cvTrimText(rec, zh){
  const before = _cvFinite(rec.before_chars);
  const after = _cvFinite(rec.after_chars);
  const reason = rec.reason != null && rec.reason !== "" ? String(rec.reason) : "trim";
  if (before == null || after == null) return "";
  const saved = before - after;
  const savedTxt = saved >= 0 ? `-${_cvInt(saved)}` : `+${_cvInt(-saved)}`;
  const b = _cvRaw(before), a = _cvRaw(after);
  return zh
    ? `消息体裁剪 ${b} -> ${a} 字符（${savedTxt} 字符，${reason}）`
    : `Message body trimmed ${b} -> ${a} chars (${savedTxt} chars, ${reason})`;
}

// Text escaping for the trend notes keeps literal arrows ("->") readable in
// the raw markup while still escaping every character that can open markup.
function _cvNoteEsc(text){
  return String(text == null ? "" : text).replace(/[&<>"']/g, c => (c === ">" ? ">" : {"&":"&amp;","<":"&lt;",'"':"&quot;","'":"&#39;"}[c]));
}

function _cvTrendModel(state){
  const zh = _cvZh();
  const llms = state.llms || [];
  let entries = [];
  let sourceLabel = zh ? "本次运行的调用序列" : "Current run calls";
  if (llms.length){
    entries = llms.map((c, i) => ({call: c, i: i, inTok: _cvCompletedIn(c), trims: _cvCallTrims(c)}));
  } else if (typeof OBS !== "undefined" && OBS && OBS.data && Array.isArray(OBS.data.turns)){
    sourceLabel = zh ? "近期轮次的输入 Token" : "Recent turns input tokens";
    entries = OBS.data.turns.slice(0, 12).reverse().map((t, i) => {
      const v = _cvFinite(t && t.tokens_in);
      return {call: null, i: i, inTok: v != null && v > 0 ? v : null, trims: []};
    });
  }
  const series = entries.map(e => e.inTok);
  const known = entries.filter(e => e.inTok != null);
  return {entries: entries, series: series, known: known, sourceLabel: sourceLabel};
}

function _cvTrendInner(state){
  const zh = _cvZh();
  const model = _cvTrendModel(state);
  const entries = model.entries, series = model.series, known = model.known;
  const unit = zh ? "Token" : "tok";
  const w = 360, h = 88, pad = 8;
  const maxV = known.length ? Math.max(1, ...known.map(p => p.inTok)) : 1;
  const xAt = i => series.length <= 1 ? w / 2 : pad + (i * (w - pad * 2)) / (series.length - 1);
  const yAt = v => h - pad - (Math.max(0, v) / maxV) * (h - pad * 2);
  let chart = `<div class="lx-cv-empty">${zh ? "尚无已上报的输入 Token 计数。" : "No reported input token counts yet."}</div>`;
  const trimNotes = [];
  const sentNotes = [];
  let markerHtml = "";
  if (known.length){
    const segs = [];
    let cur = [];
    known.forEach((pt, idx) => {
      if (idx > 0 && known[idx - 1].i + 1 !== pt.i){ segs.push(cur); cur = []; }
      cur.push(pt);
    });
    if (cur.length) segs.push(cur);
    const polylines = segs.filter(s => s.length > 1)
      .map(s => `<polyline class="lx-trend-line" points="${s.map(p => `${xAt(p.i).toFixed(1)},${yAt(p.inTok).toFixed(1)}`).join(" ")}"/>`).join("");
    const dots = known.map(p => `<circle class="lx-trend-dot" cx="${xAt(p.i).toFixed(1)}" cy="${yAt(p.inTok).toFixed(1)}" r="2.8"><title>${_cvNum(p.inTok)} ${unit}</title></circle>`).join("");
    // Trim markers sit at the call index whose trims belong to that call.
    const perCall = [];
    entries.forEach(e => {
      e.trims.forEach(rec => {
        const text = _cvTrimText(rec, zh);
        if (!text) return;
        trimNotes.push(`<div class="lx-trend-note lx-trend-trim-note" data-trim-call="${e.i}">${_cvNoteEsc(text)}</div>`);
        perCall.push({i: e.i, text: text});
      });
    });
    if (!perCall.length && state.rf && Array.isArray(state.rf.trimmed) && state.rf.trimmed.length){
      // Older event shapes without per-call attribution: still show the honest
      // record in text, but never draw it on a call unless it is attributed.
      state.rf.trimmed.forEach(rec => {
        if (!rec) return;
        const text = _cvTrimText(rec, zh);
        if (text) trimNotes.push(`<div class="lx-trend-note lx-trend-trim-note" data-trim-call="">${_cvNoteEsc(text)}</div>`);
      });
    }
    perCall.forEach(p => {
      const x = xAt(p.i);
      const yBase = h - pad;
      markerHtml += `<g class="lx-trend-trim" data-trim-call="${p.i}" aria-label="${_cvEsc(p.text)}"><line class="lx-trend-trim-mark" x1="${x.toFixed(1)}" y1="${pad}" x2="${x.toFixed(1)}" y2="${yBase}" stroke-dasharray="2 3"/><circle class="lx-trend-trim-dot" cx="${x.toFixed(1)}" cy="${yBase}" r="3"/><title>${_cvEsc(p.text)}</title></g>`;
    });
    chart = `<svg class="lx-trend-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${_cvEsc(model.sourceLabel)}">
      <line class="lx-trend-grid" x1="0" y1="${pad}" x2="${w}" y2="${pad}"/>
      <line class="lx-trend-grid" x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}"/>
      <line class="lx-trend-grid" x1="0" y1="${h - pad}" x2="${w}" y2="${h - pad}"/>
      ${polylines}${dots}${markerHtml}
    </svg>`;
  } else {
    // No chart points yet: collect note text without markers.
    const perCall = [];
    entries.forEach(e => e.trims.forEach(rec => {
      const text = _cvTrimText(rec, zh);
      if (text){ trimNotes.push(`<div class="lx-trend-note lx-trend-trim-note" data-trim-call="${e.i}">${_cvNoteEsc(text)}</div>`); perCall.push({i: e.i, text: text}); }
    }));
    if (!perCall.length && state.rf && Array.isArray(state.rf.trimmed)){
      state.rf.trimmed.forEach(rec => {
        if (!rec) return;
        const text = _cvTrimText(rec, zh);
        if (text) trimNotes.push(`<div class="lx-trend-note lx-trend-trim-note" data-trim-call="">${_cvNoteEsc(text)}</div>`);
      });
    }
  }
  // Adjacent "sent chars" delta: only when both neighbouring calls carry context.chars.
  for (let i = 1; i < entries.length; i++){
    const a = entries[i].call ? _cvCallContextChars(entries[i - 1].call) : null;
    const b = entries[i].call ? _cvCallContextChars(entries[i].call) : null;
    if (a == null || b == null) continue;
    const d = b - a;
    const sign = d >= 0 ? "+" : "-";
    const txt = zh
      ? `发送字符：${_cvRaw(a)} -> ${_cvRaw(b)}（${sign}${_cvRaw(Math.abs(d))} 字符）`
      : `Sent chars: ${_cvRaw(a)} -> ${_cvRaw(b)} (${sign}${_cvRaw(Math.abs(d))} chars)`;
    sentNotes.push(`<div class="lx-trend-note lx-trend-sent-note" data-sent-call="${i}" data-delta="${d}">${_cvNoteEsc(txt)}</div>`);
  }
  const peak = known.length ? (zh ? `峰值：${_cvNum(maxV)} ${unit}` : `Peak: ${_cvNum(maxV)} ${unit}`) : "—";
  const notesHtml = (trimNotes.length || sentNotes.length)
    ? `<div class="lx-trend-notes" data-trend-notes>${trimNotes.join("")}${sentNotes.join("")}</div>` : "";
  return `
    <div class="lx-card-head">
      <div class="lx-card-title">${zh ? "跨请求上下文趋势" : "Context Trend"}</div>
      <span class="lx-insp-pill">${_cvEsc(model.sourceLabel)}</span>
    </div>
    ${chart}
    ${notesHtml}
    <div class="lx-cv-foot">
      <span>${peak}</span>
    </div>
  `;
}

function lxTrendCardInner(state){
  return _cvTrendInner(state || _cvCurrentState());
}

// ---- Hero section HTML -----------------------------------------------------
function lxObservabilityHero(){
  const zh = _cvZh();
  _cvFocusKey = "";
  const state = _cvCurrentState();
  return `<section class="lx-obs-hero" id="lx-context-viz" data-cv-skel="${_cvSkelSig()}" aria-label="${zh ? "实时运行链路与上下文可观测性" : "Live routing and context observability"}" onmouseover="lxCvTrace(event)" onmouseout="lxCvTrace(event)" onfocusin="lxCvTrace(event)" onfocusout="lxCvTrace(event)">
    <div class="lx-hero-card" id="lx-hero-flow">${_cvFlowInner(state)}</div>
    <div class="lx-ctx-split">
      <div class="lx-hero-card" id="lx-hero-ctx" data-cv-skel="${_cvSkelSig()}" data-cv-mode="${_cvMode === "grid400" ? "grid400" : "treemap"}">${_cvContextInner(state, {activeOnly: true})}</div>
      <div class="lx-hero-card" id="lx-hero-trend">${_cvTrendInner(state)}</div>
    </div>
  </section>`;
}

// ---- 3-way highlight: root[data-focus-layer], pure CSS dims the rest -------
function _cvSetFocus(root, key){
  _cvFocusKey = key ? String(key) : "";
  if (!root || typeof root.setAttribute !== "function") return;
  if (_cvFocusKey) root.setAttribute("data-focus-layer", _cvFocusKey);
  else if (typeof root.removeAttribute === "function") root.removeAttribute("data-focus-layer");
  else root.setAttribute("data-focus-layer", "");
}

function _cvFindLayerNode(node){
  let p = node;
  while (p){
    if (p.getAttribute && p.getAttribute("data-layer-key")) return p;
    if (typeof p.closest === "function"){
      try { const c = p.closest("[data-layer-key]"); if (c) return c; } catch (e) { /* non-element */ }
    }
    p = p.parentNode;
  }
  return null;
}

function lxCvTrace(ev){
  if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
  const root = document.getElementById("lx-context-viz");
  if (!root) return;
  const type = ev && ev.type;
  const from = _cvFindLayerNode(ev && ev.target);
  const to = _cvFindLayerNode(ev && ev.relatedTarget);
  const keyOf = n => n && n.getAttribute ? n.getAttribute("data-layer-key") || "" : "";
  if (type === "mouseout" || type === "focusout"){
    if (to && keyOf(to)){ _cvSetFocus(root, keyOf(to)); return; }
    _cvSetFocus(root, "");
    return;
  }
  if (from && keyOf(from)) _cvSetFocus(root, keyOf(from));
}

// ---- Cheap refresh signature ----------------------------------------------
function _cvInFlightSig(inF){
  if (!inF || typeof inF !== "object") return "";
  const c = inF.context && typeof inF.context === "object" ? inF.context : null;
  let cs = "";
  if (c){
    const layers = c.layers && typeof c.layers === "object"
      ? Object.keys(c.layers).sort().map(k => k + "=" + _cvFinite(c.layers[k])).join(",") : "";
    cs = [c.chars == null ? "" : _cvFinite(c.chars), c.messages == null ? "" : _cvFinite(c.messages),
      c.layers_total_chars == null ? "" : _cvFinite(c.layers_total_chars),
      c.window == null ? "" : _cvFinite(c.window), c.window_source == null ? "" : String(c.window_source),
      c.accounting == null ? "" : String(c.accounting), c.unit == null ? "" : String(c.unit), layers].join(",");
  }
  return [inF.kind || "", inF.iteration == null ? "" : inF.iteration, inF.tool || "", inF.call_id || "", cs].join(":");
}

function _cvCallSig(c){
  if (!c || typeof c !== "object") return "";
  const layers = c.context_layers && typeof c.context_layers === "object"
    ? Object.keys(c.context_layers).sort().map(k => k + "=" + _cvFinite(c.context_layers[k])).join(",") : "";
  const inner = c.context && typeof c.context === "object" ? c.context : null;
  const innerLayers = inner && inner.layers && typeof inner.layers === "object"
    ? Object.keys(inner.layers).sort().map(k => k + "=" + _cvFinite(inner.layers[k])).join(",") : "";
  return [c.pending === true ? 1 : 0, c.iteration == null ? "" : c.iteration,
    c.in == null ? "" : _cvFinite(c.in), c.out == null ? "" : _cvFinite(c.out),
    c.cache_read == null ? "" : _cvFinite(c.cache_read),
    c.context_chars == null ? "" : _cvFinite(c.context_chars),
    c.context_messages == null ? "" : _cvFinite(c.context_messages),
    c.context_layers_total_chars == null ? "" : _cvFinite(c.context_layers_total_chars),
    c.context_window == null ? "" : _cvFinite(c.context_window), c.context_window_source || "",
    c.context_unit || "", c.accounting || "",
    c.duration_ms == null ? "" : _cvFinite(c.duration_ms), c.ttft_ms == null ? "" : _cvFinite(c.ttft_ms),
    c.stop_reason || "", c.model || "", layers, innerLayers,
    c.context && c.context.chars != null ? _cvFinite(c.context.chars) : ""].join("~");
}

function _cvRefreshSig(state){
  const rf = state.rf || {};
  const llms = state.llms || [];
  const lastLl = state.lastLl;
  const tools = rf && Array.isArray(rf.tools) ? rf.tools : [];
  const lastTool = tools.length ? tools[tools.length - 1] : null;
  const trimmed = rf && Array.isArray(rf.trimmed) ? rf.trimmed : [];
  const lastTrim = trimmed.length ? trimmed[trimmed.length - 1] : null;
  const lastIn = lastLl ? _cvFinite(lastLl.in) : null;
  const obs = (typeof OBS !== "undefined" && OBS && OBS.data)
    ? String(OBS.at || 0) + ":" + ((OBS.data.turns && OBS.data.turns.length) || 0) : "";
  const fresh = _cvFreshness(state);
  return [
    state.phase,
    rf && rf.run_id != null ? String(rf.run_id) : "",
    _cvInFlightSig(rf && rf.inFlight),
    llms.length,
    lastLl ? _cvCallSig(lastLl) : "",
    lastIn == null ? "" : lastIn,
    tools.length,
    lastTool ? [lastTool.tool || "", lastTool.status || "", lastTool.duration_ms == null ? "" : _cvFinite(lastTool.duration_ms)].join("~") : "",
    trimmed.length,
    lastTrim ? [lastTrim.reason || "", lastTrim.before_chars == null ? "" : _cvFinite(lastTrim.before_chars), lastTrim.after_chars == null ? "" : _cvFinite(lastTrim.after_chars), lastTrim.call_id || ""].join("~") : "",
    _cvMode,
    _cvZh() ? "zh" : "en",
    rf && rf.active === true ? 1 : 0,
    rf && rf.error != null ? String(rf.error) : "",
    rf && rf.errorKind ? String(rf.errorKind) : "",
    rf && rf.latency_ms != null ? _cvFinite(rf.latency_ms) : "",
    rf && rf.model ? String(rf.model) : "",
    rf && rf.gateway ? String(rf.gateway) : "",
    rf && rf.gate ? (rf.gate.decision || "") + "/" + (rf.gate.reason || "") : "",
    rf && rf.route ? [rf.route.target || "", rf.route.workflow || "", rf.route.reason || ""].join("/") : "",
    fresh.quiet ? "q" : "",
    obs,
    // Explicit context fields guard against call objects that mutate in place
    // without any of the values above changing shape.
    state.unit || "", state.accounting || "",
    state.layersTotalChars == null ? "" : state.layersTotalChars,
    state.chars == null ? "" : state.chars,
    state.countedIn == null ? "" : state.countedIn,
    state.countedOut == null ? "" : state.countedOut,
    state.cacheRead == null ? "" : state.cacheRead,
    state.windowTokens == null ? "" : state.windowTokens,
    state.layers ? Object.keys(state.layers).sort().map(k => k + "=" + state.layers[k]).join(",") : "",
  ].join("|");
}

function _cvPatchFlow(el, state){
  if (!el) return;
  const html = _cvFlowInner(state);
  if (typeof el.querySelector === "function" && typeof el.setAttribute === "function"){
    if (el._cvFlowHtml === html) return;
    el.innerHTML = html;
    el._cvFlowHtml = html;
  } else if (el._cvHtml !== html){
    el.innerHTML = html;
    el._cvHtml = html;
  }
}

function _cvPatchTrend(el, state){
  if (!el) return;
  const html = _cvTrendInner(state);
  if (typeof el.querySelector === "function" && typeof el.setAttribute === "function"){
    if (el._cvTrendHtml === html) return;
    el.innerHTML = html;
    el._cvTrendHtml = html;
  } else if (el._cvHtml !== html){
    el.innerHTML = html;
    el._cvHtml = html;
  }
}

function setContextVizMode(mode){
  _cvMode = mode === "grid400" ? "grid400" : "treemap";
  try { localStorage.setItem("lxContextVizMode", _cvMode); } catch (e) { /* storage unavailable */ }
  contextVizRefresh();
}

// Keyed, signature-short-circuited Hero refresh. Streaming text deltas that do
// not change phase/usage/context/tools/trim/mode return after one string compare.
function contextVizRefresh(){
  if (typeof document === "undefined" || !document || document.hidden) return false;
  const state = _cvCurrentState();
  const sig = _cvRefreshSig(state);
  if (sig === _cvLastRefreshSig) return false;
  const get = id => (typeof document.getElementById === "function" ? document.getElementById(id) : null);
  const root = get("lx-context-viz");
  if (root && root._cvRefreshSig === sig){ _cvLastRefreshSig = sig; return false; }
  const flowEl = get("lx-hero-flow");
  const ctxEl = get("lx-hero-ctx");
  const trendEl = get("lx-hero-trend");
  if (!flowEl && !ctxEl && !trendEl) return false;
  if (flowEl) _cvPatchFlow(flowEl, state);
  if (ctxEl) _cvPatchContextCard(ctxEl, state);
  if (trendEl) _cvPatchTrend(trendEl, state);
  _cvLastRefreshSig = sig;
  if (root){
    try { root._cvRefreshSig = sig; } catch (e) { /* frozen node */ }
    if (_cvFocusKey) _cvSetFocus(root, _cvFocusKey);
  }
  return true;
}
