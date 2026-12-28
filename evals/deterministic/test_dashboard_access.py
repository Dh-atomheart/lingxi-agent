"""DETERMINISTIC EVAL — the plain dashboard's Host/Origin gate is closed."""

from __future__ import annotations

import http.client
import json
import threading
from contextlib import contextmanager
from http.server import ThreadingHTTPServer

import pytest

from lingxi.daemon import auth
from lingxi.ops import dashboard


def test_extra_origins_are_exact_and_never_wildcards():
    extra = ("https://assistant.example.com",)
    assert auth.host_allowed({"Host": "assistant.example.com"}, 7777, extra)
    assert not auth.host_allowed({"Host": "assistant.example.com:443"}, 7777, extra)
    assert not auth.host_allowed({"Host": "evil.example"}, 7777, extra)
    assert auth.origin_allowed("https://assistant.example.com", 7777, extra)
    assert auth.origin_allowed("HTTPS://ASSISTANT.EXAMPLE.COM", 7777, extra)
    assert not auth.origin_allowed("http://assistant.example.com", 7777, extra)
    assert not auth.origin_allowed("https://assistant.example.com/", 7777, extra)
    assert not auth.origin_allowed("https://assistant.example.com.evil.test", 7777, extra)


@pytest.mark.parametrize(
    "value",
    [
        "https://assistant.example.com/path",
        "https://assistant.example.com?x=1",
        "https://assistant.example.com#frag",
        "https://user:pass@assistant.example.com",
        "https://*.example.com",
        "null",
        "ftp://assistant.example.com",
        " https://assistant.example.com",
        "https://assistant.example.com:notaport",
        "https://assistant.example.com\\evil",
    ],
)
def test_normalize_origin_rejects_wide_or_malformed_shapes(value):
    assert auth.normalize_origin(value) is None
    assert auth.normalize_origin(value, allow_trailing_slash=True) is None


def test_normalize_origin_drops_default_ports_and_lowercases():
    assert auth.normalize_origin("HTTPS://Assistant.Example.com:443") == (
        "https://assistant.example.com")
    assert auth.normalize_origin("http://Example.com:80") == "http://example.com"
    assert auth.normalize_origin("http://localhost:7777") == "http://localhost:7777"
    assert auth.normalize_origin("https://assistant.example.com/",
                                 allow_trailing_slash=True) == "https://assistant.example.com"
    assert auth.normalize_origin("http://localhost:7777/") is None
    assert auth.normalize_origin("null") is None


def test_origin_must_name_the_same_allowed_host_as_host():
    port = 7777
    extra = ("https://assistant.example.com",)
    assert auth.origin_matches_host(None, "localhost:7777", port)
    assert auth.origin_matches_host("http://localhost:7777", "localhost:7777", port)
    assert not auth.origin_matches_host("http://127.0.0.1:7777", "localhost:7777", port)
    assert not auth.origin_matches_host("https://localhost:7777", "localhost:7777", port)
    assert not auth.origin_matches_host("http://localhost:7778", "localhost:7777", port)
    assert not auth.origin_matches_host("null", "localhost:7777", port)
    assert auth.origin_matches_host("https://assistant.example.com",
                                    "assistant.example.com", port, extra)
    assert auth.origin_matches_host(None, "assistant.example.com", port, extra)
    assert not auth.origin_matches_host("http://assistant.example.com",
                                        "assistant.example.com", port, extra)
    assert not auth.origin_matches_host("https://assistant.example.com",
                                        "localhost:7777", port, extra)
    assert not auth.origin_matches_host("https://assistant.example.com",
                                        "assistant.example.com:443", port, extra)


def test_dashboard_origin_config_is_normalized_and_bad_values_fail_startup():
    env = {"LINGXI_DASHBOARD_ALLOWED_ORIGINS":
           "https://assistant.example.com/, https://assistant.example.com"}
    assert dashboard.dashboard_allowed_origins(env) == ("https://assistant.example.com",)
    assert dashboard.dashboard_startup_origins("127.0.0.1", env) == (
        "https://assistant.example.com",)
    assert dashboard.dashboard_startup_origins("localhost", {}) == ()
    with pytest.raises(ValueError, match="LINGXI_DASHBOARD_ALLOWED_ORIGINS"):
        dashboard.dashboard_startup_origins("0.0.0.0", {})
    with pytest.raises(ValueError, match="invalid origin"):
        dashboard.dashboard_allowed_origins({
            "LINGXI_DASHBOARD_ALLOWED_ORIGINS": "https://ok.example.com,not-an-origin"})


@contextmanager
def _server(extra=()):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), dashboard.Handler)
    httpd.dashboard_allowed_origins = tuple(extra)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_address[1]
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def _request(port, method, path, *, host, origin=None, payload=None):
    body = b"" if payload is None else json.dumps(payload).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.putrequest(method, path, skip_host=True)
        conn.putheader("Host", host)
        if origin is not None:
            conn.putheader("Origin", origin)
        if method == "POST":
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body)
        response = conn.getresponse()
        data = response.read()
        return response.status, data
    finally:
        conn.close()


def test_dns_rebinding_host_is_refused_before_get_or_workbench_write(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("LINGXI_WORKBENCH_WORKSPACE", str(workspace))
    with _server() as port:
        local = f"127.0.0.1:{port}"
        evil = f"evil.example:{port}"

        status, _ = _request(port, "GET", "/static/js/util.js", host=local)
        assert status == 200
        for bad_host in (evil, f"{local}.evil.example", f"0.0.0.0:{port}"):
            status, _ = _request(port, "GET", "/api/data", host=bad_host)
            assert status == 403, bad_host
        status, _ = _request(port, "POST", "/api/workbench",
                             host=evil, origin=f"http://{evil}",
                             payload={"method": "fs.mutate", "params": {
                                 "root": "workspace", "op": "mkdir", "path": "pwned"}})
        assert status == 403
        assert not (workspace / "pwned").exists()

        good = {"method": "wb.roots", "params": {}}
        status, _ = _request(port, "POST", "/api/workbench", host=local, payload=good)
        assert status == 200
        status, _ = _request(port, "POST", "/api/workbench",
                             host=local, origin="http://evil.example", payload=good)
        assert status == 403
        status, _ = _request(port, "POST", "/api/workbench",
                             host=local, origin=f"http://localhost:{port}", payload=good)
        assert status == 403
        status, _ = _request(port, "POST", "/api/workbench",
                             host=local, origin=f"http://{local}", payload=good)
        assert status == 200


def test_explicit_remote_origin_works_only_for_its_own_host_and_scheme():
    origin = "https://assistant.example.com"
    with _server((origin,)) as port:
        status, _ = _request(port, "GET", "/static/js/util.js",
                             host="assistant.example.com", origin=origin)
        assert status == 200
        status, _ = _request(port, "POST", "/api/workbench",
                             host="assistant.example.com", origin=origin,
                             payload={"method": "wb.roots", "params": {}})
        assert status == 200
        for bad_host in ("evil.example", f"assistant.example.com:{port}"):
            status, _ = _request(port, "GET", "/static/js/util.js",
                                 host=bad_host, origin=origin)
            assert status == 403, bad_host
        status, _ = _request(port, "POST", "/api/workbench",
                             host="assistant.example.com",
                             origin="http://assistant.example.com",
                             payload={"method": "wb.roots", "params": {}})
        assert status == 403
