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

import json
import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import anthropic

from lingxi import lang
from lingxi.loop.context_window import FitResult, fit_context
from lingxi.loop.model_budget import BudgetExceeded, ContextWindowExceeded
from lingxi.loop.model_contracts import classify_error
from lingxi.loop.model_plan import ModelPlan, legacy_plan
from lingxi.loop.model_retry import (
    ModelRecoveryFailed,
    caller_owns_retries,
    max_attempts,
    recovery_message,
    retry_delay,
)
from lingxi.loop.tool_results import fit_tool_result
from lingxi.loop.tool_results import tool_result_block as _tool_result_block
from lingxi.loop.usage import normalize_usage
from lingxi.ops import usage_ledger
from lingxi.tools.registry import ToolContext, ToolOutput, ToolRegistry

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
    # Retry and context-recovery decisions made for this turn, including ones
    # that succeeded and are therefore not shown as an error.
    recoveries: list[dict] = field(default_factory=list)
    # Module 6: which immutable Side Chat parent turns actually entered the
    # model prompt. Kept on the result so the dashboard can show the evidence.
    side_context: dict | None = None


MAX_TURN_IMAGES = 3


def _collect_images(result: LoopResult, produced: ToolOutput) -> None:
    """Remember what a tool SHOWED, without letting one turn attach everything."""
    for image in produced.images:
        if len(result.images) >= MAX_TURN_IMAGES:
            return
        if any(existing.data == image.data for existing in result.images):
            continue
        result.images.append(image)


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


@dataclass
class _AttemptState:
    """One logical model decision's shared, finite dispatch budget."""

    limit: int
    cancel: threading.Event | None = None
    attempts: int = 0
    waited: float = 0.0
    stream_possible: bool = True
    text_committed: bool = False
    first_token_at: float | None = None
    last_error: BaseException | None = None
    events: list[dict] = field(default_factory=list)


@dataclass
class _ProjectionState:
    """The accepted model view across iterations of one turn."""

    messages: list[dict] | None = None
    base_index: int = 0
    consumed: int = 0


class _AttemptFailure(Exception):
    def __init__(self, error: BaseException, committed: bool, *,
                 from_stream: bool = False, preflight: bool = False) -> None:
        super().__init__(str(error))
        self.error = error
        self.committed = committed
        self.from_stream = from_stream
        self.preflight = preflight


def _wait_between_attempts(state: _AttemptState, seconds: float) -> None:
    if seconds <= 0:
        return
    if state.cancel is not None:
        if state.cancel.wait(seconds):
            error = InterruptedError("The model call was cancelled while waiting to retry.")
            error.user_message = "The model call was cancelled."  # type: ignore[attr-defined]
            raise error
    else:
        time.sleep(seconds)
    state.waited += seconds


def _raise_if_cancelled(cancel: threading.Event | None) -> None:
    if cancel is not None and cancel.is_set():
        error = InterruptedError("The turn was cancelled before the next step.")
        error.user_message = "The turn was cancelled."  # type: ignore[attr-defined]
        raise error


def _dispatch_once(client, request: dict, notify: Observer,
                   state: _AttemptState):
    """Make exactly one provider request; no retry happens below this line."""
    if state.stream_possible and hasattr(client.messages, "stream"):
        state.attempts += 1
        saw_text = False
        try:
            with client.messages.stream(**request) as stream:
                for delta in stream.text_stream:
                    _raise_if_cancelled(state.cancel)
                    saw_text = True
                    if state.first_token_at is None:
                        state.first_token_at = time.perf_counter()
                    notify("text", {"delta": delta})
                return stream.get_final_message()
        except BudgetExceeded as exc:
            state.attempts -= 1
            state.last_error = exc
            raise _AttemptFailure(exc, False, preflight=True)
        except Exception as exc:
            committed = bool(saw_text or getattr(exc, "_lingxi_output_committed", False))
            state.text_committed = state.text_committed or committed
            # With no non-stream method to fall back to, retry streaming itself.
            state.stream_possible = not hasattr(client.messages, "create")
            state.last_error = exc
            raise _AttemptFailure(exc, committed, from_stream=True)
    state.attempts += 1
    try:
        return client.messages.create(**request)
    except BudgetExceeded as exc:
        state.attempts -= 1
        state.last_error = exc
        raise _AttemptFailure(exc, False, preflight=True)
    except Exception as exc:
        state.last_error = exc
        raise _AttemptFailure(exc, False)


def _context_window_error(plan: ModelPlan, estimate: int, attempts: int) -> str:
    window = (f" The declared window is {plan.window_tokens:,} tokens."
              if isinstance(plan.window_tokens, int) else "")
    return (f"Could not make this request fit after {attempts} model attempt(s); "
            f"the prompt still estimates {estimate:,} tokens.{window} Shorten "
            "the current message or attachments, or choose a model with a larger "
            "context window.")


def _request_model(client, *, model: str, system: str, messages: list[dict],
                   tools_schemas: list[dict], plan: ModelPlan, max_tokens: int,
                   notify: Observer, state: _AttemptState, iteration: int,
                   kind: str, trim, current_start: int, memory_chars: int | None,
                   model_window: int | None, window_source: str | None,
                   cache_epoch: int, tool_choice: dict | None = None,
                   projection: _ProjectionState | None = None
                   ) -> tuple[Any, FitResult, dict, int, _ProjectionState]:
    """Project, dispatch and recover one logical model decision.

    A changed context and a transport retry consume the same attempt budget.
    The loop owns the policy; ManagedClient is told not to retry underneath it.
    """
    budget_override: int | None = None
    previous_estimate: int | None = None
    repairs = 0
    if (projection is not None and projection.messages is not None
            and 0 <= projection.base_index <= projection.consumed <= len(messages)
            and len(projection.messages) == projection.consumed - projection.base_index):
        source = [*projection.messages, *messages[projection.consumed:]]
        source_base = projection.base_index
    else:
        source = list(messages)
        source_base = 0
    consumed = len(messages)
    with caller_owns_retries(), usage_ledger.model_call(kind):
        while True:
            _raise_if_cancelled(state.cancel)
            fit = fit_context(
                source, system, tools_schemas, plan,
                current_start=max(0, current_start - source_base),
                iteration=iteration, trim=trim,
                budget_tokens=budget_override)
            source_base += len(source) - len(fit.messages)
            source = fit.messages
            if fit.changed:
                cache_epoch += 1
            if previous_estimate is not None and fit.estimate_after >= previous_estimate:
                raise ContextWindowExceeded(_context_window_error(
                    plan, fit.estimate_after, state.attempts))
            ctx = _measure_context(
                system, fit.messages, tools_schemas, memory_chars=memory_chars,
                model_window=model_window, window_source=window_source)
            ctx["estimated_tokens"] = fit.estimate_after
            ctx["input_budget_tokens"] = fit.budget_tokens
            ctx["model_plan"] = plan.to_trace()
            start_ev: dict = {
                "iteration": iteration, "kind": kind, "model": model,
                "context": ctx, "cache_epoch": cache_epoch,
            }
            if fit.actions:
                start_ev["trimmed"] = fit.actions
            if repairs:
                start_ev["recovery"] = repairs
            notify("llm_start", start_ev)
            request = {
                "model": model, "system": system, "messages": fit.messages,
                "tools": tools_schemas, "max_tokens": max_tokens,
            }
            if tool_choice is not None:
                request["tool_choice"] = tool_choice

            repair = False
            with usage_ledger.cache_epoch_scope(cache_epoch):
                while True:
                    _raise_if_cancelled(state.cancel)
                    try:
                        response = _dispatch_once(client, request, notify, state)
                    except _AttemptFailure as failure:
                        exc = failure.error
                        if state.cancel is not None and state.cancel.is_set():
                            _raise_if_cancelled(state.cancel)
                        if failure.preflight:
                            raise exc
                        info = classify_error(exc)
                        if info.kind == "context_length" and not failure.committed:
                            if state.attempts >= state.limit or repairs >= 2:
                                raise ContextWindowExceeded(_context_window_error(
                                    plan, fit.estimate_after, state.attempts)) from exc
                            target = max(1, int(fit.estimate_after * 0.75))
                            previous_estimate = fit.estimate_after
                            budget_override = min(target, fit.budget_tokens or target)
                            repairs += 1
                            repair = True
                            event = {
                                "iteration": iteration, "attempt": state.attempts,
                                "kind": info.kind, "action": "rebuild_context",
                                "estimated_tokens": fit.estimate_after,
                                "target_tokens": budget_override,
                            }
                            state.events.append(event)
                            notify("llm_retry", event)
                            break
                        if info.retryable and not failure.committed:
                            if state.attempts >= state.limit:
                                message = recovery_message(
                                    info.kind, attempts=state.attempts, waited=state.waited)
                                raise ModelRecoveryFailed(
                                    message, attempts=state.attempts,
                                    waited=state.waited, kind=info.kind) from exc
                            decision = retry_delay(exc, state.attempts)
                            if decision.wait is None:
                                message = recovery_message(
                                    "retry_after_too_long", attempts=state.attempts,
                                    waited=state.waited,
                                    server_seconds=decision.server_seconds)
                                raise ModelRecoveryFailed(
                                    message, attempts=state.attempts,
                                    waited=state.waited,
                                    kind="retry_after_too_long") from exc
                            event = {
                                "iteration": iteration, "attempt": state.attempts,
                                "kind": info.kind, "action": "retry", "wait_s": decision.wait,
                                "wait_source": decision.source,
                                "http_status": info.status,
                            }
                            state.events.append(event)
                            notify("llm_retry", event)
                            _wait_between_attempts(state, decision.wait)
                            continue
                        if (failure.from_stream and not failure.committed
                                and info.kind == "unknown"
                                and hasattr(client.messages, "create")
                                and state.attempts < state.limit):
                            # Some streaming transports fail opaquely before a
                            # byte.  The historical safe fallback was one
                            # non-stream request; keep it under the same budget.
                            event = {
                                "iteration": iteration, "attempt": state.attempts,
                                "kind": "stream_fallback", "action": "fallback",
                                "wait_s": 0.0, "http_status": info.status,
                            }
                            state.events.append(event)
                            notify("llm_retry", event)
                            continue
                        raise exc
                    else:
                        accepted = _ProjectionState(
                            messages=fit.messages, base_index=source_base,
                            consumed=consumed)
                        return response, fit, ctx, cache_epoch, accepted
            if repair:
                continue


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
    cancel: threading.Event | None = None,
    turn_id: str = "",
    model_plan: ModelPlan | None = None,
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
    begin_turn = getattr(tools, "begin_turn", None)
    if callable(begin_turn):
        begin_turn()
    if model_plan is not None:
        max_tokens = model_plan.effective_max_tokens
        if model_window is None:
            model_window = model_plan.window_tokens
            window_source = model_plan.window_source
    else:
        model_plan = legacy_plan("", model)
    protected_start = max(0, len(messages) - 1)
    if model_window is None:
        declared = _registry_window_for(model)
        if declared is not None:
            model_window, window_source = declared, "registry"
    projection: _ProjectionState | None = None

    for iteration in range(1, max_iterations + 1):
        _raise_if_cancelled(cancel)
        result.iterations = iteration
        snapshot = tools.snapshot()
        tool_schemas = tools.schemas(snapshot)
        # ---- reason: one LLM call with the current working memory
        llm_started = time.perf_counter()
        state = _AttemptState(
            limit=max_attempts(), cancel=cancel,
            stream_possible=bool(stream) and hasattr(client.messages, "stream"))
        response, _fit, ctx, cache_epoch, projection = _request_model(
            client, model=model, system=system, messages=messages,
            tools_schemas=tool_schemas, plan=model_plan, max_tokens=max_tokens,
            notify=notify, state=state, iteration=iteration, kind="loop",
            trim=trim, current_start=protected_start, memory_chars=memory_chars,
            model_window=model_window, window_source=window_source,
            cache_epoch=cache_epoch, projection=projection)
        result.recoveries.extend(state.events)
        llm_done = time.perf_counter()
        llm_ev: dict = {"iteration": iteration, "stop_reason": response.stop_reason,
                        "usage": normalize_usage(getattr(response, "usage", None)),
                        "attempt_id": getattr(response, "_lingxi_attempt_id", None),
                        "duration_ms": int((llm_done - llm_started) * 1000),
                        "ttft_ms": (int((state.first_token_at - llm_started) * 1000)
                                    if state.first_token_at is not None else None),
                        "context": ctx, "attempts": state.attempts,
                        "recoveries": state.events}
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
            if cancel is not None and cancel.is_set():
                # Do not start this tool or ask any hook to run it.  A paired
                # result still belongs here so the saved transcript remains
                # protocol-valid for a later turn.
                text = f"Tool '{call.name}' was cancelled before it ran."
                event = {
                    "tool": call.name, "args": call.input, "output": text,
                    "call_id": call.id,
                    "duration_ms": int((time.perf_counter() - started) * 1000),
                    "ok": False, "status": "error", "error": text,
                    "error_code": "cancelled", "cancelled": True,
                }
                result.tool_calls.append(event)
                notify("tool", event)
                tool_results.append(_tool_result_block(
                    call.id, text, [], is_error=True,
                    image_policy=model_plan.image_policy,
                    supported_image_types=model_plan.supported_image_types))
                continue
            notify("tool_start", {"tool": call.name, "call_id": call.id, "iteration": iteration})
            deny, extra = before_tool(call.name, call.input) if before_tool else (None, "")
            # The verdict is decided from the tool's own output and explicit
            # ToolOutput verdict — never from plugin context appended after it.
            from lingxi.ops.observability import verdict as tool_verdict

            if deny is not None:
                produced = ToolOutput(
                    text=f"A plugin hook stopped this call before it ran: {deny}",
                    ok=False, error="denied before execution", error_code="denied")
                output = produced.text
            else:
                call_ctx = ToolContext(
                    call_id=call.id,
                    session_id=getattr(tools, "session_id", ""),
                    turn_id=turn_id,
                    iteration=iteration,
                    home=getattr(tools, "home", None),
                    notify=_ToolScopedObserver(notify, call.id, iteration),
                    cancel=cancel,
                    activate=getattr(tools, "activate", None),
                )
                produced = tools.execute(
                    call.name, call.input,
                    context=call_ctx, snapshot=snapshot)
                output = produced.text
                if extra:
                    output = f"{output}\n\n{extra}"
            # The browser and the trace must not each decide independently
            # whether a tool failed. The live event carries the tool's own
            # explicit verdict; only legacy string-only tools without one use
            # the first-line heuristic (`observability.outcome`).
            ok, tool_error = tool_verdict(produced.text, produced.ok, produced.error)
            event = {"tool": call.name, "args": call.input, "output": output, "call_id": call.id,
                     # spec 012: how long the call took, for the trace
                     "duration_ms": int((time.perf_counter() - started) * 1000),
                     "ok": ok, "status": "ok" if ok else "error"}
            if tool_error:
                event["error"] = tool_error
            canonical = tools.get(call.name)
            if canonical is not None and canonical.name != call.name:
                event["canonical"] = canonical.name
            if produced.error_code:
                event["error_code"] = produced.error_code
            if produced.retryable:
                event["retryable"] = True
            if produced.outcome_unknown:
                event["outcome_unknown"] = True
            if deny is not None:
                event["denied"] = True
            if ok:
                _collect_images(result, produced)
            tool = tools.get(call.name)
            tool_limit = getattr(tool, "max_result_chars", None) if tool is not None else None
            budget_limit = model_plan.tool_result_chars
            if isinstance(tool_limit, int) and tool_limit > 0:
                budget_limit = min(budget_limit, tool_limit)
            shown_output, output_file, output_chars = fit_tool_result(
                ToolOutput(text=output), home=getattr(tools, "home", None),
                turn_id=turn_id, call_id=call.id,
                limit=budget_limit)
            event["output"] = shown_output
            if output_file:
                event["output_file"] = output_file
                event["output_chars"] = output_chars
            result.tool_calls.append(event)
            notify("tool", event)
            tool_results.append(_tool_result_block(
                call.id, shown_output, produced.images, is_error=not ok,
                image_policy=model_plan.image_policy,
                supported_image_types=model_plan.supported_image_types))
        messages.append({"role": "user", "content": tool_results})

    # ---- guardrail 2: ran out of iterations. Everything gathered so far is
    # in `messages`, so ask once more with tools off for an answer from it,
    # rather than throwing it away. If that call fails, say so the old way.
    result.limit_reached = True
    truncated_flags: list[bool] = []
    result.reply = _final_answer(client, model, system, messages, tools, max_tokens,
                                 notify, trim, max_iterations + 1, memory_chars,
                                 model_window, window_source, cache_epoch,
                                 truncated_flags, model_plan=model_plan,
                                 current_start=protected_start,
                                 recoveries_out=result.recoveries,
                                 projection=projection, cancel=cancel) or LIMIT_REPLY
    result.truncated = bool(truncated_flags)
    return result


def _final_answer(client, model: str, system: str, messages: list[dict], tools: ToolRegistry,
                  max_tokens: int, notify: Observer, trim, iteration: int,
                  memory_chars: int | None = None, model_window: int | None = None,
                  window_source: str | None = None, cache_epoch: int = 1,
                  truncated_out: list[bool] | None = None, *,
                  model_plan: ModelPlan | None = None, current_start: int = 0,
                  recoveries_out: list[dict] | None = None,
                  projection: _ProjectionState | None = None,
                  cancel: threading.Event | None = None) -> str:
    """The one tools-off call after max_iterations: its text, or "" when it
    failed or wrote none. The tool definitions are still sent, because
    Anthropic refuses a history with tool_use blocks and no tools; tool_choice
    "none" is what stops the model calling one."""
    final_system = f"{system}\n\n{LIMIT_NOTE}"
    tool_schemas = tools.schemas()
    plan = model_plan or legacy_plan("", model)
    started = time.perf_counter()
    state = _AttemptState(limit=max_attempts(), cancel=cancel, stream_possible=False)
    try:
        response, _fit, ctx, cache_epoch, _projection = _request_model(
            client, model=model, system=final_system, messages=messages,
            tools_schemas=tool_schemas, plan=plan, max_tokens=max_tokens,
            notify=notify, state=state, iteration=iteration, kind="final",
            trim=trim, current_start=current_start, memory_chars=memory_chars,
            model_window=model_window, window_source=window_source,
            cache_epoch=cache_epoch, tool_choice={"type": "none"},
            projection=projection)
    except (BudgetExceeded, InterruptedError):
        raise
    except (ModelRecoveryFailed, ContextWindowExceeded) as exc:
        # The earlier iterations already did real work. A failed summary call
        # at the limit must not throw that away; return the explicit limit
        # reply so the caller can persist the collected tool record.
        log.warning("the final answer after the iteration limit failed: %s", error_text(exc))
        return ""
    except Exception as exc:
        log.warning("the final answer after the iteration limit failed: %s", error_text(exc))
        return ""
    if recoveries_out is not None:
        recoveries_out.extend(state.events)
    # kind "final", not "loop": the waterfall keeps it in the last loop's row
    # and the receipt counts it apart; final_answer is the flag to look for
    final_ev: dict = {"iteration": iteration, "kind": "final", "final_answer": True,
                      "stop_reason": response.stop_reason,
                      "usage": normalize_usage(getattr(response, "usage", None)),
                      "attempt_id": getattr(response, "_lingxi_attempt_id", None),
                      "duration_ms": int((time.perf_counter() - started) * 1000),
                      "ttft_ms": None,
                      "context": ctx, "attempts": state.attempts,
                      "recoveries": state.events}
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
