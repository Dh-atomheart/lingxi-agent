"""Spec 021 D3: a person who connected Lingxi Memory with `lingxi connect
lingxi-memory` moves to the plugin without signing in again. An entry with
`auth_env`, the shape hosted provisioning writes, is left as it is."""

from __future__ import annotations

import json

from evals.deterministic.plugin_fixtures import LINGXI_MEMORY_URL, marketplace, official
from lingxi.plugins import cli, store
from lingxi.tools import mcp_client


def _home(tmp_path, servers, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "mcp.json").write_text(json.dumps({"servers": servers}), encoding="utf-8")
    (home / "mcp-auth").mkdir()
    token = home / "mcp-auth" / "lingxi_memory.json"
    token.write_text('{"tokens": {"access_token": "kept"}}', encoding="utf-8")
    official(monkeypatch, marketplace(tmp_path / "market"))
    return home, token


def _servers(home):
    return json.loads((home / "mcp.json").read_text(encoding="utf-8"))["servers"]


def test_an_oauth_entry_moves_to_the_plugin_and_the_token_stays(tmp_path, monkeypatch):
    fs = {"name": "fs", "command": "npx"}
    home, token = _home(tmp_path, [{"name": "lingxi_memory", "url": LINGXI_MEMORY_URL, "oauth": True}, fs], monkeypatch)
    reply = cli.run(["install", "lingxi@lingxi-memory"], home, lambda s: True)
    assert "Moved lingxi_memory from mcp.json to the plugin" in reply
    assert "Sign in to lingxi_memory" not in reply
    assert _servers(home) == [fs]
    assert token.read_text(encoding="utf-8") == '{"tokens": {"access_token": "kept"}}'
    merged, skipped = mcp_client.merge(_servers(home), store.servers(home))
    assert [s["name"] for s in merged] == ["fs", "lingxi_memory"] and skipped == []


def test_an_auth_env_entry_is_left_alone_and_wins(tmp_path, monkeypatch):
    hosted = {"name": "lingxi_memory", "url": LINGXI_MEMORY_URL, "auth_env": "LINGXI_MEMORY_API_KEY"}
    home, _ = _home(tmp_path, [hosted], monkeypatch)
    reply = cli.run(["install", "lingxi@lingxi-memory"], home, lambda s: True)
    assert "Moved" not in reply and _servers(home) == [hosted]
    merged, _ = mcp_client.merge(_servers(home), store.servers(home))
    assert merged == [hosted]


def test_an_entry_at_another_address_is_not_moved(tmp_path, monkeypatch):
    mine = {"name": "lingxi_memory", "url": "https://my-own-lingxi.example/mcp", "oauth": True}
    home, _ = _home(tmp_path, [mine], monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, lambda s: True)
    assert _servers(home) == [mine]


def test_a_declined_install_moves_nothing(tmp_path, monkeypatch):
    entry = {"name": "lingxi_memory", "url": LINGXI_MEMORY_URL, "oauth": True}
    home, _ = _home(tmp_path, [entry], monkeypatch)
    cli.run(["install", "lingxi@lingxi-memory"], home, lambda s: False)
    assert _servers(home) == [entry]
