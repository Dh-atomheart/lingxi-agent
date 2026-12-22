// lingxi dashboard — inline Memory/SOUL/skill editing actions.
// Split out of app.js: classic <script>, shared global scope (no build
// step, no modules). Load order + rules: static/README.md.

function memoryMessage(message, zh){
  if (!zh || !message) return message || "";
  const s = String(message);
  const exact = {
    "SOUL cannot be empty": "SOUL 不能为空",
    "can only edit SKILL.md files inside the skills folders": "只能编辑 skills 目录中的 SKILL.md 文件",
    "invalid SKILL.md — needs a name and description in the frontmatter": "无效的 SKILL.md —— frontmatter 中需要 name 和 description",
    "bad id": "无效的 id",
    "that episode is not in the folder": "该情景不在这个文件夹中",
  };
  if (exact[s]) return exact[s];
  const m = s.match(/^unknown action (.+)$/);
  if (m) return `未知操作 ${m[1]}`;
  return s;
}

function editFact(id){
  const zh = (typeof langZh === "function" && langZh());
  const row = document.getElementById("fact-"+id); if(!row) return;
  editing = true;
  const cell = row.querySelector(".fc"); const cur = cell.textContent;
  cell.innerHTML = `<textarea class="editor" id="ef-${id}">${cur.replace(/</g,"&lt;")}</textarea>`;
  const act = row.lastElementChild;
  act.innerHTML = uiButton(zh ? "保存" : "save", {level: "primary", size: "sm", onclick: `saveFact(${id})`})
    + " " + uiButton(zh ? "取消" : "cancel", {level: "tertiary", size: "sm", onclick: "editing=false;refresh()"});
  document.getElementById("ef-"+id).focus();
}
async function saveFact(id){
  const v = document.getElementById("ef-"+id).value.trim();
  await postJSON("/api/memory", {action:"update_fact", id, content:v});
  editing = false; refresh();
}
async function delMem(action, id){
  const zh = (typeof langZh === "function" && langZh());
  if(!confirm(zh ? "要从记忆中删除这条内容吗？" : "Delete this from memory?")) return;
  await postJSON("/api/memory", {action, id});
  refresh();
}
// dirty-state: a Save button stays muted until its editor actually changes
function dirty(btnId){ editing = true; const b = document.getElementById(btnId); if (b) b.disabled = false; }
async function saveSoul(){
  const zh = (typeof langZh === "function" && langZh());
  const v = document.getElementById("soul").value;
  const r = await postJSON("/api/memory", {action:"save_soul", content:v});
  document.getElementById("soul-msg").textContent = r.error
    ? ((zh ? "错误：" : "Error: ") + (zh ? memoryMessage(r.error, zh) : r.error))
    : (zh ? "已保存 —— 下一轮生效。" : "Saved — live next turn.");
  if (!r.error){ const b=document.getElementById("soul-save"); if(b) b.disabled=true; editing=false; }
}
async function saveSkill(i){
  const zh = (typeof langZh === "function" && langZh());
  const ta = document.getElementById("sk-"+i);
  const r = await postJSON("/api/memory", {action:"save_skill", path:ta.dataset.path, content:ta.value});
  document.getElementById("skmsg-"+i).textContent = r.error
    ? ((zh ? "错误：" : "Error: ") + (zh ? memoryMessage(r.error, zh) : r.error))
    : (zh ? "已保存 —— 下一轮生效。" : "Saved — live next turn.");
  if (!r.error){ const b=document.getElementById("sksave-"+i); if(b) b.disabled=true; editing=false; }
}
