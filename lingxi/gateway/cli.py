"""CLI gateway — the zero-setup way to talk to your Lingxi.

The Gateway Interface box: a gateway only moves text in and out; everything
interesting happens in the loop. The Telegram gateway is the same ~60 lines
with polling instead of input().
"""

from __future__ import annotations

import sqlite3

from rich.console import Console
from rich.panel import Panel
from rich.text import Text

from lingxi import lang
from lingxi.app import Lingxi
from lingxi.loop.agent import error_text

console = Console()


def _memory_snapshot(conn: sqlite3.Connection) -> str:
    """Render a bounded, read-only view of Lingxi's local memory."""
    from lingxi.memory.health import health, render_health

    fact_count = conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0]
    facts = conn.execute("SELECT subject, content FROM facts ORDER BY id DESC LIMIT 8").fetchall()
    episode_count = conn.execute("SELECT COUNT(*) FROM episodes").fetchone()[0]
    episodes = conn.execute(
        "SELECT happened_at, summary FROM episodes ORDER BY happened_at DESC, id DESC LIMIT 5"
    ).fetchall()
    pending = conn.execute("SELECT COUNT(*) FROM chat_log WHERE consolidated = 0").fetchone()[0]

    lines = [f"Semantic facts ({fact_count})"]
    lines.extend(f"- [{row['subject']}] {row['content']}" for row in facts)
    if not facts:
        lines.append("- none yet")

    lines.extend(["", f"Recent episodes ({episode_count})"])
    lines.extend(f"- {row['happened_at']} - {row['summary']}" for row in episodes)
    if not episodes:
        lines.append("- none yet")

    lines.extend(["", f"Unconsolidated chat messages: {pending}"])
    lines.extend(["", render_health(health(conn))])
    return "\n".join(lines)


def _observer(kind: str, event: dict) -> None:
    zh = lang.resolve_lang() == "zh"
    """Show the loop's internals live — the video's 'transparent harness' beat."""
    if kind == "tool":
        word = "工具" if zh else "tool"
        console.print(f"  [dim]{word} · {event['tool']}({event['args']}) → {event['output'][:80]}[/dim]")
    elif kind == "gate":
        decision = {"retrieve": "检索记忆", "skip": "跳过记忆"}.get(event["decision"], event["decision"]) if zh else event["decision"]
        console.print(f"  [dim]{'闸门' if zh else 'gate'} · {decision} — {event.get('reason','')}[/dim]")
    elif kind == "consolidation":
        missed = sum(1 for k in event.get("kept") or [] if k.get("sent") is False)
        note = f"; Lingxi Memory did not answer, {missed} kept here only" if missed else ""
        console.print(f"  [dim]{'记忆' if zh else 'memory'} · "
                      + (f"从最近对话里整理了 {event['new_facts']} 条事实{note}" if zh
                         else f"consolidated {event['new_facts']} fact(s) from recent chats{note}")
                      + "[/dim]")


def main() -> None:
    from lingxi.config import load_settings
    from lingxi.memory_choice import maybe_ask

    maybe_ask(load_settings())   # spec 020: asked once, only in a terminal
    lingxi = Lingxi()
    lingxi.session.session_id = "terminal"   # its own conversation thread in the inbox
    zh = lang.resolve_lang() == "zh"
    console.print(Panel.fit(
        ("[bold]Lingxi[/bold] — 本地、属于你、透明。\n"
         f"目录：{lingxi.settings.home.resolve()}   模型：{lingxi.settings.model}\n"
         "命令：/memory · /quit")
        if zh else
        ("[bold]Lingxi[/bold] — local, yours, transparent.\n"
         f"home: {lingxi.settings.home.resolve()}   model: {lingxi.settings.model}\n"
         "Commands: /memory · /quit"),
        border_style="cyan",
    ))
    from lingxi.config import home_notice
    if notice := home_notice():
        console.print(f"[yellow]{notice}[/yellow]", markup=True)
    while True:
        try:
            user_message = console.input(
                "[bold cyan]你 ›[/bold cyan] " if zh else "[bold cyan]you ›[/bold cyan] ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not user_message:
            continue
        if user_message in ("/quit", "/exit"):
            break
        if user_message == "/memory":
            console.print(
                Panel(
                    Text(_memory_snapshot(lingxi.conn)),
                    title="记忆快照" if zh else "Memory snapshot",
                    border_style="cyan",
                )
            )
            continue
        try:
            result = lingxi.respond(user_message, observer=_observer, source="cli")
        except Exception as exc:  # surface a model refusal without ending the chat
            console.print(Text(error_text(exc), style="red"))
            continue
        console.print(f"[bold green]lingxi ›[/bold green] {result.reply}\n")
    lingxi.close()   # spec 021: lets the last turn's Stop hook finish
    console.print("[dim]再见 —— 你的记忆留在 state.db 里[/dim]" if zh
                  else "[dim]bye — your memory stays in state.db[/dim]")


if __name__ == "__main__":
    main()
