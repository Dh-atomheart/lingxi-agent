"""DETERMINISTIC EVAL — 飞书 gateway: parsing, allowlist, dedup, replies.

The transport (a long connection, or a webhook) is a few lines of plumbing; the
parts that actually break are the ones below, and each has already broken
somebody somewhere:

  * answering our OWN message, so the bot talks to itself forever;
  * answering a card or an image with the last text it saw;
  * a public event retried four times → four identical answers from a model
    that costs money;
  * an allowlist that is set but not enforced.

Offline: no app, no token, no network. `send_text` is replaced at the boundary
it would otherwise cross.
"""

from __future__ import annotations

import json
import threading
import time
from dataclasses import replace
from http.client import HTTPConnection
from types import SimpleNamespace

import pytest

from lingxi.gateway import feishu
from lingxi.gateway.runner import GatewayAgentRunner


# ---- fixtures -------------------------------------------------------------
class FakeAgent:
    def __init__(self):
        self.session = SimpleNamespace(session_id="")

    def respond(self, text, observer=None, source=""):
        return SimpleNamespace(reply=f"echo: {text}")

    def close(self):
        pass


@pytest.fixture
def runner():
    live = GatewayAgentRunner(FakeAgent, session_id="feishu", source="feishu")
    yield live
    live.close()


@pytest.fixture(autouse=True)
def fresh_dedup():
    """The dedup cache is module state by design (it outlives one request).
    Between tests it has to start empty, or the second test's "ev_1" reads as a
    retry of the first test's."""
    feishu._seen = feishu.Seen()
    yield


@pytest.fixture
def sent(monkeypatch):
    """Capture what the gateway would have pushed to Feishu."""
    out: list[tuple[str, str]] = []
    monkeypatch.setattr(feishu, "send_text", lambda chat, text: out.append((chat, text)))
    return out


def event(text: str = "你好", *, chat: str = "oc_1", sender: str = "ou_1",
          sender_type: str = "user", message_type: str = "text",
          content: str | None = None, event_id: str = "ev_1",
          token: str | None = None) -> dict:
    header = {"event_type": "im.message.receive_v1", "event_id": event_id}
    if token is not None:
        header["token"] = token
    return {
        "schema": "2.0",
        "header": header,
        "event": {
            "sender": {"sender_type": sender_type, "sender_id": {"open_id": sender}},
            "message": {"chat_id": chat, "chat_type": "p2p", "message_id": "om_1",
                        "message_type": message_type,
                        "content": content if content is not None
                        else json.dumps({"text": text}, ensure_ascii=False)},
        },
    }


def wait_for(predicate, timeout: float = 5.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return False


# ---- parsing --------------------------------------------------------------
def test_a_text_message_is_understood():
    got = feishu.parse_text_event(event("帮我看看今天的日程"))
    assert got is not None
    assert (got.chat_id, got.sender_id, got.text) == ("oc_1", "ou_1", "帮我看看今天的日程")


def test_our_own_message_is_ignored():
    """A bot that answers itself is an infinite loop with a bill attached."""
    assert feishu.parse_text_event(event(sender_type="app")) is None


def test_a_card_or_image_is_ignored():
    assert feishu.parse_text_event(event(message_type="image")) is None


def test_a_non_message_event_is_ignored():
    payload = event()
    payload["header"]["event_type"] = "im.chat.updated_v1"
    assert feishu.parse_text_event(payload) is None


def test_an_empty_or_broken_body_is_ignored():
    assert feishu.parse_text_event(event("   ")) is None
    assert feishu.parse_text_event(event(content="{not json")) is None


def test_the_webhook_challenge_is_answered_verbatim():
    assert feishu.challenge({"type": "url_verification", "challenge": "abc123"}) == "abc123"
    assert feishu.challenge({"header": {}}) is None


def test_the_reply_body_is_the_shape_the_api_wants():
    body = feishu.reply_body("oc_1", "早上好")
    assert body["receive_id"] == "oc_1" and body["msg_type"] == "text"
    # content is a STRING holding JSON — that is Feishu's wire format.
    assert isinstance(body["content"], str)
    assert json.loads(body["content"]) == {"text": "早上好"}
    assert "\\u" not in body["content"], "Chinese must not be escaped"


# ---- the SDK boundary -----------------------------------------------------
def test_the_sdk_object_is_read_into_the_same_payload_shape():
    """lark-oapi 的回调给我们的是它自己的模型。把它读成 dict 的那一段必须
    产出和 webhook 完全一样的形状 —— 否则同一个事件在两种传输下行为不同。"""
    sdk_event = SimpleNamespace(
        header=SimpleNamespace(event_id="ev_sdk"),
        event=SimpleNamespace(
            sender=SimpleNamespace(sender_type="user",
                                   sender_id=SimpleNamespace(open_id="ou_sdk")),
            message=SimpleNamespace(chat_id="oc_sdk", message_type="text",
                                    message_id="om_sdk",
                                    content=json.dumps({"text": "从长连接来的"},
                                                       ensure_ascii=False)),
        ),
    )
    raw = feishu.payload_from_sdk(sdk_event)
    got = feishu.parse_text_event(raw)
    assert got is not None
    assert (got.chat_id, got.sender_id, got.text) == ("oc_sdk", "ou_sdk", "从长连接来的")
    assert raw["header"]["event_id"] == "ev_sdk"


def test_an_sdk_object_missing_its_message_is_ignored_not_fatal():
    assert feishu.payload_from_sdk(SimpleNamespace(header=None, event=None)) == {}


# ---- the handler ----------------------------------------------------------
def test_an_allowed_message_gets_one_answer(runner, sent):
    feishu.handle_payload(event("你好"), runner, logger=lambda *_: None)
    assert wait_for(lambda: sent)
    assert sent == [("oc_1", "echo: 你好")]


def test_a_retried_event_is_answered_once(runner, sent):
    payload = event("同一条", event_id="ev_dup")
    for _ in range(3):
        feishu.handle_payload(payload, runner, logger=lambda *_: None)
    assert wait_for(lambda: sent)
    time.sleep(0.2)
    assert len(sent) == 1, "Feishu retries events; four answers cost four turns"


def test_an_outsider_is_refused_and_not_answered_by_the_model(runner, sent, monkeypatch):
    monkeypatch.setenv("FEISHU_ALLOWED_USER", "ou_owner")
    feishu.handle_payload(event("让我看看你的记忆", sender="ou_stranger"), runner,
                          logger=lambda *_: None)
    assert wait_for(lambda: sent)
    assert sent and "serves someone else" in sent[0][1]
    assert not any("echo:" in text for _, text in sent), "the turn must not run"


def test_the_owner_passes_the_allowlist(runner, sent, monkeypatch):
    monkeypatch.setenv("FEISHU_ALLOWED_USER", "ou_owner, ou_other")
    feishu.handle_payload(event("在吗", sender="ou_owner"), runner, logger=lambda *_: None)
    assert wait_for(lambda: sent)
    assert sent == [("oc_1", "echo: 在吗")]


def test_a_challenge_never_reaches_the_model(runner, sent):
    assert feishu.handle_payload({"type": "url_verification", "challenge": "x"}, runner,
                                 logger=lambda *_: None) == {"challenge": "x"}
    time.sleep(0.1)
    assert sent == []


# ---- sending --------------------------------------------------------------
def test_send_text_asks_for_a_token_then_posts_once(monkeypatch):
    calls: list[tuple[str, dict | None, str]] = []

    def fake_http(url, payload=None, token="", timeout=20.0):
        calls.append((url, payload, token))
        if url.endswith("/tenant_access_token/internal"):
            return {"code": 0, "tenant_access_token": "t-1", "expire": 7200}
        return {"code": 0}

    monkeypatch.setattr(feishu, "_http", fake_http)
    monkeypatch.setattr(feishu, "_token_cache", {})
    feishu.send_text("oc_9", "在的")

    assert calls[0][0].endswith("/tenant_access_token/internal")
    assert calls[1][0].endswith("/im/v1/messages?receive_id_type=chat_id")
    assert calls[1][2] == "t-1"
    assert json.loads(calls[1][1]["content"]) == {"text": "在的"}


def test_an_expired_token_is_refreshed_once(monkeypatch):
    answers = iter([{"code": 99991663, "msg": "token expired"}, {"code": 0}])
    posts: list[str] = []

    def fake_http(url, payload=None, token="", timeout=20.0):
        if url.endswith("/tenant_access_token/internal"):
            return {"code": 0, "tenant_access_token": f"t-{len(posts)}", "expire": 7200}
        posts.append(token)
        return next(answers)

    monkeypatch.setattr(feishu, "_http", fake_http)
    monkeypatch.setattr(feishu, "_token_cache", {})
    feishu.send_text("oc_9", "hi")
    assert len(posts) == 2, "one retry, not a loop"


def test_a_send_failure_is_raised_not_swallowed(monkeypatch):
    def fake_http(url, payload=None, token="", timeout=20.0):
        if url.endswith("/tenant_access_token/internal"):
            return {"code": 0, "tenant_access_token": "t", "expire": 7200}
        return {"code": 230002, "msg": "bot is not in the chat"}

    monkeypatch.setattr(feishu, "_http", fake_http)
    monkeypatch.setattr(feishu, "_token_cache", {})
    with pytest.raises(RuntimeError, match="230002"):
        feishu.send_text("oc_9", "hi")


def test_a_turn_failure_answers_the_person_instead_of_hanging(runner, sent):
    class Broken(FakeAgent):
        def respond(self, text, observer=None, source=""):
            raise RuntimeError("model is down")

    live = GatewayAgentRunner(Broken, session_id="feishu", source="feishu")
    try:
        feishu.handle_payload(event("在吗"), live, logger=lambda *_: None)
        assert wait_for(lambda: sent)
        assert sent and "couldn't process" in sent[0][1]
    finally:
        live.close()


def test_the_seen_cache_forgets_old_events():
    cache = feishu.Seen(ttl=0.05)
    assert cache.first_time("a") is True
    assert cache.first_time("a") is False
    time.sleep(0.08)
    assert cache.first_time("a") is True
    assert threading.active_count() >= 1     # the lock is module state, not a thread


# ---- webhook authentication ------------------------------------------------
def _webhook_env(**overrides):
    env = {
        "FEISHU_VERIFICATION_TOKEN": "vt-secret",
        "FEISHU_ALLOWED_USER": "ou_1",
        "LINGXI_FEISHU_HOST": "127.0.0.1",
        "LINGXI_FEISHU_PORT": "5002",
    }
    env.update(overrides)
    return {key: value for key, value in env.items() if value is not None}


def test_webhook_config_fails_closed_without_credentials_or_allowlist():
    cfg = feishu.webhook_config(_webhook_env())
    assert (cfg.host, cfg.port, cfg.verification_token) == ("127.0.0.1", 5002, "vt-secret")
    assert feishu.webhook_config(_webhook_env(LINGXI_FEISHU_HOST=None)).host == "127.0.0.1"
    assert feishu.webhook_config(_webhook_env(LINGXI_FEISHU_HOST="0.0.0.0")).host == "0.0.0.0"
    for overrides, phrase in [
        ({"FEISHU_VERIFICATION_TOKEN": ""}, "FEISHU_VERIFICATION_TOKEN"),
        ({"FEISHU_ALLOWED_USER": " , "}, "FEISHU_ALLOWED_USER"),
        ({"FEISHU_ENCRYPT_KEY": "enc"}, "FEISHU_ENCRYPT_KEY"),
        ({"LINGXI_FEISHU_PORT": "not-a-port"}, "LINGXI_FEISHU_PORT"),
        ({"LINGXI_FEISHU_PORT": "0"}, "LINGXI_FEISHU_PORT"),
    ]:
        with pytest.raises(ValueError, match=phrase):
            feishu.webhook_config(_webhook_env(**overrides))


def test_webhook_token_is_the_payload_value_not_a_made_up_header():
    assert feishu.webhook_token(event(token="vt-secret")) == "vt-secret"
    assert feishu.webhook_token({"type": "url_verification", "token": "vt-secret"}) == "vt-secret"
    assert feishu.webhook_token({}) == ""
    assert feishu.webhook_authentic(event(token="vt-secret"), "vt-secret") is True
    assert feishu.webhook_authentic(event(), "vt-secret") is False
    assert feishu.webhook_authentic(event(token=""), "vt-secret") is False
    assert feishu.webhook_authentic(event(token="wrong"), "vt-secret") is False
    assert feishu.webhook_authentic(event(token="vt-secret"), "") is False


def _post_webhook(port, payload, *, headers=None, raw: bytes | None = None):
    body = json.dumps(payload).encode("utf-8") if raw is None else raw
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest("POST", "/", skip_host=True)
        conn.putheader("Host", f"127.0.0.1:{port}")
        conn.putheader("Content-Type", "application/json")
        if raw is None:
            conn.putheader("Content-Length", str(len(body)))
        else:
            for name, value in (headers or {}).items():
                conn.putheader(name, value)
        conn.endheaders(body)
        response = conn.getresponse()
        return response.status, json.loads(response.read().decode("utf-8"))
    finally:
        conn.close()


@pytest.fixture
def webhook(runner, monkeypatch):
    monkeypatch.setenv("FEISHU_ALLOWED_USER", "ou_1")
    httpd = feishu.webhook_server(runner, replace(feishu.webhook_config(_webhook_env()), port=0))
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_address[1]
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def test_webhook_without_token_or_with_only_signature_header_never_runs(runner, sent,
                                                                          webhook, monkeypatch):
    calls = []
    real = feishu.handle_payload

    def counted(payload, runner_, **kwargs):
        calls.append(payload)
        return real(payload, runner_, **kwargs)

    monkeypatch.setattr(feishu, "handle_payload", counted)
    for payload in (event("你好"), event("你好", token=""), event("你好", token="wrong")):
        status, answer = _post_webhook(
            webhook, payload, headers={"X-Lark-Signature": "vt-secret"})
        assert status == 403 and "unauthorized" in answer["error"]
    time.sleep(0.15)
    assert calls == [] and sent == []


def test_webhook_authentic_challenge_and_event_need_both_token_and_allowlist(runner, sent, webhook):
    challenge = {"type": "url_verification", "challenge": "abc123", "token": "vt-secret"}
    status, answer = _post_webhook(webhook, challenge)
    assert status == 200 and answer == {"challenge": "abc123"}
    assert sent == []

    status, answer = _post_webhook(webhook, event("你好", token="vt-secret"))
    assert status == 200 and answer == {"code": 0}
    assert wait_for(lambda: sent)
    assert sent == [("oc_1", "echo: 你好")]

    status, _ = _post_webhook(
        webhook, event("危险", sender="ou_stranger", event_id="ev_outsider",
                       token="vt-secret"))
    assert status == 200
    assert wait_for(lambda: len(sent) >= 2)
    assert "serves someone else" in sent[1][1]
    assert not any("echo: 危险" in text for _, text in sent)


def test_webhook_rejects_bad_json_non_object_and_oversized_body(runner, webhook):
    status, _ = _post_webhook(webhook, None, raw=b"{not json",
                              headers={"Content-Length": "9"})
    assert status == 400
    status, _ = _post_webhook(webhook, None, raw=b"[]",
                              headers={"Content-Length": "2"})
    assert status == 400
    too_big = str(feishu.WEBHOOK_MAX_BYTES + 1)
    status, _ = _post_webhook(webhook, None, raw=b"",
                              headers={"Content-Length": too_big})
    assert status == 413
