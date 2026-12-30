"""DETERMINISTIC EVAL — workbench RPC sandbox, CAS, git and clues contracts.

Offline and hermetic: every filesystem root is a pytest tmp_path, git runs on
a throwaway local repository, and model-backed methods use a fake client. The
same `handle_request` / `handle_body` entry points and real HTTP route the
dashboard uses are exercised; requests never leave loopback.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

from lingxi.ops import dashboard, workbench_api
from lingxi.ops.workbench_api import WorkbenchError

SENSITIVE = [
    ".env",
    ".env.local",
    ".lingxi-agent/state.db",
    "credentials.json",
    "api_token.json",
    "id_rsa",
    ".git/config",
]


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-c", "user.name=Eval", "-c", "user.email=eval@example.invalid", *args],
        cwd=str(cwd), capture_output=True, text=True, encoding="utf-8",
        errors="replace", check=False, timeout=30,
    )
    assert proc.returncode == 0, f"git {' '.join(args)} failed: {proc.stderr}\n{proc.stdout}"
    return proc.stdout


def _make_link(link: Path, target: Path) -> bool:
    """Create a directory symlink (falling back to a Windows junction)."""
    try:
        os.symlink(target, link, target_is_directory=True)
        return True
    except (OSError, NotImplementedError):
        if os.name == "nt":
            proc = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                check=False, timeout=15)
            return proc.returncode == 0 and link.exists()
    return False


@pytest.fixture
def wb(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    dl = tmp_path / "deliverables"
    home = tmp_path / "home"
    outside = tmp_path / "outside"
    for d in (ws, dl, home, outside):
        d.mkdir(parents=True)
    (outside / "outside.txt").write_text("TOP-SECRET-OUTSIDE-CONTENT", encoding="utf-8")
    monkeypatch.setenv("LINGXI_WORKBENCH_WORKSPACE", str(ws))
    monkeypatch.setenv("LINGXI_WORKSPACE", str(dl))
    monkeypatch.setenv("LINGXI_HOME", str(home))
    # Sensitive files inside the workspace: their contents must never leak.
    (ws / ".env").write_text("SECRET_ENV_VALUE", encoding="utf-8")
    (ws / ".env.local").write_text("SECRET_ENV_LOCAL", encoding="utf-8")
    (ws / ".lingxi-agent").mkdir()
    (ws / ".lingxi-agent" / "state.db").write_text("SECRET_STATE_DB", encoding="utf-8")
    (ws / "credentials.json").write_text("SECRET_CREDENTIALS", encoding="utf-8")
    (ws / "api_token.json").write_text("SECRET_API_TOKEN", encoding="utf-8")
    (ws / "id_rsa").write_text("SECRET_PRIVATE_KEY", encoding="utf-8")
    if shutil.which("git"):
        _git(ws, "init", "-q", "-b", "main")
        # CI runners have no global git identity; commits made through the
        # workbench RPC must see a local identity just like a developer repo.
        _git(ws, "config", "user.name", "Eval")
        _git(ws, "config", "user.email", "eval@example.invalid")
        (ws / "a.txt").write_text("base\n", encoding="utf-8")
        (ws / ".gitignore").write_text(".env*\ncredentials.json\napi_token.json\nid_rsa\n.lingxi-agent/\n",
                                      encoding="utf-8")
        _git(ws, "add", "a.txt", ".gitignore")
        _git(ws, "commit", "-q", "-m", "base")
        _git(ws, "checkout", "-q", "-b", "feature")
        (ws / "a.txt").write_text("feature\n", encoding="utf-8")
        _git(ws, "commit", "-q", "-am", "feature change")
        _git(ws, "checkout", "-q", "main")
        (ws / "b.txt").write_text("main\n", encoding="utf-8")
        _git(ws, "add", "b.txt")
        _git(ws, "commit", "-q", "-m", "main change")
        _git(ws, "merge", "-q", "--no-ff", "feature", "-m", "merge feature")
    return SimpleNamespace(ws=ws, dl=dl, home=home, outside=outside, tmp=tmp_path)


def call(method, params=None, *, client_ip="127.0.0.1"):
    status, body = workbench_api.handle_request(
        {"method": method, "params": {} if params is None else params}, client_ip=client_ip)
    return status, body


def test_fs_tree_depth_one_is_lazy_and_default_stays_recursive(wb):
    """The Files tab asks one level at a time; no request may walk a whole
    repository before the first folder row paints. The default stays the full
    bounded walk older callers rely on."""
    deep = wb.ws / "nested" / "deep"
    deep.mkdir(parents=True)
    (deep / "leaf.txt").write_text("leaf\n", encoding="utf-8")

    root = ok("fs.tree", {"root": "workspace", "paths": [""], "depth": 1})
    root_paths = {entry["path"] for entry in root["entries"]}
    assert "nested" in root_paths
    assert "nested/deep" not in root_paths
    assert "nested/deep/leaf.txt" not in root_paths

    one = ok("fs.tree", {"root": "workspace", "paths": ["nested"], "depth": 1})
    assert {entry["path"] for entry in one["entries"]} == {"nested/deep"}

    full = ok("fs.tree", {"root": "workspace", "paths": ["nested"]})
    assert "nested/deep/leaf.txt" in {entry["path"] for entry in full["entries"]}


def test_fs_read_pages_never_split_multibyte_characters(wb):
    """The editor concatenates pages before saving. Slicing the file on raw
    byte offsets turned a split é into two replacement characters and silently
    corrupted the saved file, so the contract is character-safe pages that
    concatenate back to the exact source."""
    text = ("a" * 65535) + "é" + ("b" * 65535) + "你好，灵犀\n"
    (wb.ws / "utf8-long.txt").write_bytes(text.encode("utf-8"))
    pages = []
    for page in (1, 2, 3):
        body = ok("fs.read", {"root": "workspace", "path": "utf8-long.txt",
                              "page": page, "page_bytes": 65536})
        pages.append(body["content"])
        assert "\ufffd" not in body["content"]
    assert "".join(pages) == text

    tiny = []
    for page in (1, 2, 3, 4):
        body = ok("fs.read", {"root": "workspace", "path": "utf8-long.txt",
                              "page": page, "page_bytes": 7})
        tiny.append(body["content"])
    assert "".join(tiny) == text[:28]


def ok(method, params=None):
    status, body = call(method, params)
    assert status == 200, f"{method} returned {status}: {body}"
    assert body.get("ok") is True, body
    return body


def test_path_traversal_absolute_and_symlink_escapes_are_403(wb):
    # Relative traversal.
    for rel in ("../outside/outside.txt", "sub/../../outside/outside.txt", "..\\outside\\outside.txt"):
        status, body = call("fs.read", {"root": "workspace", "path": rel})
        assert status == 403, (rel, status, body)
        assert "TOP-SECRET-OUTSIDE-CONTENT" not in json.dumps(body)
        assert body["ok"] is False and body["error"] in ("forbidden_path", "protected_path")
    # Absolute paths, POSIX and Windows drive/UNC forms.
    for rel in (str(wb.outside / "outside.txt"), "/etc/passwd", "C:/Windows/win.ini",
                "C:\\Windows\\win.ini", "\\\\server\\share\\file.txt"):
        status, body = call("fs.read", {"root": "workspace", "path": rel})
        assert status == 403, (rel, status, body)
        assert "TOP-SECRET-OUTSIDE-CONTENT" not in json.dumps(body)
    # A symlink/junction inside the workspace pointing outside must not escape.
    link = wb.ws / "escape_link"
    if _make_link(link, wb.outside):
        try:
            for method, params in (
                ("fs.read", {"root": "workspace", "path": "escape_link/outside.txt"}),
                ("fs.tree", {"root": "workspace", "paths": ["escape_link"]}),
                ("fs.write", {"root": "workspace", "path": "escape_link/outside.txt",
                              "content": "pwned", "expected_mtime_ms": 0}),
                ("fs.search", {"root": "workspace", "query": "TOP-SECRET", "mode": "content"}),
            ):
                status, body = call(method, params)
                assert status == 403, (method, status, body)
                assert "TOP-SECRET-OUTSIDE-CONTENT" not in json.dumps(body)
            assert (wb.outside / "outside.txt").read_text(encoding="utf-8") == "TOP-SECRET-OUTSIDE-CONTENT"
        finally:
            try:
                link.rmdir() if link.exists() else None
            except OSError:
                pass
    with pytest.raises(WorkbenchError) as bad:
        workbench_api.resolve_safe_path("workspace", "../outside.txt")
    assert bad.value.status == 403


def test_sensitive_closed_set_blocked_and_never_listed(wb):
    ws = wb.ws
    before = {p: (ws / p).read_bytes() for p in SENSITIVE}
    status, tree = call("fs.tree", {"root": "workspace", "paths": [""]})
    assert status == 200 and tree["ok"] is True
    names = {e["path"] for e in tree["entries"]} | {e["name"] for e in tree["entries"]}
    for p in SENSITIVE:
        assert p not in names, f"protected path listed in tree: {p}"
    for p in (".git", ".lingxi-agent"):
        assert not any(e["path"] == p or e["path"].startswith(p + "/") for e in tree["entries"]), p
    dumped = json.dumps(tree)
    for secret in ("SECRET_ENV_VALUE", "SECRET_ENV_LOCAL", "SECRET_STATE_DB",
                   "SECRET_CREDENTIALS", "SECRET_API_TOKEN", "SECRET_PRIVATE_KEY"):
        assert secret not in dumped
    for path in SENSITIVE:
        assert workbench_api.is_protected_path(path)
        for method, params in (
            ("fs.read", {"root": "workspace", "path": path}),
            ("fs.write", {"root": "workspace", "path": path, "content": "pwned"}),
            ("git.diff", {"scope": "unstaged", "path": path}),
        ):
            status, body = call(method, params)
            assert status == 403, (method, path, status, body)
            assert body.get("error") == "protected_path", body
            assert "SECRET" not in json.dumps(body)
    status, search = call("fs.search", {"root": "workspace", "query": "SECRET_ENV_VALUE", "mode": "content"})
    assert status == 200 and search["results"] == []
    status, search = call("fs.search", {"root": "workspace", "query": "id_rsa", "mode": "name"})
    assert status == 200 and search["results"] == []
    assert {p: (ws / p).read_bytes() for p in SENSITIVE} == before, "protected files must not be modified"
    for extra in (".env.production", "my_token.json", "client_secret_x.json", "deploy.pem",
                  "server.key", ".ssh/config", ".aws/credentials", "id_ed25519.pub", ".netrc"):
        assert workbench_api.is_protected_path(extra), extra
    assert not workbench_api.is_protected_path("workspace/src/notes.md")


def test_unknown_method_non_loopback_and_bad_bodies(wb):
    status, body = call("shell.exec", {"cmd": "whoami"})
    assert status == 400 and body["ok"] is False and body["error"] == "unknown_method"
    status, body = call("git.push", {})
    assert status == 400 and body["error"] == "unknown_method"
    for ip in ("10.0.0.5", "203.0.113.9", "192.168.1.2", "not-an-ip", ""):
        status, body = call("wb.roots", client_ip=ip)
        assert status == 403 and body["ok"] is False, (ip, status, body)
        status, body = workbench_api.handle_body(b'{"method":"wb.roots"}', client_ip=ip)
        assert status == 403 and body["ok"] is False
    for good_ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
        assert call("wb.roots", client_ip=good_ip)[0] == 200
    status, body = workbench_api.handle_body(b"[]", client_ip="127.0.0.1")
    assert status == 400 and body["error"] == "bad_request"
    status, body = workbench_api.handle_body(b"{not json", client_ip="127.0.0.1")
    assert status == 400 and body["error"] == "bad_request"
    status, body = call("fs.read", {"root": "C:/", "path": "x"})
    assert status == 400 and body["error"] == "bad_root"
    status, body = call("fs.read", {"root": "workspace"})
    assert status == 400 and body["error"] == "bad_request"
    status, body = workbench_api.handle_request({"method": "fs.read", "params": []})
    assert status == 400 and body["error"] == "bad_request"


def test_http_route_is_wired_loopback_and_closed_set(wb):
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), dashboard.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        def post(payload):
            req = urllib.request.Request(
                base + "/api/workbench", data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=10) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                return err.code, json.loads(err.read().decode("utf-8"))

        status, body = post({"method": "wb.roots", "params": {}})
        assert status == 200 and body["ok"] is True
        assert set(body["roots"]) == {"workspace", "deliverables"}
        assert body["roots"]["workspace"]["exists"] is True
        assert body["roots"]["workspace"]["is_git"] is True
        status, body = post({"method": "shell.exec", "params": {}})
        assert status == 400 and body["error"] == "unknown_method"
        status, body = post({"method": "fs.read", "params": {"root": "workspace", "path": ".env"}})
        assert status == 403 and body["error"] == "protected_path"
        assert "SECRET_ENV_VALUE" not in json.dumps(body)
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def test_fs_read_paginates_150kb_exactly_and_rejects_overflow(wb):
    content = "".join(f"{i:05d}" + "x" * 74 + "\n" for i in range(1920))
    assert len(content.encode("utf-8")) == 153_600
    (wb.ws / "big.txt").write_bytes(content.encode("utf-8"))
    pages = []
    for page in (1, 2, 3):
        body = ok("fs.read", {"root": "workspace", "path": "big.txt", "page": page})
        assert body["page"] == page and body["total_pages"] == 3
        assert body["total_bytes"] == 153_600
        assert body["binary"] is False
        pages.append(body["content"])
    assert pages[0] == content[:65536]
    assert pages[1] == content[65536:131072]
    assert pages[2] == content[131072:]
    assert len(pages[0]) == 65536 and len(pages[1]) == 65536 and len(pages[2]) == 22528
    assert "".join(pages) == content
    custom = ok("fs.read", {"root": "workspace", "path": "big.txt", "page": 2, "page_bytes": 10000})
    assert custom["content"] == content[10000:20000] and custom["total_pages"] == 16
    # Asking beyond the last page clamps to the last page rather than 500ing.
    last = ok("fs.read", {"root": "workspace", "path": "big.txt", "page": 999})
    assert last["page"] == 3 and last["content"] == pages[2]


def test_fs_read_binary_detection_and_encoding(wb):
    payload = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\xff\xfe binary bytes"
    (wb.ws / "image.bin").write_bytes(payload)
    body = ok("fs.read", {"root": "workspace", "path": "image.bin"})
    assert body["binary"] is True
    assert body["content"] == ""
    assert body["truncated"] is True and body["total_bytes"] == len(payload)
    assert isinstance(body["mtime_ms"], int)
    (wb.ws / "gbk.txt").write_bytes("你好，灵犀".encode("gb18030"))
    decoded = ok("fs.read", {"root": "workspace", "path": "gbk.txt"})
    assert decoded["binary"] is False and decoded["content"] == "你好，灵犀"
    (wb.ws / "bom.txt").write_bytes(b"\xef\xbb\xbfhello")
    bom = ok("fs.read", {"root": "workspace", "path": "bom.txt"})
    assert bom["content"] == "hello" and bom["binary"] is False


def test_fs_write_cas_conflict_then_success(wb):
    target = wb.ws / "note.txt"
    target.write_text("original\n", encoding="utf-8")
    current = ok("fs.read", {"root": "workspace", "path": "note.txt"})["mtime_ms"]
    stale = current - 60_000
    status, body = call("fs.write", {"root": "workspace", "path": "note.txt",
                                     "content": "loser overwrite", "expected_mtime_ms": stale})
    assert status == 409 and body["ok"] is False and body["error"] == "mtime_conflict"
    assert target.read_text(encoding="utf-8") == "original\n"
    status, body = call("fs.write", {"root": "workspace", "path": "note.txt",
                                     "content": "missing expected"})
    assert status == 409 and body["error"] == "mtime_conflict"
    status, body = call("fs.write", {"root": "workspace", "path": "note.txt",
                                     "content": "bool expected", "expected_mtime_ms": True})
    assert status == 409
    assert target.read_text(encoding="utf-8") == "original\n"
    result = ok("fs.write", {"root": "workspace", "path": "note.txt",
                             "content": "updated\n", "expected_mtime_ms": current})
    assert target.read_text(encoding="utf-8") == "updated\n"
    assert isinstance(result["mtime_ms"], int)
    assert result["mtime_ms"] == ok("fs.read", {"root": "workspace", "path": "note.txt"})["mtime_ms"]
    assert result["mtime_ms"] >= current
    (wb.dl / "artifact.txt").write_text("artifact\n", encoding="utf-8")
    status, body = call("fs.write", {"root": "deliverables", "path": "artifact.txt",
                                     "content": "changed", "expected_mtime_ms": 0})
    assert status == 403 and body["error"] == "read_only"
    assert (wb.dl / "artifact.txt").read_text(encoding="utf-8") == "artifact\n"


@pytest.mark.parametrize("encoding,has_bom", [
    ("utf-8", False),
    ("utf-8-sig", True),
    ("gb18030", False),
])
def test_fs_write_preserves_encoding_bom_crlf_and_complete_revision(wb, encoding, has_bom):
    name = "roundtrip-" + encoding + ".txt"
    original = "第一行\r\nalpha\r\n灵犀\r\n"
    raw = original.encode(encoding, errors="strict")
    assert raw.startswith(b"\xef\xbb\xbf") is has_bom
    (wb.ws / name).write_bytes(raw)
    before = ok("fs.read", {"root": "workspace", "path": name, "full": True})
    assert before["encoding"] == encoding and before["has_bom"] is has_bom
    assert before["content"] == original and "\ufffd" not in before["content"]
    assert len(before["revision_sha256"]) == 64 and before["full"] is True
    edited = "第一行\r\nchanged\r\n灵犀\r\n"
    result = ok("fs.write", {
        "root": "workspace", "path": name, "content": edited,
        "expected_mtime_ms": before["mtime_ms"],
        "expected_revision_sha256": before["revision_sha256"],
        "encoding": encoding, "has_bom": has_bom,
    })
    assert (wb.ws / name).read_bytes() == edited.encode(encoding, errors="strict")
    assert result["encoding"] == encoding and result["has_bom"] is has_bom
    after = ok("fs.read", {"root": "workspace", "path": name, "full": True})
    assert after["content"] == edited and after["revision_sha256"] == result["revision_sha256"]
    stale = call("fs.write", {
        "root": "workspace", "path": name, "content": "stale\r\n",
        "expected_mtime_ms": before["mtime_ms"],
        "expected_revision_sha256": before["revision_sha256"],
        "encoding": encoding, "has_bom": has_bom,
    })
    assert stale[0] == 409 and stale[1]["error"] == "revision_conflict"
    assert (wb.ws / name).read_bytes() == edited.encode(encoding, errors="strict")


def test_fs_read_does_not_replace_undecodable_or_truncate_full_edits(wb):
    late_bad = b"a" * 5000 + b"\xff\xfe"
    (wb.ws / "late-bad.txt").write_bytes(late_bad)
    status, body = call("fs.read", {"root": "workspace", "path": "late-bad.txt", "full": True})
    assert status == 422 and body["error"] == "undecodable_text"
    assert "\ufffd" not in json.dumps(body)
    (wb.ws / "gb.txt").write_bytes("你好".encode("gb18030"))
    gb = ok("fs.read", {"root": "workspace", "path": "gb.txt"})
    status, body = call("fs.write", {
        "root": "workspace", "path": "gb.txt", "content": "changed",
        "expected_mtime_ms": gb["mtime_ms"],
        "expected_revision_sha256": gb["revision_sha256"],
        "encoding": "utf-8", "has_bom": False,
    })
    assert status == 409 and body["error"] == "encoding_conflict"
    assert (wb.ws / "gb.txt").read_bytes() == "你好".encode("gb18030")
    status, body = call("fs.write", {
        "root": "workspace", "path": "gb.txt", "content": "changed \ud800",
        "expected_mtime_ms": gb["mtime_ms"],
        "expected_revision_sha256": gb["revision_sha256"],
        "encoding": "gb18030", "has_bom": False,
    })
    assert status == 422 and body["error"] == "unencodable_text"
    assert (wb.ws / "gb.txt").read_bytes() == "你好".encode("gb18030")
    (wb.ws / "binary.bin").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00secret")
    binary = ok("fs.read", {"root": "workspace", "path": "binary.bin", "full": True})
    assert binary["binary"] is True and binary["content"] == "" and binary["encoding"] is None


def test_fs_full_read_never_loads_more_than_the_editor_limit(wb, monkeypatch):
    monkeypatch.setattr(workbench_api, "MAX_WRITE_CHARS", 12)
    (wb.ws / "long.txt").write_text("0123456789abcdef", encoding="utf-8")
    page = ok("fs.read", {"root": "workspace", "path": "long.txt", "page_bytes": 8})
    assert page["content"] == "01234567" and page["total_chars"] == 16
    status, body = call("fs.read", {"root": "workspace", "path": "long.txt", "full": True})
    assert status == 413 and body["error"] == "too_large"


def test_fs_mutate_create_mkdir_rename_delete_and_guards(wb):
    ws = wb.ws
    assert ok("fs.mutate", {"root": "workspace", "op": "mkdir", "path": "newdir"})["op"] == "mkdir"
    assert (ws / "newdir").is_dir()
    ok("fs.mutate", {"root": "workspace", "op": "create", "path": "newdir/a.txt", "content": "hello"})
    assert (ws / "newdir" / "a.txt").read_text(encoding="utf-8") == "hello"
    status, body = call("fs.mutate", {"root": "workspace", "op": "create", "path": "newdir/a.txt"})
    assert status == 409 and body["error"] == "already_exists"
    ok("fs.mutate", {"root": "workspace", "op": "rename", "path": "newdir/a.txt",
                     "to_path": "newdir/b.txt"})
    assert not (ws / "newdir" / "a.txt").exists()
    assert (ws / "newdir" / "b.txt").read_text(encoding="utf-8") == "hello"
    for params, code in (
        ({"root": "workspace", "op": "rename", "path": "newdir/b.txt", "to_path": "../evil.txt"}, 403),
        ({"root": "workspace", "op": "delete", "path": ""}, 400),
        ({"root": "workspace", "op": "delete", "path": ".env"}, 403),
        ({"root": "workspace", "op": "create", "path": ".env"}, 403),
        ({"root": "workspace", "op": "chmod", "path": "newdir"}, 400),
        ({"root": "workspace", "op": "delete", "path": "../outside/outside.txt"}, 403),
        ({"root": "deliverables", "op": "create", "path": "new.txt"}, 403),
    ):
        status, body = call("fs.mutate", params)
        assert status == code, (params, status, body)
    assert (ws / "newdir" / "b.txt").exists()
    assert (wb.outside / "outside.txt").exists()
    ok("fs.mutate", {"root": "workspace", "op": "delete", "path": "newdir"})
    assert not (ws / "newdir").exists()
    status, body = call("fs.mutate", {"root": "workspace", "op": "delete", "path": "newdir"})
    assert status == 404 and body["error"] == "not_found"


def test_fs_search_name_and_content_skip_excluded_and_large(wb):
    (wb.ws / "src").mkdir()
    (wb.ws / "src" / "notes.md").write_text("alpha\nfind this needle\nomega needle\n", encoding="utf-8")
    (wb.ws / "src" / "other.txt").write_text("nothing to see\n", encoding="utf-8")
    (wb.ws / "node_modules").mkdir()
    (wb.ws / "node_modules" / "needle.js").write_text("needle\n", encoding="utf-8")
    by_name = ok("fs.search", {"root": "workspace", "query": "notes", "mode": "name"})
    assert [r["path"] for r in by_name["results"]] == ["src/notes.md"]
    by_content = ok("fs.search", {"root": "workspace", "query": "NEEDLE", "mode": "content", "limit": 5})
    lines = [(r["path"], r["line"], r["text"]) for r in by_content["results"]]
    assert lines == [("src/notes.md", 2, "find this needle"), ("src/notes.md", 3, "omega needle")], lines
    assert by_content["truncated"] is False
    limited = ok("fs.search", {"root": "workspace", "query": "needle", "mode": "content", "limit": 1})
    assert len(limited["results"]) == 1 and limited["truncated"] is True
    # The engine skips node_modules, hidden binaries, protected files, and files > 1MB.
    (wb.ws / "big.txt").write_text("needle\n" * 200_000, encoding="utf-8")
    again = ok("fs.search", {"root": "workspace", "query": "needle", "mode": "content", "limit": 80})
    assert all(r["path"] == "src/notes.md" for r in again["results"])
    status, body = call("fs.search", {"root": "workspace", "query": "   ", "mode": "name"})
    assert status == 400 and body["error"] == "bad_request"
    status, body = call("fs.search", {"root": "workspace", "query": "x", "mode": "regex"})
    assert status == 400 and body["error"] == "bad_request"


@pytest.mark.skipif(not shutil.which("git"), reason="git binary unavailable")
def test_git_porcelain_status_session_mark_stage_unstage_diff_discard(wb):
    ws = wb.ws
    (ws / "b.txt").write_text("main-edited\n", encoding="utf-8")
    (ws / "staged.txt").write_text("staged content\n", encoding="utf-8")
    (ws / "untracked.txt").write_text("untracked content\n", encoding="utf-8")
    _git(ws, "add", "staged.txt")

    recent = ok("git.status", {"session_started_ms": 0})
    assert recent["branch"] == "main"
    assert {e["path"] for e in recent["staged"]} == {"staged.txt"}
    assert {e["path"] for e in recent["unstaged"]} == {"b.txt"}
    assert {e["path"] for e in recent["untracked"]} == {"untracked.txt"}
    assert all(e["in_session"] is True for e in recent["staged"] + recent["unstaged"] + recent["untracked"])
    future = ok("git.status", {"session_started_ms": 4_102_444_800_000})
    assert all(e["in_session"] is False for e in future["staged"] + future["unstaged"] + future["untracked"])
    status, body = call("git.status", {"session_started_ms": "yesterday"})
    assert status == 400 and body["error"] == "bad_request"

    # Diff shapes: unstaged, staged, untracked synthetic and bad scopes/revisions.
    unstaged = ok("git.diff", {"scope": "unstaged", "path": "b.txt"})
    assert "+main-edited" in unstaged["diff"] and "-main" in unstaged["diff"]
    staged = ok("git.diff", {"scope": "staged", "path": "staged.txt"})
    assert "+staged content" in staged["diff"]
    untracked = ok("git.diff", {"scope": "unstaged", "path": "untracked.txt"})
    assert "new file mode" in untracked["diff"] and "+untracked content" in untracked["diff"]
    for params, code in (
        ({"scope": "bogus", "path": "b.txt"}, 400),
        ({"scope": "commit", "rev": "--help"}, 400),
        ({"scope": "commit", "rev": "HEAD; rm -rf /"}, 400),
        ({"scope": "commit", "rev": "abc"}, 400),
    ):
        status, body = call("git.diff", params)
        assert status == code, (params, status, body)

    # Stage / unstage round-trip on a tracked modified file.
    ok("git.stage", {"paths": ["b.txt"]})
    status_after = ok("git.status", {})
    assert {e["path"] for e in status_after["staged"]} >= {"staged.txt", "b.txt"}
    ok("git.unstage", {"paths": ["b.txt"]})
    status_after = ok("git.status", {})
    assert "b.txt" in {e["path"] for e in status_after["unstaged"]}
    assert "b.txt" not in {e["path"] for e in status_after["staged"]}

    # Discard: tracked restore needs no confirm; untracked deletion does.
    status, body = call("git.discard", {"paths": ["untracked.txt"]})
    assert status == 400 and body["error"] == "confirm_required"
    assert (ws / "untracked.txt").exists()
    ok("git.discard", {"paths": ["untracked.txt"], "confirm": True})
    assert not (ws / "untracked.txt").exists()
    ok("git.discard", {"paths": ["b.txt"]})
    assert (ws / "b.txt").read_text(encoding="utf-8") == "main\n"
    status, body = call("git.discard", {"paths": ["does-not-exist.txt"]})
    assert status == 404
    for paths in (["--help"], ["../outside/outside.txt"], [".git/config"], []):
        status, body = call("git.stage", {"paths": paths})
        assert status in (400, 403), (paths, status, body)
    assert not list(wb.ws.parent.glob("hacked*"))


@pytest.mark.skipif(not shutil.which("git"), reason="git binary unavailable")
def test_git_graph_is_readonly_and_commit_detail_validates_rev(wb):
    ws = wb.ws
    head_before = _git(ws, "rev-parse", "HEAD").strip()
    status_before = _git(ws, "status", "--porcelain=v1")
    graph = ok("git.graph", {"limit": 20})
    assert graph["truncated"] is False
    commits = graph["commits"]
    assert len(commits) >= 4
    by_hash = {c["hash"]: c for c in commits}
    head = by_hash[head_before]
    assert len(head["parents"]) == 2, "merge commit keeps both parents for the lane renderer"
    assert "main" in graph["branches"] and "feature" in graph["branches"]
    for commit in commits:
        assert len(commit["hash"]) == 40
        assert set(commit) >= {"hash", "short", "parents", "refs", "author", "email",
                               "rel_time", "date", "subject"}
        assert all(parent in by_hash for parent in commit["parents"])
    filtered = ok("git.graph", {"branch": "feature", "limit": 10})
    assert filtered["branch"] == "feature" and filtered["commits"]
    assert len(filtered["commits"]) <= len(commits)
    assert all("merge feature" not in c["subject"] for c in filtered["commits"])
    limited = ok("git.graph", {"limit": 2})
    assert len(limited["commits"]) == 2 and limited["truncated"] is True
    for branch in ("--help", "main;rm -rf /", "main..feature", "-x", "bad branch"):
        status, body = call("git.graph", {"branch": branch})
        assert status == 400 and body["ok"] is False, (branch, status, body)
    assert _git(ws, "rev-parse", "HEAD").strip() == head_before, "git.graph must never move HEAD"
    assert _git(ws, "status", "--porcelain=v1") == status_before

    status, body = call("git.commit_detail", {"rev": "--help"})
    assert status == 400 and body["error"] == "invalid_rev"
    detail = ok("git.commit_detail", {"rev": head_before[:7]})
    assert detail["commit"]["hash"] == head_before
    detail_files = {f["path"] for f in detail["files"]}
    assert "a.txt" in detail_files


@pytest.mark.skipif(not shutil.which("git"), reason="git binary unavailable")
def test_git_commit_refuses_empty_message_and_empty_index(wb):
    ws = wb.ws
    status, body = call("git.commit", {"message": "   "})
    assert status == 400 and body["error"] == "bad_request"
    status, body = call("git.commit", {"message": "nothing staged"})
    assert status == 400 and body["error"] == "nothing_staged"
    (ws / "commit-me.txt").write_text("new\n", encoding="utf-8")
    ok("git.stage", {"paths": ["commit-me.txt"]})
    result = ok("git.commit", {"message": "feat(eval): add commit-me"})
    assert len(result["commit"]) == 40
    assert _git(ws, "log", "-1", "--format=%s").strip() == "feat(eval): add commit-me"


@pytest.mark.skipif(not shutil.which("git"), reason="git binary unavailable")
def test_git_suggest_message_uses_active_model_without_network_or_main_context(wb, monkeypatch):
    ws = wb.ws
    (ws / "suggest.txt").write_text("brand new content\n", encoding="utf-8")
    ok("git.stage", {"paths": ["suggest.txt"]})
    seen = {}

    class FakeMessages:
        def create(self, **kwargs):
            seen.update(kwargs)
            return SimpleNamespace(
                content=[SimpleNamespace(type="text", text="feat(workbench): suggest commits\n\nAdds AI message help.")],
                usage=SimpleNamespace(input_tokens=50, output_tokens=9),
                stop_reason="end_turn")

    fake_settings = SimpleNamespace(home=wb.home, provider="fake", model="fake-model")
    monkeypatch.setattr(workbench_api, "_active_model",
                        lambda: (fake_settings, SimpleNamespace(messages=FakeMessages())))
    result = ok("git.suggest_message", {"lang": "en"})
    assert result["subject"] == "feat(workbench): suggest commits"
    assert result["body"] == "Adds AI message help."
    assert result["message"] == result["subject"] + "\n\n" + result["body"]
    prompt = seen["messages"][0]["content"]
    assert "brand new content" in prompt and "English" in prompt
    ledger = (wb.home / "usage.jsonl").read_text(encoding="utf-8")
    records = [json.loads(line) for line in ledger.splitlines() if line.strip()]
    assert records[-1]["kind"] == "wb_commit" and records[-1]["in"] == 50 and records[-1]["out"] == 9
    assert "brand new content" not in ledger
    status, body = call("git.suggest_message", {"lang": "fr"})
    assert status == 400 and body["error"] == "bad_request"


def test_clues_crud_export_import_idempotent_leaves_siblings_untouched(wb, monkeypatch):
    keep = wb.home / "unrelated.txt"
    keep.write_text("keep me intact\n", encoding="utf-8")
    first = ok("clues.save", {"clue": {
        "type": "file_snippet", "content": "alpha clue body", "alias": "@arch",
        "title": "Architecture", "tags": ["design"], "source": "notes",
        "path": "src/a.py", "line_start": 3, "line_end": 8}})
    assert first["created"] is True
    cid = first["item"]["id"]
    again = ok("clues.save", {"clue": {"type": "file_snippet", "content": "alpha clue body",
                                       "title": "Architecture", "source": "notes"}})
    assert again["created"] is False and again["item"]["id"] == cid
    second = ok("clues.save", {"clue": {"type": "memory_pin", "content": "remember this",
                                        "collection": "Research"}})
    assert second["item"]["collection_id"].startswith("col_")
    # The real form sends collection_id:null alongside a new collection name.
    client_shaped = ok("clues.save", {"clue": {"type": "note", "content": "client payload",
                                              "collection_id": None, "collection": "Client"}})
    assert client_shaped["item"]["collection_id"].startswith("col_")
    listed = ok("clues.list", {})
    assert any(c["name"] == "Client" for c in listed["collections"])
    cleared = ok("clues.save", {"clue": {"id": client_shaped["item"]["id"], "content": "client payload",
                                         "collection_id": None}})
    assert cleared["item"].get("collection_id") is None
    listed = ok("clues.list", {})
    assert len(listed["items"]) == 3 and len(listed["collections"]) == 2
    status, body = call("clues.save", {"clue": {"type": "bogus", "content": "x"}})
    assert status == 400 and body["error"] == "bad_request"
    status, body = call("clues.save", {"clue": {"type": "note", "content": ""}})
    assert status == 400
    exported = ok("clues.export", {})
    pack = exported["pack"]
    assert pack["version"] == 1 and len(pack["items"]) == 3
    ok("clues.delete", {"id": cid})
    assert len(ok("clues.list", {})["items"]) == 2
    assert ok("clues.delete", {"id": cid})["deleted"] is False
    # Import into a fresh home with a sibling file: idempotent merge by id.
    other_home = wb.tmp / "home2"
    other_home.mkdir()
    sibling = other_home / "keep.txt"
    sibling.write_text("sibling\n", encoding="utf-8")
    monkeypatch.setenv("LINGXI_HOME", str(other_home))
    first_import = ok("clues.import", {"pack": pack})
    assert first_import["total_items"] == 3 and first_import["items_added"] == 3
    second_import = ok("clues.import", {"pack": pack})
    assert second_import["total_items"] == 3 and second_import["items_added"] == 0
    assert len(ok("clues.list", {})["items"]) == 3
    assert sibling.read_text(encoding="utf-8") == "sibling\n"
    assert keep.read_text(encoding="utf-8") == "keep me intact\n"
    assert json.loads((other_home / "clues.json").read_text(encoding="utf-8"))["items"]
    status, body = call("clues.import", {"pack": {"items": "not-a-list"}})
    assert status == 400 and body["error"] == "bad_request"


def test_sidechat_fork_stores_immutable_idempotent_snapshot(wb):
    import sqlite3

    db = wb.home / "state.db"
    conn = sqlite3.connect(db)
    try:
        conn.execute("CREATE TABLE chat_log (id INTEGER PRIMARY KEY, role TEXT, content TEXT, session_id TEXT)")
        conn.execute("INSERT INTO chat_log (role, content, session_id) VALUES ('user', 'parent question', 'parent-1')")
        conn.execute("INSERT INTO chat_log (role, content, session_id) VALUES ('assistant', 'parent answer', 'parent-1')")
        conn.execute("INSERT INTO chat_log (role, content, session_id) VALUES ('user', 'other session', 'parent-2')")
        conn.commit()
    finally:
        conn.close()
    result = ok("sidechat.fork", {"parent_session_id": "parent-1", "title": "Explain diff",
                                  "quote": "the changed line", "request_key": "fork-1"})
    assert result["session_id"].startswith("side:parent-1:") and len(result["session_id"]) > len("side:parent-1:")
    assert result["parent_session_id"] == "parent-1" and result["title"] == "Explain diff"
    assert result["quote"] == "the changed line"
    assert result["context"]["total_turns"] == 1
    assert result["context"]["stored_turns"] == 1
    assert result["context"]["cutoff_message_id"] == 2
    assert not (wb.home / "sidechats.json").exists(), "the durable SQLite snapshot is the source of truth"
    conn = sqlite3.connect(db)
    try:
        stored = conn.execute(
            "SELECT parent_session_id, total_turns, snapshot_json, request_key "
            "FROM sidechat_forks WHERE session_id=?", (result["session_id"],)
        ).fetchone()
        parent_rows = conn.execute(
            "SELECT COUNT(*) FROM chat_log WHERE session_id='parent-1'"
        ).fetchone()[0]
    finally:
        conn.close()
    assert stored[:2] == ("parent-1", 1) and stored[3] == "fork-1"
    assert "parent question" in stored[2] and "other session" not in stored[2]
    assert parent_rows == 2, "forking must not write to the parent conversation"
    retry = ok("sidechat.fork", {"parent_session_id": "parent-1", "title": "Explain diff",
                                 "quote": "the changed line", "request_key": "fork-1"})
    assert retry["session_id"] == result["session_id"]
    new_key = ok("sidechat.fork", {"parent_session_id": "parent-1", "request_key": "fork-2"})
    assert new_key["session_id"] != result["session_id"] and new_key["title"] == "Side chat"
    conflict = call("sidechat.fork", {"parent_session_id": "parent-1", "request_key": "fork-2",
                                      "title": "Different"})
    assert conflict[0] == 409 and conflict[1]["error"] == "request_key_conflict"
    for bad in ({}, {"parent_session_id": ""}, {"parent_session_id": "p", "title": 5},
                {"parent_session_id": "p", "quote": "x" * 8001},
                {"parent_session_id": "p", "request_key": ""}):
        status, body = call("sidechat.fork", bad)
        assert status == 400 and body["error"] == "bad_request", (bad, status, body)


def test_sidechat_snapshot_uses_last_complete_turn_and_redacts_credentials(wb):
    import sqlite3

    from lingxi.ops import sidechat

    db = wb.home / "state.db"
    conn = sqlite3.connect(db)
    try:
        conn.execute(
            "CREATE TABLE chat_log (id INTEGER PRIMARY KEY, role TEXT, content TEXT, "
            "session_id TEXT, source TEXT, meta TEXT)"
        )
        rows = [
            (1, "user", "first question", "parent-1", "dashboard", None),
            (2, "assistant", "first answer api_key=topsecret123", "parent-1", "dashboard",
             '{"hidden_reasoning":"DO-NOT-COPY"}'),
            (3, "user", "second question", "parent-1", "dashboard", None),
            (4, "assistant", "second answer", "parent-1", "dashboard", None),
            (5, "user", "still waiting for its answer", "parent-1", "dashboard", None),
            (6, "assistant", "after the anchor", "parent-1", "dashboard", None),
        ]
        conn.executemany(
            "INSERT INTO chat_log(id,role,content,session_id,source,meta) VALUES(?,?,?,?,?,?)",
            rows,
        )
        conn.commit()
    finally:
        conn.close()
    result = ok("sidechat.fork", {
        "parent_session_id": "parent-1", "request_key": "anchor-test",
        "anchor_message_id": 5,
    })
    assert result["context"]["cutoff_message_id"] == 4
    assert result["context"]["total_turns"] == 2
    snapshot = sidechat.load_fork(wb.home, result["session_id"])
    dumped = json.dumps(snapshot)
    assert "first question" in dumped and "second answer" in dumped
    assert "after the anchor" not in dumped and "still waiting" not in dumped
    assert "DO-NOT-COPY" not in dumped and "hidden_reasoning" not in dumped
    assert "topsecret123" not in dumped and "[redacted]" in dumped
    # A later parent turn and a truncating sidechats.json cannot alter or remove
    # the immutable SQLite snapshot.
    conn = sqlite3.connect(db)
    try:
        conn.execute(
            "INSERT INTO chat_log(id,role,content,session_id,source,meta) "
            "VALUES(7,'user','later question','parent-1','dashboard',NULL)"
        )
        conn.commit()
    finally:
        conn.close()
    (wb.home / "sidechats.json").write_text('{"version":1,"sessions":[]}', encoding="utf-8")
    again = sidechat.load_fork(wb.home, result["session_id"])
    assert again == snapshot
    status, body = call("sidechat.fork", {
        "parent_session_id": "parent-1", "request_key": "missing-anchor",
        "anchor_message_id": 999,
    })
    assert status == 400 and body["error"] == "anchor_not_found"


def test_sidechat_context_budget_reports_omission_clipping_and_no_fit(wb):
    from lingxi.ops import sidechat

    turns = [
        {"user": f"question {i} " + "q" * 80, "assistant": f"answer {i} " + "a" * 80}
        for i in range(1, 9)
    ]
    snapshot = {
        "version": 1, "parent_session_id": "parent-1", "cutoff_message_id": 16,
        "turns": turns, "total_turns": 8, "stored_turns": 8, "omitted_turns": 0,
        "truncated": False, "sha256": "abc",
    }
    block, stats = sidechat.render_context(snapshot, 430)
    assert block and stats["available"] is True
    assert stats["used_tokens"] <= 430 and stats["budget_tokens"] == 430
    assert stats["truncated"] is True and stats["omitted_turns"] > 0
    assert "question 8" in block and "question 1" not in block
    huge = {**snapshot, "turns": [{
        "user": "latest question " + "x" * 10000,
        "assistant": "latest answer " + "y" * 10000,
    }], "total_turns": 1, "stored_turns": 1}
    clipped, clipped_stats = sidechat.render_context(huge, 430)
    assert clipped and clipped_stats["clipped_latest_turn"] is True
    assert clipped_stats["included_turns"] == 1 and clipped_stats["omitted_turns"] == 0
    assert '"transcript_tail"' in clipped
    none, none_stats = sidechat.render_context(snapshot, 80)
    assert none is None and none_stats["available"] is False
    assert none_stats["reason"]


def test_selection_transform_calls_model_with_bypass_kind_and_limits(wb, monkeypatch):
    seen = []

    class FakeMessages:
        def create(self, **kwargs):
            seen.append(kwargs)
            return SimpleNamespace(
                content=[SimpleNamespace(type="text", text="translated result")],
                usage=SimpleNamespace(input_tokens=12, output_tokens=4),
                stop_reason="end_turn")

    fake_settings = SimpleNamespace(home=wb.home, provider="fake", model="fake-model")
    monkeypatch.setattr(workbench_api, "_active_model",
                        lambda: (fake_settings, SimpleNamespace(messages=FakeMessages())))
    result = ok("selection.transform", {"action": "translate", "text": "你好世界", "target_lang": "English"})
    assert result["action"] == "translate" and result["text"] == "translated result"
    assert result["target_lang"] == "English"
    prompt = seen[0]["messages"][0]["content"]
    assert "你好世界" in prompt and "English" in prompt
    assert seen[0]["system"] and seen[0]["model"] == "fake-model"
    ledger = (wb.home / "usage.jsonl").read_text(encoding="utf-8")
    records = [json.loads(line) for line in ledger.splitlines() if line.strip()]
    assert records[-1]["kind"] == "wb_selection" and records[-1]["in"] == 12
    assert "你好世界" not in ledger, "usage ledger never stores prompt text"
    for bad in ({"action": "yodel", "text": "x"}, {"action": "explain", "text": "   "},
                {"action": "summarize", "text": "x" * 4001},
                {"action": "translate", "text": "x", "target_lang": 7}):
        status, body = call("selection.transform", bad)
        assert status == 400 and body["ok"] is False, (bad, status, body)
    assert len(seen) == 1, "rejected requests never reach the model"


def test_deliverables_root_is_readonly_and_outbox_is_virtual(wb):
    (wb.dl / "run1").mkdir()
    (wb.dl / "run1" / "MANIFEST.md").write_text("# manifest\n", encoding="utf-8")
    (wb.home / "outbox").mkdir(parents=True)
    (wb.home / "outbox" / "job.log").write_bytes(b"outbox log\n")
    tree = ok("fs.tree", {"root": "deliverables", "paths": [""]})
    paths = {e["path"]: e for e in tree["entries"]}
    assert "run1/MANIFEST.md" in paths and paths["run1/MANIFEST.md"]["readonly"] is True
    assert "outbox/job.log" in paths and paths["outbox/job.log"]["readonly"] is True
    read = ok("fs.read", {"root": "deliverables", "path": "outbox/job.log"})
    assert read["content"] == "outbox log\n"
    status, body = call("fs.write", {"root": "deliverables", "path": "outbox/job.log",
                                     "content": "changed", "expected_mtime_ms": 0})
    assert status == 403 and body["error"] == "read_only"
    status, body = call("fs.mutate", {"root": "deliverables", "op": "delete", "path": "outbox/job.log"})
    assert status == 403 and body["error"] == "read_only"
    roots = ok("wb.roots", {})
    assert roots["roots"]["deliverables"]["exists"] is True
    assert roots["roots"]["deliverables"]["batches"] >= 1
    assert roots["roots"]["deliverables"]["outbox"] >= 1
