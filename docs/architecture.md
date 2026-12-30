# Architecture — the whiteboard, refreshed

The same system as the two whiteboard diagrams from the previous videos
(the generic Harness/Loop/Memory/LLM-Ops one and the Hermes-specific one),
now with a file path on every box.

```mermaid
flowchart TB
    subgraph GW["Gateway Interface — lingxi/gateway/"]
        CLI["cli.py (default)"]
        VOICE["voice.py (wake word)"]
        TG["telegram.py · discord.py · whatsapp.py (optional)"]
    end

    subgraph RUN["Ephemeral Agent Run — everything here is rebuilt per turn"]
        WM["Working Memory — runtime/session.py<br/>SOUL.md + memory context + chat history"]
        subgraph LOOP["The Loop — loop/agent.py"]
            LLM["LLM call<br/>(loop/models.py)"]
            TOOLS["Tools — tools/<br/>calendar · notes · messages · search · MCP · …"]
            LLM -->|tool calls| TOOLS -->|results| LLM
        end
        WM --> LLM
        GUARD["end-loop guardrails:<br/>no-tool-call exit · max iterations"]
    end

    GW --> WM
    LLM -->|reply| GW

    subgraph MEM["Memory — lingxi/memory/"]
        GATE{{"retrieval_gate.py<br/>'does this turn need memory?'"}}
        PROC["procedural/ — SKILL.md<br/>how to act"]
        SEM["semantic/ — facts (FTS5,<br/>or Supabase pgvector)"]
        EPI["episodic/ — dated events"]
        CONS{{"consolidation.py<br/>'only after N new chats'"}}
        DB[("state.db — one SQLite file")]
    end

    WM -.->|every turn| GATE
    GATE -->|only if needed| SEM & EPI
    PROC -->|on keyword match| WM
    GW -->|save messages| DB
    CONS -->|distill into facts| SEM
    CONS -->|one episode| EPI
    SEM & EPI --- DB

    subgraph OPS["LLM Ops — lingxi/ops/ + evals/"]
        TRACE["tracing.py — 1 trace/run<br/>JSONL always · OTel → Phoenix/Langfuse<br/>every model call · 1 receipt/turn"]
        DET["evals/deterministic — 0/1<br/>'did the right tool fire?'"]
        JUDGE["evals/judge — scored %<br/>'was the reply good?'"]
        RGATE{{"release_gate.py"}}
        TRACE --> DET & JUDGE --> RGATE -->|eval passed| SHIP["release: new prompt/<br/>model/config version"]
    end

    RUN -.->|every event| TRACE
```

## The short version

```mermaid
flowchart LR
  GW["Gateway<br/>cli · telegram · voice · dashboard"] --> WM["Working memory<br/>SOUL.md + memory + history"]
  WM --> LLM
  subgraph LOOP["The Loop — loop/agent.py"]
    LLM["LLM"] -->|tool call| TOOLS["Tools<br/>calendar · search_web<br/>save_note · …"]
    TOOLS -->|result| LLM
  end
  LLM -->|reply| REPLY["Reply"] --> GW
  GATE{{"Retrieval gate<br/>does this turn need memory?"}} -. only if needed .-> WM
  MEM[("Memory — state.db<br/>SQLite + FTS5<br/>semantic · episodic · procedural")] --> GATE
  REPLY -. save chat .-> MEM
  MEM -->|every N chats| CONS["Consolidate → facts"] --> MEM
  REPLY --> OPS["LLM Ops<br/>trace → eval → gate → release"]
  OPS -. improved prompt/config .-> WM
  WM -.- WATERMARK["lingxi-agent · Alex's AI Stories · @DorianYu"]:::wm
  classDef wm fill:none,stroke:none,color:#9aa0aa,font-size:11px;
```

> _Architecture of **lingxi-agent** — built on the series
> ([@DorianYu](https://github.com/DorianYu)). Code is MIT; **this diagram is licensed CC BY-NC-SA 4.0** —
> reuse it with credit to the channel, not for commercial resale._

### Which memories earn a slot

Retrieval finds the top facts for a message and, by default, puts all of them
in the prompt; consolidation keeps every fact the summariser proposes. With
`LINGXI_SLOT_GATE=jev` and a `TYPESAFE_API_KEY`, Jev decides both
(`lingxi/memory/slot_gate.py`, spec 005): one call scores every retrieved fact on
"how much does leaving this one out change the answer?" and keeps those at
0.5 or above, which scored 12 of 12 on `lab/jev-system-one`'s cases; and
each proposed fact is scored on whether a later answer would need it before
it is stored. Any failure keeps today's behaviour, so a slow judge never costs
a memory. The turn card says how many it kept.

### MEMORY.md vs state.db

Some assistants (e.g. Hermes) keep long-term memory as a single `MEMORY.md`
markdown file. Lingxi keeps the *queryable* source in `state.db` (the `facts` and
`episodes` tables, keyword-searchable via FTS5) **and** regenerates a readable
`~/.lingxi-agent/MEMORY.md` mirror after every turn — so you get both: a real file you
can open, backed by a sturdy database. The dashboard's **Memory** tab is the
friendly view; the **Data** tab shows the raw `state.db` tables.

Each fact is also written to `~/.lingxi-agent/memory/<id>.md`, one file per fact, in
the same pass. That is the layout of Claude Code's memory, which the Lingxi
Memory importer already uploads one memory per file. Episodes, `MEMORY.md` and
`state.db` are never written there (spec 003).

### Kept facts reach Lingxi Memory

When a `lingxi_memory` MCP server is connected, `app.py` gives consolidation a
`remember` callable, and consolidation sends every fact it keeps to Lingxi Memory
with `memory.remember` (kind `fact`, or `reference` for company research),
right after storing it locally (spec 006). Lingxi's MCP client names itself `lingxi-agent`, which Lingxi Memory labels
as Origin `lingxi`. The summariser also keeps research findings
(companies, products, markets, prices, launches) and flags a batch that is
company research. Facts from a flagged batch go to scope
`project:Company brain`; all other facts go to scope `global`. The
`consolidation` event lists the kept facts with their Lingxi Memory ids.

Consolidation is a durable job in `state.db`. The job names the exact
`chat_log` rows it owns, records each attempt, and saves both the raw model
reply and the accepted result before applying them. A failed model call is a
`failed` result with an error kind and time; its retry time and attempt count
live on the job. A future retry returns `deferred`, a batch below the threshold
returns `not_due`, and a valid empty extraction is `no_facts`. None of those are
treated as the same outcome. Retries back off exponentially up to an hour, and
stop visibly after six attempts rather than spinning forever.

Applying a result is one SQLite transaction: local facts, an episode, the
saved outbox intents, and closure of exactly the job's chat rows commit
together. A crash before that transaction leaves the saved model answer for
reuse, so it costs no second model call; a crash after it cannot apply the
batch twice. The old `facts.synced = 0` backlog is migrated into the same
outbox when a connection exists, and is cleared only when delivery succeeds.

Each remote write has a stable operation key. Delivery is retried
automatically only when the target can accept the key as an upsert/idempotency
mechanism, or when the target definitely rejected the call before accepting
it. Lingxi Memory's current MCP `memory.remember` has no request-key field, so
a transport timeout leaves that operation `in_doubt`: it is visible, counts
in memory health, and is never resent automatically by another path. Supabase
uses a deterministic `chunk_id` with `upsert`, LangMem a deterministic store
key, and local SQLite its unique operation id. Mem0 and Zep adapters do not
claim replay safety. Delivery stops after one failed request for an endpoint
instead of timing out once per queued fact.

`MemoryHealth` (in `lingxi/memory/health.py`) reports pending messages, active,
retrying and stopped jobs, outbox waiting/in-doubt/stopped counts, capture
failures, age and last error. It is available through `lingxi memory`,
`GET /api/memory/health`, the memory snapshot, and the Memory page's
Consolidation section. Each kept fact in the event still carries `sent`: true
when Lingxi Memory took it, false when it did not, and null without Lingxi
Memory. A definite send failure keeps the old "on this agent only" wording;
an uncertain send says it is in doubt. Carrying `synced = 0` now means its
outbox operation (or legacy migration) is still pending, not that a retry is
guaranteed to be duplicate-free.

Under `LINGXI_MEMORY_MODE=plugin` (spec 021) the Lingxi plugin's `Stop` hook
sends each turn, and Lingxi Memory's server extracts the memories, as it does
for Claude Code and Codex. A turn records exactly one capture owner before
consolidation. The plugin path is called first while that turn still says
`pending`; success records `captured`, a definite failure `failed`, and a
timeout `in_doubt`. A captured turn's facts stay local and are not sent again;
a failed turn falls back to the local remote path; an in-doubt turn is not sent
through both writers. A restart turns any still-pending capture into in_doubt.
Instead of one global flag suppressing every batch, consolidation selects only
the fallback rows for model work and never mixes captured and fallback facts
whose turn provenance cannot be attributed. A paused turn's rows are fallback
rows. The gateway source registry in `lingxi/gateway/sources.py` includes
Feishu and WeChat and is the only list hook eligibility reads.

A research report and a `save_note` fact are still sent, because the person
asked for each one. `save_note` now writes through the active semantic store,
not an unconditional SQLite insert. Local facts and their remote intent share
one operation and transaction; hosted stores go through the same capability-
aware outbox. Tool ids are opaque strings where the backend declares opaque
ids, including all-digit ids; only the SQLite adapter converts its numeric
form. `manage_memory` search/update/delete and `save_note` therefore see the
same active store.
The model calls `save_note` only when the person asks it to remember or save
something. A harness rule says so on every prompt. One more line names
`save_note` over Lingxi Memory's own remember tool while that tool is offered
(spec 022). Lingxi Memory refuses a Free account's note once its monthly
credits are used up. The note stays on this machine, and a later
consolidation sends it after the credits refresh.

### Plugins and hooks

A plugin is a folder with a manifest, `.lingxi-plugin/plugin.json`, that names
MCP servers, hooks and skills (spec 021, `lingxi/plugins/`). `lingxi plugin install
<plugin>@<marketplace>` stages the complete plugin under
`<home>/plugins/.store/<digest>`, previews those exact bytes, and activates that
generation only after confirmation. Updates compare the full release digest, so
a skill-only edit is reviewed too; an unchanged digest is a no-op. A running
session pins its generation, including skill text, while old generations stay
on disk for existing readers. A plugin's servers join `mcp.json`'s in the MCP bridge, with
`mcp.json` winning a name both use, and its skills join the skill loader. A
Claude Code plugin without a Lingxi manifest loads its servers and skills, and
its hooks are skipped.

MCP servers start in independent owner tasks after the local tools are ready.
A bad entry, fragment or timed-out handshake affects only that server; its
tools are withdrawn or never published while healthy servers continue. Each
server's transport, session and `AsyncExitStack` are entered and exited in
the same owner task, and a reconnect replaces that generation. Closing waits
boundedly and reports cleanup errors. `mcp.d/*.json` supplies independently
parsed server fragments so one malformed file cannot hide another server.

Hooks run for turns from a gateway (cli, dashboard, telegram, discord,
whatsapp, voice), never for the brief or the arenas. Each hook is an
`mcp_tool` call to one of the plugin's own servers:

- `SessionStart` on a gateway's first turn and `UserPromptSubmit` on every
  turn run before the model. What they return goes into the person's message
  as a `<plugin_context>` block, never into the system prompt, and into the
  turn's `recalled` text, so consolidation does not keep it again.
- `PreToolUse` runs inside the loop through `run_loop`'s `before_tool`. A
  refusal stops the call, and the model reads the reason as its result.
- `Stop` runs on its own thread after the reply, with the reply the person saw.

A hook that errors or times out (10 seconds unless it says otherwise) is
skipped, and the turn goes on. Each call is a `hook` span in the turn's
waterfall. `Stop`'s line is written after the turn ended, and the waterfall
puts it back in the turn its `turn_id` names.

### Research reports reach Lingxi Memory whole

The bundled `research-report` skill teaches the house language and the
lingxi-report v1 format (spec 007): one Markdown document whose first line is
`<!-- lingxi-report v1 -->`, with fixed sections and fenced JSON blocks
(`lingxi-metrics`, `lingxi-chart`, `lingxi-compare`, `lingxi-timeline`,
`lingxi-sources`) that a memory console renders. The format is frozen; a new component
is a new block name. When a turn's reply has that marker on a line of its
own, `lingxi/memory/reports.py` sends the report through the same `remember`
callable as one `semantic` memory, scope `project:Company brain` for company
or market research (one small-model question) and `global` otherwise. The
chat reply becomes the sentences before the marker plus "Report saved", the
turn emits a `report` event `{title, memory_id, scope, summary}` before
`done`, and the chat log keeps the short reply with the card in its meta.
The dashboard's chat draws that card (title, summary bullets, "Open report"
to the console's `/memories/<id>` when one is configured), and
under it the facts a `consolidation` event says the turn kept (spec 008).
Without Lingxi Memory, or when the send fails, the reply keeps the whole
report and there is no event.

A turn saves at most one report. The model's own `memory_remember` tool
refuses a body holding the marker line, and if a report was saved by the
model anyway, `save` sends nothing more and the card points at that memory.
The skill says to name only the "treg cost" and never a total: the receipt
is the one place a turn's total is shown.

### Research reads the company brain first

A turn is research when the `research-report` skill matches its message:
research on companies, competitors or markets, or a request to save a brief,
summary or snapshot built from tool results ("save an audience brief to the
Company brain"). With
Lingxi Memory connected, `lingxi/memory/brain.py` runs `memory.search` twice before
the model's first call (spec 009): once for the subject (the message without
words like "research" and "the"), in every scope, and once for earlier
reports, kind `semantic`. The hits go into the system prompt under "What the
company brain already knows", each with its date and id, reports first, and
the skill says to start there, name the earlier report and its date, and
research only what is missing or older than 30 days. Each earlier report
found is read once with `memory.get` and goes into the prompt as its digest
(title, Summary, key numbers, at most 1,500 characters), and the loop cuts a
whole report the model fetched itself to its digest before each later call
(`reports.shrink_read`, passed to `run_loop` as `trim`). The same `trim`
step then cuts every other tool result longer than 4,000 characters that the
model has already read to its first 2,000 characters and a note
(`lingxi/loop/trim.py`). Those trims now run on a projection of the turn, not
on the full message record. The newest results stay whole while they fit;
when the declared window is too small, the window manager shortens even the
newest result with a clear note and omits images it cannot show. Full
tool text over the output budget is saved under the agent home. Each search is shown as
a `lingxi_memory_memory_search` tool call (the memory console reads its `entries` as
Used), the `done` payload and the turn's meta carry them as `used`, and the
dashboard's chat lists them under "Used from memory": a report as its title
and first Summary line, any other memory as its snippet without fenced code
or JSON (a search snippet of a report often starts inside its Sources
block). The searches are not
folded into the chat log. A failed search is logged and skipped; the turn
goes on without it.

Consolidation never keeps the assistant's own operating state: a treg balance,
credits, billing, a 402 or 429, a rate limit, a tool error or a token count
is stale within the hour and says nothing about the person (2026-10-05:
"User's treg balance is $0.759 USD" was kept). The summariser is told so,
and `consolidation.is_ops_state` drops whatever it proposes anyway.

A turn that answered from memory does not keep that memory again. The answer
repeats what it read, so the summariser proposes it as new facts (2026-10-05:
one recall turn sent five copies of a report's findings to Lingxi Memory).
`app.py` passes consolidation everything the turn read (what the retrieval
gate found, what research read first, and what the model's own Lingxi Memory
searches, gets and recalls returned), the summariser is shown it, and
`consolidation.restates` drops a proposed fact that has a number or a date
and whose every name, number and date is already in it. A new fact the person
adds ("Zep raised again in 2026") has something the memory does not, so it is
kept; a fact with no number is never dropped by this check.

A turn that saved a report consolidates with it (spec 009 B): the summariser
is told the findings are in the report, a fact whose subject the report names
is dropped, and at most two facts are kept, as the person's own (scope
`global`). A laptop batch that holds an earlier report turn reads that report's
title and summary from the chat log's meta.

Each tool card shows `cost_usd` and the provider when the result carries them
(treg's call, through the hosted relay too). `LINGXI_UNAVAILABLE_TOOLS` names tools a deployment does
not offer, and the system prompt says not to call them; hosted containers set
it to treg's `balance` and `resources_list`, which the relay refuses.

### The turn receipt

Every reply in the chat ends with one line that says what the turn did and
cost (spec 011), for example `claude-sonnet-5 · 12.4k in / 1.9k out · $0.064
est | treg 2 · $0.030 | memory 4 used · 2 kept · report saved | $0.094`.
Clicking it opens a table of the same numbers, with each kept fact and the
report, and its own page in a memory console. `lingxi/ops/receipt.py` builds it once
from the turn's own events; the `done` payload carries it as `receipt`, the
chat log keeps it in `meta.receipt`, and the trace gets one `receipt` event.
It holds names, counts, dollars and ids, and never a tool's arguments or
output.

Every `tool` trace line (schema `v: 2`, spec 012) carries the turn's
`turn_id`, its `source` (`treg`, `lingxi_memory`, `local` or `mcp:<server>`),
its span kind (`tool`, `retrieval` or `memory_write`), `duration_ms`, `ok`
and on a failure `error`, `cost_usd`, `endpoint_id` and `provider` when the
result names them, the Lingxi Memory `query`, `results`, `memory_ids` and
`retrieval_trace_id`, and its `args` redacted and trimmed to 500 characters.
Every `llm` line carries `turn_id` and `cost_usd`. Where an OpenTelemetry
GenAI attribute exists, the OTel export uses it, mapped in one table
(`GENAI` in `lingxi/ops/observability.py`). The dashboard's Observability page
(`GET /api/observability`) reads these lines, and reads a line written
before spec 012 with the same functions, leaving empty what it cannot derive.
Each turn it returns carries `scores`: the five turn checks of
`lingxi/ops/turn_evals.py` (source `code`, value 1, 0 or null for n/a), run on
every read rather than stored, plus any `score` event written for the turn:
the AI judge's, written once when someone presses "Judge this turn" (spec
015, `docs/evals.md`). The judge's call carries an `X-Lingxi-Turn` id of its
own, so the metering proxy answers its exact charge.

Every turn has a `turn_id`, written on the trace's `turn_start` and
`turn_end`, on each attempt and in the chat log's meta. The managed client
(`lingxi/loop/model_runtime.py`) writes an `attempt_started` row before each
provider request and an `attempt_finished` row with the actual usage. These
live in `model-attempts.jsonl`; SDK automatic retries are disabled so a retry
cannot spend money without its own attempt. The loop owns one finite dispatch
budget per logical decision for its stream, fallback and context-rebuild
attempts; `ManagedClient` records each actual call without retrying underneath
it. Older `usage.jsonl` rows remain
readable and are included in summaries. Every model call still emits an `llm`
event: the loop's with `kind` `loop`, and the small-model calls around it with
`gate`, `consolidation`, `report`, `triage` or `quick` (`metered()` in
`lingxi/ops/tracing.py`). When a
turn hits `max_iterations`, the loop makes one more call with tools off and
its `llm` event has `kind` `final` and `final_answer: true`; the waterfall's story line shows
it as "limit reached → final answer".

Model dollars are an estimate from `lingxi/ops/pricing.py`, marked "est". On
the hosted free tier, every model call carries `X-Lingxi-Turn`, and the
metering proxy answers `GET /v1/turns/<turn_id>/charges` with the exact
charge and the credits Lingxi Memory took (the metering proxy ships with the
hosted deployment, which lives in a separate private checkout); the receipt
shows those instead. A proxy that does not know the turn leaves the estimate.

### Durable work has one owner until it settles

The daemon's `RunManager` owns one queued turn at a time. `Stop` is a dispatch
gate, not a label written after the fact: its token reaches the model loop and
the tool boundary, so no new model or tool call starts after it. An
already-started call may finish and is recorded as it actually happened; a
paired cancelled result is stored for a tool the model requested but that never
ran. A complete final answer can still win if it finished before that boundary.

The complete answer is first written as a durable completion checkpoint. The
terminal status and its single terminal event then commit in one SQLite
transaction. A crash after the checkpoint recovers the Run as `done`; a crash
before it records `interrupted` with whatever streamed text exists and never
re-executes the turn. Post-answer bookkeeping can add a warning, but cannot
turn a completed answer into an error.

`LifecycleCoordinator` accounts for work that outlives a Run row: scheduler
ticks (claim through delivery), gateway turns including their outbound reply,
and Runs. Shutdown starts by refusing new admissions, moves discovery and
`/api/v1/meta` to `draining`, stops queue claims, and waits for those leases.
The desktop asks the daemon and waits for the process; it does not infer
idleness from the run table or kill after a short timer. There is no hidden
force-stop: an OS-level kill is recovered by the completion checkpoint.

Scheduled-task claims use one write transaction with a conditional advance and
a unique `(task, due slot)` execution row. Two dashboard/daemon processes may
both tick; only one wins a slot. The slot is spent before execution, so a crash
interrupts that attempt visibly instead of running it again. A stale worker's
completion needs the current claim token and cannot overwrite a later attempt.
The owning scheduler thread renews its live claims, so a task that runs for
longer than the initial lease is not mistaken for a dead process.

### Side Chat and the editor keep the same records

`lingxi/ops/sidechat.py` stores a fork at the last completed parent turn before
the anchor. The snapshot is immutable SQLite data, not an anchor into the live
parent; it contains visible user/assistant turns, strips private tool-use notes
and redacts obvious credential literals. Every side send resolves the server
snapshot by session id, wraps it as data in system context, and fits it under
the same model budget as a normal turn. A missing or unusable snapshot is a
visible error before any model call. Parent writes never enter the side thread.

The Workbench Files tab opens the whole document in strict UTF-8 or GB18030
(with BOM metadata) and returns a byte revision. A save must carry the same
encoding, BOM, newline style and revision; the server rechecks the revision
before an atomic write. Mixed or undecodable newlines/bytes are read-only.
Every editor exit waits on the same Save/Discard/Cancel guard, and dirty drafts
are journaled per window by root, path, revision and editor id. The shell's
tab switch, hide and unmount paths await that guard rather than clearing the
DOM first.

Daemon Runs take their session id at submit, include it in the idempotency
fingerprint and stamp every event with the run's own session. The worker never
asks which conversation is currently open, so a window switch cannot redirect
a queued reply.

## Which file is which

- `lingxi/gateway/` — how text gets in and out: `cli.py`, `voice.py` (wake word),
  `telegram.py`, `discord.py` and `whatsapp.py`, started by `runner.py` and
  `supervisor.py`. Gateways only move text.
- `lingxi/runtime/session.py` — working memory for one turn: SOUL.md, memory
  context and chat history.
- `lingxi/loop/agent.py` — the loop, with an optional `before_tool` a plugin's
  `PreToolUse` hook answers. `loop/models.py` — pluggable providers over
  two wire formats.
- `lingxi/plugins/` — plugins: the manifest, what is installed, marketplaces,
  `lingxi plugin ...`, and the hook runner (spec 021).
- `lingxi/graph/` — the engine, node factories and `workflows/` (triage): opt-in
  structure around the loop. The loop never changes, a graph node can be a loop
  turn, and every failure fails open to the plain loop.
- `lingxi/tools/` — what the agent can call: `calendar.py`, `google_calendar.py`,
  `apple.py`, `notes.py`, `messages.py`, `search.py`, `github.py`,
  `workspace.py`, `memory_admin.py`, the MCP client and `experimental.py`.
  `contract.py` defines `Tool` / `ToolContext` / `ToolOutput`; `registry.py`
  validates arguments, resolves hidden aliases, enforces the per-step snapshot
  and turns unknown tools, malformed arguments and exceptions into structured,
  model-readable failures. `__init__.py` builds the default six-tool loadout
  (`calendar`, `save_note`, `send_message`, `search_web`, `schedule_task`,
  `manage_memory`) from one factory list the dashboard also reads. Authoring
  (`update_soul`, `create_skill`), Apple, shell, browser, GitHub and coding
  tools are opt-in groups; MCP/plugin tools are deferred and discovered with
  `tool_search`. See [proposals/tool-layer-v2.md](proposals/tool-layer-v2.md).
- `lingxi/memory/` — semantic (FTS5), episodic and procedural (SKILL.md) memory,
  plus `retrieval_gate.py` (hero 1: does this turn need memory?) and
  `consolidation.py` (every N exchanges), `reports.py` (a research report
  goes to Lingxi Memory whole) and `brain.py` (a research turn reads Lingxi Memory
  first).
- `lingxi/ops/` — tracing (JSONL + OTel), the dashboard (localhost:7777),
  `release_gate.py`, and `compare_history.py` (the Compare arena's own JSONL
  scoreboard, never `state.db`).
- `lingxi/ops/static/` — the dashboard frontend. Read
  [context/design-system.md](context/design-system.md) before changing how
  anything looks.
- `evals/deterministic/` (0/1, pytest) and `evals/judge/` (DeepEval, scored).
  The two never mix. The hosted deployment has a third tier of its own
  (0/1 and offline, but it needs a Docker daemon and its own CI job); it is
  not in this repository.
- `examples/` — teaching material, not product; one folder per topic.
- `~/.lingxi-agent/` — runtime state: `state.db`, `calendar.ics`, `outbox/`, `traces/`.
  `LINGXI_HOME` moves it; `make` sets it to the repo's own `.lingxi/`, which is
  gitignored. `lingxi/config.py` `resolve_home()` has the rules.
- `.env` — a model key is read from the environment, then the nearest `.env`
  from the working directory upward, then `<home>/.env`, the first one winning.
  A dashboard save writes to that nearest `.env` when one exists and to
  `<home>/.env` otherwise (`lingxi/config.py` `env_write_target()`).
  `lingxi/key_locations.py` reports those places to the setup page and to
  `lingxi connections`, as paths and yes or no, never a value.

## Design decisions worth stealing

- **The gate before retrieval** (not retrieval on every turn): a cheap-model judge
  answers "does this message need the user's memory?" — saves latency and, more
  importantly, keeps irrelevant memories from biasing answers.
- **Consolidation is batched** ("after N chats"), asynchronous to the reply path,
  and loss-safe: if the summarizer fails, the chat log stays unconsolidated.
- **Deterministic evals and judge evals never mix.** One is a unit test, the other
  is a scored opinion. The release gate requires 100% of the first and a threshold
  on the second.
- **Every layer has a boring default and a documented upgrade** — FTS5 → pgvector,
  mock calendar → Google Calendar, JSONL → Phoenix/Langfuse. The default is always
  zero-signup.
- **Graphs wrap the loop, never replace it.** When a turn needs shape (parallel
  steps, explicit routing), an opt-in graph workflow (`lingxi/graph/`) arranges nodes
  around the untouched loop — the `full_agent` node IS `run_loop`. Routers are plain
  code reading state a model wrote; every failure fails open to the plain loop; the
  dashboard renders the topology from the engine's own `describe()` so the picture
  can't drift. See `docs/agent-graphs-design.md`.

## What this deliberately is not

This tree, `lingxi/`, is not a framework, not multi-agent, and not production.
(Still not multi-agent even with graph workflows: a graph's `agent_node` is the
same loop invoked as one step — no peer-to-peer agent messaging, execution
follows the edges deterministically.) It's the readable blueprint — OpenClaw
and Hermes are the products; this is the afternoon read that explains them.
The hosted deployment runs this same loop as a service instead; it is a
deployment of lingxi, not a second architecture (conventions.md §3), and it
lives in a separate private checkout, so nothing in this repository imports
from it or ships it. Spec 001 designed it and
it runs as a long-lived deployment, one container per person. Each container reaches
that person's Lingxi Memory on its own: the gateway mints their Lingxi Memory key
at their first sign-in, and every start passes it in (spec 004). Every turn
then sends the facts it keeps to that Lingxi Memory (spec 006). Each can call
treg through the metering proxy, which holds the platform's treg token and
charges each call to the person's credits. A laptop reaches treg directly on
the person's own account, once `lingxi connect treg` has signed them in (spec
007). The console reads a person's chat history through the gateway's
`/v1/conversations` routes, which forward to the container's own
`/api/session`; the container keeps the one copy (spec 007). The console shows
the agent's own chat by framing `/embed/chat`, the dashboard's chat column
alone: `POST /v1/embed` gives it a one-time code, the code becomes an embed
session that reaches only the chat's routes, and only the origins in the
gateway's `LINGXI_EMBED_ORIGINS` may frame the page. All of that is the
hosted checkout's own code.
