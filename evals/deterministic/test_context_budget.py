"""The prompt projection fits a declared window without losing the record."""

from __future__ import annotations

import copy
import json
from types import SimpleNamespace

from lingxi.loop import context_window
from lingxi.loop.context_window import estimate_context_tokens, fit_context
from lingxi.loop.model_capabilities import classify_model
from lingxi.loop.model_plan import make_model_plan


class _Settings:
    max_tokens = 1000
    history_turns = 12
    adaptive_context = True


def _plan(window=80_000, output=4000, modalities=("text",)):
    cap = classify_model(
        "test", "model", context_window=window, max_output_tokens=output,
        tools=True, input_modalities=modalities)
    return make_model_plan(cap, _Settings(), provider="test", model="model")


def _image(size=500_000):
    return {"type": "image", "source": {
        "type": "base64", "media_type": "image/png", "data": "A" * size}}


def _tool_use(call_id):
    return {"role": "assistant", "content": [
        {"type": "tool_use", "id": call_id, "name": "shot", "input": {}}]}


def _result(call_id, content, *, blocks=False):
    return {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": call_id, "content": content}]}


def _image_count(value):
    if isinstance(value, dict):
        if value.get("type") == "image" and "source" in value:
            return 1
        return sum(_image_count(v) for v in value.values())
    if isinstance(value, list):
        return sum(_image_count(v) for v in value)
    return 0


def test_history_is_dropped_in_complete_turns_from_the_projection_only():
    plan = _plan(window=6000)
    messages = []
    for index in range(30):
        messages.append({"role": "user", "content": f"old question {index} " + "x" * 500})
        messages.append({"role": "assistant", "content": f"old reply {index} " + "y" * 500})
    current = {"role": "user", "content": "the current question"}
    messages.append(current)
    original = copy.deepcopy(messages)
    fit = fit_context(messages, "sys", [], plan, current_start=len(messages) - 1)

    assert fit.estimate_after <= fit.budget_tokens
    assert fit.messages[-1] == current
    assert fit.messages[0]["role"] == "user"
    assert len(fit.messages) % 2 == 1
    assert all("old question 0" not in str(m.get("content")) for m in fit.messages)
    assert any(action["reason"] == "context_budget" for action in fit.actions)
    assert messages == original, "the full record must not be shortened"
    assert fit.estimate_before > fit.estimate_after


def test_history_tool_pairs_are_removed_together():
    plan = _plan(window=5000)
    messages = [
        {"role": "user", "content": "old request " + "a" * 5000},
        _tool_use("old_call"),
        _result("old_call", "old result " + "b" * 5000),
        {"role": "assistant", "content": "old answer"},
        {"role": "user", "content": "current"},
    ]
    fit = fit_context(messages, "sys", [], plan, current_start=4)
    rendered = json.dumps(fit.messages)
    assert "old_call" not in rendered
    assert fit.messages[-1]["content"] == "current"
    uses = [b["id"] for m in fit.messages if isinstance(m.get("content"), list)
            for b in m["content"] if isinstance(b, dict) and b.get("type") == "tool_use"]
    results = [b["tool_use_id"] for m in fit.messages if isinstance(m.get("content"), list)
               for b in m["content"] if isinstance(b, dict) and b.get("type") == "tool_result"]
    assert uses == results == []


def test_oversize_current_tool_results_are_shortened_without_breaking_pairs():
    plan = _plan(window=20_000, output=1000)
    messages = [
        {"role": "user", "content": "look"},
        _tool_use("new_call"),
        _result("new_call", "newest result " + "b" * 100_000),
    ]
    before = copy.deepcopy(messages)
    fit = fit_context(messages, "sys", [], plan, current_start=0)
    assert fit.estimate_after <= fit.budget_tokens
    assert messages == before
    assert any(action["reason"] == "unseen_result_shrink" for action in fit.actions)
    uses = [b["id"] for m in fit.messages if isinstance(m.get("content"), list)
            for b in m["content"] if isinstance(b, dict) and b.get("type") == "tool_use"]
    results = [b["tool_use_id"] for m in fit.messages if isinstance(m.get("content"), list)
               for b in m["content"] if isinstance(b, dict) and b.get("type") == "tool_result"]
    assert uses == results
    newest = fit.messages[-1]["content"][0]["content"]
    assert "Trimmed from" in newest or "trimmed from" in newest


def test_images_are_charged_by_reservation_not_by_base64_length():
    short = [{"role": "user", "content": [_image(100)]}]
    long = [{"role": "user", "content": [_image(2_000_000)]}]
    assert estimate_context_tokens("", short) == estimate_context_tokens("", long)
    assert estimate_context_tokens("", long) - estimate_context_tokens("", []) > 4000


def test_read_images_are_removed_and_the_newest_image_is_kept():
    plan = _plan(window=200_000, output=4000, modalities=("text", "image"))
    messages = [
        {"role": "user", "content": "look"},
        _tool_use("old_call"),
        _result("old_call", [{"type": "text", "text": "old shot"}, _image(500_000)]),
        _tool_use("new_call"),
        _result("new_call", [{"type": "text", "text": "new shot"}, _image(500_000)]),
    ]
    fit = fit_context(messages, "sys", [], plan, current_start=0)
    assert _image_count(fit.messages) == 1
    assert any(action["reason"] == "read_image_omit" for action in fit.actions)
    assert "already shown once" in json.dumps(fit.messages)
    assert fit.estimate_after < 100_000, "base64 length must not decide the estimate"
    assert _image_count(messages) == 2, "the record still has both original images"


def test_a_tight_budget_can_omit_even_the_newest_image_and_says_it_was_not_shown():
    plan = _plan(window=200_000, output=4000, modalities=("text", "image"))
    messages = [
        {"role": "user", "content": "look"},
        _tool_use("new_call"),
        _result("new_call", [{"type": "text", "text": "new shot " + "t" * 600},
                             _image(500_000)]),
    ]
    fit = fit_context(messages, "sys", [], plan, current_start=0, budget_tokens=2200)
    assert fit.estimate_after <= 2200
    assert _image_count(fit.messages) == 0
    assert "was not shown to you" in json.dumps(fit.messages)
    assert any(action["reason"] == "image_budget" for action in fit.actions)


def test_newest_images_are_capped_before_any_model_call():
    plan = _plan(window=200_000, output=4000, modalities=("text", "image"))
    messages = [
        {"role": "user", "content": "look"},
        _tool_use("new_call"),
        _result("new_call", [{"type": "text", "text": "shots"}, *[_image(1000) for _ in range(5)]]),
    ]
    fit = fit_context(messages, "sys", [], plan, current_start=0)
    assert _image_count(fit.messages) == 3
    assert any(action["reason"] == "image_limit" for action in fit.actions)
    assert _image_count(messages) == 5


def test_unknown_window_does_not_invent_a_budget_but_still_bounds_images():
    cap = classify_model("test", "model", context_window=None, tools=True,
                         input_modalities=("text", "image"))
    plan = make_model_plan(cap, _Settings(), provider="test", model="model")
    messages = [
        {"role": "user", "content": "look"},
        _tool_use("new_call"),
        _result("new_call", [{"type": "text", "text": "shots"},
                             *[_image(1000) for _ in range(4)]]),
    ]
    fit = fit_context(messages, "sys", [], plan, current_start=0)
    assert fit.budget_tokens is None and plan.window_tokens is None
    assert _image_count(fit.messages) == 3


def test_provider_native_tool_blocks_reach_the_collapse_tier():
    provider_call = SimpleNamespace(
        type="tool_use", id="native_call", name="work", input={"x": 1})
    assistant = {"role": "assistant", "content": [
        SimpleNamespace(type="text", text="I will use the tool."), provider_call]}
    result = {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "native_call",
         "content": "a result that is already read"}]}
    assert context_window._tool_uses(assistant) == [provider_call]
    context_window._collapse_pair(assistant, result)
    rendered = json.dumps([assistant, result], default=str)
    assert "native_call" not in rendered
    assert "Context budget: this earlier assistant turn called work" in rendered
    assert "tool_use" not in rendered and "tool_result" not in rendered
