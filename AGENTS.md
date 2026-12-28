# AGENTS.md — read this first

Lingxi is a local-first personal assistant that shows the four pillars behind
every serious agent: Harness, Loop, Memory, and Eval/LLM-Ops. It began as a
repo you could read in an afternoon and is growing into a full open-source
assistant. Every change must keep it **clear, honest code a newcomer can
follow**: the project will get bigger, and it must never get muddier.

This file is for everyone who changes the repo, human or coding agent. A test
caps it at 100 lines, so the detail lives in the files it points to.

## Before you… read…

| Before you | Read |
|---|---|
| run Lingxi for the first time | [docs/getting-started.md](docs/getting-started.md) |
| start anything non-trivial | [docs/status.md](docs/status.md): what works and what is known-broken |
| decide how much process a change needs | [conventions §2](docs/context/conventions.md#2-how-much-process-a-change-needs) |
| add capability (tool, gateway, provider, store) | [conventions §3](docs/context/conventions.md#3-where-new-capability-goes-the-footprint-ladder), the footprint ladder |
| add a skill | [CONTRIBUTING.md](CONTRIBUTING.md): no Python needed |
| connect Lingxi Memory (the Lingxi plugin), or carry skills to another agent | [docs/integrations.md](docs/integrations.md#share-one-memory-with-your-other-agents-lingxi-memory) |
| add a tool | the `new-tool` skill in `.claude/skills/new-tool/` |
| touch the loop, memory, graph engine or a tool contract | [docs/architecture.md](docs/architecture.md), then conventions §2: it may need a proposal |
| change how the dashboard looks | [docs/context/design-system.md](docs/context/design-system.md) |
| change dashboard JavaScript or CSS | [lingxi/ops/static/README.md](lingxi/ops/static/README.md) |
| write a doc, UI copy, a commit message or a SKILL.md | [docs/context/writing-rules.md](docs/context/writing-rules.md) |
| add a lesson to `examples/` | [examples/README.md](examples/README.md) |
| hit something surprising | [docs/context/gotchas.md](docs/context/gotchas.md), and add it if it is missing |

## Hard rules

1. **Never wipe runtime data without asking.** Anything that clears `.lingxi-agent/`
   (memory, calendar, chat log, traces, the `usage.jsonl` spend ledger),
   `scripts/demo_seed.py` included, needs the user's explicit yes right before
   each run. A yes never carries over to the next run.
2. **Never touch secrets in `lingxi/`,** the code that runs on a person's own
   machine: no hidden network calls, nothing reads or sends `.env` or keys, and
   nothing runs at install time.
3. **No new default dependency, with one exception.** The core is stdlib plus
   the Anthropic and OpenAI clients. `mcp` is the exception, because Lingxi Memory
   connects over it. Anything else goes behind an extra (`[voice]`, `[telegram]`).
4. **Every behaviour change gets a deterministic eval** in `evals/deterministic/`
   (0/1, offline). A bug fix adds the case that would have caught it.
5. **Nothing under `lingxi/` or `evals/` imports from `examples/`,** and
   `examples/` never ships to PyPI.
6. **No emojis** in the dashboard, CLI output or docs prose.
7. **The code is MIT.** The bundled fonts are SIL OFL 1.1, and both notices ship
   with the package (`license-files` in pyproject.toml). A new dependency with a
   different licence needs saying out loud, not filing away.
8. **Don't edit the copied design files** in `lingxi/ops/static/design/`. They are
   synced from the design source; ask for a new token in an issue.
9. **Fix the doc your change makes false,** in the same PR.

## What CI blocks

The `validate` workflow runs on every PR. Each of these fails it:

| Blocked | Checked by |
|---|---|
| a `uv.lock` change without a `pyproject.toml` change | a step in `.github/workflows/validate-skills.yml` |
| a lint error in `lingxi/`, `evals/` or `scripts/` | `ruff check` |
| a skill that fails validation | `scripts/validate_skills.py` |
| a skill that loads on everyday or another skill's messages | `evals/deterministic/test_skill_triggers.py` |
| `.env.example` out of step with the integrations registry | `scripts/generate_env_example.py` |
| an edited design copy, a colour literal, an old token name | `evals/deterministic/test_design_system.py` |
| a second version number | `evals/deterministic/test_version.py` |
| this file over 100 lines, a broken rulebook link, an unindexed doc, an import from `examples/`, an emoji in the rulebook or README, a module-level name defined twice | `evals/deterministic/test_rulebook.py` |
| any other failing deterministic eval | `pytest evals/deterministic` |

Everything else in the rulebook is checked in review. The judge evals in
`evals/judge/` need an API key, so `make gate` runs them locally and CI does not.

## Commands

`make run` · `make dashboard` (localhost:7777) · `make voice` · `make trace` (Phoenix, 6006)
`make eval` · `make gate` (deterministic + judge) · `make lint` · tests live in `evals/`, not `tests/`

No `make` (Windows, mostly)? Each target is one command: `python -m pytest -q evals/deterministic`
for `eval`, `python -m ruff check lingxi evals scripts` for `lint`, `python -m lingxi` for `run`.
The Makefile uses `.venv/Scripts/python.exe` when it finds one.
`python scripts/verify.py` runs the local baseline: Ruff, skills, `.env.example`,
Python deterministic evals and the desktop Node tests.

## Maintainers

How maintainers review, merge and release is in
[docs/context/maintainers.md](docs/context/maintainers.md). Contributors can skip it.
