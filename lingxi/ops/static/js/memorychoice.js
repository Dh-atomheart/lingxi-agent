// The first-run Lingxi Memory question (spec 020), shown on Overview.
//
// Its own file because setup.js promises it never posts: the setup gate saves
// nothing and test_first_run_setup.py holds it to that. This card does post,
// once, to /api/settings, so it lives here.

// Asked once, on Overview, because the setup gate only shows when there is no model, and every install
// should be asked. Nothing is sent before the answer: "Sign in" installs the
// Lingxi plugin (spec 021), records the choice and opens the browser, "Keep
// local only" records it and stops.
// `memoryNote` keeps the answer on screen after the card stops being pending.
let memoryNote = "";

function memoryNoteText(note, zh){
  if (!note) return "";
  if (note.startsWith("__error__:")) return (zh ? "错误：" : "Error: ") + note.slice(10);
  if (note === "__saved__") return zh ? "已保存。" : "Saved.";
  if (!zh) return note;
  const s = note;
  let m;
  if (s === "Lingxi Memory stays off. Your memory stays on this machine. To connect later: lingxi connect lingxi-memory.")
    return "Lingxi Memory 保持关闭。你的记忆仍保存在本机。之后想连接可运行：lingxi connect lingxi-memory。";
  if ((m = s.match(/^Installed the Lingxi plugin and connected to Lingxi Memory as (.+)\.$/)))
    return `已安装 Lingxi 插件，并以 ${m[1]} 的身份连接到 Lingxi Memory。`;
  if ((m = s.match(/^Installed the Lingxi plugin\. The sign-in did not finish: (.*?) Run: lingxi mcp login lingxi_memory$/)))
    return `已安装 Lingxi 插件，但登录未完成：${m[1]} 请运行：lingxi mcp login lingxi_memory`;
  if ((m = s.match(/^The Lingxi plugin could not be installed \((.+)\)\. Connecting Lingxi Memory directly instead\. (.*)$/)))
    return `Lingxi 插件安装失败（${m[1]}）。改为直接连接 Lingxi Memory。${memoryNoteText(m[2], zh)}`;
  if (s === "No remote memory service is configured. Set LINGXI_MEMORY_URL to the MCP address of a memory server you run or trust, then run this again.")
    return "尚未配置远程记忆服务。请把 LINGXI_MEMORY_URL 设为你自己运行或信任的记忆服务器的 MCP 地址，然后重试。";
  if (s === "Lingxi Memory connects over MCP, which needs an extra: pip install 'lingxi-agent[mcp]' (in a checkout: pip install -e '.[mcp]'). Then run this again.")
    return "Lingxi Memory 通过 MCP 连接，需要安装扩展：pip install 'lingxi-agent[mcp]'（在源码目录中：pip install -e '.[mcp]'）。然后重试。";
  return s;
}

function memoryChoiceCard(d){
  const zh = (typeof langZh === "function" && langZh());
  const m = d.memory_choice;
  if (m && m.pending) return uiCard(`<b>${zh ? "要把记忆同步到云端吗？" : "Keep your memory in a remote service?"}</b>
    <div class="meta" style="margin:calc(var(--spacing) * 1.5) 0">${esc(zh ? (m.what_zh || m.what) : (m.what_en || m.what))}</div>
    <div>${uiButton(zh ? "登录 Lingxi Memory" : "Sign in to Lingxi Memory", {level: "primary", size: "sm", onclick: "chooseMemory('plugin')"})}
      ${uiButton(zh ? "仅保留在本机" : "Keep local only", {level: "tertiary", size: "sm", onclick: "chooseMemory('off')"})}
      <span id="memory-choice-msg" class="meta"></span></div>`);
  const note = memoryNoteText(memoryNote, zh);
  return note ? uiCard(`<span class="meta">${esc(note)}</span>`) : "";
}

async function chooseMemory(mode){
  const zh = (typeof langZh === "function" && langZh());
  const msg = document.getElementById("memory-choice-msg");
  if (msg) msg.textContent = mode === "off"
    ? (zh ? "正在保存…" : "Saving...")
    : (zh ? "正在安装 Lingxi 插件。请到浏览器中完成登录…" : "Installing the Lingxi plugin. Check your browser to sign in...");
  const r = await postJSON("/api/settings", {memory_mode: mode});
  memoryNote = r.error ? ("__error__:" + r.error) : (r.memory_message || "__saved__");
  render();
}
