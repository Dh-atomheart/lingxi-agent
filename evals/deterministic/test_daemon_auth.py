"""DETERMINISTIC EVAL — daemon authentication is fail-closed and route-shape exact."""

from __future__ import annotations

from http.client import HTTPMessage

import pytest

from lingxi.daemon import auth


def _host_headers(port: int, **extra: str) -> dict[str, str]:
    return {"Host": f"127.0.0.1:{port}", **extra}


def test_new_token_is_high_entropy_urlsafe_and_random():
    tokens = {auth.new_token() for _ in range(40)}
    assert len(tokens) == 40
    for token in tokens:
        assert len(token) >= 43
        assert token.isascii()
        assert all(ch.isalnum() or ch in "-_" for ch in token)
        assert auth.token_matches(token, token)


@pytest.mark.parametrize(
    ("expected", "supplied"),
    [
        ("secret", "secret!"),
        ("secret", "Secret"),
        ("", ""),
        ("", "secret"),
        ("secret", ""),
        (None, "secret"),
        ("secret", None),
        (b"secret", b"secret"),
        ("secret", 123),
        ("secret", "secret "),
    ],
)
def test_token_matches_rejects_mismatch_empty_and_non_strings(expected, supplied):
    assert auth.token_matches(expected, supplied) is False


def test_extract_token_supports_both_headers_case_insensitively():
    assert auth.extract_token({"x-lingxi-token": "abc"}) == "abc"
    assert auth.extract_token({"X-Lingxi-Token": "  abc  "}) == "abc"
    assert auth.extract_token({"authorization": "Bearer abc"}) == "abc"
    assert auth.extract_token({"AUTHORIZATION": "  bearer   abc  "}) == "abc"
    assert auth.extract_token({
        "X-Lingxi-Token": "abc",
        "Authorization": "Bearer abc",
    }) == "abc"

    message = HTTPMessage()
    message.add_header("x-lingxi-token", "from-http-message")
    assert auth.extract_token(message) == "from-http-message"

    message = HTTPMessage()
    message.add_header("Authorization", "Bearer from-auth")
    assert auth.extract_token(message) == "from-auth"


def test_extract_token_rejects_duplicates_conflicts_and_malformed_values():
    rejected = [
        {"X-Lingxi-Token": ""},
        {"X-Lingxi-Token": "a b"},
        {"X-Lingxi-Token": "abc", "x-lingxi-token": "abc"},
        {"Authorization": "Basic abc"},
        {"Authorization": "Bearer"},
        {"Authorization": "Bearer "},
        {"Authorization": "Bearer abc extra"},
        {"Authorization": "Bearer abc", "authorization": "Bearer abc"},
        {"X-Lingxi-Token": "abc", "Authorization": "Bearer different"},
        {"X-Lingxi-Token": "abc", "Authorization": "Basic abc"},
        {"X-Lingxi-Token": 123},
        {"Authorization": 123},
        {"Authorization": "Bearer a\tb"},
        {},
        None,
    ]
    for headers in rejected:
        assert auth.extract_token(headers) is None, headers


def test_allowed_hosts_is_the_closed_loopback_set():
    assert auth.allowed_hosts(7777) == frozenset({
        "127.0.0.1:7777",
        "localhost:7777",
        "[::1]:7777",
    })
    for bad_port in (0, -1, 65536, True, "7777", None):
        assert auth.allowed_hosts(bad_port) == frozenset()


def test_host_allowed_accepts_only_exact_loopback_hosts():
    port = 7777
    for host in ("127.0.0.1:7777", "localhost:7777", "LOCALHOST:7777", "[::1]:7777"):
        assert auth.host_allowed({"Host": host}, port) is True, host

    rejected = [
        {},
        {"Host": ""},
        {"Host": "127.0.0.1:7778"},
        {"Host": "127.0.0.1"},
        {"Host": "localhost"},
        {"Host": "0.0.0.0:7777"},
        {"Host": "eviL.example:7777"},
        {"Host": "127.0.0.1:7777.evil.example"},
        {"Host": "user@127.0.0.1:7777"},
        {"Host": "127.0.0.1:7777\r\nX-Admin: 1"},
        {"Host": " 127.0.0.1:7777"},
        {"Host": "127.0.0.1:7777 "},
        {"Host": "localhost.:7777"},
        {"Host": "::1:7777"},
        {"Host": None},
        {"host": "127.0.0.1:7777", "Host": "evil.example:7777"},
    ]
    for headers in rejected:
        assert auth.host_allowed(headers, port) is False, headers

    message = HTTPMessage()
    message.add_header("Host", "127.0.0.1:7777")
    message.add_header("Host", "127.0.0.1:7777")
    assert auth.host_allowed(message, port) is False


@pytest.mark.parametrize(
    ("origin", "allowed"),
    [
        (None, True),
        ("http://127.0.0.1:7777", True),
        ("http://localhost:7777", True),
        ("http://[::1]:7777", True),
        ("HTTP://LOCALHOST:7777", True),
        ("", False),
        ("null", False),
        ("file://", False),
        ("file://localhost", False),
        ("https://127.0.0.1:7777", False),
        ("http://127.0.0.1:7778", False),
        ("http://127.0.0.1", False),
        ("http://127.0.0.1:7777/", False),
        ("http://127.0.0.1:7777/path", False),
        ("http://evil.example:7777", False),
        ("http://localhost.evil.example:7777", False),
        ("http://user@localhost:7777", False),
        (" http://localhost:7777", False),
        ("http://localhost:7777\r\n", False),
    ],
)
def test_origin_allowed_is_exact_or_absent(origin, allowed):
    assert auth.origin_allowed(origin, 7777) is allowed


def test_public_surface_is_only_health_and_safe_static_get():
    port = 7777
    token = auth.new_token()
    headers = _host_headers(port)
    assert auth.authorize("GET", "/api/health", headers, token, port) is None
    assert auth.authorize("GET", "/api/health?probe=1", headers, token, port) is None
    assert auth.authorize("GET", "/static/js/util.js", headers, token, port) is None
    assert auth.authorize("GET", "/static/js/util.js?v=1", headers, token, port) is None
    # The static dashboard shell is public; the per-window token arrives in a
    # URL fragment, which never reaches this server. It is never a query token.
    assert auth.authorize("GET", "/", headers, token, port) is None
    assert auth.authorize("GET", "/?token=anything", headers, token, port) is None
    assert auth.authorize("POST", "/api/health", headers, token, port)[0] == 401
    assert auth.authorize("POST", "/static/js/util.js", headers, token, port)[0] == 401
    assert auth.authorize("POST", "/", headers, token, port)[0] == 401


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/data"),
        ("POST", "/api/settings"),
        ("POST", "/api/chat/stream"),
        ("GET", "/api/v1/meta"),
        ("GET", "/embed/chat"),
        ("GET", "/api/health/"),
        ("GET", "/API/health"),
        ("GET", "/API/data"),
        ("GET", "//api/data"),
        ("GET", "/static/../api/data"),
        ("GET", "/static/%2e%2e/api/data"),
        ("GET", "/STATIC/js/util.js"),
        ("GET", "/api/health/../data"),
        ("GET", "/not-a-route"),
    ],
)
def test_protected_and_unknown_shapes_require_a_valid_token(method, path):
    port = 7777
    token = auth.new_token()
    headers = _host_headers(port)
    gate = auth.authorize(method, path, headers, token, port)
    assert gate is not None
    assert gate[0] == 401
    wrong = _host_headers(port, **{"X-Lingxi-Token": token + "x"})
    assert auth.authorize(method, path, wrong, token, port)[0] == 401
    right = _host_headers(port, **{"X-Lingxi-Token": token})
    assert auth.authorize(method, path, right, token, port) is None


def test_authorize_checks_host_then_origin_then_token():
    port = 7777
    token = auth.new_token()
    bad_host = {"Host": "evil.example:7777"}
    assert auth.authorize("GET", "/api/health", bad_host, token, port)[0] == 403
    assert auth.authorize("GET", "/api/data", bad_host, token, port)[0] == 403
    bad_host_with_token = {"Host": "evil.example:7777", "X-Lingxi-Token": token}
    assert auth.authorize("GET", "/api/data", bad_host_with_token, token, port)[0] == 403

    bad_origin = _host_headers(port, Origin="http://evil.example")
    assert auth.authorize("GET", "/api/health", bad_origin, token, port)[0] == 403
    assert auth.authorize("GET", "/api/data", bad_origin, token, port)[0] == 403
    bad_origin_with_token = _host_headers(
        port, Origin="http://evil.example", **{"X-Lingxi-Token": token}
    )
    assert auth.authorize("POST", "/api/settings", bad_origin_with_token, token, port)[0] == 403
    for origin in ("null", "file://", "https://127.0.0.1:7777", "http://127.0.0.1:7778"):
        headers = _host_headers(port, Origin=origin, **{"X-Lingxi-Token": token})
        assert auth.authorize("POST", "/api/settings", headers, token, port)[0] == 403, origin
    good_origin = _host_headers(
        port, Origin=f"http://127.0.0.1:{port}", **{"X-Lingxi-Token": token}
    )
    assert auth.authorize("POST", "/api/settings", good_origin, token, port) is None

    duplicate_host = HTTPMessage()
    duplicate_host.add_header("Host", f"127.0.0.1:{port}")
    duplicate_host.add_header("Host", f"localhost:{port}")
    assert auth.authorize("GET", "/api/health", duplicate_host, token, port)[0] == 403

    message = HTTPMessage()
    message.add_header("Host", f"127.0.0.1:{port}")
    message.add_header("X-Lingxi-Token", token)
    message.add_header("X-Lingxi-Token", token)
    assert auth.authorize("GET", "/api/data", message, token, port)[0] == 401


def test_root_ignores_query_tokens_and_is_get_only():
    port = 7777
    token = auth.new_token()
    plain = _host_headers(port)
    for path in ("/", f"/?token={token}", f"/?x=1&token={token}", "/?token=wrong",
                 f"/?token={token}&token={token}"):
        # GET / is the public static shell. A query token is neither needed nor
        # trusted, and the handler never puts one into the returned HTML.
        assert auth.authorize("GET", path, plain, token, port) is None, path
    bad_origin = _host_headers(port, Origin="http://evil.example")
    assert auth.authorize("GET", f"/?token={token}", bad_origin, token, port)[0] == 403
    assert auth.authorize("POST", f"/?token={token}", plain, token, port)[0] == 401
    assert auth.authorize("POST", "/", plain, token, port)[0] == 401


def test_authorize_bearer_and_public_paths_override_fail_closed():
    port = 8888
    token = auth.new_token()
    bearer = _host_headers(port, Authorization=f"Bearer {token}")
    assert auth.authorize("GET", "/api/v1/meta", bearer, token, port) is None
    assert auth.authorize(
        "GET", "/api/health", _host_headers(port), token, port, public_paths=()
    )[0] == 401
    with_token = _host_headers(port, **{"X-Lingxi-Token": token})
    assert auth.authorize(
        "GET", "/api/health", with_token, token, port, public_paths=()
    ) is None
    assert auth.authorize("GET", "/api/health", None, token, port)[0] == 403
    assert auth.authorize(
        "GET", "/api/health", _host_headers(port), "", port
    )[0] == 401
    assert auth.authorize(
        "GET", "/api/health", _host_headers(port), token, port + 1
    )[0] == 403
    assert auth.authorize(
        "GET", "http://127.0.0.1/api/data",
        _host_headers(port, **{"X-Lingxi-Token": token}), token, port
    )[0] == 400
    assert auth.authorize(
        "GET", "/api/data\\..\\settings",
        _host_headers(port, **{"X-Lingxi-Token": token}), token, port
    )[0] == 400


def test_control_characters_do_not_become_whitespace_around_tokens():
    token = auth.new_token()
    for supplied in (token + "\x0b", token + "\x0c", token + "\x00"):
        assert auth.extract_token({"X-Lingxi-Token": supplied}) is None, repr(supplied)
        assert auth.extract_token({"Authorization": f"Bearer {supplied}"}) is None
    # SP and HTAB are HTTP optional whitespace on either side of the value.
    for supplied in (token, token + " ", "\t" + token + " \t"):
        assert auth.extract_token({"X-Lingxi-Token": supplied}) == token
        assert auth.extract_token({"Authorization": f"Bearer \t{supplied} "}) == token
