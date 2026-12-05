// lingxi dashboard — 中文界面 engine (i18n). The CATALOG lives in i18n-zh.js,
// which loads immediately after this file; keep the two apart so a translator
// works in one file and the DOM walk stays in the other.
//
// WHY A DOM PASS AND NOT t() EVERYWHERE. This frontend is deliberately a pile
// of classic scripts that build HTML strings; there is no build step and no
// template pipeline to hang a translation function on. Threading t() through
// ~4000 lines of template literals would (a) be a mechanical rewrite of every
// view, and (b) go stale the first time someone adds a string without it.
// Instead the English string IS the key: the catalog maps the text that is
// already written to its Chinese counterpart, and applyI18n() walks text nodes
// as they appear — including the ones a 5s re-render replaces.
//
// A string with no entry stays English, which is the right failure: a missing
// translation is a partially Chinese page, never a blank label.
//
// WHAT IS NEVER TRANSLATED: model output and anything a person typed. The
// chat log's .bubble (user text) and .r (reply markdown) subtrees, <code>,
// <pre> and form values are skipped wholesale — a reply quoting "Overview"
// must not come back as "概览".

const LANG_KEY = "lingxi-lang";
const SKIP_TAGS = new Set(["CODE", "PRE", "SCRIPT", "STYLE", "TEXTAREA", "SVG", "KBD", "SAMP"]);
// Containers whose text is data, not chrome.
const SKIP_CLASSES = ["bubble", "r", "mdcode", "rblock", "chatlog", "dbcell", "sqlbox"];

// Filled by i18n-zh.js. Keys are the EXACT text of the English UI (trimmed,
// inner whitespace collapsed for containers); values are 简体中文. A value may
// contain markup when it belongs to a whole-paragraph entry.
const ZH = {};

// Strings with a number in them cannot be exact keys: "3 facts" would need one
// entry per count. Entries here translate the SHAPE; `(s) => 中文`.
const ZH_PATTERNS = [];

// --- the language itself ---------------------------------------------------
function langZh(){ return LANG === "zh"; }

// Which language to open in: what the person chose last, else the browser's
// own preference (a zh-* browser gets Chinese with no configuration), else
// English. The server's LINGXI_LANG only fills in the "nothing to go on" case,
// because the person's own choice on this machine is the better signal.
function detectLang(){
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch(e){ /* private mode: fall through to the browser's preference */ }
  // `navigator` is absent outside a browser: the chat scripts are also loaded
  // in node by evals/deterministic/test_embed_chat.py, and a ReferenceError at
  // load time would take the whole embed with it.
  const nav = (typeof navigator === "undefined") ? ""
    : ((navigator.languages && navigator.languages[0]) || navigator.language || "");
  if (/^zh\b/i.test(nav)) return "zh";
  if (typeof D !== "undefined" && D && D.lang === "zh") return "zh";
  return "en";
}

let LANG = detectLang();

// Translate one string. Used by code that needs the value BEFORE it is in the
// DOM (an attribute in a template string, a confirm() sentence, a title).
function t(s){
  if (!langZh() || s == null) return s;
  const hit = ZH[s];
  return hit !== undefined ? hit : s;
}

// Whole-text lookup for the DOM pass: undefined means "no entry, leave it".
function tExact(s){
  return langZh() ? ZH[s] : undefined;
}

function tPattern(s){
  for (const [re, fn] of ZH_PATTERNS){
    const m = re.exec(s);
    if (m) return fn(m);
  }
  return undefined;
}

// --- the DOM pass ----------------------------------------------------------
function i18nSkipped(el){
  for (let n = el, i = 0; n && i < 8; n = n.parentElement, i++){
    if (n.nodeType !== 1) continue;
    if (SKIP_TAGS.has(n.tagName)) return true;
    if (n.hasAttribute && n.hasAttribute("data-i18n-skip")) return true;
    if (n.classList && n.classList.length)
      for (const c of SKIP_CLASSES) if (n.classList.contains(c)) return true;
  }
  return false;
}

function translateTextNode(node){
  const raw = node.nodeValue;
  if (!raw) return;
  const key = raw.trim();
  if (key.length < 2) return;
  let zh = tExact(key);
  if (zh === undefined) zh = tPattern(key);
  if (zh === undefined || zh === key) return;
  // Keep the surrounding whitespace: it is the only space between inline
  // elements in several labels.
  const lead = raw.slice(0, raw.indexOf(key));
  const tail = raw.slice(raw.indexOf(key) + key.length);
  node.nodeValue = lead + zh + tail;
}

// A sentence with a <code> path in the middle is three text nodes, so the
// per-node pass can never match it. For those, the key is the element's own
// flattened text and the value is the whole translated paragraph, markup and
// all (`<code>{path}</code>` is written into the Chinese by hand).
//
// Only elements whose children are TEXT plus bare inline formatting qualify.
// A subtree with an onclick, a data-* attribute or a <button> in it owns
// behaviour, and replacing its innerHTML would take that behaviour with it.
const INLINE_OK = new Set(["CODE", "B", "I", "EM", "STRONG", "SPAN", "BR", "SMALL", "A"]);
const flat = s => s.replace(/\s+/g, " ").trim();

function containerIsStatic(el){
  for (const child of el.children){
    if (!INLINE_OK.has(child.tagName)) return false;
    // An id is a hook: something in the app looks this node up (the rail's
    // counters are <span id="n-gw">). Replacing the parent's innerHTML would
    // delete it and leave a page that renders but never updates.
    if (child.id) return false;
    for (const attr of child.attributes){
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name.startsWith("data-") || name === "href") return false;
    }
    if (!containerIsStatic(child)) return false;
  }
  return true;
}

function translateContainer(el){
  if (!el.children.length || !containerIsStatic(el)) return;
  // A rail row is <a><span class="lbl">Overview</span><span class="n"></span></a>
  // — a "container" by the test above, and replacing it with one text node
  // would throw away the label span the collapsed rail reads and the counter
  // it updates. Sentence-length only.
  if (el.tagName === "A" || el.tagName === "BUTTON" || el.tagName === "LABEL") return;
  const key = flat(el.textContent);
  if (!key || key.length < 20) return;
  const zh = ZH[key];
  if (zh === undefined || zh === key) return;
  el.innerHTML = zh;
}

const I18N_ATTRS = ["placeholder", "title", "aria-label", "alt"];

function translateElement(el){
  if (el.nodeType !== 1) return;
  for (const attr of I18N_ATTRS){
    const v = el.getAttribute && el.getAttribute(attr);
    if (!v) continue;
    const zh = tExact(v.trim());
    if (zh !== undefined && zh !== v) el.setAttribute(attr, zh);
  }
  // A rail link keeps its letter when the sidebar collapses. That letter has
  // to come from the label actually on screen, or a Chinese sidebar collapses
  // to "O G L G M T D O E" — an English ghost.
  if (el.dataset && el.dataset.short && el.classList && !el.classList.contains("lbl")){
    const label = el.querySelector && el.querySelector(".lbl");
    if (label && label.textContent.trim()) el.dataset.short = label.textContent.trim()[0];
  }
}

function applyI18n(root){
  if (!langZh() || !root) return;
  const scope = root.nodeType === 1 || root.nodeType === 9 ? root : document.body;
  translateElement(scope);
  if (scope.querySelectorAll) scope.querySelectorAll("*").forEach(translateElement);
  // Paragraphs first: replacing a container's innerHTML throws away the text
  // nodes the walk below is about to look at, so the container pass comes
  // first, deepest element last (a parent replaced later would undo a child).
  if (scope.querySelectorAll){
    const containers = [...scope.querySelectorAll("*")].reverse();
    for (const el of containers){
      if (i18nSkipped(el)) continue;
      if (!el.textContent || el.textContent.trim().length < 8) continue;
      translateContainer(el);
    }
  }
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
    acceptNode(n){
      if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      if (!p || i18nSkipped(p)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) translateTextNode(n);
  // Only now, with the labels in their final language, can a collapsed rail
  // show the right letter: it reads the first character of .lbl on screen.
  if (scope.querySelectorAll){
    for (const a of scope.querySelectorAll("[data-short]")){
      const label = a.querySelector(".lbl");
      const text = label && label.textContent.trim();
      if (text) a.dataset.short = text[0];
      const aria = a.getAttribute("aria-label");
      if (aria && tExact(aria.trim())) a.setAttribute("aria-label", tExact(aria.trim()));
    }
  }
}

// Views are rebuilt on a 5s poll and the chat streams token by token, so the
// pass has to run on new nodes too. Batched into one animation frame: a
// streaming turn fires dozens of mutations a second and translating each one
// as it lands would walk the same subtree over and over.
let i18nQueued = false;
const i18nPending = new Set();

function queueI18n(nodes){
  if (!langZh()) return;
  for (const n of nodes) i18nPending.add(n);
  if (i18nQueued) return;
  i18nQueued = true;
  requestAnimationFrame(() => {
    i18nQueued = false;
    const batch = [...i18nPending];
    i18nPending.clear();
    for (const n of batch){
      if (n.isConnected === false) continue;
      if (n.nodeType === 3){ translateTextNode(n); continue; }
      applyI18n(n);
    }
  });
}

function watchI18n(){
  // Same reason as detectLang: no DOM, nothing to translate. The two tests
  // that load these files in node read the HTML strings the renderers RETURN,
  // so there is nothing here for them either way.
  if (typeof document === "undefined" || !document.createTreeWalker || !document.body) return;
  applyI18n(document.body);
  if (document.title) document.title = langZh() ? "Lingxi · 中文" : "Lingxi ";
  document.documentElement.lang = langZh() ? "zh-CN" : "en";
  document.documentElement.dataset.lang = LANG;
  // childList only, never characterData: this pass WRITES text nodes, and
  // watching those writes would translate the page forever.
  new MutationObserver(records => {
    if (!langZh()) return;
    const added = [];
    for (const r of records) for (const n of r.addedNodes) added.push(n);
    if (added.length) queueI18n(added);
  }).observe(document.body, {childList: true, subtree: true});
  syncLangToggle();
}

function syncLangToggle(){
  const b = document.getElementById("lang-toggle");
  if (!b) return;
  b.textContent = langZh() ? "EN" : "中文";
  b.title = langZh() ? "Switch to English" : "切换到中文";
  b.setAttribute("aria-label", b.title);
}

function setLang(lang){
  LANG = lang === "zh" ? "zh" : "en";
  try { localStorage.setItem(LANG_KEY, LANG); } catch(e){ /* private mode */ }
  // A reload, not a re-render: the catalog touches static chrome in
  // index.html, the chat log, and every view's strings. Re-rendering only the
  // current view would leave the rest of the page in the old language, and a
  // half-translated screen is worse than a 200ms blink.
  location.reload();
}

function toggleLang(){ setLang(langZh() ? "en" : "zh"); }

// A machine with no browser language and no stored choice still has an owner
// who started the server with LINGXI_LANG=zh. /api/data carries that answer, so
// the first successful fetch adopts it — once, guarded by sessionStorage, so a
// storage-blocked browser (where setLang cannot persist) cannot reload forever.
function adoptServerLang(d){
  if (!d || !d.lang) return;
  let saved = null, adopted = null;
  try { saved = localStorage.getItem(LANG_KEY); } catch(e){ /* private mode */ }
  try { adopted = sessionStorage.getItem("lingxi-lang-adopted"); } catch(e){ /* same */ }
  if (saved || adopted) return;
  if (d.lang === LANG) return;
  try { sessionStorage.setItem("lingxi-lang-adopted", "1"); } catch(e){ /* same */ }
  setLang(d.lang);
}
