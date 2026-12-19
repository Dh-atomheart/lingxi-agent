"""DETERMINISTIC EVAL — daemon runtime startup, cleanup and instance handoff."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from lingxi.daemon import cli, runtime
from lingxi.daemon.auth import new_token
from lingxi.daemon.discovery import (
    DaemonInfo,
    discovery_path,
    read_discovery,
    remove_discovery,
    write_discovery,
)
from lingxi.daemon.lifecycle import InstanceLock
from lingxi.daemon.server import make_server


class _FakeServer:
    def __init__(self, port: int) -> None:
        self.server_address = ("127.0.0.1", port)
        self.closed = False
        self.during_serve = None

    def serve_forever(self) -> None:
        if self.during_serve is not None:
            self.during_serve()

    def server_close(self) -> None:
        self.closed = True


def test_run_daemon_writes_discovery_then_cleans_up(tmp_path, capsys):
    path = discovery_path(tmp_path)
    observed: dict = {}

    def factory(token=None, port=0, host="127.0.0.1"):
        assert host == "127.0.0.1"
        assert port == 0
        assert isinstance(token, str) and token
        server = _FakeServer(51234)
        info = DaemonInfo(
            pid=os.getpid(),
            port=51234,
            protocol=1,
            token=token,
            started_at="2026-12-20T00:00:00Z",
            version="test",
        )
        observed["info"] = info
        observed["server"] = server

        def during():
            record = read_discovery(path)
            assert record is not None
            assert record.token == token
            assert record.home == str(tmp_path)
            assert record.port == 51234
            raise KeyboardInterrupt

        server.during_serve = during
        return server, info

    code = runtime.run_daemon(
        home=tmp_path,
        start_background=False,
        serve_forever=True,
        server_factory=factory,
    )
    assert code == 0
    out, err = capsys.readouterr()
    assert "Lingxi daemon → http://127.0.0.1:51234" in out
    assert observed["info"].token not in out
    assert observed["info"].token not in err
    assert observed["server"].closed is True
    assert read_discovery(path) is None
    lock = InstanceLock(tmp_path / "daemon.lock")
    assert lock.acquire() is True
    lock.release()


def test_cleanup_never_deletes_another_instances_discovery(tmp_path, capsys):
    path = discovery_path(tmp_path)
    replacement_token = new_token()

    def factory(token=None, port=0, host="127.0.0.1"):
        server = _FakeServer(51235)
        info = DaemonInfo(
            pid=os.getpid(),
            port=51235,
            protocol=1,
            token=token,
            started_at="2026-12-20T00:00:00Z",
            version="test",
        )

        def during():
            write_discovery(path, {
                "pid": os.getpid(),
                "port": 51236,
                "protocol": 1,
                "token": replacement_token,
                "started_at": "2026-12-20T00:00:01Z",
            })
            raise KeyboardInterrupt

        server.during_serve = during
        return server, info

    assert runtime.run_daemon(
        home=tmp_path,
        start_background=False,
        serve_forever=True,
        server_factory=factory,
    ) == 0
    remaining = read_discovery(path)
    assert remaining is not None
    assert remaining.token == replacement_token
    assert remaining.port == 51236
    assert remove_discovery(path, token=replacement_token) is True


def test_serve_forever_false_runs_startup_and_cleanup_without_blocking(tmp_path, capsys):
    path = discovery_path(tmp_path)
    code = runtime.run_daemon(
        home=tmp_path,
        start_background=False,
        serve_forever=False,
        server_factory=lambda token=None, port=0, host="127.0.0.1": (
            _FakeServer(51237),
            DaemonInfo(
                pid=os.getpid(),
                port=51237,
                protocol=1,
                token=token,
                started_at="now",
            ),
        ),
    )
    assert code == 0
    out, _err = capsys.readouterr()
    assert "http://127.0.0.1:51237" in out
    assert read_discovery(path) is None
    lock = InstanceLock(tmp_path / "daemon.lock")
    assert lock.acquire()
    lock.release()


def test_existing_healthy_instance_exits_zero_without_starting_server(tmp_path, capsys):
    health_token = new_token()
    health_server, health_info = make_server(token=health_token, port=0)
    thread = threading.Thread(target=health_server.serve_forever, daemon=True)
    thread.start()
    lock = InstanceLock(tmp_path / "daemon.lock")
    try:
        assert lock.acquire()
        write_discovery(discovery_path(tmp_path), DaemonInfo(
            pid=os.getpid(),
            port=health_info.port,
            protocol=1,
            token=health_token,
            started_at="now",
        ))
        started: list[str] = []
        code = runtime.run_daemon(
            home=tmp_path,
            start_background=False,
            serve_forever=False,
            server_factory=lambda **kwargs: started.append("called"),
        )
        assert code == 0
        assert started == []
        out, err = capsys.readouterr()
        assert out == ""
        assert "already running" in err
        assert str(health_info.port) in err
        assert health_token not in err
    finally:
        lock.release()
        health_server.shutdown()
        health_server.server_close()
        thread.join(timeout=5)


def test_held_lock_without_healthy_instance_exits_nonzero(tmp_path, capsys):
    lock = InstanceLock(tmp_path / "daemon.lock")
    try:
        assert lock.acquire()
        code = runtime.run_daemon(
            home=tmp_path,
            start_background=False,
            serve_forever=False,
            server_factory=lambda **kwargs: pytest.fail("must not start a second server"),
        )
        assert code == 1
        _out, err = capsys.readouterr()
        assert "already running or starting" in err
    finally:
        lock.release()


def test_stop_background_stops_every_part_even_after_an_error():
    order: list[str] = []

    class _Scheduler:
        def stop(self):
            order.append("scheduler")
            raise RuntimeError("scheduler stop failed")

    class _Runner:
        def close(self):
            order.append("runner")

    class _Supervisor:
        def shutdown(self):
            order.append("supervisor")

    services = SimpleNamespace(
        scheduler=_Scheduler(), runner=_Runner(), supervisor=_Supervisor()
    )
    with pytest.raises(RuntimeError, match="scheduler stop failed"):
        runtime._stop_background(services)
    assert order == ["scheduler", "runner", "supervisor"]
    runtime._stop_background(None)


def test_cli_main_forwards_flags_and_disables_background_for_non_serving(monkeypatch):
    seen: list[dict] = []

    def fake_run(home=None, **kwargs):
        seen.append({"home": home, **kwargs})
        return 7

    monkeypatch.setattr(runtime, "run_daemon", fake_run)
    assert cli.main(home="/fake/home", serve_forever=False) == 7
    assert seen[-1] == {
        "home": "/fake/home",
        "start_background": False,
        "serve_forever": False,
        "server_factory": None,
    }
    assert cli.main(home="/fake/home") == 7
    assert seen[-1]["start_background"] is True
    assert seen[-1]["serve_forever"] is True
    assert cli.main(home="/fake/home", start_background=False) == 7
    assert seen[-1]["start_background"] is False


def test_daemon_help_never_starts_a_daemon_or_starts_background_work(tmp_path):
    env = os.environ.copy()
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2])
    env["LINGXI_HOME"] = str(tmp_path / "home")
    for extra, code in ((["--help"], 0), (["-h"], 0), (["--definitely-not-a-flag"], 2)):
        result = subprocess.run(
            [sys.executable, "-m", "lingxi", "daemon", *extra],
            capture_output=True, text=True, encoding="utf-8", timeout=20, env=env, check=False,
        )
        assert result.returncode == code, (extra, result.stdout, result.stderr)
        if code == 0:
            assert "usage: lingxi daemon" in result.stdout
            assert "desktop" in result.stdout.lower()
    assert not (tmp_path / "home" / "daemon.json").exists()
    assert not (tmp_path / "home" / "daemon.lock").exists()
