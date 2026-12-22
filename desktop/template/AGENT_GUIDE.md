# LX Desktop Template — Agent Handoff Guide

This package gives a coding agent a working desktop shell pattern without a framework, a build step, a web font, or an icon package. It is extracted from the Lingxi desktop redesign and is intended for reuse in other projects. The normative source decisions remain in [../redesign-docs/01-design-spec.md](../redesign-docs/01-design-spec.md) and [../redesign-docs/03-frontend-tech-spec.md](../redesign-docs/03-frontend-tech-spec.md); this guide explains how to hand the standalone package to an agent and how to adapt it safely.

The package fits projects that need a high-contrast local-first tool surface, a chat-first workspace, keyboard command access, and observability screens that do not overstate their data. It is a UI shell, not a backend, router, model client, or telemetry system.

## 1. Minimal handoff package

Give a new agent these six inputs. The first five are the package; the sixth is your product contract.

| Input | What it supplies |
|---|---|
| [DESIGN_SPEC.md](DESIGN_SPEC.md) | Design DNA, exact `--lx-*` tokens, geometry, motion, honesty rules, do/don't list |
| [tokens.template.css](tokens.template.css) | Complete token block and reusable component CSS for light, dark, and system themes |
| [shell.template.html](shell.template.html) | Runnable single-file reference with inline CSS/JS, sample data, and all interactions |
| [components.md](components.md) | Markup, classes, state, and usage guidance for every component family |
| [AGENT_GUIDE.md](AGENT_GUIDE.md) | This handoff checklist and replacement procedure |
| Your API/data contract and engineering constraints | Real field names, optionality, providers, routing rules, browser targets, framework constraints |

A compact task brief to the implementing agent can read:

> Build the desktop interface for `<product>` using the `desktop/template` package. Keep the neutral high-contrast `--lx-*` system, the three-column chat-first shell, `Ctrl+K` palette, `Ctrl+I` inspector, and honest observability rules in `DESIGN_SPEC.md`. Use zero external runtime dependencies. Replace every sample fixture with the fields defined in `<contract>`. Do not show a window percentage, a zero for a missing value, a `Live` label, or a trim note unless the corresponding real data exists. Run the acceptance checklist in `AGENT_GUIDE.md`.

Add framework constraints only when they are real. Do not ask an agent to add a bundler or component library merely to use this package.

## 2. File map

| File | Role | Edit with |
|---|---|---|
| [DESIGN_SPEC.md](DESIGN_SPEC.md) | Standalone visual and behavioural contract | A text editor; update when intentional design decisions change |
| [tokens.template.css](tokens.template.css) | Source of truth for tokens and base components | A text editor; no build step |
| [shell.template.html](shell.template.html) | Self-contained demo and interaction reference | A text editor; its `<style>` mirrors the CSS file verbatim |
| [components.md](components.md) | Component catalogue and wiring reference | A text editor; update when class names or markup patterns change |
| [AGENT_GUIDE.md](AGENT_GUIDE.md) | Handoff, replacement, and acceptance guide | A text editor |

The shell embeds the full contents of [tokens.template.css](tokens.template.css) in its `<style>` block and all demo behaviour in one inline `<script>`. It loads no external stylesheet, script, font, image, or icon. Keep the mirror in sync if you edit CSS. For a real application, copy the CSS into a stylesheet file and link it rather than maintaining a second copy. The head bootstrap is a separate inline script; it runs before the stylesheet so the stored theme and panel state apply before first paint.

**Runtime baseline.** Use a modern evergreen browser or desktop WebView with native `<dialog>`, `inert`, `ResizeObserver`, CSS custom properties, `color-mix()`, `:focus-visible`, local `<svg><use>` references, and `matchMedia`. The package was validated in Chromium. Check Firefox, Safari, and your target WebView before shipping to them.

**Files outside the package.** The source decision records live in [../redesign-docs/README.md](../redesign-docs/README.md); repository rules live in [../../AGENTS.md](../../AGENTS.md). Do not copy Lingxi-specific routes, backend events, or runtime paths into a different product. Take the design pattern, not the app internals.

## 3. Quick start

1. Open [shell.template.html](shell.template.html) in a modern desktop browser. No server or build command is required.
2. Try the visible sample path: collapse the rail, reorder the inspector, cycle the theme, reload, and confirm the choices persist. Open `Ctrl+K` / `Cmd+K`, type `null`, use the arrow keys, press `Enter`, then reopen and close with `Esc` to observe focus returning.
3. Open Observability. Switch between `Tiles` and `400-cell`, inspect the two gaps in the trend, and compare `Estimated · chars` with `Counted · tok`.
4. Resize to roughly `1100px`, `900px`, and `390px` wide. Confirm the inspector becomes an overlay, the flow wraps, and the rail becomes a drawer.
5. If `localStorage` is unavailable on a `file:` URL in your browser, serve the file from any local static server while developing. State still works without storage; only reload persistence is lost.

## 4. Adapt the tokens

The locked core palette is defined once at the top of [tokens.template.css](tokens.template.css). Change it there, never inside individual component rules.

1. Decide whether you are keeping the Lingxi visual identity or theming for another product. If you are keeping it, leave the `--lx-*` core values unchanged.
2. If you are re-theming, update both the light `:root` block and both dark blocks: the `@media (prefers-color-scheme: dark)` override for `:root:not([data-theme="light"])` and the explicit `:root[data-theme="dark"]` block. Keep the same token names. The shell and components refer to tokens rather than literals.
3. Check contrast after any change. In the reference palette, `--lx-text-secondary` clears 4.5:1 on its light and dark surfaces. Use `--lx-text-primary` for values and interactive labels. `--lx-text-tertiary` is below 4.5:1; do not use it for required text.
4. Keep the accent for points, active edges, and focus. Replacing it with a large fill or gradient changes the design DNA. If you must use accent-coloured small text, verify its contrast first; the reference amber does not pass AA as small text on white.
5. Re-derive the neutral categorical ramp with `color-mix()` from your new primary text and elevated surface, or replace `--lx-chart-1..5` with five tested neutral values that work in both themes. Keep legend labels as the semantic mapping.
6. Keep local system font stacks unless your product bundles a font locally. Do not add an `@import`, CDN `<link>`, or remote font request.
7. If you change [tokens.template.css](tokens.template.css), copy the same content into the shell's `<style>` block. A quick check is to compare the trimmed `<style>` contents with the trimmed CSS file; they should match byte for byte. Then reload and repeat the theme and focus checks.
8. If you change a motion or geometry token, update [DESIGN_SPEC.md](DESIGN_SPEC.md) in the same change.

## 5. Replace the sample data

Everything in the demo is a fixture. Before shipping, decide what real data exists for each surface and remove the sample copy that no longer applies.

### Fixture inventory

| Location | What is fixture today | Replace with |
|---|---|---|
| `SAMPLE.context` in the shell script | Five character-estimate layers summing to `15,840 chars` | Real pre-call estimates, or real provider token layers with `accounting: "counted"` and `unit: "tok"` |
| `SAMPLE.trend` | Seven counted-token readings with `null` at `R3` and `R6`; a `history_window` trim record | Real per-request readings. Keep `null` as `null`. Include `trimmed` only when a trim record exists |
| `SAMPLE.turns` | Four recent turns with durations, TTFT, tokens, and tools | Real run rows; keep unknown fields `null` |
| Flow nodes and inspector copy | `run_demo_07`, `Sample replay`, stage `Loop`, `LLM #2`, demo provider/model, tool calls and timings | Real run ID, stage, model, tool names, durations, and real idle/live/error state |
| Chat thread and empty-state prompts | Fixed release-checklist conversation and four prompts | Real conversation rendering and product-specific starters |
| `GENERIC_VIEWS` | Honest "not in this preview" copy for Evals, Memory, Tools, Settings | Real views, or keep the empty states until those features exist |
| Headings, badges, and banners | `Sample data`, `Sample rows`, `Sample replay`, `Fixed fixture`, and `Lattice` placeholders | Remove only after the data behind that surface is real; keep provenance labels accurate in the meantime |
| `Lattice` name and sprite mark | Demo brand placeholder | Your product name and local mark, or keep the placeholder in a template preview |

### Data-to-UI rules

1. **Estimated context layers.** Each layer has `{ id, label, value }` with a positive number in characters. Set `accounting: "estimated"` and `unit: "chars"`. The card and inspector will show `Estimated · chars`. Do not convert the total into a percentage of an unknown context window.
2. **Counted context layers.** If your provider returns token counts by layer, use `accounting: "counted"`, `unit: "tok"`, and values in tokens. Then the badge reads `Counted · tok`; the card footnote and the inspector note must be rewritten so they do not claim the values are character estimates. The current footnote is fixture-specific copy and must be edited.
3. **Trend readings.** Each point is `{ label, value }`, where `value` is a number or `null`. The chart uses only finite numbers for its y-domain and points. `null` breaks the polyline and adds a vertical gap guide. Never pass `0`, an empty string, or `NaN` for a missing reading.
4. **Trim note.** Provide `trimmed: { chars, reason }` only when an explicit trim event exists. `renderTrendCopy()` writes `-N chars trimmed (reason)` from that record. Without a record, omit the property and the note stays hidden.
5. **Turns table.** Each turn needs an `id`, `title`, `outcome`, and numeric or `null` `durationMs`, `ttftMs`, `tokens`, and `tools`. `renderTurns()` labels any non-finite value `Not reported`. Use `0` only for a measured zero, never as a placeholder. If your schema reports tool counts separately, add them as defined fields instead of deriving them from missing data.
6. **Flow state.** Use `data-active-hop` and `.is-active` only for a hop you can actually identify. The demo uses `data-active-hop="0"` while it says `Sample replay`. In a live app, update the node border, active connector, status pill, and run ID from the same event. Use `Live` only while a stream is active. Use `Idle` only when the application reports idle. Give failures an explicit error state.
7. **Inspector summary.** `renderInspectorContext()` writes the accounting badge and total into both the Observability card and the inspector, and draws one stack segment per layer. If you change `SAMPLE`, those slots update. Inspector run state, session counts, recent tools, and kicker are static markup: replace them with real state or hide their sections.
8. **Chat.** The fixed thread, starter cards, and demo replies are HTML markup. Replace the thread container with your message renderer. Keep user content and model output inside elements that preserve selection. If you render model or user text with `innerHTML`, sanitize it; the reference demo avoids untrusted HTML and uses `textContent` for all data-driven palette, chart, and table text.
9. **Commands.** Add a palette command only when its `run` function performs a real action. Keep `Ctrl+K`, arrows, `Enter`, `Esc`, and focus restoration. Remove `Toggle sidebar`/`Toggle inspector`/`Cycle theme`/`New chat` only if those actions no longer exist. The reference deliberately omits "Switch model" and "Recent threads" groups because it has no real session or model source.
10. **Storage keys.** Replace `lx.template.theme`, `lx.template.rail`, and `lx.template.inspector` with product-namespaced keys if the app shares an origin. Keep them in the head bootstrap, `STORE_KEYS`, and the CSS root data contract aligned. Persisting layout preference is not a substitute for persisting sensitive settings.
11. **Copy and accessibility.** When you replace the sample values, update the visible caption, the badge, the `title` attributes, and the generated `aria-label` strings that describe them. Search the HTML for `Sample`, `Fixture`, `demo`, `estimated`, `counted`, `15,840`, `R1`, `R6`, `run_demo_07`, and `Lattice`. The chat prose also names the gap positions (`requests 3 and 6`); update it if your data has different gaps.
12. **Browser storage failures.** Keep the `try`/`catch` around `localStorage`. The UI must continue to work for the current page load when storage is denied.

If you keep any fixture on screen, keep a visible sample label on that surface. A demo clearly marked as a demo is honest; a fixture presented as live telemetry is not.

## 6. Implementation checklist

- [ ] Open [shell.template.html](shell.template.html) and confirm the three-column geometry at a wide desktop width (`224px` rail, `<= 780px` chat column, `320px` inspector).
- [ ] Apply the theme in a head script before paint. Support `system`, `light`, and `dark`, set `color-scheme`, and persist the selection.
- [ ] Keep the root data contract in sync with the CSS and script: `data-theme`, `data-rail`, `data-inspector`, `data-mobile-rail`.
- [ ] Keep the `1px` hairline/neutral surface hierarchy; introduce no gradients, glows, or decorative card shadows.
- [ ] Implement palette filtering over real commands, arrow wrap, `Enter`, `Esc`, no-result safety, `Tab` cycling inside the dialog, and focus restoration.
- [ ] Make `Ctrl+K` / `Cmd+K` and `Ctrl+I` / `Cmd+I` work from inputs, with modifier-key labels adapted to the platform.
- [ ] Keep close/reopen transitions honest: hidden panels are `inert`/`aria-hidden`; focus never remains inside a closed panel.
- [ ] Keep the chat column capped at `780px`; keep the composer and chat centered and aligned.
- [ ] Render the trend from real nullable readings: contiguous polylines only, no point at a null x, no zero substitute.
- [ ] Render context tiles/400 cells only with a valid accounting label. Do not show a percentage without a real limit.
- [ ] Label empty numeric values `Not reported`; keep a known zero distinct from a missing value.
- [ ] Keep tabular numerals on counts, tokens, characters, durations, and timings.
- [ ] Add a visible focus indicator to every interactive control; keep the skip link as the first tab stop.
- [ ] Stop animations under `prefers-reduced-motion: reduce`; stop work when `document.hidden`; avoid continuous rAF loops.
- [ ] Remove or replace every sample label, fixture number, and placeholder command before release.
- [ ] Test with your target browser and WebView, not only the reference Chromium build.

## 7. Anti-patterns

- A purple, blue, or indigo gradient; a neon glow; glassmorphism; or a shadow on every card.
- KPI cards with no operational job, fabricated counts, or placeholder sparklines.
- A whole-page route fade or slide-in. View changes must be immediately readable.
- Animated shimmer skeletons that pretend content is loading when nothing is loading.
- `0` for missing TTFT, tokens, duration, or tool count.
- A percentage of a context window that was never reported by the provider or backend.
- A `Live` label on a static demo, a sample replay, or an old run.
- A trim or compression annotation without an explicit trim record.
- A palette filled with fake recent sessions, fake models, or commands that silently do nothing.
- A dialog that closes with `display: none` while leaving focus on a hidden control, or without returning focus to its trigger.
- A mobile drawer that remains tabbable when hidden, or a closed inspector whose buttons still accept focus.
- `requestAnimationFrame` loops that keep running on hidden views or hidden tabs.
- Motion that ignores `prefers-reduced-motion: reduce`.
- Emoji in place of monochrome linear icons.
- Remote fonts, CDN icons, analytics scripts, or any third-party library added just for this template.
- Using `scrollIntoView()` on content inside an `overflow: hidden` app frame; it can shift the whole shell. Scroll only the intended `.lx-view-scroll` container.
- Low-contrast tiny text for labels, numbers, or provenance. `--lx-text-tertiary` is not for required information.

## 8. Acceptance checklist

### Theme and layout

- [ ] At `1440px` wide, the rail measures `224px`, the inspector `320px`, and the chat column is `780px` or less and centered.
- [ ] Collapsing the rail gives `58px`; icon-only buttons remain labelled for assistive technology.
- [ ] Collapsing the inspector removes its grid track and shows a working reopen control.
- [ ] Theme, rail, and inspector choices survive reload where `localStorage` works.
- [ ] `system` follows the OS preference; explicit light and dark override it.
- [ ] Computed light/dark colours match the core tokens in [DESIGN_SPEC.md](DESIGN_SPEC.md).

### Keyboard and focus

- [ ] `Ctrl+K` and `Cmd+K` open the palette; the search field receives focus.
- [ ] Typing filters the command list; no-result state appears for unmatched text.
- [ ] `ArrowDown` / `ArrowUp` wrap through options and update `aria-selected` / `aria-activedescendant`.
- [ ] `Enter` executes the active command; with no results it does nothing and leaves the palette open.
- [ ] `Esc` closes the palette and restores focus to the control that opened it.
- [ ] Executing a command that hides the original focus target moves focus to a visible fallback (main landmark or an intentional `afterFocus` target).
- [ ] `Ctrl+I` / `Cmd+I` toggles the inspector without stealing focus unless the previous focus was inside the closed panel.
- [ ] A closed inspector or mobile drawer cannot be reached by `Tab`.
- [ ] Tab focus stays inside the open palette (modal dialog plus explicit Tab cycling).

### Honesty

- [ ] Every fixture surface carries a visible sample/fixture label.
- [ ] Estimated values show `Estimated · chars`; provider counts show `Counted · tok`.
- [ ] No numeric percentage is shown when no real window limit exists.
- [ ] The trend line breaks at each null. No dot, line vertex, or table cell plots a missing reading as zero.
- [ ] Missing table values read `Not reported`.
- [ ] The trim note appears only when `trimmed` exists and contains the actual character count and reason.
- [ ] `Live` appears only for a real active stream; the static shell uses sample/replay wording.
- [ ] The palette contains no commands that cannot act.

### Accessibility and motion

- [ ] Every interactive control has a visible keyboard focus state and an accessible name.
- [ ] The skip link is first in the tab order and lands on `#main-content`.
- [ ] Decorative SVGs and dots are `aria-hidden`; data visualisations have summary labels with values.
- [ ] Counts, tokens, characters, durations, and timings use tabular numerals.
- [ ] `prefers-reduced-motion: reduce` removes transitions and the dashed connector animation.
- [ ] Hiding the page or switching away from Observability stops refresh work and pauses connector motion.

### Responsive behaviour

- [ ] Around `1100px`, the inspector is a closed overlay by default and opens with `Ctrl+I`, the top-bar button, or (if present) the reopen pill; `Esc` and the scrim close it.
- [ ] At `<= 900px`, the flow wraps to two columns and its SVG connectors are re-measured without stray lines.
- [ ] At `<= 760px`, the rail is an off-canvas drawer; opening it focuses the active nav item, and navigating closes it and moves focus to main.
- [ ] At `<= 560px`, the flow is one column, the starters stack, and both chart stages set `220px` height with matching SVG coordinates.
- [ ] At `390px`, neither view causes page-level horizontal scrolling; the 400-cell grid scrolls inside its own stage if needed.
- [ ] The palette fits inside the viewport and its input receives focus.

### Delivery

- [ ] Console has zero errors and zero uncaught promise rejections in the flows above.
- [ ] Only the local document is requested; no external styles, scripts, fonts, images, or icons load.
- [ ] The inline `<style>` matches [tokens.template.css](tokens.template.css) verbatim before shipping the standalone demo.
- [ ] The final docs use the actual product name, real data provenance, and no sample wording that has become false.

## 9. Scope limits and next steps

- The shell is a UI reference. It has no backend, model call, telemetry stream, database, or network code. The composer gives honest preview feedback instead of fabricating a reply.
- Chat and Observability contain the interactive reference surfaces. Evals, Memory, Tools, and Settings intentionally show working empty states and live palette navigation.
- The palette includes only real shell actions and view destinations. Add data-backed model or session groups only after that data exists.
- There is one language (English) and one root layout. Localization, RTL, routing, loading/error states, and product-specific pages are integration work.
- Storage persistence covers theme and layout preferences only, and is best-effort. Real product settings need their own validated persistence layer.
- The package ships no test runner or build script. Add automated tests to the host repository at the level its conventions require, and reuse the acceptance checklist above.
- The reference shell was exercised in Chromium with an evergreen engine. Run the checklist in Firefox, Safari, and your target desktop WebView before release.
- Treat the source redesign docs as design context, not as files to import from a separately deployed app. The standalone package is self-contained.

## 10. Source references

- [Redesign documentation map](../redesign-docs/README.md)
- [01 — Interaction and visual design spec](../redesign-docs/01-design-spec.md)
- [03 — Frontend architecture and component spec](../redesign-docs/03-frontend-tech-spec.md)
- [04 — Task allocation and roadmap](../redesign-docs/04-task-allocation-and-roadmap.md)
- [05 — Reusable desktop interface guide](../redesign-docs/05-agent-template-guide.md)
- [Repository AGENTS.md](../../AGENTS.md)

Package files: [DESIGN_SPEC.md](DESIGN_SPEC.md), [tokens.template.css](tokens.template.css), [shell.template.html](shell.template.html), [components.md](components.md), [AGENT_GUIDE.md](AGENT_GUIDE.md).
