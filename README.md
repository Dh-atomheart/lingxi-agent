<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lingxi-mark-on-dark.svg">
  <img src="docs/brand/lingxi-mark-on-light.svg" alt="Lingxi" width="76" align="right">
</picture>

# 灵犀 · lingxi-agent

**你自己的 AI 助手，跑在你自己的电脑上。代码一个下午能读完。**

Lingxi (灵犀) is a local-first personal assistant built on four pillars you can actually
read: **Harness · Loop · Memory · Eval/LLM-Ops**. No framework hides the interesting part.

- **Local-first.** Your memory is one SQLite file. Open it. Read it. It's yours.
- **Memory is the hero.** Semantic + episodic + procedural — with a gate that decides *whether*
  to remember, and a pass that decides *what* to keep.
- **The loop is ~95 lines** of plain Python. Step through it.
- **Watch it think.** A local dashboard lights up every message as it flows through the harness.
- **Eval built in.** Deterministic tests *and* LLM-as-judge, side by side, with a release gate.
- **中文开箱可用.** The dashboard, the terminal, the assistant's own replies and the memory
  search all speak Chinese. See [README.zh-CN.md](README.zh-CN.md).

## Quickstart

Lingxi is not on PyPI yet — there is no release to `pip install`. Clone it and
install the checkout; that is two commands and it is the same code the tests
run.

```bash
git clone https://github.com/Dh-atomheart/lingxi-agent && cd lingxi-agent
uv venv && uv pip install -e .      # create the env + install the `lingxi` command
cp .env.example .env                # pick a provider, paste ONE key
uv run lingxi                       # talk to it in the terminal
uv run lingxi dashboard             # …or the browser cockpit → localhost:7777
```

No `uv`? `python -m venv .venv && . .venv/bin/activate` (Windows:
`.venv\Scripts\activate`) then `pip install -e .` does the same thing.

**Now try it.** *"Remember that Alex prefers morning meetings."* Quit. Restart.
*"Book a catch-up with Alex on Friday."* → it remembers, and books 9am. Your memory is one
file: `~/.lingxi-agent/state.db`, the same from every folder.

**Use the model you already pay for.** Anthropic (default), OpenAI, Gemini, DeepSeek, MiniMax,
Kimi, GLM, OpenRouter, xAI, OpenCode Zen/Go. Set `LINGXI_PROVIDER=`, paste the key, done.
One dialect in the loop; a [~60-line adapter](lingxi/loop/models.py) handles the rest.
Providers are one table in [`lingxi/providers.toml`](lingxi/providers.toml).

New to it? **[Getting started](docs/getting-started.md)** walks the whole setup, with a check
at the end of every step. 中文说明见 **[README.zh-CN.md](README.zh-CN.md)**。

## Language

```bash
LINGXI_LANG=zh     # 简体中文: dashboard, terminal, and the model's default reply language
LINGXI_LANG=en     # English
```

Unset, it follows the OS locale (`LANG` / `LC_ALL`), then the browser's own preference.

## What's inside

| Pillar | In one line | Read more |
|---|---|---|
| **Harness** | gateways (terminal, dashboard, voice, Telegram, Discord, WhatsApp) and tools around one loop | [architecture](docs/architecture.md) |
| **Loop** | ~95 lines of plain Python: reason, act, repeat, with two ways to stop | [the tour](docs/tour.md#the-loop) |
| **Memory** | semantic, episodic and procedural (skills); a gate decides *whether* to remember, consolidation decides *what* to keep | [the tour](docs/tour.md#the-retrieval-gate) |
| **Eval / LLM-Ops** | deterministic tests and LLM-as-judge side by side, a release gate, a trace for every turn | [evals](docs/evals.md) |

## Docs

| Read | For |
|---|---|
| [Getting started](docs/getting-started.md) | installing, the first run |
| [The tour](docs/tour.md) | the dashboard, things to try, the loop, graph workflows, skills |
| [Architecture](docs/architecture.md) | every box on the diagram, and the file behind it |
| [Integrations](docs/integrations.md) | voice, Telegram, calendars, MCP servers |
| [Commands](docs/commands.md) | every `lingxi` and `make` command |
| [Evals & tracing](docs/evals.md) | the two kinds of eval, the release gate, traces and spend |
| [Roadmap](docs/roadmap.md) | what is live, what is still a skeleton |

## Project

- **Author:** DorianYu
- **Package:** `lingxi-agent` · **CLI:** `lingxi` · **state:** `~/.lingxi-agent/`

## Licence

MIT — see [LICENSE](LICENSE). The bundled fonts are SIL OFL 1.1
(`lingxi/ops/static/fonts/OFL-*.txt`). The mark and the name 灵犀 belong to this project;
the two SVGs in `docs/brand/` and `lingxi/ops/static/lingxi-mark.svg` are theirs to change.

This project began as a fork of an MIT-licensed assistant and keeps that licence's original
copyright notice in [LICENSE](LICENSE), as the MIT terms require. Everything else — the name,
the mark, the docs, the optional memory service — is this project's own.
