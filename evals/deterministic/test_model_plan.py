"""DETERMINISTIC EVAL — capability profiles drive context and vision policy."""

from __future__ import annotations

import copy
from types import SimpleNamespace

from lingxi.loop import agent
from lingxi.loop.model_capabilities import classify_model
from lingxi.loop.model_plan import make_model_plan
from lingxi.ops import catalog, model_catalog_store
from lingxi.tools.registry import Attachment, Tool, ToolOutput, ToolRegistry


class _Settings:
    max_tokens = 8192
    history_turns = 12
    adaptive_context = True


def _cap(**kw):
    kw.setdefault("tools", True)
    return classify_model("test", "model", **kw)


def test_plan_scales_with_known_window_and_keeps_unknown_safe():
    settings = _Settings()
    one_m = make_model_plan(_cap(context_window=1_000_000,
                                 max_output_tokens=384_000,
                                 input_modalities=("text", "image")), settings)
    assert one_m.window_tokens == 1_000_000
    assert one_m.effective_max_tokens == 8192
    assert one_m.history_turns > 12
    assert one_m.tool_result_chars > 12_000
    assert one_m.trim_keep_chars < one_m.trim_long_chars <= one_m.tool_result_chars
    assert one_m.image_policy == "send"

    small = make_model_plan(_cap(context_window=32_768, max_output_tokens=8192,
                                 input_modalities=("text",)), settings)
    assert small.history_turns < 12
    assert small.tool_result_chars < 12_000
    assert small.image_policy == "placeholder"  # only the text modality was declared

    unknown = make_model_plan(_cap(), settings)
    assert unknown.window_tokens is None
    assert (unknown.history_turns, unknown.tool_result_chars,
            unknown.trim_long_chars, unknown.trim_keep_chars) == (12, 12_000, 4000, 2000)
    assert unknown.image_policy == "unknown_optimistic"


def test_plan_clamps_output_to_capability_and_window():
    settings = _Settings()
    cap = _cap(context_window=4096, max_output_tokens=8192)
    plan = make_model_plan(cap, settings)
    assert plan.effective_max_tokens <= 1024
    cap2 = _cap(context_window=1_000_000, max_output_tokens=2000)
    assert make_model_plan(cap2, settings).effective_max_tokens == 2000
    settings.adaptive_context = False
    off = make_model_plan(_cap(context_window=1_000_000), settings)
    assert off.history_turns == 12 and off.tool_result_chars == 12_000


def test_overrides_win_and_saved_catalog_is_a_fallback(tmp_path):
    catalog._known_capabilities.clear()
    model_catalog_store.save_listing(
        tmp_path, "demo", "https://example.test/v1",
        [{"id": "m", "context_window": 200_000, "max_output_tokens": 16_000,
          "tools": True, "input_modalities": ["text", "image"],
          "field_sources": {"context_window": "catalog"},
          "supports_images": True, "input_media_types": ["image/png"]}])
    fallback = catalog.profile_for("demo", "m", home=tmp_path)
    assert fallback.context_window == 200_000 and fallback.supports_images is True
    assert fallback.field_sources.get("context_window") == "catalog"

    catalog.save_override(tmp_path, "demo", "m", {
        "context_window": 1_000_000, "input_modalities": ["text"]})
    overridden = catalog.profile_for("demo", "m", home=tmp_path)
    assert overridden.context_window == 1_000_000
    assert overridden.supports_images is False
    assert overridden.field_sources["context_window"] == "override"
    catalog.clear_override(tmp_path, "demo", "m")
    assert catalog.profile_for("demo", "m", home=tmp_path).context_window == 200_000


class _Capture:
    def __init__(self):
        self.calls = []
        self.script = []
        self.messages = SimpleNamespace(create=self.create)

    def create(self, **kwargs):
        kwargs["messages"] = copy.deepcopy(kwargs["messages"])
        self.calls.append(kwargs)
        return self.script.pop(0)


def _resp(text="", tool_uses=None):
    blocks = list(tool_uses or [])
    if text:
        blocks.append(SimpleNamespace(type="text", text=text))
    return SimpleNamespace(
        content=blocks, stop_reason="tool_use" if tool_uses else "end_turn",
        usage=SimpleNamespace(input_tokens=1, output_tokens=1))


def _tool_registry(home, output):
    registry = ToolRegistry()
    registry.home = home
    registry.register(Tool(
        "shot", "returns a result", {"type": "object", "properties": {}},
        lambda **_: output))
    return registry


def test_loop_uses_plan_max_tokens_and_sends_images_only_when_declared(tmp_path):
    image = Attachment(data=b"\x89PNG\r\n\x1a\n" + b"x" * 16, media_type="image/png")
    cap = _cap(context_window=1_000_000, max_output_tokens=384_000,
               input_modalities=("text", "image"))
    plan = make_model_plan(cap, _Settings(), provider="test", model="model")
    client = _Capture()
    client.script = [
        _resp(tool_uses=[SimpleNamespace(type="tool_use", id="c1", name="shot", input={})]),
        _resp(text="done")]
    registry = _tool_registry(tmp_path, ToolOutput(text="shot", images=[image], ok=True))
    agent.run_loop(client, "model", "sys", [{"role": "user", "content": "go"}],
                   registry, max_tokens=1, model_plan=plan, max_iterations=3)
    first = client.calls[0]
    assert first["max_tokens"] == plan.effective_max_tokens == 8192
    tool_result = client.calls[1]["messages"][-1]["content"][0]
    assert isinstance(tool_result["content"], list)
    assert tool_result["content"][1]["type"] == "image"

    text_cap = _cap(context_window=1_000_000, input_modalities=("text",))
    text_plan = make_model_plan(text_cap, _Settings(), provider="test", model="model")
    client2 = _Capture()
    client2.script = [
        _resp(tool_uses=[SimpleNamespace(type="tool_use", id="c2", name="shot", input={})]),
        _resp(text="done")]
    agent.run_loop(client2, "model", "sys", [{"role": "user", "content": "go"}],
                   _tool_registry(tmp_path, ToolOutput(text="shot", images=[image], ok=True)),
                   model_plan=text_plan, max_iterations=3)
    tool_result2 = client2.calls[1]["messages"][-1]["content"][0]
    assert isinstance(tool_result2["content"], str)
    assert "image omitted" in tool_result2["content"]


def test_tool_result_budget_comes_from_the_plan(tmp_path):
    cap = _cap(context_window=32_768, max_output_tokens=8192)
    plan = make_model_plan(cap, _Settings(), provider="test", model="model")
    client = _Capture()
    client.script = [
        _resp(tool_uses=[SimpleNamespace(type="tool_use", id="c1", name="shot", input={})]),
        _resp(text="done")]
    registry = _tool_registry(tmp_path, ToolOutput(text="x" * 20_000, ok=True))
    result = agent.run_loop(client, "model", "sys", [{"role": "user", "content": "go"}],
                            registry, model_plan=plan, max_iterations=3, turn_id="t1")
    event = result.tool_calls[0]
    assert event["output_chars"] == 20_000 and event["output_file"]
    assert (tmp_path / event["output_file"]).read_text(encoding="utf-8") == "x" * 20_000
    assert len(event["output"]) < 5000


def test_token_budget_drops_oldest_history_but_keeps_current_user():
    cap = _cap(context_window=8000, max_output_tokens=2000, input_modalities=("text",))
    plan = make_model_plan(cap, _Settings(), provider="test", model="model")
    client = _Capture()
    client.script = [_resp(text="done")]
    messages = []
    for i in range(40):
        messages.append({"role": "user", "content": f"old user {i} " + "word " * 100})
        messages.append({"role": "assistant", "content": "old reply " + "word " * 100})
    original = len(messages)
    messages.append({"role": "user", "content": "current question"})
    agent.run_loop(client, "model", "sys", messages, ToolRegistry(),
                   model_plan=plan, max_iterations=1)
    sent = client.calls[0]["messages"]
    assert len(sent) < original + 1
    assert sent[-1] == {"role": "user", "content": "current question"}
