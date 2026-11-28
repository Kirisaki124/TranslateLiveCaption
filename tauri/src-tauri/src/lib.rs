// Native side of the overlay: reads Live Captions (via the embedded PowerShell
// UI Automation script), runs the Claude Code CLI session for Pro-plan mode,
// and stores the settings file. Everything else lives in the web frontend.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const READER_SCRIPT: &str = include_str!("../caption-reader.ps1");

#[derive(Default)]
struct Procs {
    reader: Mutex<Option<Child>>,
    cc: Mutex<Option<(Child, ChildStdin)>>,
    cc_gen: AtomicU64,
}

#[derive(Clone, Serialize)]
struct CcLine {
    gen: u64,
    line: String,
}

#[derive(Clone, Serialize)]
struct CcExit {
    gen: u64,
    code: Option<i32>,
    stderr: String,
}

fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn load_config(app: AppHandle) -> Result<String, String> {
    Ok(std::fs::read_to_string(config_path(&app)?).unwrap_or_default())
}

#[tauri::command]
fn save_config(app: AppHandle, json: String) -> Result<(), String> {
    std::fs::write(config_path(&app)?, json).map_err(|e| e.to_string())
}

/// Starts the Live Captions reader; each stdout line is emitted as `reader-line`.
#[tauri::command]
fn start_reader(app: AppHandle, procs: State<'_, Procs>) -> Result<(), String> {
    let mut slot = procs.reader.lock().unwrap();
    if let Some(mut old) = slot.take() {
        let _ = old.kill();
    }
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let script = dir.join("caption-reader.ps1");
    std::fs::write(&script, READER_SCRIPT).map_err(|e| e.to_string())?;

    let mut child = hidden(Command::new("powershell.exe").args([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]))
    .arg(&script)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .spawn()
    .map_err(|e| format!("Could not start PowerShell: {e}"))?;

    let stdout = child.stdout.take().unwrap();
    *slot = Some(child);
    let app2 = app.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app2.emit("reader-line", line);
        }
        let _ = app2.emit("reader-exit", ());
    });
    Ok(())
}

fn claude_exe() -> PathBuf {
    if let Ok(home) = std::env::var("USERPROFILE") {
        let p = PathBuf::from(home).join(".local").join("bin").join("claude.exe");
        if p.exists() {
            return p;
        }
    }
    PathBuf::from("claude")
}

/// Starts a Claude Code `-p` stream-json session. Returns its generation id;
/// stdout lines arrive as `cc-line` and the end as `cc-exit`, both tagged with it.
#[tauri::command]
fn cc_start(app: AppHandle, procs: State<'_, Procs>, args: Vec<String>) -> Result<u64, String> {
    let mut slot = procs.cc.lock().unwrap();
    if let Some((mut old, _)) = slot.take() {
        let _ = old.kill();
    }
    let gen = procs.cc_gen.fetch_add(1, Ordering::SeqCst) + 1;

    let mut child = hidden(&mut Command::new(claude_exe()))
        .args(&args)
        .env_remove("ANTHROPIC_API_KEY") // use the subscription login
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "Claude Code not found: install it and run \"claude\" once to log in".to_string()
            } else {
                format!("Could not start Claude Code: {e}")
            }
        })?;

    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    *slot = Some((child, stdin));

    let err_buf = std::sync::Arc::new(Mutex::new(String::new()));
    let err_buf2 = err_buf.clone();
    thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        *err_buf2.lock().unwrap() = s;
    });

    let app2 = app.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app2.emit("cc-line", CcLine { gen, line });
        }
        // stdout closed: collect the exit code if this session is still current.
        let procs = app2.state::<Procs>();
        let mut code = None;
        {
            let mut slot = procs.cc.lock().unwrap();
            if procs.cc_gen.load(Ordering::SeqCst) == gen {
                if let Some((mut child, _)) = slot.take() {
                    code = child.wait().ok().and_then(|s| s.code());
                }
            }
        }
        thread::sleep(std::time::Duration::from_millis(100));
        let tail: String = {
            let s = err_buf.lock().unwrap();
            s.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect()
        };
        let _ = app2.emit("cc-exit", CcExit { gen, code, stderr: tail.trim().to_string() });
    });
    Ok(gen)
}

#[tauri::command]
fn cc_write(procs: State<'_, Procs>, line: String) -> Result<(), String> {
    let mut slot = procs.cc.lock().unwrap();
    let (_, stdin) = slot.as_mut().ok_or("Claude Code session is not running")?;
    stdin
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn cc_stop(procs: State<'_, Procs>) {
    procs.cc_gen.fetch_add(1, Ordering::SeqCst);
    if let Some((mut child, _)) = procs.cc.lock().unwrap().take() {
        let _ = child.kill();
    }
}

fn kill_all(app: &AppHandle) {
    let procs = app.state::<Procs>();
    let reader = procs.reader.lock().unwrap().take();
    if let Some(mut c) = reader {
        let _ = c.kill();
    }
    let cc = procs.cc.lock().unwrap().take();
    if let Some((mut c, _)) = cc {
        let _ = c.kill();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .manage(Procs::default())
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            start_reader,
            cc_start,
            cc_write,
            cc_stop
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                kill_all(app);
            }
        });
}
