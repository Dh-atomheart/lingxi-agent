// lingxi dashboard — render/refresh loop, resizers/chrome, voice, bootstrap (LOADS LAST).
// Split out of app.js: classic <script>, shared global scope (no build
// step, no modules). Load order + rules: static/README.md.

let activeView = null, activeSub = null;
// The hash keys stay as they are — #settings is linked from graph.js, views.js,
// the README and DEMO-CHECKLIST, and from anyone's bookmark. Only the LABEL
// moved: after the Connections registry took keys, providers and integrations
// out of that page, what remained was two switches that change how a turn runs,
// which is a behaviour, not a setting.
const TITLES = {chat:"Chat & watch",
                observability:"Observability — what each turn did, cost and remembered",
                evals:"Evals — whether a turn or a release was good",
                graph:"Graph workflows — structure around the loop",
                // Keyed by view AND sub for the Arena, now that the sidebar
                // names the two races separately. A single title covering both
                // was right while they hid behind sub-tabs; with two nav rows
                // it reads as a page that does not know which one you clicked.
                compare:"Arena — race models and memory through the same loop",
                "compare/models":"Model race — ten brains, one harness",
                "compare/memory":"Memory race — one brain, five places to put facts",
                settings:"Behaviour — how a turn runs",
                database:"Database — everything Lingxi stores (state.db)"};
const TITLES_ZH = {chat:"对话与追踪",
                   observability:"可观测性 —— 每一轮做了什么、花了多少、记住了什么",
                   evals:"评测 —— 一轮对话或一次发布到底好不好",
                   graph:"工作流 —— 循环之外的结构",
                   compare:"竞技场 —— 让模型和记忆跑同一个循环比一比",
                   "compare/models":"模型竞速 —— 十个大脑，同一个骨架",
                   "compare/memory":"记忆竞速 —— 同一个大脑，五个放事实的地方",
                   settings:"行为 —— 一轮对话怎么跑",
                   database:"数据库 —— Lingxi 存下的一切（state.db）"};
const VIEW_NAMES_ZH = {overview:"概览", gateway:"网关", loop:"主循环", graph:"工作流图",
                       memory:"记忆", tools:"工具", connections:"连接", models:"模型",
                       database:"数据库", settings:"行为", judgment:"评判",
                       observability:"可观测性", evals:"评测", compare:"竞技场", chat:"对话"};
// Is keyboard focus (or a pointer-selected control) inside the view right now?
// The 5s data refresh must not replace #view.innerHTML under it: rebuilding the
// Observability hero would drop the Tiles/400-cell toggle buttons and reset the
// reader's place mid-run. Returns false outside a real document (tests).
function _observabilityHasFocus(){
  try {
    const view = document.getElementById("view");
    const active = document.activeElement;
    if (!view || !active) return false;
    if (active === document.body || active === document.documentElement) return false;
    return view.contains(active);
  } catch(e){ return false; }
}
function _observabilityKeepAlive(){
  const live = typeof RUNFLOW !== "undefined" && RUNFLOW && (RUNFLOW.active || RUNFLOW.replay);
  return !!live || _observabilityHasFocus();
}
// Workbench (WP-D) hides itself on non-chat views so the dock stays the only
// right-hand column there; workbench.js owns the saved preference.
function _syncWorkbenchShell(){
  try {
    if (typeof syncWorkbenchForView === "function") syncWorkbenchForView(activeView || "chat");
  } catch(e){ /* workbench.js not loaded */ }
}
function render(){
  if (!D) return;
  const zh = typeof langZh === "function" && langZh();
  const titles = zh ? TITLES_ZH : TITLES;
  let [hashView, subRaw] = (location.hash||"#chat").slice(1).split("/");
  // #ops is the Observability page's old name (spec 012); it still opens it.
  // Evals were a tab there and are a page of their own now, so the old
  // #observability/evals link lands on #evals.
  if (hashView === "observability" && subRaw === "evals"){
    history.replaceState(null, "", "#evals");
    hashView = "evals"; subRaw = undefined;
  }
  const v = hashView === "ops" ? "observability" : hashView;
  const sub = subRaw || null;
  // FIRST RUN. With no usable provider, every other page is a page about a
  // loop that cannot run a turn -- and the chat box on Overview looks ready
  // and answers APIConnectionError. The gate sends all of them to setup.
  //
  // There is NO exception, not even #models. An earlier version let that one
  // page through, because it is where a key is entered -- and produced a page
  // with no way back, reachable only from a screen it then hid. The provider
  // modal is a global overlay: setup.js opens the very same one, over the
  // gate, so nothing has to be escaped to configure anything.
  //
  // Nothing is stored and nothing is dismissed: the 5s poll refreshes D, and
  // the moment a provider reads as enabled this branch stops being taken.
  // There is no "I set a key" state to get wrong.
  if (needsSetup(D)){
    document.body.classList.add("first-run");
    document.body.classList.remove("mode-chat");
    document.getElementById("title").textContent = zh ? "初始化 Lingxi" : "Set up Lingxi";
    document.getElementById("view").innerHTML = VIEWS.setup(D);
    activeView = "setup"; activeSub = null;
    _syncWorkbenchShell();
    return;
  }
  document.body.classList.remove("first-run");
  const isChatMode = v === "chat" || !v;
  // Direct hash visits to #settings or #models open the secondary Settings modal
  // over the current workspace rather than interrupting Chat.
  if (v === "settings" || v === "models"){
    const tab = v === "models" ? "models" : "behaviour";
    if (typeof openSettingsModal === "function") openSettingsModal(tab);
    history.replaceState(null, "", activeView && activeView !== "settings" && activeView !== "models" ? `#${activeView}` : "#chat");
    if (!activeView) {
      document.body.classList.add("mode-chat");
      document.querySelectorAll("#nav a[data-v]").forEach(a => a.classList.toggle("on", a.dataset.v === "chat"));
      activeView = "chat"; activeSub = null;
      if (typeof renderWorkspaces === "function") renderWorkspaces();
      if (typeof syncChatHeaderTitle === "function") syncChatHeaderTitle();
      if (typeof updateChatTelemetry === "function") updateChatTelemetry();
      if (typeof renderChatWelcome === "function") renderChatWelcome();
    }
    _syncWorkbenchShell();
    return;
  }
  // Legacy observability sub-routes (#overview, #gateway, #loop, #graph) land on
  // the unified Observability workbench and open the matching secondary detail modal.
  const OBS_MODAL_ROUTES = { gateway: "gateway", loop: "loop", graph: "graph" };
  if (v === "overview" || OBS_MODAL_ROUTES[v]){
    const modalSec = OBS_MODAL_ROUTES[v] || null;
    history.replaceState(null, "", "#observability");
    document.body.classList.remove("mode-chat");
    if (typeof syncPrimaryNav === "function") syncPrimaryNav("observability");
    if (typeof renderSubnav === "function") renderSubnav("observability", null);
    if (typeof renderWorkspaces === "function") renderWorkspaces();
    if (typeof renderChatWelcome === "function") renderChatWelcome();
    document.getElementById("title").textContent = titles.observability;
    if (activeView !== "observability" || !animating){
      document.getElementById("view").innerHTML = VIEWS.observability(D, null);
    }
    activeView = "observability"; activeSub = null;
    if (modalSec && typeof openObsModal === "function") openObsModal(modalSec);
    _syncWorkbenchShell();
    return;
  }
  if (v === "observability" && sub && ["turns", "tools", "memory", "spend", "gateway", "loop", "graph"].includes(sub)){
    document.body.classList.remove("mode-chat");
    if (typeof syncPrimaryNav === "function") syncPrimaryNav("observability");
    if (typeof renderSubnav === "function") renderSubnav("observability", null);
    if (typeof renderWorkspaces === "function") renderWorkspaces();
    if (typeof renderChatWelcome === "function") renderChatWelcome();
    document.getElementById("title").textContent = titles.observability;
    if (activeView !== "observability" || !animating){
      document.getElementById("view").innerHTML = VIEWS.observability(D, null);
    }
    activeView = "observability"; activeSub = null;
    history.replaceState(null, "", "#observability");
    if (typeof openObsModal === "function") openObsModal(sub);
    _syncWorkbenchShell();
    return;
  }
  document.body.classList.toggle("mode-chat", isChatMode);
  const view = VIEWS[v] ? v : "overview";
  const subChanged = sub !== activeSub || view !== activeView;
  // Two nav rows can share a view, so a row that names a sub only lights up
  // for that sub. Without the fallback, landing on bare #compare would light
  // NEITHER race and the sidebar would show no current page at all.
  const effSub = sub || (view === "compare" ? "models" : null);
  if (isChatMode){
    document.querySelectorAll("#nav a[data-v]").forEach(a => a.classList.toggle("on", a.dataset.v === "chat"));
    activeView = "chat"; activeSub = null;
    if (typeof renderWorkspaces === "function") renderWorkspaces();
    if (typeof syncChatHeaderTitle === "function") syncChatHeaderTitle();
    if (typeof updateChatTelemetry === "function") updateChatTelemetry();
    if (typeof renderChatWelcome === "function") renderChatWelcome();
  } else {
    if (typeof syncPrimaryNav === "function") syncPrimaryNav(view);
    if (typeof renderSubnav === "function") renderSubnav(view, effSub);
    if (typeof renderWorkspaces === "function") renderWorkspaces();
    // Remove a welcome card left in the dock by a previous #chat visit.
    if (typeof renderChatWelcome === "function") renderChatWelcome();
    document.getElementById("title").textContent = zh
      ? (TITLES_ZH[`${view}/${effSub}`] || TITLES_ZH[view] || VIEW_NAMES_ZH[view] || view)
      : (TITLES[`${view}/${effSub}`] || TITLES[view] || view[0].toUpperCase()+view.slice(1));
    if (view === "overview" || view === "graph" || view === "observability"){
      // don't rebuild mid-animation or the glowing SVG gets wiped.
      // A live or focused Observability page keeps its DOM root across the 5s
      // refresh too: patch the numbers/lists in place instead of replacing the
      // hero (which owns the Tiles/400-cell buttons and their focus).
      const keepObs = view === "observability" && activeView === view && _observabilityKeepAlive();
      if (keepObs){
        if (typeof observeBackgroundPatch === "function") observeBackgroundPatch(D);
        else if (!_observabilityHasFocus() && (activeView !== view || !animating)){
          document.getElementById("view").innerHTML = VIEWS[view](D, sub);
        }
      } else if (activeView !== view || !animating){
        document.getElementById("view").innerHTML = VIEWS[view](D, sub);
      }
    } else if ((view === "memory" || view === "settings" || view === "database" || view === "compare" || view === "models" || view === "connections" || view === "judgment") && editing && !subChanged){
      // don't wipe an in-progress edit on the 5s refresh — but DO switch sub-tabs
      // ("judgment" is here for hover: rebuilding the table mid-hover destroys the
      // element under the pointer, and a native tooltip never gets to appear)
    } else {
      editing = false;
      // Rebuilding #view innerHTML resets the scroll. On a same-view refresh (the
      // 5s poll, a sort click) keep the reader where they were — only jump to top
      // on an actual navigation (subChanged), where top is correct.
      const main = document.querySelector("main");
      const keepScroll = !subChanged && main;
      const y = keepScroll ? main.scrollTop : 0;
      document.getElementById("view").innerHTML = VIEWS[view](D, sub);
      if (keepScroll) main.scrollTop = y;
    }
    activeView = view; activeSub = sub;
  }
  _syncWorkbenchShell();
  const setBadge = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  setBadge("n-gw", (D.chat_log||[]).length || "");
  setBadge("n-loop", D.stats.turns || "");
  setBadge("n-graph", (D.graph && (D.graph.stats.quick + D.graph.stats.full)) || "");
  setBadge("n-mem", (D.facts.length + D.episodes.length) || "");
  setBadge("n-tools", (D.tools && Array.isArray(D.tools.catalog) ? D.tools.catalog.length : 0) || "");
  setBadge("n-db", (D.db && D.db.all_tables.length) || "");
  setBadge("n-obs", D.stats.tool_errors || "");
}
let lastFetch = Date.now();
let lastCompareLoad = 0;   // throttle the Compare scoreboard self-heal to ~5s
// Marks a request as a timer's poll, not a person doing something — the
// hosted gateway (group E) reads this to decide whether a request counts as
// activity, so a background tab can't hold a container awake forever.
const BG = {"X-Lingxi-Background": "1"};
// Set for the duration of a timer-driven refresh() (and reset in its
// `finally`), so a fetch scheduled as a *side effect* of that refresh's
// render() — e.g. loadAddModels's setTimeout in models.js — can tell it
// wasn't a person opening a tab, without threading a parameter through
// render()/VIEWS. Read it synchronously (or capture it into a local at
// schedule time); it is only meaningful while that refresh's own synchronous
// call chain is still running.
let bgRefresh = false;
// Defer a load out of a render and carry that render's provenance with it.
// The capture has to happen HERE, synchronously, while the render that
// scheduled it is still on the stack: by the time the timeout runs, refresh()
// has hit its `finally` and bgRefresh is false again, so reading it inside
// the callback would mark every timer-driven load as a person opening a tab.
// Three views made this same capture by hand; one of them getting it wrong is
// silent, so there is one copy of it.
function deferBg(load){
  const bg = bgRefresh;
  setTimeout(() => load(bg), 0);
}
let paused = false, pausedMsg = "";   // set by a "paused" reply; see handleNotOk
function tickLive(){
  const sub = document.getElementById("sub");
  if (!sub || !D) return;
  if (paused){
    // Only surface the status line when a hosted container is paused.
    sub.hidden = false;
    sub.innerHTML = `<span class="live paused">${esc(pausedMsg)}</span>`;
    return;
  }
  sub.hidden = true;
  if (sub.innerHTML) sub.innerHTML = "";
  // Quiet watchdog: a "live" run whose last real event is 4s old is not
  // streaming. Update only the freshness label and pause the pulse in place;
  // never rebuild the hero from this 1s text tick.
  const rf = typeof RUNFLOW !== "undefined" ? RUNFLOW : null;
  if (rf){
    const heroStage = document.querySelectorAll("#lx-hero-flow .lx-hf-stage");
    const fresh = document.querySelector(".lx-hero-freshness");
    const base = rf.lastEventAt || rf.acceptedAt || rf.startedAt || 0;
    const age = base ? Date.now() - base : 0;
    if (rf.active && !rf.replay && base && age >= 4000){
      const zh = typeof langZh === "function" && langZh();
      if (fresh) fresh.textContent = zh ? `最近事件 ${Math.floor(age / 1000)} 秒前` : `Last event ${Math.floor(age / 1000)}s ago`;
      heroStage.forEach(el => el.classList.add("is-quiet"));
    } else if (rf.active && !rf.replay && base){
      heroStage.forEach(el => el.classList.remove("is-quiet"));
      if (fresh) fresh.textContent = "";
    } else {
      heroStage.forEach(el => el.classList.remove("is-quiet"));
    }
  }
}
let dockRestored = false;
async function restoreDock(background = false){
  // On page load the dock is empty even though the current thread has messages
  // — restore them so a refresh never looks like it lost the chat.
  // `background` is threaded because refresh() below reaches this on the FIRST
  // refresh of any kind, timer-driven included (a 5s poll that lands before
  // the first one finished). Untagged, that request would read as a person
  // opening the dock and hold a hosted container awake.
  dockRestored = true;
  const sid = D && D.current_session;
  if (!sid || CHAT.length || sessionChange) return;   // a new chat is opening: leave it empty
  await loadThreadInto(sid, {setSession: true, background});
}
// A reply whose body is {"code": "paused", "error": "…"} — the hosted
// container went idle and needs a real user action to wake it. Any other
// non-2xx (a 401 from an expired session included) just keeps the last data:
// it used to reassign D unconditionally, so one bad response blanked the
// whole dashboard.
async function handleNotOk(res){
  let body = null;
  try { body = await res.json(); } catch(e){ /* not JSON — nothing to read */ }
  if (body && body.code === "paused"){
    paused = true;
    pausedMsg = body.error || ((typeof langZh === "function" && langZh())
      ? "已暂停。发一条消息唤醒它。"
      : "Paused. Send a message to wake it.");
    stopTimers();
  }
  tickLive();
}
// The ONE place `paused` is cleared, so every route out of the paused state
// is this one. Paused means FROZEN: both polls are stopped and the 1s tick
// re-asserts the sentence, so Memory, Facts, Sessions, Stats, the model chip
// and the harness animation all hold pre-pause data until something clears
// it. Missing one route out is not a cosmetic bug — it shipped once as a
// banner reading "Paused. Send a message to wake it." while the assistant
// was visibly answering the message that was supposed to wake it.
function resumeLive(){
  if (!paused) return;
  paused = false; pausedMsg = "";
  startTimers();
}
async function refresh(background = false){
  bgRefresh = background;
  try {
    const res = await fetch("/api/data", background ? {headers: BG} : undefined);
    if (!res.ok){ await handleNotOk(res); return; }
    D = await res.json(); lastFetch = Date.now();
    adoptServerLang(D);   // 中文: LINGXI_LANG=zh fills in when the browser has no preference
    resumeLive();   // a real reply: whatever paused us is over
    // Seed the TaskTop model with the described workflows (guarded: WP-B).
    if (typeof taskTopSetDescribe === "function"){
      try { taskTopSetDescribe(D.graph || null); } catch(e){ /* TaskTop stays optional */ }
    }
    render(); tickLive();
    if (typeof refreshSettingsModalIfOpen === "function") refreshSettingsModalIfOpen();
    if (typeof refreshObsModalIfOpen === "function") refreshObsModalIfOpen();
    syncModelChip();  // keep the dock's model pill in sync with the active brain
    applyTele();      // reflect the stats on/off choice (default on)
    syncLiveView(background);   // live-update an opened conversation (e.g. new phone messages)
    if (!dockRestored) await restoreDock(background);
    // Self-heal the Compare scoreboard: it otherwise only loads on tab-open and
    // after a race, so a slow/interrupted race (or a server blip) can leave it
    // showing a partial set. Re-pull the server totals while viewing the tab —
    // but never mid-race (that's the live fold's job) or mid-edit, and at most
    // every ~5s so we don't hammer the endpoint on the faster render ticks.
    if (activeView === "compare" && !compareState.running && !editing
        && Date.now() - lastCompareLoad > 5000){
      lastCompareLoad = Date.now();
      loadCompareHistory(background);
    }
  } catch(e){ /* server restarting — keep showing last data */ }
  finally { bgRefresh = false; }
}
// --- resizable columns: drag the thin handle between nav|main and main|dock.
// Width lives in a CSS var + localStorage, so it survives refreshes.
function wireResizer(id, cssVar, key, fromRight, min, max){
  const el = document.getElementById(id);
  if (!el) return;
  el.onmousedown = e => {
    e.preventDefault();
    document.body.classList.add("resizing");
    const move = ev => {
      let w = fromRight ? (window.innerWidth - ev.clientX) : ev.clientX;
      const hi = typeof max === "function" ? Math.max(min, max()) : max;
      w = Math.max(min, Math.min(hi, w));
      document.documentElement.style.setProperty(cssVar, w + "px");
      localStorage.setItem(key, w);
    };
    const up = () => { document.body.classList.remove("resizing");
      document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };
}
function wireChrome(){
  // The dock keeps its drag handle. The rail collapses instead of resizing,
  // and the collapse is not remembered: a rail that reopens closed hides the
  // navigation from someone coming back (Memory's rule).
  const dw = localStorage.getItem("dockW"); if (dw) document.documentElement.style.setProperty("--dock-w", dw+"px");
  const rail = document.getElementById("nav"), btn = document.getElementById("nav-collapse");
  // The handle stops where main would drop below --main-min: the same limit
  // the dock's CSS clamp holds, so a drag can never squeeze or cover the page.
  // A custom property reads back as its expression ("calc(480px + …)"), not
  // as pixels, so resolve it the way the dock's CSS does: by laying it out.
  const px = v => { const p = document.createElement("div");
    p.style.cssText = `position:absolute;visibility:hidden;width:var(${v})`;
    document.body.appendChild(p); const w = p.getBoundingClientRect().width; p.remove(); return w; };
  const dockMax = () => Math.min(680, window.innerWidth - rail.getBoundingClientRect().width
    - document.getElementById("dock-resizer").getBoundingClientRect().width - px("--main-min"));
  wireResizer("dock-resizer", "--dock-w", "dockW", true, 260, dockMax);
  if (btn) btn.onclick = () => {
    const c = rail.classList.toggle("collapsed");
    const zh = typeof langZh === "function" && langZh();
    btn.setAttribute("aria-expanded", String(!c));
    btn.setAttribute("aria-label", c
      ? (zh ? "展开侧栏" : "Expand the sidebar")
      : (zh ? "收起侧栏" : "Collapse the sidebar"));
    btn.innerHTML = c ? "&#8250;" : "&#8249;";
    // collapsed, the letter alone is on screen, so the name goes in the tooltip
    rail.querySelectorAll("a[data-v]").forEach(a => { a.title = c ? a.getAttribute("aria-label") : ""; });
  };
}

// --- voice on the dashboard: record in the browser, transcribe on the server
// with the SAME local Whisper `make voice` uses. Text lands in the input for
// you to review, then Send — nothing leaves the machine.
// Voice capture records WAV (uncompressed PCM) via the Web Audio API — NOT
// MediaRecorder's WebM/Opus, which faster-whisper/PyAV often can't decode
// ("transcription failed [Errno …]"). WAV is trivially decodable server-side.
let micCtx = null, micStream = null, micNode = null, micBuf = [], micOn = false;
const micHint = (msg) => { const i = document.getElementById("dmsg");
  if (i){
    i.placeholder = msg;
    const restore = (typeof langZh === "function" && langZh()) ? "给 Lingxi 发消息…" : "Message Lingxi…";
    setTimeout(()=>{ i.placeholder = restore; }, 8000);
  } };

async function toggleMic(){
  const zh = typeof langZh === "function" && langZh();
  const btn = document.getElementById("mic");
  if (micOn){ await stopMic(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
    micHint(zh
      ? "语音需要在普通浏览器标签页中打开 localhost:7777 —— 不支持 IDE 预览窗格"
      : "voice needs a normal browser tab at localhost:7777 — not the IDE preview pane");
    return;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({audio:true});
    micCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = micCtx.createMediaStreamSource(micStream);
    micNode = micCtx.createScriptProcessor(4096, 1, 1);
    micBuf = [];
    micNode.onaudioprocess = e => micBuf.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(micNode); micNode.connect(micCtx.destination);
    micOn = true; btn.classList.add("rec");
  } catch(e){
    console.warn("mic error:", e);
    micHint(zh
      ? (e && e.name === "NotAllowedError"
          ? "麦克风已被阻止 —— 点击地址栏的锁形图标 → 允许使用麦克风 → 刷新页面（macOS 还需在「系统设置 ▸ 隐私与安全性 ▸ 麦克风」中允许你的浏览器）"
          : "麦克风不可用：" + (e && e.message || e))
      : (e && e.name === "NotAllowedError"
          ? "mic blocked — click the lock icon in the address bar → allow Microphone → reload (macOS: also System Settings ▸ Privacy ▸ Microphone ▸ your browser)"
          : "mic unavailable: " + (e && e.message || e)));
  }
}

async function stopMic(){
  const zh = typeof langZh === "function" && langZh();
  const btn = document.getElementById("mic"), input = document.getElementById("dmsg");
  micOn = false; btn.classList.remove("rec");
  try { micNode.disconnect(); } catch(e){}
  micStream.getTracks().forEach(t => t.stop());
  const rate = micCtx.sampleRate;
  micCtx.close();
  const wav = encodeWAV(micBuf, rate);
  const hold = input.placeholder; input.placeholder = zh ? "转写中…" : "transcribing…";
  let r; try { r = await (await fetch("/api/voice", {method:"POST", body:wav})).json(); }
  catch(e){ r = {error:String(e)}; }
  input.placeholder = hold;
  // Both branches set .value from code, and a textarea never resizes itself -
  // without autogrow a dictated sentence lands in a one-row box, which is the
  // sideways-scrolling bug all over again, reached through the mic.
  if (r.error){ input.value = ""; autogrow(input); micHint((zh ? "语音：" : "voice: ") + r.error); return; }
  if (r.text){ input.value = r.text; autogrow(input); input.focus(); }
}

// float32 chunks → 16-bit PCM mono WAV blob
function encodeWAV(chunks, rate){
  let n = 0; chunks.forEach(c => n += c.length);
  const pcm = new Float32Array(n); let off = 0; chunks.forEach(c => { pcm.set(c, off); off += c.length; });
  const buf = new ArrayBuffer(44 + pcm.length * 2), view = new DataView(buf);
  const str = (o, s) => { for (let i=0;i<s.length;i++) view.setUint8(o+i, s.charCodeAt(i)); };
  str(0,"RIFF"); view.setUint32(4, 36 + pcm.length*2, true); str(8,"WAVE"); str(12,"fmt ");
  view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true);
  view.setUint32(24,rate,true); view.setUint32(28,rate*2,true); view.setUint16(32,2,true); view.setUint16(34,16,true);
  str(36,"data"); view.setUint32(40, pcm.length*2, true);
  let o = 44; for (let i=0;i<pcm.length;i++){ const s = Math.max(-1, Math.min(1, pcm[i])); view.setInt16(o, s<0 ? s*0x8000 : s*0x7FFF, true); o += 2; }
  return new Blob([view], {type:"audio/wav"});
}
function wireMic(){ const b = document.getElementById("mic"); if (b) b.onclick = toggleMic; }

// --- Workbench shell (WP-D owns workbench.js): one trigger tab in the dock
// header and the global Ctrl+I / Cmd+I toggle. Everything here is guarded so
// the dashboard still boots if the workbench scripts are absent.
function wireWorkbenchShell(){
  const toggle = document.getElementById("lx-wb-toggle");
  if (toggle && !toggle._lxWired){
    toggle._lxWired = true;
    toggle.addEventListener("click", e => {
      e.preventDefault();
      if (typeof toggleWorkbench === "function") toggleWorkbench();
    });
  }
  if (!window._lxWbKeyWired){
    window._lxWbKeyWired = true;
    document.addEventListener("keydown", e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (String(e.key || "").toLowerCase() !== "i") return;
      if (typeof toggleWorkbench !== "function") return;
      if (typeof _palOpen !== "undefined" && _palOpen) return;
      e.preventDefault();
      toggleWorkbench();
    });
  }
}

// --- the two timer-driven polls (5s data, 450ms live-harness animation) —
// stopped while the tab is hidden so a background tab can't hold a hosted
// container awake, and restarted when it's shown again. Named intervals
// (not bare setInterval calls) so stopTimers() has something to clear.
let refreshTimer = null, pollTimer = null;
function startTimers(){
  if (refreshTimer) return;   // idempotent — a rapid hide/show shouldn't double them
  refreshTimer = setInterval(() => refresh(true), 5000);
  pollTimer = setInterval(() => pollEvents(true), 450);
}
function stopTimers(){
  clearInterval(refreshTimer); clearInterval(pollTimer);
  refreshTimer = null; pollTimer = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden){ stopTimers(); }
  // Showing a tab is not a user action that may wake a stopped container, so
  // the refresh is timer-driven AND the timers stay stopped while we are
  // paused — restarting them here would fire background polls at a container
  // the pause deliberately stopped talking to. A 2xx from that one refresh
  // resumes them through resumeLive(), which is the only way back.
  else { if (!paused) startTimers(); refresh(true); }
});

window.addEventListener("hashchange", render);
window.__hold = (v)=>{ animating = v; };   // test hook: freeze the diagram
applyTheme(currentTheme());
watchSlots();
watchI18n();   // 中文: translate the shell now and every node that appears later
wireDock(); wireChrome(); wireMic();
if (typeof wirePalette === "function") wirePalette();
wireWorkbenchShell();
if (typeof initWorkbench === "function") initWorkbench();
if (typeof initSelectionMenu === "function") initSelectionMenu();
if (typeof initClueMentions === "function") initClueMentions();
refresh().then(() => { if (window.lingxiDaemonMode && typeof resumeDaemonRun === "function") resumeDaemonRun(); });
pollEvents();   // initial load: a real user action, no header
setInterval(tickLive, 1000);   // status text only, no fetch of its own
startTimers();
