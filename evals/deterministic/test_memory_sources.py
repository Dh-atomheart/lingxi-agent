"""Every person-facing gateway is in the one registry used by hooks and capture."""

from __future__ import annotations

from lingxi.gateway.sources import GATEWAY_SOURCES, SOURCES, hooks_allowed, is_user_source


def test_all_implemented_person_gateways_are_registered_once():
    expected = {
        "cli", "dashboard", "telegram", "discord", "whatsapp", "voice", "feishu", "wechat",
    }
    assert set(GATEWAY_SOURCES) == expected
    assert len(GATEWAY_SOURCES) == len(set(GATEWAY_SOURCES)) == len(SOURCES)
    assert is_user_source("feishu") and hooks_allowed("feishu")
    assert is_user_source("wechat") and hooks_allowed("wechat")
    assert not hooks_allowed("brief") and not is_user_source("arena")


def test_the_plugin_allowlist_no_longer_lives_in_app_py():
    from lingxi import app

    assert set(app.GATEWAY_SOURCES) == set(GATEWAY_SOURCES)
