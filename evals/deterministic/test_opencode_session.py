"""DETERMINISTIC EVAL — the two headers OpenCode asks every client for.

OpenCode's Go and Zen endpoints are the only providers on this list that ask the
CALLER to identify itself: their docs require a client user agent and a stable
per-conversation id in `x-opencode-session`, and refuse the request with

    400 Request is missing x-opencode-session and cannot be routed efficiently

The first person to pick Go in this fork hit exactly that, from a terminal, with
a perfectly good key — the gateway failed open (correctly), and the turn died on
a raw SDK error that named neither the provider nor the missing header.

These tests pin the header at the two places it can regress: the dictionary that
builds it, and the wire.
"""

from __future__ import annotations

from lingxi.loop.models import OpenAICompatClient, _provider_headers


def test_the_headers_are_there_for_both_opencode_rows():
    for name in ("opencode_go", "opencode_zen"):
        headers = _provider_headers(name, None)
        assert headers["User-Agent"].startswith("lingxi-agent/"), headers
        assert headers["x-opencode-session"], headers


def test_the_session_id_is_stable_within_a_process():
    """Stable is the whole point: their routing and prompt cache key off it, so
    a fresh id per request would be worse than none."""
    first = _provider_headers("opencode_go", None)["x-opencode-session"]
    second = _provider_headers("opencode_go", None)["x-opencode-session"]
    assert first == second


def test_a_proxy_base_url_does_not_drop_the_headers():
    """LINGXI_BASE_URL pointing at a proxy or a test server must keep them: the
    request would otherwise fail at the far end with the same 400 and read as a
    key problem."""
    assert _provider_headers("opencode_go", "http://127.0.0.1:9/v1")


def test_every_other_provider_stays_untouched():
    """A header nobody asked for is a header somebody has to debug."""
    for name in ("deepseek", "anthropic", "kimi", "glm", "openai"):
        assert _provider_headers(name, None) == {}


def test_the_adapter_hands_them_to_the_sdk(monkeypatch):
    """The headers reach openai.OpenAI as default_headers, which is where the
    real SDK puts them on every request.

    The wire itself is not exercised here: this module is imported by tests
    that must stay offline, and a loopback server is not portable across the
    openai builds people install (one of them answers 502 to 127.0.0.1). The
    SDK-level contract — `default_headers=` — is what this fork controls.
    """
    import openai

    captured: dict = {}

    class StubOpenAI:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(openai, "OpenAI", StubOpenAI)
    headers = _provider_headers("opencode_go", "https://opencode.ai/zen/go/v1")
    OpenAICompatClient(api_key="k", base_url="https://opencode.ai/zen/go/v1", headers=headers)

    assert captured["default_headers"] == headers
    assert captured["api_key"] == "k"


def test_a_plain_provider_passes_no_headers(monkeypatch):
    """"Every other provider must keep the SDK's own default headers — an
    empty dict would be a second, different claim."""
    import openai

    captured: dict = {}

    class StubOpenAI:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(openai, "OpenAI", StubOpenAI)
    OpenAICompatClient(api_key="k", base_url="https://api.deepseek.com",
                       headers=_provider_headers("deepseek", None))
    assert captured["default_headers"] is None
