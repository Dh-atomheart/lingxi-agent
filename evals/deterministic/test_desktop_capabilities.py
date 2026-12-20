"""Desktop capability ACL stays minimal: only loopback completion notifications."""
import json
from pathlib import Path

CAPS = Path(__file__).resolve().parents[2] / "desktop" / "src-tauri" / "capabilities"


def _load(name: str) -> dict:
    return json.loads((CAPS / name).read_text(encoding="utf-8"))


def test_default_capability_grants_only_core_default_to_main_window():
    cap = _load("default.json")
    assert cap["windows"] == ["main"]
    assert cap["permissions"] == ["core:default"]
    assert "remote" not in cap


def test_notification_capability_is_loopback_only_and_adds_no_privileged_plugin():
    cap = _load("notifications.json")
    assert cap["windows"] == ["main"]
    assert cap["permissions"] == ["notification:default"]
    assert cap["remote"] == {"urls": ["http://127.0.0.1:*"]}
    flattened = " ".join(cap["permissions"]).lower()
    for forbidden in ("shell", "fs", "http", "process", "dialog", "opener", "autostart", "global-shortcut"):
        assert forbidden not in flattened


def test_no_other_desktop_capability_widens_ipc_by_accident():
    names = sorted(p.name for p in CAPS.glob("*.json"))
    assert names == ["default.json", "notifications.json"]
