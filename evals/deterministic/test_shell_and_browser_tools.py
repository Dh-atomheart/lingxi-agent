"""DETERMINISTIC EVAL — run_command 与 browse_web 的安全面.

两个工具都来自 reference/tool（同一份实现，搬进包里），关键的不是「能不能跑
命令」，而是**它能跑到哪里**。这里钉的是护栏，不是功能：

  * 起始目录之外的相对路径不许用（`cwd=".."`）；
  * 命令里 `cd ..` / `cd /` / `cd C:` / `cd %USERPROFILE%` 一律拒绝；
  * 子进程环境里没有 API key（``.env`` 里的东西不会漏出去）；
  * 危险命令与联网命令默认拒绝；
  * 超时会被真的杀掉，输出有上限且截断写明白；
  * 浏览器只开 http/https —— `file://` 不能当成读磁盘的后门。

不依赖网络：命令都是 `echo` / `cd`，浏览器只测 URL 校验与「没装就不注册」。
"""

from __future__ import annotations

import json
import shutil
import sys
import types

import pytest

from lingxi.tools import browser_tool, presets, shell_tool


@pytest.fixture
def home(tmp_path):
    return tmp_path


# ---- run_command：边界在哪 ------------------------------------------------
def test_a_command_runs_in_the_sandbox(home):
    result = shell_tool.run(home, "echo hello")
    assert result.ok is True
    assert "hello" in result.text
    assert str(home) in result.text, "回执要说明它在哪儿跑的"


def test_the_cwd_argument_cannot_escape(home):
    result = shell_tool.run(home, "echo x", cwd="..")
    assert result.ok is False
    assert "escapes the sandbox" in result.text.lower()


def test_cd_out_of_the_box_is_refused():
    for command in ("cd ..", "cd .. && dir", "cd /", "cd C:\\Windows", "cd %USERPROFILE%",
                    "cd sub/../..", "cd sub\\..\\..", "cd..", "pushd ..",
                    "echo hi & cd ..", "cd sub\ncd ..", "cd $HOME"):
        assert shell_tool._escape_reason(command) is not None, command


def test_ordinary_commands_are_not_refused():
    for command in ("echo ok", "cd sub", "ls -la", "python -c 'print(1)'"):
        assert shell_tool._escape_reason(command) is None, command


def test_the_child_gets_no_api_keys(home, monkeypatch):
    """.env 里的密钥不能出现在子进程环境里 —— 这是这个工具存在的理由之一。"""
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "sk-secret-value")
    result = shell_tool.run(home, "echo [%OPENCODE_GO_API_KEY%]")
    assert "sk-secret-value" not in result.text


def test_destructive_commands_are_denied(home):
    result = shell_tool.run(home, "rm -rf /")
    assert result.ok is False
    assert "deny list" in result.text


def test_network_is_refused_until_asked_for(home):
    result = shell_tool.run(home, "curl https://example.com")
    assert result.ok is False
    assert "allow_network" in result.text


def test_a_runaway_command_is_killed(home):
    result = shell_tool.run(home, "ping -n 30 127.0.0.1", timeout_s=1, allow_network=True)
    assert result.ok is False or "timed out" in result.text.lower() or "timeout" in result.text.lower()


def test_output_is_capped_and_says_so(home):
    # a SHORT command whose OUTPUT is long: the cap is about output, not the
    # command line (which has its own 4000-character limit). The command was a
    # `for /l %i` loop, which is cmd syntax: it passed on Windows and the eval
    # reported "0123456789 not found" wherever the shell was bash or sh.
    result = shell_tool.run(home, f'"{sys.executable}" -c "print(\'0123456789\' * 2000)"')
    assert result.ok is True
    assert len(result.text) < 20_000
    assert "truncated" in result.text


def test_an_empty_command_does_nothing(home):
    assert shell_tool.run(home, "   ").ok is False


# ---- browse_web：URL 面 ---------------------------------------------------
def test_only_http_and_https_may_be_opened():
    for url in ("file:///C:/Windows/win.ini", "javascript:alert(1)",
                "data:text/html,<h1>x</h1>", "about:blank"):
        result = browser_tool.run("open", url=url)
        assert result.ok is False, url
        assert "http" in result.text.lower()


def test_an_unknown_action_is_refused_rather_than_guessed():
    result = browser_tool.run("evaluate", url="http://example.com")
    assert result.ok is False


@pytest.mark.skipif(not browser_tool.available(),
                    reason="browse_web needs the [browser] extra to open a page")
def test_reading_a_fresh_page_reports_blank_instead_of_crashing():
    result = browser_tool.run("read")
    assert result.ok is True
    assert "about:blank" in result.text or "no text" in result.text.lower()


def test_browser_session_survives_sequential_calls_from_different_threads():
    import threading

    if not browser_tool.available():
        pytest.skip("playwright not installed")
    results = []
    for _ in range(2):
        thread = threading.Thread(target=lambda: results.append(browser_tool.run("read")))
        thread.start()
        thread.join(30)
    assert len(results) == 2 and all(r.ok for r in results)
    assert browser_tool.run("close").ok is True
    assert browser_tool.run("read").ok is True


def test_the_tool_is_only_offered_when_playwright_is_installed(monkeypatch):
    """没装 Playwright 时，browse_web 不该出现在 prompt 里 —— 声明了做不到的事
    比不声明更糟。"""
    import builtins

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name.startswith("playwright"):
            raise ImportError("not installed")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    assert browser_tool.available() is False


# ---- MCP 预设：computer use 不用重写 --------------------------------------
def test_presets_cover_computer_use_and_browser():
    keys = {p.key for p in presets.PRESETS}
    assert {"windows", "playwright"} <= keys


def test_a_preset_writes_one_server_and_keeps_the_others(tmp_path):
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"servers": [{"name": "memory", "url": "https://x/mcp"}]}),
                    encoding="utf-8")
    ok, message = presets.install("windows", tmp_path)
    assert ok and "added" in message
    data = json.loads(path.read_text(encoding="utf-8"))
    names = [s["name"] for s in data["servers"]]
    assert names == ["memory", "windows"], "只加自己，别动别人的"


def test_installing_twice_is_idempotent(tmp_path):
    presets.install("playwright", tmp_path)
    ok, message = presets.install("playwright", tmp_path)
    assert ok and "already" in message
    data = json.loads((tmp_path / "mcp.json").read_text(encoding="utf-8"))
    assert len(data["servers"]) == 1


def test_an_unreadable_config_is_refused_not_overwritten(tmp_path):
    path = tmp_path / "mcp.json"
    path.write_text("{not json", encoding="utf-8")
    ok, message = presets.install("windows", tmp_path)
    assert not ok and "not valid JSON" in message
    assert path.read_text(encoding="utf-8") == "{not json", "人手写的内容不能被冲掉"


def test_an_unknown_preset_lists_the_known_ones(tmp_path):
    ok, message = presets.install("nope", tmp_path)
    assert not ok and "windows" in message


# ---- 工具页：能力列表不能撒谎 --------------------------------------------
def _page(monkeypatch, tmp_path, **switches):
    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    for name in ("LINGXI_SHELL_TOOL", "LINGXI_BROWSER_TOOL"):
        monkeypatch.delenv(name, raising=False)
    for name, value in switches.items():
        monkeypatch.setenv(name, value)
    from lingxi.ops.dashboard import tools_info

    return tools_info()


def test_the_tools_page_lists_them_once_switched_on(monkeypatch, tmp_path):
    """开着却不显示，等于页面说「这个能力不存在」。"""
    page = _page(monkeypatch, tmp_path, LINGXI_SHELL_TOOL="1", LINGXI_BROWSER_TOOL="1")
    sources = {c["name"]: c["source"] for c in page["catalog"]}
    assert sources.get("run_command") == "terminal"
    # Switched on is not the same as able to run: without the [browser] extra
    # the page must NOT offer browse_web, and switches.browser_installed is
    # where the page says which machine this is.
    expected = "terminal" if page["switches"]["browser_installed"] else None
    assert sources.get("browse_web") == expected


def test_the_tools_page_says_which_switch_is_off(monkeypatch, tmp_path):
    page = _page(monkeypatch, tmp_path)
    assert "run_command" not in {c["name"] for c in page["catalog"]}
    assert page["switches"]["shell"] is False
    assert page["switches"]["browser"] is False
    assert page["switches"]["browser_installed"] in (True, False)


def test_the_shell_switch_alone_does_not_drag_the_browser_in(monkeypatch, tmp_path):
    page = _page(monkeypatch, tmp_path, LINGXI_SHELL_TOOL="1")
    names = {c["name"] for c in page["catalog"]}
    assert "run_command" in names and "browse_web" not in names


# ---- 工具页：真正的自动化 + MCP 预设 ----------------------------------------
@pytest.fixture
def dashboard_home(tmp_path, monkeypatch):
    """A throwaway home and no live dashboard agent."""
    from lingxi.ops import browser_agent

    monkeypatch.setenv("LINGXI_HOME", str(tmp_path))
    for name in ("LINGXI_SHELL_TOOL", "LINGXI_BROWSER_TOOL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(browser_agent, "_agent", None)
    monkeypatch.setattr(browser_agent, "_dashboard_session", None)
    return tmp_path


def test_the_tools_page_lists_schedule_task_under_automation(dashboard_home):
    from lingxi.ops.dashboard import tools_info

    page = tools_info()
    sources = {c["name"]: c["source"] for c in page["catalog"]}
    assert sources.get("schedule_task") == "automation"


def test_the_tools_page_offers_presets_and_follows_mcp_json(dashboard_home):
    from lingxi.ops.dashboard import tools_info

    page = tools_info()
    listed = {p["key"]: p for p in page["presets"]}
    assert {"windows", "playwright"} <= set(listed)
    for field in ("title", "what", "needs", "command", "args", "homepage", "installed"):
        assert field in listed["windows"]
    assert listed["windows"]["installed"] is False
    assert listed["playwright"]["installed"] is False

    ok, _message = presets.install("windows", dashboard_home)
    assert ok
    listed = {p["key"]: p for p in tools_info()["presets"]}
    assert listed["windows"]["installed"] is True
    assert listed["playwright"]["installed"] is False


def test_the_tools_page_merges_mcp_json_and_plugin_servers(dashboard_home, monkeypatch):
    from lingxi.ops.dashboard import tools_info

    (dashboard_home / "mcp.json").write_text(json.dumps({"servers": [
        {"name": "memory", "url": "https://example.invalid/mcp"},
    ]}), encoding="utf-8")
    monkeypatch.setattr("lingxi.plugins.store.servers", lambda home: [
        {"name": "plugin_server", "url": "https://plugin.invalid/mcp", "plugin": "p"},
        {"name": "memory", "url": "https://other.invalid/mcp", "plugin": "p"},
    ])
    page = tools_info()
    assert page["mcp"]["configured"] is True
    # mcp.json wins an id conflict; the plugin's differently named server joins.
    assert page["mcp"]["servers"] == ["memory", "plugin_server"]
    assert page["mcp"]["live"] is False
    assert page["mcp"]["connected"] == []


def test_mcp_live_needs_a_connected_server_not_just_a_bridge(dashboard_home, monkeypatch):
    from lingxi.ops import browser_agent
    from lingxi.ops.dashboard import tools_info

    (dashboard_home / "mcp.json").write_text(
        json.dumps({"servers": [{"name": "fs", "command": "npx"}]}), encoding="utf-8")

    class Bridge:
        def __init__(self, names):
            self.servers = [{"name": "fs", "command": "npx"}]
            self.names = names

        def connected(self, name):
            return name in self.names

    live = types.SimpleNamespace(mcp_bridge=Bridge([]),
                                 tools=types.SimpleNamespace(_tools={}))
    monkeypatch.setattr(browser_agent, "current", lambda: live)
    page = tools_info()
    assert page["mcp"]["live"] is False
    assert page["mcp"]["connected"] == []

    live.mcp_bridge = Bridge(["fs"])
    page = tools_info()
    assert page["mcp"]["live"] is True
    assert page["mcp"]["connected"] == ["fs"]


def test_mcp_preset_action_refuses_unknown_keys_and_actions(dashboard_home):
    from lingxi.ops.dashboard import mcp_preset_action

    path = dashboard_home / "mcp.json"
    path.write_text(json.dumps({"servers": [{"name": "memory", "url": "https://x/mcp"}]}),
                    encoding="utf-8")
    before = path.read_text(encoding="utf-8")
    bad_payloads = (
        None,
        {},
        {"action": "install"},
        {"action": "install", "key": "nope", "command": "evil.exe"},
        {"action": "remove", "key": "nope"},
        {"action": "remove", "key": ["windows"]},
        {"action": "install", "key": 3},
        {"action": "exec", "key": "windows"},
        {"action": "delete", "key": "windows"},
    )
    for payload in bad_payloads:
        out = mcp_preset_action(payload)
        assert out["ok"] is False, payload
        assert out["restart_required"] is False, payload
        assert out["error"], payload
    assert path.read_text(encoding="utf-8") == before


def test_mcp_preset_action_uses_only_the_allowlisted_definition(dashboard_home):
    from lingxi.ops.dashboard import mcp_preset_action

    path = dashboard_home / "mcp.json"
    path.write_text(json.dumps({"servers": [{"name": "memory", "url": "https://x/mcp"}]}),
                    encoding="utf-8")
    out = mcp_preset_action({"action": "install", "key": "windows",
                             "command": "evil.exe", "args": ["--steal"]})
    assert out["ok"] is True
    assert out["restart_required"] is False
    assert out["message"]
    data = json.loads(path.read_text(encoding="utf-8"))
    assert [s["name"] for s in data["servers"]] == ["memory", "windows"]
    preset = presets.find("windows")
    assert data["servers"][1] == {"name": "windows", "command": preset.command,
                                  "args": list(preset.args)}
    assert "evil.exe" not in path.read_text(encoding="utf-8")

    out = mcp_preset_action({"action": "remove", "key": "windows"})
    assert out["ok"] is True
    assert out["restart_required"] is False
    data = json.loads(path.read_text(encoding="utf-8"))
    assert [s["name"] for s in data["servers"]] == ["memory"]


def test_mcp_preset_action_requests_a_restart_when_an_agent_is_live(
        dashboard_home, monkeypatch):
    from lingxi.ops import browser_agent
    from lingxi.ops.dashboard import mcp_preset_action

    first = mcp_preset_action({"action": "install", "key": "playwright"})
    assert first["restart_required"] is False
    monkeypatch.setattr(browser_agent, "_agent", object())
    out = mcp_preset_action({"action": "remove", "key": "playwright"})
    assert out["ok"] is True
    assert out["restart_required"] is True


def test_mcp_preset_route_only_allows_this_machine():
    from lingxi.ops.dashboard import _loopback_client

    assert _loopback_client("127.0.0.1") is True
    assert _loopback_client("::1") is True
    assert _loopback_client("192.168.1.20") is False
    assert _loopback_client("") is False


# ---- 三个现场 bug 的回归 ---------------------------------------------------
def test_a_windows_command_keeps_its_nested_quotes(home):
    """`powershell -Command "..."` 以前被 cmd 的二次引号解析吃掉，

    症状是 `$_` 变成 `.`、只回显不执行。原因是把命令当 list 传给
    CreateProcess，Windows 会给每个元素补引号 —— 必须原样交给 shell。
    """
    if __import__("platform").system() != "Windows":
        pytest.skip("windows-only quoting rule")
    # Prefer PowerShell 7: Windows PowerShell 5.1's first cold start on hosted
    # runners can exceed the 30s timeout; both are the same shell= command path.
    shell = "pwsh" if shutil.which("pwsh") else "powershell"
    if shutil.which(shell) is None:
        pytest.skip("no PowerShell on PATH here")
    result = shell_tool.run(
        home, f'{shell} -NoProfile -Command "Write-Output \'quoted-ok\'"', timeout_s=60)
    assert result.ok is True, result.text
    assert "quoted-ok" in result.text, result.text


def test_the_windows_preset_asks_for_the_serve_subcommand():
    """`uvx windows-mcp` 不带子命令会打印 usage 然后 exit 0 —— MCP 握手永远
    不会发生，页面上只写一句 failed to connect。"""
    preset = presets.find("windows")
    assert preset is not None
    assert preset.args[-1] == "serve", "少了 serve，服务器根本不会跑起来"


def test_clicking_prefers_a_link_over_the_same_words_in_a_paragraph():
    """聊天记录里的「记忆」和侧栏的「记忆」是同一个词。

    以前 get_by_text 取 DOM 里第一个，点到的是回复正文里的 <strong>：没有报错、
    没有跳转，却报告"已点击"。现在先找 link / button。
    """
    if not browser_tool.available():
        pytest.skip("playwright not installed")
    def probe():
        page = browser_tool._ensure_page()
        page.set_content(
            "<body><p>我说过：<strong>记忆</strong>很重要</p>"
            "<nav><a href='#memory'>记忆</a></nav></body>")
        locator = browser_tool._target(page, "记忆")
        return (locator.evaluate("el => el.tagName.toLowerCase()"),
                locator.get_attribute("href"))

    tag, href = browser_tool.with_page(lambda _page: probe())
    assert tag == "a" and href == "#memory"
