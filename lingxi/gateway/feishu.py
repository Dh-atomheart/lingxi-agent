"""飞书 gateway — 在飞书里跟你自己电脑上的灵犀说话.

Setup (飞书开放平台, 5-10 分钟):

  1. https://open.feishu.cn/app → 创建企业自建应用
  2. 把 app_id / app_secret 填进 .env:
         FEISHU_APP_ID=cli_xxx
         FEISHU_APP_SECRET=xxx
  3. 权限（权限管理 → 开通）:
         im:message            读消息
         im:message:send_as_bot 以机器人身份发消息
         im:chat                读会话（群聊时要用）
  4. 事件订阅: 「使用长连接接收事件」打开，订阅 `im.message.receive_v1`
     —— 长连接是本地跑的助手唯一省事的方式: 不需要公网地址、不需要内网穿透。
     如果你的灵犀跑在服务器上，也可以用 webhook 模式: 填回调地址
     https://your-host/feishu，填 FEISHU_VERIFICATION_TOKEN 与
     FEISHU_ALLOWED_USER，并显式设置 LINGXI_FEISHU_HOST（默认只听 127.0.0.1）。
     本仓库的 webhook 只接受未加密事件；配置了 FEISHU_ENCRYPT_KEY 时请用长连接。
  5. 发布版本（自建应用也要发一版），然后把机器人加进一个会话 / 群
  6. lingxi feishu

TWO TRANSPORTS, ONE CORE. The parsing, the allowlist and the reply shaping are
pure functions below, because those are the parts that break. The two
transports (long connection via `lark-oapi`, webhook via stdlib HTTP) only move
bytes; a test drives the pure half without an app, a network or a token.

feishu-oapi is an OPTIONAL extra — `pip install "lingxi-agent[feishu]"` — so a
person who only wants the terminal or Telegram installs nothing new.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, replace

from lingxi.gateway.runner import GatewayAgentRunner, run_gateway_turn_sync

API = "https://open.feishu.cn/open-apis"
SEEN_TTL_SECONDS = 600
WEBHOOK_MAX_BYTES = 1024 * 1024


# ---- config ---------------------------------------------------------------
def app_id() -> str:
    return os.getenv("FEISHU_APP_ID", "").strip()


def app_secret() -> str:
    return os.getenv("FEISHU_APP_SECRET", "").strip()


def allowed_ids(env=None) -> set[str]:
    """`FEISHU_ALLOWED_USER`: open_id（ou_…）或 union_id，逗号分隔。

    留空 = 谁的机器人谁都能用 —— 它用的是你的记忆、你的工具、你的 Key。
    """
    source = os.environ if env is None else env
    return {p.strip() for p in source.get("FEISHU_ALLOWED_USER", "").split(",") if p.strip()}


def posture() -> str:
    ids = allowed_ids()
    if ids:
        return f"  reachable by: {len(ids)} allowlisted user(s)"
    return ("  reachable by: ANYONE who can reach this app — it answers from your\n"
            "                personal memory. Set FEISHU_ALLOWED_USER (ou_…) to lock it.")


# ---- pure: what a message IS ---------------------------------------------
@dataclass
class Incoming:
    chat_id: str
    sender_id: str
    text: str
    message_id: str = ""
    chat_type: str = ""


def parse_text_event(payload: dict) -> Incoming | None:
    """One Feishu event → one message, or None.

    Only `im.message.receive_v1` with a text body is ours. Everything else
    (a card, an image, a bot's own echo) returns None: replying to a message we
    did not understand is how a bot ends up in a loop with itself.
    """
    header = payload.get("header") or {}
    if header.get("event_type") != "im.message.receive_v1":
        return None
    event = payload.get("event") or {}
    sender = event.get("sender") or {}
    if sender.get("sender_type") not in (None, "user"):
        return None                      # a bot (possibly us) — never answer
    message = event.get("message") or {}
    if message.get("message_type") != "text":
        return None
    try:
        body = json.loads(message.get("content") or "{}")
    except ValueError:
        return None
    text = str(body.get("text", "")).strip()
    if not text:
        return None
    ids = (sender.get("sender_id") or {})
    return Incoming(
        chat_id=str(message.get("chat_id") or ""),
        sender_id=str(ids.get("open_id") or ids.get("union_id") or ids.get("user_id") or ""),
        text=text,
        message_id=str(message.get("message_id") or ""),
        chat_type=str(message.get("chat_type") or ""),
    )


def payload_from_sdk(event) -> dict:
    """lark-oapi 的对象 → 本文件认识的 dict。

    不用 `lark.JSON.marshal`：它把 SDK 自己的模型按字段名序列化，键名一改版就
    对不上，而且失败时是一条没有任何上下文的 KeyError。这里读四个字段，缺一个
    就是空值 —— 结果是「这条消息被忽略」，不是网关崩掉。
    """
    header = getattr(event, "header", None)
    body = getattr(event, "event", None)
    message = getattr(body, "message", None)
    sender = getattr(body, "sender", None)
    if message is None:
        return {}
    sender_id = getattr(sender, "sender_id", None)
    sender_type = getattr(sender, "sender_type", "")
    return {
        "header": {"event_type": "im.message.receive_v1",
                   "event_id": str(getattr(header, "event_id", "") or "")},
        "event": {
            "sender": {"sender_type": str(getattr(sender_type, "value", sender_type) or ""),
                       "sender_id": {"open_id": str(getattr(sender_id, "open_id", "") or "")}},
            "message": {"chat_id": str(getattr(message, "chat_id", "") or ""),
                        "message_type": str(getattr(message, "message_type", "") or ""),
                        "message_id": str(getattr(message, "message_id", "") or ""),
                        "content": str(getattr(message, "content", "") or "")},
        },
    }


def challenge(payload: dict) -> str | None:
    """Webhook 模式的第一跳：平台来验证地址，要原样回 `challenge`。"""
    if payload.get("type") == "url_verification":
        return str(payload.get("challenge") or "")
    return None


def allowed(sender_id: str) -> bool:
    ids = allowed_ids()
    return not ids or sender_id in ids


def reply_body(chat_id: str, text: str) -> dict:
    """`im/v1/messages` 的请求体。content 是字符串化的 JSON，这是飞书的规矩。"""
    return {"receive_id": chat_id, "msg_type": "text",
            "content": json.dumps({"text": text}, ensure_ascii=False)}


class Seen:
    """事件去重：飞书没收到 200 会重投，同一个 event_id 不能答两次。"""

    def __init__(self, ttl: float = SEEN_TTL_SECONDS) -> None:
        self._ttl = ttl
        self._at: dict[str, float] = {}
        self._lock = threading.Lock()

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


# ---- the network half -----------------------------------------------------
def _http(url: str, payload: dict | None = None, token: str = "",
          timeout: float = 20.0) -> dict:
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    request.add_header("Content-Type", "application/json; charset=utf-8")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8") or "{}")


def tenant_token(force: bool = False) -> str:
    """tenant_access_token，缓存到过期前 60 秒。"""
    with _token_lock:
        cached = _token_cache.get("value")
        if cached and not force and cached[1] > time.time() + 60:
            return cached[0]
        answer = _http(f"{API}/auth/v3/tenant_access_token/internal",
                       {"app_id": app_id(), "app_secret": app_secret()})
        if answer.get("code") != 0:
            raise RuntimeError(f"feishu auth failed: {answer.get('code')} {answer.get('msg')}")
        token = answer["tenant_access_token"]
        _token_cache["value"] = (token, time.time() + int(answer.get("expire", 7200)))
        return token


_token_lock = threading.Lock()
_token_cache: dict[str, tuple[str, float]] = {}


def send_text(chat_id: str, text: str) -> None:
    """往会话里发一条文本。失败抛出去，由 run_gateway_turn 记录并告知对方。"""
    token = tenant_token()
    answer = _http(f"{API}/im/v1/messages?receive_id_type=chat_id",
                   reply_body(chat_id, text), token=token)
    if answer.get("code") not in (0, None):
        # An expired token answers 99991663; refresh once and retry.
        if answer.get("code") in (99991663, 99991661):
            answer = _http(f"{API}/im/v1/messages?receive_id_type=chat_id",
                           reply_body(chat_id, text), token=tenant_token(force=True))
        if answer.get("code") not in (0, None):
            raise RuntimeError(f"feishu send failed: {answer.get('code')} {answer.get('msg')}")


def handle_payload(payload: dict, runner: GatewayAgentRunner,
                   logger=print) -> dict:
    """一个事件进来，回一个 JSON 给平台（webhook 用；长连接直接调这个）。

    这不是 async：飞书要的是几毫秒内回 200，答话由 runner 在自己的线程里跑完
    再主动推送 —— 同一套逻辑在两种传输下都一样。
    """
    if (echo := challenge(payload)) is not None:
        return {"challenge": echo}
    incoming = parse_text_event(payload)
    if incoming is None:
        return {"code": 0}
    event_id = str((payload.get("header") or {}).get("event_id") or incoming.message_id)
    if not _seen.first_time(event_id):
        return {"code": 0}
    if not allowed(incoming.sender_id):
        logger(f"(feishu) ignored {incoming.sender_id}: not in FEISHU_ALLOWED_USER")
        send_text(incoming.chat_id, "This Lingxi serves someone else. Run your own!")
        return {"code": 0}
    if not incoming.chat_id:
        logger("(feishu) event has no chat_id; cannot answer")
        return {"code": 0}

    def work() -> None:
        run_gateway_turn_sync(runner, incoming.text,
                              lambda text: send_text(incoming.chat_id, text),
                              logger=logger)

    threading.Thread(target=work, daemon=True).start()
    return {"code": 0}


_seen = Seen()


# ---- transports -----------------------------------------------------------
def run_long_connection(runner: GatewayAgentRunner) -> None:
    """长连接：本机主动连飞书，所以 NAT / 没有公网 IP 也能收消息。"""
    try:
        import lark_oapi as lark
    except ImportError:
        raise SystemExit('Feishu long connection needs the extra: pip install "lingxi-agent[feishu]"'
                         "\n(or run the webhook mode: LINGXI_FEISHU_MODE=webhook)")

    def on_message(event) -> None:
        # The SDK hands back its own model; the pure half wants a dict (and
        # payload_from_sdk is where that shape is pinned by a test).
        handle_payload(payload_from_sdk(event), runner)

    handler = (lark.EventDispatcherHandler.builder("", "")
               .register_p2_im_message_receive_v1(on_message)
               .build())
    client = lark.ws.Client(app_id(), app_secret(), event_handler=handler,
                            log_level=lark.LogLevel.WARNING)
    print("Lingxi is listening on Feishu (long connection). Ctrl-C to stop.")
    print(posture())
    client.start()          # blocks until interrupted


@dataclass(frozen=True)
class WebhookConfig:
    """The complete, validated webhook listener configuration."""

    host: str
    port: int
    verification_token: str


def webhook_config(env=None) -> WebhookConfig:
    """Require every credential the webhook boundary depends on, or refuse.

    The long-connection transport needs none of this and keeps working with
    only app_id/app_secret. Encrypted-event mode is deliberately refused here:
    accepting it without implementing Feishu's decryption/authentication rules
    would make the gate a lie.
    """
    source = os.environ if env is None else env
    token = str(source.get("FEISHU_VERIFICATION_TOKEN", "") or "").strip()
    if not token:
        raise ValueError("set FEISHU_VERIFICATION_TOKEN before starting the Feishu webhook")
    if not allowed_ids(source):
        raise ValueError("set FEISHU_ALLOWED_USER before starting the Feishu webhook")
    if str(source.get("FEISHU_ENCRYPT_KEY", "") or "").strip():
        raise ValueError(
            "FEISHU_ENCRYPT_KEY is not supported by the webhook transport; "
            "unset it or use long connection mode")
    host = str(source.get("LINGXI_FEISHU_HOST", "") or "").strip() or "127.0.0.1"
    if any(ch.isspace() or ord(ch) < 33 for ch in host):
        raise ValueError("LINGXI_FEISHU_HOST must be one bind address")
    raw_port = str(source.get("LINGXI_FEISHU_PORT", "") or "").strip() or "5002"
    try:
        port = int(raw_port)
    except ValueError:
        raise ValueError("LINGXI_FEISHU_PORT must be a number from 1 to 65535") from None
    if not 1 <= port <= 65535:
        raise ValueError("LINGXI_FEISHU_PORT must be a number from 1 to 65535")
    return WebhookConfig(host=host, port=port, verification_token=token)


def webhook_token(payload: dict) -> str:
    """The Verification Token Feishu places inside the event itself.

    Event v2 carries it at header.token; the one-time URL verification
    challenge carries it at top-level token. Headers named X-Lark-* are not
    this value.
    """
    header = payload.get("header")
    if isinstance(header, dict) and isinstance(header.get("token"), str):
        return header["token"]
    top = payload.get("token")
    return top if isinstance(top, str) else ""


def webhook_authentic(payload: dict, expected: str) -> bool:
    """Fail closed unless the payload carries the configured token."""
    if not isinstance(expected, str) or not expected:
        return False
    given = webhook_token(payload)
    return bool(given) and _same(given, expected)


def webhook_server(runner: GatewayAgentRunner,
                   config: WebhookConfig | None = None):
    """Build the bound HTTP server for tests and ``serve_webhook``."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    config = config or webhook_config()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802 — http.server's spelling
            try:
                length = int(self.headers.get("Content-Length", "0") or "0")
            except (TypeError, ValueError):
                length = -1
            if length < 0:
                self.close_connection = True
                self._send({"error": "bad content length"}, 400)
                return
            if length > WEBHOOK_MAX_BYTES:
                self.close_connection = True
                self._send({"error": "request body too large"}, 413)
                return
            raw = self.rfile.read(length) if length else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, ValueError):
                self._send({"error": "bad json"}, 400)
                return
            if not isinstance(payload, dict):
                self._send({"error": "bad json"}, 400)
                return
            # Authenticate from the value Feishu signs into the event body.
            # No header, empty token, challenge or malformed body gets past
            # this line to handle_payload(), runner or send_text().
            if not webhook_authentic(payload, config.verification_token):
                self._send({"error": "unauthorized"}, 403)
                return
            self._send(handle_payload(payload, runner))

        def do_GET(self):  # noqa: N802
            self._send({"ok": True})

        def _send(self, body: dict, status: int = 200) -> None:
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    return ThreadingHTTPServer((config.host, config.port), Handler)


def serve_webhook(runner: GatewayAgentRunner, host: str | None = None,
                  port: int | None = None) -> None:
    """webhook 模式：默认只听本机；公网必须显式设 LINGXI_FEISHU_HOST。"""
    config = webhook_config()
    if host is not None or port is not None:
        config = replace(config, **({"host": host} if host is not None else {}),
                         **({"port": port} if port is not None else {}))
    server = webhook_server(runner, config)
    print(f"Lingxi is listening for Feishu webhooks on http://{config.host}:{config.port}/ — "
          "point the app's callback here (HTTPS via your tunnel).")
    print(posture())
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()


def _same(a: str, b: str) -> bool:
    import hmac

    return hmac.compare_digest(a, b)


def main() -> None:
    from lingxi.config import load_settings

    load_settings()                    # .env → os.environ, before reading the switch
    from lingxi.integrations import channel_enabled

    if not channel_enabled("feishu"):
        print("(feishu) 已在连接页停用（LINGXI_DISABLED_CHANNELS）—— 不启动。")
        return
    from lingxi.config import load_settings
    from lingxi.gateway.cli import _observer

    settings = load_settings()
    del settings                      # only here so .env is loaded before os.getenv
    if not app_id() or not app_secret():
        raise SystemExit("Set FEISHU_APP_ID and FEISHU_APP_SECRET in .env "
                         "(open.feishu.cn/app → 凭证与基础信息).")

    runner = GatewayAgentRunner(__import__("lingxi.app", fromlist=["Lingxi"]).Lingxi,
                                session_id="feishu", source="feishu", observer=_observer)
    mode = os.getenv("LINGXI_FEISHU_MODE", "").strip().lower()
    try:
        if mode == "webhook":
            try:
                serve_webhook(runner)
            except ValueError as exc:
                raise SystemExit(f"Feishu webhook was not started: {exc}") from None
        else:
            run_long_connection(runner)
    finally:
        runner.close()
