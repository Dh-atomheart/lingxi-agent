"""The agent's tools. Flagship-task tools (calendar/notes/messages), memory
self-management (manage_memory/update_soul/create_skill), and opt-in adapters:
Apple ecosystem (LINGXI_APPLE_TOOLS=1) and MCP servers (.lingxi-agent/mcp.json)."""

from __future__ import annotations

import sqlite3

from lingxi.config import Settings
from lingxi.tools import calendar, memory_admin, messages, notes, schedule, search
from lingxi.tools.registry import ToolRegistry


def builtin_tools(conn: sqlite3.Connection, settings: Settings, memory=None,
                  session_of=None) -> list:
    """Every local tool enabled by settings, before MCP.

    This is the one list both build_registry and the dashboard catalog use;
    the display page can therefore never drift from what the agent offers.
    """
    tools = [
        calendar.make_calendar_tool(
            conn,
            settings.home,
            apple_calendar=settings.apple_calendar,
            google_calendar=settings.google_calendar,
            google_calendar_id=settings.google_calendar_id,
        ),
        notes.make_tool(conn, memory),
        messages.make_tool(settings.home),
        search.make_tool(),
        schedule.make_tool(conn, settings.home, session_of=session_of),
    ]
    if memory is not None:
        tools.append(memory_admin.make_manage_memory_tool(memory))
        if getattr(settings, "authoring_tools", False):
            tools.append(memory_admin.make_update_soul_tool(settings))
            tools.append(memory_admin.make_create_skill_tool(settings, memory))
    if getattr(settings, "experimental", False):
        from lingxi.tools import experimental

        tools += experimental.make_tools(settings)
    if settings.apple_tools:
        from lingxi.tools import apple

        tools += apple.make_tools()
    if getattr(settings, "gh_tool", False):
        from lingxi.tools import github

        tools.append(github.make_tool(default_repo=getattr(settings, "gh_repo", "")))
    if getattr(settings, "shell_tool", False):
        from lingxi.tools import shell_tool

        tools.append(shell_tool.make_tool(settings.home))
    if getattr(settings, "browser_tool", False):
        from lingxi.tools import browser_tool

        if browser_tool.available():
            tools.append(browser_tool.make_tool())
        else:
            print("LINGXI_BROWSER_TOOL=1 but Playwright is not installed — "
                  "pip install 'lingxi-agent[browser]' && playwright install chromium")
    return tools


def build_registry(conn: sqlite3.Connection, settings: Settings, memory=None,
                   *, plugins=None) -> ToolRegistry:
    registry = ToolRegistry()
    registry.home = settings.home
    for tool in builtin_tools(
            conn, settings, memory,
            session_of=lambda: getattr(registry, "session_id", "")):
        registry.register(tool)
    # Legacy names stay executable for old scripts/history but never enter the
    # model's declaration table.
    registry.alias("create_event", "calendar",
                   lambda args: {**args, "action": "create"})

    def _legacy_list_events(args):
        mapped = {"action": "list"}
        if args.get("start"):
            mapped["from_date"] = args["start"]
        if args.get("end"):
            mapped["to_date"] = args["end"]
        if args.get("limit") is not None:
            mapped["limit"] = args["limit"]
        return mapped

    registry.alias("list_events", "calendar", _legacy_list_events)
    registry.alias("read_apple_calendar", "calendar",
                   lambda args: {"action": "list", "source": "apple",
                                 "days_ahead": args.get("days_ahead", 7)})
    if settings.apple_tools:
        registry.alias("create_note", "create_apple_note")

    # MCP servers (opt-in via .lingxi-agent/mcp.json, or an installed plugin's own,
    # spec 021). Either one is enough to start the bridge.
    from lingxi.plugins import store

    mcp_config = settings.home / "mcp.json"
    plugin_servers = store.servers(settings.home, plugins)
    if mcp_config.exists() or plugin_servers:
        try:
            from lingxi.tools.lingxi_memory import is_lingxi_memory
            from lingxi.tools.mcp_client import MCPBridge

            # Spec 020: "Keep local only" leaves Lingxi Memory unconnected even
            # when mcp.json or a plugin names it, and touches no other server.
            skip = is_lingxi_memory if getattr(settings, "memory_mode", "") == "off" else None
        except ImportError:
            print("mcp.json found but the 'mcp' package is missing — pip install 'lingxi-agent[mcp]'")
        else:
            bridge = None
            try:
                published: dict[str, list[str]] = {}

                def publish(server: str, tools: list) -> None:
                    old = published.get(server, [])
                    new_names = {tool.name for tool in tools}
                    for name in old:
                        tool = registry.get(name)
                        if (tool is not None and tool.group == f"mcp:{server}"
                                and name not in new_names):
                            registry.unregister(name)
                    accepted = []
                    for tool in tools:
                        existing = registry.get(tool.name)
                        if existing is not None and tool.name not in old:
                            print(f"MCP tool '{tool.name}' skipped: a tool with that name already exists")
                            continue
                        if existing is not None and existing.group == f"mcp:{server}":
                            registry.unregister(tool.name)
                        try:
                            registry.register(tool)
                        except ValueError:
                            print(f"MCP tool '{tool.name}' skipped: a tool with that name already exists")
                            continue
                        accepted.append(tool.name)
                    published[server] = accepted

                bridge = MCPBridge(mcp_config, skip=skip, extra_servers=plugin_servers,
                                   on_tools=publish)
                if hasattr(bridge, "start_background"):
                    # The helper must exist before an asynchronous server can
                    # publish deferred tools; it discovers the catalog live.
                    if registry.get("tool_search") is None:
                        from lingxi.tools.discovery import make_tool_search_tool

                        registry.register(make_tool_search_tool(registry))
                    registry.mcp_bridge = bridge  # close() must see it even if start fails
                    bridge.start_background()
                else:
                    # Test doubles and older bridges expose only start().
                    for t in bridge.start():
                        if registry.get(t.name) is not None:
                            print(f"MCP tool '{t.name}' skipped: a tool with that name already exists")
                            continue
                        registry.register(t)
            except Exception as exc:
                # A broken or slow server must not stop Lingxi from starting
                # with its local tools.
                print(f"MCP tools unavailable: {type(exc).__name__}: {exc}")
                try:
                    if bridge is not None:
                        bridge.close()
                except Exception:
                    pass
            else:
                registry.mcp_bridge = bridge  # so Lingxi.close() can stop the servers
                if (not hasattr(bridge, "start_background")
                        and registry.has_deferred() and registry.get("tool_search") is None):
                    from lingxi.tools.discovery import make_tool_search_tool

                    registry.register(make_tool_search_tool(registry))

    return registry
