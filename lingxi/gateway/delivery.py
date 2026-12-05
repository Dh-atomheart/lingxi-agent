"""Pushing a message to a channel that did not ask for one.

Scheduled work runs on the scheduler's thread, with no incoming message to
reply to. A gateway is the only thing that knows how to reach its platform, so
each one registers a sender here when it starts, and the scheduler calls it by
prefix:

    "discord:<channel id>"   ·  "telegram:<chat id>"
    "wechat:<user id>"       ·  "feishu:<chat id>"

Two rules, both learned the hard way:

  * A channel that is NOT running is reported, not retried forever. "the bot
    was down at 07:30" is information; a queue that grows all day is not.
  * The caller always keeps a copy. A sender that raises must not take the
    result with it — the outbox file is what makes a failed delivery visible.

Nothing here imports a gateway; the gateways import this.
"""

from __future__ import annotations

from collections.abc import Callable

# prefix → send(target, text, images) -> a short human sentence about what happened
_SENDERS: dict[str, Callable[[str, str, list], str]] = {}


def register(prefix: str, sender: Callable[[str, str, list], str]) -> None:
    _SENDERS[prefix.strip().lower()] = sender


def unregister(prefix: str) -> None:
    _SENDERS.pop(prefix.strip().lower(), None)


def channels() -> list[str]:
    return sorted(_SENDERS)


def split_target(target: str) -> tuple[str, str]:
    """"discord:123:456" → ("discord", "123:456") — the rest is the gateway's."""
    prefix, _, rest = (target or "").partition(":")
    return prefix.strip().lower(), rest


def send(target: str, text: str, images: list | None = None) -> tuple[bool, str]:
    """(delivered, what happened). Never raises: the caller is a background tick."""
    prefix, rest = split_target(target)
    if not prefix:
        return False, "no channel given (result kept in the outbox)"
    sender = _SENDERS.get(prefix)
    if sender is None:
        running = ", ".join(channels()) or "none"
        return False, (f"{prefix} is not running right now, so nothing was pushed "
                       f"(channels currently up: {running}; the result is in the outbox)")
    try:
        return True, sender(rest, text, list(images or []))
    except Exception as exc:                     # noqa: BLE001 — delivery must not raise
        return False, f"{prefix} delivery failed: {type(exc).__name__}: {exc}"
