"""DETERMINISTIC EVAL — 图片从工具到模型、再到聊天渠道的那条链.

四段，每一段都曾经把图片悄悄丢掉：

  MCP 服务      image block → 曾经压成 "[non-text content]"
  工具契约      只能返回 str，没有"附件"这个概念
  agent         把结果拼成 tool_result，content 只能放字符串
  适配器        OpenAI 兼容层把 image 块整个丢掉 → 400 Empty input messages

外加渠道：回合结束后图片要真的发出去（Telegram / Discord），而不是在日志里
写一句"收到一张图"就完了。

不联网：假 MCP 块、假 client、假 runner。
"""

from __future__ import annotations

import asyncio
import base64
import threading
from types import SimpleNamespace

import pytest

from lingxi.gateway.runner import run_gateway_turn
from lingxi.loop.agent import LoopResult, _collect_images, _tool_result_block
from lingxi.loop.models import OpenAICompatClient, _openai_images
from lingxi.tools.mcp_client import _as_attachment
from lingxi.tools.registry import Attachment, Tool, ToolOutput, ToolRegistry

PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 32


# ---- MCP：块 → 附件 -------------------------------------------------------
def test_an_mcp_image_block_becomes_bytes():
    block = SimpleNamespace(type="image", data=base64.b64encode(PNG).decode(),
                            mimeType="image/jpeg")
    attachment = _as_attachment(block)
    assert attachment is not None
    assert attachment.data == PNG
    assert attachment.media_type == "image/jpeg", "媒体类型要跟着块走，不能一律 png"


def test_a_text_block_is_not_an_attachment():
    assert _as_attachment(SimpleNamespace(type="text", text="hi")) is None


def test_undecodable_image_data_is_ignored_not_fatal():
    assert _as_attachment(SimpleNamespace(type="image", data="!!!not base64", mimeType="x")) is None
    assert _as_attachment(SimpleNamespace(type="image", data="", mimeType="x")) is None


# ---- 工具契约 -------------------------------------------------------------
def test_a_plain_string_tool_still_works():
    registry = ToolRegistry()
    registry.register(Tool("echo", "d", {"type": "object", "properties": {}}, lambda: "hi"))
    out = registry.execute("echo", {})
    assert isinstance(out, ToolOutput) and out.text == "hi" and out.images == []


def test_a_tool_that_has_pictures_keeps_them():
    registry = ToolRegistry()
    registry.register(Tool("shot", "d", {"type": "object", "properties": {}},
                           lambda: ToolOutput(text="took a screenshot",
                                              images=[Attachment(data=PNG)])))
    out = registry.execute("shot", {})
    assert out.text == "took a screenshot" and len(out.images) == 1


def test_a_crashing_tool_returns_text_not_an_exception():
    registry = ToolRegistry()

    def boom():
        raise RuntimeError("nope")

    registry.register(Tool("boom", "d", {"type": "object", "properties": {}}, boom))
    assert "nope" in registry.execute("boom", {}).text


# ---- agent：消息块 --------------------------------------------------------
def test_a_text_only_result_keeps_the_plain_string_shape():
    """老 provider 只认字符串，没图的时候形状不能变。"""
    block = _tool_result_block("call_1", "done", [])
    assert block["content"] == "done"


def test_images_travel_inside_the_tool_result():
    block = _tool_result_block("call_1", "shot taken", [Attachment(data=PNG)])
    kinds = [b["type"] for b in block["content"]]
    assert kinds == ["text", "image"]
    image = block["content"][1]
    assert image["source"]["type"] == "base64"
    assert base64.b64decode(image["source"]["data"]) == PNG


def test_a_turn_keeps_at_most_three_images_and_drops_duplicates():
    result = LoopResult(reply="")
    same = Attachment(data=PNG)
    _collect_images(result, SimpleNamespace(images=[same, same]))
    assert len(result.images) == 1, "同一张图不该发两遍"
    _collect_images(result, SimpleNamespace(images=[Attachment(data=b"a"), Attachment(data=b"b"),
                                                     Attachment(data=b"c")]))
    assert len(result.images) == 3, "一次回合最多三张"


# ---- 适配器：OpenAI 只能把图片放进 user 消息 -------------------------------
def test_openai_gets_the_image_as_a_user_message():
    client = object.__new__(OpenAICompatClient)
    block = _tool_result_block("call_1", "shot taken", [Attachment(data=PNG)])
    kwargs = client._to_openai(
        model="m", max_tokens=10,
        messages=[
            {"role": "user", "content": "look at my screen"},
            {"role": "assistant",
             "content": [SimpleNamespace(type="tool_use", id="call_1", name="shot", input={})]},
            {"role": "user", "content": [block]},
        ],
        system=None, tools=None, tool_choice=None)

    roles = [m["role"] for m in kwargs["messages"]]
    assert roles == ["user", "assistant", "tool", "user"], "tool 必须紧跟 assistant"
    tool_msg = kwargs["messages"][2]
    assert tool_msg["content"] == "shot taken", "OpenAI 的 tool 角色只能放字符串"
    image_msg = kwargs["messages"][3]
    assert image_msg["content"][-1]["type"] == "image_url"
    assert image_msg["content"][-1]["image_url"]["url"].startswith("data:image/png;base64,")


def test_openai_ignores_images_it_cannot_express():
    assert _openai_images([{"type": "text", "text": "x"}]) == []
    assert _openai_images([{"type": "image", "source": {"type": "url", "url": "https://x"}}]) == []


# ---- 渠道：回合结束把图发出去 ---------------------------------------------
def _run(coro):
    """Run one coroutine on its own thread.

    `asyncio.run` refuses when the calling thread already has a running loop,
    and somewhere earlier in the full suite one test leaves that behind. A
    fresh thread sidesteps it without changing what the test measures.
    """
    box: dict = {}

    def target():
        try:
            box["value"] = asyncio.run(coro)
        except BaseException as exc:          # noqa: BLE001 — re-raised below
            box["error"] = exc

    thread = threading.Thread(target=target)
    thread.start()
    thread.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")

class FakeRunner:
    source = "test"

    def __init__(self, images):
        self._images = images
        self.cleared = 0

    async def respond(self, text, session_id=None):
        return SimpleNamespace(reply="这是截图", images=self._images)

    def clear_error(self):
        self.cleared += 1

    def record_error(self, exc, *, action):
        return f"{action}: {exc}"


def test_a_turn_sends_text_first_then_the_pictures():
    order: list[str] = []

    async def send(text):
        order.append(f"text:{text}")

    async def send_images(images):
        order.append(f"images:{len(images)}")

    _run(run_gateway_turn(FakeRunner([Attachment(data=PNG)]), "在吗", send,
                                 send_images=send_images, logger=lambda *_: None))
    assert order == ["text:这是截图", "images:1"], "先文字后图片"


def test_a_failed_upload_does_not_fail_the_turn():
    """人已经拿到文字了，图片挂了只是一行日志。"""

    async def send(text):
        pass

    async def send_images(images):
        raise RuntimeError("telegram said no")

    lines: list[str] = []
    result = _run(run_gateway_turn(FakeRunner([Attachment(data=PNG)]), "在吗", send,
                                          send_images=send_images, logger=lines.append))
    assert result.reply == "这是截图"
    assert any("image delivery failed" in line for line in lines)


def test_no_images_means_no_upload_call():
    called: list[int] = []

    async def send(text):
        pass

    async def send_images(images):
        called.append(len(images))

    _run(run_gateway_turn(FakeRunner([]), "在吗", send,
                                 send_images=send_images, logger=lambda *_: None))
    assert called == []


# ---- 文件名 ---------------------------------------------------------------
def test_media_types_map_to_sane_extensions():
    from lingxi.gateway.discord import _ext as discord_ext
    from lingxi.gateway.telegram import _ext as telegram_ext

    for ext in (discord_ext, telegram_ext):
        assert ext("image/png") == "png"
        assert ext("image/jpeg") == "jpg"
        assert ext("") == "png"


@pytest.mark.parametrize("bad", ["", "image/"])
def test_odd_media_types_still_produce_a_filename(bad):
    from lingxi.gateway.discord import _ext

    assert _ext(bad) in ("png", "")
