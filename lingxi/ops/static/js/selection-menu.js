// lingxi dashboard — WP-D unobstructed text-selection quick menu.
// Classic <script>. Pure geometry helper selectionMenuPosition() is Node-VM safe.
//
// Selection is read from #docklog and #lx-wb-body only, never from inputs.
// The menu is placed fully above the selection's line envelope when it fits,
// otherwise fully below it; if neither fits its height is bounded to the free
// band (or it moves beside the selection), so the two rectangles never overlap.

function selectionMenuPosition(selRect, viewport, menuSize){
  var sel = selRect || {}, vp = viewport || {}, ms = menuSize || {};
  function n(v, fallback){
    var x = Number(v);
    return Number.isFinite(x) ? x : fallback;
  }
  var vw = n(vp.width, n(vp.w, n(vp.vw, 1024)));
  var vh = n(vp.height, n(vp.h, n(vp.vh, 768)));
  if (vw <= 0) vw = 1024;
  if (vh <= 0) vh = 768;
  var mw0 = Math.max(0, n(ms.width, n(ms.w, 260)));
  var mh0 = Math.max(0, n(ms.height, n(ms.h, 40)));
  var st = n(sel.top, n(sel.y, 0));
  var sb = n(sel.bottom, st + Math.max(0, n(sel.height, 0)));
  var sl = n(sel.left, n(sel.x, 0));
  var sr = n(sel.right, sl + Math.max(0, n(sel.width, 0)));
  var GAP = 8, MARGIN = 8;

  var width = Math.min(mw0, Math.max(0, vw - 2 * MARGIN));
  var height = Math.min(mh0, Math.max(0, vh - 2 * MARGIN));
  var left = Math.max(MARGIN, Math.min(sl, Math.max(MARGIN, vw - MARGIN - width)));
  var top = MARGIN;
  var placement = "below";

  var fitsAbove = st - GAP - mh0 >= MARGIN;
  var fitsBelow = sb + GAP + mh0 <= vh - MARGIN;
  if (fitsAbove){
    placement = "above";
    top = st - GAP - mh0;
    height = mh0;
  } else if (fitsBelow){
    placement = "below";
    top = sb + GAP;
    height = mh0;
  } else {
    // Neither full placement fits. Use the larger free band above/below and
    // bound the menu to it; this keeps its rect disjoint from the selection.
    var above = st - GAP - MARGIN;
    var below = vh - MARGIN - (sb + GAP);
    if (above > 0 && above >= below){
      placement = "above-tight";
      height = Math.min(mh0, above);
      top = st - GAP - height;
    } else if (below > 0){
      placement = "below-tight";
      height = Math.min(mh0, below);
      top = sb + GAP;
    } else {
      // A selection taller than the viewport: go beside it if there is room.
      var rightSpace = vw - MARGIN - (sr + GAP);
      var leftSpace = sl - GAP - MARGIN;
      if (rightSpace > 0 || leftSpace > 0){
        width = Math.min(mw0, Math.max(rightSpace, leftSpace));
        height = Math.min(mh0, Math.max(0, vh - 2 * MARGIN));
        if (rightSpace >= leftSpace){ placement = "right"; left = sr + GAP; }
        else { placement = "left"; left = sl - GAP - width; }
        top = Math.max(MARGIN, Math.min(st, Math.max(MARGIN, vh - MARGIN - height)));
      } else {
        // Degenerate: the selection covers the whole viewport. A zero-area
        // rect at the corner cannot intersect it; callers may then skip it.
        placement = "none";
        width = 0; height = 0; left = 0; top = 0;
      }
    }
  }
  // Keep the rect inside the viewport horizontally. For above/below the top is
  // already guaranteed inside; for side placements it was clamped above.
  if (placement !== "none"){
    left = Math.max(0, Math.min(left, Math.max(0, vw - width)));
    if (placement !== "above" && placement !== "above-tight"){
      top = Math.max(0, Math.min(top, Math.max(0, vh - height)));
    }
  }
  return {
    left: left, top: top, width: width, height: height,
    right: left + width, bottom: top + height, placement: placement
  };
}

var LX_WB_SELECTION = (function(){
  "use strict";
  var state = {
    inited: false, pointerDown: false, menu: null, card: null,
    snapshot: null, abort: null, busy: false, action: "", lastResult: ""
  };
  var GAP = 8, MARGIN = 8;
  var CONTAINERS = "#docklog, #lx-wb-body";

  function zh(){ return typeof langZh === "function" && !!langZh(); }
  function hasDom(){ return typeof document !== "undefined" && !!document; }
  function L(en, zz){ return zh() ? zz : en; }

  function inContainer(node){
    if (!node) return null;
    var el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.closest) return null;
    return el.closest(CONTAINERS);
  }
  function insideEditable(node){
    if (!node) return false;
    var el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.closest) return false;
    return !!el.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']");
  }
  function envelope(rects, fallback){
    var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (var i = 0; i < rects.length; i++){
      var r = rects[i];
      if (!r || (!r.width && !r.height)) continue;
      left = Math.min(left, r.left); top = Math.min(top, r.top);
      right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
    }
    if (!Number.isFinite(left)) return fallback;
    return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
  }

  function hideAll(){
    if (state.menu){ state.menu.remove(); state.menu = null; }
    if (state.card){ state.card.remove(); state.card = null; }
    if (state.abort){ try { state.abort.abort(); } catch (e) { /* ignore */ } state.abort = null; }
    state.snapshot = null;
    state.busy = false;
    state.lastResult = "";
  }
  function hideMenu(){
    if (state.menu){ state.menu.remove(); state.menu = null; }
    state.snapshot = null;
  }

  function readSelection(){
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return null;
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var range = sel.getRangeAt(0);
    var text = sel.toString();
    if (typeof text !== "string") return null;
    if (text.length < 2 || text.length > 4000) return null;
    if (!text.trim()) return null;
    if (!inContainer(sel.anchorNode) && !inContainer(sel.focusNode)) return null;
    if (insideEditable(sel.anchorNode) || insideEditable(sel.focusNode)) return null;
    var rects = [];
    if (typeof range.getClientRects === "function") rects = Array.prototype.slice.call(range.getClientRects());
    var box = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    var rect = envelope(rects, box);
    if (!rect || !Number.isFinite(rect.top)) return null;
    return { text: text, rect: rect, range: range };
  }

  function placeAt(el, rect, selRect, viewport, size){
    var pos = selectionMenuPosition(selRect, viewport, size);
    if (pos.placement === "none"){ return false; }
    el.style.left = pos.left + "px";
    el.style.top = pos.top + "px";
    if (pos.height < size.height) el.style.maxHeight = Math.max(0, pos.height) + "px";
    if (pos.width < size.width) el.style.maxWidth = Math.max(0, pos.width) + "px";
    el.dataset.placement = pos.placement;
    return true;
  }

  function buildMenu(snapshot){
    hideMenu();
    if (!hasDom()) return;
    var m = document.createElement("div");
    m.id = "lx-sel-menu";
    m.className = "lx-sel-menu";
    m.setAttribute("role", "toolbar");
    m.setAttribute("aria-label", L("Selection actions", "划词操作"));
    m.innerHTML =
      '<button type="button" class="lx-sel-btn" data-sel-action="quote" title="' + (zh() ? "引用到输入框" : "Quote into the composer") + '">' + L("Quote", "引用") + '</button>' +
      '<button type="button" class="lx-sel-btn" data-sel-action="side" title="' + (zh() ? "打开侧聊并引用" : "Open Side Chat with this quote") + '">' + L("Ask Side", "侧聊提问") + '</button>' +
      '<button type="button" class="lx-sel-btn" data-sel-action="clue" title="' + (zh() ? "保存为线索" : "Save as a clue") + '">' + L("Save Clue", "存为线索") + '</button>' +
      '<button type="button" class="lx-sel-btn" data-sel-action="explain" title="' + (zh() ? "解释这段文字" : "Explain this text") + '">' + L("Explain", "解释") + '</button>' +
      '<button type="button" class="lx-sel-btn" data-sel-action="translate" title="' + (zh() ? "翻译这段文字" : "Translate this text") + '">' + L("Translate", "翻译") + '</button>';
    document.body.appendChild(m);
    state.menu = m;
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var size = { width: m.offsetWidth || 300, height: m.offsetHeight || 36 };
    if (!placeAt(m, null, snapshot.rect, { width: vw, height: vh }, size)){
      m.remove(); state.menu = null;
    }
  }

  function checkSelection(){
    if (state.pointerDown || state.busy) return;
    if (state.card) return;
    var snap = readSelection();
    if (!snap){ hideMenu(); return; }
    state.snapshot = snap;
    buildMenu(snap);
  }

  function insertTextIntoComposer(text){
    var input = document.getElementById("dmsg");
    if (!input){ if (typeof toast === "function") toast(L("Composer not found", "未找到输入框")); return; }
    var cur = input.value || "";
    var add = String(text || "");
    if (cur && !/\n\s*$/.test(cur)) cur += "\n";
    input.value = cur + add;
    try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    if (typeof autogrow === "function") { try { autogrow(input); } catch (e) { /* ignore */ } }
    try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* ignore */ }
  }
  function quoteToComposer(text){
    var quoted = String(text || "").split(/\r?\n/).map(function(l){ return "> " + l; }).join("\n");
    insertTextIntoComposer(quoted + "\n");
  }
  function copyText(text){
    try {
      if (navigator && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
      else {
        var ta = document.createElement("textarea");
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); } catch (e) { /* ignore */ }
        ta.remove();
      }
    } catch (e) { /* ignore */ }
  }

  function showResult(actionLabel, text, stateKind){
    if (!hasDom() || !state.snapshot) return;
    if (state.card){ state.card.remove(); state.card = null; }
    var card = document.createElement("div");
    card.id = "lx-sel-card";
    card.className = "lx-sel-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", actionLabel);
    card.innerHTML =
      '<div class="lx-sel-card-head"><span class="lx-sel-card-title">' + (typeof esc === "function" ? esc(actionLabel) : actionLabel) + '</span>' +
      '<button type="button" class="lx-sel-x" data-sel-card="close" aria-label="' + L("Close", "关闭") + '">' + L("Close", "关闭") + '</button></div>' +
      '<div class="lx-sel-card-body" data-sel-body>' + text + '</div>' +
      '<div class="lx-sel-card-foot">' +
        '<button type="button" class="lx-sel-btn" data-sel-card="insert"' + (stateKind === "pending" || stateKind === "error" ? " disabled" : "") + '>' + L("Insert", "插入输入框") + '</button>' +
        '<button type="button" class="lx-sel-btn" data-sel-card="copy"' + (stateKind === "pending" || stateKind === "error" ? " disabled" : "") + '>' + L("Copy", "复制") + '</button>' +
      '</div>';
    document.body.appendChild(card);
    state.card = card;
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var size = { width: Math.min(420, vw - 16), height: card.offsetHeight || 160 };
    if (!placeAt(card, null, state.snapshot.rect, { width: vw, height: vh }, size)) card.style.maxHeight = "40vh";
  }
  function setResultBody(html, kind){
    if (!state.card) return;
    var body = state.card.querySelector("[data-sel-body]");
    if (body) body.innerHTML = html;
    var btns = state.card.querySelectorAll("[data-sel-card='insert'], [data-sel-card='copy']");
    for (var i = 0; i < btns.length; i++) btns[i].disabled = kind === "pending" || kind === "error";
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var size = { width: state.card.offsetWidth || 420, height: state.card.offsetHeight || 160 };
    if (state.snapshot) placeAt(state.card, null, state.snapshot.rect, { width: vw, height: vh }, size);
  }
  function runTransform(action){
    if (!state.snapshot || state.busy) return;
    state.busy = true;
    state.action = action;
    var snap = state.snapshot;
    var label = action === "translate" ? L("Translate", "翻译") : L("Explain", "解释");
    hideMenu();
    state.snapshot = snap;
    showResult(label, '<span class="lx-sel-pending">' + L("Thinking...", "正在生成…") + '</span>', "pending");
    if (state.abort){ try { state.abort.abort(); } catch (e) { /* ignore */ } }
    state.abort = typeof AbortController === "function" ? new AbortController() : null;
    var params = { action: action, text: snap.text };
    if (action === "translate") params.target_lang = zh() ? "zh" : "en";
    var p;
    try { p = wbCall("selection.transform", params, state.abort ? { signal: state.abort.signal } : undefined); }
    catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(function(data){
      if (!state.busy || state.snapshot !== snap) return;
      state.busy = false;
      var result = (data && (data.result != null ? data.result : (data.text != null ? data.text : (data.reply != null ? data.reply : (data.output != null ? data.output : (data.content != null ? data.content : "")))))) || "";
      result = String(result);
      state.lastResult = result;
      var rendered = typeof renderMarkdown === "function" ? renderMarkdown(result) : '<pre>' + (typeof esc === "function" ? esc(result) : result) + '</pre>';
      setResultBody(rendered || '<span class="lx-sel-pending">' + L("No result.", "没有返回结果。") + '</span>', "done");
    }).catch(function(err){
      if (err && err.name === "AbortError") return;
      if (!state.busy || state.snapshot !== snap) return;
      state.busy = false;
      var msg = typeof LX_WORKBENCH !== "undefined" && LX_WORKBENCH.errorText ? LX_WORKBENCH.errorText(err) : String(err && err.message || err);
      setResultBody('<span class="lx-sel-error">' + (typeof esc === "function" ? esc(msg) : msg) + '</span>', "error");
    });
  }

  function onAction(action){
    var snap = state.snapshot;
    if (!snap) return;
    if (action === "quote"){
      quoteToComposer(snap.text);
      hideAll();
      return;
    }
    if (action === "side"){
      hideAll();
      var side = (typeof window !== "undefined" && window.LX_WB_SIDECHAT) || null;
      if (side && typeof side.ask === "function"){ try { side.ask(snap.text); return; } catch (e) { /* fall through */ } }
      if (typeof workbenchOpenTab === "function") workbenchOpenTab("sidechat");
      return;
    }
    if (action === "clue"){
      hideAll();
      var clues = (typeof window !== "undefined" && window.LX_WB_CLUES) || null;
      if (clues && typeof clues.saveSelectionQuote === "function"){
        try { clues.saveSelectionQuote(snap.text); return; } catch (e) { /* fall through */ }
      }
      if (typeof toast === "function") toast(L("Clues are not available.", "线索库不可用。"));
      return;
    }
    if (action === "explain" || action === "translate"){
      runTransform(action);
    }
  }

  function bind(){
    if (state.inited) return;
    state.inited = true;
    document.addEventListener("pointerdown", function(e){
      var t = e.target;
      if (state.menu && t && state.menu.contains(t)){ e.preventDefault(); return; }
      if (state.card && t && state.card.contains(t)) return;
      state.pointerDown = true;
      hideAll();
    }, true);
    document.addEventListener("pointerup", function(){
      state.pointerDown = false;
      Promise.resolve().then(checkSelection);
    }, true);
    document.addEventListener("keyup", function(){
      // Keyboard selections (Shift+arrows, Ctrl+A in a message) settle here;
      // readSelection() ignores everything outside #docklog / #lx-wb-body.
      Promise.resolve().then(checkSelection);
    }, true);
    document.addEventListener("mousedown", function(e){
      if (state.menu && e.target && state.menu.contains(e.target)) e.preventDefault();
    });
    document.addEventListener("click", function(e){
      var t = e.target;
      var menuBtn = t && t.closest ? t.closest("[data-sel-action]") : null;
      if (menuBtn){ e.preventDefault(); onAction(menuBtn.getAttribute("data-sel-action")); return; }
      var cardBtn = t && t.closest ? t.closest("[data-sel-card]") : null;
      if (cardBtn){
        e.preventDefault();
        var what = cardBtn.getAttribute("data-sel-card");
        if (what === "close"){ hideAll(); }
        else if (what === "insert"){ insertTextIntoComposer(state.lastResult); hideAll(); }
        else if (what === "copy"){ copyText(state.lastResult); }
        return;
      }
      if (state.card && !(state.card.contains(t))){ hideAll(); return; }
      if (state.menu && !(state.menu.contains(t)) && !(state.snapshot && inContainer(t))) hideAll();
    });
    document.addEventListener("keydown", function(e){
      if (e.key !== "Escape") return;
      if (state.menu || state.card){ e.preventDefault(); e.stopPropagation(); hideAll(); }
    }, true);
    if (typeof window !== "undefined" && window.addEventListener){
      window.addEventListener("scroll", function(){ if (state.menu || state.card) hideAll(); }, true);
      window.addEventListener("resize", function(){ if (state.menu || state.card) hideAll(); });
    }
  }
  function init(){
    if (!hasDom()) return api;
    bind();
    return api;
  }
  var api = {
    init: init, hide: hideAll, hideMenu: hideMenu, check: checkSelection,
    position: selectionMenuPosition, quoteToComposer: quoteToComposer,
    insertIntoComposer: insertTextIntoComposer, copyText: copyText
  };
  return api;
})();

function initSelectionMenu(){ return LX_WB_SELECTION.init(); }
function selectionMenuHide(){ return LX_WB_SELECTION.hide(); }

if (typeof document !== "undefined" && document && typeof document.addEventListener === "function"){
  if (document.readyState === "loading"){
    document.addEventListener("DOMContentLoaded", function(){ try { LX_WB_SELECTION.init(); } catch (e) { /* ignore */ } }, { once: true });
  } else if (typeof window !== "undefined" && window.addEventListener){
    window.addEventListener("load", function(){ try { LX_WB_SELECTION.init(); } catch (e) { /* ignore */ } }, { once: true });
  }
}
