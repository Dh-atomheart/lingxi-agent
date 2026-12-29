"""THE LOOP — observe → reason → act → repeat. This file is the whole trick.

Every agent framework is ultimately this while-loop with more indirection:

    while not done:
        response = llm(messages, tools)          # reason
        if response asks for tools:
            results = run(tool_calls)            # act
            messages += results                  # observe
        else:
            done                                 # reply to the human

End-loop guardrails (the orange box's exit conditions):
  1. the model stops asking for tools  → natural end of turn
  2. max_iterations reached            → hard stop, never spin forever: one
     last call with tools off answers from what the turn already gathered
"""

from __future__ import annotations

import base64
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import anthropic

from lingxi import lang
from lingxi.loop.models import ModelProtocolError
from lingxi.loop.usage import normalize_usage
from lingxi.ops import usage_ledger
from lingxi.tools.registry import Attachment, ToolOutput, ToolRegistry

# Observers let the gateway show tool calls live and let ops/tracing record
# them — without either being wired into the loop's logic.
LoopEvent = dict[str, Any]
Observer = Callable[[str, LoopEvent], None]

log = logging.getLogger(__name__)

# Guardrail 2's words. LIMIT_NOTE goes to the model for its one tools-off
# call; LIMIT_REPLY is what the person reads if that call fails too.
LIMIT_NOTE = ("You have reached the step limit for this turn and cannot call any more "
              "tools. Answer now from what you already gathered; say plainly what is "
              "missing or what failed.")
LIMIT_REPLY = "(I hit my iteration limit before finishing — try breaking the request into smaller steps.)"


# When the step limit is reached the model gets one last call with tools
# disabled — and a model that was mid-task often answers by WRITING the call it
# wanted to make (DeepSeek's own markup, "DSML"). That text used to be sent to
# the person verbatim: a chat message full of angle brackets. Cut at the marker
# and say what happened instead.
LEAK_MARKER = "DSML"

LEAK_NOTE = "（这一步没做完：本轮步数已用完，上面是停下来的位置。把任务拆小一点，或者让我继续，我就接着做。）"
TRUNCATED_NOTE_EN = "The model reached its output limit; this reply may be incomplete."
TRUNCATED_NOTE_ZH = "回答达到模型输出上限，内容可能不完整。"
EMPTY_TRUNCATED_NOTE_EN = (
    "The model used its entire output budget for internal reasoning before writing "
    "any visible answer. No answer was generated. Raise the output limit or split "
    "the task, then retry.")
EMPTY_TRUNCATED_NOTE_ZH = (
    "模型把本次输出额度全部用于内部推理，尚未生成任何可见回答。"
    "请提高输出上限或拆分任务后重试。")


class ModelOutputTruncated(RuntimeError):
    """A model stopped at max_tokens before it could finish what it requested."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.user_message = message


def _truncated_note() -> str:
    return TRUNCATED_NOTE_ZH if lang.resolve_lang() == "zh" else TRUNCATED_NOTE_EN


def _empty_truncated_note() -> str:
    return (EMPTY_TRUNCATED_NOTE_ZH if lang.resolve_lang() == "zh"
            else EMPTY_TRUNCATED_NOTE_EN)


def cut_leaked_call(text: str) -> tuple[str, bool]:
    """(the part a person can read, whether a tool call leaked into it)."""
    if LEAK_MARKER not in text:
        return text, False
    head = text.split(LEAK_MARKER, 1)[0]
    # the marker sits inside a delimited block; drop the opening "<" too
    head = head.rstrip()
    while head.endswith(("<", "｜", "|", " ")):
        head = head[:-1].rstrip()
    return head, True


def error_text(exc: BaseException) -> str:
    """What the user reads when a call fails.

    A provider that refused the call already wrote a sentence for a human;
    show that one. Anything else keeps today's {type}: {message}, which is
    the right amount of detail for a bug rather than a decision.

    It lives here, beside the 4xx rule above, because a refusal reaches a
    reader by two routes — the gateway's "done" event and a graph node's
    entry in a run's `errors` map — and two copies of this would drift the
    way the dashboard's two chat implementations once did.
    """
    from lingxi.ops.redaction import redact

    user_message = getattr(exc, "user_message", "")
    if user_message:
        return redact(str(user_message))
    message = getattr(exc, "message", "")
    status = getattr(exc, "status_code", 0) or 0
    if message and status:
        text = str(message)
        if status == 404 and "choose another" not in text.lower():
            text += " Model not found; choose another model."
        if status == 429:
            retry_after = ""
            response = getattr(exc, "response", None)
            headers = getattr(response, "headers", None)
            try:
                raw = headers.get("retry-after") if headers is not None else None
            except Exception:
                raw = None
            if raw:
                retry_after = str(raw).strip()[:40]
            if "retry-after" not in text.lower() and "switch models" not in text.lower():
                suffix = (f" Rate limited; Retry-After: {retry_after}. Retry later or switch models."
                          if retry_after else
                          " Rate limited; retry later or switch models.")
                text += suffix
        return redact(text)
    return redact(f"{type(exc).__name__}: {exc}")


@dataclass
class LoopResult:
    reply: str
    tool_calls: list[LoopEvent] = field(default_factory=list)
    iterations: int = 0
    # True when the final model call hit max_tokens (even if it emitted no
    # visible text).  A clear local note is still part of reply.
    truncated: bool = False
    # Spec 009 A: the Lingxi Memory searches the harness ran before the loop, on
    # a research turn, and the memories they found (the turn's Used list).
    # Kept apart from tool_calls on purpose: tool_calls are folded into the
    # chat log, which consolidation reads, and memories already kept must not
    # be proposed as new facts again.
    read_first: list[LoopEvent] = field(default_factory=list)
    used: list[dict] = field(default_factory=list)
    # The memory the turn read before the loop, as text: what the retrieval
    # gate found plus the research block above. Consolidation drops a fact
    # that only repeats it (and what the model's own memory reads returned).
    recalled: str = ""
    # Spec 011: what the turn did and cost (lingxi/ops/receipt.py), set by
    # Lingxi.respond once the turn is over. None for a bare run_loop call.
    receipt: dict | None = None
    # True when the turn hit max_iterations and the reply came from the one
    # tools-off call after it (guardrail 2), not from a natural end.
    limit_reached: bool = False
    # Images a tool produced this turn (a screenshot, a chart). Gateways send
    # them after the reply; the dashboard shows them under it. Capped so one
    # turn cannot attach a hundred screenshots.
    images: list = field(default_factory=list)
    # Spec 021: the lines a plugin's hooks asked to show the person
    # (systemMessage). The dashboard draws them under the reply.
    notices: list[str] = field(default_factory=list)


MAX_TURN_IMAGES = 3


def _collect_images(result: LoopResult, produced: ToolOutput) -> None:
    """Remember what a tool SHOWED, without letting one turn attach everything."""
    for image in produced.images:
        if len(result.images) >= MAX_TURN_IMAGES:
            return
        if any(existing.data == image.data for existing in result.images):
            continue
        result.images.append(image)


def _tool_result_block(call_id: str, text: str, images: list[Attachment]) -> dict:
    """The tool_result the model reads.

    Anthropic accepts image blocks inside tool_result content, which is how a
    screenshot actually reaches the model. A result with no pictures keeps the
    plain-string shape every provider already understands — so the tools that
    only speak text see no change at all.
    """
    if not images:
        return {"type": "tool_result", "tool_use_id": call_id, "content": text}
    blocks: list[dict] = [{"type": "text", "text": text or "(the tool returned an image)"}]
    blocks += [
        {"type": "image",
         "source": {"type": "base64", "media_type": image.media_type,
                    "data": base64.b64encode(image.data).decode()}}
        for image in images
    ]
    return {"type": "tool_result", "tool_use_id": call_id, "content": blocks}


def _measure_context(system: str, messages: list[dict], tool_schemas: list | None = None,
                     memory_chars: int | None = None, *,
                     model_window: int | None = None,
                     window_source: str | None = None) -> dict:
    """Measure sent context size and coarse char layers honestly (pre-call estimate).
    Preserves the exact `messages` and `chars` formula pinned by timing evals.
    `layers` and `chars` are characters (`unit: chars`), never tokens. `window`
    is filled only from an explicit model registry/provider declaration; an
    unknown model stays None (never a guessed default)."""
    sent_messages = len(messages)
    results_chars = 0
    chat_chars = 0
    msg_total = 0
    for m in messages:
        raw = json.dumps(m, ensure_ascii=False, default=str)
        msg_total += len(raw)
        content = m.get("content") if isinstance(m, dict) else None
        if isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            results_chars += len(raw)
        else:
            chat_chars += len(raw)
    # Memory and skill tails ride at the end of the system prompt, and a
    # research turn may append more memory after build_system. Name all of it
    # as memory, clamped so layers.system never goes negative.
    markers = [i for marker in ("\nRelevant memory:\n", "\nRelevant skill instructions:\n")
               if (i := system.find(marker)) != -1]
    mem_chars = len(system) - min(markers) if markers else 0
    mem_chars = min(len(system), mem_chars + max(0, memory_chars or 0))
    sys_chars = len(system) - mem_chars
    tools_chars = len(json.dumps(tool_schemas, ensure_ascii=False, default=str)) if tool_schemas else 0
    layers = {
        "system": sys_chars,
        "tools": tools_chars,
        "memory": mem_chars,
        "results": results_chars,
        "chat": chat_chars,
    }
    explicit = (isinstance(model_window, int) and not isinstance(model_window, bool)
                and model_window > 0)
    window = model_window if explicit else None
    if window is not None:
        source = window_source if window_source in ("registry", "provider") else "provider"
    else:
        source = None
    return {
        "messages": sent_messages,
        "chars": len(system) + msg_total,
        "layers": layers,
        "accounting": "estimated",
        "unit": "chars",
        "layers_total_chars": sum(layers.values()),
        "window": window,
        "window_source": source,
    }


def _registry_window_for(model: str) -> int | None:
    """The explicit context window: a providers.toml `context_window` row, or a
    value learned from the provider's own catalog / an official price table.
    No declaration means None — provider windows are never guessed here."""
    if not model:
        return None
    try:
        from lingxi.loop.models import REGISTRY
    except Exception:
        return None
    for row in REGISTRY.values():
        window = row.get("context_window") if isinstance(row, dict) else None
        if not (isinstance(window, int) and not isinstance(window, bool) and window > 0):
            continue
        names = {row.get(key) for key in ("model", "small_model", "flagship", "fast")}
        if model in names:
            return window
    try:
        from lingxi.ops.pricing import context_window_for

        learned = context_window_for(model)
        if learned is not None:
            return learned
    except Exception:
        pass
    return None


def _trim_with_diff(trim: Callable[..., None], messages: list[dict],
                    iteration: int | None = None) -> list[dict]:
    """Run `trim(messages)` and report actual cuts, never inventing events.
    Every record names the message body as its target (never all context or
    tokens), its saved char count, and the iteration that trimmed it."""
    records: list[dict] = []
    before = sum(len(json.dumps(m, ensure_ascii=False, default=str)) for m in messages)
    try:
        trim(messages, report=records)
    except TypeError as exc:
        if "report" not in str(exc):
            raise
        trim(messages)
    after = sum(len(json.dumps(m, ensure_ascii=False, default=str)) for m in messages)
    if not records and after < before:
        records.append({"reason": "trim", "before_chars": before, "after_chars": after})
    for record in records:
        record.setdefault("target", "messages")
        if not isinstance(record.get("saved_chars"), int):
            b, a = record.get("before_chars"), record.get("after_chars")
            record["saved_chars"] = max(0, b - a) if isinstance(b, int) and isinstance(a, int) else 0
        if iteration is not None and record.get("iteration") is None:
            record["iteration"] = iteration
    return records


class _ToolScopedObserver:
    """`notify` seen by one running tool: binds its parent call and iteration.

    Tools such as delegate_task emit subagent_start/subagent_end without
    knowing the outer tool_use id. This wrapper stamps every event emitted
    during the call, and exposes the binding as attributes for tools that
    want to name it directly."""

    def __init__(self, notify: Observer, call_id: str, iteration: int) -> None:
        self._notify = notify
        self.parent_call_id = call_id
        self.iteration = iteration

    def __call__(self, kind: str, event: LoopEvent) -> None:
        if isinstance(event, dict):
            event = {**event}
            event.setdefault("parent_call_id", self.parent_call_id)
            event.setdefault("iteration", self.iteration)
        self._notify(kind, event)


def run_loop(
    client: anthropic.Anthropic,
    model: str,
    system: str,
    messages: list[dict],
    tools: ToolRegistry,
    max_iterations: int = 10,
    max_tokens: int = 2048,
    observer: Observer | None = None,
    stream: bool = False,
    trim: Callable[..., None] | None = None,
    before_tool: Callable[[str, dict], tuple[str | None, str]] | None = None,
    memory_chars: int | None = None,
    model_window: int | None = None,
    window_source: str | None = None,
) -> LoopResult:
    """Run one agent turn. `messages` is mutated in place — after the call it
    contains the full working memory of the turn (assistant thoughts, tool
    calls, tool results), which is exactly what gets traced.

    stream=True emits the assistant's text as it's generated (notify("text",
    {"delta": ...})) so a gateway can show it appear token by token — used by
    the dashboard. Falls back to a single call for clients without streaming.

    `trim`, when given, may shorten tool results the model has already read
    before each later call, so one large result is not re-sent on every
    iteration after it. app.py chains reports.shrink_read, which cuts a whole
    earlier research report to its digest, and trim.shrink_seen, which cuts
    any other long result to its opening; None leaves `messages` as they are.

    `before_tool`, when given, is asked before each tool call (spec 021's
    PreToolUse). It returns (a reason to refuse, or None; context to add).
    A refused call does not run, and the model reads the reason as its
    result. The loop does not know where the answer came from.

    `memory_chars` names memory appended to `system` beyond its markers, so
    live context layers can split it out of the system prompt."""
    notify = observer or (lambda kind, ev: None)
    result = LoopResult(reply="")
    cache_epoch = 1
    can_stream = stream and hasattr(client.messages, "stream")
    if model_window is None:
        declared = _registry_window_for(model)
        if declared is not None:
            model_window, window_source = declared, "registry"

    for iteration in range(1, max_iterations + 1):
        result.iterations = iteration
        trim_records: list[dict] = []
        if trim is not None and iteration > 1:
            trim_records = _trim_with_diff(trim, messages, iteration)
            if trim_records:
                cache_epoch += 1

        tool_schemas = tools.schemas()
        ctx = _measure_context(system, messages, tool_schemas, memory_chars=memory_chars,
                               model_window=model_window, window_source=window_source)
        start_ev: dict = {"iteration": iteration, "kind": "loop", "model": model, "context": ctx}
        start_ev["cache_epoch"] = cache_epoch
        if trim_records:
            start_ev["trimmed"] = trim_records
        notify("llm_start", start_ev)
        # ---- reason: one LLM call with the current working memory
        response = None
        llm_started = time.perf_counter()
        llm_first = None
        # The stream attempt and a possible non-stream retry are two attempts
        # of ONE logical decision.  The ledger groups them under this call-id.
        with usage_ledger.cache_epoch_scope(cache_epoch), usage_ledger.model_call("loop"):
            if can_stream:
                try:
                    with client.messages.stream(
                        model=model, system=system, messages=messages,
                        tools=tool_schemas, max_tokens=max_tokens,
                    ) as s:
                        for delta in s.text_stream:
                            if llm_first is None:
                                llm_first = time.perf_counter()
                            notify("text", {"delta": delta})
                        response = s.get_final_message()
                except Exception as exc:
                    # A 4xx is a decision, not a transport fault: the provider
                    # looked at the request and refused it. Retrying without
                    # streaming asks the same question and gets the same answer,
                    # which doubles what a metered tenant spends on being told no.
                    # A malformed response is also definite: retrying it would pay
                    # for the same unusable tool arguments a second time.
                    if (isinstance(exc, ModelProtocolError)
                            or getattr(exc, "_lingxi_output_committed", False)
                            or 400 <= getattr(exc, "status_code", 0) < 500):
                        raise
                    response = None  # any other streaming hiccup → fall back to one call
            if response is None:
                response = client.messages.create(
                    model=model,
                    system=system,
                    messages=messages,
                    tools=tool_schemas,
                    max_tokens=max_tokens,
                )
        llm_done = time.perf_counter()
        llm_ev: dict = {"iteration": iteration, "stop_reason": response.stop_reason,
                        "usage": normalize_usage(getattr(response, "usage", None)),
                        "attempt_id": getattr(response, "_lingxi_attempt_id", None),
                        "duration_ms": int((llm_done - llm_started) * 1000),
                        "ttft_ms": int((llm_first - llm_started) * 1000) if llm_first is not None else None,
                        "context": ctx}
        llm_ev["cache_epoch"] = cache_epoch
        notify("llm", llm_ev)

        # the assistant's turn (text and/or tool requests) joins working memory
        messages.append({"role": "assistant", "content": response.content})

        tool_uses = [b for b in response.content if b.type == "tool_use"]
        truncated = getattr(response, "stop_reason", None) == "max_tokens"
        if truncated and tool_uses:
            raise ModelOutputTruncated(
                "The model reached its output limit while preparing a tool call; "
                "no tool was run. Raise the output token budget or split the task.")

        # ---- guardrail 1: no tool calls → the model is talking to the human
        if not tool_uses:
            result.reply = "".join(b.text for b in response.content if b.type == "text")
            result.reply, leaked = cut_leaked_call(result.reply)
            result.truncated = truncated
            if truncated:
                result.reply = ((result.reply + chr(10) * 2 + _truncated_note())
                                if result.reply.strip() else _empty_truncated_note())
            if leaked:
                result.reply += chr(10) * 2 + LEAK_NOTE
                result.limit_reached = True
            return result

        # ---- act: execute each requested tool; observe: feed results back
        tool_results = []
        for call in tool_uses:
            started = time.perf_counter()
            notify("tool_start", {"tool": call.name, "call_id": call.id, "iteration": iteration})
            deny, extra = before_tool(call.name, call.input) if before_tool else (None, "")
            produced = ToolOutput()
            if deny is not None:
                output = f"A plugin hook stopped this call before it ran: {deny}"
            else:
                produced = tools.execute(
                    call.name, call.input,
                    notify=_ToolScopedObserver(notify, call.id, iteration))
                output = produced.text
                if extra:
                    output = f"{output}\n\n{extra}"
                _collect_images(result, produced)
            # The browser and the trace must not each decide independently
            # whether a tool failed.  The live event carries the same explicit
            # verdict the trace writes; only very old events need a heuristic.
            from lingxi.ops.observability import outcome as tool_outcome

            ok, tool_error = ((False, "denied before execution") if deny is not None
                              else tool_outcome(output))
            event = {"tool": call.name, "args": call.input, "output": output, "call_id": call.id,
                     # spec 012: how long the call took, for the trace
                     "duration_ms": int((time.perf_counter() - started) * 1000),
                     "ok": ok, "status": "ok" if ok else "error"}
            if tool_error:
                event["error"] = tool_error
            if deny is not None:
                event["denied"] = True
            result.tool_calls.append(event)
            notify("tool", event)
            tool_results.append(_tool_result_block(call.id, output, produced.images))
        messages.append({"role": "user", "content": tool_results})

    # ---- guardrail 2: ran out of iterations. Everything gathered so far is
    # in `messages`, so ask once more with tools off for an answer from it,
    # rather than throwing it away. If that call fails, say so the old way.
    result.limit_reached = True
    truncated_flags: list[bool] = []
    result.reply = _final_answer(client, model, system, messages, tools, max_tokens,
                                 notify, trim, max_iterations + 1, memory_chars,
                                 model_window, window_source, cache_epoch,
                                 truncated_flags) or LIMIT_REPLY
    result.truncated = bool(truncated_flags)
    return result


def _final_answer(client, model: str, system: str, messages: list[dict], tools: ToolRegistry,
                  max_tokens: int, notify: Observer, trim, iteration: int,
                  memory_chars: int | None = None, model_window: int | None = None,
                  window_source: str | None = None, cache_epoch: int = 1,
                  truncated_out: list[bool] | None = None) -> str:
    """The one tools-off call after max_iterations: its text, or "" when it
    failed or wrote none. The tool definitions are still sent, because
    Anthropic refuses a history with tool_use blocks and no tools; tool_choice
    "none" is what stops the model calling one."""
    trim_records: list[dict] = []
    if trim is not None:
        trim_records = _trim_with_diff(trim, messages, iteration)
        if trim_records:
            cache_epoch += 1
    final_system = f"{system}\n\n{LIMIT_NOTE}"
    tool_schemas = tools.schemas()
    ctx = _measure_context(final_system, messages, tool_schemas, memory_chars=memory_chars,
                           model_window=model_window, window_source=window_source)
    start_ev: dict = {"iteration": iteration, "kind": "final", "model": model, "context": ctx}
    start_ev["cache_epoch"] = cache_epoch
    if trim_records:
        start_ev["trimmed"] = trim_records
    notify("llm_start", start_ev)
    started = time.perf_counter()
    try:
        with usage_ledger.cache_epoch_scope(cache_epoch), usage_ledger.model_call("final"):
            response = client.messages.create(
                model=model, system=final_system, messages=messages,
                tools=tool_schemas, tool_choice={"type": "none"}, max_tokens=max_tokens)
    except Exception as exc:
        log.warning("the final answer after the iteration limit failed: %s", error_text(exc))
        return ""
    # kind "final", not "loop": the waterfall keeps it in the last loop's row
    # and the receipt counts it apart; final_answer is the flag to look for
    final_ev: dict = {"iteration": iteration, "kind": "final", "final_answer": True,
                      "stop_reason": response.stop_reason,
                      "usage": normalize_usage(getattr(response, "usage", None)),
                      "attempt_id": getattr(response, "_lingxi_attempt_id", None),
                      "duration_ms": int((time.perf_counter() - started) * 1000),
                      "ttft_ms": None,
                      "context": ctx}
    final_ev["cache_epoch"] = cache_epoch
    notify("llm", final_ev)
    text = [b for b in response.content if b.type == "text"]
    if text:
        messages.append({"role": "assistant", "content": text})
    answer, leaked = cut_leaked_call("".join(b.text for b in text))
    if getattr(response, "stop_reason", None) == "max_tokens":
        if truncated_out is not None:
            truncated_out.append(True)
        if answer.strip():
            answer += chr(10) * 2 + _truncated_note()
        else:
            answer = _empty_truncated_note()
    if leaked:
        # This is the path that produced a chat message full of angle brackets:
        # the step limit was reached mid-task, so the model wrote the call it
        # wanted to make instead of answering.
        answer = (answer + chr(10) * 2 + LEAK_NOTE) if answer.strip() else LEAK_NOTE
    return answer
