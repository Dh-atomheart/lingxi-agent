"""Desktop capability ACL stays minimal: only loopback completion notifications."""
import json
from pathlib import Path

CAPS = Path(__file__).resolve().parents[2] / "desktop" / "src-tauri" / "capabilities"
ROOT = Path(__file__).resolve().parents[2]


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


def test_one_click_launcher_registers_aumid_shortcut_for_windows_toasts():
    cmd = (ROOT / "start-desktop.cmd").read_text(encoding="utf-8")
    ps = (ROOT / "desktop" / "packaging" / "register-aumid.ps1").read_text(encoding="utf-8")
    assert r"desktop\packaging\register-aumid.ps1" in cmd
    assert r'-Exe "%STAGED_EXE%"' in cmd
    assert "ai.lingxi.desktop" in ps
    assert "9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3" in ps  # System.AppUserModel.ID
    assert r"Start Menu\Programs\Lingxi.lnk" in ps
