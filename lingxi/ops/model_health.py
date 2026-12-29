"""Manual model compatibility probes and their tiny, secret-free history.

Opening a page or saving settings never reaches a model. The explicit Test
button calls ``handle_probe``, which makes one small real request and records
the result in ``<home>/model-health.json``. The record is history (timestamped),
not a promise that the model will keep working.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

log = logging.getLogger(__name__)

PROBE_TIMEOUT = 30.0
PROBE_MAX_TOKENS = 512  # reasoning models may think before their tiny tool call
PROBE_VALID_DAYS = 7
MAX_ERROR_CHARS = 400
_store_lock = threading.RLock()
_probe_lock = threading.Lock()
_in_flight: set[tuple[str, str]] = set()
PROBE_TOOL = {
    "name": "lingxi_probe",
    "description": "Connectivity probe. Reply by calling this tool with {\"ok\": true}.",
    "input_schema": {
        "type": "object",
        "properties": {"ok": {"type": "boolean"}},
        "required": ["ok"],
    },
}


class ProbeBusy(RuntimeError):
    """The same provider/model probe is already in flight."""


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def health_path() -> Path:
    from lingxi.config import load_settings

    return load_settings().home / "model-health.json"


def _empty() -> dict:
    return {"version": 1, "models": {}}


def _valid_record(value) -> bool:
    return (isinstance(value, dict) and isinstance(value.get("ok"), bool)
            and isinstance(value.get("checked_at"), str))


def _clean_record(raw: dict) -> dict:
    out = {
        "ok": bool(raw.get("ok")),
        "checked_at": str(raw.get("checked_at") or ""),
        "duration_ms": raw.get("duration_ms") if isinstance(raw.get("duration_ms"), int) else None,
        "error": str(raw.get("error") or "")[:MAX_ERROR_CHARS],
        "http_status": raw.get("http_status") if isinstance(raw.get("http_status"), int) else None,
    }
    for key in ("tools_verified", "stream_verified"):
        if isinstance(raw.get(key), bool):
            out[key] = raw[key]
    for key in ("endpoint", "response_model", "expires_at"):
        if isinstance(raw.get(key), str) and raw[key]:
            out[key] = raw[key][:300]
    return out


def _fresh(record: dict) -> dict:
    """A timestamp is evidence with an age; never present it as a guarantee."""
    out = dict(record)
    expires = out.get("expires_at")
    if isinstance(expires, str) and expires:
        try:
            at = datetime.fromisoformat(expires.replace("Z", "+00:00"))
            if at.tzinfo is None:
                at = at.replace(tzinfo=UTC)
            out["valid"] = at > datetime.now(UTC)
        except ValueError:
            out["valid"] = False
    return out


def load_health() -> dict:
    """Read the store; missing or corrupt history means 'nothing tested yet'."""
    path = health_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return _empty()
    except (OSError, ValueError):
        return _empty()
    if not isinstance(raw, dict) or not isinstance(raw.get("models"), dict):
        return _empty()
    models: dict = {}
    for provider, entries in raw["models"].items():
        if not isinstance(provider, str) or not isinstance(entries, dict):
            continue
        clean = {str(model): _clean_record(record)
                 for model, record in entries.items()
                 if isinstance(model, str) and _valid_record(record)}
        if clean:
            models[provider] = clean
    return {"version": 1, "models": models}


def get_record(provider: str, model: str) -> dict | None:
    with _store_lock:
        record = load_health()["models"].get(provider, {}).get(model)
        return _fresh(record) if record is not None else None


def provider_records(provider: str) -> dict[str, dict]:
    with _store_lock:
        return {model: _fresh(record)
                for model, record in load_health()["models"].get(provider, {}).items()}


def attach_probes(provider: str, models: list[dict]) -> list[dict]:
    """Return copies with the latest probe attached; never mutate a cache entry."""
    records = provider_records(provider)
    return [{**entry, "probe": records.get(str(entry.get("id")))} for entry in models]


def _write_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".lx-health-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=1)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def record_probe(provider: str, model: str, record: dict) -> dict:
    entry = _clean_record(record)
    with _store_lock:
        store = load_health()
        store["models"].setdefault(provider, {})[model] = entry
        _write_atomic(health_path(), store)
    return _fresh(entry)


def _redact(text: str) -> str:
    from lingxi.ops.redaction import redact

    return " ".join(redact(text).split())[:MAX_ERROR_CHARS]


def _error_summary(exc: BaseException) -> str:
    from lingxi.loop.agent import error_text

    if isinstance(exc, SystemExit):
        return _redact(str(exc) or type(exc).__name__)
    return _redact(error_text(exc))


def _status_of(exc: BaseException) -> int | None:
    code = getattr(exc, "status_code", None)
    return code if isinstance(code, int) and not isinstance(code, bool) else None


def probe_model(provider: str, model: str) -> dict:
    """Make one minimal real call with a tool declaration and record the result."""
    from lingxi.config import Settings, load_settings
    from lingxi.loop.models import get_client

    key = (provider, model)
    with _probe_lock:
        if key in _in_flight:
            raise ProbeBusy(f"a test is already running for {provider}:{model}")
        _in_flight.add(key)
    started = time.perf_counter()
    ok, error, http_status = False, "", None
    tools_verified = False
    endpoint = ""
    response_model = ""
    try:
        try:
            current = load_settings()
            settings = Settings(
                home=current.home, provider=provider, model=model, small_model=model,
                api_key="",
                base_url=(current.base_url if current.provider == provider else None),
            )
            client = get_client(settings, timeout=PROBE_TIMEOUT)
            from lingxi.ops import usage_ledger

            with usage_ledger.model_call("probe"):
                response = client.messages.create(
                    model=model,
                    system=("You are a model compatibility probe. Call the "
                            "lingxi_probe tool with {\"ok\": true}; do not answer in prose."),
                    messages=[{"role": "user",
                               "content": "Call lingxi_probe with {\"ok\": true}."}],
                    tools=[PROBE_TOOL],
                    max_tokens=PROBE_MAX_TOKENS,
                )
            if not getattr(response, "content", None):
                raise RuntimeError("the model returned no content blocks")
            blocks = getattr(response, "content", []) or []
            tools_verified = any(
                (b.get("type") if isinstance(b, dict) else getattr(b, "type", "")) == "tool_use"
                for b in blocks)
            ok = True
            endpoint = getattr(client, "_lingxi_endpoint", "") or ""
            response_model = str(getattr(response, "model", "") or "")[:200]
        except (Exception, SystemExit) as exc:
            error = _error_summary(exc)
            http_status = _status_of(exc)
        record = {
            "ok": ok,
            "checked_at": _now_iso(),
            "duration_ms": max(0, int((time.perf_counter() - started) * 1000)),
            "error": error,
            "http_status": http_status,
            "tools_verified": tools_verified,
            "stream_verified": False,
            "endpoint": endpoint,
            "response_model": response_model,
            "expires_at": (datetime.now(UTC) + timedelta(days=PROBE_VALID_DAYS)).isoformat(
                timespec="seconds").replace("+00:00", "Z"),
        }
        try:
            return record_probe(provider, model, record)
        except OSError:
            log.warning("the model test result could not be saved")
            return _clean_record(record)
    finally:
        with _probe_lock:
            _in_flight.discard(key)


def handle_probe(payload) -> tuple[int, dict]:
    """HTTP mapping for POST /api/models/test: validation + one probe."""
    if not isinstance(payload, dict):
        return 400, {"ok": False, "error": "bad_request",
                     "message": "Expected a JSON object body"}
    provider, model = payload.get("provider"), payload.get("model")
    from lingxi.loop.models import PROVIDERS
    if not isinstance(provider, str) or provider not in PROVIDERS:
        return 400, {"ok": False, "error": "bad_request", "message": "Unknown provider"}
    if (not isinstance(model, str) or not model.strip() or len(model) > 256
            or any(ord(ch) < 32 for ch in model)):
        return 400, {"ok": False, "error": "bad_request",
                     "message": "model must be a non-empty model id"}
    model = model.strip()
    from lingxi.ops import catalog
    blocked = catalog.capability_for(provider, model, fetch=False).block_reason("main")
    if blocked:
        return 400, {"ok": False, "error": "model_unavailable", "message": blocked}
    try:
        record = probe_model(provider, model)
    except ProbeBusy as exc:
        return 409, {"ok": False, "error": "probe_in_progress", "message": str(exc)}
    out = {"ok": record["ok"], "provider": provider, "model": model, "probe": record}
    if not record["ok"]:
        out["error"] = record.get("error") or "model test failed"
    return 200, out
