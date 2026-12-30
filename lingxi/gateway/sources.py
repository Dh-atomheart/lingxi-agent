"""The one registry of gateways that speak for a person.

Policy code used to keep its own tuple, so a new channel could send messages
without its hooks ever running. A channel is registered here once; hook
eligibility and tests both read this table. Internal callers such as briefs,
arenas and scheduled jobs are deliberately not sources.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class GatewaySource:
    name: str
    hooks: bool = True
    description: str = ""


SOURCES: tuple[GatewaySource, ...] = (
    GatewaySource("cli", description="terminal chat"),
    GatewaySource("dashboard", description="browser and desktop chat"),
    GatewaySource("telegram", description="Telegram bot"),
    GatewaySource("discord", description="Discord bot"),
    GatewaySource("whatsapp", description="WhatsApp webhook"),
    GatewaySource("voice", description="voice conversation"),
    GatewaySource("feishu", description="Feishu/Lark events"),
    GatewaySource("wechat", description="WeChat iLink polling"),
)
BY_NAME = {source.name: source for source in SOURCES}
GATEWAY_SOURCES = tuple(source.name for source in SOURCES)


def is_user_source(name: str) -> bool:
    return name in BY_NAME


def hooks_allowed(name: str) -> bool:
    source = BY_NAME.get(name)
    return bool(source and source.hooks)
