# LX Desktop Template — Components

This guide documents the markup, classes, state, and behaviour of the reusable components in [shell.template.html](shell.template.html) and [tokens.template.css](tokens.template.css). The shell is the runnable reference; snippets here are excerpts you can lift into another page.

Every number, message, run, and status in these examples is sample data. Replace it using [AGENT_GUIDE.md](AGENT_GUIDE.md).

## 1. Root state and layout

The root element carries four data attributes:

| Attribute | Values | Meaning |
|---|---|---|
| `data-theme` | `system`, `light`, `dark` | `system` follows `prefers-color-scheme` |
| `data-rail` | `expanded`, `collapsed` | Desktop rail width (`224px` or `58px`) |
| `data-inspector` | `open`, `closed` | Inspector visibility; persisted |
| `data-mobile-rail` | `open`, `closed` | Ephemeral mobile drawer state; never persisted |

Storage keys used by the shell:

- `lx.template.theme`: `system`, `light`, or `dark`
- `lx.template.rail`: `expanded` or `collapsed`
- `lx.template.inspector`: `open` or `closed`

Storage access is wrapped in `try`/`catch`. When storage is blocked, the controls still work for the current page load. Replace the three key names if the template shares an origin with another app.

```html
<div class="lx-app" id="app">
  <nav class="lx-rail" id="rail" aria-label="Primary navigation">...</nav>
  <div class="lx-scrim lx-mobile-scrim" id="mobile-scrim" aria-hidden="true"></div>

  <main class="lx-main" id="main-content" tabindex="-1">
    <section class="lx-view" data-view-panel="chat" aria-labelledby="chat-title">...</section>
    <section class="lx-view" data-view-panel="observability" aria-labelledby="obs-title" hidden>...</section>
    <section class="lx-view" data-view-panel="generic" aria-labelledby="generic-title" hidden>...</section>
  </main>

  <aside class="lx-inspector" id="inspector" aria-label="Run inspector">...</aside>
  <button type="button" class="lx-inspector-reopen js-inspector-toggle" id="inspector-reopen"
          aria-controls="inspector" aria-expanded="false">...</button>
  <div class="lx-scrim lx-inspector-scrim" id="inspector-scrim" aria-hidden="true"></div>
</div>
```

`data-view-panel="generic"` is one panel reused for Evals, Memory, Tools, and Settings. Its title, copy, and empty state are filled from `GENERIC_VIEWS` in the shell script. The primary nav buttons carry `data-view`; links that switch views from inside content carry `data-goto`.

The shell initializes theme, rail, and inspector in a head script before the stylesheet paints. The main script then reads the same root attributes, so the first paint and the interactive state cannot disagree. Keep this pattern when adapting the template to a server-rendered page.

## 2. Navigation rail

```html
<nav class="lx-rail" id="rail" aria-label="Primary navigation">
  <div class="lx-rail-head">
    <a class="lx-brand" href="#main-content" data-goto="chat" aria-label="Lattice home">
      <span class="lx-brand-mark" aria-hidden="true">
        <svg class="lx-icon" aria-hidden="true"><use href="#i-brand"></use></svg>
      </span>
      <span class="lx-brand-name">Lattice</span>
    </a>
    <button type="button" class="lx-icon-btn lx-rail-toggle" id="rail-toggle"
            aria-controls="rail" aria-expanded="true" aria-label="Collapse sidebar">
      <svg class="lx-icon" data-rail-icon="collapse" aria-hidden="true"><use href="#i-chevron-left"></use></svg>
      <svg class="lx-icon" data-rail-icon="expand" aria-hidden="true" hidden><use href="#i-chevron-right"></use></svg>
    </button>
  </div>

  <button type="button" class="lx-cmd-trigger" id="palette-trigger"
          aria-haspopup="dialog" aria-controls="palette" aria-keyshortcuts="Control+K Meta+K">
    <span class="lx-cmd-trigger-label">
      <svg class="lx-icon lx-icon--sm" aria-hidden="true"><use href="#i-search"></use></svg>
      <span class="lx-cmd-trigger-text">Search or jump</span>
    </span>
    <kbd class="lx-kbd" data-shortcut="palette">Ctrl+K</kbd>
  </button>

  <div class="lx-nav">
    <button type="button" class="lx-nav-item is-active" data-view="chat" aria-current="page">
      <svg class="lx-icon" aria-hidden="true"><use href="#i-chat"></use></svg>
      <span class="lx-nav-label">Chat</span>
    </button>
    <!-- Observability, Evals, Memory, Tools, Settings follow -->
  </div>

  <div class="lx-rail-spacer"></div>
  <div class="lx-rail-foot">
    <button type="button" class="lx-theme-toggle" id="theme-toggle">
      <span class="lx-theme-icon" aria-hidden="true">
        <svg class="lx-icon" data-theme-icon="system" aria-hidden="true"><use href="#i-monitor"></use></svg>
        <svg class="lx-icon" data-theme-icon="light" aria-hidden="true"><use href="#i-sun"></use></svg>
        <svg class="lx-icon" data-theme-icon="dark" aria-hidden="true"><use href="#i-moon"></use></svg>
      </span>
      <span class="lx-theme-text">
        <span class="lx-theme-caption">Theme</span>
        <span class="lx-theme-value" id="theme-label">System</span>
      </span>
    </button>
  </div>
</nav>
```

| Class or hook | Use |
|---|---|
| `.lx-rail`, `.lx-rail-head`, `.lx-nav`, `.lx-nav-item`, `.lx-rail-foot` | Rail structure. `.is-active` plus `aria-current="page"` marks the current view. |
| `.lx-rail-toggle` | Collapses the desktop rail to `58px`; on mobile it closes the open drawer. Icons switch through `data-rail-icon="collapse|expand"`. |
| `.lx-brand`, `.lx-brand-mark`, `.lx-brand-name` | Brand placeholder. Replace "Lattice" and the sprite symbol in your product. |
| `.lx-cmd-trigger`, `.lx-cmd-trigger-label`, `.lx-cmd-trigger-text` | Palette trigger. The text and keycap hide when the desktop rail is collapsed. |
| `.lx-theme-toggle`, `.lx-theme-icon`, `.lx-theme-text` | Cycles `system → light → dark`. Only the icon matching `data-theme` displays. |
| `[data-shortcut="palette|inspector"]` | Filled at runtime with `Ctrl+K` / `Ctrl+I` or `Cmd+K` / `Cmd+I` on Apple platforms. |

Collapsed rail rules apply only above `760px`. On mobile the same `.lx-rail` becomes a `224px` off-canvas drawer with labels visible. The shell sets `inert` on a closed mobile rail, moves focus to the active item on open, returns focus to the menu button on `Esc`, and focuses the main landmark after navigating from the drawer. The top-bar copy of the menu button uses `.lx-icon-btn.lx-mobile-menu.js-mobile-menu`.

`data-goto` actions switch views from anywhere. The shell prevents the anchor jump, closes a compact inspector overlay if needed, and moves focus to the main landmark when the action came from outside the rail. For real routing, replace `setView()` with your router call and keep the same focus policy.

## 3. Command palette

The palette uses the native `<dialog>` element. The backdrop and modal layer come from `showModal()`. The script adds filtering, selection, `Tab` cycling, and focus restoration around that platform behaviour.

```html
<dialog class="lx-palette" id="palette" aria-labelledby="palette-title" aria-modal="true">
  <h2 class="lx-visually-hidden" id="palette-title">Command palette</h2>
  <div class="lx-palette-input-row">
    <svg class="lx-icon" aria-hidden="true"><use href="#i-search"></use></svg>
    <label class="lx-visually-hidden" for="palette-input">Search commands and views</label>
    <input class="lx-palette-input" id="palette-input" type="text" role="combobox"
           aria-expanded="false" aria-haspopup="listbox" aria-controls="palette-list"
           aria-autocomplete="list"
           placeholder="Search commands or views" autocomplete="off" spellcheck="false">
    <kbd class="lx-kbd">Esc</kbd>
  </div>
  <div class="lx-palette-list" id="palette-list" role="listbox" aria-label="Commands and views"></div>
  <div class="lx-palette-foot" aria-hidden="true">
    <span><kbd class="lx-kbd">↑</kbd><kbd class="lx-kbd">↓</kbd> Navigate</span>
    <span><kbd class="lx-kbd">Enter</kbd> Run</span>
    <span><kbd class="lx-kbd">Esc</kbd> Close</span>
  </div>
</dialog>
```

### Option markup and command model

The list markup is generated. Each option has `role="option"`, a stable `id`, `data-index`, `aria-selected`, and left to right text for its label, optional hint or shortcut keycap, and state.

```html
<div class="lx-palette-group" role="presentation">Actions</div>
<div class="lx-palette-item is-active" id="palette-option-0" role="option"
     aria-selected="true" data-index="0">
  <svg class="lx-palette-item-icon" aria-hidden="true"><use href="#i-panel-right"></use></svg>
  <span class="lx-palette-item-label">Toggle inspector</span>
  <kbd class="lx-kbd">Ctrl+I</kbd>
</div>
```

Each command is a plain object:

```js
{
  group: "Actions",
  icon: "panel-right",                  // local sprite symbol: #i-panel-right
  label: "Toggle inspector",
  hint: "Show or hide the right panel", // right-side hint when there is no shortcut
  keywords: "panel details run telemetry inspector right",
  shortcut: "inspector",                // optional; rendered as Ctrl+I or Cmd+I
  run: toggleInspectorWithFocusCare,
  afterFocus: optionalFocusFunction    // optional; runs after focus is restored
}
```

`buildCommands()` returns four Actions (inspector, sidebar, theme, new chat) and six Go to destinations. `filterCommands(query)` lowercases the query, splits on whitespace, and requires every token to appear in the command's group, label, hint, keywords, or current theme. Add recent threads or model switching only when those objects come from real application state; do not ship fake groups.

| Class | Use |
|---|---|
| `.lx-palette` | Dialog panel: `min(620px, calc(100vw - 32px))`, radius `10px`, strong border, `lg` shadow. |
| `.lx-palette-input-row`, `.lx-palette-input` | Search header. The focused row draws a 2px accent underline. |
| `.lx-palette-list` | Scrollable list with `position: relative` for scroll-into-view calculations. |
| `.lx-palette-group` | Small uppercase group heading; not an option. |
| `.lx-palette-item`, `.is-active` | Selectable row. The active row uses `bg-active` plus a 2px inset accent bar. |
| `.lx-palette-item-icon`, `.lx-palette-item-label`, `.lx-palette-item-hint` | Generated option contents. |
| `.lx-palette-empty`, `.lx-palette-empty-title`, `.lx-palette-empty-note` | No-result message. The query is inserted with `textContent`. |
| `.lx-palette-foot` | Key legend. Hidden from assistive tech because the combobox exposes the state. |

### Keyboard and focus contract

| Event | Result |
|---|---|
| `Ctrl+K` / `Cmd+K` | Opens the palette, or closes it if already open. |
| Typing in the input | Rebuilds results and selects index `0`. |
| `ArrowDown` / `ArrowUp` | Moves selection with wrap-around; updates `aria-activedescendant` and scrolls only the list. |
| `Enter` | Runs the active command. A no-result state makes `Enter` a no-op. |
| `Esc` | Closes the palette. A native `cancel` event is also intercepted. |
| `Tab` / `Shift+Tab` | The dialog's `keydown` handler cycles focus among its focusable controls. In this shell the search input is the only focusable control, so focus stays there. |
| Backdrop click | Closes when the click point is outside the dialog rectangle. |
| Pointer move on an option | Makes that option active without scrolling. |
| Option click | Runs that option immediately. |
| `Ctrl+I` / `Cmd+I` while palette is open | Ignored; the modal keeps focus. |

`openPalette()` stores `document.activeElement`, closes the mobile drawer if needed, resets the query, calls `showModal()`, renders commands, and focuses the input. `esc` closes and restores focus. When a command runs, the code closes without restoring, runs the command, restores focus to the stored target when it is still connected, not inert, and visible, and otherwise focuses `#main-content`. Only then does it call `afterFocus` (for example, "New chat" focuses the composer). If you replace commands with route changes, keep this order so a hidden trigger never swallows focus.

No-result state uses `<div class="lx-palette-empty" role="presentation">` inside the listbox and clears `aria-activedescendant`. Do not inject the query through `innerHTML`.

## 4. Inspector

```html
<aside class="lx-inspector" id="inspector" aria-label="Run inspector">
  <div class="lx-inspector-inner">
    <header class="lx-inspector-head">
      <div class="lx-inspector-heading">
        <span class="lx-inspector-kicker">Sample run · run_demo_07</span>
        <h2 class="lx-inspector-title">Inspector</h2>
      </div>
      <button type="button" class="lx-icon-btn js-inspector-toggle" aria-controls="inspector"
              aria-expanded="true" aria-label="Collapse inspector" title="Collapse inspector">
        <svg class="lx-icon" aria-hidden="true"><use href="#i-x"></use></svg>
      </button>
    </header>

    <div class="lx-inspector-scroll">
      <section class="lx-insp-section" aria-labelledby="insp-state-title">
        <div class="lx-insp-section-head">
          <h3 class="lx-insp-label" id="insp-state-title">Run state</h3>
          <span class="lx-badge">Sample</span>
        </div>
        <div class="lx-insp-status"><span class="lx-status-dot" aria-hidden="true"></span>Sample replay</div>
        <p class="lx-insp-note">Stage 2 of 4 · Loop. The event log behind this state is a fixture.</p>

        <ol class="lx-mini-flow" aria-label="Sample request path">
          <li class="lx-mini-node is-done"><span class="lx-mini-dot" aria-hidden="true"></span>
            <span class="lx-mini-copy"><span class="lx-mini-title">Gateway</span><span class="lx-mini-meta">Session accepted</span></span>
          </li>
          <li class="lx-mini-node is-active" aria-current="step"><span class="lx-mini-dot" aria-hidden="true"></span>
            <span class="lx-mini-copy"><span class="lx-mini-title">Loop</span><span class="lx-mini-meta">LLM #2 ⇄ Tools</span></span>
          </li>
          <!-- Memory gate, Provider / Model -->
        </ol>
      </section>

      <section class="lx-insp-section" aria-labelledby="insp-context-title">
        <div class="lx-insp-section-head">
          <h3 class="lx-insp-label" id="insp-context-title">Context</h3>
          <span class="lx-badge lx-badge-data" data-context-badge>Estimated · chars</span>
        </div>
        <div class="lx-insp-context-top">
          <span class="lx-insp-big"><span data-context-total>15,840</span><span class="lx-insp-big-unit">chars</span></span>
        </div>
        <div class="lx-stackbar" id="inspector-stackbar" role="img" aria-label="Sample context by layer"></div>
        <p class="lx-insp-note">Window limit not reported. No percentage is inferred from a character estimate.</p>
      </section>
      <!-- Session key-values and recent tools follow -->
    </div>
  </div>
</aside>
```

| Class or hook | Use |
|---|---|
| `.lx-inspector`, `.lx-inspector-inner` | The outer element participates in the grid; the inner keeps its `320px` width while the track collapses. |
| `.lx-inspector-head`, `.lx-inspector-kicker`, `.lx-inspector-title` | Header and provenance kicker. Replace the kicker with real run identity. |
| `.lx-inspector-scroll`, `.lx-insp-section`, `.lx-insp-section-head`, `.lx-insp-label` | Scroll area and labelled sections. |
| `.lx-mini-flow`, `.lx-mini-node`, `.is-done`, `.is-active` | Vertical flow summary. Connector lines are CSS pseudo-elements. `aria-current="step"` marks the active node. |
| `.lx-insp-status`, `.lx-status-dot` | Run state line. Use the accent dot only for an active state. `Sample replay`, `Idle`, `Error`, or a real `Live` state are different pieces of data. |
| `.lx-insp-context-top`, `.lx-insp-big`, `.lx-insp-big-unit` | Large tabular value plus unit. |
| `.lx-stackbar`, `.lx-stackbar-seg` | Proportional layer bar. Segments carry `data-layer`; `flex-grow` is the layer value. It conveys share of the estimated total, not share of a window. |
| `.lx-kv-list`, `.lx-kv` | Key/value rows. |
| `.lx-tool-list`, `.lx-tool-row`, `.lx-tool-row-name`, `.lx-tool-row-time` | Recent tool list with tabular timing. |
| `.js-inspector-toggle` | Every control that opens or closes the inspector, including the compact reopen pill. The script keeps `aria-expanded` in sync. |
| `#inspector-reopen`, `#inspector-scrim` | Floating reopen control and compact overlay scrim. |
| `.js-inspector-toggle` inside the aside | The close button. Closing from inside moves focus to a visible external trigger. |

State behaviour lives in `setInspector(open, persist)`, `toggleInspectorWithFocusCare()`, and `closeInspectorFromOverlay()`. At rest, a closed inspector has the `inert` property and `aria-hidden="true"`; on desktop its grid track is `0px`, and `visibility: hidden` removes it after the `200ms` collapse. At `<=1180px` it becomes a fixed right overlay with `.lx-inspector-scrim`; starting without a stored preference, it is closed. `Ctrl+I` opens it from any view, including while the composer has focus, without moving focus into the panel. A mobile rail closes when the inspector opens.

When replacing the sample state, map real lifecycle values as follows: use `Live` only for an active stream with a real run ID, `Idle` only for an explicit idle state, `Error` only for a reported failure, and a sample/replay label only while fixtures remain. Pause any future continuous motion when the inspector is hidden or the page is hidden.

## 5. Routing flow

```html
<div class="lx-flow" data-active-hop="0">
  <div class="lx-flow-track">
    <svg class="lx-flow-links" aria-hidden="true" focusable="false"></svg>

    <article class="lx-flow-node" data-stage="gateway">
      <div class="lx-flow-node-top"><span class="lx-flow-step">01</span></div>
      <h3 class="lx-flow-node-title">Gateway</h3>
      <p class="lx-flow-node-meta">Session accepted</p>
      <p class="lx-flow-node-tail">Fixture request</p>
    </article>

    <article class="lx-flow-node is-active" data-stage="loop">
      <div class="lx-flow-node-top"><span class="lx-flow-step">02</span></div>
      <h3 class="lx-flow-node-title">Loop</h3>
      <p class="lx-flow-node-meta">LLM #2 <span aria-hidden="true">⇄</span> Tools</p>
      <p class="lx-flow-node-tail">2 tool calls</p>
    </article>

    <article class="lx-flow-node" data-stage="memory">...</article>
    <article class="lx-flow-node" data-stage="provider">...</article>
  </div>
</div>
```

The four nodes are Gateway, Loop (`LLM #n ⇄ Tools`), Memory gate, and Provider / Model. `drawFlowLinks()` measures each node relative to `.lx-flow-track`, then emits three `<path>` elements with cubic Bézier commands. Horizontal neighbours use right-to-left control points; when the grid wraps, the connector uses bottom-to-top control points. The node order never changes when the grid reflows.

| Hook | Use |
|---|---|
| `.lx-flow`, `[data-active-hop]` | `data-active-hop="0"` marks the first hop as active; `-1` or a large number leaves every hop neutral. Keep the `.is-active` node in sync in your data layer. |
| `.lx-flow-track`, `.lx-flow-node` | CSS grid of four nodes, `32px` gaps. Two columns at `<=900px`; one column at `<=560px`. |
| `.lx-flow-links`, `.lx-flow-link`, `.is-active` | Presentational SVG layer. Only the active hop gets the dashed accent stroke and flow animation. |
| `.lx-flow-step`, `.lx-flow-node-title`, `.lx-flow-node-meta`, `.lx-flow-node-tail` | Step number, stage name, operative detail, and short meta. |

`ResizeObserver` schedules a single animation frame that redraws the connectors whenever the track changes size and the Observability view is visible. Rendering and refresh are skipped while the view is hidden or `document.hidden` is true. `body.lx-page-hidden` pauses the stroke animation. Under `prefers-reduced-motion: reduce`, the dashed animation is removed and the active connector becomes a solid accent line.

Copy the card status from actual state. The sample uses the pill `Sample replay` and the subtitle `Sample run run_demo_07`. A real integration may show `Live · run_123` only while events are streaming, or `Idle` when the runtime reports no active run. A node's `.is-active` border and the active connector must describe the same hop at the same moment.

## 6. Context treemap and 400-cell grid

```html
<section class="lx-card" id="obs-context" aria-labelledby="obs-context-title">
  <div class="lx-card-head">
    <div class="lx-card-heading">
      <h2 class="lx-card-title" id="obs-context-title">Context breakdown
        <span class="lx-badge lx-badge-data" data-context-badge>Estimated · chars</span>
      </h2>
      <p class="lx-card-sub">Pre-call estimate for the latest sample request.</p>
    </div>
    <div class="lx-card-tools">
      <div class="lx-segmented" role="group" aria-label="Context display">
        <button type="button" class="lx-segmented-btn" data-context-view="tiles" aria-pressed="true">Tiles</button>
        <button type="button" class="lx-segmented-btn" data-context-view="cells" aria-pressed="false">400-cell</button>
      </div>
    </div>
  </div>

  <div class="lx-visual-frame">
    <div class="lx-visual-stage" id="context-stage" role="img" aria-label="Context display"></div>
  </div>
  <div class="lx-legend" id="context-legend" aria-label="Context layers"></div>
  <p class="lx-card-foot">Total <strong><span data-context-total>15,840</span> chars</strong>, estimated before the call.
    No window limit is present in this sample, so no percentage is shown.</p>
</section>
```

Data shape consumed by the shell:

```js
const context = {
  accounting: "estimated",   // "counted" renders Counted · tok
  unit: "chars",             // use "tok" for counted provider values
  layers: [
    { id: "system", label: "System", value: 5920 },
    { id: "tools", label: "Tools", value: 3180 },
    { id: "memory", label: "Memory", value: 1540 },
    { id: "results", label: "Results", value: 2760 },
    { id: "chat", label: "Chat", value: 2440 }
  ]
};
```

- **Accounting badge.** `accountingLabel("estimated")` returns `Estimated · chars`; `accountingLabel("counted")` returns `Counted · tok`. Unknown accounting returns `Accounting not reported`. The same badge text is written to both the Observability card and the Inspector through `[data-context-badge]`.
- **Tiles mode.** `squarifyLayers(layers, width, height)` scales positive values to the stage area and uses the squarified layout: sort by area, grow a row while the worst aspect ratio improves, place the row along the shortest free side. Output is absolutely positioned `.lx-tile` elements inside `.lx-visual-stage`. Each tile gets `data-layer`; the inset is `1px` per side, producing `2px` gutters. Tiles smaller than `100px` wide or `64px` tall get `.is-compact`, which keeps the label and hides the numeric value visually; the full value remains in `title`, the legend, and the stage's `aria-label`.
- **400-cell mode.** `allocateCells(layers, 400)` uses the largest-remainder method so the cells always total exactly `400`: sample allocation is system `149`, tools `80`, memory `39`, results `70`, chat `62`. The CSS grid is `50 × 8` with `2px` gaps. Cell mode is assigned `aria-hidden="true"` because the parent stage carries a summary label listing the cell counts. The 400 cells are a coarse visual, not a token count or percentage.
- **Legend.** `renderContextLegend()` creates one `.lx-legend-item` per layer with a `.lx-swatch` plus `formatNumber(value) + unit`. The legend is identical in both modes. Layer fills come from `[data-layer="system|tools|memory|results|chat"]` → `--lx-layer-fill` → `--lx-chart-1..5`.
- **No fabricated window percentage.** The footnote states that no window limit is present. Even with a known total, the card shows absolute characters or tokens, not a usage percentage. Add a percentage only when the data contains a real limit and real usage; label its accounting and show the limit.
- **Accessibility.** `#context-stage` has `role="img"` and a generated `aria-label` containing the accounting label and every layer's value (Tiles) or whole-cell count (400-cell). The toggle buttons use `aria-pressed`. Both controls are keyboard reachable via native tab order and the global focus outline.
- **Resize.** `renderContextVisual()` reads `clientWidth` and `clientHeight`; `ResizeObserver` reschedules it. The stage is `240px` tall on desktop and `220px` at `<=560px`.

Use `.is-cells` on `#context-stage` for cell mode's horizontal scroll containment on very narrow screens. The shell sets that class in `renderContextVisual()` and updates `aria-pressed` through `updateContextToggleUi()`.

## 7. Context trend

```html
<section class="lx-card" id="obs-trend" aria-labelledby="obs-trend-title">
  <div class="lx-card-head">
    <div class="lx-card-heading">
      <h2 class="lx-card-title" id="obs-trend-title">Context trend
        <span class="lx-badge lx-badge-data" data-trend-badge>Counted · tok</span>
      </h2>
      <p class="lx-card-sub">Sample per-request readings in counted tokens, separate from the estimated characters at left.</p>
    </div>
  </div>

  <div class="lx-trend-stage" id="trend-stage" role="img" aria-label="Context trend"></div>
  <div class="lx-trend-key" aria-hidden="true">
    <span class="lx-trend-key-item"><span class="lx-key-line"></span>Sample reading</span>
    <span class="lx-trend-key-item"><span class="lx-key-point"></span>Reported point</span>
    <span class="lx-trend-key-item"><span class="lx-key-gap"></span>Missing reading (null) · line breaks</span>
  </div>
  <p class="lx-trend-note" id="trend-gap-note"></p>
  <p class="lx-trend-trim" id="trend-trim-note" hidden></p>
</section>
```

Data shape consumed by the shell:

```js
const trend = {
  accounting: "counted",      // renders Counted · tok
  unit: "tok",
  points: [
    { label: "R1", value: 1840 },
    { label: "R2", value: 2110 },
    { label: "R3", value: null },  // missing: breaks the line
    { label: "R4", value: 2740 },
    { label: "R5", value: 2520 },
    { label: "R6", value: null },  // missing: breaks the line
    { label: "R7", value: 2810 }
  ],
  trimmed: { chars: 640, reason: "history_window" } // omit or set null when no explicit trim record exists
};
```

`renderTrend()` draws an inline SVG in `#trend-stage`:

| SVG class / part | Role |
|---|---|
| `.lx-trend-svg` | Presentational SVG (`aria-hidden="true"`); the stage is the `role="img"` with the generated label. |
| `.lx-trend-grid`, `.lx-trend-axis-text` | Horizontal grid lines and tabular y-axis tick labels. The numeric domain comes only from known readings with 12% padding and a nice step. |
| `.lx-trend-gap` | One dashed vertical guide per missing reading, drawn behind the data. It has no value coordinate. |
| `.lx-trend-x-label` | Request labels (`R1` … `R7`). |
| `.lx-trend-line` | One polyline per contiguous run of two or more known points. Missing points flush the run. A lone known point gets only a circle. |
| `.lx-trend-point` | Ring marker for each known point, with a `<title>` such as `R1: 1,840 tok`. |

`renderTrendCopy()` builds the visible gap sentence and the trim note. For the sample it writes `No reading at R3 and R6. The line breaks across null; nothing is plotted as zero.` and, only because `trimmed` exists, `Sample trim record: -640 chars trimmed (history_window)` inside a `.lx-code-inline` code span. Remove the `Sample ` prefix when the data is real.

Typical test assertions for this component:

- Two `null` points at indices 2 and 5 split the seven readings into three known runs: `R1–R2`, `R4–R5`, and the lone `R7`. The sample therefore draws two polylines and five point markers.
- Exactly five circles exist; no circle shares an x-coordinate with a gap guide.
- The stage's aria label names the known values and says missing points are gaps, not zero.
- The `Counted · tok` badge and the `Estimated · chars` badge are never merged into a single mixed-unit total.

## 8. Recent turns table

```html
<section class="lx-card lx-card--turns" id="obs-turns" aria-labelledby="obs-turns-title">
  <div class="lx-card-head">
    <div class="lx-card-heading">
      <h2 class="lx-card-title" id="obs-turns-title">Recent turns</h2>
      <p class="lx-card-sub">Missing values are labelled, never replaced with zero.</p>
    </div>
    <span class="lx-badge">Sample rows</span>
  </div>
  <div class="lx-table-wrap">
    <table class="lx-table">
      <caption class="lx-visually-hidden">Recent sample turns with duration, time to first token, context size, and tool count.</caption>
      <thead><tr><th scope="col">Turn</th><th scope="col">Outcome</th><th scope="col">Duration</th><th scope="col">TTFT</th><th scope="col">Context</th><th scope="col">Tools</th></tr></thead>
      <tbody id="turns-body"></tbody>
    </table>
  </div>
</section>
```

`renderTurns()` creates one row per `turns` fixture. Turn ID and title use `.lx-turn-cell`; outcome uses `.lx-outcome` (`.is-stopped` swaps the dot to `--lx-warn`); numeric cells use `.lx-num`; a non-finite value produces `<span class="lx-missing">Not reported</span>`. The sample has five such missing cells: TTFT and context on `T-013`, TTFT, context, and tools on `T-012`. `durationMs`, `ttftMs`, `tokens`, and `tools` are plain numbers or `null`. Pass TTFT only when the backend reports it. The table wrapper scrolls horizontally on narrow columns.

## 9. Empty states

### Chat empty state

```html
<div class="lx-chat-empty" id="chat-empty" hidden>
  <div class="lx-empty-mark" aria-hidden="true"><svg class="lx-icon" aria-hidden="true"><use href="#i-brand"></use></svg></div>
  <h2>What are you working on?</h2>
  <p class="lx-empty-lede">Choose a sample prompt to fill the composer. Nothing is sent to a model in this static preview.</p>
  <div class="lx-starter-grid">
    <button type="button" class="lx-starter" data-starter="nulls">
      <span class="lx-starter-icon" aria-hidden="true"><svg class="lx-icon" aria-hidden="true"><use href="#i-activity"></use></svg></span>
      <span class="lx-starter-copy">
        <span class="lx-starter-title">Explain a null gap</span>
        <span class="lx-starter-desc">Show missing telemetry without drawing zero</span>
      </span>
      <svg class="lx-icon lx-starter-arrow" aria-hidden="true"><use href="#i-arrow-right"></use></svg>
    </button>
    <!-- three more starters -->
  </div>
  <button type="button" class="lx-text-btn" data-action="restore-thread">Restore the sample thread</button>
</div>
```

`startNewChat()` hides `#sample-thread`, shows `#chat-empty`, updates `#chat-title` and the top bar, and optionally focuses the composer. Each `.lx-starter[data-starter]` maps to a prompt in `STARTER_PROMPTS`; `useStarter()` fills the textarea, grows it, and focuses it. The composer never pretends to send: `composer` submit announces `Static preview: nothing was sent…` through the live region and leaves the user's text in place. `restoreSampleThread()` reverses the empty state. For a real app, replace the prompts with product actions that fill a real composer or start a real workflow; keep the four-card limit on desktop and the `data-starter` hooks if you reuse the logic.

### Generic page empty state

```html
<div class="lx-page">
  <header class="lx-page-head">
    <p class="lx-eyebrow" id="generic-eyebrow">Workspace / Evals</p>
    <h1 id="generic-title">Evals</h1>
    <p id="generic-lede">Review scores and compare approaches in one place. This preview ships the shell and empty state, not evaluation data.</p>
  </header>
  <div class="lx-empty-panel">
    <span class="lx-empty-mark" aria-hidden="true"><svg class="lx-icon" aria-hidden="true"><use href="#i-plus"></use></svg></span>
    <h2 id="generic-empty-title">No evaluation runs in this preview</h2>
    <p id="generic-empty-body">Connect an evaluation runner and pass its real run summaries into the cards or table you add here.</p>
    <div class="lx-empty-actions">
      <button type="button" class="lx-btn lx-btn--sm" data-goto="observability">Open sample observability</button>
      <button type="button" class="lx-btn lx-btn--sm" data-action="new-chat">Start an empty chat</button>
      <button type="button" class="lx-btn lx-btn--ghost lx-btn--sm" data-action="open-palette">Open command palette <kbd class="lx-kbd" data-shortcut="palette">Ctrl+K</kbd></button>
    </div>
  </div>
</div>
```

Evals, Memory, Tools, and Settings reuse this panel through `GENERIC_VIEWS`. Each gives three actions that really work: open the sample observability view, start an empty chat, or open the command palette. Replace the title, lede, and actions with real destinations when you add those features. Keep three to four actions; fewer than three feels like a dead end, and more than four competes with the next step.

### Palette no-result state

`#palette-list` receives `.lx-palette-empty` with `.lx-palette-empty-title` (`No matches for “query”`) and `.lx-palette-empty-note` (suggested searches). The query is inserted with `textContent`. Arrow keys and `Enter` are safe no-ops; `Esc` still closes and restores focus.

## 10. Shared utility classes

| Class | Purpose |
|---|---|
| `.lx-btn`, `.lx-btn--primary`, `.lx-btn--ghost`, `.lx-btn--sm`, `.lx-btn--block` | Neutral buttons. Primary uses `--lx-text-primary` on `--lx-bg-canvas` so it remains high contrast in both themes. |
| `.lx-icon-btn` | `30px` square icon button with hover/active fills. Always add `aria-label` and usually `title`. |
| `.lx-icon`, `.lx-icon--sm` | Inline sprite renderer. It sets `fill: none`, `stroke: currentColor`, `stroke-width: 1.75`. Brand paths opt into `fill="currentColor"`. |
| `.lx-badge`, `.lx-badge-data` | Neutral pill badges and monospaced provenance badges. `.lx-badge-data` is for accounting labels, not decoration. |
| `.lx-kbd` | Keycap. Use with `[data-shortcut]` only for the two real global shortcuts. |
| `.lx-sample-banner` | Inline sample provenance notice at the top of a view. It pairs a badge with a sentence that states what is fixed and what is not connected. |
| `.lx-status-pill`, `.lx-status-dot` | Rounded state label with an accent dot. Keep copy factual: `Sample replay`, `Idle`, or a real `Live · run_id`. |
| `.lx-subnav`, `.lx-subnav-item`, `.is-active` | Secondary grouped navigation. The shell uses it for section jumps inside Observability. |
| `.lx-code-inline` | Inline monospaced value with a neutral border/background. |
| `.lx-toast` | Fixed bottom centre live region. `announce()` shows it for `3.2s`. It never steals focus. |
| `.lx-visually-hidden` | Screen-reader-only text. Used for heading/title duplicates, labels, captions, and the palette heading. |
| `.lx-skip-link` | First-focus skip link to `#main-content`. |

## 11. Wiring map

| Function / ID | Responsibility |
|---|---|
| Head bootstrap | Applies stored theme, rail, and inspector before paint; sets `data-mobile-rail="closed"`. |
| `setTheme`, `cycleTheme`, `updateThemeUi` | Update root `data-theme`, storage, icon visibility, theme label, and accessible name. |
| `setRailCollapsed`, `setMobileRail`, `setInspector` | Persist layout state and refresh `inert`, `aria-hidden`, `aria-expanded`, focusable state. |
| `setView(name, { focusMain })` | Toggle `hidden` on view panels, sync nav `aria-current`, page title, generic copy; schedule Observability visuals. |
| `openPalette`, `closePalette`, `executePaletteCommand`, `renderPalette`, `setPaletteActive` | Native dialog lifecycle, filtering, selection, execution, and focus restoration. |
| `startNewChat`, `restoreSampleThread`, `useStarter` | Chat empty state and sample prompt hand-off. |
| `renderContextVisual`, `squarifyLayers`, `allocateCells` | Context tiles, 400 cells, and accessible labels. |
| `renderTrend`, `renderTrendCopy`, `niceDomain` | Null-aware trend and notes. |
| `drawFlowLinks`, `observeLayout`, `scheduleVisualRefresh` | Measured SVG connectors and one-shot redraw scheduling. |
| `renderInspectorContext`, `renderTurns` | Shared fixture-driven inspector bar, totals, badges, and table rows. |

For a deeper integration checklist, replacement steps, and acceptance tests, continue with [AGENT_GUIDE.md](AGENT_GUIDE.md).
