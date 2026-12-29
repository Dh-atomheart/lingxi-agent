# Getting started

Five steps take you from nothing to a Lingxi that remembers you. Each step ends
with a check, so you know it worked before you move on. Everything runs on your
own machine.

## 1. Install

Lingxi is not on PyPI yet, so there is no one-line install: clone the
repository and install the checkout. That is the same code the tests run, and
the only thing a later `pip install lingxi-agent` would change is where it
lives.

```bash
git clone https://github.com/Dh-atomheart/lingxi-agent && cd lingxi-agent
uv venv && uv pip install -e .
```

### Other ways to run it

In a checkout, `uv run lingxi …` needs no venv activation. Three ways to run it:

| Command | When |
|---|---|
| `uv run lingxi dashboard` | quick start, zero activation (recommended) |
| `source .venv/bin/activate` → `lingxi dashboard` | activate once, bare `lingxi` all session |
| `uv tool install .` → `lingxi dashboard` | install `lingxi` **globally**, forever |

**Check:** `lingxi connections` prints a list of integrations.

## 2. Add one key

```bash
cp .env.example .env
```

Set `LINGXI_PROVIDER=` and paste that provider's key. Anthropic is the default;
OpenAI, Gemini, DeepSeek, MiniMax, Kimi, GLM, OpenRouter, OpenCode Zen and
OpenCode Go work the same way. You can also paste a key in the dashboard
later. Either way the key stays in a `.env` on your machine and is never sent
to the browser.

If you have both OpenCode keys, use **OpenCode Go** for the main loop: its
standard models are the recommended route, while Zen's free models are a
rate-limited fallback. The Models page marks known non-chat or tool-less
models as view-only, labels untested models as unverified, and offers a
**Test** button. That button makes one real, minimal call and records a
timestamped result; opening the page or saving settings does not call a model.

Lingxi reads a model key from three places, and the first one that has it wins:
environment variables set before Lingxi starts, the `.env` in the folder you run
Lingxi from (or the nearest folder above it), and `~/.lingxi-agent/.env`. A key you paste
in the dashboard goes to the folder's `.env` when there is one, and to
`~/.lingxi-agent/.env` when there is not, so Lingxi finds it from any folder. When Lingxi
finds no key, the dashboard's "Set up Lingxi" page lists the paths it checked,
and `lingxi connections` prints the same list under "Model key". A git worktree
does not see the main checkout's `.env`: start Lingxi in the main checkout, or
copy the key's line into `~/.lingxi-agent/.env`.

**Check:** run `lingxi` and say hi. It answers in the terminal.

## 3. Open the dashboard

```bash
lingxi dashboard          # → http://localhost:7777
```

`lingxi` and `lingxi dashboard` are two doors into the **same** Lingxi. The dashboard
is a small web server on your machine (`127.0.0.1`): the browser is the UI, and
the same process runs every turn. Set `TELEGRAM_BOT_TOKEN` and it starts your
Telegram bot too.

**Check:** send a message from the chat dock and watch the Overview diagram
light up as it flows through the harness.

## 4. Watch it remember

Say *"Remember that Alex prefers morning meetings."* Quit, and restart. Then
say *"Book a catch-up with Alex on Friday."*

**Check:** it books 9am, and **Memory ▸ Semantic** lists the fact. Your memory
is one file: `~/.lingxi-agent/state.db`, the same from every folder. Set `LINGXI_HOME`
to keep it somewhere else. If you ran Lingxi before v0.2, your memory is in the
`.lingxi-agent/` folder you ran it from, and Lingxi keeps using it there until you copy
it: `mkdir -p ~/.lingxi-agent && cp -R ./.lingxi-agent/. ~/.lingxi-agent/`.

## 5. Share memory with your other agents (optional)

A remote memory server is optional: several agents can share one over MCP
share, so a fact saved in Claude Code can be recalled here, and the other way
round.

```bash
lingxi plugin install lingxi@lingxi-memory    # or /plugin install lingxi@lingxi-memory in the dashboard chat
lingxi mcp login lingxi_memory              # sign in, once, in your browser
lingxi skill export --to claude,codex     # optional: carry Lingxi's skills too
```

Restart Lingxi to load the `lingxi_memory_*` tools.

**Check:** `lingxi mcp` names the account you signed in as, and
`lingxi connections` lists Lingxi Memory as connected.

To connect Claude Code, Codex, Hermes or Grok Bot to the same memory, see
[integrations](integrations.md#share-one-memory-with-your-other-agents-lingxi-memory).

Beside it, [treg](https://treg.to) gives Lingxi live data when it researches,
on your own treg account:

```bash
lingxi connect treg                       # or /connect treg in the dashboard chat
```

**Check:** `lingxi connections` lists treg as connected, and so does the
**Connections** page. More in
[integrations](integrations.md#live-data-for-research-treg).

## Next

- [The tour](tour.md): the dashboard's tabs, things to try, and the loop up close.
- [Integrations](integrations.md): voice, Telegram, calendars and MCP servers.
- [Commands](commands.md): every `lingxi` and `make` command.
