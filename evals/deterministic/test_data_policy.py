"""Unknown data handling is neither safe nor an obstacle to a chosen call."""

from __future__ import annotations

from lingxi.loop import data_policy
from lingxi.loop.data_policy import DataPolicy


def test_missing_policy_denies_automatic_features_but_is_explicit():
    policy = DataPolicy.from_mapping(None)
    assert policy.region is None and policy.training is None
    assert policy.allows_automatic_fallback() is False
    assert policy.allows_explicit_prompt_cache() is False
    assert policy.as_dict()["zero_data_retention"] is None


def test_policy_accepts_only_explicit_evidence():
    policy = DataPolicy.from_mapping({
        "region": "eu", "training": False, "zero_data_retention": True,
        "prompt_cache": "short", "auto_fallback": True, "source": "terms",
        "checked_at": "2026-12-29", "training_guess": False})
    assert policy.allows_automatic_fallback()
    assert policy.allows_explicit_prompt_cache()
    assert policy.training is False and policy.region == "eu"
    assert "training_guess" not in policy.as_dict()
    assert DataPolicy.from_mapping({"prompt_cache": "maybe"}).prompt_cache is None


def test_unknown_builtin_provider_blocks_automatic_policy(monkeypatch):
    assert data_policy.policy_for("anthropic").source == ""
    assert data_policy.may_cache_explicitly("anthropic") is False
    assert data_policy.may_auto_fallback("anthropic") is False


def test_curated_policy_fields_can_enable_real_capabilities(monkeypatch):
    row = {"data_policy": {"prompt_cache": "short", "auto_fallback": True,
                           "source": "contract", "checked_at": "2026-12-29"}}
    monkeypatch.setitem(__import__("lingxi.loop.models", fromlist=["REGISTRY"]).REGISTRY,
                        "demo", row)
    assert data_policy.may_cache_explicitly("demo") is True
    assert data_policy.may_auto_fallback("demo") is True
