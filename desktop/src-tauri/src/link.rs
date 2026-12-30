//! Finding, probing and (when needed) starting the local Lingxi daemon.
//!
//! The shell never owns business state. It reads the daemon's advertised
//! loopback address, health-checks it, and only starts Python when no healthy
//! instance exists. The bearer token is used to build the window URL and is
//! never printed or written to a log.

use serde::Deserialize;
use std::env;
use std::ffi::OsStr;
use std::fmt;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::Duration;

/// Must match `lingxi.daemon.protocol.PROTOCOL_VERSION`.
pub const PROTOCOL_VERSION: u32 = 1;
const READY_ATTEMPTS: u32 = 60;
const READY_PAUSE: Duration = Duration::from_millis(250);
const PROBE_CONNECT: Duration = Duration::from_millis(300);
const PROBE_IO: Duration = Duration::from_millis(500);

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Discovery {
    pub pid: u32,
    pub port: u16,
    pub protocol: u32,
    pub token: String,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
}

impl fmt::Debug for Discovery {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Discovery")
            .field("pid", &self.pid)
            .field("port", &self.port)
            .field("protocol", &self.protocol)
            .field("token", &"<redacted>")
            .field("started_at", &self.started_at)
            .field("state", &self.state)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct Link {
    pub port: u16,
    pub token: String,
}

impl fmt::Debug for Link {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Link")
            .field("port", &self.port)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// Mirror `lingxi.config.resolve_home`: explicit LINGXI_HOME (relative to the
/// daemon's cwd, the repo root), else a legacy repo-local `.lingxi-agent`
/// that already has state.db when the global home does not, else the global
/// profile home. The shell passes the resulting absolute path to its child so
/// both processes always agree.
pub fn resolve_home(given: Option<&OsStr>, repo_root: &Path, profile_home: Option<PathBuf>) -> PathBuf {
    if let Some(value) = given {
        if !value.is_empty() {
            let path = PathBuf::from(value);
            return if path.is_absolute() { path } else { repo_root.join(path) };
        }
    }
    let profile = profile_home.unwrap_or_default();
    let legacy = repo_root.join(".lingxi-agent");
    let global = profile.join(".lingxi-agent");
    if legacy.join("state.db").exists() && !global.join("state.db").exists() {
        legacy
    } else {
        global
    }
}

/// Git Bash and MSYS pass paths such as `/d/repo` to native Windows processes
/// when callers export `$PWD`. Windows resolves that as `D:\d\repo` on the
/// current drive, so normalise MSYS drive paths before using launch env vars.
/// Non-Windows systems and already-native paths pass through unchanged.
pub fn normalize_launch_path(value: &OsStr) -> PathBuf {
    #[cfg(windows)]
    {
        let text = value.to_string_lossy();
        if let Some(rest) = text.strip_prefix("/cygdrive/") {
            let bytes = rest.as_bytes();
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b'/' {
                return PathBuf::from(format!(
                    "{}:/{}",
                    (bytes[0] as char).to_ascii_uppercase(),
                    &rest[2..]
                ));
            }
        }
        let bytes = text.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b'/'
        {
            return PathBuf::from(format!(
                "{}:/{}",
                (bytes[1] as char).to_ascii_uppercase(),
                &text[3..]
            ));
        }
        if bytes.len() == 2 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() {
            return PathBuf::from(format!("{}:/", (bytes[1] as char).to_ascii_uppercase()));
        }
    }
    PathBuf::from(value)
}

pub fn lingxi_home(repo_root: &Path) -> PathBuf {
    let profile = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from);
    let given = env::var_os("LINGXI_HOME")
        .map(|value| normalize_launch_path(&value).into_os_string());
    resolve_home(given.as_deref(), repo_root, profile)
}

/// The repository root in a source checkout. `LINGXI_REPO_ROOT` overrides it
/// for unusual launch locations. The supported 1.0 runtime launches the local
/// source/venv Python daemon; the frozen sidecar is experimental and is not
/// selected here.
pub fn repo_root() -> PathBuf {
    if let Some(given) = env::var_os("LINGXI_REPO_ROOT") {
        if !given.is_empty() {
            return normalize_launch_path(&given);
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn discovery_path(home: &Path) -> PathBuf {
    home.join("daemon.json")
}

pub fn read_discovery(path: &Path) -> Result<Discovery, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let found: Discovery =
        serde_json::from_str(&raw).map_err(|e| format!("invalid daemon discovery: {e}"))?;
    if found.protocol != PROTOCOL_VERSION {
        return Err(format!(
            "daemon protocol {} does not match this shell's {PROTOCOL_VERSION}",
            found.protocol
        ));
    }
    if found.port == 0 || found.token.trim().is_empty() {
        return Err("daemon discovery has no usable port or token".into());
    }
    Ok(found)
}

/// Build the one URL the webview opens. It carries only a one-time bootstrap
/// nonce, never the long-lived bearer token. The daemon consumes the nonce on
/// this document request and injects the token into a meta tag once.
pub fn build_url(port: u16, nonce: &str) -> String {
    format!("http://127.0.0.1:{port}/?bootstrap={}", encode_url_component(nonce))
}

/// Ask the authenticated daemon for a fresh one-time bootstrap nonce.
pub fn request_bootstrap_nonce(port: u16, token: &str) -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, PROBE_CONNECT).ok()?;
    let _ = stream.set_read_timeout(Some(PROBE_IO));
    let _ = stream.set_write_timeout(Some(PROBE_IO));
    let request = format!(
        "POST /api/v1/bootstrap/nonce HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Lingxi-Token: {token}\r\nContent-Length: 0\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = Vec::with_capacity(256);
    let mut buf = [0_u8; 256];
    while response.len() < 4096 {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => response.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8(response).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    if !head.lines().next().map(|line| line.contains(" 200 ")).unwrap_or(false) {
        return None;
    }
    let payload: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    if payload.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return None;
    }
    let nonce = payload.get("nonce").and_then(serde_json::Value::as_str)?;
    if nonce.len() < 43 { None } else { Some(nonce.to_string()) }
}

pub fn encode_url_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Authenticated readiness probe: GET /api/v1/meta with the advertised token,
/// then strict JSON checks of app, protocol and pid. A different local service
/// that happens to own the old port cannot answer this even with a 200 JSON
/// body, so the shell never hands it the token in a URL fragment.
pub fn probe_meta(port: u16, token: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, PROBE_CONNECT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(PROBE_IO));
    let _ = stream.set_write_timeout(Some(PROBE_IO));
    let request = format!(
        "GET /api/v1/meta HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Lingxi-Token: {token}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::with_capacity(512);
    let mut buf = [0_u8; 512];
    // Read until the daemon closes (Connection: close) or the small body is
    // complete. Stopping at the header terminator used to miss a body that
    // arrived in the next TCP segment, making a healthy daemon look dead.
    while response.len() < 4096 {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                response.extend_from_slice(&buf[..n]);
            }
            Err(_) => break,
        }
    }
    let Ok(text) = String::from_utf8(response) else {
        return false;
    };
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let status_ok = head
        .lines()
        .next()
        .map(|line| line.contains(" 200 "))
        .unwrap_or(false);
    if !status_ok {
        return false;
    }
    let Ok(payload) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return false;
    };
    if payload.get("draining").and_then(serde_json::Value::as_bool) == Some(true)
        || payload.get("state").and_then(serde_json::Value::as_str) == Some("draining")
    {
        return false;
    }
    payload.get("app").and_then(serde_json::Value::as_str) == Some("lingxi")
        && payload.get("protocol").and_then(serde_json::Value::as_u64) == Some(PROTOCOL_VERSION as u64)
        && payload.get("pid").and_then(serde_json::Value::as_u64).is_some()
        && payload.get("version").and_then(serde_json::Value::as_str).is_some()
        && payload.get("started_at").and_then(serde_json::Value::as_str).is_some()
}

/// The first discovery in `home` that parses, matches our protocol and passes
/// the injected liveness probe. A stale file is left for the daemon itself to
/// replace; the shell simply does not trust it.
pub fn find_ready(home: &Path, probe: impl Fn(u16, &str) -> bool) -> Option<Discovery> {
    let found = read_discovery(&discovery_path(home)).ok()?;
    if found.state.as_deref().is_some_and(|state| state != "ready") {
        return None;
    }
    if probe(found.port, &found.token) {
        Some(found)
    } else {
        None
    }
}

/// Outcome of asking a daemon to stop. Deferred means a turn is still active:
/// the shell should leave the daemon alive; it exits by itself once idle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownReply {
    Accepted,
    Deferred,
    Refused,
}

/// Ask a daemon this shell started to exit cleanly so its Python `finally`
/// blocks remove discovery and stop background workers. Only loopback, only
/// with the process token. 200 = stopping now; 202 = stop after active runs.
pub fn request_shutdown(port: u16, token: &str) -> ShutdownReply {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, PROBE_CONNECT) else {
        return ShutdownReply::Refused;
    };
    let _ = stream.set_read_timeout(Some(PROBE_IO));
    let _ = stream.set_write_timeout(Some(PROBE_IO));
    let request = format!(
        "POST /api/v1/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Lingxi-Token: {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return ShutdownReply::Refused;
    }
    let mut response = Vec::with_capacity(128);
    let mut buf = [0_u8; 256];
    while response.len() < 2048 {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => response.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&response);
    let Some(status) = text.lines().next() else {
        return ShutdownReply::Refused;
    };
    let mut parts = status.split_whitespace();
    let version = parts.next().unwrap_or("");
    match (parts.next().unwrap_or(""), version.starts_with("HTTP/")) {
        ("200", true) => ShutdownReply::Accepted,
        ("202", true) => ShutdownReply::Deferred,
        _ => ShutdownReply::Refused,
    }
}

pub fn python_command(repo: &Path) -> PathBuf {
    if let Some(given) = env::var_os("LINGXI_PYTHON") {
        if !given.is_empty() {
            return normalize_launch_path(&given);
        }
    }
    let venv = if cfg!(windows) {
        repo.join(".venv").join("Scripts").join("python.exe")
    } else {
        repo.join(".venv").join("bin").join("python")
    };
    if venv.is_file() {
        venv
    } else {
        PathBuf::from("python")
    }
}

pub struct Launcher {
    home: PathBuf,
    repo_root: PathBuf,
    python: PathBuf,
    child: Option<Child>,
}

impl Launcher {
    pub fn new(home: PathBuf, repo_root: PathBuf, python: PathBuf) -> Self {
        Self {
            home,
            repo_root,
            python,
            child: None,
        }
    }

    /// Attach to a healthy daemon, or start one and wait for its first
    /// advertisement. A child started here stays owned by this launcher so the
    /// shell can stop only what it started.
    pub fn attach_or_spawn(&mut self) -> Result<Link, String> {
        if let Some(found) = find_ready(&self.home, probe_meta) {
            return Ok(link_of(found));
        }
        if read_discovery(&discovery_path(&self.home))
            .ok()
            .filter(|found| {
                found.state.as_deref() == Some("draining")
                    && TcpStream::connect_timeout(
                        &SocketAddr::from(([127, 0, 0, 1], found.port)), PROBE_CONNECT)
                        .is_ok()
            })
            .is_some()
        {
            return Err(
                "the previous Lingxi is finishing active work; reopen after it exits".to_string(),
            );
        }
        self.spawn_daemon()?;
        for _ in 0..READY_ATTEMPTS {
            thread::sleep(READY_PAUSE);
            if let Some(found) = find_ready(&self.home, probe_meta) {
                return Ok(link_of(found));
            }
        }
        Err(format!(
            "daemon did not become ready at {} (see its terminal output)",
            discovery_path(&self.home).display()
        ))
    }

    fn spawn_daemon(&mut self) -> Result<(), String> {
        if !self.repo_root.is_dir() {
            return Err(format!(
                "Lingxi checkout not found at {}; set LINGXI_REPO_ROOT",
                self.repo_root.display()
            ));
        }
        let mut cmd = Command::new(&self.python);
        cmd.args(["-m", "lingxi", "daemon"])
            .current_dir(&self.repo_root)
            .env("LINGXI_HOME", &self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // A GUI launch must not flash a console window. The daemon's own
        // diagnostics stay available when it is started once by hand.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("cannot start {} -m lingxi daemon: {e}", self.python.display()))?;
        self.child = Some(child);
        Ok(())
    }

    pub fn take_child(&mut self) -> Option<Child> {
        self.child.take()
    }
}

fn link_of(found: Discovery) -> Link {
    Link {
        port: found.port,
        token: found.token,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT: AtomicU32 = AtomicU32::new(0);

    fn scratch(label: &str) -> PathBuf {
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        // Under the crate's ignored target tree: always writable by the same
        // user that runs cargo test, including on locked-down Windows hosts.
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("unit-scratch").join(format!(
            "lingxi-shell-link-{}-{label}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn advertise(home: &Path, port: u16, protocol: u32, token: &str) {
        let json = serde_json::json!({
            "pid": 4242, "port": port, "protocol": protocol, "token": token,
            "started_at": "2026-12-20T00:00:00Z", "extra": "ignored"
        });
        fs::write(discovery_path(home), json.to_string()).unwrap();
    }

    #[test]
    fn url_encodes_every_non_unreserved_byte() {
        assert_eq!(encode_url_component("abcXYZ019-._~"), "abcXYZ019-._~");
        assert_eq!(encode_url_component("a b/c?d&e=f"), "a%20b%2Fc%3Fd%26e%3Df");
        assert_eq!(build_url(43111, "non+ce/="), "http://127.0.0.1:43111/?bootstrap=non%2Bce%2F%3D");
    }

    #[test]
    fn discovery_rejects_missing_wrong_or_unsafe_values() {
        let dir = scratch("parse");
        fs::write(discovery_path(&dir), "not json").unwrap();
        assert!(read_discovery(&discovery_path(&dir)).is_err());

        advertise(&dir, 0, 1, "tok");
        assert!(read_discovery(&discovery_path(&dir)).is_err());
        advertise(&dir, 7777, 2, "tok");
        assert!(read_discovery(&discovery_path(&dir)).is_err());
        advertise(&dir, 7777, 1, "   ");
        assert!(read_discovery(&discovery_path(&dir)).is_err());

        advertise(&dir, 43111, 1, "secret");
        let ok = read_discovery(&discovery_path(&dir)).unwrap();
        assert_eq!((ok.port, ok.protocol, ok.token.as_str()), (43111, 1, "secret"));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn stale_or_foreign_advertisement_is_not_ready() {
        let dir = scratch("ready");
        advertise(&dir, 43111, 1, "secret");
        assert_eq!(find_ready(&dir, |_, _| false), None);
        assert_eq!(find_ready(&dir, |p, t| p == 43111 && t == "secret").unwrap().token, "secret");
        assert_eq!(find_ready(&dir, |p, _| p == 7), None);
        advertise(&dir, 43111, 99, "secret");
        assert_eq!(find_ready(&dir, |_, _| true), None);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_draining_daemon_is_never_attached_to() {
        let dir = scratch("draining");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let json = serde_json::json!({
            "pid": 4242, "port": port, "protocol": 1, "token": "secret",
            "started_at": "2026-12-20T00:00:00Z", "state": "draining"
        });
        fs::write(discovery_path(&dir), json.to_string()).unwrap();
        assert_eq!(find_ready(&dir, |_, _| true), None);
        let mut launcher = Launcher::new(
            dir.clone(), dir.clone(), dir.join("no-such-python"));
        let error = launcher.attach_or_spawn().unwrap_err();
        assert!(error.contains("finishing active work"));
        drop(listener);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_stale_draining_record_does_not_block_a_new_daemon() {
        let dir = scratch("draining-stale");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let json = serde_json::json!({
            "pid": 4242, "port": port, "protocol": 1, "token": "secret",
            "started_at": "2026-12-20T00:00:00Z", "state": "draining"
        });
        fs::write(discovery_path(&dir), json.to_string()).unwrap();
        let mut launcher = Launcher::new(
            dir.clone(), dir.clone(), dir.join("no-such-python"));
        let error = launcher.attach_or_spawn().unwrap_err();
        assert!(!error.contains("finishing active work"));
        assert!(error.contains("cannot start"));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn existing_healthy_daemon_is_attached_without_spawning() {
        let dir = scratch("attach");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = [0_u8; 512];
            let n = stream.read(&mut seen).unwrap();
            let request = String::from_utf8_lossy(&seen[..n]).to_string();
            assert!(request.starts_with("GET /api/v1/meta HTTP/1.1\r\n"));
            assert!(request.contains("X-Lingxi-Token: existing-secret\r\n"));
            let body = r#"{"app":"lingxi","protocol":1,"pid":4242,"version":"0.1.11","started_at":"2026-12-20T00:00:00Z"}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .unwrap();
        });
        advertise(&dir, port, 1, "existing-secret");

        let impossible_python = dir.join("no-such-python");
        let mut launcher = Launcher::new(dir.clone(), dir.clone(), impossible_python);
        let link = launcher.attach_or_spawn().unwrap();
        assert_eq!(link.port, port);
        assert_eq!(link.token, "existing-secret");
        assert!(launcher.take_child().is_none(), "must not spawn over a healthy daemon");
        server.join().unwrap();
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_failed_spawn_is_an_error_not_a_panic() {
        let dir = scratch("fail");
        let impossible = dir.join("no-such-python");
        let mut launcher = Launcher::new(dir.clone(), dir.clone(), impossible);
        assert!(launcher.attach_or_spawn().is_err());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn shutdown_request_carries_the_token_and_requires_a_200() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = [0_u8; 1024];
            let n = stream.read(&mut seen).unwrap();
            let request = String::from_utf8_lossy(&seen[..n]).to_string();
            assert!(request.starts_with("POST /api/v1/shutdown HTTP/1.1\r\n"));
            assert!(request.contains(&format!("Host: 127.0.0.1:{port}\r\n")));
            assert!(request.contains("X-Lingxi-Token: owner-secret\r\n"));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 28\r\nConnection: close\r\n\r\n{\"ok\":true,\"stopping\":true}")
                .unwrap();
        });
        assert_eq!(request_shutdown(port, "owner-secret"), ShutdownReply::Accepted);
        server.join().unwrap();
        assert_eq!(
            request_shutdown(port, "owner-secret"),
            ShutdownReply::Refused,
            "a closed port is not accepted"
        );
    }

    #[test]
    fn shutdown_reply_202_means_leave_the_active_daemon_running() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = [0_u8; 512];
            let _ = stream.read(&mut seen).unwrap();
            stream
                .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .unwrap();
        });
        assert_eq!(request_shutdown(port, "owner-secret"), ShutdownReply::Deferred);
        server.join().unwrap();
    }

    #[test]
    fn debug_output_redacts_tokens() {
        let found = Discovery {
            pid: 1,
            port: 7777,
            protocol: 1,
            token: "do-not-print-me".into(),
            started_at: None,
            state: None,
        };
        let seen = format!("{found:?}");
        assert!(!seen.contains("do-not-print-me"));
        assert!(seen.contains("<redacted>"));
        let link = Link { port: 7777, token: "another-secret".into() };
        assert!(!format!("{link:?}").contains("another-secret"));
    }

    #[test]
    fn home_resolution_matches_the_python_rules() {
        let root = scratch("home");
        let repo = root.join("repo");
        let profile = root.join("profile");
        fs::create_dir_all(repo.join(".lingxi-agent")).unwrap();
        fs::create_dir_all(profile.join(".lingxi-agent")).unwrap();
        // No state anywhere: global home.
        assert_eq!(resolve_home(None, &repo, Some(profile.clone())), profile.join(".lingxi-agent"));
        // Legacy repo state, no global state: repo-local home.
        fs::write(repo.join(".lingxi-agent").join("state.db"), b"x").unwrap();
        assert_eq!(resolve_home(None, &repo, Some(profile.clone())), repo.join(".lingxi-agent"));
        // Explicit relative override is resolved against the daemon's cwd (repo root).
        assert_eq!(
            resolve_home(Some(OsStr::new("custom-home")), &repo, Some(profile.clone())),
            repo.join("custom-home")
        );
        // Once global state exists, the legacy folder no longer wins.
        fs::write(profile.join(".lingxi-agent").join("state.db"), b"x").unwrap();
        assert_eq!(resolve_home(None, &repo, Some(profile.clone())), profile.join(".lingxi-agent"));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn launch_paths_are_native_on_windows_and_untouched_elsewhere() {
        assert_eq!(
            normalize_launch_path(OsStr::new("relative/path")),
            PathBuf::from("relative/path")
        );
        #[cfg(windows)]
        {
            assert_eq!(
                normalize_launch_path(OsStr::new("/d/repo/lingxi")),
                PathBuf::from("D:/repo/lingxi")
            );
            assert_eq!(
                normalize_launch_path(OsStr::new("/cygdrive/c/Users/me")),
                PathBuf::from("C:/Users/me")
            );
            assert_eq!(normalize_launch_path(OsStr::new("/c")), PathBuf::from("C:/"));
            assert_eq!(
                normalize_launch_path(OsStr::new("D:/repo")),
                PathBuf::from("D:/repo")
            );
            assert_eq!(
                normalize_launch_path(OsStr::new("//server/share")),
                PathBuf::from("//server/share")
            );
        }
    }

    #[test]
    fn a_foreign_200_json_service_is_not_a_ready_daemon() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = [0_u8; 512];
            let _ = stream.read(&mut seen).unwrap();
            let body = r#"{"ok":false,"app":"not-lingxi","protocol":999}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        assert!(!probe_meta(port, "not-its-token"));
        server.join().unwrap();
    }

    #[test]
    fn bootstrap_nonce_request_is_authenticated_and_parsed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let nonce = "n".repeat(43);
        let expected_nonce = nonce.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = [0_u8; 1024];
            let n = stream.read(&mut seen).unwrap();
            let request = String::from_utf8_lossy(&seen[..n]).to_string();
            assert!(request.starts_with("POST /api/v1/bootstrap/nonce HTTP/1.1\r\n"));
            assert!(request.contains("X-Lingxi-Token: owner-secret\r\n"));
            let body = format!("{{\"ok\":true,\"nonce\":\"{expected_nonce}\",\"expires_in\":90}}");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        assert_eq!(request_bootstrap_nonce(port, "owner-secret"), Some(nonce));
        server.join().unwrap();
    }
}
