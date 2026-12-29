# Tool layer v2 — a small kernel, explicit boundaries, on-demand capability

Status: accepted direction, implemented in phases.

## Why

The default agent offered nine tools on every model call (about 7,200
characters of declarations and schemas), while optional adapters added more.
Several tools were variations of the same domain (`create_event` and
`list_events`; four Apple tools), tool names were hard-coded in prompts,
dashboard categories, memory post-processing, skills and evals, and the
registry was a single dict lookup around `fn(**args)`. The last part meant a
tool's outcome was guessed from its prose, argument errors were Python
TypeErrors, and one tool could grow without a shared output budget.

The research notes live outside this repo in the reference checkouts; the
source-grounded summaries that shaped this proposal are:

- assay/Pi: a loop that only knows messages, tools and events; declarations
  separated from executable handlers; a narrow `ToolContext`; content vs UI
  details; errors as paired `tool_result`s; truncation with a retrievable
  full output; explicit read-only/concurrency flags.
- OpenAI Codex and DeepSeek Harness: tool exposure (direct/deferred/hidden),
  per-step tool snapshots, one execute pipeline (validate, policy, execute,
  post-process), structured failures including "outcome unknown", deferred
  tool discovery and per-server MCP loading.
- Claude Code: tool safety metadata, schema + semantic validation before side
  effects, result budgets with on-disk full output, error results are
  text-only, skills are progressively disclosed. We deliberately do not copy
  its 30+ render methods, 27 hook events or Bash auto-classifier.
- Alma: a skill-first architecture with no new built-in tool for every
  capability. Lingxi keeps its personal-assistant domain tools (calendar,
  memory, messages) in a small core and leaves procedures in skills and
  external capability in connectors.

## Target

Default model-visible tools (with memory present):

| Tool | Purpose |
|---|---|
| `calendar` | `action=list` or `action=create`; list can select `source=auto|local|google|apple` |
| `save_note` | explicit user-requested fact save; local first, optional Lingxi Memory sync |
| `send_message` | honest local outbox draft; never sends |
| `search_web` | read-only web search |
| `schedule_task` | existing action tool: create/list/remove/pause/resume/run |
| `manage_memory` | search/update/delete facts and episodes |

`update_soul` and `create_skill` move to an opt-in `LINGXI_AUTHORING_TOOLS=1`
group. Apple tools (mail, reminder, Apple Note) stay a separate opt-in
connector because their macOS permissions and failure modes differ;
`read_apple_calendar` becomes `calendar(action=list, source=apple)`.
GitHub/shell/browser/delegate remain opt-in. MCP and plugin tools are
registered as `deferred`; when any exist, the model gets a single
`tool_search` meta-tool and only the matched declarations become callable on
the next model step.

Legacy names stay executable as hidden aliases for one migration window:
`create_event`, `list_events`, `read_apple_calendar`, `create_note`. They are
never sent to the model. `save_note`, `manage_memory`, `lingxi_memory_*` and
`treg_*` keep their names because report deduplication, consolidation,
receipts and evals depend on them.

## Contract

`Tool` carries its declaration plus metadata: `group`, `exposure`, `aliases`,
`read_only` / `destructive` / `concurrency_safe` (bool or argument predicate),
`open_world`, `timeout_s`, `max_result_chars`, optional `validate`, `guidance`
and `summarize`. `wants_context` handlers receive `(args, ToolContext)`;
legacy `fn(**args)` and `wants_notify` handlers are adapted in the registry.

`ToolContext` contains call identity (`call_id`, `session_id`, `turn_id`,
`iteration`), `home`, `notify`, cooperative `cancel`/`deadline`, and the
activation callback reserved for `tool_search`. It does not contain the
permission gate, UI or stores.

`ToolOutput` remains the return shape: `text`, `images`, `ok`, `error`, and
adds structured `error_code`, `retryable`, `outcome_unknown`, `details`.
The fixed error kinds are `invalid_arguments`, `denied`, `cancelled`,
`timeout`, `not_found`, `conflict`, `unavailable`, `rate_limit`, `external`,
`internal`, `outcome_unknown`.

Every call goes through one pipeline: resolve canonical/alias → validate
JSON-Schema subset (no implicit coercion) → semantic validate → policy gate →
check cancellation → handler → normalise errors (redacted) → output budget →
exactly one tool_result. Even a bad argument, denial or cancellation gets a
paired result.

Model-visible results are capped at 12,000 characters by default (full text
is written under `<home>/tool-output/<date>/<turn_id>/<call_id>.txt` and the
preview names the relative path and original size). Error results are
text-only; images are only attached to successful tool results. Attachments
are limited to three per turn and four image MIME types.

`ToolRegistry` keeps the canonical catalog separate from the visible loadout:
`schemas(snapshot)` returns only direct tools plus deferred tools activated
this turn; `snapshot()` freezes one model step's declarations/executable
set; `execute(..., snapshot=...)` refuses an undeclared deferred tool. Hidden
aliases map old argument names to the new action-based tools.

The registry and dashboard share one `builtin_tools(conn, settings, memory)`
factory list, so the Tools page cannot drift from the agent's registry.
Tool-specific usage rules move to `Tool.guidance` and are appended only when
the tool is visible; `DEFAULT_SOUL` keeps persona and user-editable rules.

## Migration and acceptance

1. Contract and pipeline land first with legacy tools unchanged; tests pin
   validation before side effects, structured errors, paired results, output
   spill and the new model message shape.
2. Calendar merge, authoring opt-in, metadata/aliases, prompt/skill/dashboard
   updates land together. Acceptance: default declarations are the six tools
   above, under 5,000 serialized characters, and old names still create/read
   the same artifacts.
3. MCP/plugin tools become deferred with `tool_search`; a small fake registry
   test covers per-turn activation and refusal of unactivated calls.
4. Adapter hardening (browser session ownership, Google credentials, shell
   path guard, MCP structured session expiry, delegate env defaults) follows
   with one deterministic regression each.

Every phase must keep `python -m ruff check lingxi evals scripts`,
`python -m pytest -q evals/deterministic` and the desktop Node tests green.
