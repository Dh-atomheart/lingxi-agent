"""DETERMINISTIC EVAL — WhatsApp webhook: signature, allowlist, dedupe."""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
import time
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from lingxi import config, integrations
from lingxi.gateway import whatsapp


def _payload(message_id="wamid.1", sender="15551234567", text="hello"):
    message = {"from": sender, "text": {"body": text}}
    if message_id is not None:
        message["id"] = message_id
    return {"entry": [{"changes": [{"value": {"messages": [message]}}]}]}


def _post(port, payload, secret="app-secret", signature=None):
    body = json.dumps(payload).encode("utf-8")
    expected = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("POST", "/webhook", body=body, headers={
            "Content-Type": "application/json",
            "X-Hub-Signature-256": expected if signature is None else signature,
        })
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def _wait_for(predicate, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return False


def test_allowed_phones_is_required_and_normalized():
    assert whatsapp.allowed_phones(" +15551234567, 15550000000, ") == frozenset({
        "15551234567", "15550000000"})
    assert whatsapp.allowed_phones("") == frozenset()
    with pytest.raises(ValueError, match="WHATSAPP_ALLOWED_PHONE"):
        whatsapp.require_allowed_phones(" , ")
    with pytest.raises(ValueError, match="WHATSAPP_ALLOWED_PHONE"):
        whatsapp._build_handler("t", "p", "v", "s", "", responder=lambda _text: None)


def test_seen_is_bounded_and_expires():
    now = [0.0]
    seen = whatsapp.Seen(ttl=10.0, max_entries=2, clock=lambda: now[0])
    assert seen.first_time("a") is True
    assert seen.first_time("a") is False
    assert seen.first_time("b") is True
    assert seen.first_time("c") is True
    assert seen.first_time("a") is True, "the oldest entry is evicted when full"
    now[0] = 11.0
    assert seen.first_time("b") is True, "an expired id is accepted again"
    assert seen.first_time("") is False


@pytest.fixture
def gateway(monkeypatch):
    calls: list[str] = []
    sent: list[tuple[str, str]] = []

    def respond(text):
        calls.append(text)
        return SimpleNamespace(reply=f"echo: {text}")

    monkeypatch.setattr(whatsapp, "_send_message",
                        lambda token, pnid, to, text: sent.append((to, text)) or True)
    handler = whatsapp._build_handler(
        "token", "phone-number-id", "verify-token", "app-secret",
        "15551234567, +15550000000", responder=respond)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield {"port": httpd.server_address[1], "calls": calls, "sent": sent}
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def test_signed_allowed_message_runs_once_despite_retry(gateway):
    port, calls, sent = gateway["port"], gateway["calls"], gateway["sent"]
    status, _ = _post(port, _payload())
    assert status == 200
    assert _wait_for(lambda: len(sent) == 1)
    assert calls == ["hello"]
    assert sent == [("15551234567", "echo: hello")]

    status, _ = _post(port, _payload())       # Meta retries the same message id
    assert status == 200
    time.sleep(0.15)
    assert calls == ["hello"] and len(sent) == 1

    status, _ = _post(port, _payload(message_id="wamid.2", text="second"))
    assert status == 200
    assert _wait_for(lambda: len(sent) == 2)
    assert calls == ["hello", "second"]


def test_unlisted_sender_missing_id_and_bad_signature_never_run(gateway):
    port, calls, sent = gateway["port"], gateway["calls"], gateway["sent"]
    for payload, signature in [
        (_payload(message_id="wamid.other", sender="19999999999"), None),
        (_payload(message_id=None), None),
        (_payload(message_id="wamid.bad"), "sha256=not-valid"),
    ]:
        status, _ = _post(port, payload, signature=signature)
        assert status == 403 if signature else 200
    time.sleep(0.15)
    assert calls == [] and sent == []


def test_integration_registry_requires_the_whatsapp_allowlist():
    from lingxi.integrations import INTEGRATIONS

    item = next(i for i in INTEGRATIONS if i.key == "whatsapp")
    field = next(f for f in item.env if f.name == "WHATSAPP_ALLOWED_PHONE")
    assert field.required is True


def test_start_in_background_refuses_when_allowlist_is_empty(monkeypatch):
    monkeypatch.setattr(config, "load_settings", lambda: SimpleNamespace(
        whatsapp_token="token", whatsapp_phone_number_id="phone-id"))
    monkeypatch.setattr(integrations, "channel_enabled", lambda key: True)
    monkeypatch.setenv("WHATSAPP_VERIFY_TOKEN", "verify")
    monkeypatch.setenv("WHATSAPP_APP_SECRET", "secret")
    monkeypatch.setenv("WHATSAPP_ALLOWED_PHONE", "")
    with pytest.raises(ValueError, match="WHATSAPP_ALLOWED_PHONE"):
        whatsapp.start_in_background()


def test_main_refuses_when_allowlist_is_empty(monkeypatch):
    monkeypatch.setattr(config, "load_settings", lambda: SimpleNamespace(
        whatsapp_token="token", whatsapp_phone_number_id="phone-id"))
    monkeypatch.setattr(integrations, "channel_enabled", lambda key: True)
    monkeypatch.setenv("WHATSAPP_ALLOWED_PHONE", "")
    with pytest.raises(SystemExit, match="WHATSAPP_ALLOWED_PHONE"):
        whatsapp.main()
