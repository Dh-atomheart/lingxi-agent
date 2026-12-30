"""Entrypoints — installed as the `lingxi` command (and `python -m lingxi`):

  lingxi                       chat in the terminal (default)
  lingxi dashboard             the browser cockpit → localhost:7777 (+ Telegram if configured)
  lingxi daemon                one authenticated loopback daemon for the desktop shell (starts gateways/scheduler)
  lingxi connections           list configured integrations and their health
  lingxi connect google        sign in to Google Calendar (opens your browser)
  lingxi connect lingxi-memory   one memory shared with your other agents (opens your browser)
  lingxi connect treg          live data for research, on your own treg account (opens your browser)
  lingxi mcp                   MCP servers, and which account each knows you as
  lingxi memory                memory consolidation and delivery health
  lingxi mcp login <name>      sign in again — as someone else, or after expiry
  lingxi plugin ...            install, list and manage plugins (lingxi plugin for the commands)
  lingxi voice                 talk to it (needs the [voice] extra)
  lingxi telegram              phone → laptop (needs TELEGRAM_BOT_TOKEN)
  lingxi discord               Discord → laptop (needs DISCORD_BOT_TOKEN)
  lingxi whatsapp              WhatsApp → laptop (needs WHATSAPP_TOKEN, public URL)
  lingxi brief                 morning briefing (calendar + mail + memory) — as a LOOP
  lingxi gather                same job as a GRAPH: github, web, calendar and
                             memory fetched together, then one digest
  lingxi skill install <url>   install a community skill
  lingxi skill export          copy Lingxi's skills to Claude Code / Codex (--to claude,codex)
  lingxi evals turns           grade your own traced turns with the five turn checks (--window today|7d|all)
"""

from __future__ import annotations

import sys

# 中文 --help. The module docstring above IS the English help, so the Chinese
# one is kept here, next to it, rather than in a catalog: two texts that must
# list the same commands read better side by side than split by a lookup.
HELP_ZH = """lingxi — 一个跑在你自己电脑上的本地优先智能体

  lingxi                       在终端里对话（默认）
  lingxi dashboard             浏览器控制台 → localhost:7777
  lingxi daemon                供桌面壳连接的本地守护进程（带鉴权，启动消息渠道与调度）
  lingxi connections           查看已配置的集成及其状态
  lingxi connect google        登录 Google 日历（会打开浏览器）
  lingxi connect lingxi-memory   与你的其他智能体共用一份记忆（会打开浏览器）
  lingxi connect treg          调研时使用你自己的 treg 账号拿实时数据
  lingxi mcp                   MCP 服务器，以及各自以谁的身份登录
  lingxi memory                记忆整理与投递的健康状态
  lingxi schedule              定时任务：让灵犀自己按时间跑（开着才跑）
  lingxi mcp login <名称>      重新登录 —— 换账号或过期之后
  lingxi plugin ...            安装、列出、管理插件
  lingxi voice                 用语音对话（需要 [voice] 附加依赖）
  lingxi telegram              手机 → 电脑（需要 TELEGRAM_BOT_TOKEN）
  lingxi discord               Discord → 电脑（需要 DISCORD_BOT_TOKEN）
  lingxi wechat                微信 → 电脑（扫一扫直连，官方 ClawBot/iLink 通道）
  lingxi wechat login          只扫码登录，不启动
  lingxi feishu                飞书 → 电脑（需要 FEISHU_APP_ID / SECRET）
  lingxi whatsapp              WhatsApp → 电脑（需要 WHATSAPP_TOKEN 和公网地址）
  lingxi brief                 晨间简报（日历 + 邮件 + 记忆）—— 以循环方式
  lingxi gather                同样的活，用图工作流：GitHub、网页、日历、记忆
                             同时抓取，再合成一份摘要
  lingxi skill install <地址>  安装社区技能
  lingxi skill export          把 Lingxi 的技能复制到 Claude Code / Codex
  lingxi evals turns           用五项检查给你的已追踪对话打分（--window today|7d|all）
"""


def _tolerant_stdio() -> None:
    """Windows consoles default to a legacy codepage (cp1252) that cannot
    encode the arrows and middots in our output — printing the dashboard
    banner would crash with UnicodeEncodeError before the server even
    started. Keep the console's encoding but replace what it can't show."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass  # not a real console stream (tests, pipes) — leave it alone


def main() -> None:
    _tolerant_stdio()
    args = sys.argv[1:]
    if not args:
        from lingxi.gateway.cli import main as cli_main

        cli_main()
    elif args[0] == "dashboard":
        from lingxi.ops.dashboard import main as dash_main

        dash_main()
    elif args[0] == "daemon":
        if len(args) > 1:
            if args[1] in ("-h", "--help", "help"):
                print("usage: lingxi daemon\n\nRuns one authenticated loopback daemon for the Lingxi desktop shell.\nIt locks this home, advertises a loopback port in <home>/daemon.json and starts\nconfigured gateways, push delivery and the scheduler.")
                sys.exit(0)
            print("lingxi daemon: unexpected argument", file=sys.stderr)
            sys.exit(2)
        from lingxi.daemon.cli import main as daemon_main

        sys.exit(daemon_main())
    elif args[0] == "connections":
        from lingxi.integrations import cli_main

        sys.exit(cli_main())
    elif args[0] == "connect":
        from lingxi.connect import cli_main as connect_main

        sys.exit(connect_main(args[1:]))
    elif args[0] == "voice":
        from lingxi.gateway.voice import main as voice_main

        voice_main()
    elif args[0] == "telegram":
        from lingxi.gateway.telegram import main as tg_main

        tg_main()
    elif args[0] == "discord":
        from lingxi.gateway.discord import main as discord_main

        discord_main()
    elif args[0] == "feishu":
        from lingxi.gateway.feishu import main as feishu_main

        feishu_main()
    elif args[0] == "wechat":
        from lingxi.gateway.wechat import main as wechat_main

        wechat_main(args[1:])
    elif args[0] == "whatsapp":
        from lingxi.gateway.whatsapp import main as wa_main

        wa_main()
    elif args[0] == "brief":
        from lingxi.ops.brief import main as brief_main

        brief_main()
    elif args[0] == "gather":
        from lingxi.ops.gather import main as gather_main

        gather_main()
    elif args[0] == "schedule":
        from lingxi.ops.schedule_cli import cli_main as schedule_main

        sys.exit(schedule_main())
    elif args[0] == "mcp":
        from lingxi.tools.mcp_cli import cli_main as mcp_main

        sys.exit(mcp_main())
    elif args[0] == "memory":
        from lingxi.memory.health import cli_main as memory_main

        sys.exit(memory_main())
    elif args[0] == "plugin":
        from lingxi.plugins.cli import cli_main as plugin_main

        sys.exit(plugin_main(args[1:]))
    elif args[0] == "skill" and len(args) >= 2 and args[1] == "export":
        from lingxi.memory.procedural.exporter import cli_main as export_main

        sys.exit(export_main(args[2:]))
    elif args[0] == "evals" and len(args) >= 2 and args[1] == "turns":
        from lingxi.ops.turn_evals import cli_main as turns_main

        sys.exit(turns_main(args[2:]))
    elif args[0] == "skill" and len(args) >= 3 and args[1] == "install":
        from lingxi.memory.procedural.installer import install

        install(args[2])
    else:
        from lingxi.lang import resolve_lang

        print(HELP_ZH if resolve_lang() == "zh" else __doc__)
        sys.exit(1)


if __name__ == "__main__":
    main()
