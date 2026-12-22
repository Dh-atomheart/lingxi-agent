"""The first-run question: keep your memory on Lingxi Memory, or on this machine?

Spec 020 A. A person who has not chosen is asked once, in the terminal (`lingxi`)
or on the dashboard's Overview page. Yes installs the Lingxi plugin, records
`plugin` and signs in (spec 021); when the plugin cannot be installed, it
records `agent` and connects Lingxi Memory directly, as before. "Keep local
only" records `off`. Both are saved as LINGXI_MEMORY_MODE in the same
.env a pasted model key goes to, and neither is asked again. Nothing is sent
before the answer.

A person whose mcp.json, or an installed plugin, already names Lingxi Memory is
not asked: they chose it before, and Lingxi keeps behaving as it did for them.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from lingxi.config import MEMORY_MODES, Settings, env_write_path
from lingxi.tools.lingxi_memory import connect, is_lingxi_memory

WHAT_LEAVES = (
    "Lingxi can keep what it learns in a memory service you run, so your other "
    "agents (Claude Code, Codex, and anything else that speaks MCP) can know it "
    "too. Turning this on installs a plugin that sends each message you type and "
    "each reply Lingxi gives to that server, signed in as you, and on to whatever "
    "extracts memories from them. Each research report and each note you ask "
    "Lingxi to save is sent too. If remembering from conversations is off, Lingxi "
    "sends only the facts it keeps itself. Your files, the commands Lingxi runs "
    "and your model keys are never sent. Nothing is sent anywhere until you set "
    "LINGXI_MEMORY_URL to a server you trust."
)

# 中文版。逐句对应上面：这是隐私说明，少一句「密钥不会发送」就变成了另一种承诺。
WHAT_LEAVES_ZH = (
    "灵犀可以把它学到的东西保存在你自己运行的记忆服务里，这样你的其他智能体"
    "（Claude Code、Codex，以及任何支持 MCP 的工具）也能知道同样的内容。"
    "开启后会安装一个插件：以你的身份登录后，把你输入的每条消息、灵犀的每条回复"
    "发送到那台服务器，再交给负责把它们提炼成记忆的服务。"
    "每份调研报告、以及你让灵犀保存的每条笔记也会一并发送。"
    "如果「从对话中记忆」是关闭的，灵犀只发送它自己保留的事实。"
    "你的文件、灵犀执行的命令，以及你的模型密钥不会被发送。"
    "在你把 LINGXI_MEMORY_URL 指向自己信任的服务器之前，什么都不会发出去。"
)


def what_leaves(lang: str | None = None) -> str:
    """The privacy paragraph in the running UI language."""
    from lingxi.lang import resolve_lang

    return WHAT_LEAVES_ZH if (lang or resolve_lang()) == "zh" else WHAT_LEAVES


# The plugin the first-run question installs (spec 021).
LINGXI_PLUGIN = "lingxi@lingxi-memory"
LINGXI_SERVER = "lingxi_memory"


def already_connected(home: Path) -> bool:
    """Whether mcp.json or an installed plugin already names Lingxi Memory.
    Reads files, opens nothing."""
    from lingxi.plugins import store

    try:
        servers = json.loads((home / "mcp.json").read_text(encoding="utf-8")).get("servers", [])
    except (OSError, ValueError):
        servers = []
    return any(is_lingxi_memory(s) for s in [*servers, *store.servers(home)])


def pending(settings: Settings) -> bool:
    """True while this person has not been asked.

    Only when a memory service is actually configured: with no LINGXI_MEMORY_URL
    there is nothing to sign in to, and a first-run question about a service
    this fork does not host would be asking someone to consent to a thing that
    cannot happen.
    """
    from lingxi.tools.lingxi_memory import URL

    return bool(URL) and settings.memory_mode == "" and not already_connected(settings.home)


def save(mode: str) -> None:
    """Record the choice where a pasted key goes, and in this process."""
    if mode not in MEMORY_MODES:
        raise ValueError(f"memory mode must be one of {MEMORY_MODES}, not {mode!r}")
    from dotenv import set_key

    set_key(str(env_write_path()), "LINGXI_MEMORY_MODE", mode)
    os.environ["LINGXI_MEMORY_MODE"] = mode


def apply(mode: str, home: Path) -> str:
    """Record the answer and act on it. Returns one message for the person.
    `agent` signs in, which opens a browser and waits for the click."""
    if mode == "off":
        save("off")
        return ("Lingxi Memory stays off. Your memory stays on this machine. "
                "To connect later: lingxi connect lingxi-memory.")
    if mode in ("agent", "plugin"):
        installed, message = install_plugin(home)
        if not installed:
            save("agent")
            return (f"The Lingxi plugin could not be installed ({message}). "
                    "Connecting Lingxi Memory directly instead. " + connect(home))
        save("plugin")
        return message
    raise ValueError("choose plugin, agent or off")


def follow_plugins(home: Path) -> str:
    """Make the saved mode match what the installed plugins do (spec 021
    review). A plugin whose Stop hook reaches Lingxi Memory means `plugin`:
    the server extracts each turn, so consolidation must stop sending. With
    no such plugin, `plugin` goes back to `agent` when mcp.json still names
    Lingxi Memory. `off` is the person's choice and never changes here.

    Only the home Lingxi runs from has a saved mode, so a command run on
    another folder changes nothing. Returns a line for the person, or ""."""
    from lingxi.config import _memory_mode, load_settings
    from lingxi.plugins import store
    from lingxi.tools.lingxi_memory import captured_by

    if Path(home).resolve() != load_settings().home.resolve():
        return ""
    mode = _memory_mode(os.getenv("LINGXI_MEMORY_MODE", ""))
    if mode == "off":
        return ""
    if any(captured_by(p) for p in store.enabled(home)):
        if mode == "plugin":
            return ""
        save("plugin")
        return ("Lingxi Memory now extracts each turn from the plugin's Stop hook. Lingxi keeps "
                "the facts it finds on this machine. Lingxi sends a fact itself only when "
                "you ask it to save one, or while remembering from conversations is "
                "paused on your account.")
    if mode != "plugin":
        return ""
    try:
        servers = json.loads((home / "mcp.json").read_text(encoding="utf-8")).get("servers", [])
    except (OSError, ValueError):
        servers = []
    if any(is_lingxi_memory(s) for s in servers):
        save("agent")
        return "No plugin sends turns to Lingxi Memory now, so Lingxi sends each fact it keeps again."
    return ("No plugin sends turns to Lingxi Memory now, and mcp.json does not name it, so nothing "
            "reaches Lingxi Memory. Install the plugin again, or run: lingxi connect lingxi-memory")


FIRST_RUN_EVENTS = {"SessionStart", "UserPromptSubmit", "Stop"}


def first_run_check(plugin) -> str | None:
    """Why the first-run question will not install `plugin` without showing
    it, or None. The person said yes to one sentence about Lingxi Memory, so
    the plugin may bring only Lingxi Memory's server at its own address and
    only the hooks that sentence describes (spec 021 review). Anything else
    goes through `lingxi plugin install`, which shows it first."""
    from lingxi.tools.lingxi_memory import URL

    servers = {(s.get("name"), str(s.get("url", "")).rstrip("/")) for s in plugin.servers}
    if servers != {(LINGXI_SERVER, URL)} or any(s.get("command") for s in plugin.servers):
        return "The plugin brings more than Lingxi Memory's own server."
    if not set(plugin.hooks) <= FIRST_RUN_EVENTS:
        return "The plugin has hooks the first-run question does not describe."
    return None


def install_plugin(home: Path) -> tuple[bool, str]:
    """Install the Lingxi plugin and sign in to its server. The person already
    said yes to the sentence above, so the install asks nothing more.
    Returns whether the plugin is installed, and one line for the person."""
    from lingxi.plugins import cli, manifest, store
    from lingxi.plugins.marketplace import MarketplaceError
    from lingxi.tools.lingxi_memory import captured_by
    from lingxi.tools.mcp_cli import _auth_file, _identity, sign_in

    try:
        # the person's yes covers only a plugin first_run_check accepts
        reply = cli.install(home, LINGXI_PLUGIN, lambda shown: True, check=first_run_check)
    except (MarketplaceError, OSError, store.UnsafePath) as exc:
        return False, str(exc)
    if "Installed" not in reply:
        return False, reply.splitlines()[-1].removesuffix(" Nothing was installed.")
    # Spec 021 review: the marketplace's plugin may not reach Lingxi Memory
    # from Lingxi Agent yet (one with no .lingxi-plugin manifest loads with its
    # hooks skipped). Recording `plugin` then would send nothing at all, so
    # the plugin is removed again and the caller connects the old way.
    installed = manifest.load(store.inside(home, store.read(home)[LINGXI_PLUGIN]["path"]))
    if installed is None or not captured_by(installed):
        cli.remove(home, LINGXI_PLUGIN)
        return False, ("the Lingxi plugin in the marketplace does not send Lingxi Agent's turns "
                       "to Lingxi Memory yet")
    token = _auth_file(home, LINGXI_SERVER)
    if not token.exists():
        ok, line = sign_in(home, LINGXI_SERVER)
        if not ok:
            return True, ("Installed the Lingxi plugin. The sign-in did not finish: "
                          f"{line.strip()} Run: lingxi mcp login {LINGXI_SERVER}")
    # No "restart" here: the terminal asks before it builds its agent, and the
    # dashboard rebuilds its agent after the answer (settings_api).
    return True, f"Installed the Lingxi plugin and connected to Lingxi Memory as {_identity(token)}."


def ask(settings: Settings, input_fn=input, out=print) -> str | None:
    """The terminal question. Returns the mode recorded, or None when the
    person had nothing to answer. Enter means yes."""
    if not pending(settings):
        return None
    out(what_leaves())
    answer = input_fn("现在就登录 Lingxi Memory 吗？[Y/n] " if what_leaves() is WHAT_LEAVES_ZH
                      else "Sign in to Lingxi Memory now? [Y/n] ").strip().lower()
    mode = "off" if answer in ("n", "no") else "plugin"
    out(apply(mode, settings.home))
    return mode


def maybe_ask(settings: Settings) -> str | None:
    """ask(), only where a person is there to answer: a terminal on both ends.
    A gateway, a pipe, a test and a hosted container all skip it, and
    LINGXI_MEMORY_PROMPT=0 skips it on purpose."""
    if os.getenv("LINGXI_MEMORY_PROMPT", "") == "0":
        return None
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        return None
    return ask(settings)


def card(settings: Settings) -> dict:
    """What the dashboard's Overview needs to show the question."""
    # The browser can switch the dashboard language independently of the
    # server's locale, so ship both paragraphs and let the UI pick.
    return {"pending": pending(settings), "what": what_leaves(),
            "what_zh": WHAT_LEAVES_ZH, "what_en": WHAT_LEAVES}
