import os
import sys
import tempfile
from pathlib import Path

# evals/ sits next to lingxi/, not inside it — make both importable when
# running `pytest evals` from the repo root.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


# Every test gets a throwaway home. Without this, a test that builds Settings()
# resolves to the repo's ./.lingxi-agent (a maintainer's real memory) or to the
# person's real ~/.lingxi-agent. Set before lingxi.config is imported, so a .env that
# names LINGXI_HOME cannot override it. Tests of the resolution rules pass their
# own env, cwd and user_home.
os.environ["LINGXI_HOME"] = tempfile.mkdtemp(prefix="lingxi-evals-")

# The suite's assertions are English, and lingxi.lang picks the UI language from
# the developer's locale (LANG=zh_CN.UTF-8 on any Chinese desktop, which is
# every machine this fork targets). Left alone, a fully correct change fails
# five key_locations tests on a Chinese laptop and passes on an English one —
# a suite that only measures the machine it runs on. Pin English here; the
# tests that check the Chinese path set LINGXI_LANG=zh themselves.
os.environ["LINGXI_LANG"] = "en"

# The optional integrations are OFF by default in production — no memory
# service and no page allowed to frame the dashboard. The suite exercises them,
# so it configures stand-ins here, once, before anything imports lingxi.
# Addresses end in .test, which RFC 2606 reserves: nothing can resolve one.
os.environ.setdefault("LINGXI_MEMORY_URL", "https://memory.example.test/mcp")
os.environ.setdefault("LINGXI_EMBED_ORIGINS", "https://embed.example.test")

# A developer's HTTP proxy must not intercept loopback. Clash and its corporate
# equivalent set a machine-wide proxy; on Windows that lives in the registry,
# where no environment variable reveals it, and every httpx-based client (the
# Anthropic SDK, the MCP transports) then sends a request for 127.0.0.1 through
# it. Three evals start a local server — the charges proxy and the two MCP http
# transports — and all three came back "502 Bad Gateway", which reads as a
# broken connector rather than a setting on the laptop. Loopback is never
# proxied in these tests.
_existing_no_proxy = os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or ""
_loopback = "127.0.0.1,localhost,::1"
os.environ["no_proxy"] = ",".join(part for part in (_existing_no_proxy, _loopback) if part)
os.environ["NO_PROXY"] = os.environ["no_proxy"]
