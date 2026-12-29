"""Saved listings keep their endpoint and age; they never become guarantees."""

from __future__ import annotations

import json

from lingxi.ops import model_catalog_store


def test_listing_roundtrip_drops_probe_state_and_is_endpoint_scoped(tmp_path):
    models = [{"id": "m1", "tools": True, "context": 1000, "probe": {"ok": True}}]
    model_catalog_store.save_listing(tmp_path, "p", "https://api.example/v1", models)
    got = model_catalog_store.load_listing(tmp_path, "p", "https://api.example/v1")
    assert got["models"][0]["id"] == "m1"
    assert "probe" not in got["models"][0]
    assert got["observed_at"]
    assert model_catalog_store.load_listing(tmp_path, "p", "https://other.example/v1") is None


def test_old_listing_age_is_visible_not_hidden(tmp_path):
    model_catalog_store.save_listing(tmp_path, "p", "https://api.example/v1",
                                     [{"id": "m", "price_in": 1.0}])
    assert model_catalog_store.is_old("not-a-date") is True
    got = model_catalog_store.load_listing(tmp_path, "p", "https://api.example/v1")
    assert got and got["models"][0]["id"] == "m"


def test_corrupt_catalog_is_ignored(tmp_path):
    (tmp_path / model_catalog_store.CATALOG_FILE).write_text("{broken", encoding="utf-8")
    assert model_catalog_store.load_catalog(tmp_path) == {
        "version": model_catalog_store.SCHEMA_VERSION, "providers": {}}


def test_saved_listing_survives_json_roundtrip(tmp_path):
    model_catalog_store.save_listing(tmp_path, "p", "https://api.example/v1",
                                     [{"id": "m", "tools": None}])
    raw = json.loads((tmp_path / model_catalog_store.CATALOG_FILE).read_text(encoding="utf-8"))
    assert raw["version"] == 1 and raw["providers"]["p"]["models"][0]["id"] == "m"


def test_catalog_uses_the_saved_listing_when_provider_is_unreachable(tmp_path, monkeypatch):
    from dataclasses import replace

    from lingxi.config import Settings
    from lingxi.loop import models
    from lingxi.ops import catalog

    base = "https://api.example/v1"
    model_catalog_store.save_listing(tmp_path, "openai", base, [
        {"id": "m-saved", "context": 4096, "tools": True}])
    monkeypatch.setattr(catalog, "_models_cache", {})
    monkeypatch.setattr(catalog, "load_settings", lambda: Settings(
        home=tmp_path, provider="openai", model="gpt-5.5", small_model="gpt-4.1-mini",
        base_url=base))
    monkeypatch.setitem(models.PROVIDERS, "openai",
                        replace(models.PROVIDERS["openai"], catalog_url=None, base_url=base))
    monkeypatch.setenv("OPENAI_API_KEY", "not-a-real-key")
    # Use a side effect-free fake opener: the saved observation must be enough.
    import urllib.request

    monkeypatch.setattr(urllib.request, "urlopen",
                        lambda *a, **k: (_ for _ in ()).throw(OSError("offline")))
    got = catalog.list_models("openai", use_cache=False)
    assert got["from_saved"] is True and got["models"][0]["id"] == "m-saved"
    assert got["observed_at"]
