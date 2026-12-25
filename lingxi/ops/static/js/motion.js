// lingxi dashboard — motion discipline, frame batching and the read-only
// YiDianTong spark glyph. Classic script, zero dependencies, no timers.
//
// Status glyph observers only read state; they never fetch, await or run an
// idle animation loop. CSS owns every duration and colour token.

var lxMotionBooted = false;
var lxMotionMql = null;
var lxMotionListeners = [];
var lxMotionBatchers = [];

function motionHidden(){
  try {
    if (typeof document !== "undefined" && document){
      if (document.hidden === true) return true;
      if (document.visibilityState === "hidden") return true;
    }
  } catch(e){}
  return false;
}

function motionCalm(){
  try {
    if (typeof window !== "undefined" && window && typeof window.matchMedia === "function"){
      if (!lxMotionMql) lxMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");
      if (lxMotionMql && lxMotionMql.matches) return true;
    }
  } catch(e){}
  try {
    if (typeof document !== "undefined" && document && document.documentElement){
      const el = document.documentElement;
      const mode = el.dataset ? el.dataset.motion : (typeof el.getAttribute === "function" ? el.getAttribute("data-motion") : null);
      if (mode === "reduce" || mode === "calm") return true;
      if (mode === "full" || mode === "normal" || mode === "no-preference") return false;
    }
  } catch(e){}
  try {
    if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function"){
      const saved = localStorage.getItem("lingxi-motion");
      if (saved === "reduce" || saved === "calm") return true;
    }
  } catch(e){}
  return false;
}

function lxMotionNotify(){
  const ev = {calm: motionCalm(), hidden: motionHidden()};
  const listeners = lxMotionListeners.slice();
  for (let i = 0; i < listeners.length; i++){
    try { listeners[i](ev); } catch(e){}
  }
  const batchers = lxMotionBatchers.slice();
  for (let i = 0; i < batchers.length; i++){
    try { batchers[i]._lxMotionChange(ev); } catch(e){}
  }
  try {
    if (typeof document !== "undefined" && document && typeof document.dispatchEvent === "function" && typeof CustomEvent === "function"){
      document.dispatchEvent(new CustomEvent("lx-motion-change", {detail: ev}));
    }
  } catch(e){}
}

function applyMotionPref(reduce){
  const calm = reduce === true || reduce === "reduce" || reduce === "calm" || reduce === "1" || reduce === 1;
  try {
    if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.setItem === "function"){
      localStorage.setItem("lingxi-motion", calm ? "reduce" : "full");
    }
  } catch(e){}
  try {
    if (typeof document !== "undefined" && document && document.documentElement){
      const el = document.documentElement;
      const val = calm ? "reduce" : "full";
      if (el.dataset) el.dataset.motion = val;
      if (typeof el.setAttribute === "function") el.setAttribute("data-motion", val);
    }
  } catch(e){}
  lxMotionNotify();
  return motionCalm();
}

function setMotionPref(pref){ return applyMotionPref(pref); }

function onMotionCalmChange(fn){
  if (typeof fn !== "function") return function(){};
  lxMotionListeners.push(fn);
  lxMotionBoot();
  return function(){
    const i = lxMotionListeners.indexOf(fn);
    if (i >= 0) lxMotionListeners.splice(i, 1);
  };
}

function lxMotionBoot(){
  if (lxMotionBooted) return;
  lxMotionBooted = true;
  try {
    if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function"){
      const saved = localStorage.getItem("lingxi-motion");
      if ((saved === "reduce" || saved === "full") && typeof document !== "undefined" && document && document.documentElement){
        const el = document.documentElement;
        const hasMode = el.dataset ? el.dataset.motion : (typeof el.getAttribute === "function" ? el.getAttribute("data-motion") : null);
        if (!hasMode){
          if (el.dataset) el.dataset.motion = saved;
          if (typeof el.setAttribute === "function") el.setAttribute("data-motion", saved);
        }
      }
    }
  } catch(e){}
  try {
    if (typeof window !== "undefined" && window && typeof window.matchMedia === "function"){
      lxMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");
      if (lxMotionMql){
        if (typeof lxMotionMql.addEventListener === "function") lxMotionMql.addEventListener("change", lxMotionNotify);
        else if (typeof lxMotionMql.addListener === "function") lxMotionMql.addListener(lxMotionNotify);
      }
    }
  } catch(e){}
  try {
    if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
      document.addEventListener("visibilitychange", lxMotionNotify);
    }
  } catch(e){}
  try {
    if (typeof window !== "undefined" && window && typeof window.addEventListener === "function"){
      window.addEventListener("storage", function(ev){
        try {
          if (ev && ev.key && ev.key !== "lingxi-motion") return;
          const val = ev && ev.newValue;
          if ((val === "reduce" || val === "full") && document && document.documentElement){
            const el = document.documentElement;
            if (el.dataset) el.dataset.motion = val;
            if (typeof el.setAttribute === "function") el.setAttribute("data-motion", val);
          }
        } catch(e){}
        lxMotionNotify();
      });
    }
  } catch(e){}
}

// Coalesce high-frequency work into at most one animation frame. Hidden pages
// never schedule rAF: the pending value waits and is reconciled once on return.
// Calm mode skips animation frames and lands the latest value immediately.
function createFrameBatcher(fn){
  if (typeof fn !== "function") fn = function(){};
  let pending = false;
  let pendingVal;
  let frameId = 0;
  let disposed = false;

  function cancelFrame(){
    if (frameId && typeof cancelAnimationFrame === "function"){
      try { cancelAnimationFrame(frameId); } catch(e){}
    }
    frameId = 0;
  }
  function deliver(){
    if (!pending || disposed) return false;
    const val = pendingVal;
    pending = false;
    pendingVal = undefined;
    frameId = 0;
    try { fn(val); } catch(e){}
    return true;
  }
  function request(){
    if (!pending || disposed) return;
    if (motionHidden()){ cancelFrame(); return; }
    if (motionCalm() || typeof requestAnimationFrame !== "function"){ deliver(); return; }
    if (frameId) return;
    frameId = requestAnimationFrame(function(){ frameId = 0; deliver(); });
  }

  const api = {
    schedule: function(val){ if (disposed) return api; pending = true; pendingVal = val; request(); return api; },
    flush: function(){ cancelFrame(); if (pending) deliver(); return api; },
    cancel: function(){ cancelFrame(); pending = false; pendingVal = undefined; return api; },
    pending: function(){ return pending; },
    dispose: function(){
      api.cancel();
      disposed = true;
      const i = lxMotionBatchers.indexOf(api);
      if (i >= 0) lxMotionBatchers.splice(i, 1);
    },
    _lxMotionChange: function(ev){
      if (disposed) return;
      if (ev && ev.hidden){ cancelFrame(); return; }
      if (pending) deliver();
    },
  };
  lxMotionBatchers.push(api);
  lxMotionBoot();
  return api;
}

function statusShownMs(text, baseMs){
  const base = Number.isFinite(Number(baseMs)) ? Number(baseMs) : 3200;
  const len = String(text == null ? "" : text).length;
  return Math.max(base, Math.min(len * 80, 15000));
}

function lxSparkPhaseKey(phase){
  const p = String(phase == null ? "idle" : phase);
  if (p === "submitting" || p === "awaiting") return "awaiting";
  if (p === "reasoning" || p === "streaming" || p === "acting" || p === "replaying" || p === "done" || p === "error") return p;
  return "idle";
}
function lxSparkPhaseName(phase){
  const p = String(phase == null ? "idle" : phase);
  if (p === "submitting" || p === "awaiting" || p === "reasoning" || p === "streaming" || p === "acting" || p === "replaying" || p === "done" || p === "error") return p;
  return "idle";
}
function lxSparkClass(phase){
  const key = lxSparkPhaseKey(phase);
  const name = lxSparkPhaseName(phase);
  let cls = "lx-spark lx-spark-" + key;
  if (name !== key) cls += " lx-spark-" + name;
  if (motionCalm()) cls += " lx-spark-calm";
  return cls;
}
function lxSparkEsc(v){
  return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){
    return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];
  });
}

function lxSparkHtml(phase){
  const name = lxSparkPhaseName(phase);
  const calm = motionCalm();
  return '<span class="' + lxSparkEsc(lxSparkClass(name)) + '" data-phase="' + lxSparkEsc(name)
    + '" data-calm="' + (calm ? "1" : "0") + '" aria-hidden="true">'
    + '<svg class="lx-spark-svg" viewBox="0 0 100 100" focusable="false" aria-hidden="true">'
    + '<path class="lx-spark-star" d="M50 3 L57.5 42.5 L97 50 L57.5 57.5 L50 97 L42.5 57.5 L3 50 L42.5 42.5 Z"/>'
    + '<circle class="lx-spark-core" cx="50" cy="50" r="4.5"/>'
    + '</svg></span>';
}

function lxSparkPatch(el, phase){
  if (!el) return el;
  try {
    const name = lxSparkPhaseName(phase);
    const cls = lxSparkClass(name);
    el.className = cls;
    if (typeof el.setAttribute === "function"){
      el.setAttribute("class", cls);
      el.setAttribute("data-phase", name);
      el.setAttribute("data-calm", motionCalm() ? "1" : "0");
      el.setAttribute("aria-hidden", "true");
    }
    if (el.dataset){
      el.dataset.phase = name;
      el.dataset.calm = motionCalm() ? "1" : "0";
    }
  } catch(e){}
  return el;
}

try { lxMotionBoot(); } catch(e){}
