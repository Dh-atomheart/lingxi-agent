# Desktop acceptance checklist

中文逐步操作手册：[ACCEPTANCE.zh-CN.md](ACCEPTANCE.zh-CN.md).

This checklist records live evidence for the supported 1.0 desktop runtime
chosen by Decision B on 2026-12-20: the Tauri shell plus a local source or
venv Python daemon. The PyInstaller frozen sidecar is an experimental
prototype and is not part of this release gate.

An automated CI host can run the offline baseline, but it cannot complete the
live tray, startup, toast or real-model cases without the environments listed
below. Record a case that cannot run here as `blocked` or `not run`; never
record it as `pass`.

## Gate summary

| Area | Required environment | Blocks 1.0 | State on this automation host |
|---|---|---|---|
| Rust, Node and Python deterministic checks | Offline checkout | Yes | Runs here |
| Launch and lifecycle with source/venv daemon | Windows interactive desktop | Yes | Runs here |
| Tray click, Open, Quit, close-to-tray, restore | Clean interactive single-Explorer Windows desktop or VM | Yes | **pass (automation host, Round 79)** — Medium staged release exe: real left-click on hidden-icons Lingxi icon restored/focused window; right-click menu Open restored from hidden; Quit exited shell+owned daemon and removed discovery; WM_CLOSE hid with daemon alive |
| Start at login toggle | Same interactive Windows desktop or VM | Yes | **pass with residue cleanup (Round 79)** — real click checked item (checked False→True→False), wrote/removed HKCU Run Lingxi; StartupApproved Run Lingxi residue was removed manually to restore original none |
| Windows Toast visual display and AUMID | Same interactive Windows desktop or VM | Yes | **pass (Round 84)** — one-click launcher registers `ai.lingxi.desktop` Start Menu shortcut; with Do Not Disturb off, real Windows Toast banner and notification-center entry both show `Lingxi` / `Lingxi 验收通知` / `这是一条来自 Lingxi 的测试通知。`; screenshots `toast-banner-r84.png`, `dnd-off-r84.png` |
| Natural-model Overview E2E | Isolated home plus explicitly injected test key | Yes for the natural-model claim | **pass (Round 79)** — real model turn sent through dashboard composer: run-flow done, model deepseek-v4.1-flash, 2 LLM calls, 1192 ms, first token 1191 ms, tokens 162→2.7k, last sent 1 msg/2.5k chars, final reply "2"; screenshot overview-runflow-real-r79.png |
| Frozen sidecar startup, signing and updater | Separate packaging task | No under Decision B | Experimental prototype only |

**Round 84 result: every release-gated row is pass on the automation host.** Evidence includes real tray clicks/Open/Quit, Start-at-login toggle and residue cleanup, real-model Overview UI, and visible Windows Toast banner + notification-center entry with launcher-registered AUMID. Do Not Disturb must be off for banners; it was restored to its original ON state after testing. See the Round 79/84 sections below and `desktop-research/swarm/e2e/`. 

## 1. Prepare the test environment

1. Use a Windows 10 or Windows 11 physical desktop or VM. Log one user in at
   the console, keep one `explorer.exe` running, and start Lingxi from that
   user's desktop session. Do not use an SSH, WinRM, service or headless CI
   session for the live cases.
2. Record the Windows build, host or VM name, user session, desktop name,
   Explorer count, commit SHA, date and tester before testing.
3. Create every test home and WebView profile under the ignored
   `desktop-research/` tree. Never point `LINGXI_HOME` at the real
   `~/.lingxi-agent` and never read the real user's keys or state.

PowerShell session check:

```powershell
Get-Process explorer | Select-Object Id, SessionId
Get-Process -Id $PID | Select-Object Id, SessionId
```

The shell process, the daemon and Explorer must all belong to the same
interactive session. On the automation host this session check passed, but
the raw `Shell_NotifyIconW(NIM_ADD)` probe still returned `0` with `E_FAIL`.
Session number alone is not sufficient evidence of a usable notification
area.

## 2. Run the offline baseline

```bash
cargo test --locked --offline --manifest-path desktop/src-tauri/Cargo.toml
node --test desktop/tests/*.test.mjs
.venv/Scripts/python.exe -m pytest -q evals/deterministic
.venv/Scripts/python.exe -m ruff check lingxi evals scripts
```

Record the actual command results and commit SHA. These checks do not cover
the live tray, Toast or natural-model cases below.

## 3. Launch the supported runtime

PowerShell:

```powershell
$env:LINGXI_HOME = "$PWD\desktop-research\swarm\e2e\accept-home"
$env:LINGXI_REPO_ROOT = "$PWD"
$env:LINGXI_PYTHON = "$PWD\.venv\Scripts\python.exe"
$env:LINGXI_WEBVIEW_DATA_DIR = "$PWD\desktop-research\swarm\e2e\accept-webview"
cargo run --offline --manifest-path desktop/src-tauri/Cargo.toml
```

- [ ] The window opens and loads the authenticated dashboard.
- [ ] The shell starts or attaches to the local Python daemon; the daemon is
  `python -m lingxi daemon`, not a frozen sidecar binary.
- [ ] The token is absent from the visible URL, logs and screenshots. Only a
  spent one-time nonce may appear in history.
- [ ] Quitting an idle owned daemon removes `<home>\daemon.json`; quitting
  leaves a separately started daemon running.
- [ ] Quitting while a daemon owns model, tool, scheduled or gateway-delivery
  work waits for that work. There is no two-second kill; an in-flight answer is
  present after the process exits and on the next launch.
- [ ] A daemon in `draining` is not attachable. Its discovery record and
  `/api/v1/meta` say so, a newly opened window explains that it is finishing,
  and a fresh daemon starts only after the old process releases its lock.
- [ ] Closing or reloading during an active durable run resumes or replays
  the same run from the persisted events; record whether the model was a
  fake runner or a real model.

## 4. Tray, restore and Quit

Run this section only on the clean interactive desktop.

- [ ] Stderr does not contain the
  `tray icon is not registered with the system notification area yet`
  diagnostic.
- [ ] The tray icon is visible.
- [ ] A left click on the tray icon restores and focuses the window.
- [ ] Tray menu `Open Lingxi` restores and focuses the window.
- [ ] Tray menu `Quit Lingxi` exits the shell, stops an idle owned daemon and
  removes its discovery file.
- [ ] Closing the window hides it to the tray while the owned daemon and an
  active durable run keep going.
- [ ] `Ctrl+Shift+L` restores the hidden or minimized window and focuses the
  visible composer.
- [ ] Launching the exe a second time restores and focuses the existing
  window without spawning another daemon.
- [ ] When registration fails, closing the window exits cleanly instead of
  hiding with no visible tray entry. This fallback is verifiable on the
  automation host, but it does not replace the registered-tray cases.

Record the raw `Shell_NotifyIconW` result and `Shell_NotifyIconGetRect`
HRESULT when any tray case fails. On the automation host the raw probe
returned `0/E_FAIL`, so every live tray-click case stays `blocked` there.

## 5. Start at login

Use only the clean VM or desktop user for this section, and restore the
original startup state after the test.

- [ ] `Start Lingxi at login` is unchecked on a fresh profile.
- [ ] Checking it creates the per-user startup registration. Query
  `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Run"` and record
  the exact value name that appeared.
- [ ] Restarting the shell shows the item still checked and matches the
  registry state.
- [ ] Unchecking it removes the startup value.
- [ ] A forced failure logs `could not change login start` to stderr without
  crashing; do not confuse this with a successful toggle.

On the automation host this section is `blocked` with the tray menu cases
because the menu cannot be clicked.

## 6. Native notification and Windows Toast

- [ ] A hidden window receiving a terminal daemon run shows a native
  notification with fixed generic copy only; no prompt, reply, tool output or
  token appears.
- [ ] A visible window does not notify, and a cancelled run is suppressed.
- [ ] The Windows toast appears with the correct Lingxi app name and AUMID
  and remains in Notification Center. Record a screenshot and the Windows
  notification settings used.

On the automation host only component/IPC evidence exists, so this section is
`not run` for OS-level acceptance.

## 7. Natural-model Overview E2E and key injection

Only a real model call against a provider verifies the natural-model Overview
E2E. Fake runners, scripted SSE, controlled event injection and WebView
component tests do not satisfy this case; label them `fake-model` or
`component` evidence instead.

Allowed key injection for this isolated test:

1. The human tester supplies a disposable test key out of band. The
   automation must not read the user's environment, real home, credential
   files or key stores.
2. The human or CI secret store sets the key only in the environment of the
   test process:

   ```powershell
   $env:LINGXI_HOME = "$PWD\desktop-research\swarm\e2e\model-home-<date>"
   $env:LINGXI_PROVIDER = "anthropic"
   $env:LINGXI_API_KEY = "<test key supplied out of band>"
   $env:LINGXI_MODEL = "<approved model>"
   # $env:LINGXI_BASE_URL = "<optional approved endpoint>"
   ```

3. Never write the key into the repository, `.env`, logs, screenshots, URLs
   or the evidence record. Revoke the disposable key after the run.
4. Start the supported shell or source daemon from that environment, send a
   natural request through the Overview composer, and verify the live run:

   - [ ] The request reaches the real configured provider and model.
   - [ ] Overview and the run-flow card show the real route, provider/model,
     tool calls, durations and final reply.
   - [ ] Reported usage, sent-context size and timing fields match that run;
     missing values stay unknown instead of becoming invented numbers.
   - [ ] The evidence record names the provider/model, tail of the trace or
     screenshot, and explicitly states that this was a real-model run.

If no approved key or isolated injection is available, record this section
as `blocked` and keep the 1.0 claim scoped to fake-model component coverage.

The offline fake-model route uses `LINGXI_API_KEY=test` with a local
OpenAI-compatible stub at `LINGXI_BASE_URL=http://127.0.0.1:<port>`. Record
that run as `fake-model E2E`, never as natural-model E2E.

## 8. Evidence record

Save one record per acceptance run under
`desktop-research/swarm/e2e/acceptance-<date>.md` with this header:

| Field | Value |
|---|---|
| Commit SHA | |
| Date and tester | |
| Host or VM, Windows build | |
| User session, desktop, Explorer count | |
| Daemon command and isolated home | |
| Model path (real, fake-model or none) | |

| Section | Result (`pass` / `fail` / `blocked` / `not run`) | Evidence path |
|---|---|---|
| Offline baseline | | |
| Supported runtime lifecycle | | |
| Tray, restore and Quit | | |
| Start at login | | |
| Native notification and Toast | | |
| Natural-model Overview E2E | | |

Decision B is satisfied for 1.0 when every release-gated section is `pass`
or has an explicitly accepted risk recorded by the human owner. The
experimental frozen sidecar rows stay outside this release gate.


## Round 79 follow-up: AUMID shortcut Toast probe

- Created temporary Start Menu shortcut `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Lingxi.lnk` targeting the staged release exe and set `System.AppUserModel.ID=ai.lingxi.desktop` via IPropertyStore.
- Relaunched Medium staged app (stderr 0 B), invoked notification plugin: IPC resolved, but UIA matches remained 0 and quick screenshot at ~1.2s showed no Toast banner. Removed the temporary shortcut and shut down the test shell/daemon; discovery removed.
- Conclusion: AUMID shortcut alone did not make Toast visible on this host; Toast visual remains unverified/blocked (not a pass). Other Round 79 tray/autostart/Overview items remain passed.


## Round 72 follow-up: Windows notification platform receipt

- Recreated the AUMID shortcut; `Get-StartApps` confirms `Lingxi -> ai.lingxi.desktop`.
- After `plugin:notification|notify`, Windows created/updated
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\ai.lingxi.desktop\LastNotificationAddedTime=134422315746338040`,
  proving the notification reached the Windows notification platform. Visual banner and Win+N notification-center contents were still not observable in this automation desktop (UIA/screenshot no banner; Win+N foreground empty); visual Toast acceptance remains pending on a normal interactive desktop.
- Removed test shortcut; no lingxi-desktop/daemon remains; Run/StartupApproved Lingxi absent; discovery gone.


## Round 85 final regression

- Python deterministic 1893 passed / 63 skipped (1956 collected); Node 36 passed; Rust 14 passed; Ruff clean. Release-gated 1.0 acceptance completed under Decision B; future enhancements are non-gating.
