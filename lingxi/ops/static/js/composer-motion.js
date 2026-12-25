// lingxi dashboard — the composer's soft caret: a thin primary bar that
// snap-predicts fast typing, glides to pointer moves, leaves a short trail
// on key jumps, blinks for a while and then rests solid. Mirrors Alma's
// prompt caret in browser primitives only (CSS transitions + WAAPI trails),
// while honouring Lingxi's Reduce motion switch.
//
// The real <textarea> keeps focus, IME, undo, selection and accessibility.
// A hidden same-metrics mirror measures the insertion point; the decorative
// caret layer only paints beside it.

const LX_CARET_METRICS = {
  fastMs: 120,
  predictMax: 2,
  glideMs: 120,
  glideEase: "cubic-bezier(0.22, 1, 0.36, 1)",
  trailMs: 180,
  trailMaxW: 96,
  trailGapMs: 32,
  blinkMs: 1200,
  restMs: 8000,
};

function lxCaretRunes(s){
  // Code points, not UTF-16 units: a family emoji must count as one.
  return Array.from(String(s == null ? "" : s)).length;
}

function lxCaretNewlines(s){
  const m = String(s == null ? "" : s).match(/\n/g);
  return m ? m.length : 0;
}

// Classifies a text edit. `since` is ms since the previous text edit, or -1
// when this is the first edit in the composer session.
function lxCaretTypedMove(prev, next, since){
  const a = String(prev == null ? "" : prev), b = String(next == null ? "" : next);
  const delta = lxCaretRunes(b) - lxCaretRunes(a);
  const fast = Number.isFinite(since) && since > 0 && since < LX_CARET_METRICS.fastMs;
  const small = delta !== 0 && Math.abs(delta) <= LX_CARET_METRICS.predictMax;
  const sameLines = lxCaretNewlines(a) === lxCaretNewlines(b);
  if (fast && small && sameLines) return "typed";
  if (delta < 0) return "key";
  return "pointer";
}

function lxCaretTrailGeometry(fromX, toX){
  const dx = Number(toX) - Number(fromX);
  if (!Number.isFinite(dx) || Math.abs(dx) < 1) return null;
  const right = dx > 0;
  const width = Math.min(Math.abs(dx), LX_CARET_METRICS.trailMaxW);
  if (width < 2) return null;
  return {x: right ? Number(toX) - width : Number(toX), width, right};
}

function lxCaretCalm(){
  try { if (typeof motionCalm === "function") return motionCalm(); } catch(e){}
  try {
    if (typeof window !== "undefined" && window && typeof window.matchMedia === "function")
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch(e){}
  return false;
}

function lxCaretMirrorStyle(ta, mirror){
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(ta) : null;
  if (!cs) return null;
  const props = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant",
    "fontKerning", "letterSpacing", "wordSpacing", "lineHeight", "textTransform",
    "textIndent", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "tabSize", "whiteSpace", "overflowWrap", "wordBreak", "boxSizing"];
  for (let i = 0; i < props.length; i++) mirror.style[props[i]] = cs[props[i]];
  mirror.style.border = "0";
  mirror.style.width = Math.max(0, ta.clientWidth) + "px";
  mirror.style.height = "auto";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.boxSizing = "border-box";
  mirror.style.position = "absolute";
  mirror.style.left = "0";
  mirror.style.top = "0";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  return cs;
}

// The insertion point's position in the composer's coordinate space.
function lxCaretMeasurePoint(ta, mirror, pos, cs){
  const text = String(ta.value == null ? "" : ta.value);
  const at = Math.max(0, Math.min(text.length, pos));
  mirror.textContent = "";
  mirror.appendChild(document.createTextNode(text.slice(0, at)));
  const mark = document.createElement("span");
  mark.textContent = "\u200b";
  mirror.appendChild(mark);
  mirror.appendChild(document.createTextNode(text.slice(at) + "\u200b"));
  const mr = mirror.getBoundingClientRect();
  const r = mark.getBoundingClientRect();
  const fs = parseFloat(cs.fontSize) || 14;
  let lh = parseFloat(cs.lineHeight);
  if (!Number.isFinite(lh)) lh = fs * 1.45;
  const h = fs * 1.2;
  const x = r.left - mr.left - (ta.scrollLeft || 0);
  const y = r.top - mr.top - (ta.scrollTop || 0) + (lh - h) / 2;
  return {x, y, h, lineH: lh};
}

function initComposerMotion(ta){
  if (!ta || ta._lxCaret || typeof document === "undefined" || !document.createElement) return null;
  if (!ta.parentNode || typeof ta.parentNode.insertBefore !== "function") return null;
  const wrap = document.createElement("div");
  wrap.className = "lx-input-wrap";
  ta.parentNode.insertBefore(wrap, ta);
  wrap.appendChild(ta);
  const layer = document.createElement("div");
  layer.className = "lx-native-caret-layer";
  layer.setAttribute("aria-hidden", "true");
  const caret = document.createElement("div");
  caret.className = "lx-caret";
  caret.setAttribute("aria-hidden", "true");
  layer.appendChild(caret);
  wrap.appendChild(layer);
  const mirror = document.createElement("div");
  mirror.className = "lx-input-mirror";
  mirror.setAttribute("aria-hidden", "true");
  wrap.appendChild(mirror);
  wrap.classList.add("has-lx-caret");

  const M = LX_CARET_METRICS;
  let lastText = ta.value;
  let lastInputAt = -1;
  let pendingKind = "";
  let placed = false;
  let lastX = 0, lastY = 0, caretH = 16;
  let visible = false;
  let composing = false;
  let lastTrailAt = -Infinity;
  let blinkRestTimer = 0;
  let frame = 0;
  let pointerDown = false;
  let wasPointer = false;

  function canMeasure(){
    try {
      return document.activeElement === ta && ta.selectionStart != null &&
        ta.selectionStart === ta.selectionEnd && !composing;
    } catch(e){ return false; }
  }

  function setVisible(on){
    if (visible === on) return;
    visible = on;
    if (on){
      caret.classList.add("is-visible");
      restartBlink();
    } else {
      clearTimeout(blinkRestTimer);
      caret.classList.remove("is-visible", "is-blinking", "is-rest");
    }
  }

  function restartBlink(){
    clearTimeout(blinkRestTimer);
    if (lxCaretCalm()){
      caret.classList.remove("is-blinking");
      caret.classList.add("is-rest");
      return;
    }
    caret.classList.remove("is-blinking", "is-rest");
    // Restart the CSS animation from 1 so it is visible while typing.
    try { void caret.offsetWidth; } catch(e){}
    caret.classList.add("is-blinking");
    blinkRestTimer = setTimeout(function(){
      caret.classList.remove("is-blinking");
      caret.classList.add("is-rest");
    }, M.restMs);
  }

  function addTrail(fromX, toX, y){
    if (lxCaretCalm()) return;
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    if (now - lastTrailAt < M.trailGapMs) return;
    const g = lxCaretTrailGeometry(fromX, toX);
    if (!g) return;
    lastTrailAt = now;
    const el = document.createElement("i");
    el.className = "lx-caret-trail " + (g.right ? "to-right" : "to-left");
    el.setAttribute("aria-hidden", "true");
    el.style.left = g.x.toFixed(2) + "px";
    el.style.top = y.toFixed(2) + "px";
    el.style.width = g.width.toFixed(2) + "px";
    el.style.height = caretH.toFixed(2) + "px";
    layer.insertBefore(el, caret);
    if (typeof el.animate === "function"){
      const anim = el.animate([
        {transform: "scaleX(1)", opacity: 0.6},
        {transform: "scaleX(0)", opacity: 0},
      ], {duration: M.trailMs, easing: M.glideEase});
      const done = function(){ try { el.remove(); } catch(e){} };
      if (anim){ anim.onfinish = done; anim.oncancel = done; }
      setTimeout(done, M.trailMs + 240);
    } else {
      el.remove();
    }
    const live = layer.querySelectorAll(".lx-caret-trail");
    while (live.length > 12){ live[0].remove(); }
  }

  function place(nx, ny, glide){
    caret.style.height = caretH.toFixed(2) + "px";
    const tx = "translate3d(" + nx.toFixed(2) + "px," + ny.toFixed(2) + "px,0)";
    const calm = lxCaretCalm();
    if (glide && !calm){
      if (!caret.classList.contains("is-gliding")){
        caret.classList.add("is-gliding");
        try { void caret.offsetWidth; } catch(e){}
      }
    } else {
      caret.classList.remove("is-gliding");
    }
    caret.style.transform = tx;
    lastX = nx; lastY = ny; placed = true;
  }

  function measure(){
    frame = 0;
    if (!canMeasure()){
      if (placed) caret.classList.remove("is-gliding");
      setVisible(false);
      pendingKind = "";
      pointerDown = false;
      return;
    }
    if (ta.value !== lastText){
      // A programmatic clear (sendChat) or a voice fill does not fire input.
      // Rebase without inventing fast-typing prediction, and start over from
      // the empty field instead of gliding from the old end position.
      lastText = ta.value;
      lastInputAt = -1;
      pendingKind = "other";
      if (!ta.value) placed = false;
    }
    const cs = lxCaretMirrorStyle(ta, mirror);
    if (!cs) return;
    const pt = lxCaretMeasurePoint(ta, mirror, ta.selectionStart, cs);
    caretH = pt.h;
    let kind = pendingKind;
    pendingKind = "";
    const wasPointerDown = pointerDown || wasPointer;
    pointerDown = false; wasPointer = false;
    if (!kind) kind = "other";
    if (!placed){
      place(pt.x, pt.y, false);
    } else {
      const sameLine = Math.abs(pt.y - lastY) < 0.5;
      const dx = pt.x - lastX;
      if (sameLine && Math.abs(dx) >= 1 && (kind === "key" || kind === "pointer"))
        addTrail(lastX, pt.x, lastY);
      const glide = sameLine && kind === "pointer" && Math.abs(dx) >= 1;
      place(pt.x, pt.y, glide);
    }
    setVisible(true);
    if (wasPointerDown) restartBlink();
  }

  function schedule(){
    if (!frame && typeof requestAnimationFrame === "function"){
      frame = requestAnimationFrame(measure);
    }
  }

  function onInput(){
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    const next = ta.value;
    if (next !== lastText){
      const since = lastInputAt >= 0 ? now - lastInputAt : -1;
      pendingKind = lxCaretTypedMove(lastText, next, since);
      lastText = next;
      lastInputAt = now;
      restartBlink();
    }
    schedule();
  }

  function onKeyDown(ev){
    const k = ev && ev.key;
    if (k === "ArrowLeft" || k === "ArrowRight" || k === "ArrowUp" || k === "ArrowDown" ||
        k === "Home" || k === "End" || k === "PageUp" || k === "PageDown"){
      pendingKind = "key";
      restartBlink();
      schedule();
    }
  }

  function onPointerDown(){
    pointerDown = true; wasPointer = true;
    pendingKind = "pointer";
    restartBlink();
    schedule();
  }

  function onSelection(){
    if (document.activeElement === ta) schedule();
  }
  function onFocus(){
    pendingKind = "other";
    schedule();
    restartBlink();
    setVisible(canMeasure());
  }
  function onBlur(){ setVisible(false); }
  function onCompositionStart(){ composing = true; setVisible(false); }
  function onCompositionEnd(){
    composing = false; pendingKind = "other"; lastText = ta.value;
    lastInputAt = -1; schedule(); restartBlink();
  }

  ta.addEventListener("input", onInput);
  ta.addEventListener("keydown", onKeyDown);
  ta.addEventListener("keyup", onSelection);
  ta.addEventListener("pointerdown", onPointerDown);
  ta.addEventListener("pointerup", onSelection);
  ta.addEventListener("focus", onFocus);
  ta.addEventListener("blur", onBlur);
  ta.addEventListener("select", onSelection);
  ta.addEventListener("scroll", schedule);
  ta.addEventListener("compositionstart", onCompositionStart);
  ta.addEventListener("compositionend", onCompositionEnd);
  document.addEventListener("selectionchange", onSelection);
  if (typeof window !== "undefined" && window && typeof window.addEventListener === "function"){
    window.addEventListener("resize", schedule);
  }
  try {
    if (typeof ResizeObserver === "function"){
      new ResizeObserver(function(){ schedule(); }).observe(ta);
    }
  } catch(e){}
  try {
    if (typeof onMotionCalmChange === "function") onMotionCalmChange(function(){
      layer.querySelectorAll(".lx-caret-trail").forEach(n => n.remove());
      lastTrailAt = -Infinity;
      if (visible) restartBlink();
      schedule();
    });
  } catch(e){}
  try {
    document.addEventListener("visibilitychange", function(){
      if (document.hidden){
        clearTimeout(blinkRestTimer);
        caret.classList.remove("is-blinking");
      } else if (visible && !lxCaretCalm()){
        restartBlink();
      }
    });
  } catch(e){}

  const api = {
    refresh: schedule,
    destroy: function(){
      try { if (frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); } catch(e){}
      clearTimeout(blinkRestTimer);
      try { document.removeEventListener("selectionchange", onSelection); } catch(e){}
    },
  };
  ta._lxCaret = api;
  return api;
}
