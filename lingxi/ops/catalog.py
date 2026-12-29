"""The model catalog — what you can actually run, and the shortlist you curated.

Two related jobs, both feeding the settings model picker:

1. **What exists.** `list_models()` asks a provider what it can serve. There is
   no single way to ask: some endpoints publish an explicit catalog URL (kimi
   chats on the Anthropic wire but lists on its OpenAI-compatible one), most
   OpenAI-compatible endpoints answer `GET {base_url}/models`, and some — the
   Anthropic wire among them — have no listing at all, so we fall back to that
   provider's own known defaults. Cached 5 minutes; failures are cached ~1
   minute WITH the reason, so an unreachable catalog can't stall the
   dashboard's 5-second poll and still tells you why.

2. **What you chose.** `.lingxi-agent/models.json` holds an ordered `provider:model`
   shortlist. The chat switcher shows exactly these — the built-in defaults are
   a starting point, never the menu. The first pinned model for a provider is
   that provider's default when you switch to it.

Writing the shortlist lives here (`save_pinned`); the pin/unpin HTTP action
lives in settings_api, because its reply is a whole settings payload. That
keeps the dependency pointing one way: settings_api -> catalog, never back.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from lingxi.config import load_settings
from lingxi.loop.model_capabilities import ModelCapability, classify_model
from lingxi.ops import model_catalog_store, model_health
from lingxi.ops.pricing import remember_context_window, remember_price

_models_cache: dict[str, tuple[float, list]] = {}
# Capability metadata learned from a live catalog this process already read.
# Capability checks during save must never start a network request by themselves.
_known_capabilities: dict[tuple[str, str], dict] = {}


def _capability_fields(provider: str, model: str, *, tools: bool | None = None,
                       reasoning: bool | None = None,
                       context_window: int | None = None,
                       max_output_tokens: int | None = None,
                       input_modalities: tuple[str, ...] = ()) -> dict:
    capability = classify_model(
        provider, model, tools=tools, reasoning=reasoning,
        context_window=context_window, max_output_tokens=max_output_tokens,
        input_modalities=input_modalities)
    blocked = capability.block_reason("main")
    return {
        "chat": capability.chat,
        "tools": capability.tools,
        "reasoning": capability.reasoning,
        "blocked_for_main": bool(blocked),
        "blocked_reason": blocked,
        "capability_source": capability.source,
        "context_window": capability.context_window,
        "max_output_tokens": capability.max_output_tokens,
        "input_modalities": list(capability.input_modalities),
    }


def _known_default_ids(provider_name: str, prov, out: dict, is_active: bool) -> list[dict]:
    """Best-effort model list when the live catalog is unreachable: the provider's
    flagship + fast + loop/gate defaults — so the showcase model (e.g. opus-4.8)
    is offered too, not just the two loop defaults — plus the active model when
    this is the active provider.

    default_pair() already resolves through models_now(), so it alone carries
    the loop/gate defaults AND any live override (flagship/fast fall back to
    the overridden model/small_model, not the raw TOML fields) — appending a
    second, un-overridden model/small_model pair here would put a stale
    placeholder id ahead of the real one in the deduped list.
    """
    ids = list(prov.default_pair()) if prov else []
    if is_active:
        ids = [out.get("model"), out.get("small_model"), *ids]
    return [
        {"id": m, **_capability_fields(provider_name, m)}
        for m in dict.fromkeys(m for m in ids if m)
    ]


def list_models(provider: str | None = None, *, use_cache: bool = True) -> dict:
    """Model ids available on a provider, for the settings model picker — the
    defaults are starting points, never the menu. Pass `provider` to list ANY
    provider's catalog (the "Your models" add-row picks a provider first);
    without it, the ACTIVE provider is used. Three sources: an explicit
    Provider.catalog_url (anthropic, kimi), GET {base_url}/models on
    OpenAI-compatible endpoints (OpenRouter, Gemini, any LINGXI_BASE_URL), or the
    two known defaults when no catalog exists. OpenRouter entries carry free /
    tool-support / context metadata so the picker can surface the $0
    tool-capable models. Cached 5 minutes."""
    import time
    import urllib.request

    from lingxi.loop.models import PROVIDERS, models_for

    s = load_settings()
    # An explicit provider overrides the active one (and its custom base_url:
    # LINGXI_BASE_URL only applies to the provider it was set for).
    name = provider or s.provider
    prov = PROVIDERS.get(name)
    # A scoped_credentials row (the hosted free tier) never reads the global
    # LINGXI_BASE_URL override — a leftover custom endpoint must not leak into
    # the row that always talks to the metering proxy.
    if prov is not None and prov.scoped_credentials:
        base = prov.configured_base_url()
    else:
        base = ((s.base_url if name == s.provider else None)
                or (prov.configured_base_url() if prov else None))
    from lingxi.loop.endpoint_policy import EndpointPolicyError, validate_endpoint

    try:
        base = validate_endpoint(base)
    except EndpointPolicyError as exc:
        known = _known_default_ids(name, prov, {"model": "", "small_model": ""}, name == s.provider)
        return {"provider": name, "model": s.model, "small_model": s.small_model,
                "endpoint": "", "listed": False, "models": known, "error": str(exc)}
    # Same resolution get_client runs, so the picker names the model a turn on
    # this provider would actually use — not the leftover LINGXI_MODEL that
    # get_client would drop.
    model, small_model = models_for(name, s.model, s.small_model)
    from lingxi.loop.prompt_cache import plan_for

    out = {
        "provider": name,
        "model": model,
        "small_model": small_model,
        "endpoint": base or name,
        "prompt_cache": plan_for(name).as_dict(),
    }
    # Where can this provider's models be listed? An explicit catalog_url wins
    # (kimi chats on the anthropic wire but lists on its OpenAI-compatible API;
    # anthropic itself has GET /v1/models); otherwise openai-wire endpoints get
    # {base_url}/models; a catalog_from_base_url row (the hosted free tier)
    # gets {base_url}/v1/models even on the anthropic wire, because the proxy
    # behind it speaks the OpenAI-style listing endpoint; otherwise fall back
    # to the two known defaults.
    catalog_url = prov.catalog_for(base) if prov is not None else None
    if catalog_url:
        url = catalog_url
    elif prov is not None and prov.kind == "openai" and base:
        url = base.rstrip("/") + "/models"
    elif prov is not None and prov.catalog_from_base_url and base:
        url = base.rstrip("/") + "/v1/models"
    else:
        # No catalog endpoint: fall back to the provider's own known defaults
        # (flagship + fast + loop/gate), not just the active model.
        return {**out, "listed": False,
                "models": model_health.attach_probes(
                    name, _known_default_ids(name, prov, out, name == s.provider))}

    cached = _models_cache.get(url) if use_cache else None
    if cached and time.time() - cached[0] < 300:
        _ts, cmodels, cerr = cached          # cerr None on a real listing
        r = {**out, "listed": cerr is None,
             "models": model_health.attach_probes(name, cmodels)}
        if cerr:
            r["error"] = cerr
        return r
    # Use this provider's own key; s.api_key only holds the ACTIVE provider's.
    # A scoped_credentials row never falls back to it — see the base_url note
    # above; the same leftover-custom-key risk applies to the key.
    key = (os.getenv(prov.key_env, "") if prov.scoped_credentials
          else (s.api_key if name == s.provider else "") or os.getenv(prov.key_env, "")).strip()
    # HTTP headers must be latin-1; a key with a stray non-ASCII char (a smart
    # arrow/quote or a line-break from a bad paste) would otherwise crash the
    # whole listing with an opaque codec error and silently drop back to two
    # defaults. Catch it here with a message that actually says how to fix it.
    try:
        key.encode("latin-1")
    except UnicodeEncodeError:
        msg = (f"{prov.key_env} contains a non-ASCII character — re-paste the key "
               f"(no spaces, line breaks, or arrows).")
        return {**out, "listed": False,
                "models": model_health.attach_probes(
                    name, _known_default_ids(name, prov, out, name == s.provider)),
                "error": msg}
    # send both auth styles — Bearer for OpenAI-compatible catalogs, x-api-key +
    # version for Anthropic's; each server reads the header it knows.
    # Set a browser-like User-Agent: some OpenAI-compatible proxies (e.g.
    # opencode.ai) block Python-urllib/3.x with a 403 / error code 1010.
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {key}",
        "x-api-key": key, "anthropic-version": "2023-06-01",
        "User-Agent": "Mozilla/5.0 (compatible; Lingxi)",
    })
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read())
    except Exception as exc:
        # Surface the server's actual reason (e.g. xAI's 403 "no credits"), not
        # just "HTTP Error 403" — an HTTPError carries the body on .read().
        from lingxi.ops.redaction import redact

        msg = redact(str(exc))
        try:
            msg = redact(f"{msg} — {exc.read().decode()[:160]}")
        except Exception:
            pass
        # still offer the provider's known defaults so the picker isn't empty
        known = _known_default_ids(name, prov, out, name == s.provider)
        # cache the failure (defaults + reason) for ~1 minute so an unreachable
        # catalog doesn't stall every 5-second dashboard poll for 10s — and so a
        # cache hit still shows the defaults and the reason, not a blank list.
        saved = model_catalog_store.load_listing(s.home, name, base)
        if saved is not None:
            saved_models = saved["models"]
            _restore_saved_rates(name, saved_models)
            _models_cache[url] = (time.time() - 240, saved_models, msg)
            return {
                **out, "listed": True, "models": model_health.attach_probes(name, saved_models),
                "error": msg,
                "from_saved": True,
                "observed_at": saved.get("observed_at") or "",
                "stale": model_catalog_store.is_old(saved.get("observed_at")),
            }
        _models_cache[url] = (time.time() - 240, known, msg)
        return {**out, "listed": False,
                "models": model_health.attach_probes(name, known), "error": msg}
    models = []
    for m in data.get("data", []):
        mid = m.get("id", "")
        if not mid:
            continue
        pricing = m.get("pricing") or {}
        params = m.get("supported_parameters")
        capabilities = m.get("capabilities") or {}
        context = (m.get("context_length")
                   or (m.get("top_provider") or {}).get("context_length")
                   or (m.get("limit") or {}).get("context")
                   or m.get("inputTokenLimit"))
        tools = (m.get("capabilities") or {}).get("tools")
        reasoning_cap = capabilities.get("reasoning")
        raw_max = (m.get("max_output_tokens")
                   or (m.get("limit") or {}).get("output")
                   or (m.get("top_provider") or {}).get("max_completion_tokens")
                   or m.get("outputTokenLimit"))
        max_out = raw_max if isinstance(raw_max, int) and not isinstance(raw_max, bool) \
            and raw_max > 0 else None
        raw_modalities = (m.get("input_modalities")
                          or (m.get("architecture") or {}).get("input_modalities"))
        modalities = tuple(str(x) for x in raw_modalities
                           if isinstance(x, str)) if isinstance(raw_modalities, list) else ()
        if params is not None:
            tool_flag = "tools" in params
            reasoning_flag = "reasoning" in params
        elif isinstance(tools, dict):
            tool_flag = bool(tools.get("supported"))
            reasoning_flag = (bool(reasoning_cap.get("supported"))
                              if isinstance(reasoning_cap, dict) else None)
        else:
            tool_flag = reasoning_flag = None
        # OpenCode Console's model list (and its Zen/Go variants) uses
        # cost.text.{input.price,input.cache.read,output.price} in $/M already.
        text_cost = ((m.get("cost") or {}).get("text") or {}) if isinstance(m.get("cost"), dict) else {}
        oc_in = text_cost.get("input") if isinstance(text_cost, dict) else None
        oc_out = text_cost.get("output") if isinstance(text_cost, dict) else None
        capability_fields = _capability_fields(
            name, mid, tools=tool_flag, reasoning=reasoning_flag,
            context_window=context if isinstance(context, int) and context > 0 else None,
            max_output_tokens=max_out, input_modalities=modalities)
        _known_capabilities[(name, mid)] = capability_fields
        entry = {
            "id": mid,
            "free": (mid.endswith(":free") or pricing.get("prompt") == "0"
                     or (isinstance(oc_in, dict) and oc_in.get("price") == 0)),
            "context": context if isinstance(context, int) and context > 0 else None,
            "max_output_tokens": max_out,
            "input_modalities": list(modalities),
            **capability_fields,
            "probe": None,
        }
        learned = False
        try:
            # OpenRouter prices are $/token strings; keep $/M for display + cost
            pin, pout = float(pricing["prompt"]) * 1e6, float(pricing["completion"]) * 1e6
            cache_read = _micro(pricing.get("input_cache_read"))
            cache_write = _micro(pricing.get("input_cache_write"))
            cache_long = _micro(pricing.get("input_cache_write_1h"))
            remember_price(mid, pin, pout, provider=name, cache_read=cache_read,
                           cache_write=cache_write, cache_write_long=cache_long,
                           context_window=entry["context"])
            entry["price_in"], entry["price_out"] = round(pin, 3), round(pout, 3)
            if cache_read is not None:
                entry["price_cache_read"] = round(cache_read, 4)
            learned = True
        except (KeyError, TypeError, ValueError):
            pass
        if not learned and isinstance(oc_in, dict) and isinstance(oc_out, dict):
            try:
                pin, pout = float(oc_in["price"]), float(oc_out["price"])
                oc_cache = oc_in.get("cache") or {}
                cache_read = float(oc_cache.get("read")) if oc_cache.get("read") is not None else None
                cache_write = float(oc_cache.get("write")) if oc_cache.get("write") is not None else None
                remember_price(mid, pin, pout, provider=name, cache_read=cache_read,
                               cache_write=cache_write,
                               multipliers=(m.get("cost") or {}).get("multipliers"),
                               context_window=entry["context"])
                entry["price_in"], entry["price_out"] = round(pin, 3), round(pout, 3)
                if cache_read is not None:
                    entry["price_cache_read"] = round(cache_read, 4)
                learned = True
            except (KeyError, TypeError, ValueError):
                pass
        if not learned and entry["context"]:
            remember_context_window(mid, entry["context"], provider=name)
        models.append(entry)
    models.sort(key=lambda x: (not x["free"], x["blocked_for_main"], x["id"]))
    _models_cache[url] = (time.time(), models, None)   # None error = a real listing
    model_catalog_store.save_listing(s.home, name, base, models)
    return {**out, "listed": True, "models": model_health.attach_probes(name, models)}


def _restore_saved_rates(provider: str, models: list[dict]) -> None:
    """Re-seed process price quotes from an observed listing, never baseline facts."""
    for entry in models:
        try:
            pin, pout = entry.get("price_in"), entry.get("price_out")
            if isinstance(pin, int | float) and isinstance(pout, int | float):
                remember_price(
                    str(entry["id"]), float(pin), float(pout), provider=provider,
                    cache_read=entry.get("price_cache_read"),
                    context_window=entry.get("context"))
        except (KeyError, TypeError, ValueError):
            continue


def _micro(value):
    """OpenRouter's per-token decimal string → USD per million tokens."""
    if value is None:
        return None
    return float(value) * 1e6


def _models_json() -> Path:
    return load_settings().home / "models.json"


def default_pinned_specs() -> list[str]:
    """Starter shortlist before the user has curated their own: flagship + fast
    for every provider that has a key set (so the switcher only shows models you
    can actually use). Flagship comes first, so it's that provider's default."""
    from lingxi.loop.models import PROVIDERS

    specs = []
    for name, prov in PROVIDERS.items():
        if prov.is_visible() and os.getenv(prov.key_env):
            specs += [f"{name}:{m}" for m in prov.default_pair()]
    return specs


def _stale_platform_pin(spec: str) -> bool:
    """True only when a saved pin equals this row's TOML placeholder model or
    small_model AND that placeholder is no longer what an operator's
    model_env/small_model_env override actually resolves to -- e.g. someone
    pinned the placeholder before LINGXI_PLATFORM_MODEL was set, or before it
    moved on to a newer id.

    Deliberately narrow: this row also gets a live catalog
    (catalog_from_base_url), so a tenant can pin whatever the proxy actually
    serves. Only the placeholder can ever be provably wrong -- anything else
    pinned is left alone, or this filter would fight the live catalog on
    every read for no reason the spec asks for.
    """
    from lingxi.loop.models import PROVIDERS, REGISTRY

    name, _, model = spec.partition(":")
    prov = PROVIDERS.get(name)
    if not prov or not model or not (prov.model_env or prov.small_model_env):
        return False
    row = REGISTRY.get(name, {})
    if model not in (row.get("model", ""), row.get("small_model", "")):
        return False   # not a placeholder id at all -- a real catalog pin
    return model not in prov.models_now()


def pinned_specs() -> list[str]:
    """The user's curated 'provider:model' shortlist (ordered), from
    .lingxi-agent/models.json. The chat switcher shows exactly these. Before they've
    saved anything, fall back to the flagship+fast defaults."""
    p = _models_json()
    if p.exists():
        try:
            saved = json.loads(p.read_text(encoding="utf-8")).get("pinned", [])
        except (json.JSONDecodeError, OSError):
            saved = None
        if saved is not None:
            return [spec for spec in saved if not _stale_platform_pin(spec)]
    return default_pinned_specs()


def default_model_for(provider: str) -> str:
    """A provider's default model = the FIRST one the user pinned for it.
    Empty string means 'use the provider's built-in default'."""
    for spec in pinned_specs():
        p, _, m = spec.partition(":")
        if p == provider and m:
            if classify_model(provider, m).block_reason("main"):
                continue
            return m
    return ""


def capability_for(provider: str, model: str, *, use_cache: bool = True,
                   fetch: bool = True) -> ModelCapability:
    """The best available capability answer for one provider/model pair.

    A catalog entry's explicit metadata wins over static rules. If the live
    catalog is unavailable or the id is manual, the pure classifier still
    blocks what is statically known (embedding/audio ids, gpt-5.6 on Chat).
    Unknown always remains unknown.
    """
    if not fetch:
        fields = _known_capabilities.get((provider, model))
        return classify_model(provider, model,
                              tools=fields.get("tools") if fields else None,
                              reasoning=fields.get("reasoning") if fields else None,
                              context_window=fields.get("context_window") if fields else None,
                              max_output_tokens=(fields.get("max_output_tokens")
                                                 if fields else None),
                              input_modalities=tuple(fields.get("input_modalities") or ())
                              if fields else ())
    listing = list_models(provider, use_cache=use_cache)
    for entry in listing.get("models", []):
        if entry.get("id") != model:
            continue
        return classify_model(
            provider, model, tools=entry.get("tools"), reasoning=entry.get("reasoning"),
            context_window=entry.get("context_window"),
            max_output_tokens=entry.get("max_output_tokens"),
            input_modalities=tuple(entry.get("input_modalities") or ()))
    return classify_model(provider, model)


def save_pinned(specs: list[str]) -> None:
    """Persist the curated shortlist, in order. The ONLY writer of models.json —
    keep it that way so the file has one shape and one owner."""
    path = _models_json()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"pinned": specs}, indent=1), encoding="utf-8")
