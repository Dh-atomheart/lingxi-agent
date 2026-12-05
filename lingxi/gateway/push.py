"""Sending a message the person did not just ask for — over the platform's REST API.

Why REST instead of the gateway's live client: a scheduled turn runs on the
scheduler's thread, and both SDKs are asyncio objects owned by a loop that the
scheduler does not have. Handing a coroutine to another thread's loop works
until it doesn't (loop not started yet, client reconnecting, closed socket) and
the failure is exactly the kind nobody sees at 07:30.

A REST call has none of that. It also respects HTTP(S)_PROXY through urllib,
which is what makes Discord reachable on a machine behind Clash.

Images are not pushed here yet: Discord needs multipart upload and Telegram
needs a separate sendPhoto call. The text arrives; the caller is told the
pictures did not.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

from lingxi.gateway.runner import split_message

DISCORD_LIMIT = 1900
TELEGRAM_LIMIT = 3500


# Discord 前面的 Cloudflare 会拒绝一个不报家门的客户端：urllib 默认的
# `Python-urllib/3.11` 直接换来 403 / error code 1010。这不是权限问题，
# 是「你是谁」的问题——所以每个请求都带一个真的 User-Agent。
USER_AGENT = "DiscordBot (lingxi, 1.0)"


def _post(url: str, body: dict, headers: dict, timeout: float = 30.0) -> str:
    request = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST")
    request.add_header("Content-Type", "application/json; charset=utf-8")
    request.add_header("User-Agent", USER_AGENT)
    for name, value in headers.items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:200]
        raise RuntimeError(f"HTTP {exc.code}: {detail}") from None


def discord(channel_id: str, text: str, images: list | None = None) -> str:
    """Post to one Discord channel. Returns a sentence for the task's record."""
    token = os.getenv("DISCORD_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("DISCORD_BOT_TOKEN is not set")
    # "guild:channel" (a conversation) and "channel" (a mailbox) both end here.
    channel_id = channel_id.split(":")[-1].strip()
    sent = 0
    for part in split_message(text, DISCORD_LIMIT):
        _post(f"https://discord.com/api/v10/channels/{channel_id}/messages",
              {"content": part}, {"Authorization": f"Bot {token}"})
        sent += 1
    note = f"{sent} message(s)" if sent != 1 else "1 message"
    if images:
        note += f"; {len(images)} image(s) not delivered (text only)"
    return f"pushed to discord:{channel_id} ({note})"


def telegram(chat_id: str, text: str, images: list | None = None) -> str:
    """Post to one Telegram chat."""
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is not set")
    sent = 0
    for part in split_message(text, TELEGRAM_LIMIT):
        _post(f"https://api.telegram.org/bot{token}/sendMessage",
              {"chat_id": chat_id, "text": part,
               "disable_web_page_preview": True}, {})
        sent += 1
    note = f"{sent} message(s)" if sent != 1 else "1 message"
    if images:
        note += f"; {len(images)} image(s) not delivered (text only)"
    return f"pushed to telegram:{chat_id} ({note})"


def register_all() -> None:
    """Make the REST senders available to the scheduler."""
    from lingxi.gateway import delivery

    delivery.register("discord", discord)
    delivery.register("telegram", telegram)
