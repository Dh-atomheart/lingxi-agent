# Lingxi desktop shell

A thin Tauri 2 host for the verified local `lingxi daemon`. The window loads
the daemon's existing dashboard; this crate owns only window creation, daemon
discovery/launch, an authenticated readiness probe, a one-time bootstrap nonce
and orderly shutdown of a daemon it started.

## What is here

- `src-tauri/src/link.rs` — read `daemon.json`, mirror Python's home rules,
  authenticated `GET /api/v1/meta` probe, `POST /api/v1/bootstrap/nonce`,
  shutdown request, URL encoding, redacted Debug. Unit-tested without a window.
- `src-tauri/src/lib.rs` — prepares/validates the WebView data directory
  **before** spawning anything, attaches or spawns the daemon, opens the page,
  and on exit (or setup error) asks the owned daemon to shut down cleanly,
  killing only that child as a last resort. Never signals a daemon it attached to.
- `src-tauri/tauri.conf.json` — version and identifier; no remote capabilities,
  no global Tauri API. The page is the daemon-served localhost dashboard with
  its own token bootstrap (`lingxi/ops/static/js/daemon-client.js`).
- `ui/index.html` — static recovery page shown only when no daemon can be
  reached. It is not the product UI.
- `tests/daemon-client.test.mjs` — Node built-in runner tests for the token
  bootstrap; run with `node --test desktop/tests/daemon-client.test.mjs`.

## Run in a checkout (Windows)

```bash
export LINGXI_HOME="$PWD/desktop-research/swarm/e2e/dev-home"     # use an isolated home while developing
export LINGXI_PYTHON="$PWD/.venv/Scripts/python.exe"
export LINGXI_REPO_ROOT="$PWD"
export LINGXI_WEBVIEW_DATA_DIR="$PWD/desktop-research/swarm/e2e/dev-webview"  # optional: keep the WebView profile with the test
cargo run --offline --manifest-path desktop/src-tauri/Cargo.toml
```

Without `LINGXI_WEBVIEW_DATA_DIR` the profile lives at
`%LOCALAPPDATA%\Lingxi\WebView2`. If the shell is launched from a restricted
job that cannot create files there, point the variable at a writable folder.
The shell starts `.venv/Scripts/python.exe -m lingxi daemon` when no healthy
daemon is advertised. `lingxi daemon --help` prints its usage. Closing the
window stops a daemon the shell started (after an authenticated graceful
shutdown, up to 2 s); a daemon started by hand keeps running.

## Tests and checks

```bash
cargo test --offline --manifest-path desktop/src-tauri/Cargo.toml
node --test desktop/tests/daemon-client.test.mjs
.venv/Scripts/python.exe -m pytest -q evals/deterministic
```

## Deliberate limits at Round 1

- Source-checkout launch only; no PyInstaller sidecar or signed installer yet
  (Phase 1). The shell does not yet enforce single instance/tray/hotkeys; see
  `desktop-research/swarm/BACKLOG.md`.
- The token is obtained by the shell via an authenticated nonce endpoint and
  never placed in a URL. Only the one-time, 90-second, single-use nonce is in
  the initial URL/history; after load the page keeps the token in
  `sessionStorage` (reloads). Same-user local processes are inside the trust
  boundary.
- Tauri config currently keeps CSP `null` for the existing inline-script
  dashboard; daemon responses carry `no-store` / `no-referrer` / `nosniff`.
  Remote page cannot invoke app IPC because no remote capability is granted;
  do not add one without a security review and a strict CSP.
- All development runs for this round used isolated homes under the ignored
  `desktop-research/` checkout; none touched the real `~/.lingxi-agent`.
