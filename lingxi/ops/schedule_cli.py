"""`lingxi schedule` — the same tasks the agent can create, from the terminal.

    lingxi schedule                          list
    lingxi schedule add "每天 07:30" "给我今天的日程" [--to discord:<guild>:<channel>]
    lingxi schedule remove 3
    lingxi schedule pause 3 / resume 3
    lingxi schedule run 3                    run it now, ignoring the clock

`run` exists because waiting until 07:30 to find out whether a task works is a
terrible way to build one.
"""

from __future__ import annotations

import sys

from lingxi.ops import scheduler


def _list(conn) -> int:
    items = scheduler.tasks(conn)
    if not items:
        print("No scheduled tasks. Add one:")
        print('  lingxi schedule add "每天 07:30" "给我今天的日程"')
        return 0
    print(f"{'id':>3}  {'on':<3} {'schedule':<14} {'next run':<20} {'to':<24} prompt")
    for task in items:
        missed = f"  错过 {task.missed} 次" if task.missed else ""
        print(f"{task.id:>3}  {'yes' if task.enabled else 'no ':<3} {task.schedule:<14} "
              f"{task.next_run_at:<20} {(task.deliver or 'outbox'):<24} "
              f"{task.prompt[:40]}{missed}")
        if task.last_error:
            print(f"     最后错误: {task.last_error[:100]}")
        if task.last_delivery_error:
            print(f"     投递失败: {task.last_delivery_error[:100]}")
    return 0


def cli_main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[2:] if argv is None else argv)
    from lingxi.config import load_settings
    from lingxi.db import connect

    settings = load_settings()
    settings.ensure_home()          # first run: the folder may not exist yet
    conn = connect(settings.home)
    scheduler.ensure_schema(conn)

    if not args or args[0] in ("list", "ls"):
        return _list(conn)

    verb = args[0]
    if verb == "add":
        flags = {"--to": "", "--until": "", "--days": ""}
        positional: list[str] = []
        rest = args[1:]
        index = 0
        while index < len(rest):
            item = rest[index]
            if item in flags and index + 1 < len(rest):
                flags[item] = rest[index + 1]
                index += 2
                continue
            if item.startswith("--") and "=" in item:
                name, _, value = item.partition("=")
                if name in flags:
                    flags[name] = value
                    index += 1
                    continue
            positional.append(item)
            index += 1
        if len(positional) < 2:
            print('usage: lingxi schedule add "每天 07:30" "what to ask" '
                  '[--to discord:<guild>:<channel>] [--until 2026-12-05 | --days 14]')
            return 1
        until = flags["--until"]
        if flags["--days"]:
            try:
                from datetime import date, timedelta
                until = (date.today() + timedelta(days=int(flags["--days"]))).isoformat()
            except ValueError:
                print(f"--days 需要一个数字，收到 {flags['--days']!r}")
                return 1
        try:
            task = scheduler.add(conn, positional[1], positional[0], flags["--to"], until)
        except ValueError as exc:
            print(exc)
            return 1
        tail = f" · 到 {task.expires_at[:10]} 自动停" if task.expires_at else ""
        print(f"#{task.id} [{task.schedule}] next run {task.next_run_at}"
              f" · {'to ' + task.deliver if task.deliver else 'outbox only'}{tail}")
        print("It runs while Lingxi is running; a run missed while asleep happens once on wake.")
        return 0

    if verb in ("remove", "rm", "delete") and len(args) >= 2:
        print(f"removed #{args[1]}" if scheduler.remove(conn, int(args[1]))
              else f"no task #{args[1]}")
        return 0

    if verb in ("pause", "resume") and len(args) >= 2:
        enabled = verb == "resume"
        ok = scheduler.set_enabled(conn, int(args[1]), enabled)
        print(f"{'resumed' if enabled else 'paused'} #{args[1]}" if ok else f"no task #{args[1]}")
        return 0

    if verb in ("run", "run-now") and len(args) >= 2:
        task = scheduler.get(conn, int(args[1]))
        if task is None:
            print(f"no task #{args[1]}")
            return 1
        from lingxi.app import Lingxi
        from lingxi.gateway import push
        from lingxi.gateway.delivery import send as deliver_to
        from lingxi.gateway.runner import GatewayAgentRunner

        push.register_all()
        runner = GatewayAgentRunner(Lingxi, session_id="schedule", source="schedule")
        try:
            result = runner.respond_sync(task.prompt, session_id=f"schedule:{task.id}")
        finally:
            runner.close()
        path = scheduler.write_outbox(settings.home, task, result.reply)
        print(result.reply)
        print(f"\n— saved to {path}")
        if task.deliver:
            ok, note = deliver_to(task.deliver, result.reply, result.images)
            print(f"— {note}")
        return 0

    print(__doc__.split("    lingxi schedule run 3", 1)[0].strip())
    return 1
