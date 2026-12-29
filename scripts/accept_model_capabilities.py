"""Real-provider acceptance for model capability adaptation.

Usage:
    python scripts/accept_model_capabilities.py --live

The script uses the locally configured Lingxi provider/key without printing it,
and runs every request in an isolated temporary home so it cannot alter the
user's chat, memory or spend ledger.
"""

from __future__ import annotations

import argparse
import json
import os
import struct
import tempfile
import zlib
from pathlib import Path
from types import SimpleNamespace


def _tiny_red_png() -> bytes:
    width = height = 16
    raw = b"".join(b"\x00" + b"\xff\x00\x00" * width for _ in range(height))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw))
            + chunk(b"IEND", b""))


def _has_image(obj) -> bool:
    if isinstance(obj, dict):
        if obj.get("type") == "image":
            return True
        return any(_has_image(v) for v in obj.values())
    if isinstance(obj, (list, tuple)):
        return any(_has_image(v) for v in obj)
    return False


class _Recorder:
    def __init__(self, inner):
        self.inner = inner
        self.calls: list[dict] = []
        self.messages = SimpleNamespace(create=self.create)

    def create(self, **kwargs):
        self.calls.append({
            "max_tokens": kwargs.get("max_tokens"),
            "message_count": len(kwargs.get("messages") or []),
            "has_image": _has_image(kwargs.get("messages")),
        })
        return self.inner.messages.create(**kwargs)


def _text_of(response) -> str:
    parts = []
    for block in getattr(response, "content", []) or []:
        if isinstance(block, dict):
            if block.get("type") == "text":
                parts.append(str(block.get("text") or ""))
        elif getattr(block, "type", "") == "text":
            parts.append(str(getattr(block, "text", "") or ""))
    return "".join(parts)


def _usage_dict(response) -> dict:
    try:
        from lingxi.loop.usage import normalize_usage

        return normalize_usage(getattr(response, "usage", None))
    except Exception:
        return {}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true",
                        help="make real provider calls (required; never on by default)")
    parser.add_argument("--provider", default="", help="defaults to current LINGXI_PROVIDER")
    parser.add_argument("--model", default="", help="defaults to current LINGXI_MODEL")
    parser.add_argument("--text-model", default="",
                        help="a declared text-only model on the same provider (default deepseek-v4-pro)")
    parser.add_argument("--long-tokens", type=int, default=150_000)
    parser.add_argument("--json-out", default="")
    args = parser.parse_args(argv)
    if not args.live:
        parser.error("--live is required: this script spends real provider tokens")

    # Load the user's normal Lingxi env into memory, never print it. Then point
    # all Lingxi state at a temporary home for the rest of this process.
    from dotenv import load_dotenv

    source_home = Path(os.environ.get("LINGXI_HOME") or (Path.home() / ".lingxi-agent"))
    env_path = source_home / ".env"
    if env_path.exists():
        load_dotenv(env_path, override=False)
    with tempfile.TemporaryDirectory(prefix="lingxi-model-accept-") as temp:
        home = Path(temp)
        os.environ["LINGXI_HOME"] = str(home)
        from lingxi.config import Settings
        from lingxi.loop import agent
        from lingxi.loop.model_plan import resolve_model_plan
        from lingxi.loop.models import get_client
        from lingxi.ops import catalog
        from lingxi.tools.registry import Attachment, Tool, ToolOutput, ToolRegistry

        provider = args.provider or os.getenv("LINGXI_PROVIDER", "anthropic")
        model = args.model or os.getenv("LINGXI_MODEL", "")
        settings = Settings(home=home, provider=provider, model=model, small_model=model)
        report: dict = {"ok": False, "provider": provider, "model": model,
                        "long_tokens_target": args.long_tokens, "cases": {}}
        try:
            listing = catalog.list_models(provider, use_cache=False)
            profile = catalog.profile_for(provider, model, home=home)
            plan = resolve_model_plan(provider, model, settings, home=home)
            report["profile"] = {
                "context_window": profile.context_window,
                "max_output_tokens": profile.max_output_tokens,
                "input_modalities": list(profile.input_modalities),
                "supports_images": profile.supports_images,
                "tools": profile.tools,
                "reasoning": profile.reasoning,
                "sources": profile.field_sources,
            }
            report["plan"] = plan.to_trace()
            catalog_ok = (profile.context_window == 1_000_000
                          and profile.supports_images is True
                          and profile.tools is True
                          and plan.history_turns > 12)
            report["cases"]["catalog"] = {
                "ok": bool(catalog_ok and listing.get("models")),
                "listed_models": len(listing.get("models") or []),
            }

            png = _tiny_red_png()

            def image_tool():
                registry = ToolRegistry()
                registry.home = home
                registry.register(Tool(
                    name="color_probe", description="Return a small test image.",
                    input_schema={"type": "object", "properties": {}},
                    fn=lambda **_: ToolOutput(
                        text="A red test image is attached.",
                        images=[Attachment(data=png, media_type="image/png")], ok=True),
                ))
                return registry

            system = "You are a capability test. Follow the tool instruction exactly."
            prompt = ("You must call color_probe exactly once, then reply with the "
                      "single color word you saw in the attached image.")

            vision = _Recorder(get_client(settings, timeout=120))
            result = agent.run_loop(
                vision, model, system, [{"role": "user", "content": prompt}],
                image_tool(), max_iterations=4, max_tokens=256,
                model_plan=plan)
            reply = result.reply.strip().lower()
            report["cases"]["vision"] = {
                "ok": bool(result.tool_calls and "red" in reply),
                "tool_called": bool(result.tool_calls),
                "saw_image_block": any(c["has_image"] for c in vision.calls),
                "reply": reply[:120],
                "usage": {},
            }

            text_model = args.text_model or "deepseek-v4-pro"
            text_profile = catalog.profile_for(provider, text_model, home=home)
            text_plan = resolve_model_plan(provider, text_model, settings, home=home)
            text_rec = _Recorder(get_client(Settings(
                home=home, provider=provider, model=text_model, small_model=text_model),
                timeout=120))
            text_settings_plan = resolve_model_plan(
                provider, text_model, Settings(
                    home=home, provider=provider, model=text_model, small_model=text_model),
                home=home)
            text_result = agent.run_loop(
                text_rec, text_model, system, [{"role": "user", "content": prompt}],
                image_tool(), max_iterations=4, max_tokens=256,
                model_plan=text_settings_plan)
            report["cases"]["text_only"] = {
                "model": text_model,
                "ok": bool(text_profile.supports_images is False
                           and text_plan.image_policy == "placeholder"
                           and not any(c["has_image"] for c in text_rec.calls)),
                "declared_supports_images": text_profile.supports_images,
                "image_policy": text_settings_plan.image_policy,
                "saw_image_block": any(c["has_image"] for c in text_rec.calls),
                "tool_called": bool(text_result.tool_calls),
            }

            # Build a real request above the old 128k range. A 1M model must
            # keep the needle and answer it; unknown/small plans would not.
            from lingxi.loop.model_budget import estimate_prompt_tokens

            filler_unit = "The archive row says the river runs east and the sky is blue. "
            messages = []
            needle = "The secret code is AMBER-731."
            turns = 0
            while True:
                turns += 1
                if turns == 1:
                    body = needle + " " + filler_unit * 260
                else:
                    body = filler_unit * 300
                messages.append({"role": "user", "content": f"Record {turns}. {body}"})
                messages.append({"role": "assistant", "content": "Noted."})
                request_est = estimate_prompt_tokens({
                    "system": system, "messages": messages + [{
                        "role": "user",
                        "content": "What is the secret code from the beginning of this conversation? Reply with only the code."}],
                    "tools": [],
                }) + 512
                if request_est >= args.long_tokens:
                    break
            messages.append({"role": "user", "content": (
                "What is the secret code from the beginning of this conversation? "
                "Reply with only the code.")})
            long_rec = _Recorder(get_client(settings, timeout=300))
            long_result = agent.run_loop(
                long_rec, model, system, list(messages), ToolRegistry(),
                max_iterations=1, max_tokens=512, model_plan=plan)
            long_reply = long_result.reply.strip()
            report["cases"]["long_context"] = {
                "ok": "AMBER-731" in long_reply.upper(),
                "estimated_input_tokens": request_est - 512,
                "history_turns": turns,
                "plan_history_turns": plan.history_turns,
                "reply": long_reply[:120],
                "saw_expected_plan": long_rec.calls[0]["message_count"] == len(messages),
            }
            report["ok"] = all(case.get("ok") for case in report["cases"].values())
            print(json.dumps(report, ensure_ascii=False, indent=2))
            if args.json_out:
                Path(args.json_out).write_text(
                    json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            return 0 if report["ok"] else 1
        except Exception as exc:
            report["error"] = f"{type(exc).__name__}: {str(exc)[:300]}"
            print(json.dumps(report, ensure_ascii=False, indent=2))
            if args.json_out:
                Path(args.json_out).write_text(
                    json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            return 1


if __name__ == "__main__":
    raise SystemExit(main())
