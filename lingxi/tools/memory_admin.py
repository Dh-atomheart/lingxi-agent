"""Tools that let the agent manage its OWN memory — so it feels like a personal
assistant that learns, not a black box. Three tools:

  manage_memory  — search / update / delete facts and episodes (the CRUD)
  update_soul    — append a durable behaviour rule to SOUL.md (its persona)
  create_skill   — write a new SKILL.md, so the agent builds its own procedures

Everything writes to the same local files the dashboard shows; nothing leaves
the machine. update_soul is append-only (the agent can't delete its own honesty
rules); a human does full rewrites in the dashboard.
"""

from __future__ import annotations

import re

from lingxi.memory import bundled_skill_dirs
from lingxi.memory.procedural.loader import _parse_text
from lingxi.tools.registry import Tool, ToolOutput

SOUL_MAX = 8000
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{1,40}$")


def _fact_id(store, value):
    """Use the store's declared id semantics; never guess by digit shape.

    SQLite's adapter can translate a numeric string to its integer row id.
    Hosted ids remain strings even when they happen to contain only digits.
    The fallback keeps old third-party test doubles compatible.
    """
    opaque = getattr(store, "opaque_ids", None)
    if opaque is True:
        return str(value)
    if opaque is False and isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    if opaque is False:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return value


def make_manage_memory_tool(memory) -> Tool:
    facts = memory.facts
    episodes = memory.episodes

    def manage_memory(action: str, kind: str = "fact", id: str | int = "",
                      query: str = "", content: str = "", subject: str = "") -> str | ToolOutput:
        action = (action or "").lower()
        if action == "search":
            if kind == "episode":
                rows = episodes.list(200)
                if query:
                    rows = [r for r in rows if query.lower() in r["summary"].lower()]
                return ToolOutput(
                    text="\n".join(
                        f"#{r['id']} ({r['happened_at']}) {r['summary']}" for r in rows[:8]
                    ) or "no episodes",
                    ok=True)
            # No hasattr guard. It used to read
            #   facts.search_with_ids(...) if hasattr(...) else []
            # which looked defensive and was the opposite: on a backend missing
            # the method, the agent got [] and told the user "no matching
            # facts" while the facts sat in the database. Every FactStore now
            # has to declare this method (semantic/base.py) and prove it
            # (test_fact_store_conformance.py), so a real absence should be a
            # loud AttributeError, not a confident wrong answer.
            rows = facts.search_with_ids(query, 8)
            return ToolOutput(
                text="\n".join(
                    f"#{r['id']} [{r['subject']}] {r['content']}" for r in rows
                ) or "no matching facts",
                ok=True)
        if action == "update":
            if kind != "fact":
                text = "Only facts can be updated (episodes are historical)."
                return ToolOutput(text=text, ok=False, error=text)
            if not str(content or "").strip():
                text = "update needs non-empty content; the existing fact was left unchanged."
                return ToolOutput(text=text, ok=False, error=text)
            if id is None or id == "":
                text = "update needs an id (search first)."
                return ToolOutput(text=text, ok=False, error=text)
            ok = facts.update(_fact_id(facts, id), content, subject or None)
            if ok:
                return ToolOutput(text=f"Updated fact #{id}.", ok=True)
            text = f"No fact with id {id}."
            return ToolOutput(text=text, ok=False, error=text)
        if action == "delete":
            if kind == "episode":
                # sqlite ids are ints; notion page ids are UUID strings — coerce by shape.
                rid = _fact_id(episodes, id)
                if episodes.delete(rid):
                    return ToolOutput(text=f"Deleted episode #{id}.", ok=True)
                text = f"No episode with id {id}."
                return ToolOutput(text=text, ok=False, error=text)
            if facts.delete(_fact_id(facts, id)):
                return ToolOutput(text=f"Deleted fact #{id}.", ok=True)
            text = f"No fact with id {id}."
            return ToolOutput(text=text, ok=False, error=text)
        text = "action must be one of: search, update, delete"
        return ToolOutput(text=text, ok=False, error=text)

    return Tool(
        name="manage_memory",
        description=(
            "Search, correct, or delete the user's long-term memory (facts and episodes). "
            "ALWAYS search first to get the id, then update or delete that id. "
            "Use when the user says something you remember is wrong or should be forgotten."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["search", "update", "delete"]},
                "kind": {"type": "string", "enum": ["fact", "episode"]},
                "id": {"type": ["integer", "string"], "description": "id from search"},
                "query": {"type": "string"},
                "content": {"type": "string"},
                "subject": {"type": "string"},
            },
            "required": ["action"],
        },
        fn=manage_memory,
        group="self-management",
        read_only=lambda args: str(args.get("action") or "").lower() == "search",
        destructive=lambda args: str(args.get("action") or "").lower() == "delete",
        validate=lambda args, ctx: (
            "action must be search, update or delete"
            if str(args.get("action") or "").lower() not in ("search", "update", "delete")
            else None),
        guidance=("\nUse manage_memory to search, correct or delete a stored fact or episode; "
                  "search first to get its id."),
    )


def make_update_soul_tool(settings) -> Tool:
    from lingxi.runtime.session import load_soul

    def update_soul(rule: str) -> str:
        rule = rule.strip().lstrip("-").strip()
        if not rule:
            return "Nothing to add."
        path = settings.home / "SOUL.md"
        text = load_soul(settings)  # ensures the file exists
        if len(text) > SOUL_MAX:
            return "SOUL.md is at its size limit — edit it in the dashboard instead."
        if "## Learned rules" not in text:
            text = text.rstrip() + "\n\n## Learned rules\n"
        text = text.rstrip() + f"\n- {rule}\n"
        path.write_text(text, encoding="utf-8")
        return f"Noted, I'll remember to: {rule}"

    return Tool(
        name="update_soul",
        description=(
            "Save a durable rule about how you should behave for this user (their "
            "preferences and standing instructions). Appends to your persona; takes "
            "effect next turn. Use when the user tells you how they want you to act."
        ),
        input_schema={
            "type": "object",
            "properties": {"rule": {"type": "string", "description": "one behaviour rule, imperative"}},
            "required": ["rule"],
        },
        fn=update_soul,
        group="self-management",
        guidance=("\nUse update_soul only when the user asks to save a standing behaviour rule; "
                  "it appends to SOUL.md."),
    )


def make_create_skill_tool(settings, memory) -> Tool:
    def create_skill(name: str, description: str, body: str) -> str:
        name = (name or "").strip().lower().replace(" ", "-")
        if not _SLUG.match(name):
            return "Skill name must be a short slug like 'weekly-review' (lowercase, hyphens)."
        dest = settings.home / "skills" / name / "SKILL.md"
        # never silently overwrite an existing skill (built-in or user)
        if dest.exists() or any((d / name / "SKILL.md").exists() for d in bundled_skill_dirs()):
            return f"A skill named '{name}' already exists — pick another name."
        text = f"---\nname: {name}\ndescription: {description.strip()}\n---\n\n{body.strip()}\n"
        if _parse_text(text, dest) is None:
            return "That didn't validate — description must be present and non-trivial."
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf-8")
        memory.skills.refresh()  # live this session
        return f"Created skill '{name}'. It will trigger on: {description.strip()}"

    return Tool(
        name="create_skill",
        description=(
            "Write a new reusable skill (a SKILL.md the agent loads when relevant) so you "
            "can repeat a workflow the user taught you. Only call this after the user agrees. "
            "body = step-by-step instructions; description = when to use it (include trigger words)."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "short slug, e.g. weekly-review"},
                "description": {"type": "string", "description": "one line: what it does and when to use it"},
                "body": {"type": "string", "description": "the step-by-step instructions (markdown)"},
            },
            "required": ["name", "description", "body"],
        },
        fn=create_skill,
        group="self-management",
        guidance=("\nUse create_skill only after the user agrees to save a reusable workflow."),
    )
