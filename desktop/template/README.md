# Lingxi Desktop UI Template — Agent Quickstart

Use [tokens.template.css](tokens.template.css) and [shell.template.html](shell.template.html) together with [../redesign-docs/01-design-spec.md](../redesign-docs/01-design-spec.md) and [../redesign-docs/05-agent-template-guide.md](../redesign-docs/05-agent-template-guide.md) when building or extending a local-first AI Agent desktop interface.

## Micro-Layout Rules That Prevent Awkward Component Placement

1. **One 48px architectural datum line**: `#nav .r-top`, `#dock .dockhead`, and `#lx-inspector .lx-insp-head` must share exact `height: 48px` so the horizontal 1px hairline forms a continuous line across all three columns.
2. **Never stack two toolbars above Chat**: keep thread title on the left and compact `flex: 0 0 auto` controls (`+ New chat`, `History`, `modelchip`, `Inspector`) on the right inside a single 48px `.dockhead`. Never stretch session buttons with `flex: 1 1 auto` in wide chat mode.
3. **Never nest a bordered `<textarea>` inside a bordered `.chatbar`**: the outer `.chatbar` is the single `10px`-radius elevated composer card with `:focus-within` ring; the inner `<textarea>` must be `border: none; background: transparent`.
4. **Lock sidebar icons on a vertical grid axis**: `#nav > a` must use `justify-content: flex-start; gap: 9px` (never `space-between`), with optional count badges pushed right via `margin-left: auto`. When collapsed, hide text labels and `::before` letters so only crisp centered icons remain.
5. **Zero sticky header peek-through**: scrollable `<main>` must have `padding-top: 0` when `.pagehead` uses `position: sticky; top: 0`.
6. **Harmonize base surface tokens**: never mix warm-sepia legacy surfaces inside a cool/neutral dark charcoal or crisp white shell; map base surface/border/text variables onto the neutral luminance ladder in the extension stylesheet.
7. **Honest observability**: never fabricate window percentages, always label `Estimated` (chars) vs `Counted` (provider tokens), break trend sparklines on `null`, and pause animations when `document.hidden` or `prefers-reduced-motion: reduce`.
