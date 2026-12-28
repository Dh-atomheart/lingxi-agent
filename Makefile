# lingxi-agent — one command per pillar.
#
# Make is not a framework — it's a 45-year-old command shortcut tool that
# ships with every Mac/Linux. Each target below is just the shell command
# you'd otherwise type. `make run` = "run the python below", nothing more.
#
# PY picks the project venv automatically so you never need to remember
# `source .venv/bin/activate` — both work, this is just fewer steps.
# Windows is checked too: Git for Windows ships no `make`, and a contributor
# running these from a shell that has it (or from `uv run make`) would
# otherwise get the system `python`, not the venv's — a different interpreter,
# with different dependencies, than the one the target installed into.
PY := $(shell [ -x .venv/bin/python ] && echo .venv/bin/python || \
        ([ -x .venv/Scripts/python.exe ] && echo .venv/Scripts/python.exe || echo python))

# Maintainers work on the repo's own .lingxi, never on the ~/.lingxi-agent a person's
# real assistant uses (spec 002). An explicit LINGXI_HOME still wins.
export LINGXI_HOME ?= $(CURDIR)/.lingxi

.PHONY: run voice telegram discord wechat feishu whatsapp brief gather dashboard trace
.PHONY: eval eval-judge gate shootout shootout-coding lint verify

run:            ## chat with Lingxi in the terminal
	$(PY) -m lingxi

voice:          ## talk to it — push-to-talk, or always-on with LINGXI_WAKE_WORD
	$(PY) -m lingxi voice

telegram:       ## phone → laptop (needs TELEGRAM_BOT_TOKEN in .env)
	$(PY) -m lingxi telegram

discord:        ## Discord → laptop (needs DISCORD_BOT_TOKEN in .env)
	$(PY) -m lingxi discord
wechat:         ## 微信 → laptop (扫一扫绑定；官方 ClawBot / iLink)
	$(PY) -m lingxi wechat

feishu:         ## 飞书 → laptop (needs FEISHU_APP_ID / FEISHU_APP_SECRET; no public URL)
	$(PY) -m lingxi feishu

whatsapp:       ## WhatsApp → laptop (needs WHATSAPP_TOKEN in .env, public URL)
	$(PY) -m lingxi whatsapp

brief:          ## morning briefing from calendar + mail + memory (as a LOOP)
	$(PY) -m lingxi brief

gather:         ## same job as a GRAPH: 4 sources in parallel, then one digest
	$(PY) -m lingxi gather

# The server holds dashboard.py in memory: static JS/CSS reload on refresh, but
# Python routes do NOT. After pulling a change that touches dashboard.py (or any
# imported module), stop this and re-run it, or the UI shows stale backend data.
dashboard:      ## everything on one page — http://localhost:7777 (restart after a backend pull)
	$(PY) -m lingxi.ops.dashboard

trace:          ## deep trace waterfalls (Phoenix) at http://localhost:6006
	$(PY) -m phoenix.server.main serve

eval:           ## deterministic evals (0/1, no judge involved)
	$(PY) -m pytest -q evals/deterministic

eval-judge:     ## LLM-as-judge evals (scored %, needs an API key)
	$(PY) -m pytest -q evals/judge

gate:           ## the release gate: deterministic must pass, judge must clear threshold
	$(PY) -m lingxi.ops.release_gate

shootout:       ## same tasks, different brains: make shootout RUNS="kimi:kimi-k3 anthropic:claude-opus-4-8"
	$(PY) scripts/shootout.py $(RUNS)

shootout-coding: ## coding round via pi, scored by tests: make shootout-coding RUNS="kimi:kimi-k3 anthropic:claude-opus-4-8"
	$(PY) scripts/shootout.py $(RUNS) --coding

lint:
	$(PY) -m ruff check lingxi evals scripts

verify:         ## full local baseline: lint, skills, env check, Python + desktop Node tests
	$(PY) scripts/verify.py
