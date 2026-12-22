//! Thin Tauri host for Lingxi's local daemon.

pub mod link;

use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

/// Native desktop chrome (tray menu, tooltip, recovery page) follows the same
/// language choice as the rest of Lingxi: `LINGXI_LANG` first, then the OS UI
/// locale. The dashboard's in-page language switch can differ until a restart;
/// that is fine for browser content, but the tray is owned by the OS and is
/// rebuilt on launch.
fn lang_tag_is_zh(tag: &str) -> bool {
    let lowered = tag.trim().to_ascii_lowercase();
    lowered == "zh" || lowered.starts_with("zh-") || lowered.starts_with("zh_")
}

fn ui_lang_is_zh() -> bool {
    if let Ok(explicit) = std::env::var("LINGXI_LANG") {
        if !explicit.trim().is_empty() {
            return lang_tag_is_zh(&explicit);
        }
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        let lcid = unsafe { GetUserDefaultUILanguage() };
        // PRIMARYLANGID = low 10 bits; LANG_CHINESE = 0x04.
        return (lcid & 0x3ff) == 0x04;
    }
    #[cfg(not(windows))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(value) = std::env::var(key) {
                if !value.trim().is_empty() {
                    return lang_tag_is_zh(&value);
                }
            }
        }
        false
    }
}

fn tray_text<'a>(zh: bool, en: &'a str, cn: &'a str) -> &'a str {
    if zh { cn } else { en }
}

/// One desktop window per user session. A second launch restores/focuses the
/// existing window and exits before touching discovery or spawning anything.
#[cfg(windows)]
mod single_instance {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    type Handle = *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attributes: *mut c_void, owner: i32, name: *const u16) -> Handle;
        fn GetLastError() -> u32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class: *const u16, title: *const u16) -> *mut c_void;
        fn ShowWindow(handle: *mut c_void, command: i32) -> i32;
        fn SetForegroundWindow(handle: *mut c_void) -> i32;
    }

    pub struct SingleInstance(Handle);

    impl Drop for SingleInstance {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value).encode_wide().chain(Some(0)).collect()
    }

    pub fn acquire() -> Option<SingleInstance> {
        let name = wide("Local\\LingxiDesktopSingleInstance");
        let handle = unsafe { CreateMutexW(null_mut(), 1, name.as_ptr()) };
        if handle.is_null() {
            return Some(SingleInstance(handle));
        }
        let already_exists = unsafe { GetLastError() } == 183; // ERROR_ALREADY_EXISTS
        if !already_exists {
            return Some(SingleInstance(handle));
        }
        unsafe { CloseHandle(handle) };
        let title = wide("Lingxi");
        let existing = unsafe { FindWindowW(null_mut(), title.as_ptr()) };
        if !existing.is_null() {
            unsafe {
                ShowWindow(existing, 9); // SW_RESTORE
                SetForegroundWindow(existing);
            }
        }
        None
    }
}

#[cfg(not(windows))]
struct SingleInstance;

#[cfg(not(windows))]
fn acquire_single_instance() -> Option<SingleInstance> {
    Some(SingleInstance)
}

#[cfg(windows)]
fn acquire_single_instance() -> Option<single_instance::SingleInstance> {
    single_instance::acquire()
}

/// Keep the browser profile under the user's local app data, not next to the
/// executable (the default when no directory is given on Windows can fail in
/// read-only or non-interactive launch locations).
fn webview_data_dir() -> Result<std::path::PathBuf, String> {
    // Explicit override for portable installs and isolated end-to-end runs.
    if let Some(given) = std::env::var_os("LINGXI_WEBVIEW_DATA_DIR") {
        if !given.is_empty() {
            let dir = link::normalize_launch_path(&given);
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
    let reply = if owned.port != 0 {
        link::request_shutdown(owned.port, &owned.token)
    } else {
        link::ShutdownReply::Refused
    };
    if reply == link::ShutdownReply::Deferred {
        // An active turn owns the daemon now. Leave it running; it shuts
        // itself down when the run queue becomes idle. Dropping Child does
        // not kill it (only an explicit kill does).
        drop(owned);
        return;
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

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

static TRAY_REGISTERED: AtomicBool = AtomicBool::new(false);

fn should_hide_on_close(tray_registered: bool) -> bool { tray_registered }

fn allowed_navigation(target: &tauri::Url, daemon_port: u16) -> bool {
    // Only navigate inside this window's own daemon origin. Other loopback
    // ports are different origins and must never inherit window capabilities.
    target.scheme() == "http"
        && target.host_str() == Some("127.0.0.1")
        && target.port() == Some(daemon_port)
}

fn focus_composer(app: &AppHandle) {
    show_main_window(app);
    if let Some(window) = app.get_webview_window("main") {
        // Quick ask: reveal the window and put the caret in the existing
        // visible dashboard composer (the hidden shell may still contain an
        // off-screen #msg when the current view uses #dmsg).
        let _ = window.eval(
            "setTimeout(function(){var es=[document.getElementById('msg'),document.getElementById('dmsg')];for(var i=0;i<es.length;i++){var e=es[i];if(e&&!e.disabled&&e.getClientRects().length){e.focus();break;}}},80)",
        );
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let zh = ui_lang_is_zh();
    let show = MenuItem::with_id(
        app,
        "show",
        tray_text(zh, "Open Lingxi", "打开 Lingxi"),
        true,
        None::<&str>,
    )?;
    let login_on = app.autolaunch().is_enabled().unwrap_or(false);
    let login = CheckMenuItem::with_id(
        app,
        "login",
        tray_text(zh, "Start Lingxi at login", "登录时启动 Lingxi"),
        true,
        login_on,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        tray_text(zh, "Quit Lingxi", "退出 Lingxi"),
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(app, &[&show, &login, &quit])?;
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    let tray = TrayIconBuilder::with_id("lingxi-tray")
        .icon(icon)
        .tooltip(tray_text(zh, "Lingxi — your local assistant", "Lingxi —— 你的本地助理"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "login" => {
                let launch = app.autolaunch();
                let enabled = launch.is_enabled().unwrap_or(false);
                let changed = if enabled { launch.disable() } else { launch.enable() };
                if let Err(error) = changed {
                    eprintln!("lingxi: could not change login start: {error}");
                }
                // Native menus may flip a check mark before the handler runs.
                // Resync it to the actual per-user startup registration.
                let actual = launch.is_enabled().unwrap_or(false);
                let _ = app.state::<TrayItems>().login.set_checked(actual);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    // Retain the handle with the menu item and ask the OS to show it
    // explicitly (fresh Windows 11 profiles can leave icons passive/hidden).
    tray.set_visible(true)?;
    match tray.rect() {
        Ok(Some(_)) => { TRAY_REGISTERED.store(true, Ordering::Relaxed); }
        Ok(None) => eprintln!(
            "lingxi: tray icon is not registered with the system notification area yet; closing the window will exit Lingxi unless the tray registers (use Ctrl+Shift+L while minimized)"
        ),
        Err(error) => eprintln!("lingxi: could not verify tray icon registration: {error}"),
    }
    if !TRAY_REGISTERED.load(Ordering::Relaxed) {
        let probe = tray.clone();
        std::thread::spawn(move || {
            // Explorer may register a new tray icon asynchronously. Recheck a
            // bounded number of times so a slow shell still gets hide-to-tray.
            for _ in 0..10 {
                std::thread::sleep(std::time::Duration::from_secs(2));
                if matches!(probe.rect(), Ok(Some(_))) {
                    TRAY_REGISTERED.store(true, Ordering::Release);
                    break;
                }
            }
        });
    }
    app.manage(TrayItems { _tray: tray, login });
    Ok(())
}

struct TrayItems {
    _tray: tauri::tray::TrayIcon<tauri::Wry>,
    login: CheckMenuItem<tauri::Wry>,
}

pub fn run() {
    let _single_instance = match acquire_single_instance() {
        Some(guard) => guard,
        None => return, // another Lingxi window was restored and focused
    };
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
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        focus_composer(app);
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Hide to tray only when the OS actually registered the tray
                // icon; otherwise a hidden shell with no visible tray entry
                // would be confusing. Normal close still runs our Exit cleanup
                // (owned daemon shutdown, deferred while a run is active).
                if should_hide_on_close(TRAY_REGISTERED.load(Ordering::Relaxed)) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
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
                            .on_navigation(move |target| allowed_navigation(target, found.port))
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
            build_tray(app)?;
            if let Err(error) = app.global_shortcut().register("CommandOrControl+Shift+L") {
                eprintln!("lingxi: global shortcut unavailable: {error}");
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



#[cfg(test)]
mod navigation_tests {
    use super::allowed_navigation;

    fn url(s: &str) -> tauri::Url { s.parse().unwrap() }

    #[test]
    fn navigation_is_limited_to_the_owned_daemon_origin() {
        assert!(allowed_navigation(&url("http://127.0.0.1:5123/"), 5123));
        assert!(allowed_navigation(&url("http://127.0.0.1:5123/?session=x#data"), 5123));
        assert!(!allowed_navigation(&url("http://127.0.0.1:5124/"), 5123));
        assert!(!allowed_navigation(&url("http://localhost:5123/"), 5123));
        assert!(!allowed_navigation(&url("https://127.0.0.1:5123/"), 5123));
        assert!(!allowed_navigation(&url("https://example.com/"), 5123));
        assert!(!allowed_navigation(&url("http://127.0.0.1/"), 5123));
    }
}


#[cfg(test)]
mod close_policy_tests {
    use super::should_hide_on_close;

    #[test]
    fn close_to_tray_only_when_the_tray_is_registered() {
        assert!(should_hide_on_close(true));
        assert!(!should_hide_on_close(false));
    }
}

#[cfg(test)]
mod tray_language_tests {
    use super::{lang_tag_is_zh, tray_text};

    #[test]
    fn zh_language_tags_are_recognised() {
        for tag in ["zh", "zh-CN", "zh_CN", "ZH-Hans", " zh "] {
            assert!(lang_tag_is_zh(tag), "{tag}");
        }
        for tag in ["", "en", "en-US", "de-DE", "zhx"] {
            assert!(!lang_tag_is_zh(tag), "{tag}");
        }
    }

    #[test]
    fn tray_menu_localises_only_in_chinese_mode() {
        assert_eq!(tray_text(false, "Open Lingxi", "打开 Lingxi"), "Open Lingxi");
        assert_eq!(tray_text(true, "Open Lingxi", "打开 Lingxi"), "打开 Lingxi");
    }
}
