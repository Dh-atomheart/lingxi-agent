"""Send the two headers OpenCode Go asks every client for.

Their docs ("Where can I use it?") say a client should identify itself with its
own user agent and send a STABLE session id in `x-opencode-session` so requests
can be routed and prompt-cached. Without it the endpoint answers 400:
"Request is missing x-opencode-session and cannot be routed efficiently".

Nothing else about the provider was wrong — the 400 was the wire format, not
the key or the model.
"""

import pathlib

p = pathlib.Path("lingxi/loop/models.py")
s = p.read_text(encoding="utf-8")

# 1) the adapter takes headers
s = s.replace('''    def __init__(self, api_key: str, base_url: str | None = None, timeout: float = 120.0):
        import openai

        self._client = openai.OpenAI(api_key=api_key, base_url=base_url, timeout=timeout)''',
'''    def __init__(self, api_key: str, base_url: str | None = None, timeout: float = 120.0,
                 headers: dict | None = None):
        import openai

        self._client = openai.OpenAI(api_key=api_key, base_url=base_url, timeout=timeout,
                                     default_headers=headers or None)''')

# 2) the headers themselves, and who gets them
s = s.replace('''    return OpenAICompatClient(api_key=api_key, base_url=base_url, timeout=timeout)''',
'''    headers = _provider_headers(provider, base_url)
    return OpenAICompatClient(api_key=api_key, base_url=base_url, timeout=timeout, headers=headers)


# OpenCode's endpoints (Go and Zen) are the one place on this list that asks the
# CALLER to say who it is: their docs require a client user agent and a stable
# per-conversation id in `x-opencode-session`, and answer 400 without the id.
# A process is one assistant, so one id per process is stable enough for their
# routing and prompt caching; LINGXI_SESSION_ID overrides it when a deployment
# wants a container (or a gateway thread) to look like one conversation.
_SESSION_ID = os.getenv("LINGXI_SESSION_ID", "").strip() or uuid.uuid4().hex
_OPENCODE_HOST = "opencode.ai"


def _provider_headers(provider, base_url: str | None) -> dict:
    """Headers a provider needs beyond auth, keyed by where the request goes."""
    host = urlparse(base_url or provider.base_url or "").hostname or ""
    if not host.endswith(_OPENCODE_HOST):
        return {}
    from lingxi import __version__

    return {"User-Agent": f"lingxi-agent/{__version__}",
            "x-opencode-session": _SESSION_ID}''')

# 3) imports
if "\nimport uuid" not in s:
    s = s.replace("\nimport os\n", "\nimport os\nimport uuid\n", 1)
if "from urllib.parse import urlparse" not in s:
    s = s.replace("\nimport os\n", "\nimport os\nfrom urllib.parse import urlparse\n", 1)

p.write_text(s, encoding="utf-8")
print("patched models.py")
