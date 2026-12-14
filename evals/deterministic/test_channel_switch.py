"""DETERMINISTIC EVAL — 渠道开关：配好了也可以选择不用.

每张渠道卡片现在有一个开关，和 `Configure` 分开：关掉它**不删凭据**，所以再打开
是一下点击，而不是重新填一遍 token。

钉住五件事：
  1. 默认是开着的 —— 老用户升级后不会发现自己的渠道"突然消失了";
  2. 关掉是关掉，配置状态不变（DISABLED ≠ not_configured）;
  3. 一个变量管所有渠道（LINGXI_DISABLED_CHANNELS），不再给每个渠道发明一个;
  4. Discord 的开关和代理绑定：没有 HTTPS_PROXY 不许打开，理由要说人话;
  5. 网关自己也要认这个开关 —— 只在 UI 上灰掉而进程照跑，等于没做。
"""

from __future__ import annotations

import pytest

from lingxi.integrations import (
    INTEGRATIONS,
    IntegrationState,
    _status,
    apply_channel_disabled,
    channel_blocker,
    channel_enabled,
    channel_keys,
    disabled_channels,
    list_connections,
)

CHANNELS = ("telegram", "discord", "wechat", "feishu", "whatsapp")


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    monkeypatch.delenv("LINGXI_DISABLED_CHANNELS", raising=False)
    for name in ("DISCORD_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.delenv(name, raising=False)


def integration(key: str):
    return next(i for i in INTEGRATIONS if i.key == key)


# ---- 默认与解析 -----------------------------------------------------------
def test_every_channel_is_a_switch_and_nothing_else_is():
    assert channel_keys() == CHANNELS
    assert all(integration(k).group == "Channels" for k in channel_keys())
    assert "notion" not in channel_keys(), "记忆后端不是渠道，不该带开关"


def test_channels_are_on_unless_someone_turns_them_off():
    assert disabled_channels() == set()
    assert all(channel_enabled(k) for k in CHANNELS)


def test_one_variable_holds_all_of_them(monkeypatch):
    monkeypatch.setenv("LINGXI_DISABLED_CHANNELS", " discord , ,telegram ")
    assert disabled_channels() == {"discord", "telegram"}
    assert not channel_enabled("telegram")
    assert channel_enabled("wechat")


# ---- Discord 与代理绑定 ---------------------------------------------------
def test_discord_is_blocked_without_a_proxy_and_says_which_variable():
    assert channel_blocker("discord") == "" or "HTTPS_PROXY" in channel_blocker("discord")
    blocker = channel_blocker("discord", {})
    assert "HTTPS_PROXY" in blocker and "127.0.0.1" in blocker


def test_discord_is_unblocked_by_any_of_the_proxy_variables():
    assert channel_blocker("discord", {"HTTPS_PROXY": "http://127.0.0.1:7897"}) == ""
    assert channel_blocker("discord", {"DISCORD_PROXY": "http://127.0.0.1:7897"}) == ""
    assert channel_blocker("discord", {"ALL_PROXY": "http://127.0.0.1:7897"}) == ""


def test_no_other_channel_cares_about_the_proxy():
    for key in ("telegram", "wechat", "feishu", "whatsapp"):
        assert channel_blocker(key, {}) == ""


# ---- 状态 ----------------------------------------------------------------
DISCORD_ENV = {"DISCORD_BOT_TOKEN": "token"}


def test_a_configured_discord_without_a_proxy_needs_setup_and_says_why():
    # Without the extra the card says "missing discord extra", which IS the
    # right answer and not what these three are about.
    pytest.importorskip("discord", reason="the [discord] extra decides this state")
    status = _status(integration("discord"), DISCORD_ENV)
    assert status.state is IntegrationState.INSTALLED_BUT_UNCONFIGURED
    assert "HTTPS_PROXY" in status.message


def test_a_configured_discord_with_a_proxy_is_configured():
    # Without the extra the card says "missing discord extra", which IS the
    # right answer and not what these three are about.
    pytest.importorskip("discord", reason="the [discord] extra decides this state")
    env = dict(DISCORD_ENV, HTTPS_PROXY="http://127.0.0.1:7897")
    assert _status(integration("discord"), env).state is IntegrationState.CONFIGURED


def test_switched_off_is_its_own_state_not_a_missing_configuration():
    # Without the extra the card says "missing discord extra", which IS the
    # right answer and not what these three are about.
    pytest.importorskip("discord", reason="the [discord] extra decides this state")
    env = dict(DISCORD_ENV, HTTPS_PROXY="http://127.0.0.1:7897",
               LINGXI_DISABLED_CHANNELS="discord")
    status = _status(integration("discord"), env)
    assert status.state is IntegrationState.DISABLED
    assert "停用" in status.message


def test_a_channel_nobody_configured_stays_not_configured():
    env = {"LINGXI_DISABLED_CHANNELS": "telegram"}
    assert _status(integration("telegram"), env).state is IntegrationState.NOT_CONFIGURED


# ---- 打开 / 关闭 ---------------------------------------------------------
def test_switching_a_channel_off_writes_the_list_and_keeps_the_token(monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "keep-me")
    result = apply_channel_disabled("telegram", disabled=True)
    assert result.ok
    assert disabled_channels() == {"telegram"}
    assert not channel_enabled("telegram")
    import os

    assert os.environ.get("TELEGRAM_BOT_TOKEN") == "keep-me", "关开关不许动凭据"


def test_switching_it_back_on_removes_it_from_the_list():
    apply_channel_disabled("telegram", disabled=True)
    assert apply_channel_disabled("telegram", disabled=False).ok
    assert disabled_channels() == set()


def test_discord_refuses_to_switch_on_without_a_proxy():
    result = apply_channel_disabled("discord", disabled=False)
    assert not result.ok
    assert "HTTPS_PROXY" in result.error
    assert "discord" not in disabled_channels(), "被拒绝时不该留下半截状态"


def test_an_unknown_key_is_refused():
    assert not apply_channel_disabled("notion", disabled=True).ok


# ---- 视图与网关 ----------------------------------------------------------
def test_the_card_knows_it_has_a_switch(monkeypatch):
    monkeypatch.setenv("LINGXI_DISABLED_CHANNELS", "wechat")
    views = {view.key: view for view in list_connections()}
    assert views["wechat"].runner is True and views["wechat"].on is False
    assert views["telegram"].runner is True and views["telegram"].on is True
    assert views["notion"].runner is False, "记忆后端没有开关"


def test_the_gateway_itself_honours_the_switch(monkeypatch):
    """UI 上灰掉不等于进程停了 —— 这一条钉的是启动入口自己也会检查。"""
    from lingxi.gateway import discord as gateway

    monkeypatch.setenv("DISCORD_BOT_TOKEN", "token")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:7897")
    monkeypatch.setenv("LINGXI_DISABLED_CHANNELS", "discord")
    assert gateway.start_in_background() is None
