<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lingxi-mark-on-dark.svg">
  <img src="docs/brand/lingxi-mark-on-light.svg" alt="灵犀" width="76" align="right">
</picture>

# 灵犀 · lingxi

**你自己的 AI 助手，跑在你自己的电脑上。**

记忆是一个 SQLite 文件，模型用你已经在付费的那家，循环一百多行 Python。
没有框架把这些藏起来：核心的四条路径，一个下午读得完。

English: [README.en.md](README.en.md)

## 三步跑起来

```bash
git clone https://github.com/Dh-atomheart/lingxi-agent && cd lingxi-agent
uv venv && uv pip install -e .      # 建环境，装上 lingxi 命令
cp .env.example .env                # 挑一家 provider，粘一把 key
uv run lingxi                       # 在终端里跟它说话
```

浏览器控制台：`uv run lingxi dashboard` → localhost:7777。

还没发 PyPI，`pip install lingxi-agent` 现在会 404；打第一个 tag 之后才会有这一行。
没有 uv 就用 `python -m venv .venv`，激活后 `pip install -e .`。

**试一试**：说「记住阿历克斯喜欢上午开会」，退出，再进来问「阿历克斯什么时候方便」。
它会从记忆里翻出来，约在九点。记忆就是 `~/.lingxi-agent/state.db` 一个文件。

## 它在做什么

| 支柱 | 一句话 |
|---|---|
| **骨架** | 终端、浏览器、语音、Telegram、Discord、微信、飞书、WhatsApp，围着同一个循环 |
| **循环** | 想、做、再想，两种停止条件；[`lingxi/loop/agent.py`](lingxi/loop/agent.py) |
| **记忆** | 语义、情景、程序三层；一个闸门决定要不要记，一次整理决定留下什么 |
| **评测** | 确定性用例与模型评判并存，一条发布闸门，每回合一份 trace |

细节在 [架构](docs/architecture.md)、[导览](docs/tour.md)、[评测](docs/evals.md)。

## 桌面端

同一套本地守护进程，外面加一层 Tauri 窗口：左侧是能力与工作区，中间是对话，右侧是实时透视。
`Ctrl+K` 打开命令面板，`Ctrl+I` 收起透视栏。

[![灵犀桌面端：对话首屏](docs/screenshots/desktop/chat-zh.png)](docs/screenshots/desktop/chat-zh.png)

| 电脑操作与浏览器预设 | 定时任务 |
|:---:|:---:|
| [![MCP：Windows computer use 与 Playwright](docs/screenshots/desktop/mcp-zh.png)](docs/screenshots/desktop/mcp-zh.png) | [![定时任务](docs/screenshots/desktop/schedule-zh.png)](docs/screenshots/desktop/schedule-zh.png) |
| 一键接入 Windows 电脑操作与 Playwright 浏览器 | 按时间自动跑一轮，结果写入 outbox 或推送到指定频道 |

| 命令面板 · `Ctrl+K` | 运行与观测 |
|:---:|:---:|
| [![命令面板](docs/screenshots/desktop/palette-zh.png)](docs/screenshots/desktop/palette-zh.png) | [![运行与观测](docs/screenshots/desktop/observability-zh.png)](docs/screenshots/desktop/observability-zh.png) |
| 快捷操作、视图跳转、模型切换与最近会话 | 实时链路、上下文分布与跨请求趋势 |

Windows 启动：完成上面的环境后双击 `start-desktop.vbs`。安装包（开发者预览，仍需本机
checkout 与 `.venv`）与打包说明见 [桌面端文档](desktop/README.md)。

## 三条边界

- **key 只在你的机器上。** 除了你自己配的那几个地址（provider、MCP 服务、记忆服务），
  没有隐藏的网络调用；安装时不执行任何东西。
- **记忆默认是一个文件。** `sqlite3` 打开就能看，删掉就能重来，拷到另一台机器就跟着走。
- **花在哪儿看得见。** 每回合一行用量、一份 trace，都落在本机。

## 语言

```bash
LINGXI_LANG=zh    # 界面、终端、助手回复、记忆检索都是中文
LINGXI_LANG=en    # 英文
```

不设就跟随系统语言，再跟随浏览器。

## 文档

| 想知道 | 读 |
|---|---|
| 装好之后的每一步 | [上手](docs/getting-started.md)（英文） |
| 控制台长什么样、能试什么 | [导览](docs/tour.md) |
| 每个框对应哪个文件 | [架构](docs/architecture.md) |
| 语音、消息、日历、MCP | [集成](docs/integrations.md) |
| 命令一览 | [命令](docs/commands.md) |
| 现在什么能用、什么坏着 | [状态](docs/status.md) |
| 怎么贡献 | [CONTRIBUTING](CONTRIBUTING.md) |

## 许可

MIT，见 [LICENSE](LICENSE)。打包进来的字体是 SIL OFL 1.1
（`lingxi/ops/static/fonts/OFL-*.txt`）。「灵犀」这个名字与标识属于本项目。

## 致谢

本项目以 [waku-agent](https://github.com/ShenSeanChen/waku-agent) 为基础开发。感谢原作者 Sean Chen 与所有贡献者的开源工作；按 MIT 许可要求，[LICENSE](LICENSE) 中保留了原项目的版权声明。
