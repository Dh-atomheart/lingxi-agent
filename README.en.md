<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lingxi-mark-on-dark.svg">
  <img src="docs/brand/lingxi-mark-on-light.svg" alt="Lingxi" width="76" align="right">
</picture>

# Lingxi · lingxi

**Your own AI assistant, running on your own machine.**

Memory is one SQLite file, the model is the one you already pay for, and the loop
is a little over a hundred lines of Python. No framework hides any of it: the
four core paths are readable in an afternoon.

中文: [README.md](README.md)

## Quickstart

```bash
git clone https://github.com/Dh-atomheart/lingxi-agent && cd lingxi-agent
uv venv && uv pip install -e .      # create the env, install the `lingxi` command
cp .env.example .env                # pick a provider, paste ONE key
uv run lingxi                       # talk to it in the terminal
```

Browser cockpit: `uv run lingxi dashboard` → localhost:7777.

There is no PyPI release yet — `pip install lingxi-agent` returns 404 until the
first tag. Without `uv`: `python -m venv .venv`, activate it, `pip install -e .`.

**Try it.** Say "remember that Alex prefers morning meetings", quit, restart, then
ask when Alex is free. It finds the fact and books 9am. That memory is one file:
`~/.lingxi-agent/state.db`.

## What is inside

| Pillar | In one line |
|---|---|
| **Harness** | terminal, browser, voice, Telegram, Discord, WeChat, Feishu, WhatsApp — one loop behind all of them |
| **Loop** | reason, act, repeat, with two ways to stop; [`lingxi/loop/agent.py`](lingxi/loop/agent.py) |
| **Memory** | semantic, episodic and procedural; a gate decides *whether* to remember, a pass decides *what* to keep |
| **Eval** | deterministic cases and LLM-as-judge side by side, one release gate, a trace per turn |

More: [architecture](docs/architecture.md), [the tour](docs/tour.md), [evals](docs/evals.md).

## Desktop

The same local daemon behind a Tauri window: capabilities and workspaces on the left, chat in the
middle, and a live inspector on the right. `Ctrl+K` opens the command palette; `Ctrl+I` collapses
the inspector.

[![Lingxi desktop: chat first](docs/screenshots/desktop/chat-en.png)](docs/screenshots/desktop/chat-en.png)

| Computer use & browser presets | Scheduled tasks |
|:---:|:---:|
| [![MCP: Windows computer use and Playwright](docs/screenshots/desktop/mcp-en.png)](docs/screenshots/desktop/mcp-en.png) | [![Scheduled tasks](docs/screenshots/desktop/schedule-en.png)](docs/screenshots/desktop/schedule-en.png) |
| Install Windows computer use and Playwright with one click | Run a prompt on a clock; deliver it to the outbox or a configured channel |

| Command palette · `Ctrl+K` | Observability |
|:---:|:---:|
| [![Command palette](docs/screenshots/desktop/palette-en.png)](docs/screenshots/desktop/palette-en.png) | [![Runtime observability](docs/screenshots/desktop/observability-en.png)](docs/screenshots/desktop/observability-en.png) |
| Quick actions, view jumps, model switching and recent threads | Live routing, context breakdown and trends across requests |

On Windows, after setting up the environment above, double-click `start-desktop.vbs`. The installer
(developer preview; still requires a local checkout and `.venv`) and packaging notes are in
[desktop/README.md](desktop/README.md).

## Three boundaries

- **Keys stay on your machine.** The only outbound paths are the ones you configure
  (provider, MCP servers, memory service); nothing is hidden and nothing runs at
  install time.
- **Memory is one file by default.** Open it with `sqlite3`, delete it to start
  over, copy it to another machine and it comes along.
- **Spend is visible.** One usage line and one trace per turn, both local.

## Language

```bash
LINGXI_LANG=en    # dashboard, terminal, replies, memory search
LINGXI_LANG=zh    # 简体中文
```

Unset, it follows your OS locale, then the browser.

## Docs

| Read | For |
|---|---|
| [Getting started](docs/getting-started.md) | installing, the first run |
| [The tour](docs/tour.md) | the dashboard, things to try, the loop, graph workflows, skills |
| [Architecture](docs/architecture.md) | every box on the diagram, and the file behind it |
| [Integrations](docs/integrations.md) | voice, messaging, calendars, MCP servers |
| [Commands](docs/commands.md) | every `lingxi` and `make` command |
| [Status](docs/status.md) | what works, what is known-broken |
| [Contributing](CONTRIBUTING.md) | the easiest first pull request |

## Licence

MIT — see [LICENSE](LICENSE). The bundled fonts are SIL OFL 1.1
(`lingxi/ops/static/fonts/OFL-*.txt`). The name 灵犀 and the mark belong to this project.

## Acknowledgements

This project is built on [waku-agent](https://github.com/ShenSeanChen/waku-agent). Thank you to Sean Chen and all of its contributors for making their work open source; the original copyright notices are kept in [LICENSE](LICENSE) as the MIT licence requires.
