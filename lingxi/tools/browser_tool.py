"""browse_web — open a page, read it, and click things. Hermes's Browser tool.

search_web already answers "what does the web say". This is the other half:
a page that only exists as a page — a form, a table behind a click, a local
dashboard you are building — where the model has to LOOK at something and then
ACT on it.

The browser engine is Playwright (Microsoft, Apache-2.0): Chromium, real
rendering, real events. Nothing here re-implements a browser; this file is the
safety surface and the shape the model sees.

  ACTIONS   open(url) · read · click(selector|text) · type(selector, text) ·
            press(key) · back · links
  ONE PAGE  a single Chromium and a single page per process, reused across
            calls, so "open, click, read" is three calls on one session — the
            way a person browses.
  GUARDS    http(s) only. file://, data:, javascript: and about: are refused:
            the agent may read the web, never the disk through a URL.
            Navigation has a 20 s timeout; page text is capped at 6 000
            characters with the cut stated.
  OPT-IN    LINGXI_BROWSER_TOOL=1, because a browser is ~200 tokens of tool
            schema in every prompt and most turns never need it.

If Playwright is not installed the tool is simply not registered — Lingxi still
starts, and `browse_web` never appears in a prompt it cannot honour.
"""

from __future__ import annotations

import atexit
import os
import queue
import threading
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

from lingxi.tools.registry import Tool, ToolOutput

MAX_TEXT = 6000
NAV_TIMEOUT_MS = 20_000
ALLOWED_SCHEMES = ("http", "https")

_lock = threading.Lock()
_state: dict = {"pw": None, "browser": None, "page": None}
_jobs: queue.Queue = queue.Queue()
_worker_lock = threading.Lock()
_worker_thread: threading.Thread | None = None


def _browser_worker() -> None:
    while True:
        job = _jobs.get()
        if job is None:
            return
        fn, box, done = job
        try:
            box["value"] = fn()
        except BaseException as exc:  # noqa: BLE001 — returned to the caller
            box["error"] = exc
        finally:
            done.set()


def _on_worker(fn):
    """Run Playwright work on its one owner thread; sync API is thread-affine."""
    global _worker_thread
    if threading.current_thread() is _worker_thread:
        return fn()
    with _worker_lock:
        if _worker_thread is None or not _worker_thread.is_alive():
            _worker_thread = threading.Thread(
                target=_browser_worker, name="lingxi-browser", daemon=True)
            _worker_thread.start()
        done = threading.Event()
        box: dict = {}
        _jobs.put((fn, box, done))
    if not done.wait(90):
        raise TimeoutError("browser worker did not answer within 90s")
    if "error" in box:
        raise box["error"]
    return box.get("value")


def with_page(fn):
    """Run fn(page) on the browser owner thread (also useful in tests)."""
    return _on_worker(lambda: fn(_ensure_page()))


@dataclass
class Result:
    ok: bool
    text: str


def available() -> bool:
    try:
        import playwright.sync_api  # noqa: F401
    except Exception:
        return False
    return True


def _check_url(url: str) -> str:
    url = (url or "").strip()
    if not url:
        raise ValueError("No URL given.")
    low = url.lower()
    # A scheme without "//" never reaches urlparse as a scheme (javascript:,
    # data:, file:, about:), so name the dangerous ones before defaulting to
    # https — otherwise "javascript:alert(1)" becomes "https://javascript:alert(1)".
    for bad in ("javascript:", "data:", "file:", "about:", "vbscript:", "blob:"):
        if low.startswith(bad):
            raise ValueError(f"Refused: {bad} URLs are not allowed — the agent may read "
                             "the web, never the disk through a URL. Only http and https.")
    if "://" not in url:
        url = "https://" + url
    scheme = urlparse(url).scheme.lower()
    if scheme not in ALLOWED_SCHEMES:
        raise ValueError(f"Refused: {scheme}:// URLs are not allowed. Only http and https.")
    return url


def _local_browser() -> str:
    """A Chromium Playwright can drive without downloading its own build.

    LINGXI_CHROME_PATH wins; otherwise a cached Playwright Chromium, then Edge
    or Chrome already on the machine. Edge ships with Windows, which is the
    difference between "browse_web works after pip install" and "works after a
    120 MB download".
    """
    env = os.getenv("LINGXI_CHROME_PATH", "").strip()
    if env and Path(env).exists():
        return env
    home = Path.home()
    for pattern in ("AppData/Local/ms-playwright/chromium-*/chrome-win64/chrome.exe",
                    ".cache/ms-playwright/chromium-*/chrome-linux/chrome"):
        for hit in sorted(home.glob(pattern), reverse=True):
            return str(hit)
    for fixed in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                  r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                  r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                  r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"):
        if Path(fixed).exists():
            return fixed
    return ""


def _ensure_page():
    """One Chromium, one page, reused. Caller holds the lock."""
    from playwright.sync_api import sync_playwright

    if _state["page"] is not None:
        try:
            if not _state["page"].is_closed():
                return _state["page"]
        except Exception:
            pass
        _state["page"] = None

    if _state["pw"] is None:
        _state["pw"] = sync_playwright().start()
    if _state["browser"] is None or not _state["browser"].is_connected():
        launch = {"headless": True, "args": ["--disable-dev-shm-usage"]}
        local = _local_browser()
        if local:
            launch["executable_path"] = local
        _state["browser"] = _state["pw"].chromium.launch(**launch)
    ctx = _state["browser"].contexts[0] if _state["browser"].contexts else _state["browser"].new_context()
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.set_default_timeout(NAV_TIMEOUT_MS)
    _state["page"] = page
    return page


def _clip(text: str) -> str:
    text = "\n".join(line.rstrip() for line in (text or "").splitlines())
    text = "\n".join(line for line in text.split("\n") if line.strip())
    if len(text) <= MAX_TEXT:
        return text
    return text[:MAX_TEXT] + f"\n… truncated: {len(text) - MAX_TEXT} more characters"


def _describe(page) -> str:
    head = f"{page.title()} — {page.url}"
    body = _clip(page.inner_text("body"))
    return head + "\n\n" + (body or "(the page rendered no text)")


def _links(page, limit: int = 20) -> str:
    rows = page.eval_on_selector_all(
        "a[href]",
        "els => els.slice(0, 200).map(a => [a.innerText.trim().slice(0,80), a.href])")
    seen, out = set(), []
    for text, href in rows:
        if not text or href in seen:
            continue
        seen.add(href)
        out.append(f"- {text} → {href}")
        if len(out) >= limit:
            break
    return "\n".join(out) or "(no links on this page)"


def _target(page, selector: str):
    """A CSS selector, or Playwright's text= engine when it is not CSS-ish."""
    if selector.startswith(("text=", "#", ".", "//", "css=")) or any(
            c in selector for c in "[]>"):
        return page.locator(selector).first
    if selector.startswith("/"):                       # xpath
        return page.locator("xpath=" + selector).first
    # Plain text, so prefer something you can ACT on. The same words live in
    # several places: "记忆" is a sidebar link AND, once it has been said, a
    # <strong> inside a chat reply. get_by_text took whichever came first in
    # the DOM, so a click could land on the transcript — no error, no
    # navigation, and a report that said it clicked. Links and buttons first.
    for role in ("link", "button"):
        candidate = page.get_by_role(role, name=selector, exact=False)
        if candidate.count():
            return candidate.first
    return page.get_by_text(selector, exact=False).first


def _describe_target(loc) -> str:
    """What we are about to click, so the answer can say it."""
    try:
        return loc.evaluate(
            "el => ' <' + el.tagName.toLowerCase() + "
            "(el.getAttribute('href') ? ' href=' + el.getAttribute('href') : '') + '>'")
    except Exception:                                  # noqa: BLE001 — decoration only
        return ""


SUPPORTED = ("open", "goto", "navigate", "read", "text", "snapshot", "links",
             "click", "type", "press", "back", "close")


def _close_browser() -> None:
    page, browser, pw = _state.get("page"), _state.get("browser"), _state.get("pw")
    _state.update(page=None, browser=None, pw=None)
    for closer in (lambda: page and page.close(), lambda: browser and browser.close(),
                   lambda: pw and pw.stop()):
        try:
            closer()
        except Exception:
            pass


def shutdown() -> None:
    """Close Chromium and its driver; called by `close` and at process exit."""
    if _worker_thread is not None and _worker_thread.is_alive():
        try:
            _on_worker(_close_browser)
        except Exception:
            pass


atexit.register(shutdown)


def _run_on_page(action: str, target: str, selector: str, text: str, key: str) -> Result:
    try:
        with _lock:
            page = _ensure_page()
            if action in ("open", "goto", "navigate"):
                page.goto(target, wait_until="domcontentloaded")
                page.wait_for_timeout(350)      # let the first paint settle
                return Result(True, _describe(page))

            if action in ("read", "text", "snapshot"):
                return Result(True, _describe(page))

            if action == "links":
                return Result(True, _links(page))

            if action == "click":
                before = page.url
                target_loc = _target(page, selector)
                label = _describe_target(target_loc)
                target_loc.click()
                page.wait_for_timeout(500)
                # Report what actually happened. "clicked" used to mean only
                # "the click landed somewhere", which reads like success even
                # when the element was a paragraph and nothing moved.
                note = ""
                if page.url == before:
                    note = ("\n(no navigation — the target was"
                            + (label or " not a link")
                            + "; if you meant a link, click it by CSS selector, "
                              'e.g. a[href="#memory"])')
                return Result(True, f"clicked {selector}{label}{note}\n\n" + _describe(page))

            if action == "type":
                box = _target(page, selector)
                box.click()
                box.fill(text)
                if key:
                    box.press(key)
                    page.wait_for_timeout(500)
                return Result(True, f"typed into {selector}\n\n" + _describe(page))

            if action == "press":
                page.keyboard.press(key or "Enter")
                page.wait_for_timeout(400)
                return Result(True, f"pressed {key}\n\n" + _describe(page))

            if action == "back":
                page.go_back()
                page.wait_for_timeout(300)
                return Result(True, _describe(page))

            if action == "close":
                _close_browser()
                return Result(True, "browser closed")

            return Result(False, f"Unknown action '{action}'.")
    except ValueError as exc:
        return Result(False, str(exc))
    except Exception as exc:      # a Playwright timeout, a missing element, a dead tab
        return Result(False, f"Browser error: {type(exc).__name__}: {str(exc)[:300]}")


def run(action: str, url: str = "", selector: str = "", text: str = "",
        key: str = "Enter") -> Result:
    """Validate first, boot the browser second.

    A refusal must not depend on Playwright being installed: "file:// is not
    allowed" is the same answer whether or not a browser is available, and it
    must not cost a Chromium launch to say so.
    """
    action = (action or "read").strip().lower()
    if action not in SUPPORTED:
        return Result(False, f"Unknown action '{action}'. Use one of: "
                             "open, read, click, type, press, back, links, close.")
    target = ""
    if action in ("open", "goto", "navigate"):
        try:
            target = _check_url(url or selector)
        except ValueError as exc:
            return Result(False, str(exc))
    if action in ("click", "type") and not selector:
        return Result(False, f"{action} needs a selector (CSS) or the visible text.")
    try:
        return _on_worker(lambda: _run_on_page(action, target, selector, text, key))
    except Exception as exc:
        return Result(False, f"Browser error: {type(exc).__name__}: {str(exc)[:300]}")


def make_tool() -> Tool:
    def browse_web(action: str = "open", url: str = "", selector: str = "",
                   text: str = "", key: str = "Enter") -> ToolOutput:
        result = run(action, url=url, selector=selector, text=text, key=key)
        return ToolOutput(text=result.text, ok=result.ok,
                          error=None if result.ok else result.text)

    return Tool(
        name="browse_web",
        description=(
            "Open a web page and read or act on it — the tool for pages that only exist "
            "as pages (a form, a table behind a click, a local dashboard). Actions: "
            "open (navigate and read), read (current page text), click (CSS selector or "
            "visible text), type (fill a field, Enter by default), press, back, links, close. "
            "One browser session is reused across calls, so open → click → read works like "
            "a person browsing. http/https only; file:// and javascript: are refused. "
            "Use search_web for a read-only lookup instead — it is faster and cheaper."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string",
                           "enum": ["open", "read", "click", "type", "press", "back", "links", "close"],
                           "description": "What to do. Defaults to open."},
                "url": {"type": "string", "description": "The page to open (open action)."},
                "selector": {"type": "string",
                             "description": "CSS selector, or the visible text, of the element "
                                            "to click or type into."},
                "text": {"type": "string", "description": "Text to type (type action)."},
                "key": {"type": "string",
                        "description": "Key pressed after typing (default Enter), or the key "
                                       "for the press action."},
            },
            "required": ["action"],
        },
        fn=browse_web,
        group="terminal",
        read_only=lambda args: str(args.get("action") or "open").lower() in (
            "open", "goto", "navigate", "read", "text", "snapshot", "links"),
        open_world=True,
        guidance=("\nUse browse_web for pages that need clicking or reading; "
                  "search_web is cheaper for a plain lookup."),
    )
