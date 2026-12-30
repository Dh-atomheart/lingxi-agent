"""DETERMINISTIC EVAL — OpenAI-compatible adapter stop reasons and tool shapes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from evals.helpers import ScriptedClient, response, text_block, tool_block
from lingxi.loop import agent
from lingxi.loop.agent import ModelOutputTruncated, error_text, run_loop
from lingxi.loop.models import (
    IncompleteStreamError,
    ModelProtocolError,
    OpenAICompatClient,
    _OpenAIStream,
)
from lingxi.tools.registry import Tool, ToolRegistry


def _choice(content=None, tool_calls=None, finish_reason=None):
    return SimpleNamespace(
        message=SimpleNamespace(content=content, tool_calls=tool_calls),
        finish_reason=finish_reason,
    )


def _chunk(*, content=None, tool_calls=None, finish_reason=None):
    return SimpleNamespace(
        usage=None,
        choices=[SimpleNamespace(
            delta=SimpleNamespace(content=content, tool_calls=tool_calls),
            finish_reason=finish_reason,
        )],
    )


def _client(response_or_chunks):
    client = OpenAICompatClient.__new__(OpenAICompatClient)
    client._call = lambda kwargs, **extra: response_or_chunks
    return client


@pytest.mark.parametrize(("finish", "wanted"), [
    ("length", "max_tokens"),
    ("content_filter", "refusal"),
    ("stop", "end_turn"),
])
def test_nonstream_finish_reason_is_mapped(finish, wanted):
    client = _client(SimpleNamespace(
        choices=[_choice(content="hi", finish_reason=finish)],
        usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1)))
    result = client._create(model="m", messages=[{"role": "user", "content": "hi"}],
                            max_tokens=8)
    assert result.stop_reason == wanted


def test_stream_finish_reason_and_thought_signature_survive():
    sig = {"google": {"thought_signature": "ABC123"}}
    tool = SimpleNamespace(index=0, id="call_1", extra_content=sig,
                           function=SimpleNamespace(name="probe", arguments='{"ok": true}'))
    chunks = [
        _chunk(content="one", finish_reason=None),
        _chunk(tool_calls=[tool], finish_reason="tool_calls"),
    ]
    client = _client(chunks)
    stream = _OpenAIStream(client, {"model": "gemini-3.5-flash"})
    assert list(stream.text_stream) == ["one"]
    final = stream.get_final_message()
    assert final.stop_reason == "tool_use"
    block = next(b for b in final.content if b.type == "tool_use")
    assert block.input == {"ok": True}
    assert block.extra == sig
    sent = client._to_openai(model="gemini-3.5-flash", max_tokens=8,
                             messages=[{"role": "assistant", "content": final.content}])
    assert sent["messages"][0]["tool_calls"][0]["extra_content"] == sig


def test_stream_length_finish_reason_is_not_lost():
    client = _client([_chunk(content="half", finish_reason="length")])
    stream = _OpenAIStream(client, {"model": "m"})
    assert list(stream.text_stream) == ["half"]
    assert stream.get_final_message().stop_reason == "max_tokens"


def test_a_clean_stream_eof_without_a_finish_reason_is_not_a_complete_answer():
    chunks = [
        _chunk(content="partial "),
        _chunk(content="answer", finish_reason=None),
    ]
    stream = _OpenAIStream(_client(chunks), {"model": "m"})
    assert list(stream.text_stream) == ["partial ", "answer"]
    with pytest.raises(IncompleteStreamError, match="may be truncated"):
        stream.get_final_message()


def test_a_complete_stream_with_its_final_reason_is_unaffected():
    chunks = [
        _chunk(content="complete"),
        _chunk(content=None, finish_reason="stop"),
    ]
    stream = _OpenAIStream(_client(chunks), {"model": "m"})
    assert list(stream.text_stream) == ["complete"]
    assert stream.get_final_message().stop_reason == "end_turn"


def test_parallel_tool_images_follow_all_tool_messages():
    client = OpenAICompatClient.__new__(OpenAICompatClient)
    image = {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                          "data": "aGk="}}
    blocks = [
        {"type": "tool_result", "tool_use_id": "a",
         "content": [{"type": "text", "text": "one"}, image]},
        {"type": "tool_result", "tool_use_id": "b",
         "content": [{"type": "text", "text": "two"}, image]},
    ]
    sent = client._to_openai(model="m", max_tokens=8,
                             messages=[{"role": "user", "content": blocks}])
    roles = [m["role"] for m in sent["messages"]]
    assert roles == ["tool", "tool", "user"]
    assert [m["tool_call_id"] for m in sent["messages"][:2]] == ["a", "b"]
    assert len(sent["messages"][2]["content"]) == 3  # caption + two images


def test_malformed_tool_arguments_are_a_typed_refusal_not_json_decode_error():
    bad = SimpleNamespace(index=0, id="call_bad", extra_content=None,
                          function=SimpleNamespace(name="create_event", arguments='{"x":'))
    client = _client(SimpleNamespace(choices=[_choice(tool_calls=[bad])], usage=None))
    with pytest.raises(ModelProtocolError, match="create_event") as exc:
        client._create(model="m", messages=[{"role": "user", "content": "x"}], max_tokens=8)
    assert "not executed" in str(exc.value)

    stream = _OpenAIStream(client, {"model": "m"})
    stream._tools[0] = {"id": "call_bad", "name": "create_event", "args": '{"x":', "extra": None}
    with pytest.raises(ModelProtocolError, match="create_event"):
        stream.get_final_message()


def test_truncated_text_is_kept_but_marked_incomplete(monkeypatch):
    monkeypatch.setattr(agent.lang, "resolve_lang", lambda: "en")
    script = [response([text_block("Half an answer")], stop_reason="max_tokens")]
    result = run_loop(ScriptedClient(script), "m", "s",
                      [{"role": "user", "content": "hi"}], ToolRegistry())
    assert result.reply.startswith("Half an answer")
    assert agent.TRUNCATED_NOTE_EN in result.reply
    assert result.truncated is True


def test_truncated_reasoning_with_no_text_gets_a_visible_explanation(monkeypatch):
    """The desktop incident: 8192 output tokens, all reasoning, no answer."""
    monkeypatch.setattr(agent.lang, "resolve_lang", lambda: "en")
    client = ScriptedClient([response([], stop_reason="max_tokens")])
    result = run_loop(client, "m", "s",
                      [{"role": "user", "content": "hi"}], ToolRegistry())
    assert result.reply == agent.EMPTY_TRUNCATED_NOTE_EN
    assert result.truncated is True
    assert client._script == [], "no automatic retry may spend a second call"


def test_truncated_tool_request_runs_no_tool_and_reports_plainly():
    called = []
    registry = ToolRegistry()
    registry.register(Tool(name="create_event", description="x",
                           input_schema={"type": "object", "properties": {}},
                           fn=lambda **kw: called.append(kw) or "done"))
    script = [response([tool_block("create_event", {"title": "x"})],
                       stop_reason="max_tokens")]
    with pytest.raises(ModelOutputTruncated) as exc:
        run_loop(ScriptedClient(script), "m", "s",
                 [{"role": "user", "content": "hi"}], registry)
    assert called == []
    assert "no tool was run" in error_text(exc.value)


def test_stream_protocol_error_is_not_retried_as_a_transport_fault():
    calls = []

    class BadStream:
        text_stream = iter(())

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def get_final_message(self):
            raise ModelProtocolError("m: tool 'x' returned invalid or truncated JSON arguments")

    class Client:
        class messages:
            @staticmethod
            def stream(**kwargs):
                calls.append("stream")
                return BadStream()

            @staticmethod
            def create(**kwargs):
                calls.append("create")
                raise AssertionError("a malformed response must not be requested again")

    with pytest.raises(ModelProtocolError, match="truncated JSON"):
        run_loop(Client(), "m", "s", [{"role": "user", "content": "hi"}],
                 ToolRegistry(), stream=True)
    assert calls == ["stream"]
