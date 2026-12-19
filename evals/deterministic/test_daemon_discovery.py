"""DETERMINISTIC EVAL — daemon discovery, liveness and single-instance lock."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest

from lingxi.daemon import discovery
from lingxi.daemon.auth import new_token
from lingxi.daemon.discovery import (
    DaemonInfo,
    discovery_path,
    pid_alive,
    read_discovery,
    remove_discovery,
    write_discovery,
)
from lingxi.daemon.lifecycle import AlreadyRunning, InstanceLock

ROOT = Path(__file__).resolve().parents[2]


def _sample_info(**overrides) -> dict:
    info = {
        "pid": os.getpid(),
        "port": 54321,
        "protocol": 1,
        "token": new_token(),
        "started_at": "2026-12-20T00:00:00Z",
        "home": "/tmp/lingxi-home",
        "version": "test",
    }
    info.update(overrides)
    return info


def test_discovery_path_is_under_home(tmp_path):
    assert discovery_path(tmp_path) == tmp_path / "daemon.json"
    assert discovery_path(str(tmp_path)) == tmp_path / "daemon.json"


def test_write_and_read_roundtrip_supports_mapping_and_dataclass(tmp_path):
    path = discovery_path(tmp_path)
    info = _sample_info()
    write_discovery(path, info)
    back = read_discovery(path)
    assert isinstance(back, DaemonInfo)
    for key in ("pid", "port", "protocol", "token", "started_at", "home", "version"):
        assert back[key] == info[key]
        assert getattr(back, key) == info[key]
    assert back.get("token") == info["token"]
    assert set(back.keys()) >= {"pid", "port", "protocol", "token", "started_at"}
    assert back["token"] not in repr(back)

    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw["token"] == info["token"]
    assert raw["port"] == 54321
    leftovers = [p.name for p in tmp_path.iterdir() if p.name != "daemon.json"]
    assert leftovers == []

    second = DaemonInfo(
        pid=os.getpid(),
        port=54322,
        protocol=1,
        token=new_token(),
        started_at=1766188800,
        home=tmp_path,
        version="test-2",
    )
    write_discovery(path, second)
    back2 = read_discovery(path)
    assert back2.port == 54322
    assert back2.home == str(tmp_path)
    assert back2.started_at == 1766188800
    assert back2.token == second.token


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits are not Windows ACLs")
def test_discovery_file_is_private_on_posix(tmp_path):
    path = discovery_path(tmp_path)
    write_discovery(path, _sample_info())
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_write_is_atomic_if_replace_fails(tmp_path, monkeypatch):
    path = discovery_path(tmp_path)
    first = _sample_info(token="first-token")
    write_discovery(path, first)

    def fail_replace(src, dst):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(discovery.os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated replace failure"):
        write_discovery(path, _sample_info(token="second-token"))
    monkeypatch.undo()
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert raw["token"] == "first-token"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["daemon.json"]


@pytest.mark.parametrize(
    "payload",
    [
        "{not json",
        "",
        "[]",
        "null",
        "{}",
        json.dumps({"pid": 1, "port": 1, "protocol": 1, "token": "x"}),
        json.dumps({
            "pid": 1, "port": True, "protocol": 1, "token": "x", "started_at": "now"
        }),
        json.dumps({
            "pid": 1, "port": 70000, "protocol": 1, "token": "x", "started_at": "now"
        }),
        json.dumps({
            "pid": True, "port": 1, "protocol": 1, "token": "x", "started_at": "now"
        }),
        json.dumps({
            "pid": 1, "port": 1, "protocol": "1", "token": "x", "started_at": "now"
        }),
        json.dumps({
            "pid": 1, "port": 1, "protocol": 1, "token": "", "started_at": "now"
        }),
        json.dumps({
            "pid": 1, "port": 1, "protocol": 1, "token": "x", "started_at": ""
        }),
        json.dumps({
            "pid": 1, "port": 1, "protocol": 1, "token": "x",
            "started_at": "now", "home": 5
        }),
    ],
)
def test_corrupt_or_partial_discovery_reads_as_none(tmp_path, payload):
    path = tmp_path / "daemon.json"
    path.write_text(payload, encoding="utf-8")
    assert read_discovery(path) is None


def test_missing_discovery_reads_as_none(tmp_path):
    assert read_discovery(tmp_path / "missing.json") is None
    assert remove_discovery(tmp_path / "missing.json") is False


def test_invalid_write_is_rejected_before_touching_disk(tmp_path):
    path = discovery_path(tmp_path)
    invalid = _sample_info()
    del invalid["token"]
    with pytest.raises(ValueError, match="token"):
        write_discovery(path, invalid)
    assert not path.exists()
    with pytest.raises(TypeError):
        write_discovery(path, ["not", "a", "mapping"])
    with pytest.raises(ValueError, match="port"):
        write_discovery(path, _sample_info(port=0))
    assert not path.exists()


def test_remove_discovery_respects_token_ownership(tmp_path):
    path = discovery_path(tmp_path)
    token = new_token()
    write_discovery(path, _sample_info(token=token))
    assert remove_discovery(path, token="wrong") is False
    assert path.exists()
    assert remove_discovery(path, token=token + "x") is False
    assert path.exists()
    assert remove_discovery(path, token=token) is True
    assert not path.exists()
    assert remove_discovery(path, token=token) is False

    write_discovery(path, _sample_info(token=token))
    assert remove_discovery(path) is True
    assert not path.exists()

    path.write_text("{corrupt", encoding="utf-8")
    assert remove_discovery(path, token=token) is False
    assert path.exists()
    assert remove_discovery(path) is True
    assert not path.exists()


def test_pid_alive_current_child_and_missing():
    assert pid_alive(os.getpid()) is True
    child = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 5
        while not pid_alive(child.pid) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert pid_alive(child.pid) is True
    finally:
        child.terminate()
        child.wait(timeout=10)
    assert pid_alive(child.pid) is False
    for bad in (0, -1, True, None, "123"):
        assert pid_alive(bad) is False


def test_instance_lock_acquire_release_and_context_manager(tmp_path):
    path = tmp_path / "nested" / "daemon.lock"
    lock = InstanceLock(path)
    assert lock.locked is False
    assert lock.acquire() is True
    assert lock.locked is True
    assert lock.acquire() is True
    lock.release()
    lock.release()
    assert lock.locked is False
    assert path.exists()

    with InstanceLock(path) as held:
        assert held.locked is True
    assert held.locked is False
    again = InstanceLock(path)
    assert again.acquire() is True
    again.release()


def _child_env() -> dict[str, str]:
    env = os.environ.copy()
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(ROOT) + (os.pathsep + existing if existing else "")
    return env


def test_instance_lock_second_process_fails_until_release(tmp_path):
    path = tmp_path / "daemon.lock"
    holder_code = (
        "import sys\n"
        "from lingxi.daemon.lifecycle import InstanceLock\n"
        "lock = InstanceLock(sys.argv[1])\n"
        "print('locked' if lock.acquire() else 'busy', flush=True)\n"
        "sys.stdin.readline()\n"
        "lock.release()\n"
    )
    child = subprocess.Popen(
        [sys.executable, "-c", holder_code, str(path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=_child_env(),
    )
    try:
        assert child.stdout is not None and child.stdin is not None
        assert child.stdout.readline().strip() == "locked"
        contender = InstanceLock(path)
        assert contender.acquire() is False
        assert contender.locked is False
        with pytest.raises(AlreadyRunning, match="already held"), InstanceLock(path):
            pass
        child.stdin.write("release\n")
        child.stdin.flush()
        assert child.wait(timeout=10) == 0
        assert contender.acquire() is True
        contender.release()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)


@pytest.mark.skipif(os.name != "nt", reason="Windows DACL is Windows-only")
def test_windows_discovery_has_private_dacl_even_in_a_shared_temp_dir(tmp_path):
    target = discovery_path(tmp_path)
    write_discovery(target, {
        "pid": 1234, "port": 43111, "protocol": 1, "token": "private-token",
        "started_at": "2026-12-20T00:00:00Z",
    })
    out = subprocess.run(
        ["icacls", str(target)], capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=15,
        creationflags=0x08000000, check=False,
    )
    assert out.returncode == 0, out.stderr
    acl = out.stdout.lower()
    for broad in ("authenticated users", "builtin\\users", "everyone", "s-1-5-11", "s-1-1-0"):
        assert broad not in acl, f"broad principal still has access: {acl}"
    assert "nt authority\\system" in acl
    assert "builtin\\administrators" in acl
    assert read_discovery(target) is not None
    # Replacing an existing file must give the new file the same private ACL.
    write_discovery(target, {
        "pid": 1234, "port": 43111, "protocol": 1, "token": "second-token",
        "started_at": "2026-12-20T00:00:01Z",
    })
    out2 = subprocess.run(
        ["icacls", str(target)], capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=15,
        creationflags=0x08000000, check=False,
    )
    assert out2.returncode == 0
    assert "authenticated users" not in out2.stdout.lower()
    assert "private-token" not in target.read_text(encoding="utf-8")
