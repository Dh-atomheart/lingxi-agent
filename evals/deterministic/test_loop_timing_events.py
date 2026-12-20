"""Loop observer events carry honest per-call timing for live run flow."""
from types import SimpleNamespace

from lingxi.loop.agent import run_loop


def _response(text="done"):
    return SimpleNamespace(
        stop_reason="end_turn",
        content=[SimpleNamespace(type="text", text=text)],
        usage=SimpleNamespace(input_tokens=12, output_tokens=3),
    )


class _Stream:
    def __init__(self, response):
        self.response = response
        self.text_stream = iter(["hi", "!"])

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def get_final_message(self):
        return self.response


class _StreamingClient:
    def __init__(self):
        self.messages = self

    def stream(self, **kwargs):
        return _Stream(_response())


class _BlockingClient:
    def __init__(self):
        self.messages = self

    def create(self, **kwargs):
        return _response("final")


def _run(client, stream):
    seen = []
    from lingxi.loop.agent import ToolRegistry
    result = run_loop(
        client=client, model="test-model", system="sys", messages=[],
        tools=ToolRegistry(), stream=stream,
        observer=lambda kind, ev: seen.append((kind, ev)),
    )
    return result, seen


def test_streaming_llm_event_reports_duration_and_first_token_latency():
    result, seen = _run(_StreamingClient(), stream=True)
    assert result.reply == "done"
    llm = [ev for kind, ev in seen if kind == "llm"]
    assert len(llm) == 1
    ev = llm[0]
    assert isinstance(ev["duration_ms"], int) and ev["duration_ms"] >= 0
    assert isinstance(ev["ttft_ms"], int) and 0 <= ev["ttft_ms"] <= ev["duration_ms"]
    assert ev["usage"] == {"in": 12, "out": 3}


def test_non_streaming_llm_event_keeps_ttft_unknown_not_zero():
    result, seen = _run(_BlockingClient(), stream=False)
    assert result.reply == "final"
    ev = next(ev for kind, ev in seen if kind == "llm")
    assert isinstance(ev["duration_ms"], int) and ev["duration_ms"] >= 0
    assert ev["ttft_ms"] is None
