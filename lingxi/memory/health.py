"""Public readings of durable memory work, plus the `lingxi memory` command."""

from __future__ import annotations

from lingxi.memory.jobs import MemoryHealth, memory_health


def health(conn) -> MemoryHealth:
    """Programmatic health for callers that already own a state.db connection."""
    return memory_health(conn)


def render_health(reading: MemoryHealth) -> str:
    lines = [
        reading.summary(),
        f"Pending chat messages: {reading.pending_messages}",
        (f"Consolidation jobs: {reading.active_jobs} active, {reading.retrying_jobs} retrying, "
         f"{reading.dead_jobs} stopped"),
        (f"Remote deliveries: {reading.pending_outbox} waiting, "
         f"{reading.in_doubt_outbox} in doubt, {reading.dead_outbox} stopped"),
        f"Delivered remote writes: {reading.delivered}",
    ]
    if reading.legacy_unsynced_facts:
        lines.append(f"Legacy facts awaiting delivery: {reading.legacy_unsynced_facts}")
    if reading.capture_pending or reading.capture_failed or reading.capture_in_doubt:
        lines.append(
            f"Plugin capture: {reading.capture_pending} pending, "
            f"{reading.capture_failed} failed, {reading.capture_in_doubt} in doubt"
        )
    if reading.last_error:
        lines.append(
            f"Last error: {reading.last_error_kind} at {reading.last_error_at}: "
            f"{reading.last_error[:300]}"
        )
    return "\n".join(lines)


def cli_main() -> int:
    from lingxi.config import load_settings
    from lingxi.db import connect

    settings = load_settings()
    settings.ensure_home()
    conn = connect(settings.home)
    try:
        reading = health(conn)
        print(render_health(reading))
        return 0 if reading.healthy else 1
    finally:
        conn.close()
