# Where the design files come from

The dashboard uses the Lingxi Memory design system. Do not edit the copied
files here. Change them in Lingxi Memory, then run
`python scripts/sync_design.py <path to lingxi-memory-frontend>`.

## Copied unchanged

The DESIGN VALUES here are the upstream ones. The fork renamed the product
inside their comments (a comment is not a token), which is why the recorded
digests below differ from the upstream commit's: re-record them here after any
such rename, and never change a value without a new sync.

From `DorianYu/lingxi-memory-frontend`, `public/design/`, as of commit
`03ab1d7` (the last commit that changed them).
`evals/deterministic/test_design_system.py` checks these hashes.

```
d6e7186d21aaf5f90b995f5e2786e166ceba242a89baa0e3785d1f3b43cf2762  tokens.css
fdb173f52cf3f491e8ac1d72a493a171ab48eec9dec892fce146c0c2eb31ad06  controls.css
```

## Copied by hand

`type.css` holds values Lingxi Memory keeps in `app/globals.css` rather than in
`tokens.css`: the type scale (`--text-*`), the two weights
(`--font-weight-*`), the line heights (`--leading-*`) and the field border
(`--input`). They were copied from `app/globals.css` at `03ab1d7`. Check them
against that file when you sync.

## Fonts

`../fonts/` holds the Latin subsets Lingxi Memory loads through next/font, from
Google Fonts. Each face is under the SIL Open Font License; its license is
next to it as `OFL-<face>.txt`.

| File | Face |
|---|---|
| `InstrumentSans-var.woff2` | Instrument Sans, variable, 400–700 |
| `JetBrainsMono-var.woff2` | JetBrains Mono, variable, 100–800 |
| `PlayfairDisplaySC-400.woff2` | Playfair Display SC, 400 |
