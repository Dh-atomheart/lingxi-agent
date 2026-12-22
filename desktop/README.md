# Lingxi desktop shell

A thin Tauri 2 host for the verified local `lingxi daemon`. The window loads
the daemon's existing dashboard; this crate owns only window creation, daemon
discovery/launch, an authenticated readiness probe, a one-time bootstrap nonce
and orderly shutdown of a daemon it started.

## Supported 1.0 runtime

The supported desktop launch for 1.0 is the Tauri shell with a local source
checkout or venv Python daemon. The user needs the repository and a working
`.venv` (or `LINGXI_PYTHON` pointing at a suitable interpreter). This is a
source-checkout desktop runtime, not a signed consumer installer.

A Windows NSIS installer (`Lingxi_0.1.11_x64-setup.exe`) is attached to the
`desktop-v0.1.11` GitHub Release as a developer preview. It installs the Tauri
shell only: the daemon is still the local checkout and its `.venv`. On another
machine set `LINGXI_REPO_ROOT` to that checkout and `LINGXI_PYTHON` to its
Python interpreter before launching; without them the installed shell uses the
checkout path recorded at build time and is not standalone. The installer is
unsigned.

On Windows, `start-desktop.vbs` (no console window) or `start-desktop.cmd`
prepares the launch environment, stages the executable under
`%LOCALAPPDATA%\Lingxi\bin` with normal Medium integrity, and starts it. Run
that launcher rather than a workspace-built exe directly when the checkout
carries a Low integrity label.

The one-click launcher uses the normal Lingxi home shared with the CLI and
browser dashboard, and the default desktop WebView profile
(`%LOCALAPPDATA%\Lingxi\WebView2`), so scheduled tasks, MCP presets and chat
history are shared.
To run an isolated acceptance home, set `LINGXI_HOME` (and optionally
`LINGXI_WEBVIEW_DATA_DIR`) to a `desktop-research/` path before launching;
the launcher preserves those inherited overrides and never writes a test home
of its own.

## Windows installer (developer preview)

The [`desktop-v0.1.11` GitHub Release](https://github.com/Dh-atomheart/lingxi-agent/releases/tag/desktop-v0.1.11)
carries `Lingxi_0.1.11_x64-setup.exe`, the NSIS bundle built from
`desktop/src-tauri`:

```bash
cd desktop
npx --yes @tauri-apps/cli@2 build --bundles nsis --ci
```

It is an **unsigned installer for the Tauri shell only**. It installs no
Python runtime, no source checkout and no credentials: the installed shell
attaches to a running daemon or starts `python -m lingxi daemon` from
`LINGXI_REPO_ROOT` (default: the checkout path compiled into the binary) with
its `.venv` or `LINGXI_PYTHON`. Set both variables before launching when the
checkout lives somewhere else. The supported runtime remains the checkout plus
a working `.venv` described at the top of this file.

The PyInstaller frozen sidecar is an experimental prototype. The shell never
selects it, and its cold startup time is not a 1.0 release gate. The live
acceptance checklist and evidence rules are in [ACCEPTANCE.md](ACCEPTANCE.md).
Chinese step-by-step setup and manual acceptance guide:
[ACCEPTANCE.zh-CN.md](ACCEPTANCE.zh-CN.md).

The desktop redesign's decision record lives in
[redesign-docs/README.md](redesign-docs/README.md). A standalone, copyable
version of its shell, tokens and interaction patterns is in
[template/AGENT_GUIDE.md](template/AGENT_GUIDE.md).

## What is here

- `src-tauri/src/link.rs` — read `daemon.json`, mirror Python's home rules,
  authenticated `GET /api/v1/meta` probe, `POST /api/v1/bootstrap/nonce`,
  shutdown request, URL encoding, redacted Debug. Unit-tested without a window.
- `src-tauri/src/lib.rs` — prepares/validates the WebView data directory
  **before** spawning anything, attaches or spawns the daemon, opens the page,
  and on exit (or setup error) asks the owned daemon to shut down cleanly,
  killing only that child as a last resort. If the daemon answers **202
  deferred** (a turn is active), the shell exits without killing that daemon;
  the daemon finishes its active run, shuts itself down once idle, and removes
  its discovery then. Never signals a daemon it attached to. A Windows
  named-mutex guard allows one window per session; a second launch restores
  and focuses `Lingxi` and exits without spawning.

When the OS registers the tray icon, the shell lives in the system tray.
Closing the window then hides it and keeps the shell and an owned daemon alive
(active durable runs continue); clicking the tray icon or choosing "Open
Lingxi" restores the window, and launching the exe again also restores/focuses
the existing hidden window. The tray menu's "Quit Lingxi" calls `app.exit(0)`,
which goes through the same owned-daemon shutdown path; use it when you want
to end Lingxi rather than minimize it. If registration fails, closing the
window performs a normal exit instead of hiding with no visible tray entry;
that exit still gracefully stops an owned daemon (deferred when a run is
active).
The tray menu also has a checked **Start Lingxi at login** item backed by
Tauri's autostart plugin: it reflects the per-user startup registration and
toggles it on click (a failure to change it is logged to stderr and does not
stop the app). Nothing is added to startup unless the user checks that item.
The tray labels (打开 Lingxi / 登录时启动 Lingxi / 退出 Lingxi, plus the tooltip)
switch to Simplified Chinese when `LINGXI_LANG` starts with `zh` or the Windows
UI language is Chinese; otherwise they are English. The static recovery page in
`ui/index.html` follows the WebView's browser language.

Global quick-ask shortcut: **Ctrl+Shift+L** (registered through Tauri's
global-shortcut plugin) restores the window from hidden/minimized and focuses
the visible dashboard composer (`#msg` or `#dmsg`, choosing the one that
actually has layout rects, because the inactive view can still contain a
hidden textarea with the other id). If the OS refuses registration because another app
already owns that chord, the shell logs `global shortcut unavailable` on
stderr and otherwise runs normally; closing the window still keeps Lingxi in
the tray. The shortcut is an accelerator into the existing dashboard input,
not a separate hidden window or unauthenticated command path.
- `src-tauri/tauri.conf.json` — version and identifier; no remote capabilities,
  no global Tauri API. The page is the daemon-served localhost dashboard with
  its own token bootstrap (`lingxi/ops/static/js/daemon-client.js`).
- `ui/index.html` — static recovery page shown only when no daemon can be
  reached. It is not the product UI.
- `tests/daemon-client.test.mjs` — Node built-in runner tests for the token
  bootstrap; run with `node --test desktop/tests/daemon-client.test.mjs`.

## Run in a checkout (Windows)

This is the supported 1.0 runtime.

```bash
REPO_WIN="$(cygpath -m "$PWD")"  # native Windows path for the Tauri process
export LINGXI_HOME="$REPO_WIN/desktop-research/swarm/e2e/dev-home"     # use an isolated home while developing
export LINGXI_PYTHON="$REPO_WIN/.venv/Scripts/python.exe"
export LINGXI_REPO_ROOT="$REPO_WIN"
export LINGXI_WEBVIEW_DATA_DIR="$REPO_WIN/desktop-research/swarm/e2e/dev-webview"  # optional: keep the WebView profile with the test
cargo run --offline --manifest-path desktop/src-tauri/Cargo.toml
```

Without `LINGXI_WEBVIEW_DATA_DIR` the profile lives at
`%LOCALAPPDATA%\Lingxi\WebView2`. If the shell is launched from a restricted
job that cannot create files there, point the variable at a writable folder.
The shell starts `.venv/Scripts/python.exe -m lingxi daemon` when no healthy
daemon is advertised. `lingxi daemon --help` prints its usage. Closing the
window is hidden rather than closing; quitting from the tray stops an idle
daemon the shell started (after an authenticated graceful shutdown, up to 2 s).
If the shell exits with an active run it leaves that daemon to finish and
self-exit (above). A daemon started by hand keeps running.

## Durable runs (Round 2)

The daemon owns a single-worker run queue in `<home>/daemon_runs.db` (SQLite
WAL) with append-only events. `POST /api/v1/runs` is idempotent by key,
`GET /api/v1/runs/<id>/events?after=<seq>&wait=1` long-polls for reconnect,
`POST .../cancel` cancels queued work and flags running work. The legacy
`POST /api/chat/stream` tails the same run and keeps its SSE wire shape, so a
closed window no longer aborts the turn. On daemon restart unfinished runs are
marked `interrupted` with an event and never retried automatically. User
message text is not stored in the `runs` table (only a SHA-256 hash for
idempotency checks); assistant replies, tool output and events are persisted
in `run_events`/`final_json` for reconnect and are protected by a private
DACL (Windows) / mode 0600 (POSIX) on the DB, WAL and SHM files. Requests are
  capped at 1,000,000 body bytes and 100,000 message characters; above 16
  queued/running runs a new submit returns 429 `too_many_runs`; a daemon that is
  stopping returns 503 `unavailable`. Malformed legacy `/api/chat/stream` bodies
  return 400 JSON before any SSE headers; an empty message returns the old SSE
  `done` error.
  Terminal run history is bounded to the most recent **500** finished runs;
  older terminal runs and their `run_events` rows are pruned (queued/running
  work is never pruned). SQLite/WAL free pages are not guaranteed wiped by
  logical delete, so retention is a growth bound, not secure erasure.

In daemon mode the dashboard now uses this API directly (`js/runs.js`):
each send is idempotent, the page reads events by cursor, and an
`lingxi-active-run` record in `localStorage` lets a reload or reopened window
resume the live reply or replay a run that finished while the page was closed.
The normal browser dashboard without the daemon keeps using the legacy SSE
endpoint. `Stop` sends a cancel request; a running turn is flagged and ends
cleanly after its current model step rather than being killed mid-request.

Daemon security boundary: the browser dashboard's read-only SQL console is
not exposed on the desktop daemon (`POST /api/query` returns 403
`sql_console_disabled` after auth; unauthenticated requests remain 401), and
the desktop UI hides that tab.

Native completion notifications: when a daemon run reaches a terminal state
while the page is hidden, `runs.js` invokes the notification plugin command
`plugin:notification|notify` (best-effort). A dedicated capability grants
`notification:default` for loopback `http://127.0.0.1:*`; the main webview also
blocks navigation away from its own `http://127.0.0.1:<daemon-port>` origin,
so another local service cannot inherit window capabilities. No shell or
filesystem permission is granted. The copy is fixed generic status text
("reply ready" / "run needs attention") and never includes prompts, replies,
tool output or tokens; visible windows do not trigger notifications. Rust
plugin shows the notification; JS clamps fixed copy to 80/240 characters. OS
toast delivery is best-effort. `start-desktop.cmd` registers the
`ai.lingxi.desktop` Start Menu shortcut via
`packaging/register-aumid.ps1` so Windows attributes Toasts to Lingxi; the
visible banner and notification-center entry were verified on 2026-12-20
(Do Not Disturb must be off; it suppresses banners).

The redesigned dashboard opens on the chat-first `#chat` workspace. Six
primary rail entries group the legacy routes behind a secondary strip; `Ctrl+K`
(`Cmd+K` on macOS) opens the command palette, and `Ctrl+I` or the header button
toggles the right-side, collapsible live inspector (its preference is
remembered). The older `#overview` / `#gateway` / `#loop` / `#graph` routes remain
reachable and still show the research-preview run-flow card
(`lingxi/ops/static/js/runflow.js`) with Gateway → LLM ⇄ Tools → Provider/model
and an input-token sparkline per LLM call.

Live calls emit `llm_start` and `tool_start` events (the latter deliberately
without raw tool arguments) so the inspector and Observability hero update
before a provider returns. Each `llm` event carries
`context: {messages, chars, layers, accounting}` measured from the exact
system prompt, tool schemas and serialized working-memory messages sent to
that call. The card marks these as estimated characters and never invents a
context-window percentage or plots an unknown token count as zero. Actual
provider usage stays `Counted · tok`; explicit trim records report only cuts
that happened. `lingxi/ops/static/js/contextviz.js` adds the four-node Live
Routing Flow, the proportional-treemap / 400-cell Context Breakdown and the
null-breaking Context Trend to `#observability`. The tools-off final answer
call after max iterations also reports its sent context size.

Tools ▸ Available lists the built-in `schedule_task` manifest under Automation.
The adjacent MCP view offers the vetted **Windows computer use** (`windows-mcp`)
and **Playwright browser** presets with one-click install/remove through the
loopback-only `POST /api/mcp` allowlist. Installed servers connect on the next
agent build (restart Lingxi or send a chat after installing).

## Tests and checks

```bash
cargo test --locked --offline --manifest-path desktop/src-tauri/Cargo.toml
node --test desktop/tests/*.test.mjs
.venv/Scripts/python.exe -m pytest -q evals/deterministic
```

The Node suite covers bootstrap token handling, durable run submit/resume/
idempotency/cancel, hidden-only native notification gating (generic copy,
no reply/prompt leakage, cancelled runs suppressed), persistent run-flow DOM
patches, timing/context/tool/route rendering and error/terminal states.

## Current deliberate limits

- The supported 1.0 runtime is the Tauri shell plus the local source/venv
  Python daemon (Decision B, 2026-12-20). Users need the repository and a
  working Python environment; there is no signed standalone installer or
  updater yet. The unsigned NSIS developer-preview installer above still
  requires that checkout and environment. The experimental PyInstaller onedir prototype under
  `packaging/` is not selected by the shell and its cold startup is not a 1.0
  release gate.
- Closing the window hides the shell to the tray; the owned daemon and active
  durable runs keep going. Ctrl+Shift+L restores the window and focuses the
  visible composer. Tray menu click/Quit and the checked Start-at-login toggle
  are implemented and were live-accepted with real clicks. On this host, workspace-built executables inherit a Low
  integrity label and were denied tray registration; the launcher stages the
  release exe to Medium integrity under `%LOCALAPPDATA%\Lingxi\bin`, after
  which tray registration and close-to-tray pass. Live tray clicks/Quit,
  Start at login, real-model Overview UI and the Windows Toast/AUMID visual
  were accepted on this desktop (Round 79/84). Native completion
  notifications invoke the Tauri plugin through a loopback-scoped capability;
  live IPC resolved and the visible Toast was verified. Follow
  [ACCEPTANCE.md](ACCEPTANCE.md) for evidence and re-acceptance steps.

On startup the shell asks the OS for the tray icon rectangle (`tray.rect()`);
if the notification area did not register it, stderr receives an explicit
`tray icon was not registered` diagnostic instead of silently claiming success.
While the window is merely minimized, Ctrl+Shift+L and relaunching the exe
still restore it; with failed registration a window close exits cleanly. If
the first probe misses, a bounded background recheck (every 2 s, up to 10
tries) enables hide-to-tray when Explorer registers the icon asynchronously.
- The token is obtained by the shell via an authenticated nonce endpoint and
  never placed in a URL. Only the one-time, 90-second, single-use nonce is in
  the initial URL/history; after load the page keeps the token in
  `sessionStorage` (reloads). Same-user local processes are inside the trust
  boundary.
- Tauri config currently keeps CSP `null` for the existing inline-script
  dashboard; daemon responses carry `no-store` / `no-referrer` / `nosniff`.

## Sidecar packaging prototype (Round 13, experimental)

`packaging/lingxi_sidecar.py` is the frozen entry point and
`packaging/lingxi-daemon.spec` is its reproducible onedir spec. Install
PyInstaller into the development venv (an optional packaging tool, never a
default runtime dependency) and build from the repository root:

```bash
uv pip install --python .venv/Scripts/python.exe pyinstaller
.venv/Scripts/python.exe -m PyInstaller --noconfirm --clean \
  --distpath desktop-research/swarm/e2e/sidecar-dist \
  --workpath desktop-research/swarm/e2e/sidecar-work \
  desktop/packaging/lingxi-daemon.spec
```

The spec excludes the optional Playwright browser tooling (about 110 MB of
driver payload); browser tools need a separate packaging extra or the normal
Python runtime. The frozen daemon was verified in an isolated home: it starts
with `daemon`, creates discovery, serves `/api/health` 200, enforces bearer
auth on `/api/v1/runs` (401 without token, 200 with), shuts down cleanly on
authenticated `POST /api/v1/shutdown` (200, exit 0) and removes discovery.

This is an experimental prototype, not the supported 1.0 runtime and not a
shippable installer. The directory is about 73 MB after excluding Playwright.
Cold startup measured 84–93 s before Python entry on the automation host
versus about 3.2 s for the source daemon. Round 48 narrowed the cause to
`lingxi/daemon/server.py` inheriting the full dashboard dependency graph.
The binary is unsigned, the Tauri shell never selects it, and it has no
updater. Keep source/venv launch as the supported path; treat frozen startup
as a separate optimization task, not a 1.0 blocker. Switching back to frozen
later requires this checklist plus a measured startup budget.

## Security and isolation notes

- Remote pages cannot invoke app IPC because no remote capability is granted;
  do not add one without a security review and a strict CSP.
- Development and acceptance runs must set `LINGXI_HOME` to an ignored
  `desktop-research/` path. The one-click launcher is the exception by design:
  it uses the normal Lingxi home described at the top of this file.
