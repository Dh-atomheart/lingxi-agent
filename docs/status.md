# Status

**What is true right now.** Rewritten whole when it changes, never appended to — a status file that grows is a changelog, and git already is one.

Read this before opening a PR or filing an issue: most of what is already known-broken is below.

**Last updated:** 2026-12-30

---

## What works

The four pillars run: the loop, memory (semantic + episodic + procedural with
a retrieval gate), tools, and both eval tiers. `lingxi`, `lingxi dashboard`,
`lingxi daemon`, `lingxi voice`, `lingxi telegram`, `lingxi discord`, `lingxi brief` and
`lingxi connect google` all start. Plugins install from a marketplace, and
their `mcp_tool` hooks run at SessionStart, UserPromptSubmit, PreToolUse and
Stop. `command` hooks, which run a program on this machine, are not built.

The default model loadout is six tools (`calendar`, `save_note`, `send_message`, `search_web`, `schedule_task`, `manage_memory`); authoring/Apple/shell/browser/GitHub/coding are opt-in, and MCP/plugin tools are deferred behind `tool_search`. Tool calls pass one pipeline with schema validation, structured errors, paired `tool_result`s and a 12,000-character output budget whose full text is saved under the agent home. Model calls derive a `ModelPlan` from declared context/output limits and input modalities: a known window fits a projection of the complete record, keeping recent complete turns, shortening old results and omitting old images within the budget; each image reserves 4,096 estimated tokens and at most three per request stay visible. `max_tokens` is clamped and text-only models receive an image placeholder. One logical call has five real dispatches by default, with 1/2/4/8-second jittered backoff; rate-limit/5xx retry, transport fallback and a rebuilt projection after a provider context rejection share that budget. Unknown windows are not guessed, and persistent failure says why instead of retrying indefinitely. Daemon Runs carry Stop into the model and tool dispatch boundary, checkpoint a complete answer before committing its terminal row and event together, and can recover that answer after a killed process. Draining refuses new windows and waits for Runs, scheduler ticks and gateway deliveries; the desktop no longer kills an owned daemon after two seconds. Scheduled-task claims use a fenced execution slot so two local processes cannot run the same due occurrence.

Consolidation is now a durable job with a tagged outcome, saved model result and visible retry time. Applying facts, episode, chat closure and remote intents shares one SQLite transaction. Remote writes carry a stable operation key; SQLite, Supabase and LangMem use idempotent paths, while an unkeyed target's uncertain outcome stays `in_doubt` and is not automatically resent. `lingxi memory` and the Memory page show queue, retry, stopped and in-doubt state. All eight conversational gateways use one registry and each turn records which writer owns remote capture, including Feishu and WeChat. `manage_memory` and `save_note` use the active backend with opaque ids instead of a hidden local-only insert. Retries run when consolidation or delivery is next invoked; there is no separate wall-clock memory worker yet. Plugin installs and updates stage the complete release before preview, bind approval to that release and one expiry-limited plan, and activate a verified immutable generation; existing sessions keep the generation they started with. MCP startup is background and per-server, with one owner task for every generation and same-task cleanup; malformed or stuck servers no longer stop the others.
The Workbench keeps its promises about user data. A Side Chat fork is an idempotent SQLite snapshot of completed visible parent turns, with tool-use notes removed and credential-like strings redacted, resolved on every send under the active model budget; unavailable snapshots fail before a model call. The Files editor has one awaited Save/Discard/Cancel guard for every shell exit plus revision-keyed hot-exit drafts, and UTF-8, UTF-8 BOM and GB18030 files round-trip with their encoding, BOM, CRLF and strict failure on bad bytes or stale revisions. Daemon runs capture one session id at submit, include it in the idempotency fingerprint, and attach it to every event so a queued reply cannot land in another window's conversation. **2354 deterministic evals are collected, and none of them needs an API key or a network.** The suite passes on Linux and on Windows; the pass/skip split
differs by a couple of tests per platform, because a few dozen evals skip
themselves when the key, the optional extra or the platform binary they
exercise is absent, and say which. CI runs the same tier on both — the same
tier on both, no "untested platform" asterisk. (Until this rewrite eleven of
them failed on a correct Windows checkout: subprocess output decoded with the
ANSI code page, a `python3` that does not exist on Windows, and a developer's
HTTP proxy swallowing requests to 127.0.0.1. Each is fixed, and CI now runs
the suite on `windows-latest` so the next one surfaces in review, not in a
contributor's first afternoon.)

**The source is version 0.1.11 and nothing is published yet.** There is no tag
and no PyPI project: `pip install lingxi-agent` returns 404 today, which is why
the README's quickstart clones. Pushing a `v*` tag runs `release.yml`, which
publishes to PyPI and opens the matching GitHub Release; that has not happened.

**The dashboard uses the Lingxi Memory design system**, and
`test_design_system.py` keeps it from drifting. See
[context/design-system.md](context/design-system.md).

## Desktop

The supported 1.0 desktop runtime is the Tauri shell plus the local source or
venv Python daemon (Decision B, 2026-12-20). The PyInstaller frozen sidecar
is an experimental prototype: the shell never selects it, and its 84–93 s
cold startup is not a 1.0 release gate.

On this Windows host the checkout carries a Low integrity label, so the built
exe ran at Low integrity and `Shell_NotifyIconW(NIM_ADD)` returned Access
Denied. `start-desktop.vbs` and `start-desktop.cmd` stage the release exe
under `%LOCALAPPDATA%\Lingxi\bin` (Medium integrity) before launch; tray icon
registration and close-to-tray then pass. Real tray clicks/Open/Quit, Start
at login, Windows Toast/AUMID (banner and notification-center entry) and the
real-model Overview UI were accepted on the desktop in Rounds 79–84; the
launcher now registers the `ai.lingxi.desktop` Start Menu shortcut required
for Toast attribution. Do Not Disturb suppresses banners and must be off for
the visual check. The isolated `desktop-home` has a usable test key.
Follow [desktop/ACCEPTANCE.md](../desktop/ACCEPTANCE.md) and record evidence.

## Known broken

Each of these was hit for real. The issue tracker starts empty with this
publication, so they are recorded here until each one has an issue.

| What | Where |
|---|---|
| Google Calendar sign-in has no bundled OAuth client, so `lingxi connect google` needs your own `~/.lingxi-agent/credentials.json` | `lingxi/tools/calendar.py` |

## Provider caveats

Model ids age and providers limit free tiers. The picker now distinguishes
known-incompatible from unknown: catalog-declared non-chat or `tools:false`
entries and OpenAI `gpt-5.6*` on Chat Completions are shown but cannot be
selected for the loop; unknown entries are labelled unverified and ask once
before becoming the main model. A **Test** button makes one minimal manual
call and records a timestamp; it never runs on page load or save, and its
record is history, not a guarantee. There is no automatic live provider smoke
in CI, so providers other than the one you actually tested stay unverified.

OpenCode Go is the recommended OpenCode route; Zen's free models remain
rate-limited. Failures are reported honestly without automatic model/provider
switching. On 2026-12-29 two manual probes of `opencode_go` /
`deepseek-v4.1-flash` passed; the latest verified a tool call and one closed
attempt. Anthropic, OpenAI, DeepSeek and others remain offline-only. Unknown usage and price stay unknown, not zero.

## What is deliberately not built

Not a framework, not multi-agent, not production — true of `lingxi/`, see
[architecture.md](architecture.md).

Additionally, and worth stating because people ask:

- **The judge evals are not in CI.** `make gate` runs deterministic evals at
  100% plus a judge threshold, and CI runs only the first half. The judge tier
  needs an API key, which CI does not have.
- **No automatic provider smoke check in CI.** The Models page has a manual
  one-call Test button and records its result; nothing spends live provider
  quota on page load, save, or every CI run.
- **No hosted deployment here.** A long-lived, one-container-per-person
  deployment of this loop exists, but it lives in a separate private checkout;
  nothing in this repository imports it or ships it.

## Open questions

1. **Where the memory pillar ends and Lingxi Memory begins.** This repo's memory
   is local, single-machine, and yours. Lingxi Memory is the same memory across
   several agents, and it is a paid hosted service. Both are true and the
   README does not yet say either plainly, so a reader has to work out the
   difference alone.

## Not in the repo

Deliberately absent, so nobody goes looking:

- The hosted deployment (a private checkout that uses this code as a library)
- Filming and demo notes — production material, not product documentation
- Session handoffs — this file replaces them
- Plans and specs — they belong with the work, not in `docs/`
