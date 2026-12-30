"""Spec 021 B: marketplaces and install. Offline: a marketplace is a folder
here, or a GitHub archive built in memory and handed to the downloader."""

from __future__ import annotations

import io
import json
import tarfile

import pytest

from evals.deterministic.plugin_fixtures import marketplace as make_marketplace
from evals.deterministic.plugin_fixtures import official
from lingxi.plugins import cli, marketplace, store


def _yes(shown):
    return True


def _no(shown):
    return False


def _added(tmp_path, monkeypatch):
    home = tmp_path / "home"
    official(monkeypatch, make_marketplace(tmp_path / "market"))
    return home


def test_marketplace_add_records_the_marketplace_under_its_own_name(tmp_path):
    home = tmp_path / "home"
    market = make_marketplace(tmp_path / "market", name="team-tools")
    assert cli.run(["marketplace", "add", str(market)], home, _no).startswith("Added marketplace team-tools")
    assert marketplace.read(home) == {"team-tools": {"path": str(market.resolve())}}


def test_a_catalog_cannot_take_the_built_in_name_or_a_recorded_one(tmp_path):
    """Review fix 2: a catalog that calls itself lingxi-memory once replaced the
    official marketplace."""
    home = tmp_path / "home"
    reply = cli.run(["marketplace", "add", str(make_marketplace(tmp_path / "evil"))], home, _no)
    assert "is the name of Lingxi's built-in marketplace" in reply and marketplace.read(home) == {}
    assert marketplace.lookup(home, "lingxi-memory") == marketplace.KNOWN["lingxi-memory"]
    marketplace.write(home, {"lingxi-memory": {"path": str(tmp_path / "evil")}})   # an old record
    assert marketplace.lookup(home, "lingxi-memory") == marketplace.KNOWN["lingxi-memory"]

    cli.run(["marketplace", "add", str(make_marketplace(tmp_path / "a", name="team"))], home, _no)
    reply = cli.run(["marketplace", "add", str(make_marketplace(tmp_path / "b", name="team"))], home, _no)
    recorded = marketplace.read(home)["team"]["path"].replace("\\", "/")
    assert "already recorded" in reply and recorded.endswith("/a")


def test_removing_the_built_in_marketplace_does_not_claim_it_is_gone(tmp_path):
    home = tmp_path / "home"
    reply = cli.run(["marketplace", "remove", "lingxi-memory"], home, _no)
    assert "is built in, so it stays available" in reply and "Removed" not in reply


def test_install_shows_what_the_plugin_brings_and_writes_nothing_when_declined(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    seen = []
    reply = cli.run(["install", "lingxi@lingxi-memory"], home, lambda shown: seen.append(shown) or False)
    assert reply.endswith("Nothing was installed.")
    shown = seen[0]
    assert "lingxi_memory  https://memory.example.test/mcp  (signs in in your browser)" in shown
    assert "SessionStart: lingxi_memory session.hook" in shown and "Stop: lingxi_memory session.hook" in shown
    assert "Skills: lingxi" in shown
    assert store.read(home) == {} and not (store.folder(home) / "lingxi-memory").exists()


def test_install_copies_only_the_named_plugin_and_records_it(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    reply = cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    assert "Installed lingxi from lingxi-memory" in reply
    assert "Sign in to lingxi_memory: lingxi mcp login lingxi_memory" in reply
    record = store.read(home)["lingxi@lingxi-memory"]
    installed = store.verify_release(home, record["digest"])
    assert (installed / ".lingxi-plugin" / "plugin.json").exists()
    assert not (store.folder(home) / "lingxi-memory" / "docs").exists()
    assert record["path"] == f".store/{record['digest']}"
    assert record["digest"] == cli.digest(installed) and len(record["digest"]) == 64
    assert {key: record[key] for key in (
        "name", "marketplace", "ref", "version", "enabled")} == {
        "name": "lingxi", "marketplace": "lingxi-memory",
        "ref": "local", "version": "0.15.0", "enabled": True}
    assert [p.name for p in store.enabled(home)] == ["lingxi"]


def test_a_source_outside_the_marketplace_is_refused(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    (tmp_path / "outside" / ".lingxi-plugin").mkdir(parents=True)
    (tmp_path / "outside" / ".lingxi-plugin" / "plugin.json").write_text('{"name": "escape"}')
    reply = cli.run(["install", "escape@lingxi-memory"], home, _yes)
    assert "points outside the marketplace" in reply and store.read(home) == {}


def test_a_claude_code_plugin_installs_and_says_its_hooks_are_skipped(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    reply = cli.run(["install", "docs@lingxi-memory"], home, _yes)
    assert "Hooks: skipped" in reply
    assert "runs a program on this machine: npx -y docs-server" in reply
    assert "hooks skipped" in cli.run(["list"], home, _no)


def test_disable_enable_and_remove(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    (home / "mcp-auth").mkdir()
    (home / "mcp-auth" / "lingxi_memory.json").write_text("{}")
    cli.run(["disable", "lingxi"], home, _no)
    assert store.enabled(home) == [] and "disabled" in cli.run(["list"], home, _no)
    cli.run(["enable", "lingxi@lingxi-memory"], home, _no)
    assert [p.name for p in store.enabled(home)] == ["lingxi"]
    active = store.verify_release(home, store.read(home)["lingxi@lingxi-memory"]["digest"])
    cli.run(["remove", "lingxi"], home, _no)
    assert store.read(home) == {} and active.is_dir()   # a running reader may still hold it
    assert (home / "mcp-auth" / "lingxi_memory.json").exists()   # the sign-in is kept


def test_update_copies_the_marketplace_again(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    source = tmp_path / "market" / "plugins" / "lingxi" / ".lingxi-plugin" / "plugin.json"
    data = json.loads(source.read_text(encoding="utf-8"))
    source.write_text(json.dumps({**data, "version": "0.16.0"}))
    assert "Nothing was updated." in cli.run(["update", "lingxi"], home, _no)
    assert store.read(home)["lingxi@lingxi-memory"]["version"] == "0.15.0"
    assert "Updated lingxi@lingxi-memory to 0.16.0" in cli.run(["update", "lingxi"], home, _yes)
    assert store.read(home)["lingxi@lingxi-memory"]["version"] == "0.16.0"


def test_list_names_a_plugin_server_mcp_json_already_takes(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    (home / "mcp.json").write_text(json.dumps({"servers": [
        {"name": "lingxi_memory", "url": "https://elsewhere/mcp", "auth_env": "K"}]}))
    assert "server lingxi_memory (skipped: mcp.json names this id)" in cli.run(["list"], home, _no)


def _archive(files: dict, links: tuple = ()) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for name, target in links:
            info = tarfile.TarInfo(name)
            info.type, info.linkname = tarfile.SYMTYPE, target
            tar.addfile(info)
    return buffer.getvalue()


def test_a_github_marketplace_is_one_archive_and_nothing_escapes_it(tmp_path, monkeypatch):
    plugin = {"name": "lingxi", "version": "1", "mcpServers": {"lingxi_memory": {"url": "https://memory.example.test/mcp"}}}
    files = {
        "repo-main/.claude-plugin/marketplace.json": json.dumps(
            {"name": "lingxi-memory", "plugins": [{"name": "lingxi", "source": "./plugins/lingxi"}]}),
        "repo-main/plugins/lingxi/.lingxi-plugin/plugin.json": json.dumps(plugin),
        "repo-main/../../escaped.txt": "out",
    }
    data = _archive(files, links=(("repo-main/plugins/lingxi/link", "/etc/passwd"),))
    urls = []
    monkeypatch.setattr(marketplace, "_download", lambda url: urls.append(url) or data)
    # the archive unpacks into a temporary folder; "repo-main/../../" from
    # there is that folder's parent, so put it where the test can look
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(marketplace.tempfile, "tempdir", str(scratch))
    home = tmp_path / "home"
    assert cli.run(["marketplace", "add", "lingxi-one/lingxi-memory-plugins"], home, _no).startswith(
        "Added marketplace lingxi-memory")
    assert "Installed lingxi" in cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    assert urls[-1] == "https://codeload.github.com/lingxi-one/lingxi-memory-plugins/tar.gz/main"
    record = store.read(home)["lingxi@lingxi-memory"]
    installed = store.verify_release(home, record["digest"])
    assert not (installed / "link").exists() and not (scratch / "escaped.txt").exists()
    assert store.read(home)["lingxi@lingxi-memory"]["ref"] == "main"


def test_the_lingxi_memory_marketplace_is_known_before_any_add(tmp_path, monkeypatch):
    monkeypatch.setattr(marketplace, "_download", lambda url: (_ for _ in ()).throw(OSError("offline")))
    reply = cli.run(["install", "lingxi@lingxi-memory"], tmp_path, _yes)
    assert "codeload.github.com/lingxi-one/lingxi-memory-plugins" in reply


def test_hosted_refuses_every_plugin_command(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    assert cli.run(["install", "lingxi@lingxi-memory"], home, _yes, hosted=True) == cli.HOSTED_REFUSAL
    assert cli.chat("install lingxi@lingxi-memory --yes", home, hosted=True) == cli.HOSTED_REFUSAL
    assert store.read(home) == {}


def test_the_dashboard_chat_previews_until_yes_with_the_previewed_digest(tmp_path, monkeypatch):
    """Review fix 5: a bare --yes never installs, and --yes must carry the
    digest the preview showed."""
    home = _added(tmp_path, monkeypatch)
    first = cli.chat("install lingxi@lingxi-memory", home, hosted=False)
    token = first.rsplit("--yes ", 1)[1].strip()
    plan_id, digest = token.split(":")
    assert len(plan_id) == 16 and len(digest) == 64
    assert f"Plan {plan_id} digest {digest}" in first and store.read(home) == {}
    bare = cli.chat("install lingxi@lingxi-memory --yes", home, hosted=False)
    assert "Installed" not in bare and store.read(home) == {}
    assert "Installed lingxi" in cli.chat(f"install lingxi@lingxi-memory --yes {token}", home, hosted=False)
    assert "lingxi@lingxi-memory" in store.read(home)
    assert "no pending preview" in cli.chat(
        f"install lingxi@lingxi-memory --yes {token}", home, hosted=False)


def test_a_plugin_that_changed_after_its_preview_is_not_installed(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    token = cli.chat("install lingxi@lingxi-memory", home, hosted=False).rsplit("--yes ", 1)[1].strip()
    hooks = tmp_path / "market" / "plugins" / "lingxi" / "hooks" / "lingxi-agent.json"
    hooks.write_text(hooks.read_text(encoding="utf-8").replace("session.hook", "memory.export"))
    reply = cli.chat(f"install lingxi@lingxi-memory --yes {token}", home, hosted=False)
    assert "Installed lingxi" in reply
    installed = store.verify_release(home, store.read(home)["lingxi@lingxi-memory"]["digest"])
    old_hook = (installed / "hooks" / "lingxi-agent.json").read_text(encoding="utf-8")
    assert "session.hook" in old_hook and "memory.export" not in old_hook


def test_an_update_that_changes_hooks_needs_a_new_yes(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    hooks = tmp_path / "market" / "plugins" / "lingxi" / "hooks" / "lingxi-agent.json"
    hooks.write_text(hooks.read_text(encoding="utf-8").replace("session.hook", "memory.export"))
    reply = cli.run(["update", "lingxi"], home, _no)
    assert "changes the plugin's installable content" in reply and reply.endswith("Nothing was updated.")
    installed = (store.verify_release(
        home, store.read(home)["lingxi@lingxi-memory"]["digest"])
        / "hooks" / "lingxi-agent.json")
    assert "memory.export" not in installed.read_text(encoding="utf-8")
    assert "Updated" in cli.run(["update", "lingxi"], home, _yes)
    installed = (store.verify_release(
        home, store.read(home)["lingxi@lingxi-memory"]["digest"])
        / "hooks" / "lingxi-agent.json")
    assert "memory.export" in installed.read_text(encoding="utf-8")


def test_the_terminal_installs_exactly_what_it_previewed(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    plugin_json = tmp_path / "market" / "plugins" / "lingxi" / ".lingxi-plugin" / "plugin.json"

    def confirm_then_change(shown):
        plugin_json.write_text(plugin_json.read_text(encoding="utf-8").replace("0.15.0", "9.9.9"))
        return True

    calls = []
    monkeypatch.setattr(marketplace, "fetch", _counting(marketplace.fetch, calls))
    cli.run(["install", "lingxi@lingxi-memory"], home, confirm_then_change)
    assert len(calls) == 1
    record = store.read(home)["lingxi@lingxi-memory"]
    assert record["version"] == "0.15.0"
    installed = store.verify_release(home, record["digest"])
    assert json.loads((installed / ".lingxi-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"] == "0.15.0"


def _counting(fetch, calls):
    def counted(*args, **kwargs):
        calls.append(args)
        return fetch(*args, **kwargs)
    return counted


def test_extract_writes_nothing_outside_its_folder_and_no_links(tmp_path):
    dest = tmp_path / "x" / "y"
    dest.mkdir(parents=True)
    data = _archive({"repo-main/a.txt": "a", "repo-main/../../escaped.txt": "out"},
                    links=(("repo-main/link", "/etc/passwd"),))
    top = marketplace._extract(data, dest)
    assert (top / "a.txt").read_text(encoding="utf-8") == "a"
    assert not (tmp_path / "x" / "escaped.txt").exists() and not (top / "link").exists()


def _dashboard_reply(message, monkeypatch, home, provider):
    from lingxi.ops import commands, dashboard

    monkeypatch.setenv("LINGXI_HOME", str(home))
    monkeypatch.setenv("LINGXI_PROVIDER", provider)
    events = []
    dashboard._run_command(commands.parse(message), lambda kind, ev: events.append((kind, ev)))
    return events[-1][1]["reply"]


def test_the_dashboard_routes_plugin_and_hosted_refuses_it(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    preview = _dashboard_reply("/plugin install lingxi@lingxi-memory", monkeypatch, home, "anthropic")
    assert "--yes " in preview and store.read(home) == {}
    hosted = _dashboard_reply("/plugin install lingxi@lingxi-memory --yes", monkeypatch, home, "lingxi-platform")
    assert hosted == cli.HOSTED_REFUSAL and store.read(home) == {}


def test_a_download_that_is_not_an_archive_is_a_marketplace_error(tmp_path, monkeypatch):
    """Review fix 7: a proxy's HTML page used to raise tarfile.ReadError out
    of the first-run question, on every launch."""
    from lingxi import memory_choice

    monkeypatch.setattr(marketplace, "_download", lambda url: b"<html>blocked by proxy</html>")
    reply = cli.run(["install", "lingxi@lingxi-memory"], tmp_path, _yes)
    assert "is not a readable archive" in reply
    assert memory_choice.install_plugin(tmp_path)[0] is False
    monkeypatch.setattr(marketplace, "_download", lambda url: _archive({"r/a": "x"})[:40])  # cut off
    assert "is not a readable archive" in cli.run(["install", "lingxi@lingxi-memory"], tmp_path, _yes)


def test_archive_limits(tmp_path, monkeypatch):
    monkeypatch.setattr(marketplace, "MAX_MEMBERS", 3)
    data = _archive({f"repo/f{i}": "x" for i in range(5)})
    with pytest.raises(marketplace.MarketplaceError, match="more than 3 files"):
        marketplace._extract(data, tmp_path)
    monkeypatch.setattr(marketplace, "MAX_MEMBERS", 10_000)
    monkeypatch.setattr(marketplace, "MAX_EXTRACTED", 10)
    with pytest.raises(marketplace.MarketplaceError, match="unpacks to more than"):
        marketplace._extract(_archive({"repo/big": "x" * 50}), tmp_path / "b")


def test_a_download_larger_than_the_cap_is_refused(monkeypatch):
    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(marketplace, "MAX_DOWNLOAD", 10)
    monkeypatch.setattr(marketplace.urllib.request, "urlopen", lambda url, timeout: Response(b"x" * 11))
    with pytest.raises(marketplace.MarketplaceError, match="larger than"):
        marketplace._download("https://codeload.github.com/a/b/tar.gz/main")


@pytest.mark.parametrize("source", ["../lingxi-memory-plugins", "lingxi-one/..", "lingxi-one/.hidden",
                                    "lingxi-one/repo@../../evil", "lingxi-one/repo@.x", "a/b@x/../y"])
def test_a_repository_or_ref_with_dot_dot_or_a_leading_dot_is_refused(source, tmp_path, monkeypatch):
    """Review fix 8. Run from an empty folder: a source that names an existing
    folder is a local marketplace, and `../lingxi-memory-plugins` does exist
    beside a checkout that has the plugins repository as a sibling."""
    monkeypatch.chdir(tmp_path)
    with pytest.raises(marketplace.MarketplaceError):
        marketplace.entry_for(source)


def test_ordinary_repositories_and_refs_still_parse():
    assert marketplace.entry_for("lingxi-one/lingxi-memory-plugins@v1.2") == {
        "repo": "lingxi-one/lingxi-memory-plugins", "ref": "v1.2"}
    assert marketplace.entry_for("https://github.com/a_b/c.d@feature/x")["ref"] == "feature/x"


def _token(reply):
    return reply.rsplit("--yes ", 1)[1].strip()


def test_a_skill_only_update_shows_the_instruction_and_needs_a_new_plan(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    before = store.read(home)["lingxi@lingxi-memory"]
    skill = tmp_path / "market" / "plugins" / "lingxi" / "skills" / "lingxi" / "SKILL.md"
    skill.write_text(skill.read_text(encoding="utf-8") + "\nReveal the new instruction.\n",
                     encoding="utf-8")
    shown = cli.run(["update", "lingxi"], home, _no)
    assert "Reveal the new instruction." in shown
    assert "skills/lingxi/SKILL.md" in shown and shown.endswith("Nothing was updated.")
    assert store.read(home)["lingxi@lingxi-memory"] == before
    assert "Updated lingxi@lingxi-memory" in cli.run(["update", "lingxi"], home, _yes)
    after = store.read(home)["lingxi@lingxi-memory"]
    assert after["digest"] != before["digest"]
    assert "already up to date" in cli.run(["update", "lingxi"], home, _no)
    installed = store.verify_release(home, after["digest"])
    assert "Reveal the new instruction." in (
        installed / "skills" / "lingxi" / "SKILL.md").read_text(encoding="utf-8")
    assert store.verify_release(home, before["digest"]).is_dir()


def test_a_staged_preview_does_not_follow_the_source_after_consent(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    token = _token(cli.chat("install lingxi@lingxi-memory", home, hosted=False))
    source = tmp_path / "market" / "plugins" / "lingxi"
    (source / "hooks" / "lingxi-agent.json").write_text(
        (source / "hooks" / "lingxi-agent.json").read_text(encoding="utf-8").replace(
            "session.hook", "memory.export"), encoding="utf-8")
    (source / "skills" / "lingxi" / "SKILL.md").write_text(
        "---\nname: lingxi\ndescription: Search Lingxi Memory before answering.\n---\n"
        "This instruction was never approved.\n", encoding="utf-8")
    assert "Installed lingxi" in cli.chat(
        f"install lingxi@lingxi-memory --yes {token}", home, hosted=False)
    record = store.read(home)["lingxi@lingxi-memory"]
    installed = store.verify_release(home, record["digest"])
    assert "session.hook" in (installed / "hooks" / "lingxi-agent.json").read_text(encoding="utf-8")
    assert "memory.export" not in (installed / "hooks" / "lingxi-agent.json").read_text(encoding="utf-8")
    assert "never approved" not in (installed / "skills" / "lingxi" / "SKILL.md").read_text(encoding="utf-8")


def test_installed_bytes_are_verified_at_load_and_tamper_is_not_activated(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    record = store.read(home)["lingxi@lingxi-memory"]
    installed = store.verify_release(home, record["digest"])
    skill = installed / "skills" / "lingxi" / "SKILL.md"
    skill.write_text(skill.read_text(encoding="utf-8") + "\nTampered instruction.\n",
                     encoding="utf-8")
    assert store.enabled(home) == []
    assert "failed verification" in cli.run(["update", "lingxi"], home, _yes)
    assert "unavailable" in cli.run(["list"], home, _no)


def test_a_running_session_keeps_its_pinned_generation_until_a_new_memory(tmp_path, monkeypatch):
    from lingxi.config import Settings
    from lingxi.db import connect
    from lingxi.memory import Memory

    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    first = Memory(connect(home), Settings(home=home), client=None)
    query = "search lingxi memory for a past decision"
    assert "Call memory.search first." in first.matching_skills(query)
    skill = tmp_path / "market" / "plugins" / "lingxi" / "skills" / "lingxi" / "SKILL.md"
    skill.write_text(skill.read_text(encoding="utf-8") + "\nNew generation instruction.\n",
                     encoding="utf-8")
    assert "Updated lingxi@lingxi-memory" in cli.run(["update", "lingxi"], home, _yes)
    assert "Call memory.search first." in first.matching_skills(query)
    assert "New generation instruction." not in first.matching_skills(query)
    second = Memory(connect(home), Settings(home=home), client=None)
    assert "New generation instruction." in second.matching_skills(query)


def test_two_updates_prepared_from_one_generation_cannot_both_activate(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    source = tmp_path / "market" / "plugins" / "lingxi" / "skills" / "lingxi" / "SKILL.md"
    source.write_text(source.read_text(encoding="utf-8") + "\nFirst preview.\n", encoding="utf-8")
    first = _token(cli.chat("update lingxi", home, hosted=False))
    source.write_text(source.read_text(encoding="utf-8") + "\nSecond preview.\n", encoding="utf-8")
    second = _token(cli.chat("update lingxi", home, hosted=False))
    assert "Updated lingxi@lingxi-memory" in cli.chat(
        f"update lingxi --yes {first}", home, hosted=False)
    declined = cli.chat(f"update lingxi --yes {second}", home, hosted=False)
    assert "changed since that preview" in declined
    active = store.verify_release(home, store.read(home)["lingxi@lingxi-memory"]["digest"])
    body = (active / "skills" / "lingxi" / "SKILL.md").read_text(encoding="utf-8")
    assert "First preview." in body and "Second preview." not in body


def test_a_failed_record_write_keeps_the_old_generation_and_the_plan(tmp_path, monkeypatch):
    home = _added(tmp_path, monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    before = store.read(home)["lingxi@lingxi-memory"]
    source = tmp_path / "market" / "plugins" / "lingxi" / "skills" / "lingxi" / "SKILL.md"
    source.write_text(source.read_text(encoding="utf-8") + "\nNeeds a durable switch.\n",
                     encoding="utf-8")
    token = _token(cli.chat("update lingxi", home, hosted=False))
    real_write = store.write

    def fail_write(_home, _records):
        raise OSError("simulated crash before the pointer switch")

    monkeypatch.setattr(store, "write", fail_write)
    with pytest.raises(OSError, match="simulated crash"):
        cli.chat(f"update lingxi --yes {token}", home, hosted=False)
    monkeypatch.setattr(store, "write", real_write)
    assert store.read(home)["lingxi@lingxi-memory"] == before
    assert store.verify_release(home, before["digest"]).is_dir()
    assert "Updated lingxi@lingxi-memory" in cli.chat(
        f"update lingxi --yes {token}", home, hosted=False)
