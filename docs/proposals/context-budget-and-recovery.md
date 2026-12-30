# Context budget and model-call recovery

Status: approved for module 2, implemented in the loop.

## Why

A conversation window counted in turns is not a context budget. One large
tool result can exceed a model's window while the message count is still
small. A screenshot is a list block, not the string-only result the old
trimmer recognised, so its base64 form was charged as text and then sent
again on every later iteration. The old window guard could refuse such a
request before dispatch but could not make it fit. On the provider side the
window guard, the loop and the retry wrapper also made different decisions
from different estimates.

The design was informed by public implementations, not an unlicensed source
leak:

- [OpenAI Codex compact.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/compact.rs)
  treats compaction as a bounded replacement, keeps recent user messages
  inside their own cap, and continues deleting the oldest compactor input
  when the summary request itself overflows.
- [Goose context management](https://github.com/block/goose/blob/main/crates/goose/src/context_mgmt/mod.rs)
  protects the current turn and treats a tool request/response pair as a
  unit; actual usage is preferred to an estimator and an estimator remains
  the fallback.
- [Gemini CLI truncation](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/truncation.ts)
  truncates string values in place and retains the structure, a clear note
  and a path to the saved full output. Its
  [retry policy](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/retry.ts)
  treats server advice as a minimum and stops beyond its wait ceiling.

## Invariants

1. `messages` is the complete turn record. The model receives a projection;
   trimming never deletes or rewrites the caller's record.
2. A history turn is removed as a whole. A tool request and its result stay
   paired. A current human request and the fixed system/tool declarations are
   never silently edited to make a request fit.
3. Within a turn a projection only gets smaller. Removed history and omitted
   images do not return because the next iteration has room.
4. Text after output was shown to the user is never replayed. A definite
   refusal is not retried. Unknown spend under `LINGXI_TURN_BUDGET_USD` still
   blocks another attempt.
5. Context size is an estimate, not a tokenizer claim. Provider usage remains
   the billing fact, and an explicit provider overflow is the final evidence.

## Context

`context_window.py` holds the accounting and reductions. Model input text is
charged conservatively (ASCII three characters per token, non-ASCII one per
code point). Each image reserves 4,096 estimated tokens instead of its base64
length. A request keeps at most the newest three images; `ModelPlan` exposes
both values in its trace. A provider row that declares text only already
turns the image into text before this point.

The model view is fitted in this order:

1. Existing report digests and read-result trimmers run on the projection.
2. Images outside the newest message become a text placeholder stating that
   they were already shown once. Extra newest images become placeholders.
3. Old complete history turns are removed from the front.
4. Already-read tool results in the current turn are shortened, then an old
   call/result exchange can become a plain-text record with no tool blocks.
5. Only then is the newest, unread result shortened or its images omitted.
   Its note says that the image was not shown.
6. If fixed content still does not fit, `ContextWindowExceeded` says what
   remains and what the person can shorten.

The same estimator feeds the pre-dispatch context window check. The dollar
ceiling keeps its deliberately pessimistic estimator because an image's
reservation is not enough to bound its price.

With a known window the active history is chosen by that budget; turn count
is only the fallback for an unknown window and a loading guard. With no
declared window no default is invented. The first real context rejection
starts reactive recovery: the current estimate is reduced to 75 percent and
must produce a strictly smaller prompt on each retry.

## Calls and failures

One logical model decision has at most three real dispatches by default
(`LINGXI_LLM_MAX_ATTEMPTS`). Its first stream, any retry of that request, a
non-stream fallback and a rebuild after a context rejection all consume the
same count. Inside that scope `ManagedClient` records one attempt and does
not retry underneath the loop.

Before output, retry 429 rate limits, 408, 5xx and temporary transport
failures. A `Retry-After` value (seconds or HTTP date) is the wait schedule;
without it, exponential backoff uses jitter and a 30-second cap. A server
delay above the cap stops without sleeping. Quota, auth, invalid request,
quota-shaped 429, malformed protocol payloads and unknown failures are not retried.
An unexpected remote close of a streaming body before output counts as a
transport failure and uses the retry budget. A stream
that emitted text is never retried; a pre-output opaque stream failure gets
one non-stream fallback inside the same budget. The loop does not switch
models.

Every actual dispatch still has one ledger attempt; attempts of one decision
share its call id. A changed context opens a new cache epoch; repeating the
same prompt does not. `llm_retry` events and `LoopResult.recoveries` record
the decision. When recovery ends, `ModelRecoveryFailed` or
`ContextWindowExceeded` carries a plain message: attempt count, wait, whether
the server asked for it, and whether to retry later or change model.

## Deliberately not built

No extra LLM call to write a summary, no tokenizer dependency, no persistent
summary format, no automatic model/provider downgrade and no unbounded long
retry. The deterministic projection fixes the known failure modes without
creating a second billing path. A model-written summary can be added later
behind this projection boundary if measurement shows extraction is not
enough.
