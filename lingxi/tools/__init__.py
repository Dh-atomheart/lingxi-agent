"""The agent's tools. Flagship-task tools (calendar/notes/messages), memory
self-management (manage_memory/update_soul/create_skill), and opt-in adapters:
Apple ecosystem (LINGXI_APPLE_TOOLS=1) and MCP servers (.lingxi-agent/mcp.json)."""

from __future__ import annotations

import sqlite3

from lingxi.config import Settings
from lingxi.tools import calendar, memory_admin, messages, notes, schedule, search
from lingxi.tools.registry import ToolRegistry


def build_registry(conn: sqlite3.Connection, settings: Settings, memory=None) -> ToolRegistry:
    registry = ToolRegistry()
    registry.register(
        calendar.make_tool(
            conn,
            settings.home,
            apple_calendar=settings.apple_calendar,
            google_calendar=settings.google_calendar,
            google_calendar_id=settings.google_calendar_id,
        )
    )
    # Read side: "what's on my calendar?" — one tool across every connected
    # source (Google when signed in, plus lingxi's own), so the model never has
    # to guess which calendar the user meant.
    registry.register(calendar.make_list_tool(conn, settings.home))
    registry.register(notes.make_tool(conn, memory))
    registry.register(messages.make_tool(settings.home))
    # Web search — pairs with create_event for the multi-tool loop demo
    # ("find the World Cup games left and add them to my calendar").
    registry.register(search.make_tool())
    # Scheduling: the agent's own recurring runs (lingxi/ops/scheduler.py).
    # 建任务时默认投递回"问它的这个会话"——在 Discord 里让它排个任务，
    # 结果就该回到那个频道，而不是悄悄只写 outbox。
    registry.register(schedule.make_tool(
        conn, settings.home, session_of=lambda: getattr(registry, "session_id", "")))

    # Memory self-management — the agent can correct/forget memory, learn rules,
    # and author its own skills (feels like a personal agent, not a black box).
    if memory is not None:
        registry.register(memory_admin.make_manage_memory_tool(memory))
        registry.register(memory_admin.make_update_soul_tool(settings))
        registry.register(memory_admin.make_create_skill_tool(settings, memory))

    # Experimental tools — off by default; opt in with LINGXI_EXPERIMENTAL=1.
    # delegate_task (sub-agents via pi) is live; terminal/browser/cron are
    # still skeletons that report "coming soon".
    #
    # Trust settings.experimental ALONE. load_settings() already defaults it from
    # LINGXI_EXPERIMENTAL, so re-checking the env here would let the global switch
    # override an explicit False — and the arena passes experimental=False for
    # every non-coding race. Once the dashboard could write LINGXI_EXPERIMENTAL=1,
    # that OR silently forced delegate_task into races that never asked for it.
    if getattr(settings, "experimental", False):
        from lingxi.tools import experimental

        for t in experimental.make_tools(settings):
            registry.register(t)

    # Apple ecosystem readers/writers (opt-in; first use triggers macOS prompts).
    if settings.apple_tools:
        from lingxi.tools import apple

        for t in apple.make_tools():
            registry.register(t)

    # Read-only GitHub via the gh CLI (opt-in; uses gh's own auth, no token here).
    if getattr(settings, "gh_tool", False):
        from lingxi.tools import github

        registry.register(github.make_tool(default_repo=getattr(settings, "gh_repo", "")))

    # run_command — a real shell inside the sandbox jail (opt-in).
    if getattr(settings, "shell_tool", False):
        from lingxi.tools import shell_tool

        registry.register(shell_tool.make_tool(settings.home))

    # browse_web — read/click a real page with Playwright (opt-in). Absent when
    # Playwright or a Chromium build is missing, rather than failing at call time.
    if getattr(settings, "browser_tool", False):
        from lingxi.tools import browser_tool

        if browser_tool.available():
            registry.register(browser_tool.make_tool())
        else:
            print("LINGXI_BROWSER_TOOL=1 but Playwright is not installed — "
                  "pip install 'lingxi-agent[browser]' && playwright install chromium")

    # MCP servers (opt-in via .lingxi-agent/mcp.json, or an installed plugin's own,
    # spec 021). Either one is enough to start the bridge.
    from lingxi.plugins import store

    mcp_config = settings.home / "mcp.json"
    plugin_servers = store.servers(settings.home)
    if mcp_config.exists() or plugin_servers:
        try:
            from lingxi.tools.lingxi_memory import is_lingxi_memory
            from lingxi.tools.mcp_client import MCPBridge

            # Spec 020: "Keep local only" leaves Lingxi Memory unconnected even
            # when mcp.json or a plugin names it, and touches no other server.
            skip = is_lingxi_memory if getattr(settings, "memory_mode", "") == "off" else None
            bridge = MCPBridge(mcp_config, skip=skip, extra_servers=plugin_servers)
            for t in bridge.start():
                registry.register(t)
            registry.mcp_bridge = bridge  # so Lingxi.close() can stop the servers
        except ImportError:
            print("mcp.json found but the 'mcp' package is missing — pip install 'lingxi-agent[mcp]'")

    return registry
