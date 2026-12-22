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
// Containers whose text is data, not chrome: chat text, tool output, session
// titles, workspace/session previews and tool descriptions. A session literally
// named "Settings" must stay "Settings"; product copy is translated at the
// place it is rendered instead of being guessed from the DOM.
const SKIP_CLASSES = ["bubble", "r", "mdcode", "rblock", "dbcell", "sqlbox",
  "lx-ws-tname", "lx-ws-fname", "lx-entity-title", "lx-entity-desc", "lx-sched-err",
  "lx-sched-meta", "lx-entity-src", "lx-fact-body", "lx-episode-body", "lx-outbox-full"];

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
function browserLang(){
  // `navigator` is absent outside a browser: the chat scripts are also loaded
  // in node by evals/deterministic/test_embed_chat.py, and a ReferenceError at
  // load time would take the whole embed with it.
  const nav = (typeof navigator === "undefined") ? ""
    : ((navigator.languages && navigator.languages[0]) || navigator.language || "");
  if (/^zh\b/i.test(nav)) return "zh";
  if (/^en\b/i.test(nav)) return "en";
  return null;
}

function detectLang(){
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch(e){ /* private mode: fall through to the browser's preference */ }
  const nav = browserLang();
  if (nav) return nav;
  if (typeof D !== "undefined" && D && D.lang === "zh") return "zh";
  return "en";
}

let LANG = detectLang();

// Whole-text lookup: undefined means "no entry, leave it". Templates built
// across lines have indentation whitespace the catalog never spells, so a
// whitespace-collapsed key is tried too.
function _lookupKey(s){
  const hit = ZH[s];
  if (hit !== undefined) return hit;
  const collapsed = s.replace(/\s+/g, " ");
  return collapsed !== s ? ZH[collapsed] : undefined;
}

// Translate one string. Used by code that needs the value BEFORE it is in the
// DOM (an attribute in a template string, a confirm() sentence, a title).
function t(s){
  if (!langZh() || s == null) return s;
  const key = String(s).trim();
  const hit = _lookupKey(key);
  if (hit !== undefined) return hit;
  const pat = tPattern(key);
  return pat !== undefined ? pat : s;
}

// Whole-text lookup for the DOM pass: undefined means "no entry, leave it".
function tExact(s){
  return langZh() ? _lookupKey(s) : undefined;
}

function tPattern(s){
  for (const [re, fn] of ZH_PATTERNS){
    const m = re.exec(s);
    if (m) return fn(m);
  }
  return undefined;
}

// Server responses carry user-correctable error sentences built in Python.
// The browser's language can differ from the daemon's env, so translate the
// fixed shapes here centrally; arbitrary exception bodies stay after a
// localized prefix.
function serverTextZh(s){
  if (!langZh() || typeof s !== "string") return s;
  const fixed = {
    "empty message": "消息不能为空。",
    "Type a SELECT query.": "请输入 SELECT 查询。",
    "Only SELECT (or WITH … SELECT) queries are allowed.": "只允许 SELECT（或 WITH … SELECT）查询。",
    "One statement at a time (no semicolons).": "一次只能执行一条语句（不能有分号）。",
    "this request came from another site": "此请求来自另一个站点，已拒绝。",
    "SOUL cannot be empty": "SOUL 不能为空。",
    "that episode is not in the folder": "该情景不在文件夹中。",
    "invalid id": "无效的 id。",
    "paste a key first": "请先粘贴密钥。",
    "that key has a non-ASCII character in it -- check for a smart quote":
      "该密钥含非 ASCII 字符 —— 检查是否用了弯引号。",
    "unknown provider": "未知的供应商。",
    "cannot disable the current provider — switch to another provider first":
      "不能停用当前供应商 —— 请先切换到另一个供应商。",
    "no audio received": "没有收到音频。",
    "MCP presets can only be changed from this computer": "MCP 预设只能在这台电脑上修改。",
    "can only edit SKILL.md files inside the skills folders": "只能编辑 skills 文件夹内的 SKILL.md 文件。",
    "invalid SKILL.md — needs a name and description in the frontmatter": "无效的 SKILL.md —— frontmatter 需要 name 和 description。",
    "gateway stopped unexpectedly": "网关意外停止。",
    "starting": "启动中。",
    "another instance is polling this token": "另一个实例正在轮询此令牌。",
    "no channel given (result kept in the outbox)": "未指定渠道（结果保存在发件箱）。",
    "Path not inside the .lingxi home folder": "路径不在 .lingxi 主目录内。",
  };
  if (fixed[s]) return fixed[s];
  let m;
  if ((m = s.match(/^unknown preset '([^']*)' — known: (.*)$/)))
    return `未知预设「${m[1]}」—— 可用：${m[2]}`;
  if ((m = s.match(/^(.+) is not valid JSON \((.+)\) — fix it by hand first$/)))
    return `${m[1]} 不是有效的 JSON（${m[2]}）—— 请先手动修复`;
  if ((m = s.match(/^(.+) does not exist$/))) return `${m[1]} 不存在。`;
  if ((m = s.match(/^'([^']*)' is not in (.+)$/))) return `「${m[1]}」不在 ${m[2]} 中。`;
  if ((m = s.match(/^unknown action '?([^']*)'?$/))) return `未知操作「${m[1]}」。`;
  if ((m = s.match(/^no task #(\d+)$/))) return `没有任务 #${m[1]}。`;
  if ((m = s.match(/^(.+) is not running right now, so nothing was pushed \(channels currently up: ([^;]*); the result is in the outbox\)$/)))
    return `${m[1]} 当前未运行，因此没有推送（当前在线渠道：${m[2]}；结果保存在发件箱）。`;
  if ((m = s.match(/^(.+) delivery failed: (.+)$/)))
    return `${m[1]} 投递失败：${m[2]}`;
  if ((m = s.match(/^(.+) is not installed — run: pip install -e '\[voice\]'$/)))
    return `语音功能未安装 —— 请运行：pip install -e '.[voice]'`;
  if ((m = s.match(/^transcription failed: (.+)$/)))
    return `转写失败：${m[1]}`;
  if ((m = s.match(/^no editor found and reveal is macOS-only — the path is (.+)$/)))
    return `未找到可用编辑器，且「在文件管理器中定位」仅支持 macOS —— 路径为 ${m[1]}`;
  return s;
}

// --- the DOM pass ----------------------------------------------------------
function i18nSkipped(el){
  for (let n = el, i = 0; n && i < 8; n = n.parentElement, i++){
    if (n.nodeType !== 1) continue;
      if (SKIP_TAGS.has(String(n.tagName).toUpperCase())) return true;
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
  const lead = raw.slice(0, raw.search(/\S/));
  const tail = raw.slice(raw.trimEnd().length);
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

// Containers whose attributes are still chrome (the chat log's own aria-label,
// a copy button's title) even though their body text is user/model data. A
// data-only class on the element itself however means its title is data too.
function i18nAttrSkipped(el){
  for (let n = el.parentElement, i = 0; n && i < 8; n = n.parentElement, i++){
    if (n.nodeType !== 1) continue;
    if (SKIP_TAGS.has(String(n.tagName).toUpperCase())) return true;
    if (n.hasAttribute && n.hasAttribute("data-i18n-skip")) return true;
    if (n.classList && n.classList.length)
      for (const c of SKIP_CLASSES) if (n.classList.contains(c)) return true;
  }
  if (el.hasAttribute && el.hasAttribute("data-i18n-skip")) return true;
  if (el.classList && el.classList.length){
    for (const c of SKIP_CLASSES){
      if (c === "chatlog" || c === "rblock" || c === "mdcode") continue;
      if (el.classList.contains(c)) return true;
    }
  }
  return false;
}

function translateElement(el){
  if (el.nodeType !== 1) return;
  if (i18nAttrSkipped(el)) return;
  for (const attr of I18N_ATTRS){
    const v = el.getAttribute && el.getAttribute(attr);
    if (!v) continue;
    const zh = t(v);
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
  b.title = langZh() ? "切换到英文" : "Switch to Chinese";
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
  // An explicit LINGXI_LANG on the server is an owner decision. Without it,
  // the server's value is only a default (usually "en" on Windows, which has
  // no LANG); never let that default overwrite a zh-CN browser's choice.
  if (!d.lang_explicit && browserLang()) return;
  if (d.lang === LANG) return;
  try { sessionStorage.setItem("lingxi-lang-adopted", "1"); } catch(e){ /* same */ }
  setLang(d.lang);
}
