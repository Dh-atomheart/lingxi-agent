# Status

**What is true right now.** Rewritten whole when it changes, never appended to
— a status file that grows is a changelog, and git already is one.

Read this before opening a PR or filing an issue: most of what is already
known-broken is below.

**Last updated:** 2026-12-29

---

## What works

The four pillars run: the loop, memory (semantic + episodic + procedural with
a retrieval gate), tools, and both eval tiers. `lingxi`, `lingxi dashboard`,
`lingxi daemon`, `lingxi voice`, `lingxi telegram`, `lingxi discord`, `lingxi brief` and
`lingxi connect google` all start. Plugins install from a marketplace, and
their `mcp_tool` hooks run at SessionStart, UserPromptSubmit, PreToolUse and
Stop. `command` hooks, which run a program on this machine, are not built.

**2155 deterministic evals are collected, and none of them needs an API key or
a network.** The suite passes on Linux and on Windows; the pass/skip split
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
switching. On 2026-12-29 a single manual probe of `opencode_go` /
`deepseek-v4.1-flash` passed; Anthropic, OpenAI, DeepSeek and the other
providers were verified only by offline tests here. Managed attempts keep missing usage and unknown prices distinct from zero.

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
