"""DETERMINISTIC EVAL — schedule_task：让 agent 自己按时间跑.

难的不是"定时"，是这几件事，每一条都对应一个真实会咬人的失败：

  * 重启后把一天的任务补跑十遍（所以先推进 next_run_at，再跑）;
  * 笔记本合盖五小时，醒来跑五次（所以从 now 起算，不追进度）;
  * 连续失败还每小时烧一次 key（所以五次就自动停用）;
  * 定时结果没人看见（所以永远写 outbox，投递失败只报告不重试）。

不联网、不调模型：假 runner，内存数据库。
"""

from __future__ import annotations

import sqlite3
import threading
import time
from datetime import datetime
from types import SimpleNamespace

import pytest

from lingxi.gateway import delivery
from lingxi.ops import scheduler
from lingxi.tools import schedule as schedule_tool


@pytest.fixture
def conn():
    conn = sqlite3.connect(":memory:")
    scheduler.ensure_schema(conn)
    return conn


class FakeRunner:
    def __init__(self, reply="done", raises=None):
        self.reply = reply
        self.raises = raises
        self.calls: list[str] = []

    def respond_sync(self, text, session_id=None):
        self.calls.append(session_id or "")
        if self.raises:
            raise self.raises
        return SimpleNamespace(reply=self.reply, images=[])


# ---- 语法 ----------------------------------------------------------------
@pytest.mark.parametrize("text,canonical", [
    ("hourly", "hourly"),
    ("每小时", "hourly"),
    ("every hour", "hourly"),
    ("every 30m", "every:30"),
    ("every 2h", "every:120"),
    ("每30分钟", "every:30"),
    ("每2小时", "every:120"),
    ("daily 07:30", "daily:07:30"),
    ("每天 07:30", "daily:07:30"),
    ("每天7点30", "daily:07:30"),
    ("weekdays 09:00", "weekdays:09:00"),
    ("工作日 9:00", "weekdays:09:00"),
])
def test_schedules_people_actually_type(text, canonical):
    assert scheduler.parse_schedule(text) == canonical


def test_a_bad_schedule_says_what_to_write_instead():
    with pytest.raises(ValueError) as exc:
        scheduler.parse_schedule("每隔一段时间")
    assert "每天 07:30" in str(exc.value)


def test_a_time_of_day_is_validated():
    with pytest.raises(ValueError):
        scheduler.parse_schedule("每天 25:00")


# ---- 下一次什么时候 ------------------------------------------------------
def test_daily_is_today_if_the_hour_has_not_passed():
    after = datetime(2026, 11, 18, 6, 0)
    assert scheduler.next_run("daily:07:30", after) == datetime(2026, 11, 18, 7, 30)


def test_daily_rolls_to_tomorrow_otherwise():
    after = datetime(2026, 11, 18, 8, 0)
    assert scheduler.next_run("daily:07:30", after) == datetime(2026, 11, 19, 7, 30)


def test_weekdays_skip_the_weekend():
    friday = datetime(2026, 11, 20, 10, 0)          # Friday, after 09:00
    assert scheduler.next_run("weekdays:09:00", friday) == datetime(2026, 11, 23, 9, 0)


def test_hourly_lands_on_the_next_full_hour():
    assert scheduler.next_run("hourly", datetime(2026, 11, 18, 10, 20)) == \
        datetime(2026, 11, 18, 11, 0)


def test_every_n_minutes_counts_from_now():
    assert scheduler.next_run("every:30", datetime(2026, 11, 18, 10, 20)) == \
        datetime(2026, 11, 18, 10, 50)


# ---- 存储与领取 ----------------------------------------------------------
def test_a_task_gets_the_next_slot_when_it_is_created(conn):
    task = scheduler.add(conn, "给我今天的日程", "每天 07:30",
                         now=datetime(2026, 11, 18, 6, 0))
    assert task.id == 1
    assert task.next_run_at.startswith("2026-11-18 07:30")


def test_an_empty_prompt_is_refused(conn):
    with pytest.raises(ValueError):
        scheduler.add(conn, "   ", "hourly")


def test_a_due_task_is_claimed_once_and_advanced(conn):
    scheduler.add(conn, "报到", "hourly", now=datetime(2026, 11, 18, 9, 0))
    now = datetime(2026, 11, 18, 10, 1)
    first = scheduler.claim_due(conn, now)
    second = scheduler.claim_due(conn, now)
    assert [t.id for t in first] == [1]
    assert second == [], "同一分钟里被领取两次，就会跑两遍"


def test_a_slightly_late_wake_up_runs_once_not_five_times(conn):
    """合盖一会儿，醒来只跑一次，然后从 now 继续算。"""
    scheduler.add(conn, "报到", "hourly", now=datetime(2026, 11, 18, 6, 0))
    woke = datetime(2026, 11, 18, 7, 10)          # 7:00 这一轮迟了 10 分钟
    claimed = scheduler.claim_due(conn, woke)
    assert len(claimed) == 1
    assert scheduler.claim_due(conn, woke) == []
    task = scheduler.get(conn, 1)
    assert task.next_run_at.startswith("2026-11-18 08:00"), "下一次从醒来的时刻往后算"


def test_a_paused_task_is_never_claimed(conn):
    task = scheduler.add(conn, "报到", "hourly", now=datetime(2026, 11, 18, 9, 0))
    scheduler.set_enabled(conn, task.id, False)
    assert scheduler.claim_due(conn, datetime(2026, 11, 18, 12, 0)) == []


# ---- 跑一轮 --------------------------------------------------------------
def test_running_a_task_uses_its_own_session_and_delivers(conn, tmp_path):
    task = scheduler.add(conn, "给我今天的日程", "hourly",
                         now=datetime(2026, 11, 18, 9, 0))
    runner = FakeRunner(reply="今天有两件事")
    seen: list[tuple] = []

    def deliver(t, text, images):
        seen.append((t.id, text))
        return "ok"

    outcomes = scheduler.run_due(conn, runner, deliver,
                                 now=datetime(2026, 11, 18, 10, 5))
    assert [o["ok"] for o in outcomes] == [True]
    assert runner.calls == [f"schedule:{task.id}"], "定时任务该有自己的会话"
    assert seen == [(task.id, "今天有两件事")]


def test_a_failing_task_is_recorded_and_eventually_switched_off(conn):
    task = scheduler.add(conn, "坏任务", "hourly", now=datetime(2026, 11, 18, 9, 0))
    for _ in range(scheduler.MAX_FAILURES):
        scheduler.run_due(conn, FakeRunner(raises=RuntimeError("模型挂了")),
                          now=datetime(2026, 11, 18, 10, 0))
        scheduler.claim_due(conn, datetime(2026, 11, 18, 10, 0))   # keep it due (窗口内)
        conn.execute("UPDATE scheduled_tasks SET next_run_at = '2026-11-18 10:00:00'")
        conn.commit()
    row = scheduler.get(conn, task.id)
    assert row.failures >= scheduler.MAX_FAILURES
    assert "模型挂了" in row.last_error
    assert row.enabled is False, "连续失败还每小时烧钱，比停下来更糟"


def test_the_result_always_lands_in_the_outbox(conn, tmp_path):
    task = scheduler.add(conn, "写信", "hourly", now=datetime(2026, 11, 18, 9, 0))
    path = scheduler.write_outbox(tmp_path, task, "正文在这里")
    assert path.is_file()
    text = path.read_text(encoding="utf-8")
    assert "写信" in text and "正文在这里" in text


# ---- 投递 ----------------------------------------------------------------
def test_a_channel_that_is_not_running_is_reported_not_retried():
    ok, note = delivery.send("discord:123", "hi")
    assert ok is False
    assert "not running" in note


def test_a_registered_sender_is_used():
    delivery.register("testch", lambda target, text, images: f"sent to {target}")
    try:
        assert delivery.send("testch:42", "hi") == (True, "sent to 42")
    finally:
        delivery.unregister("testch")


def test_a_sender_that_raises_does_not_take_the_result_with_it():
    def boom(target, text, images):
        raise RuntimeError("api down")

    delivery.register("boomch", boom)
    try:
        ok, note = delivery.send("boomch:1", "hi")
    finally:
        delivery.unregister("boomch")
    assert ok is False and "api down" in note


def test_an_empty_target_means_outbox_only():
    ok, note = delivery.send("", "hi")
    assert ok is False and "outbox" in note


# ---- 工具面 --------------------------------------------------------------
def test_the_agent_can_create_list_and_remove(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path)

    created = tool.fn(action="create", prompt="给我今天的日程", schedule="每天 07:30")
    assert "Scheduled #1" in created and "daily:07:30" in created

    listed = tool.fn(action="list")
    assert "给我今天的日程" in listed and "daily:07:30" in listed

    assert "Removed task #1" in tool.fn(action="remove", task_id=1)
    assert "No scheduled tasks" in tool.fn(action="list")


def test_the_tool_explains_a_bad_schedule_instead_of_raising(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path)
    out = tool.fn(action="create", prompt="x", schedule="随便")
    assert out.startswith("schedule_task:") and "每天 07:30" in out


def test_the_tool_says_when_it_only_runs_while_lingxi_is_up(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path)
    assert "while Lingxi is running" in tool.description


def test_the_thread_opens_its_own_connection(tmp_path):
    """dashboard 的连接是主线程建的，SQLite 不认别的线程。

    所以调度线程接受一个「连接工厂」，自己开自己的那条。
    """
    path = tmp_path / "state.db"
    seed = sqlite3.connect(path)
    scheduler.ensure_schema(seed)
    scheduler.add(seed, "报到", "hourly", now=datetime(2026, 11, 18, 9, 0))
    seed.execute("UPDATE scheduled_tasks SET next_run_at = ?",
                 (datetime.now().isoformat(sep=" ", timespec="seconds"),))
    seed.commit()
    seed.close()

    opened: list[int] = []

    def factory():
        opened.append(threading.get_ident())
        conn = sqlite3.connect(path, check_same_thread=True)
        conn.row_factory = sqlite3.Row
        return conn

    runner = FakeRunner(reply="好")
    thread = scheduler.Scheduler(factory, runner, tick=0.05, logger=lambda _m: None)
    thread.start()
    try:
        deadline = time.time() + 10
        while not runner.calls and time.time() < deadline:
            time.sleep(0.05)
    finally:
        thread.stop()
        thread.join(timeout=5)

    assert runner.calls, "线程没有跑到任务"
    assert opened and opened[0] != threading.get_ident(), "连接必须在线程里开，不能在主线程开"


# ---- 汇报写回会话 --------------------------------------------------------
def test_a_conversation_target_names_a_session_and_a_mailbox_does_not():
    assert scheduler.session_for("discord:111:222") == "discord:111:222"
    assert scheduler.session_for("discord:222") == "", "只有频道 ID 时就是一个信箱，不是一段对话"
    assert scheduler.session_for("telegram:42") == ""
    assert scheduler.session_for("") == ""


@pytest.fixture
def chat_conn():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    scheduler.ensure_schema(conn)
    conn.execute("""CREATE TABLE chat_log (
        id INTEGER PRIMARY KEY, role TEXT, content TEXT,
        consolidated INTEGER DEFAULT 0, session_id TEXT,
        created_at TEXT, source TEXT)""")
    return conn


def test_a_delivered_result_joins_the_conversation_it_went_to(chat_conn):
    """Discord 不会把 bot 自己发的消息再派发回来。

    所以推送成功后要主动补一行进那段会话，否则第二天追问时它什么都不记得。
    """
    task = scheduler.add(chat_conn, "给我今天的日程", "hourly",
                         deliver="discord:111:222", now=datetime(2026, 11, 18, 9, 0))

    def deliver(t, text, images):
        return True, "pushed to discord:222"

    scheduler.run_due(chat_conn, FakeRunner(reply="今天两件事"), deliver,
                      now=datetime(2026, 11, 18, 10, 5))
    row = chat_conn.execute("SELECT role, content, session_id, source FROM chat_log").fetchone()
    assert row["session_id"] == "discord:111:222"
    assert row["source"] == "schedule"
    assert "今天两件事" in row["content"] and f"#{task.id}" in row["content"]


def test_a_failed_push_is_not_recorded(chat_conn):
    """没送到就不能写进历史 —— 否则它下一轮会以为自己已经说过了。"""
    scheduler.add(chat_conn, "给我今天的日程", "hourly",
                  deliver="discord:111:222", now=datetime(2026, 11, 18, 9, 0))

    def deliver(t, text, images):
        return False, "discord is not running right now"

    scheduler.run_due(chat_conn, FakeRunner(reply="今天两件事"), deliver,
                      now=datetime(2026, 11, 18, 10, 30))
    assert chat_conn.execute("SELECT COUNT(*) c FROM chat_log").fetchone()["c"] == 0


def test_push_takes_the_last_segment_as_the_channel(monkeypatch):
    from lingxi.gateway import push

    sent: list[str] = []
    monkeypatch.setenv("DISCORD_BOT_TOKEN", "t")
    monkeypatch.setattr(push, "_post", lambda url, body, headers: sent.append(url) or "{}")
    push.discord("111:222", "hello")
    assert sent and sent[0].endswith("/channels/222/messages")


# ---- 只跑几周就停 --------------------------------------------------------
def test_a_task_can_be_given_a_last_day(conn):
    task = scheduler.add(conn, "跑两周", "hourly", until="2026-12-03",
                         now=datetime(2026, 11, 19, 9, 0))
    assert task.expires_at.startswith("2026-12-03"), "截止日应到当天最后一秒"


def test_a_bad_last_day_is_refused(conn):
    with pytest.raises(ValueError):
        scheduler.add(conn, "x", "hourly", until="下个月")


def test_an_expired_task_switches_itself_off(conn):
    """只想要两周的任务，两周后不该还挂在列表里假装要跑。"""
    scheduler.add(conn, "跑两周", "hourly", until="2026-12-03", now=datetime(2026, 11, 19, 9, 0))
    conn.execute("UPDATE scheduled_tasks SET next_run_at = '2026-12-01 10:00:00'")
    conn.commit()
    assert scheduler.claim_due(conn, datetime(2026, 12, 1, 10, 0)), "到期前照常跑"
    conn.execute("UPDATE scheduled_tasks SET next_run_at = '2026-12-04 10:00:00'")
    conn.commit()
    assert scheduler.claim_due(conn, datetime(2026, 12, 4, 11, 0)) == []
    assert scheduler.get(conn, 1).enabled is False


def test_run_now_makes_a_task_due_on_the_next_check(conn):
    task = scheduler.add(conn, "现在就跑", "daily 07:30", now=datetime(2026, 11, 19, 9, 0))
    assert scheduler.claim_due(conn, datetime(2026, 11, 19, 9, 0)) == []
    assert scheduler.run_soon(conn, task.id, now=datetime(2026, 11, 19, 9, 0))
    assert [t.id for t in scheduler.claim_due(conn, datetime(2026, 11, 19, 9, 0, 1))] == [task.id]


def test_the_tool_says_when_the_task_will_stop_itself(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path)
    out = tool.fn(action="create", prompt="两周的活", schedule="每天 09:00",
                  until="2026-12-03")
    assert "2026-12-03" in out and "自动停" in out


# ---- 错过了就不跑 --------------------------------------------------------
def test_a_task_whose_window_passed_is_skipped_not_caught_up(conn):
    """08:30 的任务，10:20 开机时不该跑 —— 那既不是 8:30 的结果，
    还会和 13:00 那一轮重复。"""
    scheduler.add(conn, "早间打卡", "daily 08:30", now=datetime(2026, 11, 23, 7, 0))
    assert scheduler.claim_due(conn, datetime(2026, 11, 23, 10, 20)) == []
    task = scheduler.get(conn, 1)
    assert task.missed == 1
    assert task.next_run_at.startswith("2026-11-24 08:30"), "下一次是明天，不是今天补跑"
    assert task.last_run_at is None, "跳过不算跑过"


def test_a_task_ten_minutes_late_still_runs(conn):
    scheduler.add(conn, "早间打卡", "daily 08:30", now=datetime(2026, 11, 23, 7, 0))
    claimed = scheduler.claim_due(conn, datetime(2026, 11, 23, 8, 40))
    assert [t.id for t in claimed] == [1], "迟到 10 分钟还在窗口内"


def test_the_window_is_sized_by_the_schedule(conn):
    """每小时的任务宽限 20 分钟；每 2 小时一次的宽限 60 分钟。"""
    assert scheduler.grace_minutes("daily:08:30") == 30
    assert scheduler.grace_minutes("weekdays:09:00") == 30
    assert scheduler.grace_minutes("hourly") == 20
    assert scheduler.grace_minutes("every:120") == 60
    assert scheduler.grace_minutes("every:10") == 5


def test_an_hourly_task_missed_by_three_hours_does_not_fire_once_per_hour(conn):
    scheduler.add(conn, "每小时看一眼", "hourly", now=datetime(2026, 11, 23, 6, 0))
    assert scheduler.claim_due(conn, datetime(2026, 11, 23, 9, 40)) == []
    task = scheduler.get(conn, 1)
    assert task.missed == 1, "只记一次，不是三次"
    assert task.next_run_at.startswith("2026-11-23 10:00")


def test_run_now_is_never_treated_as_late(conn):
    """手动"立即运行"写的是当前时刻，迟到最后也是 0 秒。"""
    task = scheduler.add(conn, "现在就跑", "daily 07:30", now=datetime(2026, 11, 23, 9, 0))
    scheduler.run_soon(conn, task.id, now=datetime(2026, 11, 23, 9, 0))
    assert [t.id for t in scheduler.claim_due(conn, datetime(2026, 11, 23, 9, 0, 30))] == [task.id]


# ---- 投递：不能再静默失败 ------------------------------------------------
def test_push_identifies_itself(monkeypatch):
    """Discord 前面的 Cloudflare 会拒绝不报家门的客户端。

    之前 `_post` 只带 Content-Type，urllib 默认的 `Python-urllib/3.x`
    换来 403 / error code 1010 —— 任务跑成功了，消息一条也没到。
    """
    from lingxi.gateway import push

    seen: dict = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self):
            return b"{}"

    def fake_urlopen(request, timeout=None):
        seen.update(dict(request.header_items()))
        return FakeResponse()

    monkeypatch.setattr(push.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setenv("DISCORD_BOT_TOKEN", "t")
    push.discord("222", "hi")
    agent = {k.lower(): v for k, v in seen.items()}.get("user-agent", "")
    assert "lingxi" in agent and "urllib" not in agent.lower()


def test_a_failed_delivery_is_recorded_on_the_task(chat_conn):
    """发送器返回失败时，任务行上必须留下痕迹，否则谁都看不见。"""
    task = scheduler.add(chat_conn, "汇报", "hourly",
                         deliver="discord:111:222", now=datetime(2026, 11, 18, 9, 0))

    def deliver(t, text, images):
        return False, "discord delivery failed: HTTP 403: error code: 1010"

    scheduler.run_due(chat_conn, FakeRunner(reply="正文"), deliver,
                      now=datetime(2026, 11, 18, 10, 5), logger=lambda _m: None)
    row = scheduler.get(chat_conn, task.id)
    assert "403" in row.last_delivery_error
    assert row.last_delivered_at is None


def test_a_good_delivery_clears_the_previous_error(chat_conn):
    task = scheduler.add(chat_conn, "汇报", "hourly",
                         deliver="discord:111:222", now=datetime(2026, 11, 18, 9, 0))
    scheduler.record_delivery(chat_conn, task.id, False, "HTTP 403")
    scheduler.record_delivery(chat_conn, task.id, True, "pushed (1 message)")
    row = scheduler.get(chat_conn, task.id)
    assert row.last_delivery_error == ""
    assert row.last_delivered_at


# ---- 在哪个频道问，结果就回哪个频道 --------------------------------------
def test_a_task_created_in_a_chat_delivers_back_to_it(conn, tmp_path):
    """在 Discord 里让它排任务，结果默认回那个频道。

    `discord:<guild>:<channel>` 本来就是会话键，也就直接是投递目标。
    """
    tool = schedule_tool.make_tool(conn, tmp_path,
                                   session_of=lambda: "discord:111:222")
    out = tool.fn(action="create", prompt="晚间打卡", schedule="每天 20:30")
    assert "discord:111:222" in out
    assert scheduler.tasks(conn)[0].deliver == "discord:111:222"


def test_a_task_created_in_the_cli_stays_in_the_outbox(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path, session_of=lambda: "cli")
    tool.fn(action="create", prompt="随便", schedule="每天 09:00")
    assert scheduler.tasks(conn)[0].deliver == ""


def test_a_second_task_at_the_same_time_is_refused(conn, tmp_path):
    """两个 12:00 的任务就是两份账单、两份噪音 —— 这次真的发生过。"""
    tool = schedule_tool.make_tool(conn, tmp_path, session_of=lambda: "cli")
    tool.fn(action="create", prompt="午间打卡（第一版）", schedule="每天 12:00")
    out = tool.fn(action="create", prompt="午间打卡（换个说法）", schedule="每天 12:00")
    assert "已经有任务了" in out and "#1" in out
    assert len(scheduler.tasks(conn)) == 1


def test_force_adds_a_second_task_on_purpose(conn, tmp_path):
    tool = schedule_tool.make_tool(conn, tmp_path, session_of=lambda: "cli")
    tool.fn(action="create", prompt="天气", schedule="每天 08:00")
    tool.fn(action="create", prompt="日程", schedule="每天 08:00", force=True)
    assert len(scheduler.tasks(conn)) == 2
