"""DETERMINISTIC EVAL — nothing decodes text with the machine's default code page.

This is the eval the Windows breakage should have had. `subprocess.run(...,
text=True)` without `encoding=` decodes the child's output with
`locale.getpreferredencoding()`, which is cp936 on a Chinese Windows and
cp1252 on an English one — never UTF-8. A tool that prints UTF-8 arrives as
mojibake, and an assertion that reads `"claude-sonnet-5 · 12.4k in"` fails with
a diff nobody can read (`·` came back as two replacement characters). Eleven
evals failed on a correct Windows checkout for this and one other reason, and
none of them failed on Linux, so CI was green while the platform the README
promises was broken.

`Path.write_text` / `read_text` have the same default and the same trap, seen
in `scripts/sync_design.py`: an en dash in a copied table was written as a lone
0xa8 byte and the test that reads the file back failed with
UnicodeDecodeError.

The rule this enforces: text crossing a process or a file boundary names its
encoding. Two things are exempt on purpose — `Path` text IO inside
`evals/deterministic/` (fixtures write ASCII into `tmp_path` by the hundred;
the subprocess half still covers them whenever a child is involved), and
`open()`, because there the encoding is often the point (`newline=""`, binary
mode).
"""

from __future__ import annotations

import ast
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

# Every tree a contributor may edit. `examples/` is teaching material and ships
# nowhere, so it is not policed here.
TREES = ("lingxi", "evals", "scripts")

# The calls that take a text mode. `check_output` and friends take it too.
SUBPROCESS = {"run", "Popen", "call", "check_call", "check_output"}


def _calls(path: Path):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            name = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
            yield node, name, {k.arg for k in node.keywords if k.arg}


def _py_files(tree: str):
    yield from sorted((REPO / tree).rglob("*.py"))


def test_text_mode_subprocess_names_its_encoding():
    offenders = []
    for tree in TREES:
        for path in _py_files(tree):
            for node, name, keywords in _calls(path):
                if name not in SUBPROCESS:
                    continue
                text_mode = "universal_newlines" in keywords or any(
                    k.arg == "text" and isinstance(k.value, ast.Constant) and k.value.value is True
                    for k in node.keywords
                )
                if text_mode and "encoding" not in keywords:
                    offenders.append(f"{path.relative_to(REPO)}:{node.lineno}")
    assert not offenders, (
        "text-mode subprocess without encoding=: pass encoding=\"utf-8\" "
        "(and errors=\"replace\" for a tool's own output), or the child's UTF-8 "
        "is decoded with the machine's ANSI code page:\n  " + "\n  ".join(offenders)
    )


def test_product_code_names_the_encoding_of_text_files():
    """Only lingxi/ and scripts/: test fixtures write ASCII into tmp_path."""
    offenders = []
    for tree in ("lingxi", "scripts"):
        for path in _py_files(tree):
            for node, name, keywords in _calls(path):
                if name in {"read_text", "write_text"} and "encoding" not in keywords:
                    offenders.append(f"{path.relative_to(REPO)}:{node.lineno}")
    assert not offenders, (
        "text file read/written without encoding=: pass encoding=\"utf-8\", "
        "or Windows writes it in cp936 and the reader of a UTF-8 file fails:\n  "
        + "\n  ".join(offenders)
    )
