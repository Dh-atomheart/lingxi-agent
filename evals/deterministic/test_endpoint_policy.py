"""Credentials do not follow leftover URLs, private query strings or plaintext."""

from __future__ import annotations

import pytest

from lingxi.loop.endpoint_policy import EndpointPolicyError, validate_endpoint
from lingxi.ops.redaction import Secret, redact


def test_https_is_kept_and_canonicalised():
    assert validate_endpoint(" HTTPS://Example.com:443/v1/ ") == "https://example.com/v1"


def test_plain_http_is_only_for_loopback():
    assert validate_endpoint("http://127.0.0.1:7897/v1") == "http://127.0.0.1:7897/v1"
    for url in ("http://api.example.com/v1", "http://192.168.1.2/v1"):
        with pytest.raises(EndpointPolicyError, match="plaintext"):
            validate_endpoint(url)


def test_userinfo_and_secret_query_are_refused():
    for url in ("https://user:pass@example.com/v1",
                "https://api.example.com/v1?api_key=abc",
                "https://api.example.com/v1?x-goog-token=abc#fragment"):
        with pytest.raises(EndpointPolicyError):
            validate_endpoint(url)


def test_a_non_secret_query_is_preserved():
    assert validate_endpoint("https://api.example.com/v1?api-version=2026") == \
        "https://api.example.com/v1?api-version=2026"


def test_env_key_never_survives_common_error_patterns(monkeypatch):
    monkeypatch.setenv("TEST_PROVIDER_KEY", "sk-test-123456789")
    text = "provider echoed sk-test-123456789 and Authorization: Bearer abcdefgh"
    hidden = redact(text)
    assert "sk-test-123456789" not in hidden and "abcdefgh" not in hidden


def test_secret_never_prints_through_str_or_repr():
    secret = Secret("sk-do-not-print")
    assert secret.reveal() == "sk-do-not-print"
    assert str(secret) == "<redacted>" and repr(secret) == "<redacted>"
