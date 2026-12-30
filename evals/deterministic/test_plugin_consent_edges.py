"""Consent is time-bound and includes how an installed program is run."""

from __future__ import annotations

import os

import pytest

from lingxi.plugins import cli, store


def test_a_full_plan_token_expires_like_a_digest_approval(tmp_path):
    digest = "a" * 64
    home = tmp_path / "home"
    store.save_plan(home, {
        "id": "0123456789abcdef", "operation": "install", "target": "plug",
        "key": "plug@market", "digest": digest, "created_at": 0,
    })
    plan, _message = cli._pending_plan(
        home, f"0123456789abcdef:{digest}", "install", target="plug")
    assert plan is None
    assert store.read_plan(home, "0123456789abcdef") is None


@pytest.mark.skipif(os.name == "nt", reason="POSIX executable bits")
def test_executable_bits_are_part_of_the_approved_digest(tmp_path):
    root = tmp_path / "plugin"
    root.mkdir()
    helper = root / "helper.sh"
    helper.write_text("#!/bin/sh\n", encoding="utf-8")
    os.chmod(helper, 0o644)
    plain = store.release_digest(root)
    os.chmod(helper, 0o755)
    executable = store.release_digest(root)
    assert executable != plain
