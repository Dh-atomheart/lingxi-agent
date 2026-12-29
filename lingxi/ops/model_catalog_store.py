"""Per-home observation log of provider model listings.

This is an overlay, not a second source of truth: it keeps what a provider
published at a time, so an offline start or failed list call can still show
known models with an honest age.  A saved listing is never promoted to a
capability guarantee or a price fact; probes and price books stay separate.
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

CATALOG_FILE = "model-catalog.json"
SCHEMA_VERSION = 1
MAX_MODELS = 5000


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def catalog_path(home: Path) -> Path:
    return home / CATALOG_FILE


def load_catalog(home: Path) -> dict:
    try:
        raw = json.loads(catalog_path(home).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"version": SCHEMA_VERSION, "providers": {}}
    if not isinstance(raw, dict):
        return {"version": SCHEMA_VERSION, "providers": {}}
    providers = raw.get("providers")
    if not isinstance(providers, dict):
        return {"version": SCHEMA_VERSION, "providers": {}}
    return {"version": SCHEMA_VERSION, "providers": providers}


def _write_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".lx-catalog-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def save_listing(home: Path, provider: str, endpoint: str, models: list[dict],
                 *, listed: bool = True) -> None:
    if not models or not isinstance(models, list):
        return
    clean = []
    for m in models[:MAX_MODELS]:
        if not isinstance(m, dict) or not isinstance(m.get("id"), str):
            continue
        clean.append({k: v for k, v in m.items() if k != "probe"})
    if not clean:
        return
    store = load_catalog(home)
    store["providers"][provider] = {
        "endpoint": endpoint or "",
        "listed": bool(listed),
        "observed_at": _now(),
        "models": clean,
    }
    try:
        _write_atomic(catalog_path(home), store)
    except OSError:
        pass


def load_listing(home: Path, provider: str, endpoint: str) -> dict | None:
    """Return an observation for this exact provider/endpoint, even if old.

    Age is data, not a hidden expiration: the returned ``observed_at`` lets a
    UI say how old the listing is.  We never reuse a different endpoint's
    model list for a newly configured one.
    """
    entry = load_catalog(home).get("providers", {}).get(provider)
    if not isinstance(entry, dict) or not isinstance(entry.get("models"), list):
        return None
    if str(entry.get("endpoint") or "") != str(endpoint or ""):
        return None
    return entry


def is_old(observed_at: object, *, hours: int = 24) -> bool:
    if not isinstance(observed_at, str) or not observed_at:
        return True
    try:
        at = datetime.fromisoformat(observed_at)
        if at.tzinfo is None:
            at = at.replace(tzinfo=UTC)
        return at < datetime.now(UTC) - timedelta(hours=hours)
    except ValueError:
        return True
