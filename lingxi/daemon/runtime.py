"""Daemon lifecycle: lock, discovery, authenticated server and background jobs."""

from __future__ import annotations

import http.client
import json
import os
import signal
import sys
import threading
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from lingxi.daemon.auth import new_token
from lingxi.daemon.discovery import (
    discovery_path,
    read_discovery,
    remove_discovery,
    write_discovery,
)
from lingxi.daemon.lifecycle import InstanceLock, LifecycleCoordinator
from lingxi.daemon.protocol import APP_ID, LOCK_FILENAME, PROTOCOL_VERSION
from lingxi.daemon.server import make_server


@dataclass
class BackgroundServices:
    supervisor: Any
    scheduler: Any
    runner: Any


def _start_background(coordinator: Any = None) -> BackgroundServices:
    """Start gateways, push registration and the scheduled-task thread."""
    from lingxi.app import Lingxi
    from lingxi.config import load_settings
    from lingxi.db import connect
    from lingxi.gateway import push
    from lingxi.gateway.delivery import send as delivery_send
    from lingxi.gateway.discord import start_in_background as start_discord
    from lingxi.gateway.runner import GatewayAgentRunner as _Runner
    from lingxi.gateway.supervisor import GatewaySupervisor
    from lingxi.gateway.telegram import start_in_background as start_telegram
    from lingxi.gateway.whatsapp import start_in_background as start_whatsapp
    from lingxi.integrations import (
        INTEGRATIONS,
        register_gateway_reloader,
        register_gateway_status_provider,
    )
    from lingxi.ops import scheduler as _scheduler

    gateway_items = [item for item in INTEGRATIONS if item.reload.value == "gateway"]
    supervisor = GatewaySupervisor(
        {
            "telegram": lambda: start_telegram(coordinator=coordinator),
            "discord": lambda: start_discord(coordinator=coordinator),
            "whatsapp": lambda: start_whatsapp(coordinator=coordinator),
        },
        {item.key: tuple(field.name for field in item.env) for item in gateway_items},
    )
    register_gateway_status_provider(supervisor.status)
    register_gateway_reloader(supervisor.reconcile)
    supervisor.reconcile()

    sched_runner = None
    try:
        push.register_all()
        # The scheduler's whole tick (claim, model, delivery) holds one lease;
        # its runner must not acquire a nested lease that draining would reject.
        sched_runner = _Runner(
            Lingxi, session_id="schedule", source="schedule")
        sched_home = load_settings().home

        def _deliver(task, text: str, images, home=sched_home):
            path = _scheduler.write_outbox(home, task, text)
            if not task.deliver:
                # No delivery target is not a failure: writing the outbox is the job.
                return True, f"saved to {path}（未设投递目标，只写 outbox）"
            ok, note = delivery_send(task.deliver, text, images)
            return ok, f"{note} · saved to {path}"

        scheduler_thread = _scheduler.Scheduler(
            lambda: connect(sched_home), sched_runner, _deliver,
            coordinator=coordinator,
        )
        scheduler_thread.start()
    except BaseException:
        if sched_runner is not None:
            sched_runner.close()
        supervisor.shutdown()
        raise
    return BackgroundServices(
        supervisor=supervisor,
        scheduler=scheduler_thread,
        runner=sched_runner,
    )


def _stop_background(services: BackgroundServices | None) -> None:
    if services is None:
        return
    try:
        still_active = services.scheduler.stop()
        if still_active is True and hasattr(services.scheduler, "wait_idle"):
            services.scheduler.wait_idle()
    finally:
        try:
            services.runner.close()
        finally:
            services.supervisor.shutdown()


def _raise_keyboard_interrupt(signum: int, frame: Any) -> None:
    raise KeyboardInterrupt


def daemon_healthy(port: int, timeout: float = 0.75) -> bool:
    """Probe the loopback health endpoint without using environment proxies."""
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return False
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", "/api/health")
        response = conn.getresponse()
        body = response.read(8192)
        if response.status != 200:
            return False
        payload = json.loads(body.decode("utf-8"))
        return (
            isinstance(payload, dict)
            and payload.get("ok") is True
            and payload.get("app") == APP_ID
            and payload.get("protocol") == PROTOCOL_VERSION
        )
    except Exception:
        return False
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _info_value(info: Any, key: str, default: Any = None) -> Any:
    if isinstance(info, Mapping):
        return info.get(key, default)
    return getattr(info, key, default)


def _set_info_home(info: Any, home: Path) -> None:
    if info is None:
        return
    try:
        if isinstance(info, dict):
            if not info.get("home"):
                info["home"] = str(home)
        elif getattr(info, "home", None) is None:
            info.home = str(home)
    except Exception:
        pass


def run_daemon(
    home: str | os.PathLike[str] | None = None,
    *,
    start_background: bool = False,
    serve_forever: bool = True,
    server_factory: Any = None,
    background_starter: Any = None,
) -> int:
    """Run one daemon instance; return 0 after a clean exit, 1 if lock-held."""
    if home is None:
        from lingxi.config import load_settings

        home_path = Path(load_settings().home)
    else:
        home_path = Path(home)
    home_path.mkdir(parents=True, exist_ok=True)
    discovery_file = discovery_path(home_path)
    lock = InstanceLock(home_path / LOCK_FILENAME)
    if not lock.acquire():
        existing = read_discovery(discovery_file)
        if existing is not None and daemon_healthy(existing.port):
            print(
                f"Lingxi daemon already running → http://127.0.0.1:{existing.port}",
                file=sys.stderr,
            )
            return 0
        print(
            "Lingxi daemon is already running or starting; not starting another instance.",
            file=sys.stderr,
        )
        return 1

    server = None
    info = None
    services = None
    runs = None
    coordinator = LifecycleCoordinator()
    token = new_token()
    actual_token = token
    previous_sigterm = None
    sigterm_installed = False
    try:
        factory = server_factory or make_server
        server, info = factory(token=token, port=0, host="127.0.0.1")
        try:
            server.home = str(home_path)
        except Exception:
            pass
        from lingxi.daemon.runs import RunManager

        runs = RunManager(home_path, coordinator=coordinator)
        runs.start()
        server.run_manager = runs
        server.coordinator = coordinator
        _set_info_home(info, home_path)
        actual_token = _info_value(info, "token", token)
        port = _info_value(info, "port", None)
        if port is None:
            port = server.server_address[1]
        write_discovery(discovery_file, info)
        print(f"Lingxi daemon → http://127.0.0.1:{port}", flush=True)
        if start_background:
            if background_starter is None:
                services = _start_background(coordinator=coordinator)
            else:
                services = background_starter()
        if (
            serve_forever
            and threading.current_thread() is threading.main_thread()
            and hasattr(signal, "SIGTERM")
        ):
            try:
                previous_sigterm = signal.getsignal(signal.SIGTERM)
                signal.signal(signal.SIGTERM, _raise_keyboard_interrupt)
                sigterm_installed = True
            except (ValueError, OSError):
                sigterm_installed = False
        try:
            if serve_forever:
                server.serve_forever()
        except KeyboardInterrupt:
            pass
    finally:
        coordinator.begin_drain()
        if runs is not None:
            try:
                runs.begin_drain()
            except Exception:
                pass
        # A normal shutdown already waited for all registered work.  On an
        # interrupt this is the one wait that keeps a claimed turn from being
        # abandoned halfway through its last write.
        coordinator.wait_idle()
        try:
            if runs is not None:
                runs.stop(timeout=1.0)
        finally:
            try:
                _stop_background(services)
            finally:
                try:
                    if server is not None:
                        server.server_close()
                finally:
                    try:
                        if info is not None:
                            remove_discovery(discovery_file, token=actual_token)
                    finally:
                        try:
                            if sigterm_installed and previous_sigterm is not None:
                                signal.signal(signal.SIGTERM, previous_sigterm)
                        except (ValueError, OSError):
                            pass
                        lock.release()
    return 0


def main(home: str | os.PathLike[str] | None = None, **kwargs: Any) -> int:
    """Test-friendly runtime entry; real CLI passes start_background=True."""
    return run_daemon(home, **kwargs)


__all__ = [
    "BackgroundServices",
    "_start_background",
    "_stop_background",
    "daemon_healthy",
    "main",
    "run_daemon",
]
