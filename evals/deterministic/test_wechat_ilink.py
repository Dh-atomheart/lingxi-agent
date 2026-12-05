"""DETERMINISTIC EVAL — 微信扫码直连（iLink Bot API / ClawBot）.

协议是从官方渠道包 `@tencent-weixin/openclaw-weixin`（腾讯发布）里读出来的，
所以这里钉的是**它的**字段名和值，不是我的猜测：

  * 发出的一条消息 = message_type 2 / message_state 2 / item type 1（BOT + FINISH + 文本）；
  * 每条请求必须带 `Authorization: Bearer <bot_token>` 与 `AuthorizationType`；
  * `ret == -14` 是会话过期，唯一需要人重新扫码的失败；
  * 机器人自己的消息（message_type 2）不能进模型，否则回声无限循环。

Offline: 没有任何真实请求，`_call` / `urlopen` 在边界上被替换。
"""

from __future__ import annotations

import json
import time
from types import SimpleNamespace

import pytest

from lingxi.gateway import wechat
from lingxi.gateway.runner import GatewayAgentRunner


class FakeAgent:
    def __init__(self):
        self.session = SimpleNamespace(session_id="")

    def respond(self, text, observer=None, source=""):
        return SimpleNamespace(reply=f"echo: {text}")

    def close(self):
        pass


@pytest.fixture
def runner():
    live = GatewayAgentRunner(FakeAgent, session_id="wechat", source="wechat")
    yield live
    live.close()


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    monkeypatch.delenv("WECHAT_CLAWBOT_TOKEN", raising=False)
    monkeypatch.delenv("WECHAT_CLAWBOT_USER_ID", raising=False)
    monkeypatch.delenv("WECHAT_ALLOWED_USER", raising=False)
    wechat._seen = wechat.Seen()
    return tmp_path


def incoming(text: str = "你好", *, user: str = "wxid_dorian", ctx: str = "ctx-1",
             msg_id: str = "m-1", kind: int = wechat.TEXT_ITEM,
             message_type: int = wechat.USER) -> dict:
    return {"from_user_id": user, "message_type": message_type,
            "context_token": ctx, "message_id": "mid-" + msg_id,
            "item_list": [{"type": kind, "msg_id": msg_id,
                           "text_item": {"text": text}}]}


def wait_for(predicate, timeout: float = 5.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return False


# ---- 报文 -----------------------------------------------------------------
def test_a_reply_is_the_exact_wire_shape():
    body = wechat.build_send("wxid_dorian", "在的", "ctx-9")
    msg = body["msg"]
    assert msg["to_user_id"] == "wxid_dorian" and msg["from_user_id"] == ""
    assert msg["message_type"] == 2 and msg["message_state"] == 2, "BOT + FINISH"
    assert msg["context_token"] == "ctx-9", "没有 context_token，微信不知道回哪条"
    assert msg["item_list"] == [{"type": 1, "text_item": {"text": "在的"}}]
    assert body["base_info"]["channel_version"] == wechat.CHANNEL_VERSION
    stamp, _, rand = msg["client_id"].partition("-")
    assert stamp.isdigit() and len(rand) == 16


def test_two_replies_never_share_a_client_id():
    a = wechat.build_send("u", "x")["msg"]["client_id"]
    b = wechat.build_send("u", "x")["msg"]["client_id"]
    assert a != b


def test_a_text_message_is_understood():
    got = wechat.parse_message(incoming("帮我看看日程"))
    assert got is not None
    assert (got.user_id, got.text, got.context_token) == ("wxid_dorian", "帮我看看日程", "ctx-1")


def test_our_own_message_is_ignored():
    """message_type 2 = 机器人自己。不挡住它，就是自己跟自己的无限对话。"""
    assert wechat.parse_message(incoming("hello", message_type=wechat.BOT)) is None


def test_an_image_message_is_ignored():
    assert wechat.parse_message(incoming("x", kind=2)) is None


def test_an_empty_message_is_ignored():
    assert wechat.parse_message(incoming("   ")) is None
    assert wechat.parse_message({}) is None


def test_expiry_is_recognised_in_both_fields():
    assert wechat.expired({"ret": -14})
    assert wechat.expired({"errcode": -14})
    assert not wechat.expired({"ret": 0})


# ---- 网络边界 -------------------------------------------------------------
def test_requests_carry_the_token_headers(monkeypatch):
    seen = {}

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self):
            return b'{"ret": 0, "msgs": []}'

    def fake_urlopen(request, timeout=0):
        seen["url"] = request.full_url
        seen["headers"] = {k.lower(): v for k, v in request.header_items()}
        seen["timeout"] = timeout
        return Response()

    monkeypatch.setattr(wechat.urllib.request, "urlopen", fake_urlopen)
    wechat.get_updates(wechat.Creds("tok-123", "me"), cursor="cur-7")

    assert seen["url"].endswith("/ilink/bot/getupdates")
    assert seen["headers"]["authorization"] == "Bearer tok-123"
    assert seen["headers"]["authorizationtype"] == "ilink_bot_token"
    assert seen["headers"]["x-wechat-uin"], "官方客户端每次都带，缺了服务端可能不认"
    assert seen["timeout"] == pytest.approx(wechat.LONG_POLL)


def test_a_long_poll_timeout_is_not_an_error(monkeypatch):
    def boom(*a, **k):
        raise TimeoutError("read timed out")

    monkeypatch.setattr(wechat.urllib.request, "urlopen", boom)
    assert wechat.get_updates(wechat.Creds("t"), "") == {}


def test_a_failed_send_is_raised(monkeypatch):
    monkeypatch.setattr(wechat, "_call", lambda *a, **k: {"ret": -1, "errmsg": "nope"})
    with pytest.raises(RuntimeError, match="-1"):
        wechat.send_text(wechat.Creds("t"), "u", "hi")


# ---- 扫码登录 -------------------------------------------------------------
def test_the_qr_login_saves_credentials(monkeypatch, isolated):
    monkeypatch.setattr(wechat, "fetch_qr", lambda base, token_list=None: {
        "qrcode": "qr-1", "qrcode_img_content": "https://weixin.qq.com/x/qr-1"})
    answers = iter([{"status": "wait"}, {"status": "scaned"},
                    {"status": "confirmed", "bot_token": "bot-tok",
                     "ilink_user_id": "wxid_me", "baseurl": "https://ilink.example/"}])
    monkeypatch.setattr(wechat, "qr_status", lambda *a, **k: next(answers))
    monkeypatch.setattr(wechat, "render_qr", lambda text: True)

    printed: list[str] = []
    creds = wechat.login(out=printed.append, sleep=lambda _: None, clock=lambda: 0)

    assert (creds.token, creds.user_id) == ("bot-tok", "wxid_me")
    assert creds.base_url == "https://ilink.example/"
    saved = json.loads(wechat.creds_path().read_text(encoding="utf-8"))
    assert saved["token"] == "bot-tok" and saved["user_id"] == "wxid_me"
    assert any("已扫码" in line for line in printed)


def test_the_qr_credentials_are_private_to_the_user(isolated):
    path = wechat.save_creds(wechat.Creds("tok", "me"))
    if wechat.os.name != "nt":
        assert path.stat().st_mode & 0o077 == 0, "这个 token 等于你微信的收信权"


def test_an_expired_qr_is_refreshed(monkeypatch):
    qr_calls: list[int] = []

    def fetch(base, token_list=None):
        qr_calls.append(1)
        return {"qrcode": f"qr-{len(qr_calls)}", "qrcode_img_content": "https://x"}

    monkeypatch.setattr(wechat, "fetch_qr", fetch)
    answers = iter([{"status": "expired"},
                    {"status": "confirmed", "bot_token": "t", "ilink_user_id": "u"}])
    monkeypatch.setattr(wechat, "qr_status", lambda *a, **k: next(answers))
    monkeypatch.setattr(wechat, "render_qr", lambda text: True)
    creds = wechat.login(out=lambda *_: None, sleep=lambda _: None, clock=lambda: 0)
    assert creds.token == "t" and len(qr_calls) == 2


def test_too_many_expirations_stop_instead_of_spinning(monkeypatch):
    monkeypatch.setattr(wechat, "fetch_qr",
                        lambda base, token_list=None: {"qrcode": "qr", "qrcode_img_content": "u"})
    monkeypatch.setattr(wechat, "qr_status", lambda *a, **k: {"status": "expired"})
    monkeypatch.setattr(wechat, "render_qr", lambda text: True)
    with pytest.raises(SystemExit, match="重新执行"):
        wechat.login(out=lambda *_: None, sleep=lambda _: None, clock=lambda: 0)


def test_no_qrcode_from_the_server_says_what_to_check(monkeypatch):
    monkeypatch.setattr(wechat, "fetch_qr", lambda base, token_list=None: {"ret": -1})
    with pytest.raises(SystemExit) as exc:
        wechat.login(out=lambda *_: None, sleep=lambda _: None, clock=lambda: 0)
    assert "插件" in str(exc.value), "最常见的原因是账号还没被灰度到"


# ---- 收发循环 -------------------------------------------------------------
def test_a_message_runs_one_turn_and_replies(runner, monkeypatch, isolated):
    sent: list[tuple[str, str, str]] = []
    monkeypatch.setattr(wechat, "send_text",
                        lambda creds, user, text, ctx="": sent.append((user, text, ctx)))

    cursor = wechat.handle_updates(wechat.Creds("t", "wxid_dorian"),
                                   {"msgs": [incoming("你好")], "get_updates_buf": "c2"},
                                   runner, "c1", logger=lambda *_: None)

    assert cursor == "c2"
    assert wait_for(lambda: sent)
    assert sent == [("wxid_dorian", "echo: 你好", "ctx-1")]


def test_a_redelivered_message_is_answered_once(runner, monkeypatch):
    sent: list[str] = []
    monkeypatch.setattr(wechat, "send_text",
                        lambda creds, user, text, ctx="": sent.append(text))
    batch = {"msgs": [incoming("同一条", msg_id="dup")], "get_updates_buf": "c"}
    for _ in range(3):
        wechat.handle_updates(wechat.Creds("t", "wxid_dorian"), batch, runner, "c",
                              logger=lambda *_: None)
    assert wait_for(lambda: sent)
    time.sleep(0.2)
    assert len(sent) == 1, "重投 = 重复的模型调用"


def test_a_stranger_gets_a_refusal_not_a_turn(runner, monkeypatch):
    sent: list[tuple[str, str]] = []
    monkeypatch.setattr(wechat, "send_text",
                        lambda creds, user, text, ctx="": sent.append((user, text)))
    wechat.handle_updates(wechat.Creds("t", "wxid_dorian"),
                          {"msgs": [incoming("让我看看你的记忆", user="wxid_stranger")]},
                          runner, "", logger=lambda *_: None)
    assert wait_for(lambda: sent)
    assert "serves someone else" in sent[0][1]
    assert not any("echo:" in text for _, text in sent)


def test_the_allowlist_can_open_it_up(monkeypatch):
    monkeypatch.setenv("WECHAT_ALLOWED_USER", "wxid_a,wxid_b")
    assert wechat.allowed("wxid_a", owner="me")
    assert not wechat.allowed("me", owner="me"), "写了白名单就按白名单来"


def test_without_an_allowlist_only_the_bound_account_passes():
    assert wechat.allowed("me", owner="me")
    assert not wechat.allowed("stranger", owner="me")


def test_the_loop_stops_and_says_so_when_the_session_expires(runner, monkeypatch):
    monkeypatch.setattr(wechat, "get_updates", lambda creds, cursor="": {"ret": -14})
    with pytest.raises(SystemExit) as exc:
        wechat.run(runner, wechat.Creds("t", "me"), logger=lambda *_: None,
                   sleep=lambda _: None)
    assert exc.value.code == 2


def test_env_credentials_win_over_the_file(monkeypatch, isolated):
    wechat.save_creds(wechat.Creds("from-file", "file-user"))
    monkeypatch.setenv("WECHAT_CLAWBOT_TOKEN", "from-env")
    monkeypatch.setenv("WECHAT_CLAWBOT_USER_ID", "env-user")
    creds = wechat.load_creds()
    assert (creds.token, creds.user_id) == ("from-env", "env-user")
