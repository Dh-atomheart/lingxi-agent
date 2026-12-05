"""微信 gateway —— 扫码直连（iLink Bot API / ClawBot）。

**这就是官方那条路。** 微信「我 → 设置 → 插件 → ClawBot」里那条 CLI 命令装的是
`@tencent-weixin/openclaw-weixin`，它用的协议是 iLink Bot API（腾讯自己的
`ilinkai.weixin.qq.com`），不是逆向出来的个人号 hook。本文件直接实现同一套协议，
所以不需要 OpenClaw、不需要 Node.js，也不需要公网地址 —— 你的电脑长轮询微信后端，
微信扫一下码就绑定了。

协议（对照官方包 dist/src/api/api.js 与 auth/login-qr.js）:

    1. POST {base}/ilink/bot/get_bot_qrcode?bot_type=3
         body {"local_token_list": [...]}
      →  {"qrcode": "...", "qrcode_img_content": "<二维码里要编的链接>"}
    2. GET  {base}/ilink/bot/get_qrcode_status?qrcode=<id>          （长轮询 35s）
      →  {"status": "wait" | "scaned" | "expired" | "confirmed",
          "bot_token", "ilink_user_id", "baseurl"}                   ← confirmed 时
    3. POST {base}/ilink/bot/getupdates     Authorization: Bearer <bot_token>
         body {"get_updates_buf": <游标>, "base_info": {...}}
      →  {"ret": 0, "msgs": [...], "get_updates_buf": "..."}          （35s 无消息 = 空）
    4. POST {base}/ilink/bot/sendmessage
         body {"msg": {to_user_id, client_id, message_type: 2, message_state: 2,
                       item_list: [{type: 1, text_item: {text}}], context_token},
               "base_info": {...}}

`ret == -14` 是会话过期：凭据作废，要重新扫码。这是唯一需要人手介入的失败。

扫码登录（`lingxi wechat login`）会把二维码画在终端里；画二维码需要 `qrcode`
这个小依赖（`pip install "lingxi-agent[wechat]"`）。没装就只打印链接，你随便找个
二维码工具转一下也行 —— 但我们不替你装。
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from lingxi.gateway.runner import GatewayAgentRunner, run_gateway_turn_sync

BASE = "https://ilinkai.weixin.qq.com"
CHANNEL_VERSION = "2.0.3"          # 官方渠道自己报的版本，服务端按它分流
LONG_POLL = 35.0                   # 服务端会一直挂着，35 秒后才回空
QR_TIMEOUT = 480.0                 # 8 分钟不扫就重来
QR_INTERVAL = 1.0
MAX_QR_REFRESH = 3
SESSION_EXPIRED = -14

# 消息类型（官方 enums：MessageType.USER=1 / BOT=2，MessageItemType.TEXT=1）
USER, BOT = 1, 2
TEXT_ITEM = 1


# ---- 凭据 -----------------------------------------------------------------
def creds_path() -> Path:
    home = os.getenv("LINGXI_HOME") or str(Path.home() / ".lingxi-agent")
    return Path(home) / "wechat.json"


@dataclass
class Creds:
    token: str
    user_id: str = ""
    base_url: str = BASE

    @property
    def ok(self) -> bool:
        return bool(self.token)


def load_creds() -> Creds:
    """env 优先（容器/服务器），其次本地文件（扫码写下来的）。"""
    env_token = os.getenv("WECHAT_CLAWBOT_TOKEN", "").strip()
    if env_token:
        return Creds(env_token,
                     os.getenv("WECHAT_CLAWBOT_USER_ID", "").strip(),
                     os.getenv("WECHAT_CLAWBOT_BASE_URL", "").strip() or BASE)
    path = creds_path()
    if not path.is_file():
        return Creds("")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return Creds("")
    return Creds(str(data.get("token", "")), str(data.get("user_id", "")),
                 str(data.get("base_url") or BASE))


def save_creds(creds: Creds, path: Path | None = None) -> Path:
    """0600：这个 token 等于你微信的收信权，别人读到就能替你收消息。"""
    path = path or creds_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"token": creds.token, "user_id": creds.user_id,
               "base_url": creds.base_url,
               "saved_at": datetime.now().isoformat(timespec="seconds")}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass                      # Windows 上 chmod 只有只读位，别因此失败
    return path


# ---- HTTP -----------------------------------------------------------------
def _uin() -> str:
    """官方客户端每次都换一个 X-WECHAT-UIN：随机 uint32 的十进制字符串再 base64。"""
    import base64
    import random

    value = random.getrandbits(32)                     # noqa: S311 — 标识用，不是密钥
    return base64.b64encode(str(value).encode()).decode()


def _call(base_url: str, endpoint: str, *, body: dict | None = None, token: str = "",
          timeout: float = 15.0, method: str | None = None,
          extra: dict | None = None) -> dict:
    """一次 API 调用 → JSON。长轮询超时返回 {}，由调用方当成「没有新消息」。"""
    url = base_url.rstrip("/") + "/" + endpoint.lstrip("/")
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method or ("POST" if data else "GET"))
    request.add_header("Content-Type", "application/json")
    request.add_header("SKRouteTag", "")
    for name, value in (extra or {}).items():
        request.add_header(name, value)
    if data is not None:
        request.add_header("AuthorizationType", "ilink_bot_token")
        request.add_header("X-WECHAT-UIN", _uin())
        if token:
            request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", errors="replace").strip()
    except (TimeoutError, urllib.error.URLError) as exc:
        if isinstance(exc, urllib.error.URLError) and "timed out" not in str(exc).lower():
            raise
        return {}
    except OSError:
        return {}
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        return {}


# ---- 扫码登录 -------------------------------------------------------------
def fetch_qr(base_url: str = BASE, token_list: list[str] | None = None) -> dict:
    """要一张二维码。返回 {qrcode, qrcode_img_content}。

    官方是 POST + local_token_list（把本地已登录的 token 报上去，服务端就知道
    这个设备已经绑过谁）；第三方 SDK 用 GET 也能通。先按官方的来，404/405 再退。
    """
    body = {"local_token_list": token_list or []}
    answer = _call(base_url, "ilink/bot/get_bot_qrcode?bot_type=3", body=body)
    if not answer.get("qrcode"):
        answer = _call(base_url, "ilink/bot/get_bot_qrcode?bot_type=3",
                       method="GET", extra={"iLink-App-ClientVersion": "1"})
    return answer


def qr_status(base_url: str, qrcode: str, timeout: float = LONG_POLL) -> dict:
    answer = _call(base_url, f"ilink/bot/get_qrcode_status?qrcode={urllib.parse.quote(qrcode)}",
                   timeout=timeout, extra={"iLink-App-ClientVersion": "1"})
    return answer or {"status": "wait"}


def render_qr(text: str) -> bool:
    """把二维码画在终端里。没有 `qrcode` 就返回 False，调用方打印链接。"""
    try:
        import qrcode
    except ImportError:
        return False
    qr = qrcode.QRCode(border=1)
    qr.add_data(text)
    qr.make(fit=True)
    qr.print_ascii(invert=True)
    return True


def login(base_url: str = BASE, *, out=print, sleep=time.sleep,
          clock=time.monotonic) -> Creds:
    """扫码 → 凭据。这是唯一需要人动手的一步，所以每一步都说清楚在等什么。"""
    qr = fetch_qr(base_url, token_list=_known_tokens())
    qrcode = str(qr.get("qrcode") or "")
    if not qrcode:
        raise SystemExit(f"微信没有返回二维码（{qr.get('ret', '')} {qr.get('errmsg', '')}）。"
                         "\n先确认这台机器能访问 ilinkai.weixin.qq.com，"
                         "以及微信「设置 → 插件」里有 ClawBot（灰度中）。")
    refreshes = 1
    scanned = False
    out("请用微信扫描二维码：")
    _show(qr, out)

    deadline = clock() + QR_TIMEOUT
    while clock() < deadline:
        status = qr_status(base_url, qrcode)
        kind = status.get("status", "wait")
        if kind == "scaned":
            if not scanned:
                out("已扫码，请在微信里点确认。")
                scanned = True
        elif kind == "expired":
            refreshes += 1
            if refreshes > MAX_QR_REFRESH:
                raise SystemExit("二维码多次过期，重新执行 `lingxi wechat login`。")
            qr = fetch_qr(base_url, token_list=_known_tokens())
            qrcode = str(qr.get("qrcode") or "")
            scanned = False
            out(f"二维码过期，已刷新（{refreshes}/{MAX_QR_REFRESH}）：")
            _show(qr, out)
        elif kind == "confirmed":
            creds = Creds(str(status.get("bot_token") or ""),
                          str(status.get("ilink_user_id") or ""),
                          str(status.get("baseurl") or base_url).strip() or base_url)
            if not creds.token:
                raise SystemExit("微信确认了，但没有给 bot_token —— 重新扫码试试。")
            path = save_creds(creds)
            out(f"登录成功，凭据已存到 {path}")
            return creds
        sleep(QR_INTERVAL)
    raise SystemExit("扫码超时（8 分钟），重新执行 `lingxi wechat login`。")


def _known_tokens() -> list[str]:
    token = load_creds().token
    return [token] if token else []


def _show(qr: dict, out) -> None:
    link = str(qr.get("qrcode_img_content") or "")
    if not link or not render_qr(link):
        out(f"（没装 qrcode，下面是二维码链接，随便找个二维码工具转一下）\n{link}")


# ---- 协议：消息 -----------------------------------------------------------
@dataclass
class Incoming:
    user_id: str
    text: str
    context_token: str = ""
    message_id: str = ""


def parse_message(msg: dict) -> Incoming | None:
    """一条 getupdates 的 msgs 元素 → 我们认识的消息，或 None。

    只认文本，并且**忽略机器人自己发的**（message_type == 2）—— 否则回声会
    变成自己和自己的无限对话。
    """
    if msg.get("message_type") == BOT:
        return None
    items = msg.get("item_list") or []
    if not items:
        return None
    item = items[0] or {}
    if item.get("type") != TEXT_ITEM:
        return None
    text = str((item.get("text_item") or {}).get("text") or "").strip()
    user_id = str(msg.get("from_user_id") or "")
    if not text or not user_id:
        return None
    return Incoming(user_id=user_id, text=text,
                    context_token=str(msg.get("context_token") or ""),
                    message_id=str(item.get("msg_id") or msg.get("message_id") or ""))


def build_send(to_user: str, text: str, context_token: str = "") -> dict:
    """sendmessage 的请求体。字段名和枚举值都照官方，别自作主张改。"""
    client_id = f"{int(time.time() * 1000)}-{os.urandom(8).hex()}"
    return {
        "msg": {
            "from_user_id": "",
            "to_user_id": to_user,
            "client_id": client_id,
            "message_type": BOT,
            "message_state": 2,             # FINISH：整条发完，不做流式
            "item_list": [{"type": TEXT_ITEM, "text_item": {"text": text}}],
            "context_token": context_token,
        },
        "base_info": {"channel_version": CHANNEL_VERSION},
    }


def allowed(user_id: str, owner: str = "") -> bool:
    """默认只允许绑定这台机器的那个微信账号。

    这里和 Telegram 的默认相反，因为那一个的默认（谁都能用）是历史包袱：扫码
    绑定本来就是「一对一」，把默认设成「只有你自己」才是它本来的意思。
    """
    listed = {p.strip() for p in os.getenv("WECHAT_ALLOWED_USER", "").split(",") if p.strip()}
    if listed:
        return user_id in listed
    return not owner or user_id == owner


# ---- 收发 -----------------------------------------------------------------
def get_updates(creds: Creds, cursor: str = "") -> dict:
    return _call(creds.base_url, "ilink/bot/getupdates",
                 body={"get_updates_buf": cursor,
                       "base_info": {"channel_version": CHANNEL_VERSION}},
                 token=creds.token, timeout=LONG_POLL)


def send_text(creds: Creds, to_user: str, text: str, context_token: str = "") -> None:
    answer = _call(creds.base_url, "ilink/bot/sendmessage",
                   body=build_send(to_user, text, context_token),
                   token=creds.token, timeout=20.0)
    ret = answer.get("ret", answer.get("errcode", 0))
    if ret not in (0, None):
        raise RuntimeError(f"wechat send failed: ret={ret} {answer.get('errmsg', '')}")


def expired(answer: dict) -> bool:
    return answer.get("ret") == SESSION_EXPIRED or answer.get("errcode") == SESSION_EXPIRED


class Seen:
    def __init__(self, ttl: float = 900.0) -> None:
        self._ttl, self._at, self._lock = ttl, {}, threading.Lock()

    def first_time(self, key: str) -> bool:
        if not key:
            return True
        now = time.time()
        with self._lock:
            for stale in [k for k, t in self._at.items() if now - t > self._ttl]:
                del self._at[stale]
            if key in self._at:
                return False
            self._at[key] = now
            return True


_seen = Seen()


def handle_updates(creds: Creds, answer: dict, runner: GatewayAgentRunner,
                   cursor: str, logger=print) -> str:
    """一批更新 → 新的游标。游标要**先**存下来再跑 turn：重投的消息不能再答一遍。"""
    msgs = answer.get("msgs") or []
    new_cursor = str(answer.get("get_updates_buf") or cursor)
    for raw in msgs:
        incoming = parse_message(raw or {})
        if incoming is None:
            continue
        if not _seen.first_time(incoming.message_id):
            continue
        if not allowed(incoming.user_id, creds.user_id):
            logger(f"(wechat) ignored {incoming.user_id}: not this account")

            def refuse(i=incoming) -> None:
                try:
                    send_text(creds, i.user_id,
                              "This Lingxi serves someone else. Run your own!", i.context_token)
                except Exception as exc:        # noqa: BLE001
                    logger(f"(wechat) refusal not delivered: {exc}")

            threading.Thread(target=refuse, daemon=True).start()
            continue
        threading.Thread(
            target=run_gateway_turn_sync,
            args=(runner, incoming.text,
                  lambda text, i=incoming: send_text(creds, i.user_id, text, i.context_token)),
            kwargs={"logger": logger},
            daemon=True,
        ).start()
    return new_cursor


def run(runner: GatewayAgentRunner, creds: Creds | None = None, logger=print,
        sleep=time.sleep) -> None:
    """长轮询主循环。35 秒没消息是正常的，别当成错误。"""
    creds = creds or load_creds()
    if not creds.ok:
        raise SystemExit("还没有微信凭据：先运行 `lingxi wechat login` 扫码。")
    logger("Lingxi is listening on WeChat (iLink long poll). Ctrl-C to stop.")
    logger(posture(creds))
    cursor = ""
    failures = 0
    while True:
        answer = get_updates(creds, cursor)
        if expired(answer):
            logger("微信说会话过期了（ret=-14）。重新扫码：lingxi wechat login")
            raise SystemExit(2)
        if answer.get("ret") not in (0, None):
            failures += 1
            logger(f"(wechat) getupdates ret={answer.get('ret')} "
                   f"{answer.get('errmsg', '')} — 第 {failures} 次失败")
            sleep(min(30, 2 * failures))
            continue
        failures = 0
        if answer.get("msgs"):
            cursor = handle_updates(creds, answer, runner, cursor, logger)
        else:
            # The buffer can move even with nothing to deliver. Not following it
            # means the next poll asks for messages already consumed.
            cursor = str(answer.get("get_updates_buf") or cursor)


def posture(creds: Creds) -> str:
    listed = {p.strip() for p in os.getenv("WECHAT_ALLOWED_USER", "").split(",") if p.strip()}
    if listed:
        return f"  reachable by: {len(listed)} allowlisted user(s)"
    if creds.user_id:
        return f"  reachable by: only this account ({creds.user_id})"
    return "  reachable by: any WeChat account that can message this bot"


# ---- CLI ------------------------------------------------------------------
def main(argv: list[str] | None = None) -> None:
    from lingxi.config import load_settings

    load_settings()                    # .env → os.environ, before reading the switch
    from lingxi.integrations import channel_enabled

    if not channel_enabled("wechat"):
        print("(wechat) 已在连接页停用（LINGXI_DISABLED_CHANNELS）—— 不启动。")
        return
    from lingxi.config import load_settings
    from lingxi.gateway.cli import _observer

    argv = list(argv or [])
    load_settings()                       # 先把 .env 读进来
    base = os.getenv("WECHAT_CLAWBOT_BASE_URL", "").strip() or BASE

    if "login" in argv:
        creds = login(base)
        print(f"\n完成。账号 {creds.user_id or '(未知)'}，凭据在 {creds_path()}")
        return

    creds = load_creds()
    if not creds.ok:
        print("还没有微信凭据，先扫码。\n")
        creds = login(creds.base_url or base)

    from lingxi.app import Lingxi

    runner = GatewayAgentRunner(Lingxi, session_id="wechat", source="wechat", observer=_observer)
    try:
        run(runner, creds)
    except KeyboardInterrupt:
        print("\n停了。")
    finally:
        runner.close()
