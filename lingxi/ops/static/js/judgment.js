// The Judgment Arena — the third race. Models vary the brain, Memory varies
// where facts live, and this one varies WHO answers: a System One model that
// can only return a typed answer, against ordinary LLMs asked for the same
// answer as JSON.
//
// The unit on screen is the QUESTION, not the case. Every row is one Noul, one
// Choice or one Score, asked about one piece of text, with the answer written
// by hand beside it. Nothing is combined into a verdict: a Noul is right when
// it lands on the correct side of 0.5, a Choice when it picks the labelled
// option, a Score when its mean rounds to the labelled level.

let jaFixture;                 // undefined = not fetched, null = unavailable
let jaSuite = "";
let jaPicked = new Set();
let jaRun = {running: false, cells: {}, board: null, log: "", error: null};
let jaHistoryOpen = true;
let jaAskedOpen = true;

const PRIMITIVE_MARK = {noul: "N", choice: "C", score: "S"};
const JA_SUITE_ZH = {
  leads:     {title: "潜在客户咨询", blurb: "五条发给供应商的消息，每条写三个问题"},
  refunds:   {title: "退款请求",     blurb: "五条发给客服台的消息，每条写三个问题"},
  support:   {title: "客服分流",     blurb: "五张提交给客服台的工单，每条写三个问题"},
  memory:    {title: "记忆检索",     blurb: "针对一轮对话的五条已记住事实，每条写三个问题"},
  investors: {title: "投资人私信",   blurb: "五条发给天使投资人的私信，每条写三个问题"},
};
function jaSuiteTitle(suite, zh){ return suite ? ((zh && JA_SUITE_ZH[suite.id] && JA_SUITE_ZH[suite.id].title) || suite.title) : ""; }
function jaSuiteBlurb(suite, zh){ return suite ? ((zh && JA_SUITE_ZH[suite.id] && JA_SUITE_ZH[suite.id].blurb) || suite.blurb) : ""; }
function jaWhy(c, zh){
  if (!c) return "";
  if (!zh || c.ready) return c.kind || "";
  const s = String(c.why || "");
  const m = s.match(/^set (\S+) in \.env$/);
  if (m) return `在 .env 中设置 ${m[1]}`;
  return s;
}

async function loadJudgmentArena(){
  // bgRefresh: this is only ever reached as a side effect of the judgment
  // view's own render (see judgment.js's VIEWS.judgment below), which is
  // itself either a person opening the tab or a background refresh's redraw.
  const background = bgRefresh;
  try {
    const r = await fetch("/api/judgment-arena", background ? {headers: BG} : undefined);
    jaFixture = r.ok ? await r.json() : null;
  } catch { jaFixture = null; }
  if (jaFixture && !jaSuite){
    jaSuite = (jaFixture.suites[0] || {}).id || "";
    jaFixture.contestants.filter(c => c.picked).forEach(c => jaPicked.add(c.spec));
  }
  editing = false; render();
}

function suiteOf(id){ return (jaFixture && jaFixture.suites || []).find(s => s.id === id); }
function jaLabel(spec){
  const c = (jaFixture && jaFixture.contestants || []).find(x => x.spec === spec);
  // "claude-haiku-4-5-20251001" is a column header made mostly of a date.
  return (c ? c.label : spec).replace(/-\d{8}$/, "");
}

function pickJudgmentSuite(id){
  if (jaRun.running) return;
  jaSuite = id;
  jaRun = {running: false, cells: {}, board: null, log: "", error: null};
  editing = false; render();
}

function toggleJudge(spec){
  if (jaRun.running) return;
  jaPicked.has(spec) ? jaPicked.delete(spec) : jaPicked.add(spec);
  editing = false; render();
}

function toggleAsked(){ jaAskedOpen = !jaAskedOpen; editing = false; render(); }
function toggleJudgmentHistory(){ jaHistoryOpen = !jaHistoryOpen; editing = false; render(); }

async function runJudgmentArena(){
  if (jaRun.running || !jaPicked.size) return;
  const zh = typeof langZh === "function" && langZh();
  jaRun = {running: true, cells: {}, board: null, log: zh ? "提问中…" : "asking…", error: null,
           specs: [...jaPicked]};
  jaHistoryOpen = false;      // the grid needs the room more than the archive
  jaAskedOpen = false;
  editing = false; render();
  try {
    const res = await fetch("/api/judgment-arena/stream", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({suite: jaSuite, specs: [...jaPicked]})});
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for(;;){
      const {done, value} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream: true});
      const chunks = buf.split("\n\n"); buf = chunks.pop();
      for (const c of chunks){
        if (!c.startsWith("data: ")) continue;
        const ev = JSON.parse(c.slice(6));
        if (ev.kind === "start") jaRun.questions = ev.questions;
        if (ev.kind === "answer"){
          jaRun.cells[`${ev.spec}|${ev.qid}`] = ev;
          jaRun.log = zh ? `${jaLabel(ev.spec)}：${ev.qid}` : `${jaLabel(ev.spec)}: ${ev.qid}`;
        }
        if (ev.kind === "column-done") jaRun.log = zh ? `${jaLabel(ev.spec)} 已完成` : `${jaLabel(ev.spec)} finished`;
        if (ev.kind === "failed") jaRun.error = `${jaLabel(ev.spec)} — ${ev.error}`;
        if (ev.kind === "done"){
          jaRun.board = ev.scoreboard || null;
          if (ev.error) jaRun.error = ev.error;
        }
        editing = false; render();
      }
    }
  } catch(e){ jaRun.error = String(e); }
  jaRun.running = false; jaRun.log = ""; editing = false; render();
}

// Best in each column is marked, because the point of the race is which judge
// wins WHICH number — a frontier model can tie on judgment and lose on price by
// three orders of magnitude, and that only reads if they line up.
function scoreboardTable(board){
  const zh = typeof langZh === "function" && langZh();
  const best = {
    hits: Math.max(...board.map(r => r.hits)),
    p50: Math.min(...board.map(r => r.p50_ms == null ? Infinity : r.p50_ms)),
    cost: Math.min(...board.map(r => r.per_1000)),
  };
  const mark = (on, html) => on ? `<b class="ja-best">${html}</b>` : html;
  const rows = board.map(r => [
    esc(jaLabel(r.spec)),
    mark(r.hits === best.hits, `${r.hits}/${r.n}`),
    mark(r.p50_ms === best.p50, r.p50_ms == null ? "--" : `${r.p50_ms} ms`),
    mark(r.per_1000 === best.cost, `$${r.per_1000}`),
    r.unparseable ? `<span class="ja-bad">${r.unparseable}</span>` : "0",
  ]);
  return uiTable(zh ? ["评判", "答对数", "单次调用 p50", "每 1000 次调用", "无法解析"]
                    : ["judge", "answers right", "p50 per call", "per 1000 calls", "unparseable"],
    rows, {caption: zh ? "每个评判都回答了每个案例的所有问题。各列最优值已加粗标出。"
                      : "Every judge answered every question about every case. "
                        + "Best in each column is marked."});
}

// Every question in the suite, grouped by the text it was written for. Fifteen
// of them, five of each shape, none repeated — and the grouping shows which
// three travel together in a single call.
function askedCard(suite){
  const zh = typeof langZh === "function" && langZh();
  const rows = [];
  suite.cases.forEach((c, i) => {
    c.questions.forEach((q, k) => {
      rows.push([
        k === 0 ? `<b>${zh ? `案例 ${i + 1}` : `case ${i + 1}`}</b><div class="ja-shape">${esc(c.note)}</div>` : "",
        uiBadge(q.type, "neutral", q.id), `<b>${esc(q.id)}</b>`, esc(q.instructions),
        `<span class="ja-shape">${esc(answerShape(q))}</span>`]);
    });
  });
  return uiCard(
    (zh
      ? `<p class="muted">这里的每个问题都不同。为同一个案例写的三个问题会放进 <b>一次调用</b>一起返回；每个问题单独评分。noul、choice、score 各五道。</p>`
      : `<p class="muted">Every question here is different. The three written for one
      case go in <b>one call</b> and come back together; each is scored on its own.
      Five Nouls, five Choices, five Scores.</p>`)
    + uiTable(zh ? ["案例", "类型", "编号", "向评判提出的问题", "可给出的答案"]
                  : ["case", "type", "id", "what the judge is asked", "answer it can give"], rows,
              zh ? {caption: "评测用例与题目保留英文原文"} : undefined),
    {title: zh ? `共 ${suite.n} 道问题` : `The ${suite.n} questions`,
     action: uiButton(jaAskedOpen ? (zh ? "隐藏" : "hide") : (zh ? "显示" : "show"),
                      {level: "tertiary", size: "sm", onclick: "toggleAsked()"}),
     cls: jaAskedOpen ? "" : "ja-folded"});
}

function answerShape(q){
  const zh = typeof langZh === "function" && langZh();
  if (q.options) return `${zh ? "可选：" : "one of: "}${q.options.join(", ")}`;
  if (q.levels) return zh
    ? `${q.levels.length} 个等级：${q.levels.map((l, i) => `${i} ${l}`).join(" · ")}`
    : `${q.levels.length} levels: ${q.levels.map((l, i) => `${i} ${l}`).join(" · ")}`;
  return zh ? "0 到 1 之间的概率" : "a probability from 0 to 1";
}
// The race rows carry the shape as one server-supplied line ("one of: ...",
// "3 levels: ..."); translate only its wrapper words, never the fixture options.
function jaShapeText(shape){
  const zh = typeof langZh === "function" && langZh();
  if (!zh) return shape || "";
  return String(shape || "")
    .replace(/^one of: /, "可选：")
    .replace(/^(\d+) levels: /, "$1 个等级：")
    .replace(/^a probability from 0 to 1$/, "0 到 1 之间的概率");
}

// One answer. The value is what came back; the dim number beside it is
// confidence, which a Noul does not have because there the probability IS the
// answer. The title is the whole thing, distribution included.
function answerCell(kind, cell){
  const zh = typeof langZh === "function" && langZh();
  if (!cell) return `<span class="ja-cell pending">·</span>`;
  if (cell.unparseable){
    return `<span class="ja-cell bad" title="${esc(cell.error || "")}">${zh ? "无法解析" : "unparseable"}</span>`;
  }
  const a = cell.answer || {};
  const value = a.noul !== undefined ? Number(a.noul).toFixed(2)
              : a.choice !== undefined ? a.choice
              : a.score !== undefined ? Number(a.score).toFixed(2) : "--";
  const conf = a.confidence === undefined ? ""
             : `<span class="ja-conf" title="${zh ? "置信度" : "confidence"}">${Number(a.confidence).toFixed(2)}</span>`;
  return `<span class="ja-cell ${cell.ok ? "good" : "bad"}"
    data-tip="${esc((zh ? "返回的原始答案：\n\n" : "the answer, as it came back:\n\n") + JSON.stringify(a, null, 2))}"
    >${esc(String(value))}${conf}</span>`;
}

function wantText(kind, want){
  const zh = typeof langZh === "function" && langZh();
  if (kind === "noul") return zh ? (want ? "是" : "否") : (want ? "yes" : "no");
  return String(want);
}

// Past races, kept whole, so reopening one is the run itself, not a summary.
function judgmentHistory(){
  const zh = typeof langZh === "function" && langZh();
  const runs = (jaFixture && jaFixture.runs) || [];
  if (!runs.length) return "";
  return uiCard(runs.slice(0, 6).map((r, i) => {
    const s = suiteOf(r.suite);
    const when = new Date((r.at || 0) * 1000).toLocaleString();
    const line = r.board.map(b => `${jaLabel(b.spec)} ${b.hits}/${b.n}`).join(" · ");
    return uiRow(uiBadge(r.suite), esc(line),
                 `${esc(s ? jaSuiteTitle(s, zh) : r.suite)} · ${esc(when)}`,
                 {onclick: `openJudgmentRun(${i})`});
  }).join(""), {title: zh ? `更早的竞速（${runs.length}）` : `Earlier races (${runs.length})`,
    cls: `ja-history${jaHistoryOpen ? "" : " ja-folded"}`,
    action: uiButton(jaHistoryOpen ? (zh ? "隐藏" : "hide") : (zh ? "显示" : "show"),
                     {level: "tertiary", size: "sm", onclick: "toggleJudgmentHistory()"})});
}

function openJudgmentRun(i){
  const r = (jaFixture.runs || [])[i];
  if (!r || jaRun.running) return;
  jaSuite = r.suite;
  jaRun = {running: false, cells: {}, board: r.board, log: "", error: null,
           specs: r.specs || r.board.map(b => b.spec), questions: r.questions || null};
  for (const [spec, byQid] of Object.entries(r.cells || {})){
    for (const [qid, cell] of Object.entries(byQid)) jaRun.cells[`${spec}|${qid}`] = cell;
  }
  editing = false; render();
}

// --- the view ---------------------------------------------------------------
VIEWS.judgment = function(){
  const zh = typeof langZh === "function" && langZh();
  if (jaFixture === undefined){ loadJudgmentArena(); return uiCard(`<span class="empty">${zh ? "加载中…" : "loading…"}</span>`); }
  if (jaFixture === null) return uiNotice("failed", zh ? "评判竞技场未能加载。后端变更后请重启仪表盘。"
                                                      : "The judgment arena did not load. Restart the dashboard after a backend change.");

  const suite = suiteOf(jaSuite);
  if (!suite) return uiNotice("warn", zh ? "没有可用的评测套件。" : "No suites available.");

  const picks = jaFixture.contestants.map(c => {
    const on = jaPicked.has(c.spec);
    return `<label class="cmp-pick ${on ? "on" : ""}${c.ready ? "" : " off"}"
      title="${esc(jaWhy(c, zh))}">
      <input type="checkbox" ${on ? "checked" : ""} ${c.ready ? "" : "disabled"}
        onchange="toggleJudge('${esc(c.spec)}')">
      <span class="mm-prov">${esc(c.kind)}</span> ${esc(jaLabel(c.spec))}</label>`;
  }).join("");

  const run = uiButton(jaRun.running ? (zh ? "竞速中…" : "racing…") : (zh ? "开始竞速" : "Run the race"),
    {level: "primary", onclick: "runJudgmentArena()",
     attrs: jaRun.running || !jaPicked.size ? "disabled" : ""});

  const specs = jaRun.specs || [];
  const rows = (jaRun.questions || []).map(q => [
    // One tooltip for the whole cell, carrying everything about the question --
    // a truncated sentence with the rest hidden behind a hover nobody can find
    // is worse than no tooltip at all.
    `<span class="ja-qcell" data-tip="${esc(questionTip(q))}">`
    + `${uiBadge(q.type, "neutral", q.qid)} <span class="ja-qid">${esc(q.qid)}</span>`
    + `<div class="ja-asks">${esc(clip1(q.asks, 96))}</div></span>`,
    `<span class="ja-state" title="${esc(q.state)}">${esc(clip(q.state, 52))}</span>`,
    `<span class="ja-want">${esc(wantText(q.type, q.want))}</span>`,
    ...specs.map(s => answerCell(q.type, jaRun.cells[`${s}|${q.qid}`])),
  ]);

  const grid = uiTable(zh ? ["问题", "所问文本", "你的标注"] : ["the question", "asked about", "you labelled",
                        ...specs.map(s => esc(jaLabel(s)))],
    rows, {caption: zh
      ? "每行是一道问题，只提问一次，单独评分。"
        + "noul 落在 0.5 的正确一侧即算正确，choice 选中标注的选项即算正确，"
        + "score 的均值四舍五入到标注等级即算正确。"
        + "暗色数字是置信度；将鼠标悬停在任意答案上可查看其分布。"
        + "评测用例与题目保留英文原文。"
      : "One row is one question, asked once, scored on its own. "
        + "A Noul is right on the correct side of 0.5, a Choice when it picks the "
        + "labelled option, a Score when its mean rounds to the labelled level. "
        + "The dim number is confidence; hover any answer for its distribution."});

  return `
    <div class="ja-picker">${jaFixture.suites.map(s =>
      uiButton(zh ? esc(jaSuiteTitle(s, zh)) : s.title, {level: s.id === jaSuite ? "primary" : "secondary", size: "sm",
                         onclick: `pickJudgmentSuite('${s.id}')`})).join(" ")}</div>
    ${uiCard(`<p class="muted">${esc(jaSuiteBlurb(suite, zh))}</p>
      <div class="cmp-picks">${picks}</div>
      <div class="ja-controls">${run} <span class="muted">${esc(jaRun.log)}</span></div>`,
      {title: zh ? `${jaSuiteTitle(suite, zh)} —— 同样的问题，同样的案例，不同的评判`
                 : `${suite.title} — same questions, same cases, different judge`})}
    ${askedCard(suite)}
    ${jaRun.error ? uiNotice("failed", esc(jaRun.error)) : ""}
    ${jaRun.board ? scoreboardTable(jaRun.board) : ""}
    ${judgmentHistory()}
    ${rows.length ? `<div class="ja-grid" onmouseover="jaTipAt(event)"
        onmouseleave="endHover()">${grid}</div>` : ""}`;
};

// Everything a row's question is, as plain lines: native tooltips keep
// newlines, and this is the one place a viewer can read the whole thing.
function questionTip(q){
  const zh = typeof langZh === "function" && langZh();
  return zh ? [`案例：${q.note || "--"}`,
          `类型：${(q.type || "").toUpperCase()}`,
          `编号：${q.qid}`,
          "",
          "提问：",
          q.asks || "",
          "",
          `可给出的答案：${jaShapeText(q.shape)}`,
          `你的标注：${wantText(q.type, q.want)}`].join("\n")
    : [`case: ${q.note || "--"}`,
          `type: ${(q.type || "").toUpperCase()}`,
          `id: ${q.qid}`,
          "",
          "asked:",
          q.asks || "",
          "",
          `answer it can give: ${q.shape || ""}`,
          `you labelled: ${wantText(q.type, q.want)}`].join("\n");
}

// A hover card we own, rather than the browser's own tooltip.
//
// `title` looked right and was useless: the browser draws it outside the page
// after about a second of unbroken hover, the 5s rebuild kept killing it, and
// nothing in the page can confirm it ever appeared. This is a real element, so
// it shows instantly, survives a rebuild, and can be tested.
// One handler on the table, so the trigger is the whole CELL -- its padding
// included -- rather than the few characters of text inside it. Chasing a
// 13px span with the pointer is not a hover target.
function jaTipAt(event){
  const td = event.target.closest("td");
  const src = td && td.querySelector("[data-tip]");
  if (!src) return jaTipHide();
  jaTip(src, td);
}

function jaTip(el, box_el){
  markEditing();
  let tip = document.getElementById("ja-tip");
  if (!tip){
    tip = document.createElement("div");
    tip.id = "ja-tip";
    tip.className = "ja-tip";
    document.body.appendChild(tip);
  }
  tip.textContent = el.dataset.tip || "";
  tip.hidden = false;
  const box = (box_el || el).getBoundingClientRect(), card = tip.getBoundingClientRect();
  // below the cell by default, above it when there is no room underneath
  const top = box.bottom + 8 + card.height > window.innerHeight
            ? box.top - card.height - 8 : box.bottom + 8;
  tip.style.top = `${Math.max(8, top)}px`;
  tip.style.left = `${Math.min(Math.max(8, box.left),
                               window.innerWidth - card.width - 8)}px`;
}

function jaTipHide(){
  const tip = document.getElementById("ja-tip");
  if (tip) tip.hidden = true;
}

// The 5s refresh rebuilds #view, which destroys whatever the pointer is over --
// and a native tooltip needs about a second of unbroken hover before it shows.
// Pausing the rebuild while the pointer is in the table is what makes the hover
// cards reachable at all.
function endHover(){ editing = false; jaTipHide(); }

function clip1(s, n){
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function clip(s, n){
  const lines = String(s || "").split("\n").filter(l => l.trim());
  s = lines[lines.length - 1] || "";        // the part that varies case to case
  return s.length > n ? s.slice(0, n) + "…" : s;
}
