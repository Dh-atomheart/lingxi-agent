# LX Desktop Template — Design Spec

This file is the standalone design contract for the template package. It extracts the transferable design DNA from the Lingxi desktop redesign. The source decision record is [01-design-spec.md](../redesign-docs/01-design-spec.md); product-specific events, routing, and telemetry stay outside this package.

The package has five files: this spec, [tokens.template.css](tokens.template.css), [shell.template.html](shell.template.html), [components.md](components.md), and [AGENT_GUIDE.md](AGENT_GUIDE.md).

## 1. Design DNA

1. **Neutral, high-contrast tool surfaces.** The interface uses neutral light/dark surfaces, 1px hairlines, and one restrained amber accent. The accent marks active edges, live/status dots, data points, and focus rings. It is never a background gradient or a glow.
2. **Chat first, diagnostics on demand.** The default view is a conversation. The reading column is capped at `780px`; the `224px` navigation rail and `320px` inspector stay available but collapsible. Engineering views may use a wider main column.
3. **Keyboard first, pointer included.** `Ctrl+K` / `Cmd+K` opens a searchable command palette with arrow navigation, `Enter` execution, `Esc` close, and focus restoration. `Ctrl+I` / `Cmd+I` toggles the inspector. Every keyboard action also has a visible control.
4. **Honest observability.** A number is shown only with its accounting. A missing reading stays missing. The trend breaks at `null`; table cells say `Not reported`; no percentage is inferred without a real window limit.
5. **Calm by default.** Pages switch instantly. There is no whole-page fade, no shimmer skeleton, no decorative bounce, and no animation while the page is hidden. Every decorative motion stops under `prefers-reduced-motion: reduce`.

## 2. Theme Contract

`data-theme` is set on the root element to `system`, `light`, or `dark`. `system` is the default and follows `prefers-color-scheme`. The shell applies the stored value in a small head script before the stylesheet paints. The CSS also sets `color-scheme`, so native scrollbars and form controls match the theme.

The inline `style` block in [shell.template.html](shell.template.html) mirrors [tokens.template.css](tokens.template.css) verbatim. Change both together, or replace the inline block with a `<link>` to the stylesheet in your own app.

### Core tokens

| Category | Token | Light | Dark |
|---|---|---|---|
| Surface | `--lx-bg-canvas` | `#ffffff` | `#0d0e10` |
| Surface | `--lx-bg-panel` | `#f7f7f8` | `#121316` |
| Surface | `--lx-bg-elevated` | `#ffffff` | `#181a1f` |
| Surface | `--lx-bg-hover` | `#efefef` | `#1e2026` |
| Surface | `--lx-bg-active` | `#e9eaee` | `#23262e` |
| Scrim | `--lx-bg-scrim` | `rgba(15, 17, 21, 0.36)` | `rgba(0, 0, 0, 0.58)` |
| Hairline | `--lx-border-subtle` | `#eceef2` | `#1e2026` |
| Hairline | `--lx-border-default` | `#e2e4ea` | `#262932` |
| Hairline | `--lx-border-strong` | `#c9cdd6` | `#363a45` |
| Text | `--lx-text-primary` | `#141518` | `#f2f3f5` |
| Text | `--lx-text-secondary` | `#585d68` | `#9a9fa9` |
| Text | `--lx-text-tertiary` | `#888e99` | `#666c77` |
| Accent | `--lx-accent` | `#c2820a` | `#d9a441` |
| Accent | `--lx-accent-soft` | `rgba(194, 130, 10, 0.12)` | `rgba(217, 164, 65, 0.14)` |
| Semantic | `--lx-ok` | `#1f8a5b` | `#3ab37c` |
| Semantic | `--lx-warn` | `#c2820a` | `#d9a441` |
| Semantic | `--lx-bad` | `#c93b3b` | `#e05d5d` |

`--lx-text-secondary` is the lowest-emphasis colour for information-bearing text in the shipped components: it clears 4.5:1 on the neutral light and dark surfaces. `--lx-text-tertiary` keeps the specified value for decorative marks and optional low-emphasis uses; do not use it for required labels, values, or hints without checking contrast.

### Shape, elevation, and motion tokens

| Token | Value |
|---|---|
| `--lx-radius-sm` | `6px` — buttons, navigation items |
| `--lx-radius-md` | `8px` — inputs, cards, the sub-navigation |
| `--lx-radius-lg` | `10px` — command palette, dialogs, message bubbles |
| `--lx-radius-pill` | `999px` |
| `--lx-shadow-xs` | `0 1px 2px rgba(15, 17, 21, 0.04)` |
| `--lx-shadow-md` | `0 6px 20px rgba(15, 17, 21, 0.08), 0 1px 3px rgba(15, 17, 21, 0.05)` |
| `--lx-shadow-lg` | `0 18px 48px rgba(15, 17, 21, 0.14), 0 4px 12px rgba(15, 17, 21, 0.08)` |
| `--lx-dur-fast` | `120ms` — hover, focus, press |
| `--lx-dur-base` | `200ms` — layout collapse, overlay entry |
| `--lx-dur-slow` | `300ms` — reserved for data-mark width or tile reordering |
| `--lx-ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` |
| `--lx-ease-spring` | `cubic-bezier(0.34, 1.24, 0.64, 1)` — reserved for small state indicators |

Dark shadows are stronger: `xs` becomes `0 1px 2px rgba(0, 0, 0, 0.28)`, `md` becomes `0 8px 24px rgba(0, 0, 0, 0.42), 0 1px 3px rgba(0, 0, 0, 0.32)`, and `lg` becomes `0 22px 60px rgba(0, 0, 0, 0.58), 0 6px 16px rgba(0, 0, 0, 0.42)`.

Shadows belong only to real floating layers: the composer, the command trigger, an active sub-navigation item, the command palette, and the compact overlay drawers. Cards use a border and background, never a decorative shadow.

### Auxiliary tokens

| Token | Purpose |
|---|---|
| `--lx-rail-w: 224px`, `--lx-rail-collapsed-w: 58px` | Primary rail width and icon-only width |
| `--lx-inspector-w: 320px` | Inspector width on desktop |
| `--lx-chat-max: 780px` | Maximum chat reading column |
| `--lx-rail-current`, `--lx-inspector-current` | Layout variables driven by root state |
| `--lx-font-sans`, `--lx-font-mono` | Local system stacks only; no web fonts |
| `--lx-focus-ring: var(--lx-accent)` | 2px outline, 2px offset |
| `--lx-chart-1` … `--lx-chart-5` | Neutral categorical ramp mixed from `--lx-text-primary` and `--lx-bg-elevated` |

The chart ramp uses `color-mix(in srgb, …)` so categorical marks stay neutral in both themes without adding fixed colour literals. Do not assign semantic meaning to a ramp step across themes; use the `data-layer` names and the legend.

## 3. Layout Geometry

| Region | Geometry | Behaviour |
|---|---|---|
| App frame | `100vh`, then `100dvh` | Grid columns: `var(--lx-rail-current) minmax(0, 1fr) var(--lx-inspector-current)`; `overflow: clip` |
| Navigation rail | `224px`; collapsed `58px` | Full labels hide when collapsed; icon-only controls remain focusable with accessible names |
| Main column | Flexible, `min-width: 0` | Default view is Chat; Observability and generic views share the center column |
| Chat column | `max-width: 780px`, centered | Same cap for thread, sample banner, and composer |
| Inspector | `320px`; collapsed `0px` | Collapses into a floating reopen control on wide screens; becomes an off-canvas overlay at `<= 1180px` |
| Top bar | `min-height: 56px` (`52px` on mobile) | Holds context title, sample badge, view actions |
| Command palette | `min(620px, calc(100vw - 32px))`, radius `10px`, 1px strong border | Native modal `<dialog>`; max height `min(600px, calc(100dvh - 48px))` |

### Responsive steps

| Width | Change |
|---|---|
| `> 1180px` | Three-column layout. Inspector occupies its own grid track. |
| `<= 1180px` | Inspector becomes a right overlay and scrim. It starts closed when no stored preference exists. |
| `<= 1000px` | Context and trend cards stack in one column. |
| `<= 900px` | Routing flow wraps to two columns. SVG connectors are re-measured. |
| `<= 760px` | Rail becomes a left drawer with scrim. The grid is one column. Inspector remains a right overlay. |
| `<= 640px` | Top-bar action labels hide; icon buttons keep labels and tooltips. |
| `<= 560px` | Routing flow becomes one column; context and trend stages are `220px` tall; starter cards stack. |
| `<= 440px` | Top-bar badges hide because the sample banner still carries provenance; palette width becomes `calc(100vw - 20px)`. |

## 4. Motion and Reduced Motion

- Allowed: `120ms` hover/press/focus colour changes, `200ms` layout width changes and palette entry, `300ms` data mark changes, dashed path flow on the active hop.
- Forbidden: route-wide fades or slide-ins, glow/pulse orbs, gradient text, hover lift, shimmer skeletons, and `requestAnimationFrame` loops that continue while `document.hidden` or `prefers-reduced-motion: reduce` applies.
- The template uses no continuous `requestAnimationFrame` loop. Connector and chart drawing use one-shot frames and a `ResizeObserver`.
- `body.lx-page-hidden` pauses the dashed connector flow. Hidden views do no visual refresh work.
- At `prefers-reduced-motion: reduce`, all animations and transitions are removed; the active connector becomes a solid static accent line.

## 5. Honesty Rules

1. Label fixed fixtures as sample data in the shell and near the view they populate. Never present fixture values as live telemetry.
2. Use `Estimated · chars` for pre-call character estimates and `Counted · tok` for provider-reported token usage. Do not convert one into the other for display.
3. Do not show a context-window percentage unless the backend supplies both usage and the real limit. The demo deliberately says no window limit is reported.
4. Keep `null` as `null`. Break the trend line at a missing point; never replace it with `0`. Show `Not reported` in tables and `—` only when a table cannot carry the words.
5. A gap guide in a trend chart marks a missing reading; it is not a value point. Nothing is plotted on the value axis for that request.
6. Show a trim note only when an explicit trim record exists: `-N chars trimmed (reason)`. Do not infer trimming from a smaller number.
7. Use `Live` only when a real stream is active. Use `Idle` only when the application reports idle. The static shell uses `Sample replay` and labels its event log as a fixture.
8. Offer only commands that do something real. The shell omits model-switching and recent-session groups because it has no real model or session source.

## 6. Accessibility Contract

- `:focus-visible` gets a `2px` accent outline with `2px` offset. The composer and palette search row expose focus with an accent border/underline.
- The palette is a native `<dialog>` opened with `showModal()`. This provides the modal layer and backdrop. The app adds explicit `Tab` / `Shift+Tab` cycling inside the dialog, combobox/listbox semantics, `aria-activedescendant`, wrapping arrow selection, `Esc`, and focus restoration.
- The closed inspector and a closed mobile rail use `inert` and `aria-hidden` as appropriate, so hidden controls are not tab stops. If focus was inside a panel that closes, focus moves to a visible trigger or the main landmark.
- Navigation is a labelled `<nav>` of buttons with `aria-current="page"`. Views are labelled sections with one visible `h1`. Icon-only controls keep `aria-label` and `title`.
- All numbers inherit `font-variant-numeric: tabular-nums` from `body`. Durations, token counts, char counts, and tool timings stay monospaced or tabular when they refresh.
- Rail chrome, keycaps, badges, and flow nodes disable text selection. Chat prose, table values, logs, and code remain selectable.
- The skip link is the first focusable control and targets the main landmark.
- The package is tested in Chromium. Before shipping in another engine, verify native dialog focus behaviour, `inert`, `color-mix()`, CSS custom properties, and local SVG `<use>`.

## 7. Do and Don't

| Do | Don't |
|---|---|
| Use neutral surfaces and 1px borders to group content. | Add glassmorphism, purple/blue gradients, neon halos, or decorative card shadows. |
| Use amber for active edges, status dots, data points, and focus. | Use amber as a large surface, gradient, or low-contrast text colour. |
| Let chat copy breathe at 14px / 1.65 inside the `780px` column. | Stretch conversation paragraphs across the full workspace. |
| Keep status text and sample provenance near the data. | Hide "sample" in a tooltip or imply a live backend. |
| Persist theme, rail, and inspector state with guarded `localStorage`. | Let a storage exception break the interface; state must still work for the session. |
| Make every empty-state action work. | Add filler buttons, fake charts, fake percentages, or dead model choices. |
| Stop animations for reduced motion and hidden pages. | Leave connector motion running off-screen or behind a hidden tab. |
| Use monochrome inline SVG icons from the local sprite. | Add an icon font, emoji, or third-party icon package. |
