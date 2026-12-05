"""Known MCP servers, installed with one command.

Why this file exists: `run_command` and `browse_web` are built in (shell_tool.py
/ browser_tool.py), but **computer use** — click a button in a Windows app, read
a screen, drive another browser — is a whole class of capability, and two
projects already do it better than anything written here would:

    CursorTouch/Windows-MCP     the Windows desktop: UIA + screenshots + input
    microsoft/playwright-mcp    a browser driven through the accessibility tree

Both are MCP servers, and Lingxi already speaks MCP (lingxi/tools/mcp_client.py).
So the integration is not code — it is a correct, tested line in mcp.json, plus
the honesty about what each one needs:

  windows     `windows-mcp` requires Python >= 3.14. `uvx --python 3.14` fetches
              that interpreter itself, so the person does not have to.
  playwright  `@playwright/mcp` is Node; it needs `npx` and a Chromium build
              (`npx playwright install chromium`).

Nothing here reaches the network at import time and nothing runs a server: a
preset is a JSON entry plus the sentence explaining what will happen.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Preset:
    key: str
    title: str
    what: str
    command: str
    args: tuple[str, ...]
    needs: str
    homepage: str

    def server(self) -> dict:
        return {"name": self.key, "command": self.command, "args": list(self.args)}


PRESETS: tuple[Preset, ...] = (
    Preset(
        key="windows",
        title="Windows 电脑操作（computer use）",
        what="看屏幕、点按钮、打字、切窗口、启动应用——像人一样操作这台 Windows。",
        # Two things here are not decoration:
        #   --python 3.14  the package declares >=3.14; uv fetches the
        #                  interpreter instead of failing with a resolution
        #                  error nobody can read.
        #   serve          WITHOUT IT the binary prints its usage and exits 0,
        #                  so the handshake never happens and the dashboard only
        #                  ever says "failed to connect". Verified 2026-11-18.
        command="uvx",
        args=("--python", "3.14", "windows-mcp", "serve"),
        needs="uv（自带 uvx）。第一次启动会下载 Python 3.14 和依赖，约 100 MB。",
        homepage="https://github.com/CursorTouch/Windows-MCP",
    ),
    Preset(
        key="playwright",
        title="Playwright 浏览器（另一种 browse_web）",
        what="用无障碍树驱动浏览器：多标签、多页面、更稳的选择器。适合自动化流程而不只是看一页。",
        command="npx",
        args=("-y", "@playwright/mcp@latest"),
        needs="Node.js + npx，以及一次 `npx playwright install chromium`。",
        homepage="https://github.com/microsoft/playwright-mcp",
    ),
)


def find(key: str) -> Preset | None:
    return next((p for p in PRESETS if p.key == key), None)


def describe() -> str:
    return "\n".join(
        f"  {p.key:11} {p.title}\n"
        f"              {p.what}\n"
        f"              需要：{p.needs}\n"
        f"              {p.homepage}"
        for p in PRESETS
    )


def install(key: str, home: Path, *, force: bool = False) -> tuple[bool, str]:
    """Add one preset to <home>/mcp.json. Never touches the other servers.

    Returns (ok, message) rather than raising: a refusal here is a sentence
    somebody has to read, not a traceback.
    """
    preset = find(key)
    if preset is None:
        known = ", ".join(p.key for p in PRESETS)
        return False, f"unknown preset '{key}' — known: {known}"

    path = home / "mcp.json"
    data: dict = {"servers": []}
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8") or "{}")
        except ValueError as exc:
            # Rewriting a file we cannot parse would destroy whatever the person
            # hand-wrote there. Stop and say so.
            return False, f"{path} is not valid JSON ({exc}) — fix it by hand first"
        if isinstance(loaded, dict):
            data = loaded
        data.setdefault("servers", [])

    servers = [s for s in data.get("servers", []) if isinstance(s, dict)]
    existing = next((s for s in servers if s.get("name") == preset.key), None)
    if existing is not None and not force:
        return True, (f"'{preset.key}' is already in {path} — nothing to do "
                      "(use --force to overwrite it)")

    entry = preset.server()
    if existing is not None:
        servers[servers.index(existing)] = entry
    else:
        servers.append(entry)
    data["servers"] = servers

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return True, (f"added '{preset.key}' to {path}\n"
                  f"  {preset.command} {' '.join(preset.args)}\n"
                  f"  {preset.needs}\n"
                  "  Restart Lingxi; the tools appear as "
                  f"`{preset.key}_*` in the next prompt.")


def remove(key: str, home: Path) -> tuple[bool, str]:
    path = home / "mcp.json"
    if not path.exists():
        return False, f"{path} does not exist"
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except ValueError as exc:
        return False, f"{path} is not valid JSON ({exc})"
    servers = [s for s in data.get("servers", []) if isinstance(s, dict)]
    kept = [s for s in servers if s.get("name") != key]
    if len(kept) == len(servers):
        return False, f"'{key}' is not in {path}"
    data["servers"] = kept
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return True, f"removed '{key}' from {path} — restart Lingxi to drop its tools"
