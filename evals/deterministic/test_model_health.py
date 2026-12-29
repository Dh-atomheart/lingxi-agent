"""DETERMINISTIC EVAL — manual model probe, secret-free store and endpoint."""

from __future__ import annotations

import http.client
import json
import threading
import time
from http.server import ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from lingxi.ops import catalog, model_health


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text("", encoding="utf-8")
    return tmp_path


def test_health_store_is_atomic_clean_and_corrupt_tolerant(home, monkeypatch):
    record = model_health.record_probe("opencode_go", "deepseek-v4.1-flash", {
        "ok": True, "checked_at": "2026-12-29T00:00:00Z", "duration_ms": 12,
        "error": "", "http_status": None, "ignored": "not persisted",
    })
    assert record["ok"] is True and "ignored" not in record
    saved = json.loads((home / "model-health.json").read_text(encoding="utf-8"))
    assert saved["version"] == 1
    assert set(saved["models"]["opencode_go"]["deepseek-v4.1-flash"]) == {
        "ok", "checked_at", "duration_ms", "error", "http_status"}
    assert model_health.get_record("opencode_go", "deepseek-v4.1-flash")["ok"] is True
    attached = model_health.attach_probes("opencode_go", [
        {"id": "deepseek-v4.1-flash", "probe": None}, {"id": "other", "probe": None}])
    assert attached[0]["probe"]["ok"] is True and attached[1]["probe"] is None
    assert isinstance(attached, list)

    (home / "model-health.json").write_text("{broken", encoding="utf-8")
    assert model_health.load_health()["models"] == {}
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "sk-super-secret-value")
    safe = model_health._redact("provider said sk-super-secret-value")
    assert "sk-super-secret-value" not in safe and "***" in safe


def test_probe_success_uses_provider_client_and_records_fact(home, monkeypatch):
    captured = {}

    def fake_client(settings, *, timeout=None):
        captured.update(provider=settings.provider, model=settings.model,
                        timeout=timeout, api_key_set=bool(settings.api_key))
        calls = []
        captured["calls"] = calls

        class Client:
            class messages:
                @staticmethod
                def create(**kwargs):
                    calls.append(kwargs)
                    return SimpleNamespace(content=[
                        SimpleNamespace(type="tool_use", id="p1", name="lingxi_probe",
                                        input={"ok": True})])

        return Client()

    monkeypatch.setattr("lingxi.loop.models.get_client", fake_client)
    result = model_health.probe_model("opencode_go", "deepseek-v4.1-flash")
    assert result["ok"] is True and result["error"] == ""
    assert result["tools_verified"] is True and result["valid"] is not False
    assert captured["provider"] == "opencode_go"
    assert captured["model"] == "deepseek-v4.1-flash"
    assert captured["timeout"] == model_health.PROBE_TIMEOUT == 30.0
    assert captured["api_key_set"] is False
    assert len(captured["calls"]) == 1
    call = captured["calls"][0]
    assert call["model"] == "deepseek-v4.1-flash"
    assert call["tools"][0]["name"] == "lingxi_probe"
    assert call["max_tokens"] == model_health.PROBE_MAX_TOKENS == 512
    assert model_health.get_record("opencode_go", "deepseek-v4.1-flash")["ok"] is True


def test_probe_failure_is_redacted_recorded_and_never_raises(home, monkeypatch):
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "sk-super-secret-value")

    class Refused(Exception):
        status_code = 429
        message = "Too Many Requests: sk-super-secret-value"

        def __init__(self):
            super().__init__(self.message)
            self.response = SimpleNamespace(headers={"retry-after": "17"})

    def fake_client(settings, *, timeout=None):
        raise Refused()

    monkeypatch.setattr("lingxi.loop.models.get_client", fake_client)
    result = model_health.probe_model("opencode_go", "deepseek-v4.1-flash")
    assert result["ok"] is False and result["http_status"] == 429
    assert "sk-super-secret-value" not in result["error"]
    assert "Retry-After: 17" in result["error"]
    saved = (home / "model-health.json").read_text(encoding="utf-8")
    assert "sk-super-secret-value" not in saved
    assert model_health.get_record("opencode_go", "deepseek-v4.1-flash")["ok"] is False


def test_optional_vision_probe_records_red_image_verification(home, monkeypatch):
    calls = []

    def fake_client(settings, *, timeout=None):
        class Client:
            class messages:
                @staticmethod
                def create(**kwargs):
                    calls.append(kwargs)
                    if len(calls) == 1:
                        return SimpleNamespace(content=[
                            SimpleNamespace(type="tool_use", id="p", name="lingxi_probe",
                                            input={"ok": True})])
                    return SimpleNamespace(content=[SimpleNamespace(type="text", text="Red")])

        return Client()

    monkeypatch.setattr("lingxi.loop.models.get_client", fake_client)
    result = model_health.probe_model(
        "opencode_go", "deepseek-v4.1-flash", check_images=True)
    assert result["ok"] is True and result["vision_verified"] is True
    assert len(calls) == 2
    image = calls[1]["messages"][0]["content"][0]
    assert image["type"] == "image" and image["source"]["media_type"] == "image/png"


def test_same_probe_in_flight_is_refused(home, monkeypatch):
    key = ("opencode_go", "deepseek-v4.1-flash")
    with model_health._probe_lock:
        model_health._in_flight.add(key)
    try:
        with pytest.raises(model_health.ProbeBusy):
            model_health.probe_model(*key)
    finally:
        with model_health._probe_lock:
            model_health._in_flight.discard(key)


def test_an_expired_probe_is_not_presented_as_current(home):
    model_health.record_probe("opencode_go", "deepseek-v4.1-flash", {
        "ok": True, "tools_verified": True, "expires_at": "2020-01-01T00:00:00Z",
        "checked_at": "2020-01-01T00:00:00Z", "duration_ms": 1,
        "error": "", "http_status": None})
    got = model_health.get_record("opencode_go", "deepseek-v4.1-flash")
    assert got["ok"] is True and got["valid"] is False


def test_handle_probe_validates_and_blocks_known_bad_without_a_call(home, monkeypatch):
    assert model_health.handle_probe({})[0] == 400
    assert model_health.handle_probe({"provider": "openai", "model": ""})[0] == 400
    assert model_health.handle_probe({"provider": "nope", "model": "m"})[0] == 400
    status, body = model_health.handle_probe({"provider": "openai", "model": "gpt-5.6-sol"})
    assert status == 400 and body["ok"] is False and "Responses" in body["message"]
    assert not (home / "model-health.json").exists()


def test_catalog_attaches_live_probe_without_mutating_cache(home, monkeypatch):
    monkeypatch.setenv("LINGXI_PROVIDER", "anthropic")
    from lingxi.loop.models import PROVIDERS

    url = PROVIDERS["anthropic"].catalog_url
    cache_entry = [{"id": "claude-opus-4-8", "tools": None, "probe": None}]
    monkeypatch.setattr(catalog, "_models_cache", {url: (time.time(), cache_entry, None)})
    model_health.record_probe("anthropic", "claude-opus-4-8", {
        "ok": True, "checked_at": "2026-12-29T00:00:00Z", "duration_ms": 1,
        "error": "", "http_status": None})
    out = catalog.list_models("anthropic")
    assert out["models"][0]["probe"]["ok"] is True
    assert cache_entry[0]["probe"] is None, "catalog cache must not hold volatile probe state"


def test_models_test_http_route_is_post_and_returns_probe(home, monkeypatch):
    from lingxi.ops import dashboard

    monkeypatch.setattr(model_health, "probe_model", lambda provider, model: {
        "ok": True, "checked_at": "2026-12-29T00:00:00Z", "duration_ms": 3,
        "error": "", "http_status": None})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), dashboard.Handler)
    httpd.dashboard_allowed_origins = ()
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    port = httpd.server_address[1]
    try:
        body = json.dumps({"provider": "opencode_go", "model": "deepseek-v4.1-flash"})
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("POST", "/api/models/test", body=body, headers={
            "Host": f"127.0.0.1:{port}",
            "Origin": f"http://127.0.0.1:{port}",
            "Content-Type": "application/json",
        })
        response = conn.getresponse()
        data = json.loads(response.read())
        conn.close()
        assert response.status == 200 and data["ok"] is True
        assert data["probe"]["checked_at"] == "2026-12-29T00:00:00Z"
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)
