"""Copy Lingxi Memory's design files into the dashboard, and record where they came from.

Usage: python scripts/sync_design.py <path to lingxi-memory-frontend>

tokens.css and controls.css are copied unchanged into lingxi/ops/static/design/.
SOURCE.md is rewritten with the commit that last changed them and each file's
sha256. evals/deterministic/test_design_system.py checks those hashes, so a
hand edit to a copied file fails CI. To change a token, change it in Lingxi
Memory, commit it there, then run this."""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import sys
from pathlib import Path

DEST = Path(__file__).resolve().parents[1] / "lingxi" / "ops" / "static" / "design"
FILES = ("tokens.css", "controls.css")

SOURCE = """\
# Where the design files come from

The dashboard uses the Lingxi Memory design system. Do not edit the copied
files here. Change them in Lingxi Memory, then run
`python scripts/sync_design.py <path to lingxi-memory-frontend>`.

## Copied unchanged

From `DorianYu/lingxi-memory-frontend`, `public/design/`, as of commit
`{commit}` (the last commit that changed them).
`evals/deterministic/test_design_system.py` checks these hashes.

```
{hashes}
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
"""


def _git(root: Path, *args: str) -> str:
    # encoding="utf-8" is explicit on purpose: with text=True alone, git's own
    # output is decoded with the OS locale, and git localizes its messages
    # ("警告：...") on a Chinese Windows machine — which then lands in SOURCE.md
    # as mojibake nobody can read.
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                          text=True, encoding="utf-8", errors="replace",
                          check=True).stdout.strip()


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__)
        return 2
    root = Path(argv[1]).expanduser().resolve()
    if _git(root, "status", "--porcelain", "--", "public/design"):
        print("refusing: public/design has uncommitted changes, so no commit describes them")
        return 1
    commit = _git(root, "log", "-1", "--format=%h", "--", "public/design")
    hashes = []
    for name in FILES:
        shutil.copyfile(root / "public" / "design" / name, DEST / name)
        hashes.append(f"{hashlib.sha256((DEST / name).read_bytes()).hexdigest()}  {name}")
    # encoding="utf-8" is load-bearing, not style: on Windows write_text()
    # defaults to the ANSI code page, so the en dash in the size table landed on
    # disk as a lone 0xa8 byte and test_sync_design_copies_and_records, which
    # reads the file back as UTF-8, failed with UnicodeDecodeError.
    (DEST / "SOURCE.md").write_text(
        SOURCE.format(commit=commit, hashes="\n".join(hashes)), encoding="utf-8")
    print(f"copied {', '.join(FILES)} from {commit}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
