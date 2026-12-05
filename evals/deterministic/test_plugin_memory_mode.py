"""Review fix 10: a turn never reaches Lingxi Memory twice. Installing the Lingxi
plugin by any route saves `plugin`, and whatever mode is saved, consolidation
sends nothing while an enabled plugin's Stop hook sends the turn."""

from __future__ import annotations

import json
import os

import pytest

from evals.deterministic.plugin_fixtures import (
    LINGXI_MEMORY_URL,
    install_into,
    lingxi_plugin,
    marketplace,
    official,
)
from evals.helpers import ScriptedClient, make_lingxi, response, text_block
from lingxi.plugins import cli


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    monkeypatch.delenv("LINGXI_MEMORY_MODE", raising=False)
    monkeypatch.chdir(tmp_path)
    official(monkeypatch, marketplace(tmp_path / "market"))
    yield tmp_path
    os.environ.pop("LINGXI_MEMORY_MODE", None)


def _yes(shown):
    return True


def test_installing_the_plugin_saves_plugin_and_removing_it_goes_back(home):
    reply = cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    assert "extracts each turn from the plugin's Stop hook" in reply
    assert os.environ["LINGXI_MEMORY_MODE"] == "plugin" and "plugin" in (home / ".env").read_text(encoding="utf-8")

    # no mcp.json entry to fall back to: the mode stays, and the reply says so
    reply = cli.run(["disable", "lingxi"], home, _yes)
    assert "nothing reaches Lingxi Memory" in reply and os.environ["LINGXI_MEMORY_MODE"] == "plugin"

    cli.run(["enable", "lingxi"], home, _yes)
    (home / "mcp.json").write_text(json.dumps({"servers": [
        {"name": "mine", "url": LINGXI_MEMORY_URL, "auth_env": "LINGXI_MEMORY_API_KEY"}]}))
    reply = cli.run(["remove", "lingxi"], home, _yes)
    assert "sends each fact it keeps again" in reply and os.environ["LINGXI_MEMORY_MODE"] == "agent"


def test_off_is_never_changed_by_a_plugin(home, monkeypatch):
    monkeypatch.setenv("LINGXI_MEMORY_MODE", "off")
    cli.run(["install", "lingxi@lingxi-memory"], home, _yes)
    assert os.environ["LINGXI_MEMORY_MODE"] == "off"


def test_a_plugin_command_on_another_folder_saves_no_mode(home, tmp_path):
    other = tmp_path / "elsewhere"
    cli.run(["install", "lingxi@lingxi-memory"], other, _yes)
    assert "LINGXI_MEMORY_MODE" not in os.environ


class Bridge:
    def __init__(self):
        self.servers = [{"name": "lingxi_memory", "url": LINGXI_MEMORY_URL, "plugin": "lingxi", "oauth": True}]
        self.config_path, self.calls = None, []

    def connected(self, name):
        return True

    def call(self, server, tool, args):
        self.calls.append(tool)
        return json.dumps({"memory": {"id": "m1"}})

    def call_json(self, server, tool, args, timeout):
        self.calls.append(f"hook:{args.get('event')}")
        return {}, False, ""

    def close(self):
        pass


@pytest.mark.parametrize("installed, sends", [(True, False), (False, True)])
def test_consolidation_sends_nothing_while_a_plugin_captures_whatever_the_mode(tmp_path, monkeypatch,
                                                                                installed, sends):
    import lingxi.app

    home = tmp_path / "home"
    if installed:
        install_into(home, lingxi_plugin(tmp_path / "src"))
    bridge = Bridge()
    real = lingxi.app.build_registry

    def with_bridge(*args, **kwargs):
        registry = real(*args, **kwargs)
        registry.mcp_bridge = bridge
        return registry

    monkeypatch.setattr(lingxi.app, "build_registry", with_bridge)
    # build_registry would start a real bridge for the plugin's server, and
    # an OAuth server with no token opens a browser: stand it in
    import sys
    import types

    class Idle:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            return []

        def close(self):
            pass

    from lingxi.tools import mcp_client

    fake = types.ModuleType("lingxi.tools.mcp_client")
    fake.__dict__.update(vars(mcp_client))
    fake.MCPBridge = Idle
    monkeypatch.setitem(sys.modules, "lingxi.tools.mcp_client", fake)
    distilled = json.dumps({"facts": [{"subject": "deploys", "content": "We deploy on Fridays."}],
                            "episode": "Talked about deploys."})
    app = make_lingxi(home, client=ScriptedClient([
        response([text_block('{"retrieve": false, "query": "", "reason": "chat"}')]),
        response([text_block("Noted.")]),
        response([text_block(distilled)]),
    ]), consolidate_every=1, memory_mode="agent")
    app.respond("we deploy on Fridays", source="cli")
    if app.stop_thread is not None:
        app.stop_thread.join(5)
    assert ("memory.remember" in bridge.calls) is sends
    assert ("hook:Stop" in bridge.calls) is installed
    assert app.conn.execute("SELECT content FROM facts").fetchall()[0][0] == "We deploy on Fridays."
