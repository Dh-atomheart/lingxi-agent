"""Plugin folders and a marketplace for the spec 021 evals, written into a
temporary folder. The Lingxi plugin here has the shape lingxi-memory spec 086
gives the real one: one server, `lingxi_memory`, and three `mcp_tool` hooks
that call `session.hook` with `harness: "lingxi"`."""

from __future__ import annotations

import json
from pathlib import Path

# The memory service these fixtures stand in for. There is no real one: the
# address is reserved-for-documentation (.test) and the suite configures
# LINGXI_MEMORY_URL to it in evals/conftest.py, because production ships with
# no default service at all.
LINGXI_MEMORY_URL = "https://memory.example.test/mcp"


def _hook(event_fields: dict) -> dict:
    return {"type": "mcp_tool", "server": "lingxi_memory", "tool": "session.hook",
            "timeout": 10, "input": {"harness": "lingxi", "event": "${hook_event_name}",
                                     "session_id": "${session_id}", "cwd": "${cwd}",
                                     "turn_id": "${turn_id}", **event_fields}}


def lingxi_plugin(root: Path) -> Path:
    """The Lingxi plugin as Lingxi Agent reads it, with the Claude Code files beside."""
    root.mkdir(parents=True, exist_ok=True)
    (root / ".lingxi-plugin").mkdir(exist_ok=True)
    (root / ".lingxi-plugin" / "plugin.json").write_text(json.dumps({
        "name": "lingxi", "version": "0.15.0",
        "description": "Lingxi Memory: what you type and what the agent replies is sent to Lingxi's servers.",
        "mcpServers": {"lingxi_memory": {"type": "http", "url": LINGXI_MEMORY_URL}},
        "hooks": "./hooks/lingxi-agent.json",
        "skills": "./skills/",
    }), encoding="utf-8")
    (root / "hooks").mkdir(exist_ok=True)
    (root / "hooks" / "lingxi-agent.json").write_text(json.dumps({"hooks": {
        "SessionStart": [{"hooks": [_hook({"source": "${source}"})]}],
        "UserPromptSubmit": [{"hooks": [_hook({"prompt": "${prompt}"})]}],
        "Stop": [{"hooks": [_hook({"last_assistant_message": "${last_assistant_message}"})]}],
    }}), encoding="utf-8")
    (root / "hooks" / "claude-code.json").write_text(json.dumps({"hooks": {
        "Stop": [{"hooks": [{**_hook({}), "server": "plugin:lingxi:lingxi"}]}]}}), encoding="utf-8")
    (root / ".claude-plugin").mkdir(exist_ok=True)
    (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({
        "name": "lingxi", "hooks": "./hooks/claude-code.json", "skills": "./skills/"}), encoding="utf-8")
    (root / ".mcp.json").write_text(json.dumps({"mcpServers": {
        "lingxi": {"type": "http", "url": LINGXI_MEMORY_URL}}}), encoding="utf-8")
    skill = root / "skills" / "lingxi"
    skill.mkdir(parents=True, exist_ok=True)
    (skill / "SKILL.md").write_text(
        "---\nname: lingxi\ndescription: Search Lingxi Memory before answering about a past decision.\n"
        "triggers: [lingxi memory, past decision]\n---\nCall memory.search first.\n", encoding="utf-8")
    return root


def claude_only_plugin(root: Path) -> Path:
    """A plugin written for Claude Code alone: no Lingxi manifest."""
    root.mkdir(parents=True, exist_ok=True)
    (root / ".claude-plugin").mkdir(exist_ok=True)
    (root / ".claude-plugin" / "plugin.json").write_text(json.dumps({
        "name": "docs", "version": "1.0.0", "hooks": "./hooks/hooks.json"}), encoding="utf-8")
    (root / "hooks").mkdir(exist_ok=True)
    (root / "hooks" / "hooks.json").write_text(json.dumps({"hooks": {
        "Stop": [{"hooks": [{"type": "mcp_tool", "server": "docs", "tool": "t"}]}]}}), encoding="utf-8")
    (root / ".mcp.json").write_text(json.dumps({"mcpServers": {
        "docs": {"type": "http", "url": "https://docs.example/mcp"},
        "local": {"command": "npx", "args": ["-y", "docs-server"]},
        "keyed": {"type": "http", "url": "https://keyed.example/mcp",
                  "headers": {"X-Key": "abc"}}}}), encoding="utf-8")
    return root


def marketplace(root: Path, name: str = "lingxi-memory") -> Path:
    """Named lingxi-memory by default, like the real one. Lingxi refuses to record
    that name for another source, so a test stands it in with official()."""
    """A marketplace repository with the Lingxi plugin at ./plugins/lingxi."""
    root.mkdir(parents=True, exist_ok=True)
    (root / ".claude-plugin").mkdir(exist_ok=True)
    (root / ".claude-plugin" / "marketplace.json").write_text(json.dumps({
        "name": name, "plugins": [
            {"name": "lingxi", "source": "./plugins/lingxi"},
            {"name": "docs", "source": "./plugins/docs"},
            {"name": "escape", "source": "../outside"}]}), encoding="utf-8")
    lingxi_plugin(root / "plugins" / "lingxi")
    claude_only_plugin(root / "plugins" / "docs")
    return root


def install_into(home: Path, plugin_root: Path, marketplace_name: str = "lingxi-memory",
                 enabled: bool = True) -> str:
    """Put a plugin folder in <home>/plugins the way `lingxi plugin install`
    leaves it, without a marketplace. Returns its key."""
    import shutil

    from lingxi.plugins import manifest, store

    plugin = manifest.load(plugin_root)
    dest = store.folder(home) / marketplace_name / plugin.name
    shutil.copytree(plugin_root, dest, dirs_exist_ok=True)
    key = f"{plugin.name}@{marketplace_name}"
    records = store.read(home)
    records[key] = {"name": plugin.name, "marketplace": marketplace_name,
                    "path": f"{marketplace_name}/{plugin.name}", "ref": "main", "enabled": enabled}
    store.write(home, records)
    return key


def official(monkeypatch, market_root: Path) -> None:
    """Point the built-in lingxi-memory marketplace at a local folder, for the
    length of one test."""
    from lingxi.plugins import marketplace as market

    monkeypatch.setitem(market.KNOWN, "lingxi-memory", {"path": str(Path(market_root).resolve())})
