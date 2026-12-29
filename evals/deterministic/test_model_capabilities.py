"""DETERMINISTIC EVAL — model capability labels and the selection gate."""

from __future__ import annotations

import io
import json

import pytest

from lingxi.config import Settings
from lingxi.loop import models
from lingxi.loop.model_capabilities import classify_model
from lingxi.ops import catalog


@pytest.mark.parametrize(
    "model",
    [
        "text-embedding-3-large",
        "tts-1-hd",
        "whisper-1",
        "gpt-4o-audio-preview",
        "gpt-image-1",
        "dall-e-3",
        "omni-moderation-latest",
        "sora-2",
        "rerank-1",
    ],
)
def test_known_non_chat_ids_are_not_selectable_for_either_slot(model):
    cap = classify_model("openai", model)
    assert cap.chat is False and cap.tools is False and cap.source == "known"
    assert cap.block_reason("main") and cap.block_reason("gate")


@pytest.mark.parametrize("model", ["gpt-5.5", "deepseek-v4.1-flash", "gemini-2.5-flash",
                                   "claude-sonnet-5", "some-new-chat-model"])
def test_ordinary_chat_names_stay_unknown_not_guessed_capable(model):
    cap = classify_model("openai", model)
    assert cap.chat is None and cap.tools is None
    assert cap.source == "unknown" and not cap.block_reason("main")


def test_gpt_56_is_blocked_for_main_because_chat_completions_lacks_responses():
    cap = classify_model("openai", "gpt-5.6-sol")
    assert cap.chat is True and cap.blocked_for_main is True
    assert "Responses" in cap.block_reason("main")
    assert cap.block_reason("gate") == ""
    # The rule belongs to the OpenAI row, not to the same vendor prefix on a
    # reseller whose ids are namespaced.
    assert classify_model("openrouter", "openai/gpt-5.6-sol").blocked_for_main is False


def test_explicit_catalog_metadata_wins_and_unknown_stays_unknown():
    plain = classify_model("openrouter", "vendor/plain", tools=False)
    assert plain.tools is False and plain.source == "catalog"
    assert plain.block_reason("main") and plain.block_reason("gate")
    capable = classify_model("openrouter", "vendor/tools", tools=True, reasoning=True)
    assert capable.tools is True and capable.reasoning is True
    assert capable.source == "catalog" and capable.block_reason("main") == ""
    assert classify_model("openrouter", "vendor/tools").tools is None


def _fake_catalog(monkeypatch, provider, payload):
    monkeypatch.setenv("LINGXI_PROVIDER", provider)
    monkeypatch.setenv("OPENAI_API_KEY", "fake-key-for-tests")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fake-key-for-tests")
    monkeypatch.setattr("urllib.request.urlopen", lambda req, timeout=10: io.BytesIO(
        json.dumps(payload).encode()))
    catalog._models_cache.clear()
    catalog._known_capabilities.clear()


def test_openai_catalog_exposes_embeddings_and_responses_models_as_blocked(monkeypatch):
    _fake_catalog(monkeypatch, "openai", {"data": [
        {"id": "gpt-5.5"}, {"id": "text-embedding-3-large"},
        {"id": "gpt-5.6-sol"}, {"id": "tts-1"},
    ]})
    by_id = {m["id"]: m for m in catalog.list_models("openai", use_cache=False)["models"]}
    assert by_id["gpt-5.5"]["tools"] is None and not by_id["gpt-5.5"]["blocked_for_main"]
    assert by_id["text-embedding-3-large"]["chat"] is False
    assert by_id["text-embedding-3-large"]["blocked_for_main"] is True
    assert by_id["tts-1"]["blocked_for_main"] is True
    assert by_id["gpt-5.6-sol"]["blocked_for_main"] is True
    assert "Responses" in by_id["gpt-5.6-sol"]["blocked_reason"]


def test_openrouter_metadata_labels_tool_less_and_tool_capable_models(monkeypatch):
    _fake_catalog(monkeypatch, "openrouter", {"data": [
        {"id": "vendor/chat-only", "supported_parameters": ["max_tokens"]},
        {"id": "vendor/tools", "supported_parameters": ["tools", "reasoning"]},
        {"id": "vendor/quiet", "supported_parameters": ["max_tokens"]},
    ]})
    # No supported_parameters means unknown, not a free pass to say chat-only.
    _fake_catalog(monkeypatch, "openrouter", {"data": [
        {"id": "vendor/chat-only", "supported_parameters": ["max_tokens"]},
        {"id": "vendor/tools", "supported_parameters": ["tools", "reasoning"]},
        {"id": "vendor/unknown"},
    ]})
    by_id = {m["id"]: m for m in catalog.list_models("openrouter", use_cache=False)["models"]}
    assert by_id["vendor/chat-only"]["tools"] is False
    assert by_id["vendor/chat-only"]["blocked_for_main"] is True
    assert by_id["vendor/tools"]["tools"] is True
    assert by_id["vendor/tools"]["reasoning"] is True
    assert by_id["vendor/tools"]["blocked_for_main"] is False
    assert by_id["vendor/unknown"]["tools"] is None
    assert by_id["vendor/unknown"]["capability_source"] == "unknown"
    # The parsed catalog was remembered, so a save can check it without a call.
    cap = catalog.capability_for("openrouter", "vendor/chat-only", fetch=False)
    assert cap.block_reason("main")


def test_catalog_keeps_context_output_limits_and_input_modalities(monkeypatch):
    _fake_catalog(monkeypatch, "openrouter", {"data": [{
        "id": "vendor/rich", "supported_parameters": ["tools"],
        "context_length": 128000, "top_provider": {"max_completion_tokens": 8192},
        "architecture": {"input_modalities": ["text", "image"]},
    }]})
    entry = catalog.list_models("openrouter", use_cache=False)["models"][0]
    assert entry["context_window"] == 128000
    assert entry["max_output_tokens"] == 8192
    assert entry["input_modalities"] == ["text", "image"]
    cap = catalog.capability_for("openrouter", "vendor/rich", fetch=False)
    assert cap.context_window == 128000 and cap.max_output_tokens == 8192
    assert cap.input_modalities == ("text", "image")


def test_opencode_go_modalities_input_and_limits_are_read(monkeypatch):
    """OpenCode Go publishes modalities.input (MIME strings) + limit.context."""
    _fake_catalog(monkeypatch, "opencode_go", {"data": [{
        "id": "deepseek-v4.1-flash",
        "modalities": {"input": ["text", "image/jpeg", "image/png", "image/webp"],
                       "output": ["text"]},
        "capabilities": {"tools": {"supported": True},
                         "reasoning": {"supported": True}},
        "limit": {"context": 1_000_000, "output": 384_000},
    }]})
    entry = catalog.list_models("opencode_go", use_cache=False)["models"][0]
    assert entry["context_window"] == 1_000_000
    assert entry["max_output_tokens"] == 384_000
    assert entry["input_modalities"] == ["text", "image"]
    assert "image/jpeg" in entry["input_media_types"]
    assert entry["supports_images"] is True
    cap = catalog.capability_for("opencode_go", "deepseek-v4.1-flash", fetch=False)
    assert cap.supports_images is True and cap.tools is True


def test_text_only_catalog_declares_no_images(monkeypatch):
    _fake_catalog(monkeypatch, "opencode_go", {"data": [{
        "id": "deepseek-v4-pro",
        "modalities": {"input": ["text"], "output": ["text"]},
        "capabilities": {"tools": {"supported": True}, "reasoning": {"supported": True}},
        "limit": {"context": 1_000_000, "output": 384_000},
    }]})
    entry = catalog.list_models("opencode_go", use_cache=False)["models"][0]
    assert entry["input_modalities"] == ["text"]
    assert entry["supports_images"] is False


def test_get_client_refuses_statically_known_unusable_models(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "fake-key-for-tests")
    with pytest.raises(SystemExit, match="not a chat model"):
        models.get_client(Settings(provider="openai", model="text-embedding-3-large",
                                   small_model="gpt-4.1-mini"))
    with pytest.raises(SystemExit, match="Responses API"):
        models.get_client(Settings(provider="openai", model="gpt-5.6-sol",
                                   small_model="gpt-4.1-mini"))
    with pytest.raises(SystemExit, match="not a chat model"):
        models.get_client(Settings(provider="openai", model="gpt-5.5",
                                   small_model="whisper-1"))
    # Unknown manual ids remain usable; only known incompatibility is refused.
    client = models.get_client(Settings(provider="openai", model="future-chat-1",
                                        small_model="gpt-4.1-mini"))
    assert client is not None


def test_apply_provider_refuses_known_incompatible_without_writing_env(tmp_path, monkeypatch):
    from lingxi import integrations
    from lingxi.ops import browser_agent

    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text("LINGXI_PROVIDER=openai\n", encoding="utf-8")
    monkeypatch.setenv("OPENAI_API_KEY", "fake-key-for-tests")
    monkeypatch.setenv("LINGXI_PROVIDER", "openai")
    monkeypatch.setattr(browser_agent, "current", lambda: None)
    for model, phrase in [("text-embedding-3-large", "not a chat model"),
                          ("gpt-5.6-sol", "Responses API")]:
        result = integrations.apply_provider("openai", model=model, force=True)
        assert result.ok is False and phrase in result.error
        assert (tmp_path / ".env").read_text(encoding="utf-8") == "LINGXI_PROVIDER=openai\n"
