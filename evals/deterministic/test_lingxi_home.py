"""DETERMINISTIC EVAL — where Lingxi keeps its memory (spec 002, lingxi-agent#249).

Lingxi keeps its memory in ~/.lingxi-agent, so the same assistant answers from every
folder. A person whose memory is still in a folder's ./.lingxi-agent keeps that memory
until they copy it: Lingxi must never silently switch which memory answers.

On 2026-10-01 a maintainer's machine had a ~/.lingxi-agent folder holding two
unrelated files and no state.db, while the real memory sat in a repo's
./.lingxi-agent. A rule that checked for the ~/.lingxi-agent folder would have switched that
person to an empty memory. These cases pin the rule that checks for state.db.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from lingxi import config
from lingxi.config import (
    COPY_COMMAND,
    COPY_COMMAND_WINDOWS,
    copy_command,
    describe_home,
    home_notice,
    resolve_home,
)


def _layout(tmp_path: Path, *, legacy_db: bool, global_dir: bool, global_db: bool):
    cwd, user_home = tmp_path / "project", tmp_path / "user"
    cwd.mkdir()
    user_home.mkdir()
    if legacy_db:
        (cwd / ".lingxi-agent").mkdir()
        (cwd / ".lingxi-agent" / "state.db").write_text("legacy")
    if global_dir or global_db:
        (user_home / ".lingxi-agent").mkdir()
        (user_home / ".lingxi-agent" / "message.txt").write_text("unrelated")
    if global_db:
        (user_home / ".lingxi-agent" / "state.db").write_text("global")
    return cwd, user_home


def test_a_new_user_gets_lingxi_in_their_home_folder(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=False, global_db=False)
    choice = resolve_home(env={}, cwd=cwd, user_home=user_home)
    assert choice == config.HomeChoice(user_home / ".lingxi-agent", "global")
    assert home_notice(env={}, cwd=cwd, user_home=user_home) == ""


def test_lingxi_home_wins_over_everything(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=True, global_dir=True, global_db=True)
    choice = resolve_home(env={"LINGXI_HOME": str(tmp_path / "x")}, cwd=cwd, user_home=user_home)
    assert choice == config.HomeChoice(tmp_path / "x", "LINGXI_HOME")


def test_a_legacy_folder_keeps_answering_and_prints_the_copy_command(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=True, global_dir=False, global_db=False)
    assert resolve_home(env={}, cwd=cwd, user_home=user_home) == config.HomeChoice(cwd / ".lingxi-agent", "legacy")
    notice = home_notice(env={}, cwd=cwd, user_home=user_home)
    assert "Lingxi is using ./.lingxi-agent" in notice
    assert copy_command() in notice
    assert COPY_COMMAND == "mkdir -p ~/.lingxi-agent && cp -R ./.lingxi-agent/. ~/.lingxi-agent/"


def test_each_platform_gets_its_own_copy_command():
    assert copy_command(windows=False) == COPY_COMMAND
    assert copy_command(windows=True) == COPY_COMMAND_WINDOWS
    assert "New-Item" in COPY_COMMAND_WINDOWS and "Copy-Item" in COPY_COMMAND_WINDOWS
    assert ".lingxi-agent" in COPY_COMMAND_WINDOWS


def test_a_home_folder_without_state_db_does_not_hide_legacy_memory(tmp_path):
    """The 2026-10-01 layout: ~/.lingxi-agent exists, holds no state.db."""
    cwd, user_home = _layout(tmp_path, legacy_db=True, global_dir=True, global_db=False)
    assert resolve_home(env={}, cwd=cwd, user_home=user_home).rule == "legacy"


def test_the_printed_command_copies_into_home_without_nesting(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=True, global_dir=True, global_db=False)
    (cwd / ".lingxi-agent" / "memory").mkdir()
    (cwd / ".lingxi-agent" / "memory" / "1.md").write_text("one", encoding="utf-8")
    (user_home / ".lingxi-agent" / "memory").mkdir()
    (user_home / ".lingxi-agent" / "memory" / "2.md").write_text("two", encoding="utf-8")
    command = copy_command()
    env = {**os.environ, "HOME": str(user_home), "USERPROFILE": str(user_home)}
    if os.name == "nt":
        shell = shutil.which("pwsh") or shutil.which("powershell")
        if shell is None:
            pytest.skip("no PowerShell on PATH to execute the Windows copy hint")
        subprocess.run([shell, "-NoProfile", "-NonInteractive", "-Command", command],
                       cwd=cwd, check=True, env=env, timeout=90)
    else:
        shell = shutil.which("sh")
        if shell is None:
            pytest.skip("no POSIX sh on PATH to execute the POSIX copy hint")
        subprocess.run([shell, "-c", command], cwd=cwd, check=True, env=env, timeout=60)
    assert (user_home / ".lingxi-agent" / "state.db").read_text(encoding="utf-8") == "legacy"
    assert (user_home / ".lingxi-agent" / "message.txt").exists()
    assert (user_home / ".lingxi-agent" / "memory" / "1.md").read_text(encoding="utf-8") == "one"
    assert (user_home / ".lingxi-agent" / "memory" / "2.md").read_text(encoding="utf-8") == "two"
    assert not (user_home / ".lingxi-agent" / ".lingxi-agent").exists()
    assert not (user_home / ".lingxi-agent" / "memory" / "memory").exists()
    assert (cwd / ".lingxi-agent" / "state.db").exists(), "the copy must leave the original in place"
    assert resolve_home(env={}, cwd=cwd, user_home=user_home).rule == "global"


def test_once_both_exist_home_wins_and_the_old_folder_is_named(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=True, global_dir=True, global_db=True)
    assert resolve_home(env={}, cwd=cwd, user_home=user_home) == config.HomeChoice(user_home / ".lingxi-agent", "global")
    assert "ignoring ./.lingxi-agent" in home_notice(env={}, cwd=cwd, user_home=user_home)


def test_running_from_the_home_folder_itself_prints_nothing(tmp_path):
    user_home = tmp_path / "user"
    (user_home / ".lingxi-agent").mkdir(parents=True)
    (user_home / ".lingxi-agent" / "state.db").write_text("global")
    assert resolve_home(env={}, cwd=user_home, user_home=user_home).rule == "global"
    assert home_notice(env={}, cwd=user_home, user_home=user_home) == ""


def _fake_home(monkeypatch, path: Path) -> None:
    """Point `Path.home()` at a throwaway folder on every platform.

    POSIX reads HOME; Windows reads USERPROFILE and ignores HOME entirely, so
    setting HOME alone left these tests resolving to the developer's real
    home folder (C:/Users/<name>) — passing on a Mac, failing on Windows, and (worse)
    touching a real memory folder while saying it was using a temp one.
    """
    monkeypatch.setenv("HOME", str(path))
    if os.name == "nt":
        monkeypatch.setenv("USERPROFILE", str(path))


def test_settings_uses_the_resolved_home(tmp_path, monkeypatch):
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=False, global_db=False)
    monkeypatch.delenv("LINGXI_HOME", raising=False)
    _fake_home(monkeypatch, user_home)
    monkeypatch.chdir(cwd)
    assert config.Settings().home == user_home / ".lingxi-agent"


def test_describe_home_names_the_rule(tmp_path):
    assert "set by LINGXI_HOME" in describe_home(config.HomeChoice(tmp_path, "LINGXI_HOME"))
    assert "older memory in this folder" in describe_home(config.HomeChoice(tmp_path, "legacy"))
    assert "default" in describe_home(config.HomeChoice(tmp_path, "global"))


def test_evals_never_resolve_to_a_real_home():
    """evals/conftest.py points every test at a throwaway home."""
    home = Path(os.environ["LINGXI_HOME"]).resolve()
    assert home != (Path.home() / ".lingxi-agent").resolve()
    assert home != (Path.cwd() / ".lingxi-agent").resolve()


# --- Task 2: a global install finds its key in <home>/.env from any folder.
# config.py loads .env files at import, so each case runs in a fresh process.

def _import_config_in(cwd: Path, user_home: Path) -> dict:
    script = (
        "import json, os\n"
        "from lingxi import config\n"
        "print(json.dumps({'key': os.environ.get('ANTHROPIC_API_KEY', ''),\n"
        "                  'cwd_env': config.DOTENV_PATH,\n"
        "                  'home_env': config.HOME_DOTENV_PATH}))\n"
    )
    env = {k: v for k, v in os.environ.items() if k not in ("LINGXI_HOME", "ANTHROPIC_API_KEY")}
    env["HOME"] = str(user_home)
    if os.name == "nt":
        env["USERPROFILE"] = str(user_home)   # Path.home() reads this one on Windows
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2])
    out = subprocess.run([sys.executable, "-c", script], cwd=cwd, env=env,
                         capture_output=True, text=True, encoding="utf-8", check=True)
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_a_key_in_the_home_env_is_found_from_an_unrelated_folder(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=True, global_db=True)
    (user_home / ".lingxi-agent" / ".env").write_text("ANTHROPIC_API_KEY=from-home\n")
    seen = _import_config_in(cwd, user_home)
    assert seen["key"] == "from-home"
    assert seen["home_env"] == str(user_home / ".lingxi-agent" / ".env")
    assert seen["cwd_env"] == ""


def test_the_working_directory_env_wins_over_the_home_env(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=True, global_db=True)
    (user_home / ".lingxi-agent" / ".env").write_text("ANTHROPIC_API_KEY=from-home\n")
    (cwd / ".env").write_text("ANTHROPIC_API_KEY=from-cwd\n")
    assert _import_config_in(cwd, user_home)["key"] == "from-cwd"


def test_the_working_directory_env_can_choose_the_home(tmp_path):
    """LINGXI_HOME set in the folder's .env decides which home's .env is read."""
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=False, global_db=False)
    other = tmp_path / "other-home"
    other.mkdir()
    (other / ".env").write_text("ANTHROPIC_API_KEY=from-other\n")
    (cwd / ".env").write_text(f"LINGXI_HOME={other}\n")
    seen = _import_config_in(cwd, user_home)
    assert seen["key"] == "from-other"
    assert seen["home_env"] == str(other / ".env")


def test_the_no_key_message_points_at_the_home_env_when_no_env_exists(monkeypatch, tmp_path):
    from lingxi.loop import models
    monkeypatch.setattr(config, "DOTENV_PATH", "")
    monkeypatch.setattr(config, "HOME_DOTENV_PATH", "")
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "h"))
    msg = models._no_key_message("anthropic", "ANTHROPIC_API_KEY")
    assert "No .env found" in msg
    assert str(tmp_path / "h" / ".env") in msg
    assert "from any folder" in msg


def test_the_no_key_message_names_the_home_env_it_read(monkeypatch, tmp_path):
    from lingxi.loop import models
    monkeypatch.setattr(config, "DOTENV_PATH", "")
    monkeypatch.setattr(config, "HOME_DOTENV_PATH", str(tmp_path / "h" / ".env"))
    msg = models._no_key_message("anthropic", "ANTHROPIC_API_KEY")
    assert f"Add it to {tmp_path / 'h' / '.env'}" in msg


# --- Task 3: `lingxi mcp` reads the same home as the rest of Lingxi. It used to
# hard-code ./.lingxi-agent and ignore LINGXI_HOME, so its tokens could land in a second home.

def test_lingxi_mcp_lists_the_same_home_as_settings(tmp_path, monkeypatch):
    from lingxi.tools import mcp_cli
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path / "h"))
    seen = []
    monkeypatch.setattr(mcp_cli, "_list", lambda home: seen.append(home) or 0)
    assert mcp_cli.cli_main([]) == 0
    assert seen == [config.Settings().home] == [tmp_path / "h"]


def test_lingxi_mcp_has_no_home_of_its_own():
    from lingxi.tools import mcp_cli
    assert not hasattr(mcp_cli, "LINGXI_HOME")


# --- Task 4: the maintainers' reset script cannot reach a person's real ~/.lingxi-agent.
# demo_seed wipes memory (after a backup). Run without LINGXI_HOME from a folder
# with no ./.lingxi-agent, it would now resolve to ~/.lingxi-agent, so it refuses.

def _run_demo_seed(cwd: Path, user_home: Path, lingxi_home: str | None):
    env = {k: v for k, v in os.environ.items() if k != "LINGXI_HOME"}
    env["HOME"] = str(user_home)
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2])
    if lingxi_home:
        env["LINGXI_HOME"] = lingxi_home
    script = Path(__file__).resolve().parents[2] / "scripts" / "demo_seed.py"
    return subprocess.run([sys.executable, str(script), "--yes"], cwd=cwd, env=env,
                          capture_output=True, text=True, encoding="utf-8", check=False)


def test_demo_seed_refuses_to_reset_the_global_home(tmp_path):
    cwd, user_home = _layout(tmp_path, legacy_db=False, global_dir=True, global_db=True)
    result = _run_demo_seed(cwd, user_home, lingxi_home=None)
    assert result.returncode == 2
    assert "LINGXI_HOME" in result.stdout
    assert (user_home / ".lingxi-agent" / "state.db").read_text(encoding="utf-8") == "global"
    assert not list(user_home.glob(".lingxi.bak-*"))


def test_makefile_pins_the_maintainers_home_to_the_repo():
    makefile = (Path(__file__).resolve().parents[2] / "Makefile").read_text(encoding="utf-8")
    assert "export LINGXI_HOME ?= $(CURDIR)/.lingxi" in makefile
