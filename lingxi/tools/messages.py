"""send_message — drafts a message into a local outbox.

Local-first: nothing is actually sent. Each message becomes a file in
.lingxi-agent/outbox/ that you can read, edit, and send yourself. Wiring a real
channel (email, Telegram, Slack) is a great community contribution.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

from lingxi.tools.registry import Tool


def make_tool(home: Path) -> Tool:
    def send_message(to: str, body: str) -> str:
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%f")
        safe_to = "".join(c if c.isalnum() else "-" for c in to)[:40] or "recipient"
        outbox = home / "outbox"
        outbox.mkdir(parents=True, exist_ok=True)
        # Two drafts to one recipient in the same second must both survive:
        # create exclusively instead of overwriting an existing file.
        for n in range(1000):
            name = f"{stamp}-{safe_to}" + (f"-{n}" if n else "") + ".txt"
            try:
                with (outbox / name).open("x", encoding="utf-8") as f:
                    f.write(f"To: {to}\n\n{body}\n")
                break
            except FileExistsError:
                continue
        else:
            raise RuntimeError("could not allocate a unique outbox filename")
        return f"Message to {to} placed in outbox ({name}). Nothing was sent — review it there."

    return Tool(
        name="send_message",
        description=(
            "Draft a message to someone and place it in the local outbox for the user to "
            "review and send. Use when the user asks you to message, tell, or remind someone."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "to": {"type": "string", "description": "Recipient name or address"},
                "body": {"type": "string", "description": "The message text"},
            },
            "required": ["to", "body"],
        },
        fn=send_message,
        group="flagship",
        guidance=("\nUse send_message only to draft a message into the local outbox. "
                  "It does not send anything."),
    )
