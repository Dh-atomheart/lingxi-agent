"""DETERMINISTIC EVAL — the real daemon HTTP surface over loopback."""

from __future__ import annotations

import http.client
import json
import os
import threading

import pytest

from lingxi import __version__
from lingxi.daemon.protocol import APP_ID, PROTOCOL_VERSION
from lingxi.daemon.server import make_server
from lingxi.ops import dashboard

TOKEN = "test-daemon-token-0123456789abcdef"


@pytest.fixture
def daemon():
    server, info = make_server(token=TOKEN, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield info.port, server, info
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()


def _request(
    port: int,
    method: str,
    path: str,
    *,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 5,
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        data = response.read()
        return (
            response.status,
            {key.lower(): value for key, value in response.getheaders()},
            data,
        )
    finally:
        conn.close()


def _json_request(port, method, path, **kwargs):
    status, headers, data = _request(port, method, path, **kwargs)
    return status, headers, json.loads(data.decode("utf-8"))


def _auth_headers(port: int, **extra: str) -> dict[str, str]:
    return {"X-Lingxi-Token": TOKEN, "Host": f"127.0.0.1:{port}", **extra}


def test_health_is_public_and_leaks_no_token_or_home(daemon):
    port, _server, info = daemon
    info.home = "/private/lingxi/home"
    status, headers, payload = _json_request(port, "GET", "/api/health")
    assert status == 200
    assert set(payload) == {
        "ok", "app", "protocol", "pid", "version", "started_at", "draining"}
    assert payload == {
        "ok": True,
        "app": APP_ID,
        "protocol": PROTOCOL_VERSION,
        "pid": os.getpid(),
        "version": __version__,
        "started_at": info.started_at,
        "draining": False,
    }
    raw = json.dumps(payload)
    assert TOKEN not in raw
    assert "home" not in payload
    assert "/private/lingxi/home" not in raw
    assert "token" not in payload
    assert headers.get("cache-control") == "no-store"


def test_meta_requires_token_and_returns_only_static_metadata(daemon):
    port, _server, info = daemon
    info.home = "/private/lingxi/home"
    for path in ("/api/v1/meta", "/api/v1/meta?x=1"):
        status, _headers, body = _request(port, "GET", path)
        assert status == 401
        assert json.loads(body)["ok"] is False
    status, _headers, body = _request(
        port, "GET", "/api/v1/meta", headers={"X-Lingxi-Token": "wrong"}
    )
    assert status == 401
    status, _headers, payload = _json_request(
        port, "GET", "/api/v1/meta", headers={"X-Lingxi-Token": TOKEN}
    )
    assert status == 200
    assert payload == {
        "app": APP_ID,
        "protocol": PROTOCOL_VERSION,
        "pid": os.getpid(),
        "version": __version__,
        "started_at": info.started_at,
        "state": "ready",
    }
    assert TOKEN not in json.dumps(payload)
    assert "/private/lingxi/home" not in json.dumps(payload)
    status, _headers, payload = _json_request(
        port, "GET", "/api/v1/meta", headers={"Authorization": f"Bearer {TOKEN}"}
    )
    assert status == 200
    assert payload["app"] == APP_ID


def test_get_api_data_without_token_never_runs_collect(daemon, monkeypatch):
    port, _server, _info = daemon
    calls: list[str] = []

    def fake_collect():
        calls.append("collected")
        return {"ok": True}

    monkeypatch.setattr(dashboard, "collect", fake_collect)
    for headers in ({}, {"X-Lingxi-Token": "wrong"}):
        status, _h, body = _request(port, "GET", "/api/data", headers=headers)
        assert status == 401
        assert json.loads(body)["ok"] is False
    assert calls == []
    status, _h, payload = _json_request(
        port, "GET", "/api/data", headers={"X-Lingxi-Token": TOKEN}
    )
    assert status == 200
    assert payload == {"ok": True}
    assert calls == ["collected"]


def test_post_settings_without_token_has_no_side_effect(daemon, monkeypatch):
    port, _server, _info = daemon
    calls: list[dict] = []

    def fake_apply_settings(payload):
        calls.append(payload)
        return {"ok": True, "received": payload}

    monkeypatch.setattr(dashboard, "apply_settings", fake_apply_settings)
    body = json.dumps({"model": "should-not-apply"}).encode("utf-8")
    json_headers = {"Content-Type": "application/json"}
    status, _h, _b = _request(port, "POST", "/api/settings", body=body, headers=json_headers)
    assert status == 401
    assert calls == []
    wrong = {**json_headers, "X-Lingxi-Token": "wrong"}
    status, _h, _b = _request(port, "POST", "/api/settings", body=body, headers=wrong)
    assert status == 401
    assert calls == []

    good = {
        **json_headers,
        "X-Lingxi-Token": TOKEN,
        "Origin": f"http://127.0.0.1:{port}",
    }
    status, _h, payload = _json_request(
        port, "POST", "/api/settings", body=body, headers=good
    )
    assert status == 200
    assert payload["ok"] is True
    assert calls == [{"model": "should-not-apply"}]


def test_sql_console_is_disabled_in_daemon_mode(daemon, monkeypatch):
    port, _server, _info = daemon
    calls: list[dict] = []

    def fake_query(payload):
        calls.append(payload)
        return {"columns": [], "rows": []}

    monkeypatch.setattr(dashboard, "run_query", fake_query)
    body = json.dumps({"sql": "SELECT * FROM facts"}).encode("utf-8")
    headers = {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}"}
    status, _headers, _data = _request(port, "POST", "/api/query", body=body, headers=headers)
    assert status == 401
    status, _headers, payload = _json_request(
        port, "POST", "/api/query", body=body, headers={**headers, "X-Lingxi-Token": TOKEN},
    )
    assert status == 403
    assert payload["error"] == "sql_console_disabled"
    assert calls == []


def test_malicious_host_and_origin_are_rejected_even_with_token(daemon, monkeypatch):
    port, _server, _info = daemon
    calls: list[dict] = []
    monkeypatch.setattr(
        dashboard, "apply_settings", lambda payload: calls.append(payload) or {"ok": True}
    )
    status, _h, payload = _json_request(
        port, "GET", "/api/v1/meta",
        headers={"Host": "evil.example:80", "X-Lingxi-Token": TOKEN},
    )
    assert status == 403
    assert payload["error"] == "host_not_allowed"
    status, _h, payload = _json_request(
        port, "GET", "/api/health", headers={"Host": "evil.example:80"}
    )
    assert status == 403
    assert payload["error"] == "host_not_allowed"

    body = json.dumps({"model": "evil"}).encode("utf-8")
    bad_origins = [
        "http://evil.example",
        "null",
        "file://",
        f"https://127.0.0.1:{port}",
        "http://127.0.0.1:1",
    ]
    for origin in bad_origins:
        headers = {
            "Content-Type": "application/json",
            "X-Lingxi-Token": TOKEN,
            "Origin": origin,
        }
        status, _h, _b = _request(port, "POST", "/api/settings", body=body, headers=headers)
        assert status == 403, origin
    status, _h, _b = _request(
        port,
        "GET",
        f"/?token={TOKEN}",
        headers={"Origin": "http://evil.example"},
    )
    assert status == 403
    assert calls == []


def test_loopback_host_variants_are_accepted(daemon):
    port, _server, _info = daemon
    for host in (f"127.0.0.1:{port}", f"localhost:{port}", f"LOCALHOST:{port}", f"[::1]:{port}"):
        status, _h, payload = _json_request(
            port, "GET", "/api/v1/meta",
            headers={"Host": host, "X-Lingxi-Token": TOKEN},
        )
        assert status == 200, host
        assert payload["app"] == APP_ID


def test_shutdown_is_authenticated_and_then_stops_that_server_only():
    server, info = make_server(token=TOKEN, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for headers in ({}, {"X-Lingxi-Token": "wrong"}):
            status, _h, _b = _request(
                info.port, "POST", "/api/v1/shutdown", body=b"{}",
                headers={"Content-Type": "application/json", **headers},
            )
            assert status == 401
            assert thread.is_alive(), "an unauthenticated shutdown must do nothing"
        status, _h, payload = _json_request(
            info.port, "POST", "/api/v1/shutdown", body=b"{}",
            headers={"Content-Type": "application/json", "X-Lingxi-Token": TOKEN},
        )
        assert status == 200
        assert payload == {"ok": True, "stopping": True, "draining": True}
        thread.join(timeout=5)
        assert not thread.is_alive(), "the authenticated owner can stop its daemon"
    finally:
        server.server_close()


def test_root_is_a_public_static_shell_and_never_echoes_tokens(daemon):
    port, _server, _info = daemon
    disk_page = (dashboard.STATIC / "index.html").read_bytes()
    for path in ("/", "/?token=wrong", f"/?token={TOKEN}&token={TOKEN}", "/?token="):
        status, headers, body = _request(port, "GET", path)
        assert status == 200, path
        assert headers.get("content-type", "").startswith("text/html")
        assert headers.get("cache-control") == "no-store"
        assert headers.get("referrer-policy") == "no-referrer"
        assert headers.get("x-content-type-options") == "nosniff"
        assert headers.get("server") == "lingxi"
        assert body == disk_page, "daemon serves the plain static shell"
        assert TOKEN.encode() not in body
        assert b'<meta name="lingxi-daemon-token"' not in body
    # A valid token header does not change the public document either.
    status, _headers, body = _request(
        port, "GET", "/", headers={"X-Lingxi-Token": TOKEN}
    )
    assert status == 200
    assert body == disk_page
    # DAEMON_TOKEN_META is gone from the wire; the fragment token stays client-side.
    status, _headers, _body = _request(
        port, "POST", "/?token=" + TOKEN, body=b"{}",
        headers={"Content-Type": "application/json"}
    )
    assert status == 401


def test_custom_token_never_reaches_the_root_document():
    token = 't"<&oken'
    server, info = make_server(token=token, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for path in ("/", "/?token=t%22%3C%26oken", "/?token=wrong"):
            status, _headers, body = _request(info.port, "GET", path)
            assert status == 200, path
            page = body.decode("utf-8")
            assert "lingxi-daemon-token" not in page
            assert token not in page and "t%22%3C%26oken" not in page
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_bootstrap_nonce_is_authenticated_single_use_and_injects_meta_once():
    token = "bootstrap-test-token"
    server, info = make_server(token=token, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for headers in ({"Content-Type": "application/json"},
                        {"Content-Type": "application/json", "X-Lingxi-Token": "wrong"}):
            status, _h, _p = _json_request(
                info.port, "POST", "/api/v1/bootstrap/nonce", body=b"{}", headers=headers,
            )
            assert status == 401
        _status, _h, get_body = _request(
            info.port, "GET", "/api/v1/bootstrap/nonce",
            headers={"X-Lingxi-Token": token},
        )
        assert b'"nonce"' not in get_body, "nonce issuance is POST-only"
        disk_page = (dashboard.STATIC / "index.html").read_bytes()
        status, headers, issued = _json_request(
            info.port, "POST", "/api/v1/bootstrap/nonce", body=b"{}",
            headers={"Content-Type": "application/json", "X-Lingxi-Token": token},
        )
        assert status == 200
        assert headers.get("cache-control") == "no-store"
        nonce = issued["nonce"]
        assert issued["ok"] is True and len(nonce) >= 43
        status, first_headers, first_body = _request(info.port, "GET", f"/?bootstrap={nonce}")
        assert status == 200
        assert first_headers.get("cache-control") == "no-store"
        assert first_headers.get("referrer-policy") == "no-referrer"
        assert first_body != disk_page
        page = first_body.decode("utf-8")
        meta = f'<meta name="lingxi-daemon-token" content="{token}">'
        assert page.count(meta) == 1
        assert page.index("<head>") < page.index(meta) < page.index("<body")
        assert nonce.encode() not in first_body
        # Same nonce second time, wrong nonce, duplicated param: plain shell.
        for path in (f"/?bootstrap={nonce}", "/?bootstrap=wrong",
                     f"/?bootstrap={nonce}&bootstrap={nonce}", "/?bootstrap="):
            status, _headers, body = _request(info.port, "GET", path)
            assert status == 200
            assert body == disk_page, path
            assert token.encode() not in body
        # A fresh nonce works again, and an expired one never does.
        status, _h, issued = _json_request(
            info.port, "POST", "/api/v1/bootstrap/nonce", body=b"{}",
            headers={"X-Lingxi-Token": token},
        )
        assert status == 200 and issued["nonce"] != nonce
        expired = server.issue_bootstrap_nonce(ttl_seconds=-1.0)
        assert server.consume_bootstrap_nonce(expired) is False
        assert _request(info.port, "GET", f"/?bootstrap={expired}")[2] == disk_page
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_static_is_public_but_traversal_and_case_tricks_are_gated(daemon, monkeypatch):
    port, _server, _info = daemon
    expected = (dashboard.STATIC / "js" / "util.js").read_bytes()
    status, headers, body = _request(port, "GET", "/static/js/util.js")
    assert status == 200
    assert body == expected
    assert headers.get("content-type") == "text/javascript"
    status, _h, _b = _request(port, "GET", "/static/design/tokens.css")
    assert status == 200

    calls: list[str] = []
    monkeypatch.setattr(dashboard, "collect", lambda: calls.append("x") or {"ok": True})
    for path in (
        "/static/../api/data",
        "/static/%2e%2e/api/data",
        "/STATIC/js/util.js",
        "//api/data",
        "/API/data",
        "/api/health/../data",
    ):
        status, _h, _b = _request(port, "GET", path)
        assert status == 401, path
    status, _h, _b = _request(
        port, "GET", "/static/../api/data",
        headers={"X-Lingxi-Token": TOKEN},
    )
    assert status == 404
    assert calls == []


def test_embed_and_streaming_routes_still_work_with_token(daemon, monkeypatch):
    port, _server, _info = daemon
    status, _h, _b = _request(port, "GET", "/embed/chat")
    assert status == 401
    status, headers, body = _request(
        port, "GET", "/embed/chat", headers={"X-Lingxi-Token": TOKEN}
    )
    assert status == 200
    assert headers.get("content-type", "").startswith("text/html")
    assert b"@@EMBED_ORIGINS@@" not in body

    seen: list[str] = []

    def fake_chat_stream(message, emit):
        seen.append(message)
        emit("gate", {"decision": "pass"})
        emit("done", {"reply": "streamed"})

    monkeypatch.setattr(dashboard, "chat_stream", fake_chat_stream)
    payload = json.dumps({"message": "hello"}).encode("utf-8")
    status, _h, _b = _request(
        port, "POST", "/api/chat/stream", body=payload,
        headers={"Content-Type": "application/json"},
    )
    assert status == 401
    assert seen == []
    status, headers, body = _request(
        port, "POST", "/api/chat/stream", body=payload,
        headers={
            "Content-Type": "application/json",
            "X-Lingxi-Token": TOKEN,
            "Origin": f"http://127.0.0.1:{port}",
        },
    )
    assert status == 200
    assert headers.get("content-type") == "text/event-stream"
    text = body.decode("utf-8")
    assert "streamed" in text
    assert text.startswith("data: ")
    assert seen == ["hello"]


def test_options_is_not_a_cors_preflight_success(daemon):
    port, _server, _info = daemon
    status, headers, _body = _request(
        port,
        "OPTIONS",
        "/api/data",
        headers={
            "Origin": f"http://127.0.0.1:{port}",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert status == 501
    assert "access-control-allow-origin" not in headers


def test_make_server_is_loopback_only_and_ignores_dashboard_env(monkeypatch):
    monkeypatch.setenv("LINGXI_DASHBOARD_HOST", "0.0.0.0")
    server, info = make_server(token=TOKEN, port=0)
    try:
        assert server.server_address[0] == "127.0.0.1"
        assert info.port == server.server_address[1]
        assert info.token == TOKEN
    finally:
        server.server_close()
    with pytest.raises(ValueError):
        make_server(token=TOKEN, host="0.0.0.0")
    with pytest.raises(ValueError):
        make_server(token=TOKEN, host="evil.example")
    with pytest.raises(ValueError):
        make_server(token="")
