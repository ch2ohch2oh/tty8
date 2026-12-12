// tty8 — a minimal terminal workbench.
//
// The backend owns the PTYs. The frontend (xterm.js) asks for a pane, receives
// raw output bytes over a Tauri channel, and polls `pty_info` for the bits the
// sidebar shows: working directory, foreground process, repo, branch, diff.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::menu::{CheckMenuItem, Menu, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, State, Theme, Wry};

struct Pane {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    shell_pid: Option<u32>,
}

#[derive(Default)]
struct Panes {
    next_id: AtomicU32,
    panes: Mutex<HashMap<u32, Pane>>,
    git_cache: Mutex<HashMap<PathBuf, (Instant, Option<GitInfo>)>>,
}

#[derive(Clone, Serialize)]
struct GitInfo {
    root: String,
    repo: String,
    branch: String,
    added: u32,
    deleted: u32,
}

#[derive(Serialize)]
struct PaneInfo {
    id: u32,
    cwd: Option<String>,
    process: Option<String>,
    shell: Option<String>,
    git: Option<GitInfo>,
}

fn default_shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into())
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| "/".into())
}

#[tauri::command]
fn pty_spawn(
    app: AppHandle,
    state: State<'_, Arc<Panes>>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    let shell = default_shell();
    let mut cmd = CommandBuilder::new(&shell);
    cmd.arg("-l");
    let dir = cwd
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(home_dir);
    cmd.cwd(dir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "tty8");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let shell_pid = child.process_id();
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state.panes.lock().unwrap().insert(
        id,
        Pane { master: pair.master, writer, child, shell_pid },
    );

    let panes = state.inner().clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if on_data.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
        if let Some(mut pane) = panes.panes.lock().unwrap().remove(&id) {
            let _ = pane.child.wait();
        }
        let _ = app.emit("pty-exit", id);
    });

    Ok(id)
}

#[tauri::command]
fn pty_write(state: State<'_, Arc<Panes>>, id: u32, data: String) -> Result<(), String> {
    let mut panes = state.panes.lock().unwrap();
    let pane = panes.get_mut(&id).ok_or("no such pane")?;
    pane.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    pane.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
fn pty_resize(state: State<'_, Arc<Panes>>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let panes = state.panes.lock().unwrap();
    let pane = panes.get(&id).ok_or("no such pane")?;
    pane.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn pty_kill(state: State<'_, Arc<Panes>>, id: u32) {
    if let Some(pane) = state.panes.lock().unwrap().get_mut(&id) {
        let _ = pane.child.kill();
    }
}

#[tauri::command]
async fn pty_info(state: State<'_, Arc<Panes>>, ids: Vec<u32>) -> Result<Vec<PaneInfo>, String> {
    let panes = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        ids.into_iter().map(|id| pane_info(&panes, id)).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

fn pane_info(panes: &Panes, id: u32) -> PaneInfo {
    let (shell_pid, fg_pid) = {
        let map = panes.panes.lock().unwrap();
        match map.get(&id) {
            Some(p) => (p.shell_pid, p.master.process_group_leader().map(|p| p as u32)),
            None => (None, None),
        }
    };
    let cwd = shell_pid.and_then(proc_cwd);
    let shell = shell_pid.and_then(proc_name);
    let process = fg_pid.filter(|p| Some(*p) != shell_pid).and_then(proc_name);
    let git = cwd.as_deref().and_then(|c| cached_git(panes, Path::new(c)));
    PaneInfo { id, cwd, process, shell, git }
}

#[cfg(target_os = "macos")]
fn proc_cwd(pid: u32) -> Option<String> {
    libproc::proc_pid::pidcwd(pid as i32).ok().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
fn proc_name(pid: u32) -> Option<String> {
    libproc::proc_pid::name(pid as i32).ok()
}

#[cfg(target_os = "linux")]
fn proc_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
fn proc_name(pid: u32) -> Option<String> {
    std::fs::read_to_string(format!("/proc/{pid}/comm")).ok().map(|s| s.trim().to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn proc_cwd(_: u32) -> Option<String> {
    None
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn proc_name(_: u32) -> Option<String> {
    None
}

fn cached_git(panes: &Panes, dir: &Path) -> Option<GitInfo> {
    const TTL: Duration = Duration::from_millis(2500);
    if let Some((at, info)) = panes.git_cache.lock().unwrap().get(dir) {
        if at.elapsed() < TTL {
            return info.clone();
        }
    }
    let info = git_info(dir);
    panes
        .git_cache
        .lock()
        .unwrap()
        .insert(dir.to_path_buf(), (Instant::now(), info.clone()));
    info
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn git_info(dir: &Path) -> Option<GitInfo> {
    let root = git(dir, &["rev-parse", "--show-toplevel"])?;
    let branch = git(dir, &["branch", "--show-current"])
        .filter(|b| !b.is_empty())
        .or_else(|| git(dir, &["rev-parse", "--short", "HEAD"]))
        .unwrap_or_default();
    let (mut added, mut deleted) = (0, 0);
    if let Some(stat) = git(dir, &["diff", "HEAD", "--numstat"]) {
        for line in stat.lines() {
            let mut cols = line.split('\t');
            added += cols.next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
            deleted += cols.next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
        }
    }
    let repo = Path::new(&root)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.clone());
    Some(GitInfo { root, repo, branch, added, deleted })
}

const APPEARANCES: [(&str, &str); 3] = [("system", "System"), ("light", "Light"), ("dark", "Dark")];

/// The View → Appearance radio items, kept so their checkmarks can be updated.
struct AppearanceItems(Vec<(&'static str, CheckMenuItem<Wry>)>);

/// Applies "system" | "light" | "dark" to the native window and the menu.
/// The webview's `prefers-color-scheme` follows the window's appearance.
fn apply_appearance(app: &AppHandle, mode: &str) -> tauri::Result<()> {
    let theme = match mode {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    if let Some(window) = app.get_webview_window("main") {
        window.set_theme(theme)?;
    }
    if let Some(items) = app.try_state::<AppearanceItems>() {
        for (id, item) in &items.0 {
            item.set_checked(*id == mode)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn set_appearance(app: AppHandle, mode: String) -> Result<(), String> {
    apply_appearance(&app, &mode).map_err(|e| e.to_string())
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    // Tab shortcuts (⌘T, ⌘W, ⌘1…9) are handled by the page, so the menu
    // deliberately leaves ⌘W unbound instead of closing the window.
    let app_menu = Submenu::with_items(
        app,
        "tty8",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About tty8"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let items = APPEARANCES
        .iter()
        .map(|(id, label)| {
            CheckMenuItem::with_id(app, format!("appearance-{id}"), *label, true, *id == "system", None::<&str>)
                .map(|item| (*id, item))
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let appearance = Submenu::with_items(
        app,
        "Appearance",
        true,
        &items.iter().map(|(_, i)| i as &dyn tauri::menu::IsMenuItem<Wry>).collect::<Vec<_>>(),
    )?;
    let view = Submenu::with_items(app, "View", true, &[&appearance])?;
    app.manage(AppearanceItems(items));
    Menu::with_items(app, &[&app_menu, &edit, &view, &window])
}

fn main() {
    tauri::Builder::default()
        .manage(Arc::new(Panes::default()))
        .setup(|app| {
            let menu = build_menu(app.handle())?;
            app.set_menu(menu)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if let Some(mode) = event.id().as_ref().strip_prefix("appearance-") {
                let _ = apply_appearance(app, mode);
                let _ = app.emit("appearance", mode);
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let panes = window.state::<Arc<Panes>>();
                for pane in panes.panes.lock().unwrap().values_mut() {
                    let _ = pane.child.kill();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![pty_spawn, pty_write, pty_resize, pty_kill, pty_info, set_appearance])
        .run(tauri::generate_context!())
        .expect("error while running tty8");
}
