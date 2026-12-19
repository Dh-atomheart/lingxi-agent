//! Thin Tauri host for Lingxi's local daemon.

pub mod link;

use std::process::Child;
use std::sync::Mutex;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// Keep the browser profile under the user's local app data, not next to the
/// executable (the default when no directory is given on Windows can fail in
/// read-only or non-interactive launch locations).
fn webview_data_dir() -> Result<std::path::PathBuf, String> {
    // Explicit override for portable installs and isolated end-to-end runs.
    if let Some(given) = std::env::var_os("LINGXI_WEBVIEW_DATA_DIR") {
        if !given.is_empty() {
            let dir = std::path::PathBuf::from(given);
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("cannot create WebView data directory {}: {e}", dir.display()))?;
            return Ok(dir);
        }
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(std::path::PathBuf::from))
        .ok_or_else(|| "no per-user data directory for WebView2".to_string())?;
    let dir = base.join("Lingxi").join("WebView2");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("cannot create WebView data directory {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Only a daemon started by this shell is stopped when the shell exits. One
/// that was already running belongs to the user (or another client) and stays.
struct OwnedDaemon(Mutex<Option<OwnedChild>>);

struct OwnedChild {
    child: Child,
    port: u16,
    token: String,
}

/// Stop an owned child: ask for graceful daemon shutdown, wait up to two
/// seconds for its cleanup, then kill only that child as a last resort.
fn stop_owned(owned: Option<OwnedChild>) {
    let Some(mut owned) = owned else {
        return;
    };
    if owned.port != 0 {
        let _ = link::request_shutdown(owned.port, &owned.token);
    }
    for _ in 0..20 {
        match owned.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(100)),
            Err(_) => break,
        }
    }
    let _ = owned.child.kill();
    let _ = owned.child.wait();
}

impl OwnedDaemon {
    fn stop(&self) {
        let taken = self.0.lock().ok().and_then(|mut guard| guard.take());
        stop_owned(taken);
    }
}

pub fn run() {
    // Validate/create the WebView profile before any daemon can be spawned, so
    // a bad profile directory fails cleanly with zero orphan processes.
    let data_dir = match webview_data_dir() {
        Ok(dir) => dir,
        Err(reason) => {
            eprintln!("Lingxi desktop: {reason}");
            std::process::exit(1);
        }
    };

    let app = tauri::Builder::default()
        .setup(move |app| {
            let repo = link::repo_root();
            let home = link::lingxi_home(&repo);
            let python = link::python_command(&repo);
            let mut launcher = link::Launcher::new(home, repo, python);
            match launcher.attach_or_spawn() {
                Ok(found) => {
                    let owned = launcher.take_child().map(|child| OwnedChild {
                        child,
                        port: found.port,
                        token: found.token.clone(),
                    });
                    let result: Result<(), Box<dyn std::error::Error>> = (|| {
                        // The URL carries only a one-time bootstrap nonce, never
                        // the bearer token. The daemon injects the token into
                        // the document meta once; the browser also keeps that
                        // nonce in profile storage, the bearer never enters a
                        // URL, history entry or Referer.
                        let nonce = link::request_bootstrap_nonce(found.port, &found.token)
                            .ok_or_else(|| std::io::Error::other("daemon refused a bootstrap nonce"))?;
                        let url = link::build_url(found.port, &nonce);
                        let parsed: tauri::Url = url
                            .parse()
                            .map_err(|e| std::io::Error::other(format!("invalid daemon URL: {e}")))?;
                        WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                            .title("Lingxi")
                            .inner_size(1280.0, 860.0)
                            .min_inner_size(960.0, 640.0)
                            .center()
                            .data_directory(data_dir.clone())
                            .build()?;
                        Ok(())
                    })();
                    if let Err(error) = result {
                        // Setup errors do not run the RunEvent::Exit handler;
                        // stop a child we spawned right here so it cannot leak.
                        stop_owned(owned);
                        return Err(error);
                    }
                    app.manage(OwnedDaemon(Mutex::new(owned)));
                }
                Err(reason) => {
                    // The reason may contain paths but never the token. Keep
                    // it on stderr for a developer launch; the window shows
                    // the static recovery page with no secret material.
                    eprintln!("Lingxi desktop: {reason}");
                    let owned = launcher.take_child().map(|child| OwnedChild {
                        child,
                        port: 0,
                        token: String::new(),
                    });
                    let built = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                        .title("Lingxi")
                        .inner_size(720.0, 460.0)
                        .center()
                        .data_directory(data_dir.clone())
                        .build();
                    if let Err(error) = built {
                        stop_owned(owned);
                        return Err(Box::new(error));
                    }
                    app.manage(OwnedDaemon(Mutex::new(owned)));
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Lingxi desktop shell");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<OwnedDaemon>() {
                state.stop();
            }
        }
    });
}
