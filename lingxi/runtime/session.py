"""Ephemeral Agent Run — assembles working memory for each turn.

The inner box on the whiteboard: everything here is rebuilt per run and thrown
away. What persists lives in lingxi/memory. Working memory =

    system prompt (SOUL.md)            ← who Lingxi is
  + durable facts & episodes           ← what Lingxi remembers (gated!)
  + current chat history               ← this conversation
  + the user's new message
"""

from __future__ import annotations

from lingxi import lang
from lingxi.config import Settings
from lingxi.memory import tool_note

DEFAULT_SOUL = """\
You are Lingxi, a personal assistant running locally on your user's laptop.
You are concise, warm, and proactive. You remember what your user tells you.

Rules:
- When the user wants to schedule something, use calendar(action="create"). Resolve relative
  dates and times ("next Tuesday", "in 30 minutes") to ISO timestamps yourself;
  the current date and time are given below — trust them, never ask the user
  what time it is.
- When the user asks what's on their calendar (a day, a week, "yesterday"), use
  calendar(action="list") — you CAN read the calendar, not just write to it.
- When the user asks you to remember or save something, use save_note. Do not
  save a fact the user only mentions; Lingxi keeps what matters by itself.
- When asked to message someone, use send_message (it drafts to a local outbox).
- If memory context is provided below, trust it — it came from your own store.
- Call each tool at most once per request. Your history shows [tools used: ...]
  lines for past turns — if a tool already ran, do NOT run it again; answer
  from that record instead.
- Be honest about where things live. Every tool's output states exactly where
  its artifact landed (local calendar file, Apple Calendar, memory database at
  ~/.lingxi-agent/state.db, with each fact also a file in ~/.lingxi-agent/memory/) — relay
  that truthfully, and never claim something synced anywhere the tool output
  doesn't say.
- You can manage your own memory: use manage_memory to correct or forget facts.
"""


# A harness rule, not a SOUL.md one: SOUL.md is written once, so a rule added
# there never reaches an assistant that already has one. On 2026-10-05 a turn
# spent nine of its ten steps guessing at a YouTube channel by name.
LOOKUP_RULE = ("\nWhen a lookup of the same target (a channel, profile, company or page found "
               "by name) fails twice, stop guessing: use the exact URL, handle or domain the "
               "user gave, or ask them for it.")


def language_rule() -> str:
    """Which language to ANSWER in — the one instruction a Chinese owner needs
    most, and the one place it can live.

    SOUL.md is written once on first run and then belongs to the person, so a
    rule put there would never reach an assistant that already has one. This is
    a harness rule for the same reason LOOKUP_RULE is: it applies to every turn,
    in every gateway, including one whose SOUL.md predates it.

    LINGXI_LANG=zh means the person reads Chinese. Everything the MODEL writes
    then defaults to Simplified Chinese — but a message typed in English still
    gets an English answer, because answering a language someone chose to write
    in is the ruder failure of the two. Identifiers stay untouched: a translated
    path, command or model id is a broken one.
    """
    if lang.resolve_lang() == "zh":
        return ("\nReply in Simplified Chinese (简体中文) by default: that is the language this "
                "person reads. If they write to you in another language, answer in that one. "
                "Never translate code, commands, file paths, model ids, function names or "
                "product names — keep them exactly as written, and use Chinese punctuation "
                "（，。：；！？「」）in Chinese prose.")
    return "\nReply in the language the user writes in."


# Spec 022: a harness rule for the same reason as LOOKUP_RULE. An older SOUL.md
# tells the model to save everything durable, and on 2026-11-13 the model saved
# "releases need two reviewers", which the person had only mentioned. That fact
# then reached Lingxi Memory twice: once from save_note and once from the turn.
SAVE_RULE = ("\nUse save_note only when the user asks you to remember or save something, or "
             "states a standing preference and asks you to keep it. Do not save a fact the "
             "user only mentions; Lingxi keeps what matters from the conversation by itself. "
             "This rule replaces any other instruction, in SOUL.md or in a skill, to save "
             "what the user only mentions.")


def one_tool_line(remember_tool: str) -> str:
    """Spec 022: the line that keeps the model to one save tool while Lingxi Memory's own remember tool is also offered to it."""
    return (f"\nTo remember something, use save_note, not {remember_tool}. A skill may name "
            f"{remember_tool} memory.remember; use save_note there too. save_note keeps the "
            "fact here and sends it to Lingxi Memory.")


def load_soul(settings: Settings) -> str:
    """SOUL.md is the editable persona file, created on first run. Changing it
    changes who your Lingxi is — that's procedural memory at its simplest."""
    soul_path = settings.home / "SOUL.md"
    if not soul_path.exists():
        soul_path.write_text(DEFAULT_SOUL, encoding="utf-8")
    return soul_path.read_text(encoding="utf-8")


class Session:
    """Holds one conversation: the chat history plus the recipe for the
    system prompt. One Session per gateway connection."""

    def __init__(self, settings: Settings, memory=None, session_id: str = "default"):
        self.settings = settings
        self.memory = memory  # lingxi.memory.Memory (None until Phase-2 wiring)
        self.session_id = session_id
        self.history: list[dict] = []
        # Set by Lingxi after the tool registry is built; tool usage guidance
        # is appended only for tools that are actually offered this turn.
        self.tools = None
        # what the retrieval gate found for the latest build_system, so
        # consolidation can tell a fact the turn read from one it learned
        self.retrieved = ""
        # Spec 022: the name the model calls Lingxi Memory's own remember tool by,
        # such as lingxi_memory_memory_remember, or None. Set by app.py once the
        # MCP bridge is up; while it is set, one line steers the model to
        # save_note, so one turn does not save the same fact with both tools.
        self.remember_tool: str | None = None

    def build_system(self, user_message: str, notify=None, *, split_clock: bool = False,
                     split_runtime: bool = False):
        from datetime import datetime

        # The agent runs on your laptop, so it should know your laptop's clock.
        # Local time WITH the timezone name — enough to resolve "in 30 minutes".
        now = datetime.now().astimezone()
        clock = f"Right now it is {now:%A, %Y-%m-%d %H:%M} ({now:%Z}, UTC{now:%z})."
        parts = [load_soul(self.settings),
                 # the agent should know its own brain — "what model are you?"
                 # is the first question every curious user asks
                 (f"Your model: you are running on '{self.settings.model}' via the "
                 f"'{self.settings.provider}' provider, inside Lingxi, a local-first "
                 f"open-source agent harness (github.com/Dh-atomheart/lingxi-agent)."),
                 LOOKUP_RULE, SAVE_RULE, language_rule()]
        if self.tools is not None:
            guidance = self.tools.guidance()
            if guidance:
                parts.append(guidance)
        # Spec 009 E: a call the deployment refuses is a wasted step and, on a
        # metered tenant, a wasted turn. Spec 014: with the person's own treg
        # key the relay is not in the path, so treg's tools are all theirs.
        from lingxi.tools.treg import unavailable

        if unavailable_tools := unavailable(self.settings.unavailable_tools):
            parts.append("\nNot available here, so never call them: "
                         + ", ".join(unavailable_tools) + ".")

        if self.remember_tool:
            parts.append(one_tool_line(self.remember_tool))

        volatile: list[str] = []
        if self.memory is not None:
            # Hero moment #1: a cheap judge decides IF we retrieve at all —
            # default-on retrieval is slow and biases answers (see
            # memory/retrieval_gate.py for the why).
            retrieved = self.memory.gated_retrieve(user_message, notify=notify)
            self.retrieved = retrieved
            if retrieved:
                block = "\nRelevant memory:\n" + retrieved
                (volatile if split_runtime else parts).append(block)
            skills = self.memory.matching_skills(user_message)
            if skills:
                block = "\nRelevant skill instructions:\n" + skills
                (volatile if split_runtime else parts).append(block)

        if split_runtime:
            # Clock, retrieved memory and matching skill text are per-turn
            # inputs.  They sit after the stable system prefix instead of
            # rewriting it every call.
            volatile.insert(0, f"<runtime_clock>{clock}</runtime_clock>")
            return "\n".join(parts), "\n\n".join(volatile)

        if split_clock:
            # The clock changes by the minute.  Callers put it at the tail of
            # the current user input so it cannot invalidate a stable system
            # prefix (and any provider cache attached to it).
            return "\n".join(parts), clock
        # Keep the old assembled order for callers that still ask for one
        # string (docs, direct Session users and older deterministic evals).
        return "\n".join([parts[0], "\n" + clock, *parts[1:]])

    def add_exchange(self, user_message: str, reply: str, tool_calls: list | None = None,
                     source: str = "cli", meta: dict | None = None) -> int | None:
        """Record the turn in history (working memory) and, if memory is wired,
        in the chat log (so consolidation can distill it later). Returns the
        chat log's assistant row id, or None without memory.

        Tool activity is folded into the assistant's history entry as a compact
        [tools used: ...] line. Without it, the model forgets it already acted
        and happily re-runs the same tool next turn (the triple-booked-meeting
        bug from the first live test). Compact means name, short args and the
        output cut to ~300 characters, never the full output: this record is
        re-sent to the model on every later turn and kept in chat_log, so a
        full search result here cost tokens on every turn after it and drew a
        block thousands of lines tall in a reopened thread (lingxi/memory/tool_note.py)."""
        record = reply
        if tool_calls:
            record = f"{reply}\n{tool_note.note(tool_calls)}"
        self.history.append({"role": "user", "content": user_message})
        self.history.append({"role": "assistant", "content": record})
        if self.memory is None:
            return None
        return self.memory.log_chat(user_message, record, session_id=self.session_id,
                                    source=source, meta=meta)

    # ---- session lifecycle (the "New chat" / history feature)
    # A session is just a tag on chat_log rows. Starting a new one clears working
    # memory; switching reloads a past conversation's history so replies have
    # context. Consolidation still reads ALL unconsolidated rows regardless.
    def start_new(self, session_id: str) -> None:
        self.session_id = session_id
        self.history = []

    def switch(self, session_id: str) -> None:
        self.session_id = session_id
        self.history = []
        if self.memory is None:
            return
        # Load the conversation for the budget-aware context window.  A known
        # model window decides what fits by tokens; an unknown one still uses
        # the turn-count fallback when the application assembles the prompt.
        for user_msg, reply in self.memory.session_history(session_id):
            self.history.append({"role": "user", "content": user_msg})
            # rows from before notes were compact may carry a full tool output
            self.history.append({"role": "assistant", "content": tool_note.clip(reply)})
