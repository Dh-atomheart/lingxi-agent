# Connect it to your life

Everything here is opt-in and behind its own extra. None of it changes the
loop — a gateway moves text in and out, an integration is a tool the agent
may call. The four pillars work with none of this installed.

Moved out of the README, which had grown to 569 lines for a project whose
promise is that you can read it in an afternoon. Nothing was rewritten.

## Dashboard network boundary

`lingxi dashboard` and `make dashboard` listen on `127.0.0.1:7777`. Every GET
and POST must carry an exact loopback `Host` for the listening port; a POST with
one of the dashboard's own `Origin`s must also name that same host. This blocks
DNS-rebinding and cross-site pages from reading files or reaching the Workbench.

To bind the plain dashboard beyond loopback, set both its address and the exact
public origin(s) that may reach it:

```bash
LINGXI_DASHBOARD_HOST=0.0.0.0
LINGXI_DASHBOARD_ALLOWED_ORIGINS="https://assistant.example.com"
```

Without an allowed origin, a non-loopback bind refuses to start. The plain
dashboard still has no user login and its SQL console runs arbitrary SQL: put
it behind an authenticating TLS reverse proxy that preserves the `Host` header.

## Talk to it

```bash
uv pip install -e '.[voice]'
lingxi voice        # hands-free: always-listening for "lingxi lingxi"
```

**Hands-free by default.** `lingxi voice` listens for the wake word **"lingxi lingxi"** — a tiny
Whisper model scans the mic; when it hears the phrase, the big model takes over for your
command and speaks the reply. Change or disable it:

```bash
LINGXI_WAKE_WORD="hey lingxi"  lingxi voice     # any phrase, no training
LINGXI_WAKE_WORD=""          lingxi voice     # push-to-talk instead (Enter, speak, Enter)
```

The matcher is ~15 transparent lines with a deterministic eval; it accepts cross-script
variants (`"lingxi lingxi,"`). A trained openWakeWord model is the efficient v2 upgrade.

**A beautiful voice.** Out of the box it uses macOS `say` — and Lingxi auto-picks the nicest
voice you have, preferring a downloaded Premium/Enhanced one (System Settings ▸ Accessibility
▸ Spoken Content ▸ System Voice) over the robotic built-ins. For the real neural upgrade,
install [Kokoro](https://github.com/hexgrad/kokoro) — a fully local, offline British-butler
voice that's picked up automatically, no env var needed:

```bash
uv pip install '.[voice-neural]'          # neural Kokoro (bm_george); pulls torch (~2GB)
```

Override either engine with `LINGXI_VOICE` (a `say` voice name, or a Kokoro voice like `bf_emma`).

## 让模型能跑命令、开网页、操作电脑

三个能力，两种来路。前两个是内置工具（**默认关闭**，因为每个注册的工具都会在
每一轮 prompt 里占位置，终端和浏览器不是每个人每轮都要用的）：

```bash
pip install -e '.[browser]'      # browse_web 需要 Playwright
playwright install chromium       # 浏览器二进制不在 wheel 里，单独下一次

LINGXI_SHELL_TOOL=1               # run_command
LINGXI_BROWSER_TOOL=1             # browse_web
```

`run_command` 的边界是**策略**，不是内核沙箱 —— 这里说实话：

| 有的 | 没有的 |
|---|---|
| 固定从 `~/.lingxi-agent/sandbox` 起步，`cwd` 参数不许越界 | 进程级隔离 |
| 子进程环境里没有任何 API key | 文件系统墙（命令里 `cd ..` 被拒，但这不是内核限制） |
| `cd ..` / `cd /` / `cd C:` / `%VAR%` 一律拒绝 | 网络墙（默认拒绝 curl/pip/git push，靠词表判断） |
| 20 秒超时（最多 120）、8000 字符输出上限 | 真沙箱 —— 除非开 `LINGXI_SHELL_DOCKER=1`（容器，`--network none`，只挂载 sandbox） |

想要真的墙，就开 Docker 那条：`LINGXI_SHELL_DOCKER=1`，那时是 OS 在管，不是这几行正则。

`browse_web` 用 Playwright 驱动真 Chromium：`open / read / click / type / press /
back / links / close`，一个进程一个页面，所以「打开→点→读」是三次调用同一个会话。
只允许 `http` / `https` —— `file://` 不能当读磁盘的后门。

**computer use 没有重写。** 两个开源项目已经把这件事做得比现写的任何东西都好，
而且它们都是 MCP 服务，而 Lingxi 本来就会说 MCP：

```bash
lingxi mcp preset add windows      # CursorTouch/Windows-MCP：看屏幕、点按、打字、切窗口
lingxi mcp preset add playwright   # microsoft/playwright-mcp：多页面/多标签自动化
```

装完重启，工具注册为 deferred；模型用 `tool_search` 找到 `windows_*` /
`playwright_*`，命中的工具在下一次调用可用，默认不会把整台服务器的 schema
全部塞进每一轮 prompt。`windows-mcp`
要求 Python ≥ 3.14，preset 里写的是 `uvx --python 3.14`，uv 会自己把解释器取回来。

### 让 browse_web 操作控制台：用选择器，别用文字

控制台的导航是 **hash 路由**，链接长得像 `#memory`，不是 `/memory`：

```html
<a href="#memory" aria-label="记忆"><span class="lbl">记忆</span></a>
```

所以正确目标是 `a[href="#memory"]`。**按文字点有真实的坑**：一旦对话里出现过
「记忆」两个字，正文气泡里也有一个 `<strong>记忆</strong>`，而它在 DOM 里可能排在
导航前面 —— 点上去没有报错、没有跳转，看起来却像成功了。

`browse_web` 现在做了两件事来兜住它：按文字匹配时**优先 link / button**，点击后
报告命中的元素（`clicked 记忆 <a href=#memory>`），没跳转就直接说
`(no navigation — the target was <strong>)`。

常去的几个：

| 页面 | 选择器 |
|---|---|
| 概览 | `a[href="#overview"]` |
| 记忆 | `a[href="#memory"]` |
| 工具 | `a[href="#tools"]` |
| 数据库 | `a[href="#database"]` |
| 连接 | `a[href="#connections"]` |

语言切换在「设置中心 → 通用 → 界面语言」里（旧版侧栏的 `#lang-toggle` 已移除；
脚本里也可以调用 `setLang("zh")` / `setLang("en")`，会保存选择并刷新页面）。

### Discord：一个频道一个上下文

会话键是 `discord:<guild 或 dm>:<channel>`，所以 `#dev` 里调网页、`#general` 里闲聊，
是两段历史，不会互相污染。私聊也有自己的键（`discord:dm:<channel>`），不和任何频道共用。

实现上只有**一个** agent：切频道时调 `session.switch(键)` 重新装载那段对话的尾部，
而不是每个频道新建一个 agent —— 后者会各开一条 SQLite 连接、各自拉起一个 MCP 子进程
（每个频道一个 `uvx windows-mcp`），开销会失控。

代价：跨频道的连续性没有了（在 A 频道说的，B 频道不知道），而**长期记忆仍然是全局的**
—— 事实和情景不分频道。升级前那些写在 `session_id="discord"` 里的历史不会自动迁移。

## 让灵犀自己按时间跑（schedule_task）

以前只有「系统 cron 调 `lingxi brief`」这一条路：每次一个新进程、各开一条 SQLite、
结果只打在没人看的终端里。现在这件事进了应用内：

```bash
lingxi schedule                                            # 列出所有任务
lingxi schedule add "每天 07:30" "给我今天的日程和天气"
lingxi schedule add "工作日 09:00" "看一遍未读邮件" --to discord:<频道ID>
lingxi schedule run 3                                      # 立刻跑一次，不等时钟
lingxi schedule pause 3 / resume 3 / remove 3
```

agent 也可以自己排：任务描述里说「每天早上 7:30 给我简报」，它会调 `schedule_task`
（`action=create|list|remove|pause|resume`，schedule 支持 `每天 07:30`、`工作日 09:00`、
`每小时`、`every 30m`、`every 2h`）。

**四条设计约束，都是为了让它别出事**：

| 约束 | 为什么 |
|---|---|
| **只在 Lingxi 开着时跑** | 没有常驻服务，就没有"关机也在跑"。任务存在 SQLite 里，关掉就停。 |
| **先推进 `next_run_at` 再执行** | 崩溃最多漏一次，不会重启后把一天的任务补跑十遍 |
| **不追进度** | 合盖五小时，醒来只跑一次，然后从当前时刻继续 —— 五次补跑就是五次计费 |
| **连续失败 5 次自动停用** | 一个坏 prompt 每小时烧一次 key，比停下来更糟 |

结果永远写进 `~/.lingxi-agent/outbox/scheduled-*.md`；设了 `--to` 还会推到对应渠道
（Discord / Telegram 走 REST，不依赖它们的常驻客户端是否健康）。投递失败只报告一次，
不重试 —— 队列越攒越长的定时任务没人敢用。

`--to` 有两种写法，区别是「信箱」还是「对话」：

| 写法 | 效果 |
|---|---|
| `discord:<频道ID>` | 只推送。Discord 不会把 bot 自己发的消息再派发回来，所以那段会话里没有记录 |
| `discord:<服务器ID>:<频道ID>` | 推送 **并** 把这段汇报写进该频道的会话历史，第二天追问时它还记得 |

推送失败时**不写**历史 —— 否则它下一轮会以为自己已经说过了。

## 每个渠道都有一个开关

`Telegram / Discord / 微信 / 飞书 / WhatsApp` 的卡片上都有一个开关，和 `Configure`
分开：**关掉它不删凭据**，所以再打开是一下点击，而不是重新填一遍 token。

```bash
LINGXI_DISABLED_CHANNELS=discord,whatsapp    # 一个变量管所有渠道
```

关掉之后：`lingxi <渠道>` 会打印一行「已在连接页停用」并退出，dashboard 里那个
后台客户端也不会起来。卡片状态变成 **switched off**（不是 `needs setup` —— 这不是
一个待修的配置，是一个决定）。

**Discord 的开关和代理是绑定的。** 这台机器直连 `discord.com` 是超时（DNS 被指向
了错误地址），而 aiohttp 不读 `HTTPS_PROXY`，所以：

- 没有 `HTTPS_PROXY` / `DISCORD_PROXY` 时，Discord 打不开，理由会写在卡片上；
- 清掉代理之后，Discord 的卡片会显示同样的理由，开关也就无从打开。

其余四个渠道是国内直连，不受这个限制。

## Phone to laptop

```bash
pip install -e '.[telegram]'
# message @BotFather, /newbot, put the token in .env, then:
make telegram
```

Text your bot from anywhere and your laptop runs the turn — long-polling, so no
public URL or webhook. Set `TELEGRAM_ALLOWED_USER` to lock it to just you.

## 飞书 (Feishu)

```bash
pip install -e '.[feishu]'
# open.feishu.cn/app → 创建企业自建应用 → 凭证与基础信息
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
FEISHU_ALLOWED_USER=ou_xxx        # 你的 open_id；webhook 模式必填
make feishu
```

**Use the long connection, not a webhook.** 「使用长连接接收事件」 means your
laptop dials out to Feishu, so events arrive with no public URL, no tunnel and
no port forward — the same advantage Telegram's long-polling has. Subscribe to
`im.message.receive_v1` and grant `im:message` + `im:message:send_as_bot`.

A server that already has a public address can run `LINGXI_FEISHU_MODE=webhook`
instead. It listens only on `127.0.0.1` (port 5002) by default; a public
callback must explicitly set `LINGXI_FEISHU_HOST`, a non-empty
`FEISHU_ALLOWED_USER`, and `FEISHU_VERIFICATION_TOKEN`. The token is checked
inside the event payload (or the verification challenge), fail-closed before
the handler runs; an absent token is refused. Encrypted-event mode via
`FEISHU_ENCRYPT_KEY` is not supported by this webhook; use long connection mode.

## WhatsApp

The WhatsApp webhook requires `WHATSAPP_ALLOWED_PHONE`; an empty allowlist
refuses to start and never means "answer anyone". Incoming requests still
require Meta's `X-Hub-Signature-256`; an allowed sender's `message.id` is
de-duplicated for the lifetime of this process so Meta retries do not run a
second turn. Durable de-duplication across restarts is not part of this step.

## 微信 (scan to pair, `lingxi wechat`)

微信「我 → 设置 → 插件 → ClawBot」里那条 CLI 命令装的是
[`@tencent-weixin/openclaw-weixin`](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)
—— 腾讯发布的渠道插件，协议是 iLink Bot API（`ilinkai.weixin.qq.com`），
**不是**个人号逆向。Lingxi 直接实现同一套协议，所以不需要 OpenClaw、不需要
Node.js，也不需要公网地址：

```bash
pip install -e '.[wechat]'      # qrcode 只负责把二维码画在终端里
lingxi wechat login             # 微信扫二维码，确认
lingxi wechat                   # 开始长轮询收消息
```

扫码成功后凭据写到 `~/.lingxi-agent/wechat.json`（0600）。**默认只回应绑定的
那个微信账号** —— 钉死 `WECHAT_ALLOWED_USER` 才会开放给别人。

协议就四个接口：

| 接口 | 作用 |
|---|---|
| `POST ilink/bot/get_bot_qrcode?bot_type=3` | 要一张二维码（`qrcode` + 要编码的链接）|
| `GET ilink/bot/get_qrcode_status?qrcode=…` | 长轮询：`wait` / `scaned` / `expired` / `confirmed` |
| `POST ilink/bot/getupdates` | 35 秒长轮询收消息，带游标 `get_updates_buf` |
| `POST ilink/bot/sendmessage` | 回一条文本，带 `context_token` 才对得上那条消息 |

`ret == -14` 表示会话过期 —— 唯一需要人重新扫码的失败，网关会停在那儿告诉你。

ClawBot 目前是灰度：账号没有这个插件入口时，二维码里没有可绑定的身份，扫码会
失败。这不是代码问题。

## Brief me on my week (Apple Calendar + Mail)

```bash
LINGXI_APPLE_TOOLS=1 make brief      # macOS; grant the permission prompts once
```

Lingxi reads your **real** Calendar.app (including events invited by email) and
recent Apple Mail, cross-references your memory, and writes a focus-first briefing
with clickable `message://` links. Cron it for a morning greeting:

```
30 7 * * *  cd ~/lingxi-agent && make brief
```

It runs through the normal harness, so it animates on the dashboard like any turn.

## Mirror created events to Google Calendar

The local SQLite database and `calendar.ics` stay authoritative. To also write
`calendar(action="create")` results to Google Calendar, install the opt-in extra and configure
[Application Default Credentials](https://cloud.google.com/docs/authentication/provide-credentials-adc):

```bash
pip install -e '.[gcal]'
# Keep the downloaded client file OUTSIDE the repo — it is only an input to
# gcloud, which stores the resulting credentials in ~/.config/gcloud/.
gcloud auth application-default login \
  --client-id-file=~/.config/lingxi/gcal-client.json \
  --scopes=https://www.googleapis.com/auth/calendar.events
LINGXI_GOOGLE_CALENDAR=1 lingxi
```

Nothing secret ever needs to live in the repo: the client file is read once by
`gcloud`, and the credentials it mints land in `~/.config/gcloud/`. (`.gitignore`
also blocks `credentials.json` and `*token*.json` as a second line of defence.)

The target defaults to the signed-in user's `primary` calendar; set
`LINGXI_GOOGLE_CALENDAR_ID` for another calendar. `calendar(action="list")` still reads the
local database. Google failures never roll back the local event, and attendee
notifications are suppressed (`sendUpdates=none`).

## Episodic memory as Markdown in your own folder

Semantic memory is queried; episodic memory is *read* — "what happened last
week" is a scroll, not a lookup. That is what a folder of dated notes is good
at, so episodes can live in one:

```bash
LINGXI_EPISODIC_STORE=markdown
LINGXI_EPISODIC_DIR=/path/to/vault/灵犀/情景     # a folder of its OWN
```

One file per day, one bullet per episode, frontmatter saying where it came from:

```markdown
---
date: 2026-11-17
source: lingxi
---

- 整理了季度报告，发现华东区掉了 12%
- 下午和产品对了下季度的排期
```

Obsidian picks it up as soon as the file lands (it is just a file), and because
the folder is dedicated, a Daily Notes plugin writing `2026-11-17.md` at the
vault root cannot collide with it. `LINGXI_EPISODIC_STORE=notion` is the same
idea with a hosted database instead of a folder; `sqlite` (the default) keeps
them in `state.db` with an index.

Append-only on purpose: a turn only ever adds a line, so a day you edited by
hand is never rewritten. Deleting an episode from the dashboard removes that
one bullet. Retrieval reads the folder directly — no cache, because a cache
here would be a second source of truth to get wrong.

## Share one memory with your other agents (Lingxi Memory)

Lingxi's own memory is local. Each fact is also written to `~/.lingxi-agent/memory/`,
one file per fact, which is the shape an importer reads; episodes, `MEMORY.md`
and `state.db` are never written there.

**Shared memory across agents is optional and bring-your-own.** Lingxi can talk
to any remote memory server that speaks MCP: point `LINGXI_MEMORY_URL` at it,
install the `lingxi-memory` plugin (or add the server to `~/.lingxi-agent/mcp.json`),
and sign in once.

```bash
export LINGXI_MEMORY_URL=https://memory.example.com/mcp   # your server
lingxi plugin install <path-or-repo>                      # or: lingxi connect lingxi-memory
lingxi mcp login lingxi_memory                             # sign in, once, in your browser
```

There is no default address and no service run by this project, so nothing is
sent anywhere until you name one. Once connected, the plugin's `Stop` hook sends
each message and reply to that server, which extracts the memories (spec 021);
`lingxi connect lingxi-memory` skips the plugin and sends each fact
consolidation keeps instead (spec 006). Facts kept before you connected stay in
`~/.lingxi-agent/memory/` for the importer.

To connect the same memory from another agent, use that agent's own MCP settings
and give it the same address:

| Agent | How it connects |
|---|---|
| Claude Code, Codex, Hermes | their MCP settings: a remote (streamable HTTP) server at your `LINGXI_MEMORY_URL`, with a bearer token if your server wants one |
| Grok Bot | Settings → Plugins → custom connector: the same URL, header `Authorization: Bearer <key>` |
| Any MCP client | a remote (streamable HTTP) server at the same URL |

Grok Bot and Muse Code are not yet tested by us. Grok Bot runs in the cloud,
and its connector form takes a URL and a header rather than a browser sign-in,
which is why it needs a key. Keep that key in Grok Bot's own form, never in a
file in this repo.

### Carry your skills too

```bash
lingxi skill export --to claude,codex    # ~/.claude/skills/ and ~/.codex/skills/
lingxi skill export --project            # ./.claude/skills/, which Muse Code also reads
```

Each skill folder is copied as it is. A copy you changed in the other agent is
kept unless you pass `--force`. Skills that call Lingxi's own tools (a calendar
skill calls `calendar`) arrive as instructions without those tools behind
them. Saving skills into Lingxi Memory, so a cloud agent like Grok Bot can recall
them, waits until Lingxi Memory has a place for skills.

## Live data for research (treg)

[treg](https://treg.to) is an MCP server with thousands of endpoints behind
it: search results, keyword data, companies and people, social profiles, ad
libraries, web pages. With it connected, a question like "research the
competitors of mem0" is answered from live sources rather than the model's
memory.

```bash
pip install -e '.[mcp]'
lingxi connect treg            # or /connect treg in the dashboard chat
```

That adds `{"name": "treg", "url": "https://treg.to/mcp/", "oauth": true}` to
`~/.lingxi-agent/mcp.json`, next to any servers already there, and opens treg's own
sign-in page once. Restart Lingxi and its tools appear as `treg_*`. Running it
again adds nothing; a server you named `treg` that points somewhere else is
left alone, and the command says so. On your own machine treg is your own
account and bills you directly. The **Connections** page shows treg as
connected, not signed in or not added, with a Connect button that runs the
same `/connect treg` in the chat.

A long-lived deployment needs none of this: its container reaches treg
through the platform's relay, and the calls are charged to its credits (the
hosted deployment lives in its own private checkout, not in this repository).
To use your own treg account there
instead, click Configure on the treg card and paste an org-scoped treg key:
calls then go straight to `https://treg.to/mcp/` and treg bills your account,
not your credits. Clear the key to go back to the relay.

`TREG_API_KEY` works the same on your own machine: when it is set in `.env`,
Lingxi reaches the `treg` server in `mcp.json` at treg.to with that key instead
of the sign-in, and the key is sent only to treg.

## Let Jev decide which memories earn a slot

```bash
TYPESAFE_API_KEY=...      # typesafe.ai
LINGXI_SLOT_GATE=jev
```

With both set, Jev scores every retrieved memory against your message and only
the ones that change the answer go into the prompt; it also scores facts before
consolidation stores them. One call per turn, about a quarter of a second. Leave
either unset, or let TypeSafe be unreachable, and Lingxi behaves as before. The
TypeSafe card on Connections sets both.

## Connect MCP servers

```bash
pip install -e '.[mcp]'
```

Create `~/.lingxi-agent/mcp.json` and any Model Context Protocol server's tools appear to
the agent, namespaced `<server>_<tool>` (and in the dashboard's Tools ▸ MCP tab):

```json
{"servers": [{"name": "fs", "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]}]}
```

**Node-free demo** — a tiny self-contained Python MCP server ships in the repo:

```bash
cp examples/mcp.demo.json .lingxi-agent/mcp.json   # points at evals/fixtures/mcp_demo_server.py
make dashboard                               # demo_word_count / demo_reverse_text appear in Tools
```

Same pattern scales to any server, yours or a vendor's — no changes to Lingxi's code.

Servers start in the background and are isolated from one another. A malformed
entry, a slow handshake or a failed server only affects that server; healthy
servers publish tools as they become ready, and failed tools are withdrawn. An
optional per-server `startup_timeout_sec` or `tool_timeout_sec` overrides the
bridge defaults. For hand-edited configurations, put each server (or a
`{"servers": [...]}` list) in its own `mcp.d/*.json`; those files are parsed
independently, so a syntax error in one does not stop the others. An unreadable
legacy `mcp.json` is also reported without blocking local tools or plugin
servers.

### Remote servers (Streamable HTTP)

A server that is already running somewhere else is named by `url` instead of
`command`. This is the MCP spec's transport for remote servers; the older
HTTP+SSE transport is deprecated and is not supported.

```json
{"servers": [{"name": "lingxi_memory",
              "url": "https://your-host/mcp",
              "auth_env": "LINGXI_MEMORY_API_KEY"}]}
```

`auth_env` names an **environment variable**; its value is sent as
`Authorization: Bearer <value>`. The credential never goes in `mcp.json` —
that file gets pasted into bug reports, and a bearer token in one is a leaked
credential. If the variable is not exported, Lingxi says so by name rather than
connecting anonymously and letting the server's 401 look like an outage.

A remote server that restarts forgets every session it had, and answers the
next call with HTTP 404 "Session not found". Lingxi then opens a new session and
sends that call once more, as the MCP spec asks of a client. Calls that find
the session gone at the same moment share one new session.

### Signing in instead of holding a key

A server that speaks MCP's authorization spec needs no key at all. Say so, and
Lingxi opens your browser on first use:

```json
{"servers": [{"name": "lingxi_memory",
              "url": "https://your-host/mcp",
              "oauth": true}]}
```

Nothing is issued out of band and nothing is pasted anywhere. Lingxi registers
itself with the server, catches the redirect on `127.0.0.1:41765`, and keeps
the result in `~/.lingxi-agent/mcp-auth/<server>.json`, written `0600` — one file per
server, so a corrupt one costs a single connection rather than all of them.
Delete that file to sign out.

`oauth` and `auth_env` are two answers to one question, so naming both is
refused rather than resolved by precedence.

### Which account am I signed in as?

```bash
lingxi mcp                      # every server, and the account each knows you as
lingxi mcp login lingxi_memory    # sign in again — as someone else, or after expiry
lingxi mcp logout lingxi_memory   # forget the token
```

Two agents pointed at the same server as two different people look exactly
like a broken server: you write something in one and the other cannot find it.
`lingxi mcp` prints the email, so the mismatch is visible in one line instead of
inferred from missing memories.

`login` signs out first on purpose. Without that the stored token is still
valid, the server never asks who you are, and "sign in as someone else"
silently keeps the account you were trying to leave.

Headless or over SSH there is no browser to open: the authorization URL is
printed, and you can finish the sign-in from any machine that has one.

Try it against the demo server, no remote host required:

```bash
python evals/fixtures/mcp_demo_server.py --http --port 8931
# .lingxi-agent/mcp.json → {"servers": [{"name": "demo", "url": "http://127.0.0.1:8931/mcp"}]}
```

Requires `mcp>=2.1` (`pip install -e '.[mcp]'`). The 1.x SDK spelled this
transport differently and the remote branch does not work on it.
