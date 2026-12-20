# Proposal: a desktop daemon for Lingxi

Status: proposed for implementation, 2026-12-20. This is the short design
record for the new top-level `lingxi/daemon/` package required by
[conventions §2](../context/conventions.md). Research notes live outside the
tracked tree in the ignored `desktop-research/` checkout.

Runtime decision (2026-12-20, Decision B): 1.0 supports the Tauri shell with
the local source or venv Python daemon. The PyInstaller frozen sidecar stays
an experimental prototype, is never selected by the shell and is not a 1.0
release gate. Live evidence rules are in
[desktop/ACCEPTANCE.md](../../desktop/ACCEPTANCE.md).

## Problem

`lingxi dashboard` is a browser page served by a stdlib HTTP server. It also
starts the scheduler and messaging gateways, and it runs a chat turn inside the
request thread. That was enough for a cockpit on one machine. It is not enough
for a desktop app: a closed window must not kill a turn, every local API must be
authenticated, and the shell must be able to find one running brain instead of
starting a second one.

## Decision

Make the Python process the product boundary and the desktop window a client.

- `lingxi/daemon/` owns one authenticated loopback listener per home. It
  reuses the existing `dashboard.Handler` and static UI, so the current browser
  cockpit keeps working during the transition.
- The listener binds `127.0.0.1` on an ephemeral port. It accepts only the
  three loopback `Host` values for that port, checks `Origin` when a browser
  sends one, and requires a per-process 256-bit token on every `/api/*` route.
  `GET /api/health` is the sole unauthenticated API. Static assets and the
  static dashboard shell at `GET /` are public and byte-identical to the
  files on disk, with no token, no cache and no referrer, **except** for one
  document request: the shell obtains a short-lived single-use bootstrap nonce
  via authenticated `POST /api/v1/bootstrap/nonce`, then opens the window at
  `/?bootstrap=<nonce>`. The daemon consumes that nonce atomically on the
  document GET and injects the token into one meta tag. `daemon-client.js`
  moves it into that window's `sessionStorage`, removes the meta tag and the
  spent nonce from the visible URL (also dropping legacy token params) with
  `history.replaceState`, then adds `X-Lingxi-Token` only to same-origin
  `/api/` fetches. Reloads use the stored token and receive the plain public
  shell. The URL, WebView history, Referer and logs therefore hold at most a
  spent one-time nonce, never the long-lived bearer. The token lives in
  `daemon.json` and in WebView profile storage while that window session is
  alive, not in HTTP request targets or logs.
- The shell health-checks with an authenticated `GET /api/v1/meta` carrying
  the advertised token and strictly validates the JSON (`app`, `protocol`,
  `pid`, `version`, `started_at`). An ordinary local service that inherits the
  old port cannot pass; a same-user malicious process that knows this exact
  schema can still fake it (and would receive the probe header), so the
  threat model excludes a hostile process running as the same user. Future
  hardening can bind the advertised port to the discovery pid. Before any
  daemon is spawned the shell validates/creates its WebView data directory;
  if window setup still fails after a spawn it stops the owned child on that
  error path. On exit the shell calls authenticated
  `POST /api/v1/shutdown` on a daemon it owns, waits up to two seconds for the
  Python `finally` path to remove discovery and stop workers, then kills only
  its own child as a last resort. An attached daemon it did not start is never
  signalled.
- A private `daemon.json` under the Lingxi home advertises pid, port, protocol
  and token. POSIX uses mode 0600; Windows explicitly replaces inherited ACEs
  with a protected DACL for the current user, SYSTEM and Administrators (and
  fails closed if it cannot). A non-blocking file lock makes a second
  `lingxi daemon` exit without touching the first. Exit removes discovery only
  if the token still belongs to this process.
- The existing routes stay the source of truth for now. Desktop-only metadata
  starts at `GET /api/v1/meta`. Run identity, resumable events and persistent
  run state are the next change; this one first closes the exposure window.

## Alternatives considered

| Option | Why not now |
|---|---|
| Ship the dashboard as-is inside Tauri/Electron | The page has a SQL console, memory and trace reads, and no token. A native window around it would advertise localhost as if it were a boundary. |
| Rewrite the backend in Rust/Go | Duplicates the loop and memory owners. Alma and Magpie show that the durable boundary is the local service and its protocol, not the shell language. |
| Bind a Unix domain socket/named pipe only | Strong local isolation, but WebView2 and the current browser front end need a URL; a socket bridge can follow later without changing the auth model. |
| OAuth or accounts | Contradicts local-first. One install has one user and one brain. |

## Security invariants

1. No state-changing, data-returning or model-calling route runs before auth.
2. Host is checked before token so a DNS-rebinding page cannot become a trusted
   host; a wrong host is 403 even with a valid token. Public routes are checked
   too.
3. Unknown token comparisons are constant time; a missing token is not an
   implicit allow. Only SP/HTAB are stripped as HTTP whitespace; other control
   characters reject a credential. Failures are closed and do not echo the
   expected token.
4. The token is not placed in access logs, request targets or browser history.
   Only a single-use, expiring bootstrap nonce appears in the initial URL;
   the daemon consumes it to inject the token meta once. Browser JS sends the
   token only on same-origin `/api/` requests; static files do not receive it.
   The public shell carries `Cache-Control: no-store`, `Referrer-Policy:
   no-referrer` and `X-Content-Type-Options: nosniff`. Tauri does not expose
   app IPC to the remote loopback origin (remote pages are outside local
   capability execution context); keep it that way and do not add remote
   capabilities.
5. Daemon mode refuses off-loopback bind configuration. Remote access stays a
   separate, deliberate feature (relay/tunnel with its own pairing design).
6. Only a child the shell started may be shut down; an attached daemon belongs
   to the user or another client.
7. Same-user local processes are inside the trust boundary: they can read
   `daemon.json` and the WebView profile storage. The token and ACL protect
   against other local users, browsers on other origins, and network peers;
   they are not a sandbox against malware already running as this user.

## Rollout

- Phase 0a (this change): package, auth, discovery, lock, `lingxi daemon`,
  one-time-nonce bootstrap and header auth, authenticated shutdown, offline tests. `lingxi
  dashboard` behaviour is unchanged.
- Phase 0b: daemon-owned persistent runs. `lingxi/daemon/runs.py` owns a single
  worker, a separate `daemon_runs.db` (SQLite WAL) and an append-only event
  log (`seq`, `kind`, JSON payload). `POST /api/v1/runs` requires an
  idempotency key (same key + same message returns the same run; same key +
  different message is 409); `GET /api/v1/runs[/<id>[/events?after=&wait=1]]`
  lists or long-polls; `POST .../cancel` cancels queued runs immediately and
  flags a running run (it is marked `cancelled` after the current turn returns;
  no unsafe mid-turn interruption). Message text is never written to
  `daemon_runs.db` — only a SHA-256 payload hash for idempotency conflicts;
  the run's existing trace remains the content record. On daemon startup any
  queued/running rows become `interrupted` with a `run_interrupted` event and
  are never retried automatically (no duplicate model calls or side effects).
  The legacy `/api/chat/stream` now tails a daemon run and writes the same SSE
  shape: a closed browser stream no longer stops execution. Authenticated
  `POST /api/v1/shutdown` returns **202 deferred** while a run is active; the
  desktop shell then leaves that daemon running (dropping its child handle),
  and the daemon shuts itself down once the run queue becomes idle. The shell
  enforces one window per user session with a Windows named mutex; a second
  launch restores/focuses the existing `Lingxi` window and exits with no spawn.
  SQL console exposure is retired in daemon mode (POST /api/query returns 403
  sql_console_disabled and the desktop UI hides the console tab). Remaining: embed
  compatibility. Single-instance shell landed in Round 2 (Windows named mutex;
  macOS/Linux still need their own implementation). Round 3 adds the dashboard
  run client (`js/runs.js`): daemon-mode sends use `POST /api/v1/runs`, read
  persisted events by cursor, and `resumeDaemonRun()` restores an in-flight or
  just-finished run after a reload via a local `lingxi-active-run` hint.
  Remaining: cooperative mid-turn cancellation at tool boundaries, run history
  panel, tray/hotkeys/notifications, packaging and CSP.
- Phase 2 research preview (Round 4): `lingxi/ops/static/js/runflow.js` adds
  an Overview card driven only by observer events (`gate/route/triage/text/
  tool/llm/done`): Gateway → LLM ⇄ Tools → Provider/model, call/tool counts
  and durations, done model/latency/reply, and an input-token sparkline per
  LLM call from provider-reported `usage.in`. No window percentage is
  fabricated when the window size is unknown; missing usage prints an explicit
  unknown note. It listens through `turnWatchers`, which legacy SSE and daemon
  `runConsume` both feed. CSS uses only existing design tokens (rules instead
  of shadows, chart/accent ink, reduced-motion, one column under 760px); no
  default dependency or network call was added. Research preview limits: it
  shows the logged LLM/tool flow, not provider fallback attempts (the loop
  records no per-attempt data); context categories/compaction await backend
  trace enrichment.
- Phase 1: Tauri 2 shell launched from discovery; tray, single instance, native
  notifications, signed updates; PyInstaller onedir Python sidecar.
  Progress: single-instance, close-to-tray, Ctrl+Shift+L quick-ask restore/
  composer focus, checked "Start Lingxi at login" item, tray menu and real
  clicks/Open/Quit are verified (Medium staging fixed Low-integrity
  registration); Start at login real toggle and registry cleanup verified.
  Native completion notification now uses
  `plugin:notification|notify` through a dedicated capability restricted to
  main-window loopback http://127.0.0.1:* with `notification:default` only;
  hidden terminal daemon runs send fixed generic copy (no reply/prompt/token),
  cancelled runs never notify. Windows Toast visual banner and notification
  center entry verified with the launcher-registered AUMID shortcut and
  Do Not Disturb off; signed updates remain. Under Decision B the PyInstaller
  sidecar (71 MB) is an experimental prototype and not a 1.0 blocker; its
  measured 84–93 s cold startup before Python entry is a separate
  optimization task. The supported launch path is the source/venv Python
  daemon.
- Phase 2: run-flow and context-growth views driven by recorded turn events,
  plus desktop-only quick ask, push-to-talk and brief notifications.

## Known limits at Phase 0a

- `lingxi daemon` starts configured gateways, push delivery and the scheduler
  in the background just as `lingxi dashboard` did. Its stdout/stderr are
  hidden when the GUI spawns it; deliberate terminal launches show logs.
- The shell does not yet enforce one window/instance per user; that is a
  Phase 0b/1 item (`tauri-plugin-single-instance` or equivalent). The daemon
  itself is already single-instance.
- `/embed/chat` still requires a token in daemon mode and does not load the
  fragment/bootstrap client; embedding is unsupported in daemon mode until a
  deliberate pairing/bootstrap design exists.
- Full CSP for the dashboard is deferred: the current static page uses inline
  handlers/scripts. The daemon sends no-store/no-referrer/nosniff today.

## Evaluation

Deterministic evals in `evals/deterministic/test_daemon_*.py` cover token
generation and comparison, control-character handling in headers, Host/Origin
allow-lists, path bypass attempts, atomic discovery, Windows DACL, ownership-safe
removal, the instance lock, authenticated shutdown, and a real ephemeral HTTP
server: unauthenticated GET/POST refused without running handlers, health and
authenticated metadata allowed, public shell identical to disk with no token
or meta and hardened response headers, static assets public, error bodies free
of details. `desktop/tests/daemon-client.test.mjs` (Node's built-in runner)
covers meta-token bootstrap, `sessionStorage` reload recovery, URL cleanup,
malformed input, and static/cross-origin non-disclosure. Rust tests in
`desktop/src-tauri/src/link.rs` cover discovery parsing/redaction, home
resolution parity, authenticated readiness probing (including spoofed 200
JSON), URL construction, shutdown handshake and attach-without-spawn. The
dashboard route pins stay untouched until Phase 0b adds or changes a route in
`dashboard.py`.

All are offline and need no API key. Real E2E evidence for the assembled
Windows shell lives in the ignored research checkout (`desktop-research/swarm/
e2e/`), not in CI.
