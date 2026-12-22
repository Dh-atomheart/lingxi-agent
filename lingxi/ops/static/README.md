# Dashboard frontend — the map

Plain static files served as-is by `lingxi/ops/dashboard.py` (a stdlib HTTP
server). **No build step, no framework, no bundler, no dependencies.** Edit these
files to change the UI; edit `dashboard.py` to change the server/API.

- `index.html` — the shell (six-entry collapsible sidebar, secondary route strip,
  `<main>`, chat workspace with below-composer telemetry bar, and `Ctrl+K` palette)
  + the ordered `<script>` tags.
- `embed.html` — the chat column alone, served at `/embed/chat` for a page you own to
  frame (spec 008). It loads `util`, `theme`, `ui`, `blocks`, `render`, `dock` and
  `embed.js`, which stands in for `main.js`.
- `style.css` — one flat file of rules; every value comes from the tokens in
  `design/` (see "Design system" below).
- `desktop-theme.css` — the desktop redesign's `--lx-*` extension layer, loaded
  after `style.css`: high-contrast neutral light/dark tokens, chat-first layout,
  palette, inspector and observability hero styles. The copied files in
  `design/` remain byte-frozen.
- `design/`, `fonts/` — the Lingxi Memory design system and its three fonts.
- `js/` — the app, split by concern (below).

## The files (`js/`), in load order

They are **classic scripts sharing one global scope** — a `function`/`let`/`const`
in one file is visible to all the others. Order matters only in that **`main.js`
runs the bootstrap and must load last**.

| file | what lives here |
|------|-----------------|
| `daemon-client.js` | Loaded first in `<head>`. On `lingxi daemon` the desktop opens `/?bootstrap=<one-time nonce>`; the daemon consumes the nonce and injects a token meta tag once. This file moves that token into the window's `sessionStorage` (so reloads keep working), removes the meta and the spent nonce from the visible URL, and wraps `window.fetch` to add `X-Lingxi-Token` only to same-origin `/api/` calls. A plain `lingxi dashboard` page has no such meta or stored token and is left untouched |
| `i18n.js` | the 中文界面 engine: detects the saved / browser language, exposes `langZh()` and `t()`, and runs the DOM pass for static shell copy. It never translates `.bubble`, `.r`, `.mdcode` or data-only containers (see "中文模式" below) |
| `i18n-zh.js` | the `zh` catalog for static shell text and attributes, plus `ZH_PATTERNS` for counted labels. Dynamic prose is branched at its renderer with `langZh()`, not keyed here |
| `util.js`    | `esc`, markdown renderer, core globals (`D`, `editing`), `postJSON`, `reveal`, `stampSlots` |
| `theme.js`   | the system / light / dark toggle (`cycleTheme`), stored as `lingxi-theme` like the Memory console |
| `memory.js`  | inline Memory / SOUL / skill editing actions |
| `models.js`  | `applyModel` (the one `/api/settings` writer), model picker / catalog / pins |
| `blocks.js`  | a research report's five fenced blocks (`lingxi-metrics`, `-chart`, `-compare`, `-timeline`, `-sources`) drawn as UI, with no label of their own (the report's heading names them) and a Copy for the raw JSON; `renderMarkdown` calls `reportBlock`, and anything it cannot read stays a code block. The bodies are model output: everything through `esc`, links only to http(s) |
| `render.js`  | formatters + chat card renderers (`stagesRow`/`teleFooter`, the turn receipt `receiptBlock`/`toggleReceipt`) + chatlog + streaming + `sendChat` |
| `runs.js`    | Daemon mode only: idempotent `POST /api/v1/runs`, read persisted events by cursor (`runConsume`), cancel request, and `resumeDaemonRun()` to restore/replay an in-flight or just-finished run after reload. Keeps the legacy SSE path for the plain browser dashboard |
| `runflow.js` | Live run flow state and card: `RUNFLOW` carries `stage`, `run_id`, `inFlight`, real `trimmed` records and per-call context layers; handles live-only `llm_start`/`tool_start` as well as completed events, with late events ignored after `done`. Overview's card shows Gateway → LLM ⇄ Tools → Provider/model, call counts, reply stream and provider-reported input-token sparkline (unknown counts never become zero; no guessed window %). `runFlowRefresh` coalesces DOM patches by rAF and notifies the chat Inspector and observability hero |
| `contextviz.js` | Observability hero: a four-node Live Routing Flow whose CSS connectors sit in the measured gaps between node boxes and pulse only while live, Context Breakdown as a proportional treemap or 50×8 (400-cell) grid with `Estimated · chars` / `Counted · tok` badges, and a Context Trend that breaks at missing points and only labels real trim records. Refreshes by state signature so streaming tokens do not rebuild the cards; the chosen view mode is stored in `localStorage` |
| `diagram.js` | `archSVG` (interactive live data-driven architecture diagram) **and** its live animation (`STAGE`/`hot`/`pollEvents`/`archPreviewPulse`) |
| `graph.js`   | graph workflows: data-driven topology chart (`graphSVG` from `d.graph.workflows`), the Overview panel (`graphPanel`), and `animateGraphStage` for `graph_*`/`route` events |
| `views.js`   | subtab/db helpers, SQL console, Memory/Tools sub-views, the `VIEWS` router object |
| `observe.js` | the Observability page (spec 012): the contextviz hero at the top, then four cards that match and open its four tabs, Turns (a waterfall per turn: a story line, failures, then one grid on one time axis with a closed row per loop; LLM rows show real `ttft_ms` when reported; `obsTurnBadges` is the slot for a turn's badges), Tools (by source; treg endpoints first, then the actions around them), Memory, Spend; and the Evals page (`#evals`). Both read `GET /api/observability` through `loadObservability`; `#ops` still opens Observability and `#observability/evals` lands on Evals |
| `compare.js` | the Model arena (`Arena` tab; internals keep the `compare` name) — race one message through several models at once |
| `memorychoice.js` | the first-run Lingxi Memory question on Overview (spec 020): `memoryChoiceCard` and `chooseMemory`, which posts `{memory_mode}` to `/api/settings` once. Its own file because `setup.js` never posts |
| `settings-modal.js` | two-column secondary Settings modal (General theme/language/display, Models & Providers, Behaviour & Workflows, Environment & Data) opened over any view |
| `dock.js`    | chat sessions/history (`loadThreadInto`), model chip, stats toggle, the embedded chat's "..." menu |
| `palette.js` | `Ctrl+K` / `Cmd+K` command palette (filter, arrow loop, Enter, Esc, focus restore), grouped secondary navigation, below-composer 3-item clickable telemetry bar with upward popovers, and the chat-mode empty-state starter cards |
| `main.js`    | `render`/`refresh` loop, chat-first default (`#chat` / `body.mode-chat`), legacy view routing and subnav, resizers, voice, and the bootstrap (**loads last**) |
| `embed.js`   | `embed.html`'s bootstrap instead of `main.js`: the header's state from `/api/session?action=state`, the `postMessage` to the page that framed it, and the three messages it accepts back (`new-chat`; `theme`, applied but never stored; `ask`, a prompt id mapped to the frame's own fixed sentence, never free text) (**loads last there**) |

Data flows one way: `refresh()` (main.js) fetches `/api/data` into the global
`D`. The default `#chat` (or an empty hash) runs in chat-first mode: the dock
is the centered workspace. Every other hash keeps its existing route and
writes `VIEWS[hash](D)` into `#view`,
with the primary rail selection and `.lx-subnav` strip grouped around it.
Every mutation (`applyModel`, `pinModel`, `saveFact`, …) calls `refresh()`
when it's done.

## 中文模式 (Chinese mode)

The UI ships English source strings plus a complete Simplified Chinese mode.
The language is a client choice (`localStorage["lingxi-lang"]`, defaulting to
the browser language; an explicit `LINGXI_LANG` on the server wins on first
load). Switching language in **设置中心 → 通用 → 界面语言** stores the choice
and reloads so every page and the shell attributes are rebuilt consistently.

- **Dynamic prose is branched where it renders.** Any sentence with a number,
  plural, interpolation, or inline markup uses
  `const zh = (typeof langZh === "function" && langZh());` and a whole Chinese
  branch. The DOM catalog is only for static shell text/attributes and simple
  counted shapes (`ZH_PATTERNS`). Do not build half-Chinese/half-English
  sentences from catalog fragments.
- **Data is never translated.** Chat messages, tool output, session titles,
  workspace names, memory contents and model ids are skipped by the DOM pass
  (data-only classes in `i18n.js` plus `.bubble` / `.r` / `.mdcode`) and must
  stay untouched. UI chrome around those areas (copy buttons, receipts,
  report headers) is localized at its renderer.
- **What stays English on purpose:** brand/product/model/provider names,
  tool names, env vars, file paths/filenames, SQL/table identifiers, URLs,
  keyboard shortcuts, common acronyms (MCP, API, SQLite, FTS5, JSON), units
  such as `Token`, third-party MCP server descriptions (shown explicitly as
  `MCP 原始说明（英文）`), and evaluation fixture text in the Arena/Judgment
  pages (the UI around it is Chinese).
- **Backend copy follows the browser too.** Because the language switch is
  client-side, setup and memory-choice payloads carry both languages
  (`key_locations_zh` / `key_locations_en`, `memory_choice.what_zh` /
  `what_en`) and the frontend picks. The desktop tray menu follows
  `LINGXI_LANG` or the OS UI language in `desktop/src-tauri/src/lib.rs`.
- **Adding a string:** localize the renderer for dynamic text; add a catalog
  entry only for static `index.html`/`embed.html` text or an attribute. Run
  `node --test desktop/tests/i18n.test.mjs` and
  `python -m pytest -q evals/deterministic/test_i18n_zh.py`.

## Rules that bite (read before editing)

- **Inline handlers need global names.** Buttons use `onclick="fn()"` in the
  HTML strings the JS generates. `fn` must stay a top-level name in some `js/`
  file. Rename/move a handler and forget its call sites → the button silently
  breaks. `test_static_assets.py` guards this.
- **Keep `archSVG` node/edge ids in sync with `STAGE`.** `archSVG` emits
  `data-node="…"`/`data-edge="…"` ids that the `STAGE` map (same file) drives the
  live animation from. If you ever change a node/edge id, change it in both
  places (`test_observability.py` verifies all nodes and edges stay wired).
- **The graph chart is data-driven — never hand-edit a topology.** `graphSVG`
  renders `Graph.describe()` served in `/api/data`, so the picture is provably
  what the engine runs (`test_graph_topology_payload.py` pins it). To change the
  chart's shape, change the workflow in `lingxi/graph/workflows/`. Graph ids are
  namespaced `g-<node>` / `g-<src>-<dst>` so they can never collide with archSVG's.
- **No build step / no framework / no new dependencies.** If you reach for one,
  stop — the whole point is that this reads and runs with nothing installed.
- **No emojis in UI** (project rule). Known pre-existing exception: the `★`/`☆`
  pin stars in `models.js` (typographic dingbats, not colour emoji) — left as-is.

## Design system

How the dashboard looks, the token rules and the `js/ui.js` primitives are in
[docs/context/design-system.md](../../../docs/context/design-system.md). Read it
before changing how anything looks. The desktop redesign's `--lx-*` values live
in `desktop-theme.css`; `design/tokens.css` and `design/controls.css` stay
byte-identical to their recorded hashes.

## Verifying a change

Run the Node tests for the classic-script pieces (`node --test
desktop/tests/*.test.mjs`), then verify in the browser preview:
`make dashboard` (or the preview tool) → hard-reload `localhost:7777` → click the
six primary tabs and their secondary routes, open `Ctrl+K` and `Ctrl+I`, send a
turn and open Observability → check the console shows **zero errors** in both
light and dark themes. The Python side (`dashboard.py` endpoints,
`_thread_history`, pins, session resume, and the static asset/design guards) is
covered by `evals/deterministic/`.

**A running server does not pick up Python changes.** Static files here (`.js`,
`.css`, `index.html`) are read from disk on every request, so a hard-reload shows
them. But `dashboard.py` and everything it imports are held in memory — after
pulling or editing backend code, **restart `make dashboard`**, or the page renders
new markup against stale data (e.g. a new Settings panel that shows nothing because
the old route isn't sending its fields).
