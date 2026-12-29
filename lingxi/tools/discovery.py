"""Find a deferred tool and make it callable on the next model step."""

from __future__ import annotations

from lingxi.tools.registry import Tool, ToolContext, ToolOutput, succeeded


def make_tool_search_tool(registry) -> Tool:
    def search(args: dict, ctx: ToolContext) -> ToolOutput:
        query = " ".join(str(args.get("query") or "").lower().split())
        try:
            limit = max(1, min(int(args.get("limit") or 5), 10))
        except (TypeError, ValueError):
            limit = 5
        candidates = [tool for tool in registry._tools.values()
                      if tool.exposure == "deferred"]
        terms = [term for term in query.split() if term]
        ranked = []
        for tool in candidates:
            haystack = f"{tool.name} {tool.description} {tool.group}".lower()
            score = sum(1 for term in terms if term in haystack)
            if query and query in haystack:
                score += 3
            if score or not terms:
                ranked.append((score, tool.name, tool))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        matches = [item[2] for item in ranked[:limit]]
        if not matches:
            groups = sorted({tool.group for tool in candidates})
            text = ("No deferred tools matched. Available groups: "
                    + ", ".join(groups))
            return succeeded(text, details={"activated": []})
        names = [tool.name for tool in matches]
        if ctx.activate is not None:
            accepted = list(ctx.activate(names))
        else:
            accepted = registry.activate(names)
        lines = [f"{tool.name} — {tool.description.splitlines()[0]} [{tool.group}]"
                 for tool in matches]
        text = ("Matched tools (available on your next call):\n" + "\n".join(lines))
        return succeeded(text, details={"activated": accepted})

    return Tool(
        name="tool_search",
        description=(
            "Find extra tools that are installed but not currently loaded "
            "(for example MCP connector tools). Matched tools become callable "
            "on your next step; search by server name, tool name or task."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "what capability or name to find"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 10},
            },
            "required": ["query"],
            "additionalProperties": False,
        },
        fn=search,
        wants_context=True,
        group="core",
        read_only=True,
        guidance=("\nUse tool_search to find a connector or other deferred tool; "
                  "the matched tools become available on your next step."),
    )
