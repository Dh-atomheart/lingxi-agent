"""Configuration — every knob is an env var, documented in .env.example.

No settings framework: a dataclass read once at startup. If you can read this
file, you know everything Lingxi can be configured to do.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple

from dotenv import find_dotenv, load_dotenv

# The names, never the values, that were set before any .env loaded. Once the
# files below have loaded, os.environ cannot say where a value came from, and
# the setup page has to say whether a model key came from the environment or
# from a file (spec 013).
STARTUP_ENV_NAMES = frozenset(name for name, value in os.environ.items() if value)


def _load_env() -> str:
    """Find the user's .env the way the user expects: from where they ARE.

    Bare `load_dotenv()` searches upward from the file that called it, not from
    the working directory. Inside a git checkout that is invisible — config.py
    lives in the project, so walking up from it lands on the project's .env and
    everything works. Installed from PyPI it walks up from site-packages,
    reaches the filesystem root, and finds nothing: the user stands in a folder
    holding a perfectly good .env and Lingxi reports "No API key". Reported from
    a clean install on 2026-07-31, from inside the repo folder itself.

    usecwd=True is the whole fix. The walk upward is kept on purpose, so
    running `lingxi` from a subdirectory of your project still finds the .env at
    its root — the same rule git, npm and pytest already taught everyone.

    Returns the path that was loaded (empty string if none) so `lingxi connections`
    and the first-run error can say WHICH file was read, rather than leaving
    people guessing between three .env files.
    """
    path = find_dotenv(usecwd=True)
    if path:
        load_dotenv(path)
    return path


DOTENV_PATH = _load_env()


class HomeChoice(NamedTuple):
    """Where Lingxi keeps its state, and which rule chose it."""
    path: Path
    rule: str   # "LINGXI_HOME", "legacy" (a folder's ./.lingxi) or "global" (~/.lingxi-agent)


# Printed to people with a legacy ./.lingxi. It copies the folder's contents, not
# the folder: `cp -R ./.lingxi ~/.lingxi-agent` puts the copy at ~/.lingxi-agent/.lingxi whenever
# ~/.lingxi-agent already exists. It copies, never moves (public hard rule 1).
COPY_COMMAND = "mkdir -p ~/.lingxi-agent && cp -R ./.lingxi-agent/. ~/.lingxi-agent/"
COPY_COMMAND_WINDOWS = (
    'New-Item -ItemType Directory -Force "$HOME\\.lingxi-agent" | Out-Null; '
    'Get-ChildItem -LiteralPath ".\\.lingxi-agent" -Force | '
    'Copy-Item -Destination "$HOME\\.lingxi-agent" -Recurse -Force'
)


def copy_command(windows: bool | None = None) -> str:
    """The copy-contents command for this platform, leaving the original intact."""
    if windows is None:
        windows = os.name == "nt"
    return COPY_COMMAND_WINDOWS if windows else COPY_COMMAND


def resolve_home(env: Mapping[str, str] | None = None, cwd: Path | None = None,
                 user_home: Path | None = None) -> HomeChoice:
    """Lingxi's home is decided by the first rule that matches (spec 002):

    1. LINGXI_HOME is set: use it.
    2. ./.lingxi-agent/state.db exists and ~/.lingxi-agent/state.db does not: keep using the
       folder's ./.lingxi. A person's older memory answers until they copy it.
    3. Otherwise: ~/.lingxi-agent, so the same assistant answers from every folder.

    Rule 2 checks for ~/.lingxi-agent/state.db, not for the ~/.lingxi-agent folder. A ~/.lingxi-agent
    holding unrelated files must not hide a person's real memory, and copying
    the old folder creates state.db, so the copy is what moves them over.
    """
    env = os.environ if env is None else env
    cwd = Path.cwd() if cwd is None else cwd
    user_home = Path.home() if user_home is None else user_home
    if env.get("LINGXI_HOME"):
        return HomeChoice(Path(env["LINGXI_HOME"]), "LINGXI_HOME")
    legacy, global_home = cwd / ".lingxi-agent", user_home / ".lingxi-agent"
    if (legacy / "state.db").exists() and not (global_home / "state.db").exists():
        return HomeChoice(legacy, "legacy")
    return HomeChoice(global_home, "global")


def home_notice(cwd: Path | None = None, user_home: Path | None = None,
                env: Mapping[str, str] | None = None) -> str:
    """The one line people with a legacy ./.lingxi see at startup, or ""."""
    cwd = Path.cwd() if cwd is None else cwd
    choice = resolve_home(env=env, cwd=cwd, user_home=user_home)
    legacy = cwd / ".lingxi-agent"
    if choice.rule == "legacy":
        return ("Lingxi is using ./.lingxi-agent (your memory from before v0.2). To move it to "
                f"~/.lingxi-agent, where Lingxi looks from any folder: {copy_command()}")
    if (choice.rule == "global" and (legacy / "state.db").exists()
            and legacy.resolve() != choice.path.resolve()):
        return ("Lingxi is using ~/.lingxi-agent and ignoring ./.lingxi-agent in this folder, which holds "
                "older memory. Nothing in it was moved or deleted.")
    return ""


def describe_home(choice: HomeChoice) -> str:
    """One line for `lingxi connections`: the resolved home and why."""
    why = {"LINGXI_HOME": "set by LINGXI_HOME",
           "legacy": "older memory in this folder, used until you copy it",
           "global": "the default"}[choice.rule]
    return f"{choice.path.resolve()} ({why})"


def _load_home_env() -> str:
    """Load <home>/.env, so a global install finds its key from any folder.

    The working directory's .env loads first (_load_env above) and may set
    LINGXI_HOME, so the home is resolved after it. This file loads last and never
    overrides a value already set: a project's own .env always wins. Lingxi reads
    no .env outside these two places.

    Returns the path that was loaded, or "" when there is none or it is the
    same file the working directory already supplied.
    """
    path = resolve_home().path / ".env"
    if not path.is_file():
        return ""
    if DOTENV_PATH and Path(DOTENV_PATH).resolve() == path.resolve():
        return ""
    load_dotenv(path, override=False)
    return str(path)


HOME_DOTENV_PATH = _load_home_env()


def env_write_target(cwd: Path | None = None, env: Mapping[str, str] | None = None,
                     user_home: Path | None = None) -> tuple[Path, bool]:
    """The one .env every dashboard save writes to, and whether it is <home>/.env
    (spec 013). Pure: it creates nothing.

    A save goes where the next start reads it first. When a .env is found from
    the working directory upward, that file wins over <home>/.env (spec 002),
    so a value written to the home file would be hidden by any line the
    project's file already holds. When no such file exists, the save goes to
    <home>/.env, so Lingxi finds it from every folder.
    """
    cwd = Path.cwd() if cwd is None else cwd
    if found := find_env_upward(cwd):
        return Path(found), False
    return resolve_home(env=env, cwd=cwd, user_home=user_home).path / ".env", True


def env_write_path() -> Path:
    """env_write_target() for a save that is about to happen: the home folder is
    created if it is missing. The file itself is created by the first save:
    python-dotenv's set_key writes through a temporary file, so a new .env
    starts with mode 600."""
    path, _ = env_write_target()
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


MEMORY_MODES = ("agent", "plugin", "off")


def _memory_mode(raw: str) -> str:
    """A LINGXI_MEMORY_MODE value, or "" for unset and for anything else. An
    unknown value counts as no choice, so a typo shows the prompt again
    instead of silently turning Lingxi Memory off.

    `hook` was reserved for hosted and never called session.hook (spec 021).
    It reads as `agent`, which is what it always did, so a .env or a tenant
    that holds it is not asked the first-run question again."""
    value = raw.strip().lower()
    if value == "hook":
        return "agent"
    return value if value in MEMORY_MODES else ""


def find_env_upward(start: Path) -> str:
    """The nearest .env in `start` or a folder above it, or "". This is the
    walk find_dotenv(usecwd=True) makes from the working directory, with the
    starting folder passed in so the evals can point it anywhere."""
    for folder in (start, *start.parents):
        candidate = folder / ".env"
        if candidate.is_file():
            return str(candidate)
    return ""


@dataclass
class Settings:
    # --- LLM: pick a provider, set its key. See lingxi/loop/models.py PROVIDERS.
    provider: str = field(default_factory=lambda: os.getenv("LINGXI_PROVIDER", "anthropic"))
    # Explicit overrides (optional): key, endpoint, and model ids. Left empty,
    # the provider's own key env var and default models are used.
    # Keep credentials out of dataclass repr()/logs. Code that needs the key
    # passes the attribute to a transport explicitly.
    api_key: str = field(default_factory=lambda: os.getenv("LINGXI_API_KEY", ""), repr=False)
    base_url: str | None = field(default_factory=lambda: os.getenv("LINGXI_BASE_URL") or None)
    model: str = field(default_factory=lambda: os.getenv("LINGXI_MODEL", ""))
    # Cheap model used by the retrieval gate and the consolidation summarizer.
    small_model: str = field(default_factory=lambda: os.getenv("LINGXI_SMALL_MODEL", ""))
    # Providers the user turned off in the dashboard (comma-separated ids).
    # Disabled providers are hidden from pickers/switchers; the ACTIVE provider
    # can't be disabled (guarded in integrations.apply_provider_disabled).
    disabled_providers: frozenset[str] = field(default_factory=lambda: frozenset(
        p.strip() for p in os.getenv("LINGXI_DISABLED_PROVIDERS", "").split(",") if p.strip()))

    # --- Home: where Lingxi keeps its state (memory DB, calendar, outbox, traces).
    # ~/.lingxi-agent by default, so the same assistant answers from every folder; a
    # folder's older ./.lingxi keeps answering until it is copied. resolve_home()
    # above has the rules. Every file Lingxi writes is in it, so you can look.
    home: Path = field(default_factory=lambda: resolve_home().path)

    # --- Loop guardrails
    # 15, not 10: a research turn that fails a lookup or two and then fetches
    # per item (five videos' comments) needs more than ten steps. Hitting the
    # limit no longer loses the turn either way: the loop makes one tools-off
    # call for an answer from what it gathered (lingxi/loop/agent.py).
    max_iterations: int = field(default_factory=lambda: int(os.getenv("LINGXI_MAX_ITERATIONS", "15")))
    # Headroom matters for REASONING models (kimi-k3, gpt-5.x, gemini-*-pro):
    # they spend output tokens thinking before the answer, so a low cap makes
    # them hit stop_reason=max_tokens mid-thought and return an EMPTY reply
    # (watched kimi-k3 do exactly that at 2048). 8192 leaves room to think AND
    # answer; it's a ceiling, not a target, so efficient models still cost the same.
    max_tokens: int = field(default_factory=lambda: int(os.getenv("LINGXI_MAX_TOKENS", "8192")))
    # Working memory is a SLIDING WINDOW (like context RAM): only the last N
    # turns go into the prompt. Older turns aren't lost — they're in state.db,
    # distilled into facts by consolidation, and pulled back by the retrieval
    # gate when relevant. Without this cap a long thread (esp. the always-on
    # Telegram session) resends its whole history every turn until it explodes.
    history_turns: int = field(default_factory=lambda: int(os.getenv("LINGXI_HISTORY_TURNS", "12")))
    # Scale history/tool-result/trim budgets from a model's declared context
    # window. Off keeps the historical fixed values for an exact A/B rollback.
    adaptive_context: bool = field(
        default_factory=lambda: os.getenv("LINGXI_ADAPTIVE_CONTEXT", "1").strip().lower()
        not in ("0", "false", "no", "off")
    )
    # Tools a deployment does not offer, comma-separated as the model names
    # them (<server>_<tool> for MCP). The system prompt says not to call them.
    # Empty on a laptop; a hosted container is started with treg's balance and
    # resources_list here, which the relay refuses by design (spec 009 E).
    # A treg key of the person's own lifts treg's two (spec 014, treg.unavailable).
    unavailable_tools: tuple[str, ...] = field(default_factory=lambda: tuple(
        t.strip() for t in os.getenv("LINGXI_UNAVAILABLE_TOOLS", "").split(",") if t.strip()))

    # --- Memory
    # Consolidate (distill chats into durable facts) only after N new exchanges.
    consolidate_every: int = field(default_factory=lambda: int(os.getenv("LINGXI_CONSOLIDATE_EVERY", "6")))
    # Where the person's memory lives (spec 020). "agent": this agent sends each
    # kept fact to Lingxi Memory. "plugin" (spec 021): the Lingxi plugin is
    # installed, its Stop hook sends each turn, and Lingxi Memory's server
    # extracts from it, so consolidation keeps facts here and sends none of a
    # captured turn's facts; a paused turn's facts it sends itself (spec 021
    # amendment E2).
    # "off": Lingxi Memory is never connected. "" means the person has not
    # chosen yet, and Lingxi behaves as it did before the choice existed: it
    # connects Lingxi Memory only if mcp.json names it. "hook" reads as "agent".
    memory_mode: str = field(default_factory=lambda: _memory_mode(os.getenv("LINGXI_MEMORY_MODE", "")))
    retrieval_top_k: int = field(default_factory=lambda: int(os.getenv("LINGXI_RETRIEVAL_TOP_K", "4")))
    # 'sqlite' (default, zero setup) or 'supabase' (pgvector upgrade path — see launch-rag).
    semantic_store: str = field(default_factory=lambda: os.getenv("LINGXI_SEMANTIC_STORE", "sqlite"))
    # Where episodes live: 'sqlite' (default, zero setup), 'notion' (a database
    # there) or 'markdown' (a folder of dated notes — an Obsidian vault; set
    # LINGXI_EPISODIC_DIR to the folder, which must be its own).
    episodic_store: str = field(default_factory=lambda: os.getenv("LINGXI_EPISODIC_STORE", "sqlite"))

    # --- Tools
    # Sync created events into Apple Calendar (a dedicated "Lingxi" calendar)
    # via AppleScript. Opt-in because it writes to your real calendar app.
    apple_calendar: bool = field(
        default_factory=lambda: os.getenv("LINGXI_APPLE_CALENDAR", "") in ("1", "true", "yes")
    )
    # Mirror locally-created events to Google Calendar. SQLite + ICS remain the
    # source of truth; this is only an opt-in write target.
    google_calendar: bool = field(
        default_factory=lambda: os.getenv("LINGXI_GOOGLE_CALENDAR", "") in ("1", "true", "yes")
    )
    google_calendar_id: str = field(
        default_factory=lambda: os.getenv("LINGXI_GOOGLE_CALENDAR_ID", "") or "primary"
    )
    # Give the agent read/write access to Apple Calendar, Mail, Reminders, Notes
    # (macOS; first use triggers the system Automation permission prompts).
    apple_tools: bool = field(
        default_factory=lambda: os.getenv("LINGXI_APPLE_TOOLS", "") in ("1", "true", "yes")
    )
    # Low-frequency self-authoring tools (update_soul, create_skill). They
    # change the agent's own persona/procedures, so they are opt-in rather
    # than paying schema cost on every turn.
    authoring_tools: bool = field(
        default_factory=lambda: os.getenv("LINGXI_AUTHORING_TOOLS", "") in ("1", "true", "yes")
    )
    # Read-only GitHub access through the `gh` CLI's own auth (no token here).
    # Off by default and deliberately so: every registered tool ships in every
    # prompt, and reading PRs is maintainer capability, not assistant capability.
    # The gather workflow calls lingxi/tools/github.py as a library and does NOT
    # need this on — the switch only decides whether the MODEL can reach it.
    gh_tool: bool = field(
        default_factory=lambda: os.getenv("LINGXI_GH_TOOL", "") in ("1", "true", "yes")
    )
    # owner/name to assume when a call omits it — for when Lingxi runs outside a
    # checkout, where `gh` has no remote to infer from.
    gh_repo: str = field(default_factory=lambda: os.getenv("LINGXI_GH_REPO", ""))
    # run_command: a real shell, but in a jail. Off by default because a
    # terminal is a capability a person asks for, not one they discover in a
    # prompt — and because every registered tool costs schema tokens on every
    # single turn.
    shell_tool: bool = field(
        default_factory=lambda: os.getenv("LINGXI_SHELL_TOOL", "") in ("1", "true", "yes")
    )
    # browse_web: a real Chromium (Playwright). Same argument, plus the tool is
    # simply not registered when Playwright is not installed.
    browser_tool: bool = field(
        default_factory=lambda: os.getenv("LINGXI_BROWSER_TOOL", "") in ("1", "true", "yes")
    )
    # Register the experimental tools (delegate_task -> pi sub-agent, ...). Env is
    # the global switch; the arena sets this per-race so a coding race can hand
    # work to pi WITHOUT flipping it on for the whole process.
    experimental: bool = field(
        default_factory=lambda: os.getenv("LINGXI_EXPERIMENTAL", "") in ("1", "true", "yes")
    )
    # Route every message through the triage graph workflow first (a small model
    # classifies it; trivial messages get a fast small-model reply, real tasks
    # run the normal loop as a graph node). Any failure anywhere fails open to
    # the plain loop, so this can never make Lingxi worse — only faster/cheaper.
    graph_workflows: bool = field(
        default_factory=lambda: os.getenv("LINGXI_GRAPH_WORKFLOWS", "") in ("1", "true", "yes")
    )

    # --- Optional gateway
    telegram_token: str = field(default_factory=lambda: os.getenv("TELEGRAM_BOT_TOKEN", ""))
    whatsapp_token: str = field(default_factory=lambda: os.getenv("WHATSAPP_TOKEN", ""))
    whatsapp_phone_number_id: str = field(
        default_factory=lambda: os.getenv("WHATSAPP_PHONE_NUMBER_ID", "")
    )

    # --- Tracing (JSONL always; OTel exports if an endpoint is set)
    otel_endpoint: str = field(
        default_factory=lambda: os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
    )

    def ensure_home(self) -> Path:
        self.home.mkdir(parents=True, exist_ok=True)
        (self.home / "traces").mkdir(exist_ok=True)
        (self.home / "outbox").mkdir(exist_ok=True)
        return self.home


def load_settings() -> Settings:
    return Settings()
