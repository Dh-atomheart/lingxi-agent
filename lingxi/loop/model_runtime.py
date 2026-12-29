"""The managed boundary around provider SDKs.

Feature code may continue to use the small Anthropic-shaped client API, but
the object returned by ``get_client`` is this wrapper.  No SDK retry sleeps
behind the caller's back: one invocation of ``messages.create`` or one stream
is one recorded attempt.  A stream that fails after text was shown is
recorded as such and is never silently opened again here.
"""

from __future__ import annotations

import os
import random
import time
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

from lingxi.loop.model_budget import check_before_request, check_context_window
from lingxi.loop.model_contracts import classify_error, response_identity
from lingxi.loop.prompt_cache import apply_request_hints
from lingxi.loop.usage import normalize_usage
from lingxi.ops import usage_ledger

MAX_RETRY_WAIT = 60.0


def _retry_after(exc: BaseException) -> float | None:
    """The server's requested delay in seconds, if it supplied one."""
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    raw = headers.get("retry-after") or headers.get("Retry-After")
    if raw is None:
        return None
    text = str(raw).strip()
    try:
        return max(0.0, float(text))
    except ValueError:
        try:
            at = parsedate_to_datetime(text)
            if at.tzinfo is None:
                at = at.replace(tzinfo=UTC)
            return max(0.0, (at - datetime.now(UTC)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def _max_attempts() -> int:
    try:
        return max(1, int(os.getenv("LINGXI_LLM_MAX_ATTEMPTS", "2")))
    except ValueError:
        return 2


class ManagedResponse:
    """Delegate to the provider response and carry the attempt it came from."""

    def __init__(self, response: Any, attempt_id: str) -> None:
        self._lingxi_response = response
        self._lingxi_attempt_id = attempt_id

    def __getattr__(self, name: str) -> Any:
        return getattr(self._lingxi_response, name)

    def __repr__(self) -> str:
        return f"ManagedResponse({self._lingxi_response!r})"


def _reported_usage(response: Any) -> dict | None:
    raw = getattr(response, "usage", None)
    if raw is None:
        return None
    if getattr(raw, "_lingxi_usage_known", True) is False:
        return None
    usage = normalize_usage(raw)
    # A provider can report all zeros for an actually empty response.  Keep
    # that as a reported zero; an absent usage object is handled above.
    return usage


class ManagedClient:
    """Provider-neutral wrapper used by every caller of ``get_client``."""

    def __init__(self, inner: Any, *, home, provider: str, model: str, endpoint: str,
                 credential_ref: str, wire: str) -> None:
        self._inner = inner
        self._lingxi_home = home
        self._lingxi_provider = provider
        self._lingxi_model = model
        self._lingxi_endpoint = endpoint or ""
        self._lingxi_credential_ref = credential_ref
        self._lingxi_wire = wire
        self.messages = _ManagedMessages(self)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def __setattr__(self, name: str, value: Any) -> None:
        # The hosted metering wrapper uses ``client.turn_id = ...`` to put the
        # per-call id on its outbound headers.  Keep that assignment reaching
        # the wrapped client while our own metadata stays here.
        if name == "turn_id" and "_inner" in self.__dict__:
            setattr(self._inner, name, value)
            return
        object.__setattr__(self, name, value)

    def _begin(self, streamed: bool) -> tuple[dict, float]:
        started = usage_ledger.begin_attempt(
            self._lingxi_home,
            provider=self._lingxi_provider,
            model=self._lingxi_model,
            endpoint=self._lingxi_endpoint,
            credential_ref=self._lingxi_credential_ref,
            wire=self._lingxi_wire,
            streamed=streamed,
        )
        return started, time.perf_counter()

    def _finish(self, started: dict, began: float, **fields) -> None:
        usage_ledger.finish_attempt(
            self._lingxi_home, started,
            duration_ms=int((time.perf_counter() - began) * 1000), **fields)


class _ManagedMessages:
    def __init__(self, owner: ManagedClient) -> None:
        self._owner = owner

    def create(self, **kwargs):
        owner = self._owner
        attempts = _max_attempts()
        with usage_ledger.model_call("model") as call:
            while True:
                request = apply_request_hints(kwargs, owner._lingxi_provider)
                check_context_window(provider=owner._lingxi_provider,
                                     model=owner._lingxi_model, request=request)
                check_before_request(owner._lingxi_home, provider=owner._lingxi_provider,
                                     model=owner._lingxi_model, request=request)
                started, began = owner._begin(False)
                try:
                    response = owner._inner.messages.create(**request)
                except BaseException as exc:
                    info = classify_error(exc)
                    owner._finish(started, began, status="error", error_kind=info.kind,
                                  http_status=info.status)
                    if not info.retryable or call.attempts >= attempts:
                        raise
                    wait = _retry_after(exc)
                    if wait is None:
                        wait = min(MAX_RETRY_WAIT, 0.5 * (2 ** max(0, call.attempts - 1)))
                        wait *= random.uniform(0.8, 1.0)
                    if wait > MAX_RETRY_WAIT:
                        raise
                    time.sleep(wait)
                    continue
                response_id, response_model = response_identity(response)
                owner._finish(
                    started, began, status="success",
                    usage=_reported_usage(response),
                    response_model=response_model,
                    response_id=response_id,
                    stop_reason=getattr(response, "stop_reason", None),
                )
                return ManagedResponse(response, started["attempt_id"])

    def stream(self, **kwargs):
        return _ManagedStream(self._owner, kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._owner._inner.messages, name)


class _ManagedStream:
    """Mirror the SDK context-manager protocol while closing the attempt."""

    def __init__(self, owner: ManagedClient, kwargs: dict) -> None:
        self._owner = owner
        self._kwargs = kwargs
        self._inner = None
        self._started: dict | None = None
        self._began = 0.0
        self._finished = False
        self._saw_delta = False
        self._first_token_ms: int | None = None

    def __enter__(self):
        owner = self._owner
        # A caller normally opens the stream inside ``run_loop``'s model_call
        # context.  Standalone callers still get one logical call of their own.
        self._call_scope = usage_ledger.model_call("model")
        self._call_scope.__enter__()
        try:
            self._request = apply_request_hints(self._kwargs, owner._lingxi_provider)
            check_context_window(provider=owner._lingxi_provider,
                                 model=owner._lingxi_model, request=self._request)
            check_before_request(owner._lingxi_home, provider=owner._lingxi_provider,
                                 model=owner._lingxi_model, request=self._request)
            self._started, self._began = owner._begin(True)
            self._inner = owner._inner.messages.stream(**self._request)
            self._inner.__enter__()
        except BaseException as exc:
            self._finish_error(exc)
            self._call_scope.__exit__(None, None, None)
            raise
        return self

    def _finish_error(self, exc: BaseException) -> None:
        if self._finished or self._started is None:
            return
        info = classify_error(exc)
        self._owner._finish(
            self._started, self._began, status="cancelled" if info.kind == "cancelled"
            else "error", error_kind=info.kind, http_status=info.status,
            output_committed=self._saw_delta, first_token_ms=self._first_token_ms)
        self._finished = True

    @property
    def text_stream(self):
        try:
            for delta in self._inner.text_stream:
                if self._first_token_ms is None:
                    self._first_token_ms = int((time.perf_counter() - self._began) * 1000)
                self._saw_delta = True
                yield delta
        except BaseException as exc:
            # run_loop must be able to tell a harmless pre-output failure from
            # one whose text is already on the user's screen.
            try:
                exc._lingxi_output_committed = self._saw_delta
            except (AttributeError, TypeError):
                pass
            self._finish_error(exc)
            raise

    def get_final_message(self):
        try:
            response = self._inner.get_final_message()
        except BaseException as exc:
            self._finish_error(exc)
            raise
        if not self._finished:
            response_id, response_model = response_identity(response)
            self._owner._finish(
                self._started, self._began, status="success",
                usage=_reported_usage(response), response_model=response_model,
                response_id=response_id,
                stop_reason=getattr(response, "stop_reason", None),
                output_committed=self._saw_delta, first_token_ms=self._first_token_ms)
            self._finished = True
        return ManagedResponse(response, self._started["attempt_id"])

    def __exit__(self, exc_type, exc, tb):
        try:
            result = self._inner.__exit__(exc_type, exc, tb) if self._inner is not None else False
        finally:
            if not self._finished and self._started is not None:
                if exc is not None:
                    self._finish_error(exc)
                else:
                    self._owner._finish(
                        self._started, self._began,
                        status="aborted" if self._saw_delta else "cancelled",
                        output_committed=self._saw_delta,
                        first_token_ms=self._first_token_ms)
                    self._finished = True
            self._call_scope.__exit__(None, None, None)
        return result

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)
