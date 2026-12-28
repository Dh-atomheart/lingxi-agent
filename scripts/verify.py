"""Run the local deterministic baseline: lint, static checks and both test tiers."""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _run(label: str, command: list[str]) -> bool:
    print(f"\n==> {label}", flush=True)
    result = subprocess.run(command, cwd=ROOT, check=False)
    if result.returncode != 0:
        print(f"FAILED: {label} (exit {result.returncode})", flush=True)
        return False
    print(f"ok: {label}", flush=True)
    return True


def _node_tests() -> bool:
    node = shutil.which("node")
    if node is None:
        print("FAILED: Node.js is not on PATH; install Node 22+ to run desktop tests.",
              flush=True)
        return False
    tests = sorted((ROOT / "desktop" / "tests").glob("*.test.mjs"))
    if not tests:
        print("FAILED: no desktop/tests/*.test.mjs files found", flush=True)
        return False
    # Explicit paths avoid relying on a shell to expand a glob on Windows.
    names = [str(path.relative_to(ROOT)) for path in tests]
    return _run("Desktop Node tests", [node, "--test", *names])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run Lingxi's local deterministic verification baseline.")
    parser.add_argument("--node-only", action="store_true",
                        help="run only the desktop/tests Node suite (used by CI)")
    args = parser.parse_args(argv)
    if args.node_only:
        return 0 if _node_tests() else 1

    steps = [
        ("Ruff", [sys.executable, "-m", "ruff", "check", "lingxi", "evals", "scripts"]),
        ("Validate skills", [sys.executable, "scripts/validate_skills.py"]),
        ("Check .env.example", [sys.executable, "scripts/generate_env_example.py", "--check"]),
        ("Python deterministic evals",
         [sys.executable, "-m", "pytest", "-q", "evals/deterministic"]),
    ]
    for label, command in steps:
        if not _run(label, command):
            return 1
    return 0 if _node_tests() else 1


if __name__ == "__main__":
    raise SystemExit(main())
