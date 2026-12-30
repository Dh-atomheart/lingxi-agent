# Evals and tracing

The LLM-Ops pillar: two kinds of eval, a third tier that needs Docker, a
release gate that needs the first two, and a trace of every turn.

## Two kinds of eval, never mixed

*"Did it create the right calendar event?"* is a unit test: 0 or 1, and no
model judges it. *"Was the reply helpful?"* is a judged score with a threshold.
Conflating the two is the most common eval mistake, so here they are separate
suites you can diff.

```bash
make eval          # deterministic: "did the right tool fire?" — 0 or 1, no model judges it
make eval-judge    # LLM-as-judge: "was the reply helpful?" — a scored %, needs a key
make gate          # the release gate: deterministic must pass 100%, judge must clear threshold
```

Deterministic tests are plain pytest in
[`evals/deterministic/`](../evals/deterministic); judged ones use DeepEval in
[`evals/judge/`](../evals/judge). CI runs the deterministic tier on every PR.
The judge tier needs an API key, so `make gate` runs it locally.


**Where the results show:** the terminal, and the dashboard's **Evals** page,
under Observability in the sidebar: below "Your turns" (the turn checks), how many deterministic tests and judge
suites exist, what the last `make gate` run passed and failed per suite, the
release-gate verdict, and an eval-history table with one row
per `make gate`. On a long-lived deployment the page says that evals run in CI and in
`make gate` before an upgrade, because a tenant container ships no `evals/`.

## Turn checks: evals for your own turns

The suites above grade the Lingxi Agent code. Five turn checks grade the turns
you run, from the trace each turn already wrote (spec 015,
[`lingxi/ops/turn_evals.py`](../lingxi/ops/turn_evals.py)). Each one answers pass,
fail or n/a with a one-line note:

| Check | Passes when |
|---|---|
| `spend_claim` | every dollar figure, "free" or "no cost" the reply states for this turn matches the trace's treg dollars, or the named provider's own calls ("LeadsForge's free preview ($0.00)"); "four Aviato calls at $0.01 each" states $0.04 |
| `one_report` | a research turn saved exactly one report, or its reply carries the report when no Lingxi Memory is connected. The model's own `memory_remember` of a report counts as a save. A question answered from memory alone (no other tool ran, no save asked) is n/a, and so is a turn whose message asks for no report ("Just answer, no report", "don't save"); saving one anyway fails |
| `grounded_numbers` | 90% of the reply's money amounts, percentages, dates and numbers of two or more digits appear in a tool output, a memory or your message ($1.58M and 1575000, 275K and 274,812 match). The turn's own date is not counted. What the trace says a treg call cost (`treg_call` or `treg_catalog_call_*`) counts as a source, and a JSON answer kept as text inside another is read decoded. A turn that ran only Lingxi Memory is n/a rather than failed: its numbers may come from the chat's earlier turns, which the trace does not keep |
| `errors_handled` | every failed tool call was retried, or the reply names it ("YouTube" for a `tikhub.youtube.*` call) or says it failed or did not run |
| `under_budget` | the turn cost at most `LINGXI_TURN_BUDGET_USD` (default $1.00) |

The dashboard runs the checks each time it reads your traces, so an old turn
is graded the first time the page opens and a fixed check re-grades every
turn. Nothing is written for a code check. A turn's row on Observability →
Turns carries one chip, "5 of 5 checks" or the first failure ("spend claim:
fail"), and its waterfall shows every check with its note. Evals → Your
turns counts passed, failed and n/a per check for today, 7 days or all, with
the newest failing turn. In a terminal, `lingxi evals turns --window 7d` prints
the same table and every failing turn. A check grades a finished turn: it
never stops or rewrites a reply, and a failed check is not shown in the chat.
A check fails only when a reader of the trace would agree; when the trace
cannot settle it, the check says n/a and its note says why.

One more check runs only when you ask. "Judge this turn" in a turn's
waterfall sends that stored turn's message, reply and tool outputs to the
small model of the provider you use now (Haiku on the hosted free tier) and
asks whether the reply answers the question and stays grounded in the tool
outputs. The judge is told to check every count, price and cost the reply
states against those outputs before it scores. An Anthropic judge runs at
temperature 0, so a turn judged twice gets the same score. The button shows
the estimated cost first ("about $0.002 with claude-haiku-4-5"). The answer is written once to the trace as a `score`
event (`answer_grounded`, 0 to 1, passing at 0.7) with the model that judged
and what the call cost, and the chip reads "judge · answer grounded 0.3".
On the hosted free tier the call goes through the metering proxy, so it is
charged in Lingxi Memory credits like any model call; with your own key it is
charged to that key. The route (`POST /api/turn-evals/judge`) reads the turn
from your own traces, makes one call of at most 300 output tokens, and
refuses a second judge of the same turn within 60 seconds. The judge is often
the same model family as the agent, which favours its own answers, so the
note names the model. `evals/judge/test_turn_judge.py` checks the judge
itself in `make gate`.

## Catching bugs

When you catch a bug by using the thing live, you fix it AND add a
deterministic case so it can never come back. A real example from this repo:
the agent didn't know the current *time* and asked for it before scheduling
"in 30 minutes". The fix is in [`session.py`](../lingxi/runtime/session.py), and
[`test_working_memory.py`](../evals/deterministic/test_working_memory.py) locks
it in. Run `make gate` → green → the eval history records the run.

## Spend is permanent

Every managed model call writes a start and finish event to
`~/.lingxi-agent/model-attempts.jsonl`; older rows in `usage.jsonl` are still
read and never rewritten. A demo reset never wipes either ledger. An attempt
with no usage stays visibly unknown rather than contributing a zero. The **Spend** tab of the
**Observability** page shows the all-time cost and tokens, broken down per
model and per day. Rows carry the cache-read, cache-write and reasoning subsets
when the provider reports them; providers that report none stay visibly
"not reported" instead of becoming a 0% hit rate. Cost is cache-aware at the
current list rates (live catalog rates win when a provider publishes them). A
provider-reported charge, list value or subscription allowance is kept as a
fact beside the estimate; it is never overwritten by a later rate-table edit.
The endpoint policy refuses plaintext HTTP outside loopback and credentials in
URLs; custom endpoints still work over HTTPS or a loopback proxy.
The Spend card and tab lead with one total, "$X total · $Y charged + $Z
estimated", and the model, treg and memory split adds up to known dollars.
New managed attempts never receive a guessed model rate: an unknown model,
missing cache-write price, inconsistent usage, or a standard rate used above
its published context threshold yields no quote. Such calls remain visible as
`unpriced_calls` and are excluded from the dollar sum rather than counted as
zero. Every computed quote carries the bundled price-book id, its breakdown
and the rate source; a provider-reported amount still wins as a separate fact.
For priced attempts with a reported cache breakdown, summaries also expose
`cache_savings`: the no-cache list cost minus the cache-aware list cost,
including write premiums. Calls with no cache report or no complete quote are
not counted as savings; the dashboard shows the cache-report count beside the
percentage so a high hit rate on three calls cannot look like a blanket claim.
Usage validation distinguishes blocking accounting fields from breakdown
warnings: a provider reporting `reasoning` two tokens above `output` is kept as
a visible warning, but its total input/output/cache counts and reported money
are still counted. An attempt is never dropped from every summary merely
because one optional subset is inconsistent; when local pricing is impossible,
provider-reported amounts remain and the call stays visible as unpriced.

When a model reaches `max_tokens` before emitting any visible text, the loop
returns a local message explaining that the output budget was consumed by
internal reasoning and records `LoopResult.truncated`. It does not silently
retry a larger output budget. A live tool event also carries the same explicit
`ok`/`status` verdict as its trace, so the browser does not infer failure from
display text. The persisted chat-log metadata uses the same explicit verdict;
words like "failed" inside a successfully read document no longer mark that
tool call as failed. The streaming `done` payload and trace readers use that
verdict too; the turn receipt also uses it for the status shown in the
expanded cost card. Tools supply that verdict themselves: `ToolOutput` has
`ok`, `error`, structured `error_code`, `retryable`/`outcome_unknown` and
UI-only `details`. The registry validates arguments before a handler can have
side effects, runs semantic validation and the plugin gate, marks unknown
tools/malformed arguments/exceptions as failures, and returns a paired
`tool_result` for errors, denial and cancellation alike. Adapters pass through
what they already know (shell exit codes, browser/GitHub refusals, MCP
`isError`, delegate/auto-run failures). The loop sends `is_error` in the
model's `tool_result` too and error results are text-only. The old text
heuristic remains only for legacy string-returning tools and old events.
Tool output has a shared 12,000-character model budget: larger text is saved
under the agent home and the model gets a preview, size and path. Old image
result blocks are trimmed like text results on later iterations. A rule that
could not be enforced in a schema is validated in the handler and returns
`invalid_arguments` instead of a Python TypeError.

The loop fits a projection of the full turn record to a declared window.
Whole old turns go first, then old image blocks and results the model has
already read, then old current-turn exchanges. Only when those are exhausted
is the newest unread result shortened or its image omitted; the note says
which happened. Images reserve estimated tokens instead of being charged for
their base64 length, and a request keeps at most the newest three. The full
record is never deleted or rewritten by this projection. A provider context
rejection still leads to at most two strictly smaller rebuilds. A rate limit,
5xx, stream-to-non-stream fallback and one of those rebuilds share the same
three-dispatch default. A stream that already showed text is never replayed,
quota is not retried, and a server-requested wait beyond 30 seconds fails
with an explanation rather than a hidden shorter wait. The regression cases
use fake clients and an injected clock, so the complete budget and recovery
matrix needs no network or API key.

The daemon lifecycle has its own offline failure suite. It cancels between two
tool calls and proves the second handler never ran while both paired results
still exist; it kills a real child process after the final-answer checkpoint
and recovers `done` with exactly one terminal event; a post-answer error is
kept as a warning; a draining daemon counts a Run, a gateway delivery and a
scheduler tick, refuses a new window, then waits before exiting. Two SQLite
connections and two real child processes race one scheduler slot and produce
exactly one winner. A stale claim token cannot write history or final result
for the new owner. These use events, barriers and an injected due time rather
than sleeping for a race.

Memory closure is exercised with fake summarizers, SQLite fault injection and
fake semantic backends. The cases cover distinct not-due/retry/stopped
outcomes, saved model output reused after an apply crash, one local closure
transaction, stable outbox keys, expired unkeyed sends parked as in-doubt,
credit refusals that remain retryable, backend changes, and the Stop hook of
another plugin neither suppressing nor duplicating Lingxi Memory's capture.
The tool-level contract runs the same save/search/update/delete and note flows
through SQLite and fake Supabase, Mem0, Zep and LangMem clients without a
network or account.

Plugin and MCP checks use local fixture plugins and in-process transport
fakes. They change only a skill file and assert fresh consent, replace the
local source after preview, tamper with an installed generation, and prove an
running session keeps its pinned instructions. MCP cases start a bad URL and a
hung server beside a healthy one, make one call expire during reconnect,
refuse a replacement after failed cleanup, and check that every context is
entered and exited by its owner task with one cleanup callback. A slow legacy
cleanup must time out without stopping the loop and finish on a later close.

Module 6 uses a fake model and real SQLite for Side Chat snapshots: complete
turns only, redaction and tool-note removal, idempotent forks, immutable
parent data, bounded inclusion/clipping, and a hard no-context error. File API
checks round-trip UTF-8, UTF-8 BOM, GB18030, CRLF, binary and late-invalid
bytes, stale revisions, and atomic write failure. Node tests cover the common
editor guard, save failure, draft conflicts, per-window isolation and a
rejected draft queue recovering for later saves. Run tests prove a queued
submit keeps its session through a window switch and rejects invalid session
types.

## Tracing is always on

Every turn appends readable lines to `~/.lingxi-agent/traces/<date>.jsonl` with zero
setup. A trace is the record of one turn: its steps in order, each with its
input, output, time and cost. The **Turns** tab of the **Observability** page
lists the turns and opens each one into a waterfall of its steps, and the
**Tools** tab counts every tool call by where it went (treg with each
endpoint and its cost, Lingxi Memory, local and MCP tools). Each step carries a
span kind: `llm`, `tool`, `retrieval`, `memory_write` or `gate`. The OTel
export below uses the OpenTelemetry GenAI attribute names
(`gen_ai.operation.name`, `gen_ai.usage.input_tokens`, `gen_ai.tool.name`, …),
mapped in one table, `GENAI` in `lingxi/ops/observability.py`.

For span-waterfall views in Phoenix:

```bash
pip install -e '.[tracing]'
make trace                                            # Phoenix at localhost:6006
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4317 make run
```

Langfuse cloud speaks the same OTel toggle.
