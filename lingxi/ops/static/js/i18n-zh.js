// lingxi dashboard — 简体中文 catalog. Loaded right after i18n.js.
//
// HOW TO ADD A STRING. Open the dashboard with 中文, find the label, and add it
// here with the text EXACTLY as rendered (innerText, trimmed). Then add the
// Chinese. That is the whole workflow — no build step, no keys to invent, no
// English to keep in sync: the English on screen IS the key.
//
// A few rules learned while filling this in:
//   * lowercase matters. Labels are styled uppercase in CSS ("EDIT"), but the
//     text on the node is "edit", and that is the key.
//   * a number in the string needs a pattern (see ZH_PATTERNS at the bottom),
//     not an entry — "3 facts" has one form per count.
//   * a sentence with a <code> or a path in the middle is ONE container entry
//     (whole paragraph, markup included) — the per-node pass cannot see it.
//   * never translate: model ids, tool names, SQLite table names, brand
//     names, paths.

Object.assign(ZH, {
  // --- rail / sections
  "System": "系统",
  "Arena": "竞技场",
  "Setup": "设置",
  "Overview": "概览",
  "Gateway": "网关",
  "Loop": "循环",
  "Graph": "工作流",
  "Memory": "记忆",
  "Tools": "工具",
  "Database": "数据库",
  "Observability": "可观测性",
  "Evals": "评测",
  "Model race": "模型竞速",
  "Memory race": "记忆竞速",
  "Judgment race": "评判竞速",
  "Models": "模型",
  "Connections": "连接",
  "Behaviour": "行为",
  "Judgment": "评判",

  // --- page headers
  "Set up Lingxi": "初始化 Lingxi",
  "Chat": "对话",
  "Chat & watch": "对话与追踪",
  "Observability — what each turn did, cost and remembered": "可观测性 —— 每一轮做了什么、花了多少、记住了什么",
  "Evals — whether a turn or a release was good": "评测 —— 一轮对话或一次发布到底好不好",
  "Graph workflows — structure around the loop": "工作流 —— 循环之外的结构",
  "Arena — race models and memory through the same loop": "竞技场 —— 让模型和记忆跑同一个循环比一比",
  "Model race — ten brains, one harness": "模型竞速 —— 十个大脑，同一个骨架",
  "Memory race — one brain, five places to put facts": "记忆竞速 —— 同一个大脑，五个放事实的地方",
  "Behaviour — how a turn runs": "行为 —— 一轮对话怎么跑",
  "Database — everything Lingxi stores (state.db)": "数据库 —— Lingxi 存下的一切（state.db）",

  // --- common controls
  "Send": "发送",
  "Copy": "复制",
  "Copied!": "已复制",
  "Copy reply": "复制回复",
  "Copy conversation": "复制整段对话",
  "Export as Markdown": "导出为 Markdown",
  "Save": "保存",
  "Cancel": "取消",
  "Delete": "删除",
  "Edit": "编辑",
  "Close": "关闭",
  "Close all": "全部关闭",
  "Run": "运行",
  "Refresh": "刷新",
  "Retry": "重试",
  "Stop": "停止",
  "Regenerate": "重新生成",
  "Loading…": "加载中…",
  "running…": "运行中…",
  "thinking…": "思考中…",
  "transcribing…": "转写中…",
  "New chat": "新对话",
  "History": "历史",
  "stats": "统计",
  "Sign in": "登录",
  "Test connection": "测试连接",
  "Set as current": "设为当前",
  "Set as current provider": "设为当前提供商",
  "show fewer": "收起",
  "Expand the sidebar": "展开侧栏",
  "Collapse the sidebar": "收起侧栏",
  "Theme: dark": "主题：深色",
  "Theme: light": "主题：浅色",
  "Theme: following the system": "主题：跟随系统",
  "Drag to resize chat": "拖动调整对话栏宽度",
  "Open chat": "打开对话",
  "Collapse chat": "收起对话",
  "Show/hide per-turn stats: gate decision, seconds, iterations, tools": "显示/隐藏每轮统计：闸门判断、耗时、步数、工具",
  "Switch the model for this chat": "切换本对话使用的模型",
  "Click to talk — local Whisper, no cloud": "点击说话 —— 本地 Whisper，不上传云端",
  "args & raw output": "参数与原始输出",
  "Show how it answered": "查看它是怎么回答的",
  "Under each reply: the memory check, seconds, steps and tools used": "每条回复下方：记忆检查、耗时、步数与所用工具",

  // --- empty / status
  "empty — no rows yet": "暂无数据",
  "nothing here yet": "暂无内容",
  "None configured yet.": "尚未配置。",
  "Not configured": "未配置",
  "No integrations registered.": "尚未注册任何集成。",
  "no turns yet — send a message and the gate starts deciding": "还没有对话 —— 发一条消息，闸门就开始工作",
  "Message Lingxi here. Every tool call and reply shows as it runs.":
    "在这里和 Lingxi 对话。每次工具调用和回复都会实时显示。",
  "Message Lingxi…": "给 Lingxi 发消息…",
  "Paused. Send a message to wake it.": "已暂停。发一条消息唤醒它。",
  "live": "在线",
  "Open report": "打开报告",
  "Report saved": "报告已保存",
  "Research report": "调研报告",
  "Kept in memory": "已写入记忆",
  "Kept on this agent only": "仅保存在本机",

  // --- setup screen (the sentences the server builds are in lingxi/lang.py)
  "Lingxi needs a model to think with. Pick a provider and paste an API key.":
    "Lingxi 需要一个模型来思考。选一个提供商，填入 API Key。",
  "Lingxi looked for a model key in these places, in this order, and found none:":
    "Lingxi 按以下顺序查找模型密钥，但都没有找到：",
  "A key you paste here is written to": "你填入的密钥会写入",
  "Lingxi reads the key only when it calls that provider, and nothing here sends it anywhere else.":
    "Lingxi 只在调用该提供商时读取密钥，除此之外不会发送到任何地方。",
  "Optional, once Lingxi has a model: type": "可选（有了模型之后）：在对话框输入",

  // --- dock / chat
  "+ New chat": "+ 新对话",
  "History ▾": "历史 ▾",
  "Message Lingxi here from any tab. Open Overview to watch it flow through the harness, or the Gateway tab to see every channel's messages together.":
    "在任何页面都能在这里和 Lingxi 说话。打开「概览」看它流经整个骨架，或到「网关」看所有渠道的消息。",
  "Ask Lingxi": "问问 Lingxi",

  // --- buttons, states
  "edit": "编辑",
  "current": "当前",
  "unconfigured": "未配置",
  "not configured": "未配置",
  "switched off": "已停用",
  // 定时任务（Tools → Schedule）
  "Schedule": "定时任务",
  "New task": "新建任务",
  "Run now": "立即运行",
  "Pause": "暂停",
  "Resume": "恢复",
  "Delete": "删除",
  "paused": "已暂停",
  "outbox only": "只写 outbox",
  "no scheduled tasks — ask the agent (\"每天 7:30 给我简报\") or add one below": "还没有定时任务 —— 直接跟 agent 说「每天 7:30 给我简报」，或在下框新建",
  "what to ask, e.g. 给我今天的日程": "要问什么，例如：给我今天的日程",
  "每天 07:30 / every 2h": "每天 07:30 / every 2h",
  "until 2026-12-05 (optional)": "截止日 2026-12-05（可选）",
  "停用这个渠道（保留配置）": "停用这个渠道（保留配置）",
  "启用这个渠道": "启用这个渠道",
  "Configure": "配置",
  "Connect": "连接",
  "add key": "添加密钥",
  "no key": "无密钥",
  "Sign in to Lingxi Memory": "登录 Lingxi Memory",
  "Keep local only": "只保留在本地",
  "Keep your memory in a remote service?": "要把记忆同步到云端吗？",
  "Save & switch": "保存并切换",
  "Run gather": "运行汇总",
  "Run the race": "开始竞速",
  "hide": "收起",
  "see them here": "在这里查看",
  "switching": "切换中",
  "reveal state.db in Finder": "在文件管理器中定位 state.db",
  "open the .lingxi folder": "打开 .lingxi 文件夹",
  "rebuilds the agent in-process — no restart": "在进程内重建智能体 —— 无需重启",

  // --- stats bands
  "spent": "花费",
  "all-time": "累计",
  "avg turn": "平均每轮",
  "turns": "轮次",
  "tool calls": "工具调用",
  "events": "事件",
  "Turns": "轮次",
  "Spend": "花费",
  "Trace": "追踪",
  "Release": "发布",
  "Results": "结果",
  "Today": "今天",
  "7 days": "7 天",
  "All": "全部",
  "all estimated: tokens × list price": "均为估算：token 数 × 标价",
  "0 in / 0 out · 0 model calls": "输入 0 / 输出 0 · 0 次模型调用",
  "no results counted": "没有统计结果",

  // --- overview: the architecture chart
  "HARNESS — runs on your laptop · the turn inside is ephemeral":
    "骨架 —— 跑在你自己电脑上 · 每次对话都是临时的",
  "cli · voice · web": "命令行 · 语音 · 网页",
  "Working memory": "工作记忆",
  "assembled per turn": "每轮重新拼装",
  "LOOP": "循环",
  "LLM agent": "大模型智能体",
  "reason": "思考",
  "act": "行动",
  "reply": "回复",
  "Reply": "回复",
  "→ back to you": "→ 回到你面前",
  "reply, out the same gateway": "回复，从同一个入口返回",
  "save chats": "保存对话",
  "Retrieval gate": "记忆闸门",
  "only if needed": "只在需要时",
  "MEMORY — three pillars": "记忆 —— 三大支柱",
  "the gate reads all three": "闸门会读这三处",
  "Semantic · FTS5": "语义记忆 · FTS5",
  "durable facts · 0 facts": "持久事实 · 0 条",
  "how to act · SKILL.md · 7 skill(s)": "怎么做事 · SKILL.md · 7 个技能",
  "Consolidation · every 6 exchanges": "记忆整理 · 每 6 轮对话",
  "0/12 queued → distilled into facts": "已排队 0/12 → 提炼成事实",
  "distill": "提炼",
  "LLM OPS — watch, judge, ship": "大模型运维 —— 观察、评判、发布",
  "observes each run · improves the agent": "观察每一次运行 · 持续改进",
  "each turn": "每一轮",
  "0 file(s) · always on": "0 个文件 · 始终开启",
  "release gate: run make gate": "发布闸门：运行 make gate",
  "new prompt · model · config": "新提示词 · 模型 · 配置",
  "new prompt": "新提示词",
  "model · config": "模型 · 配置",
  "Retrieval gate — the hero decision": "记忆闸门 —— 最关键的那个判断",
  "Architecture — click any box": "架构图 —— 点任意方块",
  "Latest turn": "最近一轮",
  "no turns yet — talk to Lingxi first": "还没有对话 —— 先和 Lingxi 说句话",
  "Graph workflows — when a turn needs shape": "工作流 —— 当一轮对话需要结构时",
  "Graph turns": "工作流轮次",
  "Graph workflows": "工作流",
  "graph workflows": "工作流",
  "graph workflow": "工作流",
  "Off": "关闭",
  "off": "关",
  "on": "开",
  "shape": "结构",
  "graph": "工作流",
  "off — every turn runs the classic loop (default)": "关 —— 每一轮都走经典循环（默认）",
  "on — triage graph routes each message": "开 —— 先由分流图决定每一轮怎么走",
  "no graph turns yet — switch the flag on first": "还没有工作流轮次 —— 先把这个开关打开",
  "the chart shows the shape; these cards show it happening":
    "上图是它的形状，下面这些卡片是它正在发生",
  "Runs itself, on every message.": "每条消息都会自动运行。",
  "Runs when you start it": "由你手动启动",
  "code, no model": "纯代码，不调模型",
  "one model call": "一次模型调用",
  "THE loop, as a node": "这就是那个循环，作为一个节点",

  // --- gateway
  "Every conversation across every channel — web, phone (Telegram), voice, terminal — answered by the same brain. Click one to open it in the chat dock →. This is the inbox; the dock is the open thread.":
    "所有渠道的对话 —— 网页、手机（Telegram）、语音、终端 —— 都由同一个大脑回答。点一条在右侧对话栏打开 →。这里是收件箱，右侧是打开的那条对话。",
  "no conversations yet — say something in the chat dock →": "还没有对话 —— 到右侧对话栏说一句 →",
  "no turns yet": "还没有对话",

  // --- memory
  "Memory vs Database — two views of one file.": "记忆 vs 数据库 —— 同一个文件的两个视角。",
  "The three pillars": "三大支柱",
  "Semantic": "语义记忆",
  "Episodic": "情景记忆",
  "Procedural": "程序记忆",
  "facts": "条事实",
  "episodes": "条情景",
  "skills": "个技能",
  "durable, distilled facts about you and your people": "关于你和身边的人，沉淀下来的事实",
  "one dated summary per consolidation — stays small on purpose": "每次整理的带日期小结 —— 刻意保持精简",
  "SKILL.md files loaded only when relevant — how to act": "只在需要时才加载的 SKILL.md —— 决定怎么做事",
  "Database tab": "数据库页",
  "Retrieval gate — does this turn even need memory?": "记忆闸门 —— 这一轮真的需要记忆吗？",
  "A cheap model decides if a turn needs memory at all, before any lookup — this is memory retrieval, the hero decision. (The Observability page charts the same skip/retrieve numbers as an operational metric; the decision itself is memory's.)":
    "在任何检索之前，先由一个便宜的模型判断这一轮到底需不需要记忆 —— 这就是记忆检索，最关键的那个判断。（「可观测性」页把同样的跳过／检索数字当作运维指标来画；这个判断本身属于记忆。）",
  "Files: state.db · MEMORY.md · SOUL.md · skills/": "文件：state.db · MEMORY.md · SOUL.md · skills/",

  // --- tools
  "The capabilities the agent can call this turn. A tool is a name + description the model reads, a JSON schema, and a Python function — that's it. Apple tools are off (set LINGXI_APPLE_TOOLS=1). Connect more via MCP.":
    "智能体在这一轮可以调用的能力。一个工具 = 模型读到的一个名字和描述 + 一段 JSON schema + 一个 Python 函数，仅此而已。Apple 工具默认关闭（设置 LINGXI_APPLE_TOOLS=1 开启）。更多工具可以通过 MCP 接入。",
  "Self-management — it edits its own memory": "自我管理 —— 它会修改自己的记忆",
  "Web search": "网页搜索",
  "web": "网页",
  "flagship": "招牌",
  "self-management": "自我管理",
  "Coming soon · on the architecture chart, not wired in yet (opt in with LINGXI_EXPERIMENTAL=1)":
    "即将推出 · 出现在架构图上，但还没接线（用 LINGXI_EXPERIMENTAL=1 提前试用）",
  "soon · Terminal tool": "即将 · 终端工具",
  "soon · Browser tool": "即将 · 浏览器工具",
  "soon · Cron Job": "即将 · 定时任务",

  // --- database
  "SQL console": "SQL 控制台",
  "Database vs Memory.": "数据库 vs 记忆。",
  "This is the raw persistence layer — the literal SQLite tables. The Memory tab is the friendly view of the same rows (facts, episodes, skills, persona). One file, two altitudes. Where Hermes uses a MEMORY.md file, Lingxi uses these queryable tables — and mirrors them to a readable MEMORY.md too.":
    "这里是原始的持久层 —— 字面意义上的 SQLite 表。「记忆」页是同一批行（事实、情景、技能、人格）的友好视图。同一个文件，两个高度。Hermes 用一个 MEMORY.md 文件，Lingxi 用这些可查询的表 —— 同时也会镜像出一份人能读的 MEMORY.md。",
  "FTS5 — the keyword index": "FTS5 —— 关键词索引",
  "Tables — click a tab above, or a row here": "数据表 —— 点上面的标签，或这里的任意一行",
  "what it holds": "存了什么",
  "semantic memory — durable facts (Memory ▸ Semantic)": "语义记忆 —— 持久事实（记忆 ▸ 语义）",
  "episodic memory — dated summaries (Memory ▸ Episodic)": "情景记忆 —— 带日期的小结（记忆 ▸ 情景）",
  "events the create_event tool wrote (the flagship task)": "create_event 工具写入的日程（招牌任务）",
  "A read-only SQL console over": "只读 SQL 控制台，查询",
  "runs — the file is opened read-only, so nothing here can change your data.":
    "会执行 —— 数据库以只读方式打开，这里的操作改不了任何数据。",
  "row(s)": "行",
  "0 rows": "0 行",

  // --- observability / evals
  "Your turns": "你的对话",
  "This release": "本次发布",
  "Deterministic": "确定性评测",
  "AI judge": "AI 评判",
  "Human": "人工",
  "Release gate": "发布闸门",
  "make gate has not run here": "这里还没有跑过 make gate",
  "no turns traced yet. Send Lingxi a message and it appears here.":
    "还没有追踪到任何对话。给 Lingxi 发一条消息，它就会出现在这里。",
  "no loop calls traced": "没有追踪到循环调用",
  "no turns traced in this window. Send Lingxi a message and its checks appear here.":
    "这个时间窗内没有对话。发一条消息，它的检查结果会出现在这里。",
  "Pass or fail with no model: trace shape, redaction, routes, the receipt, the design system (2,290 test functions in 174 files).":
    "不需要模型就能判定通过与否：追踪形状、脱敏、路由、回执、设计系统（174 个文件里的 2,290 个测试函数）。",
  "A model scores answers against a rubric, one suite file each: response_quality, retrieval_gate_accuracy, turn_judge.":
    "由模型按评分标准打分，每个套件一个文件：response_quality、retrieval_gate_accuracy、turn_judge。",
  "You read a turn's waterfall and decide whether it did the right thing.":
    "你读一轮对话的瀑布图，自己判断它做得对不对。",
  "never run here yet. Run make gate to fill this in.": "这里还没跑过。运行 make gate 填充这一栏。",
  "suite files, counted on disk; no gate run recorded": "磁盘上数出来的套件文件；没有记录到闸门运行",
  "what it checks": "检查什么",

  // --- settings
  "Experimental tools": "实验性工具",
  "Opt in to local coding delegation for chat.": "允许把对话里的编码任务委派给本地编码智能体。",
  "Just a moment": "请稍候",

  // --- connections
  "Channels": "渠道",
  "Productivity": "生产力",
  "Lets Lingxi receive and send Telegram messages.": "让 Lingxi 收发 Telegram 消息。",
  "Lets Lingxi answer in a Discord server.": "让 Lingxi 在 Discord 服务器里回答。",
  "Lets Lingxi answer WhatsApp messages via the Meta Cloud API.": "通过 Meta Cloud API 回复 WhatsApp 消息。",
  "Lets Lingxi create and update Google Calendar events.": "让 Lingxi 创建和更新 Google 日历事件。",
  "Lets Lingxi work with Apple Calendar on this Mac.": "让 Lingxi 在这台 Mac 上操作 Apple 日历。",
  "Lets Lingxi use Apple Mail and other local Apple tools.": "让 Lingxi 使用 Apple 邮件等本机工具。",
  "Lets Lingxi search the web.": "让 Lingxi 搜索网页。",
  "Lets Jev decide which memories earn a place in each answer.": "由 Jev 决定哪些记忆值得进入每一次回答。",
  "Stores episodic memory in a Notion database.": "把情景记忆存进 Notion 数据库。",
  "Stores semantic memory in Supabase pgvector.": "把语义记忆存进 Supabase pgvector。",
  "Stores semantic memory in a LangGraph store via LangMem.": "通过 LangMem 把语义记忆存进 LangGraph store。",
  "Stores semantic memory in a Zep temporal graph.": "把语义记忆存进 Zep 时序图。",
  "Stores semantic memory in the Mem0 service.": "把语义记忆存进 Mem0 服务。",
  "Exports traces to an OTLP collector.": "把追踪数据导出到 OTLP 收集器。",

  // --- models
  "Answers typed questions in the Judgment race. Get a key at typesafe.ai.":
    "在评判竞速里回答打字提问。密钥可在 typesafe.ai 申请。",
  "Your models": "你的模型",
  "Gate model is now": "闸门模型已切换为",
  "Model is now": "模型已切换为",
  "Saved — live next turn.": "已保存 —— 下一轮生效。",

  // --- errors
  "The server did not answer.": "服务器没有响应。",
  "Could not load catalog — showing defaults only.": "无法加载模型目录 —— 仅显示默认项。",
  "Could not load catalog — you can still type any model id.": "无法加载模型目录 —— 仍可手动输入模型 ID。",
  "No models loaded — you can still type any model id.": "未加载模型 —— 仍可手动输入模型 ID。",
  "No models match": "没有匹配的模型",
  "Provider update failed": "提供商更新失败",

  // --- misc
  "note": "说明",
  "NOTE": "说明",
  "rows": "行",
  "case": "用例",
  "total": "合计",
  "Race 2 models": "2 个模型竞速",
  "no key.": "无密钥。",
  "0 skip · 0 retrieve": "跳过 0 · 检索 0",
  "not configured.": "未配置。",
  // --- leftover chrome found by the second pass over the running page
  "Skip": "跳过",
  "Retrieve": "检索",
  "Database tab": "数据库页",
  "Memory tab": "记忆页",
  "every message, tagged by session_id — consolidation reads from here":
    "每条消息，用 session_id 标记 —— 记忆整理从这里读",
  "every": "每",
  "calls": "次调用",
  "retrievals": "次检索",
  "retrieval": "检索",
  "0 errors": "0 个错误",
  "0 writes · 0 facts kept": "写入 0 次 · 保留 0 条事实",
  "model $0 · treg $0 · memory $0": "模型 $0 · treg $0 · 记忆 $0",
  "treg 0 · Lingxi Memory 0 · local 0": "treg 0 · Lingxi Memory 0 · 本机 0",
  "last gate": "上次闸门",
  "kind": "类型",
  "where": "位置",
  "table": "数据表",
  "and": "和",
  "deterministic": "确定性评测",
  "test functions in 174 files, counted on disk; no gate run recorded":
    "174 个文件里的测试函数，按磁盘计数；没有记录到闸门运行",
  "make gate": "make gate",
});

// Strings with a number in them cannot be exact keys: "3 facts" would need one
// entry per count. These translate the SHAPE instead.
ZH_PATTERNS.push(
  [/^show all (\d+) providers$/, m => `显示全部 ${m[1]} 个提供商`],
  [/^(\d+) facts?$/, m => `${m[1]} 条事实`],
  [/^(\d+) episodes?$/, m => `${m[1]} 条情景`],
  [/^(\d+) skills?$/, m => `${m[1]} 个技能`],
  [/^(\d+) msg · (.*)$/, m => `${m[1]} 条消息 · ${m[2]}`],
  [/^showing (\d+) of (\d+) rows? \(newest first\)$/, m => `显示 ${m[1]} / ${m[2]} 行（最新在前）`],
  [/^(\d+) row\(s\)$/, m => `${m[1]} 行`],
  [/^(\d+) of (\d+) turns$/, m => `${m[1]} / ${m[2]} 轮`],
  [/^updated (\d+)s ago · (.*)$/, m => `${m[1]} 秒前更新 · ${m[2]}`],
  [/^· updated (\d+)s ago ·$/, m => `· ${m[1]} 秒前更新 ·`],
  [/^gate · (retrieve|skip)$/, m => `闸门 · ${m[1] === "retrieve" ? "检索" : "跳过"}`],
  [/^gate: retrieve (\d+) · skip (\d+)$/, m => `闸门：检索 ${m[1]} · 跳过 ${m[2]}`],
  [/^tool · (.*)$/, m => `工具 · ${m[1]}`],
  [/^graph · (.*)$/, m => `工作流 · ${m[1]}`],
  [/^(\d+) retrievals?$/, m => `${m[1]} 次检索`],
);
