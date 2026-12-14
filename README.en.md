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

This project began as a fork of an MIT-licensed assistant and keeps that licence's
original copyright notice in [LICENSE](LICENSE), as the MIT terms require.
