<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lingxi-mark-on-dark.svg">
  <img src="docs/brand/lingxi-mark-on-light.svg" alt="灵犀" width="76" align="right">
</picture>

# 灵犀 · lingxi-agent

**你自己的 AI 助手，跑在你自己的电脑上。代码一个下午能读完。**

灵犀是一个「本地优先」的个人智能体：模型可以是你已经在付费的任意一家，记忆是你本机的
一个 SQLite 文件，循环只有约 95 行 Python。作者：**DorianYu**。

- **本地优先**：记忆就是 `~/.lingxi-agent/state.db` 一个文件，打开就能看，删掉就能重来。
- **记忆是主角**：语义 / 情景 / 程序三层，外加一个判断「要不要记」的闸门。
- **循环只有约 95 行**：可以一行一行读的那种。
- **看得见它在想**：本地控制台把每条消息流过骨架的过程点亮。
- **自带评测**：确定性测试 + 模型评判，外加发布闸门。
- **中文开箱可用**：界面、终端、助手回复、记忆检索全部中文。

---

## 安装

需要 **Python 3.11 或更新**。Windows、macOS、Linux 都可以。

```bash
git clone https://github.com/Dh-atomheart/lingxi-agent && cd lingxi-agent
uv venv && uv pip install -e .
```

没有 `uv` 就用 pip：

```bash
python -m venv .venv
# Windows
.venv\Scripts\activate
# macOS / Linux
source .venv/bin/activate

pip install -e .
```

还没有 PyPI 版本，所以 `pip install lingxi-agent` 现在会 404 —— 上面那条 clone
安装就是当前唯一的装法。第一个 tag 打出去之后，这里才会换成一行 `pip install`。

---

## 配一个模型

第一次运行 `lingxi` 会告诉你缺密钥。三种配法，任选一种。

**1. 控制台里点（推荐）**

```bash
lingxi dashboard      # → http://localhost:7777
```

首屏就是提供商选择页，点一个，粘贴 Key，保存。

**2. 写进 `.lingxi-agent/.env`**（在任何目录下都能找到）

```
DEEPSEEK_API_KEY=sk-...
LINGXI_PROVIDER=deepseek
```

**3. 临时用环境变量**

```bash
# Windows PowerShell
$env:LINGXI_PROVIDER="deepseek"; $env:DEEPSEEK_API_KEY="sk-..."
# macOS / Linux
LINGXI_PROVIDER=deepseek DEEPSEEK_API_KEY=sk-... lingxi
```

### 中国大陆可用的四家

| 提供商 | `LINGXI_PROVIDER=` | 密钥变量 | 申请地址 |
|---|---|---|---|
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` | https://platform.deepseek.com/api_keys |
| Kimi（月之暗面） | `kimi` | `MOONSHOT_API_KEY` | https://platform.moonshot.ai/console/api-keys |
| GLM（智谱） | `glm` | `ZHIPU_API_KEY` | https://z.ai/manage-apikey/apikey-list |
| MiniMax | `minimax` | `MINIMAX_API_KEY` | https://platform.minimaxi.com/user-center/basic-information |

Kimi、GLM、MiniMax 都有中国大陆和海外两套接入点，默认走哪个在
`lingxi/providers.toml` 里，用 `<提供商>_BASE_URL` 可以覆盖。

国外提供商（Anthropic、OpenAI、Gemini、OpenRouter、xAI 等）同样支持，只是首屏不优先展示。

---

## 第一次对话

```bash
lingxi
```

```text
你 › 记住：阿历克斯喜欢上午开会
灵犀 › 记住了。……
```

退出再进来，问它「阿历克斯什么时候方便开会」—— 它会从记忆里翻出来，约在上午九点。

记忆就是一个文件：`~/.lingxi-agent/state.db`（Windows 上是 `C:\Users\你\.lingxi-agent\state.db`）。
你可以直接 `sqlite3` 打开看，也可以删掉重来。

---

## 打开控制台

```bash
lingxi dashboard      # http://localhost:7777
```

中文界面下你会看到：概览（一张能点的架构图）、网关（所有渠道的对话收件箱）、循环、
工作流、记忆、工具、数据库（只读 SQL 控制台）、可观测性、评测，以及右侧常驻对话栏。

侧栏底部可以在 `中文 / EN` 之间切换，主题按钮在深色/浅色/跟随系统之间循环。

---

## 界面里能用的东西

- **对话**：回车发送、Shift+回车换行、`Esc` 停止生成；「历史 ▾」里可以复制整段对话、
  导出为 Markdown；每条回复下方有闸门判断、耗时、步数和工具调用。
- **记忆**：事实多了以后会出现搜索框，输入中文即时过滤（比如搜「游泳」）。
- **模型**：右侧对话栏顶部的胶囊可以直接换模型，不用离开对话。
- **首次配置**：首屏只列 DeepSeek / Kimi / GLM / MiniMax 四个，其余一键展开。

---

## 语言设置

```bash
# .lingxi-agent/.env 或环境变量
LINGXI_LANG=zh        # 简体中文（界面 + 终端 + 回复默认语言）
LINGXI_LANG=en        # English
```

不设置时按这个顺序决定：**浏览器语言 → 系统区域设置（`LANG`/`LC_ALL`）→ 英文**。
所以在中文系统上通常什么都不用配。

助手回答时会跟随你的语言：你用英文问，它就用英文答；`LINGXI_LANG=zh` 时默认简体中文。
代码、命令、路径、模型名一律不翻译。

---

## 常用命令

| 命令 | 作用 |
|---|---|
| `lingxi` | 终端里对话 |
| `lingxi dashboard` | 浏览器控制台（localhost:7777） |
| `lingxi connections` | 查看已配置的集成及状态 |
| `lingxi telegram` / `discord` / `whatsapp` | 从手机跟它聊 |
| `lingxi wechat` | 微信扫码直连（官方 ClawBot / iLink 通道） |
| `lingxi mcp preset add windows` | 电脑操作（computer use，装官方 MCP 服务） |
| `lingxi feishu` | 飞书（长连接，不需要公网地址） |
| `lingxi voice` | 语音对话（需要 `pip install -e ".[voice]"`） |
| `lingxi schedule` | 让灵犀自己按时间跑（`add 每天 07:30 "…"`） |
| `lingxi brief` | 晨间简报（日历 + 邮件 + 记忆） |
| `lingxi gather` | 并行抓 GitHub / 网页 / 日历 / 记忆，合成一份摘要 |
| `lingxi skill install <地址>` | 安装社区技能 |
| `lingxi evals turns` | 给已追踪的对话打分 |

`lingxi --help` 会以当前语言输出完整列表。

---

## 常见问题

**Windows 上中文显示成问号或乱码？**
用 Windows Terminal 或 PowerShell 7（默认 UTF-8）。老的 `cmd.exe` 在 cp936 代码页下
会把箭头和部分符号替换掉，灵犀已经做了容错（不会崩），但中文建议用 Windows Terminal。

**报 `UnicodeDecodeError: 'gbk' codec can't decode ...`？**
旧版本的已知问题，本分支已把所有文本读写统一成 UTF-8 / `encoding="utf-8"`。
如果你自己的脚本读灵犀的文件，记得也带上 `encoding="utf-8"`。

**Apple 日历 / Apple 邮件在 Windows 上没有？**
那几项是 macOS 专用的（走 AppleScript），Windows 上会自动标记为不可用，不影响其他功能。
Windows 上日程写在本机 `calendar.ics` 和 `state.db` 里。

**没有 Key 能不能先看看界面？**
可以：界面会停在初始化页，但侧栏、主题、语言切换都能点。配好 Key 后整页会立刻解锁。

**想把「情景记忆」存在自己的笔记里（Obsidian / Logseq）？**

```bash
# .lingxi-agent/.env
LINGXI_EPISODIC_STORE=markdown
LINGXI_EPISODIC_DIR=D:\Obsidian\我的库\灵犀\情景      # 建议单独一个文件夹
```

每天一个 `2026-11-17.md`，每条记忆一行 `- …`，Obsidian 会立刻看到。只追加、不重写，
你自己在这个文件里加的行也不会被覆盖（记得别把它和 Daily Notes 放同一层）。

**它会把我的数据发到哪里？**
模型调用发给你选的那家提供商；除此之外没有隐藏的网络请求。记忆、日历、对话记录都在
`~/.lingxi-agent/`。可选的「云端记忆」默认关闭，且需要你自己配置服务地址（`LINGXI_MEMORY_URL`），
不会默认连任何第三方。

---

## 目录结构（最重要的几个文件）

```
lingxi/loop/agent.py            一轮对话的循环（~95 行）
lingxi/memory/                  语义 / 情景 / 程序记忆
lingxi/ops/dashboard.py         控制台的服务端（stdlib HTTP）
lingxi/ops/static/              控制台前端（无构建步骤）
lingxi/ops/static/js/i18n.js    中文界面的引擎
lingxi/ops/static/js/i18n-zh.js 中文词表（想加翻译就改这个文件）
lingxi/lang.py                  Python 侧的中文文案与语言判定
lingxi/providers.toml           所有提供商的唯一数据源
```

---

## 许可

代码采用 MIT 许可，见 [LICENSE](LICENSE)。随包附带的字体是 SIL OFL 1.1
（`lingxi/ops/static/fonts/OFL-*.txt`）。名称「灵犀」与标志属于本项目。

本项目最初 fork 自一个 MIT 许可的助手，并按 MIT 条款在 [LICENSE](LICENSE) 中保留了
原始版权声明；除此之外的名称、标志、文档与集成均属本项目。
