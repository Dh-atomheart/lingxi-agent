"""DETERMINISTIC EVAL — 长回复与"没做完"的回复，两条真实事故的回归.

事故一：Discord 一条 6807 字符的回复。Discord 的硬上限是 2000，
`message.reply` 直接 400，于是**人什么都没收到**，而控制台上那个渠道显示 error。
一条长答案不该等于一次静默失败。

事故二：步数用尽后，模型被要求"不许再调工具，直接回答"，它却把想调的调用
**写成了文本**（DeepSeek 的 DSML 标记）。这段标记被原样发到了聊天窗口。

两条都是"看起来正常、实际没用"的失败，所以钉在这里。
"""

from __future__ import annotations

from lingxi.gateway.runner import split_message
from lingxi.loop.agent import cut_leaked_call

NL = chr(10)


# ---- 长回复切分 -----------------------------------------------------------
def test_a_short_reply_is_left_alone():
    assert split_message("在的", 1900) == ["在的"]


def test_a_long_reply_is_cut_into_pieces_under_the_limit():
    text = (("这是一段很长的回答。" * 200) + NL + NL) * 3
    parts = split_message(text, 1900)
    assert len(parts) > 1
    assert all(len(part) <= 1900 for part in parts), "任何一段超限都会被 Discord 拒绝"
    assert not any(part == "" for part in parts)


def test_nothing_is_lost_except_the_newlines_used_to_cut():
    text = "".join(f"第 {i} 段内容，需要保留。" + NL for i in range(300))
    parts = split_message(text, 600)
    joined = "".join(parts)
    assert joined.replace(NL, "").replace(" ", "") == text.replace(NL, "").replace(" ", "")


def test_it_prefers_a_paragraph_break_over_a_hard_cut():
    first = "A" * 800
    second = "B" * 800
    parts = split_message(first + NL + NL + second, 1000)
    assert parts[0] == first, "应该在第一段之后切开，而不是切在字母中间"
    assert parts[1] == second


def test_a_single_giant_paragraph_still_gets_cut():
    parts = split_message("无" * 5000, 1900)
    assert len(parts) == 3
    assert all(len(p) <= 1900 for p in parts)


def test_an_exactly_full_message_is_not_split():
    assert len(split_message("x" * 1900, 1900)) == 1


# ---- 泄漏的工具调用 -------------------------------------------------------
def test_a_normal_reply_is_untouched():
    text = "三步都做完了，这里是结果。"
    assert cut_leaked_call(text) == (text, False)


def test_a_leaked_tool_call_is_cut_at_the_marker():
    marker = "<" + chr(65372) + "DSML" + chr(65372) + " calls>"
    text = "第 3 步读回成功，现在关闭。" + NL + NL + marker + NL + "..." * 50
    head, leaked = cut_leaked_call(text)
    assert leaked is True
    assert head == "第 3 步读回成功，现在关闭。"
    assert marker not in head


def test_a_reply_that_is_nothing_but_the_call_becomes_empty():
    marker = "<" + chr(65372) + "DSML" + chr(65372) + " invoke>"
    head, leaked = cut_leaked_call(marker + NL + "x")
    assert leaked is True and head == ""
