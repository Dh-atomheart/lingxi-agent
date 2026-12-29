---
name: new-tool
description: Add a new tool to Lingxi the right way — schema, safe execution, deterministic eval, honest output. Use when adding or modifying agent tools or when the user asks for a new capability.
---

## Procedure

1. First try the footprint ladder: an existing tool action, a skill, a CLI or an
   MCP connector. Only add a built-in tool when it earns a place in the default
   loadout; otherwise register it behind an explicit group/switch.
2. One file per tool in `lingxi/tools/`, exposing `make_tool(...) -> Tool`.
   Tools are declarations plus a handler: use `group`, `exposure`
   (`direct|deferred|hidden`), `read_only`, `destructive`, `open_world`,
   `concurrency_safe`, `timeout_s`, `max_result_chars` and a compact
   `guidance` line. New handlers take `(args, ctx)` with `wants_context=True`;
   legacy `fn(**kwargs)` still works.
3. The tool function must be:
   - **Idempotent** where repeat calls could occur (check-before-insert, like
     create_event's title+start guard).
   - **Honest in its return string**: say exactly where the artifact went
     (file path, table) and how the user can see it. Never imply effects the
     tool doesn't have.
   - **Local-first by default**: write to `.lingxi-agent/` or state.db; real external
     services go behind env-gated adapters.
   - Return `ToolOutput(text=..., ok=True/False, error_code=...)` when the
     result is known; do not make the registry guess from prose.
4. Register it in the single `builtin_tools(...)` factory list in
   `lingxi/tools/__init__.py`; the dashboard catalog reads that same list.
   Legacy names use `registry.alias(...)` and stay out of `schemas()`.
5. Add deterministic eval coverage in `evals/deterministic/`:
   - offline: scripted client fires the tool → assert the artifact (DB row/file)
   - a dataset case in `evals/dataset.jsonl` for the live tier
   - validation before side effects, explicit failure kind, and a hidden alias
     if an old name is replaced.
6. Put usage guidance on `Tool.guidance` (appended only while the tool is
   visible) or in a skill under `skills/`; keep `DEFAULT_SOUL` to persona and
   durable user preferences.
7. Check scope first: the repo ships flagship-task tools only. New capabilities
   beyond scheduling/notes/messages should be discussed before building.
