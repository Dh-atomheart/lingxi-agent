"""Wire vocabulary shared by the daemon, its tests and the desktop client."""

from __future__ import annotations

PROTOCOL_VERSION = 1
APP_ID = "lingxi"

TOKEN_HEADER = "X-Lingxi-Token"
AUTHORIZATION_HEADER = "Authorization"
AUTH_SCHEME = "Bearer"

DISCOVERY_FILENAME = "daemon.json"
LOCK_FILENAME = "daemon.lock"

HEALTH_PATH = "/api/health"
META_PATH = "/api/v1/meta"
SHUTDOWN_PATH = "/api/v1/shutdown"
BOOTSTRAP_PATH = "/api/v1/bootstrap/nonce"
DAEMON_TOKEN_META = "lingxi-daemon-token"
BOOTSTRAP_PARAM = "bootstrap"
