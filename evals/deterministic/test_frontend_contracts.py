"""DETERMINISTIC EVAL — bridge the Node frontend contract tests into pytest.

The dashboard has no build step and no browser in CI, but the classic scripts
under `lingxi/ops/static/js/` are exercised by `desktop/tests/*.test.mjs` with
Node's built-in test runner. When a `node` binary is available on PATH, run the
whole suite here so `pytest evals/deterministic` is the single gate.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_node_frontend_contract_suite():
    node = shutil.which("node")
    if not node:
        return  # Node is optional for the Python-only gate.
    tests = sorted((ROOT / "desktop" / "tests").glob("*.test.mjs"))
    assert tests, "desktop/tests has no *.test.mjs files to run"
    proc = subprocess.run(
        [node, "--test", *[str(p) for p in tests]],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        check=False,
    )
    assert proc.returncode == 0, (
        "Node frontend contract tests failed\n"
        f"command: {node} --test {' '.join(str(p) for p in tests)}\n"
        f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    )
