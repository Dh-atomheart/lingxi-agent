# Adding a provider: the registry

**Status:** shipped 2026-09-22. Supersedes the "one `PROVIDERS` row" advice in
[conventions §3](context/conventions.md#3-where-new-capability-goes-the-footprint-ladder),
which was true of the code and false of the work.

## The problem

The rulebook said a new provider was "usually one `PROVIDERS` row". The two
provider pull requests open when this was written disagreed:

```
lingxi/loop/models.py              the row, and a KEY_URLS row
lingxi/ops/pricing.py              a PRICING row
.env.example                     a generated block, edited by hand anyway
lingxi/ops/static/logos/<name>.svg the logo
README.md                        a mention
evals/deterministic/…            two to four separate test files
```

Seven to nine files across three directories, four of them tests, for what the
documentation called a one-line change. Nine of the eighteen pull requests open
on 2026-09-22 were providers or model plumbing, the oldest 39 days. They were
not hard to review; they were tedious to review, which is worse, because
tedious review is what gets postponed.

## The change

Providers move out of Python and into `lingxi/providers.toml`. One table per
provider carrying everything: wire format, key variable, default models,
flagship/fast pair, catalog URL, regional endpoints, where a human gets a key,
and rough pricing.

```toml
[anthropic]
kind = "anthropic"
key_env = "ANTHROPIC_API_KEY"
model = "claude-sonnet-5"
small_model = "claude-haiku-4-5-20251001"
catalog_url = "https://api.anthropic.com/v1/models"
flagship = "claude-opus-4-8"
fast = "claude-sonnet-5"
key_url = "https://console.anthropic.com/settings/keys"
price = [3.0, 15.0]
```

`lingxi/loop/models.py` builds `PROVIDERS` and `KEY_URLS` from it at import.
`lingxi/ops/pricing.py` builds `PRICING` from the same rows. `lingxi/integrations.py`
already derived the `.env.example` block from `PROVIDERS`, so that follows for
free — contributors editing that file by hand were doing work the generator
does.

Adding a provider is now:

1. a table in `lingxi/providers.toml`
2. `lingxi/ops/static/logos/<name>.svg`
3. `python scripts/generate_env_example.py` — mechanical, and CI checks it

No test needs editing, for an ordinary row. `test_providers.py` was already
parametrised over `PROVIDERS`, and `test_providers_registry.py` walks the
file: every row complete, a wire format that exists, a reachable key URL, a
logo on disk, a price, no two providers sharing a key variable, and a
regional endpoint that carries its own env var rather than leaking through
the global one.

A row that turns on one of the opt-in fields (see the header of
`lingxi/providers.toml`) is the exception. Adding the hosted `lingxi-platform`
row edited `test_providers.py` and `test_integrations.py`, and added
`test_platform_provider.py` to exercise the fields those two files don't
cover.

## Model capabilities and manual probes

Model selection is not a promise that every listed id can drive the loop.
`lingxi/loop/model_capabilities.py` classifies an entry from the strongest
evidence available: provider catalog metadata first, then static facts such as
non-chat ids and OpenAI `gpt-5.6*` needing the Responses API. Anything it does
not know stays `unknown`, is shown with an "unverified" label, and asks once
before becoming the main model. Known non-chat or `tools:false` entries stay
visible but are view-only.

`providers.toml` rows can set `claims_families = false` when their default ids
must not claim another vendor's model family. A reseller such as the OpenCode
rows also sets `serves_other_families = true`, so a user's explicit
`deepseek-*` id for OpenCode is kept instead of being mistaken for a leftover
from the real DeepSeek provider. Family ownership is unique and independent of
table order.

The Models page's **Test** button posts to `/api/models/test` and makes one
minimal non-streaming call with a tool declaration. It never runs on page load
or save. The result lands in `<home>/model-health.json` as a timestamped
history with no prompts, replies, headers or keys. `ok` means content came
back; the new `tools_verified` flag is true only when that response contained
a call to `lingxi_probe`. A connectivity-only result is labelled
"connected; tools untested" and does not satisfy the main-loop confirmation.
Results expire after seven days; old records without expiry or a tool check
stay visible but do not count as a loop pass. It is evidence of that one
check, not a guarantee; users with no live key can still see "unverified"
accurately.

## Why TOML rather than a Python package

A provider is data. `tomllib` is in the standard library, so this adds no
dependency, and a data file cannot execute anything on import — which matters
when the thing you want is for a stranger's pull request to be safe to merge
on a glance. It also keeps the comments: the reasons a model id is pinned
(gpt-5.5 rather than a `-latest` alias, kimi's missing plain `k2.7`) live
beside the row they explain, which is where they were and where they belong.

## What did not change

`Provider` and `ProviderEndpoint` were the same frozen dataclasses, built with
the same fields, when this file replaced the hand-written list: the registry
it produced was diffed field by field against that list before the old code
was deleted, and it matched. `Provider` has since gained opt-in
fields — `label`, `hidden_unless_env`, `claims_families`,
`catalog_from_base_url`, `model_env`, `small_model_env`,
`scoped_credentials`, and `serves_other_families` — each one defaulting to what
every other row already does. Most are used only by the hosted
`lingxi-platform` row; `serves_other_families` is for resellers such as
OpenCode.

A provider that speaks neither wire format still needs code, and still needs a
proposal. This lowers the cost of the common case; it does not remove the
review from the uncommon one.

## Managed attempts and endpoints

`get_client` returns a managed client, not a raw SDK object. It records each
provider request as an attempt in `<home>/model-attempts.jsonl`: the start row
is written before dispatch, and a finish row carries the status, error class,
response identity and whatever usage the provider reported. Missing usage is
not stored as zero. A stream that already showed text is recorded with
`output_committed: true` and is never silently replayed by the wrapper. The
legacy `usage.jsonl` remains readable; existing rows are not migrated or
deleted.

SDK retries are disabled. A loop decision has three total dispatches by
default (`LINGXI_LLM_MAX_ATTEMPTS`): its first stream, retries, a non-stream
fallback and a rebuild after a context rejection all share that budget. A
429 rate limit, 408, 5xx and temporary transport failure can be retried
before output; a `Retry-After` seconds/date value is the wait schedule, and
the local backoff without it is exponential with jitter and capped at 30
seconds. A server delay above that cap stops without sleeping. Quota, auth,
invalid-request, malformed protocol payloads and unknown failures are not retried.
An unexpected remote close of a streaming body before output is a transport
failure and uses the retry budget. A stream
that showed text is never replayed. One-shot calls outside the loop keep the
managed client's own finite retry. Every retry has its own attempt row; the
loop also records the retry decision in its trace.

An endpoint is part of the credential boundary. URLs must be HTTPS, or HTTP
only on loopback; userinfo and credential-bearing query parameters are
refused. Custom providers remain available through HTTPS or an explicit
loopback proxy. Directory responses are untrusted input: error text is
redacted before display and catalog numbers will be validated before use.

Provider rows may also carry an evidence-backed `data_policy`: region,
retention, training, zero-data-retention, prompt-cache permission and
automatic-fallback permission, each with source and check time. Missing fields
are unknown, not safe; unknown does not block a provider the person explicitly
chose, but it does not enable automatic fallback or explicit prompt caching.

`LINGXI_TURN_BUDGET_USD` is an optional preflight ceiling. Before a turn's next
request, the managed client prices the largest prompt it can estimate plus the
requested output. An unknown price, an earlier attempt without settled usage,
or a maximum that could cross the ceiling refuses before dispatch. Actual
provider usage remains the billing fact; the local estimate only decides
whether trying is allowed.

When the model catalog declares a positive context window, the runtime checks
the same local estimate as the loop plus the requested `max_tokens` before
dispatch. Text is charged conservatively; each image reserves 4,096 estimated
tokens rather than its base64 length. A known-too-large request is fitted by
the loop first. If fixed content alone is too large it is refused before
dispatch. An unknown window is not guessed: the first explicit provider
context rejection starts a reactive rebuild at 75 percent of that prompt's
estimate, with at most two rebuilds and a strict decrease each time. The
estimate is a guard, not a tokenizer or billing fact; provider-reported usage
remains authoritative.

Successful model listings are saved to `<home>/model-catalog.json` with the
provider, endpoint and observation time. If the provider is unreachable later,
the picker can show that saved list with `from_saved` and its age; it is never
treated as a fresh capability guarantee, and a listing for one endpoint is not
reused for another. Live catalog prices are re-seeded only from that saved
observation, not from the rough provider-level fallback.

Provider rows may declare `prompt_cache = "implicit"` or `"explicit"` when the
transport capability is verified. The policy helper (and `/api/models`
metadata) reports none/implicit/explicit/unknown separately; explicit cache is
only proposed when the provider's data policy permits cache storage. A stable
session-scoped draft key is offered for a real conversation id, never a new
random key per process. These are capability facts and plans, not a claim that
every request carries cache markers. Where the provider is Anthropic and the
data policy allows explicit caching, the runtime currently adds one ephemeral
`cache_control` breakpoint to the last tool declaration. The system prefix is
now stable after moving the clock and retrieved memory to the user tail, but
only tool declarations are marked here; the conversation tail still changes
with history and in-turn trimming, so stable context epochs remain follow-up
work.

For the OpenAI provider (not compatible gateways), the current conversation id
is hashed into a stable `prompt_cache_key` passed through the Chat Completions
adapter. It survives process restarts for the same saved session and differs
per conversation. Gemini and DeepSeek are not sent this OpenAI-only field.

Catalog entries also carry declared context window, max output tokens and
input modalities when the provider supplies them. They remain nullable
metadata, not verified guarantees: the capability cache and `capability_for`
preserve the same values, the context-window preflight guard consumes the
window, and missing values are never filled from a sibling model.

Runtime adaptation goes one step further through `lingxi/loop/model_plan.py`:
each turn resolves a `ModelProfile` (with per-field sources: override, probe,
live/saved catalog, static rule, or unknown) and turns it into a `ModelPlan`.
For a known window the active history is then selected by the token estimate,
not by the plan's turn count; that count is the fallback for an unknown
window. The plan also scales the per-tool-result output budget and trim
thresholds, clamps `max_tokens` to the
declared output limit and window reserve, and decides image policy from
`input_modalities` (providers mixing `image` and MIME strings such as
OpenCode Go's `modalities.input` are normalised). Text-only models receive a
text placeholder instead of image blocks; unknown modality metadata is marked
unverified and keeps the old optimistic image behaviour. Before dispatch the
loop removes or shortens whole history turns, already-read results, old
images and then unread results as needed, without editing the complete
caller record; only fixed content that cannot fit is refused. Per-model
overrides live in `model-capabilities.json` and
are editable through `/api/models/capability`; the explicit **Test** button
can additionally verify vision input. `scripts/accept_model_capabilities.py
--live` runs the real provider acceptance (catalog, vision, text-only
degradation, >128k context and tool call) in an isolated home.

The runtime clock is no longer inserted at the top of the system prompt. The
application appends it as `<runtime_clock>` at the end of the current user
input, so calls within a turn share a stable system prefix while the model
still knows the local date, minute and timezone. Retrieved memory and matching
skill instructions now travel in the same per-turn tail, not in system;
research context joins them. This keeps per-query retrieval from rewriting
the system prefix.

Each managed call records a `cache_epoch`. A turn starts at epoch 1; when the
model projection actually changes, the next attempt opens a new epoch.
Transport retries of the same projection keep it. Attempts and
`llm_start`/`llm` events carry that number, so a cache hit across a changed
prompt is not mistaken for reuse of the same prefix. The loop projects from
the untouched conversation each time; its old character trimmers only see
that projection.
