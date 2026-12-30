"""DETERMINISTIC EVAL -- per-server ownership, readiness and cleanup.

Every server here is an offline fake entered through the same
`_open_generation` seam the real transport uses. No network or live service is
contacted. The fake records which asyncio task entered and exited its contexts,
which is the anyio invariant that `close()` used to violate.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from lingxi.tools.mcp_client import MCPBridge


class Expired(Exception):
    pass


class TrackedContext:
    def __init__(self, events, name, *, block=None, fail_exit=False, spawn=None):
        self.events = events
        self.name = name
        self.block = block
        self.fail_exit = fail_exit
        self.spawn = spawn
        self.entered = threading.Event()
        self.enter_task = None
        self.exit_task = None
        self.closed = False
        self.exit_count = 0
        self.child = None

    async def __aenter__(self):
        self.enter_task = id(asyncio.current_task())
        self.events.append(("enter", self.name, self.enter_task))
        if self.spawn:
            self.child = subprocess.Popen(  # noqa: ASYNC220 - the test child is local and immediate
                [sys.executable, "-c", "import time; time.sleep(60)"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.entered.set()
        if self.block is not None:
            while not self.block.is_set():
                await asyncio.sleep(0.01)
        return self

    async def __aexit__(self, *_exc):
        self.exit_task = id(asyncio.current_task())
        self.exit_count += 1
        self.closed = True
        self.events.append(("exit", self.name, self.exit_task))
        if self.child is not None and self.child.poll() is None:
            self.child.terminate()
            try:
                self.child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait(timeout=5)
        if self.fail_exit:
            raise RuntimeError("cleanup exploded")
        return False


class FakeSession:
    def __init__(self, name, *, expired_calls=0, delay=0.0):
        self.name = name
        self.expired_calls = expired_calls
        self.delay = delay
        self.calls = 0

    async def call_tool(self, tool, args):
        self.calls += 1
        if self.calls <= self.expired_calls:
            raise Expired("Session not found")
        if self.delay:
            await asyncio.sleep(self.delay)
        return SimpleNamespace(
            content=[SimpleNamespace(text=f"{self.name}:{tool}:{args}")],
            structured_content=None, is_error=False)


def _bridge(tmp_path, servers, **kwargs):
    config = tmp_path / "mcp.json"
    config.write_text(json.dumps({"servers": servers}), encoding="utf-8")
    return MCPBridge(config, timeout=0.2, call_timeout=2.0, **kwargs)


def _fake_open(bridge, *, blocks=None, fail_exits=(), spawn=(), expired=None, delays=None):
    events: list = []
    contexts: dict[str, list[TrackedContext]] = {}
    sessions: dict[str, list[FakeSession]] = {}
    blocks = blocks or {}
    expired = expired or {}
    delays = delays or {}

    async def open_generation(spec, stack):
        name = spec["name"]
        context = TrackedContext(
            events, name, fail_exit=name in fail_exits, spawn=name in spawn)
        await stack.enter_async_context(context)
        contexts.setdefault(name, []).append(context)
        block = blocks.get(name)
        if block is not None:
            while not block.is_set():
                await asyncio.sleep(0.01)
        session = FakeSession(
            name, expired_calls=expired.get(name, 0) if not sessions.get(name) else 0,
            delay=delays.get(name, 0.0))
        sessions.setdefault(name, []).append(session)
        return session, [{"name": "echo", "description": "Echo",
                         "inputSchema": {"type": "object", "properties": {}}}]

    bridge._open_generation = open_generation
    return events, contexts, sessions


def _server(name, **extra):
    return {"name": name, "url": f"https://{name}.example.test/mcp", **extra}


def test_start_returns_and_a_hung_or_bad_server_does_not_block_healthy_tools(tmp_path):
    release = threading.Event()
    bridge = _bridge(tmp_path, [
        _server("hung", startup_timeout_sec=0.15),
        {"name": "bad", "url": "https://bad.example.test/mcp", "command": "nope"},
        _server("healthy"),
    ])
    _, contexts, _ = _fake_open(bridge, blocks={"hung": release})
    started = time.perf_counter()
    bridge.start_background()
    assert time.perf_counter() - started < 0.5
    try:
        assert bridge.wait_ready("healthy", 2.0)
        assert [tool.name for tool in bridge.tools("healthy")] == ["healthy_echo"]
        assert bridge.state("bad") == "failed"
        assert not bridge.wait_ready("hung", 2.0)
        assert bridge.state("hung") == "timed_out"
        assert contexts["hung"][0].closed
        assert bridge.state("healthy") == "ready"
    finally:
        release.set()
        report = bridge.close(2.0)
    assert report.clean


def test_a_malformed_url_does_not_stop_its_healthy_peer(tmp_path):
    bridge = _bridge(tmp_path, [
        {"name": "broken", "url": "http://[::1"},
        _server("healthy"),
    ])
    _fake_open(bridge)
    bridge.start_background()
    try:
        assert bridge.wait_ready("healthy", 2.0)
        assert bridge.state("broken") == "failed"
        assert bridge.state("healthy") == "ready"
    finally:
        bridge.close()


def test_reconnect_is_refused_when_old_generation_cleanup_fails(tmp_path):
    bridge = _bridge(tmp_path, [_server("stuck")])
    _, contexts, _ = _fake_open(bridge, fail_exits=("stuck",))
    bridge.start_background()
    try:
        assert bridge.wait_ready("stuck", 2.0)
        assert bridge.reconnect("stuck", 2.0) is False
        assert bridge.state("stuck") == "failed"
        assert bridge.tools("stuck") == []
        assert len(contexts["stuck"]) == 1, "a failed retire must not be replaced by a ready generation"
    finally:
        bridge.close()


def test_legacy_start_closes_its_stack_in_the_same_task_that_entered_it(tmp_path):
    bridge = _bridge(tmp_path, [_server("legacy")])
    events: list = []

    async def connect_all(servers):
        from contextlib import AsyncExitStack
        bridge._stack = AsyncExitStack()
        await bridge._stack.enter_async_context(TrackedContext(events, "legacy"))
        return {"legacy": [{"name": "echo", "description": "d", "inputSchema": {}}]}

    bridge._connect_all = connect_all
    tools = bridge.start()
    assert [tool.name for tool in tools] == ["legacy_echo"]
    report = bridge.close()
    enters = [event for event in events if event[0] == "enter"]
    exits = [event for event in events if event[0] == "exit"]
    assert report.clean
    assert len(enters) == len(exits) == 1
    assert enters[0][2] == exits[0][2], "AsyncExitStack must be closed by its entering task"


def test_a_timed_out_legacy_close_keeps_the_loop_for_the_owner_to_finish(tmp_path):
    bridge = _bridge(tmp_path, [_server("legacy")])
    events: list = []

    class SlowExitContext(TrackedContext):
        async def __aexit__(self, *exc):
            await asyncio.sleep(0.25)
            return await super().__aexit__(*exc)

    async def connect_all(servers):
        from contextlib import AsyncExitStack
        bridge._stack = AsyncExitStack()
        await bridge._stack.enter_async_context(SlowExitContext(events, "legacy"))
        return {"legacy": [{"name": "echo", "description": "d", "inputSchema": {}}]}

    bridge._connect_all = connect_all
    assert [tool.name for tool in bridge.start()] == ["legacy_echo"]
    first = bridge.close(0.05)
    assert "legacy" in first.timed_out and first.clean is False
    assert bridge._thread.is_alive(), "the owner still needs its loop to finish cleanup"
    time.sleep(0.35)
    second = bridge.close(2.0)
    assert second.clean
    assert not bridge._thread.is_alive()
    assert [event[0] for event in events] == ["enter", "exit"]


def test_bad_legacy_file_and_bad_fragment_do_not_block_other_servers(tmp_path):
    home = tmp_path
    home.joinpath("mcp.json").write_text("{not json", encoding="utf-8")
    fragments = home / "mcp.d"
    fragments.mkdir()
    (fragments / "a-good.json").write_text(json.dumps({
        "name": "fragment", "url": "https://fragment.example.test/mcp"}), encoding="utf-8")
    (fragments / "b-bad.json").write_text("{broken", encoding="utf-8")
    bridge = MCPBridge(home / "mcp.json", timeout=0.2,
                       extra_servers=[_server("plugin")])
    _fake_open(bridge)
    bridge.start_background()
    try:
        assert bridge.wait_ready("fragment", 2.0)
        assert bridge.wait_ready("plugin", 2.0)
        assert len(bridge._config_errors) == 2
    finally:
        report = bridge.close(2.0)
    assert report.clean


def test_a_task_cancelled_during_handshake_still_exits_its_own_context(tmp_path):
    release = threading.Event()          # never set: close must interrupt it
    states = []
    published = []
    bridge = _bridge(tmp_path, [_server("slow")],
                     on_tools=lambda server, tools: published.append(
                         (server, [tool.name for tool in tools])),
                     on_state=lambda server, state, detail: states.append(state))
    _events, contexts, sessions = _fake_open(bridge, blocks={"slow": release})
    bridge.start_background()
    try:
        assert contexts.get("slow") and contexts["slow"][0].entered.wait(2)
        report = bridge.close(2.0)
        assert report.clean
        context = contexts["slow"][0]
        assert context.closed and context.exit_count == 1
        assert context.enter_task == context.exit_task
        assert not sessions.get("slow") and not bridge.connected("slow")
        assert states.count("closed") == 1
        assert published == [("slow", [])]
        assert bridge.close(2.0).clean
        assert states.count("closed") == 1
    finally:
        release.set()


def test_cleanup_failure_is_reported_and_closed_callback_runs_once(tmp_path):
    states = []
    bridge = _bridge(tmp_path, [_server("broken")],
                     on_state=lambda server, state, detail: states.append(state))
    _, _contexts, _ = _fake_open(bridge, fail_exits={"broken"})
    bridge.start_background()
    try:
        assert bridge.wait_ready("broken", 2.0)
        report = bridge.close(2.0)
        assert not report.clean and "cleanup failed" in " ".join(report.errors)
        assert bridge.state("broken") == "closed_with_errors"
        assert states.count("closed_with_errors") == 1
    finally:
        bridge.close(2.0)
    assert states.count("closed_with_errors") == 1


def test_a_reconnect_retires_the_old_generation_in_the_same_owner_task(tmp_path):
    states = []
    bridge = _bridge(tmp_path, [_server("reconnect")],
                     on_state=lambda server, state, detail: states.append(state))
    _events, contexts, sessions = _fake_open(bridge, expired={"reconnect": 1})
    bridge.start_background()
    try:
        assert bridge.wait_ready("reconnect", 2.0)
        assert "reconnect:echo:{}" in bridge.call("reconnect", "echo", {})
        assert len(contexts["reconnect"]) == 2
        old, new = contexts["reconnect"]
        assert old.closed and old.exit_count == 1 and not new.closed
        assert old.enter_task == old.exit_task == new.enter_task
        assert len(sessions["reconnect"]) == 2
        assert states.count("ready") == 2 and states.count("reconnecting") == 1
    finally:
        report = bridge.close(2.0)
    assert report.clean
    for context in contexts["reconnect"]:
        assert context.enter_task == context.exit_task
    assert all(context.exit_count == 1 for context in contexts["reconnect"])
    assert states.count("closed") == 1


def test_closing_a_generation_releases_a_child_process_it_started(tmp_path):
    bridge = _bridge(tmp_path, [_server("child")])
    _, contexts, _ = _fake_open(bridge, spawn={"child"})
    bridge.start_background()
    try:
        assert bridge.wait_ready("child", 2.0)
        child = contexts["child"][0].child
        assert child is not None and child.poll() is None
    finally:
        report = bridge.close(2.0)
    assert report.clean
    assert child.poll() is not None


def test_a_slow_tool_times_out_without_closing_a_healthy_server(tmp_path):
    bridge = _bridge(tmp_path, [
        _server("slowcall", tool_timeout_sec=0.05),
        _server("healthy"),
    ])
    _, _, _ = _fake_open(bridge, delays={"slowcall": 1.0})
    bridge.start_background()
    try:
        assert bridge.wait_ready("slowcall", 2.0) and bridge.wait_ready("healthy", 2.0)
        text = bridge.call("slowcall", "echo", {})
        assert "timed out after 0.05s" in text
        assert bridge.state("slowcall") == "ready"
        assert "healthy:echo:{}" in bridge.call("healthy", "echo", {})
    finally:
        report = bridge.close(2.0)
    assert report.clean


def test_default_server_timeout_is_independent_of_an_oauth_sign_in():
    pytest.importorskip("mcp", reason="OAuth provider imports the optional SDK")
    from lingxi.tools.mcp_oauth import SIGN_IN_TIMEOUT

    bridge = MCPBridge(Path("/unused") / "mcp.json", timeout=2.0)
    ordinary = {"name": "ordinary", "url": "https://ordinary.example.test/mcp",
                "startup_timeout_sec": 1.5}
    assert bridge._server_timeout(ordinary) == 1.5
    assert bridge._server_timeout({"name": "remote", "url": "https://remote.example.test/mcp"}) == 2.0
    assert bridge._server_timeout(
        {"name": "signing-in", "url": "https://oauth.example.test/mcp", "oauth": True}
    ) > SIGN_IN_TIMEOUT
    assert bridge._server_timeout(
        {"name": "explicit", "url": "https://oauth.example.test/mcp", "oauth": True,
         "startup_timeout_sec": 3.0}
    ) == 3.0
