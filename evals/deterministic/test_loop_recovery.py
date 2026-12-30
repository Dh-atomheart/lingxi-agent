"""Fake provider failures drive the loop's finite, shared recovery policy."""

from __future__ import annotations

import copy
import json
from types import SimpleNamespace

import pytest

from lingxi.loop import agent
from lingxi.loop.model_capabilities import classify_model
from lingxi.loop.model_contracts import classify_error
from lingxi.loop.model_plan import make_model_plan
from lingxi.loop.model_retry import ModelRecoveryFailed
from lingxi.tools.registry import Tool, ToolOutput, ToolRegistry


class _Settings:
    max_tokens = 1000
    history_turns = 12
    adaptive_context = True


def _plan(window=200_000, output=4000, modalities=("text",)):
    cap = classify_model(
        "test", "model", context_window=window, max_output_tokens=output,
        tools=True, input_modalities=modalities)
    return make_model_plan(cap, _Settings(), provider="test", model="model")


class ApiError(Exception):
    def __init__(self, status: int, message: str, headers=None):
        super().__init__(message)
        self.status_code = status
        self.message = message
        self.response = SimpleNamespace(headers=headers or {})


class RemoteProtocolError(Exception):
    """Same class name/shape as httpx when a streaming body is cut short."""


class APIConnectionError(Exception):
    """Same class name/shape as the OpenAI client's transport failure."""


class ReadError(Exception):
    """Same class name/shape as httpx's raw stream read failure."""


def _resp(text: str = "", tool_uses=None):
    blocks = list(tool_uses or [])
    if text:
        blocks.append(SimpleNamespace(type="text", text=text))
    return SimpleNamespace(
        content=blocks, stop_reason="tool_use" if tool_uses else "end_turn",
        usage=SimpleNamespace(input_tokens=1, output_tokens=1))


def _tool(call_id, name="work"):
    return SimpleNamespace(type="tool_use", id=call_id, name=name, input={})


def _history(turns=30, chars=600):
    messages = []
    for index in range(turns):
        messages.append({"role": "user",
                         "content": f"old request {index} " + "u" * chars})
        messages.append({"role": "assistant",
                         "content": f"old answer {index} " + "a" * chars})
    return messages


class _CreateScript:
    def __init__(self, script):
        self.script = list(script)
        self.calls = []
        self.messages = SimpleNamespace(create=self.create)

    def create(self, **kwargs):
        self.calls.append(copy.deepcopy(kwargs))
        item = self.script.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


@pytest.fixture(autouse=True)
def _attempts_and_clock(monkeypatch):
    sleeps: list[float] = []
    monkeypatch.setattr(agent.time, "sleep", lambda seconds: sleeps.append(seconds))
    yield sleeps


def test_context_overflow_changes_the_projection_and_then_succeeds():
    plan = _plan()
    question = {"role": "user", "content": "answer the current question"}
    messages = _history() + [question]
    client = _CreateScript([
        ApiError(400, "maximum context length exceeded"),
        _resp("recovered"),
    ])
    seen = []
    result = agent.run_loop(
        client, "model", "sys", messages, ToolRegistry(), model_plan=plan,
        observer=lambda kind, event: seen.append((kind, event)))

    assert result.reply == "recovered"
    assert len(client.calls) == 2
    assert len(client.calls[1]["messages"]) < len(client.calls[0]["messages"])
    assert client.calls[1]["messages"][-1] == question
    assert question in messages, "the canonical history remains available"
    assert result.recoveries[0]["action"] == "rebuild_context"
    assert [kind for kind, _ in seen].count("llm_retry") == 1
    llm = [event for kind, event in seen if kind == "llm"][-1]
    assert llm["attempts"] == 2 and llm["context"]["estimated_tokens"] <= llm["context"]["input_budget_tokens"]


def test_a_repair_stays_smaller_on_the_next_iteration_and_opens_one_epoch():
    plan = _plan()
    registry = ToolRegistry()
    registry.register(Tool(
        "work", "does work", {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="small result", ok=True)))
    client = _CreateScript([
        _resp(tool_uses=[_tool("c1")]),
        ApiError(400, "maximum context length exceeded"),
        _resp(tool_uses=[_tool("c2")]),
        _resp("done after smaller context"),
    ])
    seen = []
    result = agent.run_loop(
        client, "model", "sys",
        _history() + [{"role": "user", "content": "the current task"}], registry,
        model_plan=plan, observer=lambda kind, event: seen.append((kind, event)))

    assert result.reply == "done after smaller context"
    assert len(client.calls) == 4
    assert "old request 0" in json.dumps(client.calls[1], default=str)
    repaired = client.calls[2]["messages"]
    assert "old request 0" not in json.dumps(repaired, default=str)
    assert client.calls[3]["messages"][:len(repaired)] == repaired
    starts = [event["cache_epoch"] for kind, event in seen if kind == "llm_start"]
    assert set(starts) == {1, 2}, "the repair opens one epoch, not an unused intermediate one"


def test_persistent_context_overflow_stops_at_the_shared_attempt_limit():
    plan = _plan()
    messages = _history(turns=80) + [{"role": "user", "content": "still here"}]
    client = _CreateScript([
        ApiError(413, "request too large"),
        ApiError(413, "request too large"),
        ApiError(413, "request too large"),
        _resp("must not be reached"),
    ])
    with pytest.raises(agent.ContextWindowExceeded, match="after 3 model attempt"):
        agent.run_loop(client, "model", "sys", messages, ToolRegistry(),
                       model_plan=plan)
    assert len(client.calls) == 3
    assert all(call["messages"][-1]["content"] == "still here" for call in client.calls)
    assert len(client.calls[0]["messages"]) > len(client.calls[-1]["messages"])


def test_unknown_window_waits_for_an_actual_overflow_before_choosing_a_budget():
    cap = classify_model("test", "model", context_window=None, tools=True)
    plan = make_model_plan(cap, _Settings(), provider="test", model="model")
    client = _CreateScript([
        ApiError(400, "too many tokens in the prompt"),
        _resp("fit now"),
    ])
    messages = _history() + [{"role": "user", "content": "the question"}]
    original = copy.deepcopy(messages)
    result = agent.run_loop(client, "model", "sys", messages, ToolRegistry(),
                            model_plan=plan)
    assert result.reply == "fit now"
    assert len(client.calls) == 2
    assert len(client.calls[1]["messages"]) < len(client.calls[0]["messages"])
    assert messages[:len(original)] == original


def test_the_final_answer_after_the_step_limit_also_recovers():
    plan = _plan()
    registry = ToolRegistry()
    registry.register(Tool(
        "work", "does work", {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="small result", ok=True)))
    client = _CreateScript([
        _resp(tool_uses=[_tool("c1")]),
        ApiError(400, "context window exceeded"),
        _resp("final after recovery"),
    ])
    result = agent.run_loop(
        client, "model", "sys",
        _history() + [{"role": "user", "content": "do it"}], registry,
        max_iterations=1, model_plan=plan)
    assert result.reply == "final after recovery"
    assert result.limit_reached is True
    assert client.calls[-1]["tool_choice"] == {"type": "none"}
    assert result.recoveries[-1]["action"] == "rebuild_context"


def test_an_old_screenshot_is_not_resent_while_the_newest_image_stays(tmp_path):
    from lingxi.tools.registry import Attachment

    plan = _plan(modalities=("text", "image"))
    image = Attachment(data=b"\x89PNG\r\n\x1a\n" + b"picture", media_type="image/png")
    registry = ToolRegistry()
    registry.home = tmp_path
    registry.register(Tool(
        "shot", "returns a screenshot", {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="captured", images=[image], ok=True)))
    client = _CreateScript([
        _resp(tool_uses=[_tool("s1", "shot")]),
        _resp(tool_uses=[_tool("s2", "shot")]),
        _resp("looked at both"),
    ])
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "compare them"}],
        registry, model_plan=plan, max_iterations=4)
    assert result.reply == "looked at both"
    first_tool_messages = client.calls[1]["messages"]
    second_tool_messages = client.calls[2]["messages"]
    rendered = str(second_tool_messages)
    assert "already shown once" in rendered
    assert rendered.count("'type': 'image'") == 1, "only the newest image is resent"
    assert "captured" in str(first_tool_messages)
    original = result.tool_calls[0]
    assert len(original["output"]) < 100


class _StreamThenCreate:
    def __init__(self, stream_error, create_result=None):
        self.stream_error = stream_error
        self.create_result = create_result
        self.calls = []
        self.messages = SimpleNamespace(create=self.create)
        self.messages.stream = self.stream

    def stream(self, **kwargs):
        self.calls.append("stream")
        raise self.stream_error

    def create(self, **kwargs):
        self.calls.append("create")
        if isinstance(self.create_result, BaseException):
            raise self.create_result
        return self.create_result


def test_a_preoutput_429_is_waited_out_then_falls_back_once(_attempts_and_clock):
    client = _StreamThenCreate(
        ApiError(429, "rate limited", {"Retry-After": "1"}), _resp("after wait"))
    seen = []
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "hi"}],
        ToolRegistry(), stream=True, observer=lambda kind, event: seen.append((kind, event)))
    assert result.reply == "after wait"
    assert client.calls == ["stream", "create"]
    assert _attempts_and_clock == [1.0]
    assert seen[-1][1]["attempts"] == 2
    assert seen[-1][1]["recoveries"][0]["kind"] == "rate_limit"


def test_a_remote_stream_close_before_output_uses_the_retry_budget(
        _attempts_and_clock):
    client = _StreamThenCreate(
        RemoteProtocolError(
            "peer closed connection without sending complete message body "
            "(incomplete chunked read)"),
        _resp("after reconnect"),
    )
    seen = []
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "hi"}],
        ToolRegistry(), stream=True,
        observer=lambda kind, event: seen.append((kind, event)),
    )
    assert result.reply == "after reconnect"
    assert client.calls == ["stream", "create"]
    assert seen[-1][1]["attempts"] == 2
    assert seen[-1][1]["recoveries"][0]["kind"] == "transport"


def test_an_api_connection_failure_uses_the_retry_budget(_attempts_and_clock):
    client = _CreateScript([
        APIConnectionError("Connection error."),
        _resp("after reconnect"),
    ])
    seen = []
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "hi"}],
        ToolRegistry(), observer=lambda kind, event: seen.append((kind, event)),
    )
    assert result.reply == "after reconnect"
    assert len(client.calls) == 2
    assert seen[-1][1]["attempts"] == 2
    assert seen[-1][1]["recoveries"][0]["kind"] == "transport"


def test_a_failed_summary_after_real_work_keeps_the_tool_iteration(
        _attempts_and_clock):
    from lingxi.loop.agent import LIMIT_REPLY

    registry = ToolRegistry()
    registry.register(Tool("work", "does work", {"type": "object", "properties": {}},
                           lambda **_: "saved file"))
    client = _CreateScript(
        [_resp(tool_uses=[_tool("c1")])]
        + [APIConnectionError("Connection error.") for _ in range(5)])
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "build it"}], registry,
        max_iterations=1, max_tokens=100,
    )
    assert result.reply == LIMIT_REPLY
    assert result.limit_reached is True
    assert [call["tool"] for call in result.tool_calls] == ["work"]
    assert len(client.calls) == 6


def test_a_raw_stream_read_error_uses_the_retry_budget(_attempts_and_clock):
    client = _StreamThenCreate(ReadError("peer disconnected mid-body"), _resp("after read retry"))
    result = agent.run_loop(
        client, "model", "sys", [{"role": "user", "content": "hi"}],
        ToolRegistry(), stream=True,
    )
    assert result.reply == "after read retry"
    assert client.calls == ["stream", "create"]


def test_a_cancellation_is_never_classified_as_a_retryable_transport_error():
    info = classify_error(InterruptedError("stopped by the caller"))
    assert info.kind == "cancelled" and info.retryable is False

    client = _CreateScript([InterruptedError("stopped by the caller"), _resp("must not run")])
    with pytest.raises(InterruptedError):
        agent.run_loop(
            client, "model", "sys", [{"role": "user", "content": "hi"}], ToolRegistry())
    assert len(client.calls) == 1


def test_retry_after_beyond_the_wait_limit_fails_without_sleeping(_attempts_and_clock):
    client = _StreamThenCreate(ApiError(429, "busy", {"Retry-After": "120"}))
    with pytest.raises(ModelRecoveryFailed) as caught:
        agent.run_loop(client, "model", "sys", [{"role": "user", "content": "hi"}],
                       ToolRegistry(), stream=True)
    assert "120" in caught.value.user_message and "automatic wait limit" in caught.value.user_message
    assert client.calls == ["stream"] and _attempts_and_clock == []


def test_repeated_rate_limits_are_bounded_and_explained(_attempts_and_clock):
    client = _CreateScript([ApiError(429, "rate limited"), ApiError(429, "rate limited"),
                            ApiError(429, "rate limited"), ApiError(429, "rate limited"),
                            ApiError(429, "rate limited")])
    with pytest.raises(ModelRecoveryFailed) as caught:
        agent.run_loop(client, "model", "sys", [{"role": "user", "content": "hi"}],
                       ToolRegistry())
    assert len(client.calls) == 5
    assert "5 attempts" in caught.value.user_message
    assert "rate limited" in caught.value.user_message
    assert agent.error_text(caught.value) == caught.value.user_message
    assert len(_attempts_and_clock) == 4


def test_quota_failure_is_not_retried(_attempts_and_clock):
    client = _CreateScript([ApiError(429, "insufficient_quota: add credits")])
    with pytest.raises(ApiError):
        agent.run_loop(client, "model", "sys", [{"role": "user", "content": "hi"}],
                       ToolRegistry())
    assert len(client.calls) == 1 and _attempts_and_clock == []


def test_stream_and_non_stream_fallback_share_one_attempt_budget(_attempts_and_clock):
    error = ApiError(503, "temporarily unavailable")
    client = _StreamThenCreate(error, create_result=error)
    with pytest.raises(ModelRecoveryFailed):
        agent.run_loop(client, "model", "sys", [{"role": "user", "content": "hi"}],
                       ToolRegistry(), stream=True)
    assert client.calls == ["stream", "create", "create", "create", "create"]
    assert len(_attempts_and_clock) == 4


def test_managed_client_does_not_multiply_the_loop_retry_budget(
        tmp_path, monkeypatch, _attempts_and_clock):
    from lingxi.loop.model_runtime import ManagedClient
    from lingxi.ops import usage_ledger

    calls = []

    def create(**kwargs):
        calls.append(1)
        raise ApiError(429, "rate limited")

    inner = SimpleNamespace(messages=SimpleNamespace(create=create))
    client = ManagedClient(inner, home=tmp_path, provider="p", model="m",
                           endpoint="https://example.test", credential_ref="",
                           wire="test")
    with usage_ledger.turn_scope("recover"), pytest.raises(ModelRecoveryFailed):
        agent.run_loop(client, "m", "sys", [{"role": "user", "content": "hi"}],
                       ToolRegistry())
    assert len(calls) == 5, "five outer attempts, not five attempts each"
    rows = usage_ledger.read_attempts(tmp_path)
    assert len(rows) == 5 and len({row["call_id"] for row in rows}) == 1


def test_an_unsettled_attempt_still_blocks_a_loop_retry_under_a_dollar_budget(
        tmp_path, monkeypatch, _attempts_and_clock):
    from lingxi.loop.model_budget import BudgetExceeded
    from lingxi.loop.model_runtime import ManagedClient
    from lingxi.ops import usage_ledger

    calls = []

    def create(**kwargs):
        calls.append(1)
        raise ApiError(429, "rate limited", {"Retry-After": "0"})

    inner = SimpleNamespace(messages=SimpleNamespace(create=create))
    client = ManagedClient(inner, home=tmp_path, provider="anthropic",
                           model="claude-sonnet-5", endpoint="https://example.test",
                           credential_ref="", wire="test")
    monkeypatch.setenv("LINGXI_TURN_BUDGET_USD", "100")
    with usage_ledger.turn_scope("budgeted"), pytest.raises(BudgetExceeded, match="unsettled"):
        agent.run_loop(client, "claude-sonnet-5", "sys",
                       [{"role": "user", "content": "hi"}], ToolRegistry())
    assert calls == [1], "the unresolved paid attempt blocks the retry"


def test_a_local_budget_refusal_is_not_counted_or_retried_as_a_provider_attempt(
        tmp_path, monkeypatch, _attempts_and_clock):
    from lingxi.loop.model_budget import BudgetExceeded
    from lingxi.loop.model_runtime import ManagedClient
    from lingxi.ops import usage_ledger

    def must_not_call(**kwargs):
        raise AssertionError("a local budget refusal must not reach the provider")

    inner = SimpleNamespace(messages=SimpleNamespace(
        create=must_not_call, stream=must_not_call))
    client = ManagedClient(inner, home=tmp_path, provider="newco", model="new-model",
                           endpoint="https://example.test", credential_ref="",
                           wire="test")
    monkeypatch.setenv("LINGXI_TURN_BUDGET_USD", "10")
    seen = []
    with usage_ledger.turn_scope("refused-before-dispatch"), pytest.raises(BudgetExceeded):
        agent.run_loop(client, "new-model", "sys",
                       [{"role": "user", "content": "hi"}], ToolRegistry(),
                       stream=True, observer=lambda kind, event: seen.append((kind, event)))
    assert usage_ledger.read_attempts(tmp_path) == []
    assert "llm_retry" not in [kind for kind, _ in seen]


def test_the_final_answer_does_not_sleep_through_a_cancelled_retry(monkeypatch):
    import threading

    cancel = threading.Event()
    calls = []

    class Client:
        def __init__(self):
            self.messages = SimpleNamespace(create=self.create)

        def create(self, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                return _resp(tool_uses=[_tool("c1")])
            cancel.set()
            raise ApiError(503, "temporarily unavailable")

    registry = ToolRegistry()
    registry.register(Tool(
        "work", "does work", {"type": "object", "properties": {}},
        lambda **_: ToolOutput(text="small result", ok=True)))
    real_wait = cancel.wait
    waits = []

    def record_wait(timeout=None):
        waits.append(timeout)
        return real_wait(timeout)

    monkeypatch.setattr(cancel, "wait", record_wait)
    with pytest.raises(InterruptedError, match="cancelled"):
        agent.run_loop(
            Client(), "model", "sys", [{"role": "user", "content": "do it"}],
            registry, max_iterations=1, max_tokens=100, cancel=cancel)
    assert len(calls) == 2, "the final answer must not start a retry after cancellation"
    assert waits == [], "Stop is checked before scheduling another retry wait"
