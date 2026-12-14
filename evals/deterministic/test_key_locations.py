"""The setup page says where Lingxi looked for a model key (spec 013).

WHY THIS EXISTS. On 2026-10-04 the maintainer opened the dashboard from a git worktree
that had no .env. His keys sat in the main checkout's .env, and ~/.lingxi-agent/.env
held no provider key. The page said "Pick a provider and paste an API key ...
The key is written to .env on this machine" and named no place it had looked.

Each case here builds that kind of layout in a temporary folder and checks one
property: the places come in the order they win, presence is reported without
a value, a file Lingxi does not read is only said to exist, the gate shows only
when no place holds a key, and a pasted key goes to <home>/.env when the folder
has no .env of its own.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from lingxi import config, integrations
from lingxi.key_locations import cli_lines, model_key_locations

ROOT = Path(__file__).resolve().parents[2]
SETUP = ROOT / "lingxi" / "ops" / "static" / "js" / "setup.js"
def _p(text: str) -> str:
    """A displayed path with one separator, for comparing across platforms.

    These tests are about WHICH file the report names, in what order — not how
    the platform spells it. Windows shows an absolute path (tilde() says why)
    and POSIX shows ~; both are compared by their tail.
    """
    return str(text).replace("\\", "/")


SECRET = "sk-ant-never-shown-0123456789"


def _seans_layout(tmp_path: Path) -> SimpleNamespace:
    """A worktree with no .env, a ~/.lingxi-agent/.env without a provider key, and a
    main checkout whose .env holds one: the maintainer's machine on 2026-10-04."""
    user_home = tmp_path / "u"
    harness = user_home / "Developer" / "lingxi-agent-harness"
    main, worktree = harness / "lingxi-agent", harness / "lingxi-agent-local7777"
    (main / ".git" / "worktrees" / "lingxi-agent-local7777").mkdir(parents=True)
    (main / ".env").write_text(f"ANTHROPIC_API_KEY={SECRET}\n")
    worktree.mkdir()
    (worktree / ".git").write_text(
        f"gitdir: {main / '.git' / 'worktrees' / 'lingxi-agent-local7777'}\n")
    (user_home / ".lingxi-agent").mkdir()
    (user_home / ".lingxi-agent" / ".env").write_text("TYPESAFE_API_KEY=not-a-model-key\n")
    return SimpleNamespace(user_home=user_home, main=main, worktree=worktree)


def _report(layout: SimpleNamespace, env: dict | None = None,
            startup: frozenset[str] = frozenset()) -> dict:
    return model_key_locations(cwd=layout.worktree, env=env or {},
                               user_home=layout.user_home, startup_names=startup)


def test_places_come_in_the_order_they_win(tmp_path):
    """Environment variables beat the folder's .env, which beats <home>/.env:
    load_dotenv never overrides a name that is already set."""
    report = _report(_seans_layout(tmp_path))
    wheres = [_p(place["where"]) for place in report["places"]]
    assert len(wheres) == 3, wheres
    assert wheres[0] == "Environment variables"
    assert wheres[1].endswith("Developer/lingxi-agent-harness/lingxi-agent-local7777/.env"), wheres
    assert wheres[2].endswith("/.lingxi-agent/.env"), wheres


def test_seans_layout_reads_as_it_was(tmp_path):
    layout = _seans_layout(tmp_path)
    report = _report(layout)
    states = [place["state"] for place in report["places"]]
    assert states == ["no model key.",
                      "not found, and no folder above it has a .env.",
                      "found, with no model key in it."]
    assert report["intro"].endswith("and found none:")
    # The main checkout's .env is named, and so is where to copy the line.
    assert len(report["unread"]) == 1
    hint = _p(report["unread"][0])
    assert "git worktree" in hint
    assert hint.endswith("Developer/lingxi-agent-harness/lingxi-agent/.env, and Lingxi does not read that file from here. "
                         "If your key is in that file, start Lingxi in "
                         "Developer/lingxi-agent-harness/lingxi-agent, or copy the key's line into "
                         + _p(layout.user_home / ".lingxi-agent" / ".env") + ".") or (
        "Developer/lingxi-agent-harness/lingxi-agent/.env" in hint and hint.endswith(".env.")), hint
    # POSIX abbreviates a path under the home folder to `~/...`, Windows shows
    # it whole (see _p), so both spellings of the same place are accepted.
    assert (_p(layout.user_home / ".lingxi-agent" / ".env") in hint
            or "~/.lingxi-agent/.env" in hint), hint
    # Nothing was found, so the paste goes to the home .env.
    assert _p(report["save_to"]).endswith("/.lingxi-agent/.env")
    assert "from any folder" in report["save_note"]


def test_presence_is_reported_without_the_value(tmp_path):
    layout = _seans_layout(tmp_path)
    (layout.user_home / ".lingxi-agent" / ".env").write_text(f"ANTHROPIC_API_KEY={SECRET}\n")
    report = _report(layout, env={"ANTHROPIC_API_KEY": SECRET})
    assert report["places"][2]["state"] == "found, with a model key in it."
    assert report["places"][2]["has_key"] is True
    assert SECRET not in json.dumps(report)
    assert SECRET not in "\n".join(cli_lines(report))


def test_the_environment_counts_only_names_set_before_any_env_loaded(tmp_path):
    """After the .env files load, os.environ holds their keys too. Only the
    names recorded before loading count as environment variables."""
    layout = _seans_layout(tmp_path)
    from_shell = _report(layout, env={"ANTHROPIC_API_KEY": "x"},
                         startup=frozenset({"ANTHROPIC_API_KEY"}))
    assert from_shell["places"][0] == {"where": "Environment variables", "path": False,
                                       "state": "a model key is set.", "has_key": True}
    from_file = _report(layout, env={"ANTHROPIC_API_KEY": "x"})
    assert from_file["places"][0]["has_key"] is False
    # The real record holds names only.
    assert all(isinstance(name, str) for name in config.STARTUP_ENV_NAMES)


def test_a_file_lingxi_does_not_read_is_only_said_to_exist(tmp_path):
    """The main checkout's .env holds a key, and the report still claims only
    that the file exists: Lingxi never opens a .env it does not load."""
    report = _report(_seans_layout(tmp_path))
    hint = report["unread"][0]
    assert "If your key is in that file" in hint
    assert "has a model key" not in hint and "with a model key" not in hint
    assert not any(place["has_key"] for place in report["places"])


def test_a_legacy_folder_env_is_named_when_home_is_elsewhere(tmp_path):
    layout = _seans_layout(tmp_path)
    (layout.worktree / ".lingxi-agent").mkdir()
    (layout.worktree / ".lingxi-agent" / ".env").write_text("OPENAI_API_KEY=x\n")
    report = _report(layout)
    unread = [_p(line) for line in report["unread"]]
    assert any("/.lingxi-agent/.env exists" in line and ".lingxi-agent/.env" in line for line in unread), unread


def test_a_key_edited_in_after_start_asks_for_a_restart(tmp_path):
    layout = _seans_layout(tmp_path)
    (layout.user_home / ".lingxi-agent" / ".env").write_text("ANTHROPIC_API_KEY=x\n")
    assert "Restart Lingxi" in _report(layout, env={})["restart"]
    assert _report(layout, env={"ANTHROPIC_API_KEY": "x"})["restart"] == ""


def _provider_configured(cwd: Path, home: Path) -> bool:
    """Start a fresh Lingxi in `cwd` with `home` and no provider key in the
    environment, and ask whether any provider card reads as configured: the
    exact test the setup gate (setup.js needsSetup) applies."""
    env = {k: v for k, v in os.environ.items()
           if k not in {p.key_env for p in integrations.PROVIDERS.values()}}
    env.update({"LINGXI_HOME": str(home), "PYTHONPATH": str(ROOT)})
    out = subprocess.run(
        [sys.executable, "-c",
         ("from lingxi.integrations import list_providers\n"
          "print(any(v.fields[0].configured for v in list_providers()))")],
        cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", check=True).stdout.strip()
    return out == "True"


def test_the_gate_shows_only_when_no_place_holds_a_key(tmp_path):
    cwd, home = tmp_path / "anywhere", tmp_path / "home"
    cwd.mkdir()
    home.mkdir()
    assert _provider_configured(cwd, home) is False
    (home / ".env").write_text("ANTHROPIC_API_KEY=sk-home\n")
    assert _provider_configured(cwd, home) is True


@pytest.fixture
def save_env(monkeypatch, tmp_path):
    """A dashboard save in an empty folder, with a throwaway home and no real
    probe, rebuild or network call."""
    folder, home = tmp_path / "folder", tmp_path / "home"
    folder.mkdir()
    monkeypatch.chdir(folder)
    monkeypatch.setenv("LINGXI_HOME", str(home))
    for name in ("ANTHROPIC_API_KEY", "LINGXI_PROVIDER", "LINGXI_MODEL", "LINGXI_SMALL_MODEL"):
        monkeypatch.setenv(name, "")
    monkeypatch.setattr(integrations, "_provider_probe", lambda values: None)
    from lingxi.ops import browser_agent

    monkeypatch.setattr(browser_agent, "current", lambda: None)
    return SimpleNamespace(folder=folder, home=home)


def test_a_save_with_no_folder_env_goes_to_the_home_env(save_env):
    result = integrations.apply_provider("anthropic", key="sk-test-home", activate=False)
    assert result.ok, result.error
    target = save_env.home / ".env"
    assert "ANTHROPIC_API_KEY" in target.read_text(encoding="utf-8")
    # File modes are a POSIX idea: on Windows every file reports one mode and
    # os.chmod cannot narrow it, so the assertion would fail on a correct save.
    if os.name != "nt":
        assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert not (save_env.folder / ".env").exists()


def test_a_save_with_a_folder_env_goes_to_that_file(save_env):
    """Spec 002: the folder's .env loads first and wins, so a save written to
    the home file could be hidden by it. The save goes where it will be read."""
    (save_env.folder / ".env").write_text("LINGXI_PROVIDER=anthropic\n")
    result = integrations.apply_provider("anthropic", key="sk-test-folder", activate=False)
    assert result.ok, result.error
    assert "ANTHROPIC_API_KEY" in (save_env.folder / ".env").read_text(encoding="utf-8")
    assert not (save_env.home / ".env").exists()


def test_every_writer_uses_the_one_rule():
    """Three places used to call find_dotenv themselves, each falling back to
    ./.env. One rule now decides where a save goes."""
    for rel in ("lingxi/integrations.py", "lingxi/ops/settings_api.py",
                "lingxi/ops/judgment_arena.py"):
        source = (ROOT / rel).read_text(encoding="utf-8")
        assert 'or ".env"' not in source, rel
        assert "find_dotenv(usecwd=True)" not in source, rel


def test_the_setup_page_renders_the_places_and_the_target():
    source = SETUP.read_text(encoding="utf-8")
    assert "d.key_locations" in source
    for field in ("kl.intro", "kl.places", "kl.unread", "kl.restart", "kl.save_note"):
        assert field in source, field
    assert "The key is written to <code>.env</code> on this" not in source


def test_lingxi_connections_prints_the_model_key_lines(monkeypatch, tmp_path, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "home"))
    integrations.cli_main()
    out = capsys.readouterr().out
    assert "Model key" in out
    assert "Environment variables:" in out
    # rich wraps a long path at the terminal width, so the sentence is compared
    # with whitespace removed — the wrap is a rendering detail, not the claim.
    compact = "".join(out.split())
    assert "".join(str(tmp_path / "home" / ".env").split()) in compact, out
