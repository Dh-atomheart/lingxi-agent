"""`schedule_task` — the agent schedules its own recurring runs.

The tool is deliberately small: create, list, remove, pause, resume. Everything
that makes it safe (claim-before-run, no catch-up backlog, outbox fallback)
lives in `lingxi/ops/scheduler.py`, where the tick can be tested without a
model in the loop.

It only runs while Lingxi is running. That is a real limit, not a footnote: a
laptop that is asleep at 07:30 runs the 07:30 task when it wakes up, once.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from lingxi.ops import scheduler
from lingxi.tools.registry import Tool

HELP = ("Schedules a recurring prompt for Lingxi to run by itself, e.g. "
        "'每天 07:30' or 'every 2h'. It only runs while Lingxi is running.")


def make_tool(conn: sqlite3.Connection, home: Path, session_of=None) -> Tool:
    def default_deliver() -> str:
        """这句话是从哪个会话说的，结果就回到哪里。

        `discord:<guild>:<channel>` 正好就是 schedule 的投递格式，所以直接沿用。
        CLI / 控制台没有可回的渠道，返回空串（只写 outbox）。
        """
        current = (session_of() or "") if session_of else ""
        return current if current.count(":") >= 2 else ""

    def schedule_task(action: str = "list", prompt: str = "", schedule: str = "",
                      deliver: str = "", task_id: int = 0, until: str = "",
                      force: bool = False) -> str:
        action = (action or "list").lower()
        scheduler.ensure_schema(conn)

        if action == "list":
            items = scheduler.tasks(conn)
            if not items:
                return ("No scheduled tasks yet. Create one with action=create, a "
                        "prompt and a schedule such as '每天 07:30'.")
            lines = [f"{'id':>3}  {'on':<3} {'schedule':<14} {'next run':<17} prompt"]
            for task in items:
                missed = f"  (错过 {task.missed} 次)" if task.missed else ""
                lines.append(f"{task.id:>3}  {'yes' if task.enabled else 'no ':<3} "
                             f"{task.schedule:<14} {task.next_run_at:<17} "
                             f"{task.prompt[:48]}{missed}")
            if any(task.last_error or task.last_delivery_error for task in items):
                lines.append("")
                lines += [f"#{t.id} 最后错误: {t.last_error[:120]}"
                          for t in items if t.last_error]
                lines += [f"#{t.id} 投递失败: {t.last_delivery_error[:120]}"
                          for t in items if t.last_delivery_error]
            return "\n".join(lines)

        if action == "create":
            if not deliver:
                deliver = default_deliver()
            # 同一个时间点已经有一个任务了？大概率是重复创建（换个说法再问一遍），
            # 两个一起跑就是两份账单、两份噪音。
            try:
                canonical = scheduler.parse_schedule(schedule)
            except ValueError as exc:
                return f"schedule_task: {exc}"
            if not force:
                same = [t for t in scheduler.tasks(conn)
                        if t.enabled and t.schedule == canonical]
                if same:
                    listed = "、".join(f"#{t.id}（{t.prompt[:24]}…）" for t in same)
                    return (f"这个时间点已经有任务了：{listed}。"
                            "如果只是想改它，先用 remove 删掉旧的；"
                            "确实要并行再加一个，传 force=true。")
            try:
                task = scheduler.add(conn, prompt, schedule, deliver, until)
            except ValueError as exc:
                return f"schedule_task: {exc}"
            where = f"，结果推到 {task.deliver}" if task.deliver else "，结果写进 outbox"
            ends = f"，到 {task.expires_at[:10]} 自动停" if task.expires_at else ""
            return (f"Scheduled #{task.id}: [{task.schedule}] {task.prompt}\n"
                    f"next run: {task.next_run_at}{where}{ends}. "
                    "It only runs while Lingxi is running.")

        if action in ("remove", "delete"):
            if not task_id:
                return "schedule_task: remove needs task_id (see action=list)."
            return (f"Removed task #{task_id}." if scheduler.remove(conn, task_id)
                    else f"No task #{task_id}.")

        if action == "run":
            if not task_id:
                return "schedule_task: run needs task_id."
            return (f"Task #{task_id} will run on the next check (within 30s)."
                    if scheduler.run_soon(conn, task_id) else f"No task #{task_id}.")

        if action in ("pause", "resume"):
            if not task_id:
                return f"schedule_task: {action} needs task_id."
            enabled = action == "resume"
            if not scheduler.set_enabled(conn, task_id, enabled):
                return f"No task #{task_id}."
            return f"Task #{task_id} {'resumed' if enabled else 'paused'}."

        return ("schedule_task: unknown action. Use create, list, remove, pause "
                "or resume.")

    return Tool(
        name="schedule_task",
        description=(
            "Have Lingxi run a prompt on its own, on a schedule — a morning "
            "briefing, a daily check, a weekly summary. Actions: create (needs "
            "prompt + schedule), list, remove, pause, resume, run. Schedules: "
            "'每天 07:30' / 'daily 07:30', 'weekdays 09:00', '每小时' / hourly, "
            "'every 30m', 'every 2h'. The result lands in the outbox and, if "
            "deliver is set, is pushed there too: 'discord:<channel id>' posts "
            "to that channel; 'discord:<guild id>:<channel id>' also records the "
            "report in that channel's conversation, so a follow-up question "
            "later still knows what was reported. Pass until='YYYY-MM-DD' when "
            "the person only wants it for a few days or weeks — the task then "
            "switches itself off after that day instead of running forever. "
            "A task created in a chat channel delivers back to that channel by "
            "default; pass force=true only when a second task at the same time is "
            "really wanted. It only runs while Lingxi is running. A run whose time window has "
            "already passed is skipped (not caught up) — '每天 07:30' does not "
            "fire at 10:00 when the machine is switched on."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string",
                           "enum": ["create", "list", "remove", "pause", "resume", "run"],
                           "description": "What to do. Defaults to list."},
                "prompt": {"type": "string",
                           "description": "What to ask Lingxi each time (create)."},
                "schedule": {"type": "string",
                             "description": "每天 07:30, weekdays 09:00, hourly, "
                                            "every 30m, every 2h (create)."},
                "deliver": {"type": "string",
                            "description": "Optional channel to push the result to. "
                                           "discord:<channel id> = post only; "
                                           "discord:<guild id>:<channel id> = post and "
                                           "remember it in that channel's conversation; "
                                           "telegram:<chat id>. Empty = outbox only."},
                "force": {"type": "boolean",
                          "description": "Add even though another task already runs at this "
                                         "time (default false — a duplicate is usually a "
                                         "rephrase of the same request)."},
                "task_id": {"type": "integer",
                            "description": "Which task (remove / pause / resume / run)."},
                "until": {"type": "string",
                          "description": "Optional last day, YYYY-MM-DD — for a task that is only "
                                         "wanted for a few days or weeks. It switches itself off "
                                         "after that day (create)."},
            },
            "required": ["action"],
        },
        fn=schedule_task,
    )
