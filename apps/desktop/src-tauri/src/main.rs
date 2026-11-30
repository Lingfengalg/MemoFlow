#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{
    ipc::Response,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, RunEvent, State, WindowEvent,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const EXPECTED_PROTOCOL_VERSION: &str = "1.0.0";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const DETACHED_PROCESS: u32 = 0x0000_0008;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryRecord {
    instance_id: String,
    protocol_version: String,
    schema_version: u64,
    engine_version: String,
    port: u16,
    data_dir_hash: String,
    started_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenRecord {
    instance_id: String,
    token: String,
}

#[derive(Debug, Clone)]
struct EngineConnection {
    port: u16,
    token: String,
    instance_id: String,
    lease_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopPrefs {
    close_to_tray: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: true,
        }
    }
}

struct AppBridgeState {
    data_dir: PathBuf,
    conn: Arc<Mutex<Option<EngineConnection>>>,
    prefs: Arc<Mutex<DesktopPrefs>>,
}

fn load_desktop_prefs(data_dir: &Path) -> DesktopPrefs {
    let p = data_dir.join("desktop-prefs.json");
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<DesktopPrefs>(&s).ok())
        .unwrap_or_default()
}

fn save_desktop_prefs(data_dir: &Path, prefs: &DesktopPrefs) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    let p = data_dir.join("desktop-prefs.json");
    let raw = serde_json::to_string_pretty(prefs).map_err(|e| format!("Serialize prefs failed: {e}"))?;
    fs::write(p, raw).map_err(|e| format!("Write prefs failed: {e}"))
}

#[cfg(windows)]
const AUTOSTART_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const AUTOSTART_VALUE_NAME: &str = "MemoFlow";

#[cfg(windows)]
fn is_autostart_enabled() -> bool {
    let mut cmd = Command::new("reg");
    cmd.args(["query", AUTOSTART_REG_KEY, "/v", AUTOSTART_VALUE_NAME])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn linux_autostart_desktop_path() -> Option<PathBuf> {
    if let Ok(xdg_cfg) = env::var("XDG_CONFIG_HOME") {
        if !xdg_cfg.trim().is_empty() {
            return Some(PathBuf::from(xdg_cfg).join("autostart").join("memoflow.desktop"));
        }
    }
    env::var("HOME")
        .ok()
        .map(|h| PathBuf::from(h).join(".config").join("autostart").join("memoflow.desktop"))
}

#[cfg(target_os = "linux")]
fn is_autostart_enabled() -> bool {
    linux_autostart_desktop_path()
        .map(|p| p.exists())
        .unwrap_or(false)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn is_autostart_enabled() -> bool {
    false
}

#[cfg(windows)]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    if enabled {
        let exe = env::current_exe().map_err(|e| format!("Cannot locate current executable: {e}"))?;
        let launch_cmd = format!("\"{}\" --minimized", exe.to_string_lossy());
        let mut cmd = Command::new("reg");
        cmd.args([
            "add",
            AUTOSTART_REG_KEY,
            "/v",
            AUTOSTART_VALUE_NAME,
            "/t",
            "REG_SZ",
            "/d",
            &launch_cmd,
            "/f",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
        let status = cmd.status().map_err(|e| format!("Failed to run reg.exe: {e}"))?;
        if !status.success() {
            return Err("Failed to enable per-user auto-start in HKCU Run registry key".to_string());
        }
        Ok(true)
    } else {
        let mut cmd = Command::new("reg");
        cmd.args(["delete", AUTOSTART_REG_KEY, "/v", AUTOSTART_VALUE_NAME, "/f"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
        Ok(false)
    }
}

#[cfg(target_os = "linux")]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    let desktop_path = linux_autostart_desktop_path()
        .ok_or_else(|| "Cannot resolve XDG autostart directory (HOME unset)".to_string())?;
    if enabled {
        let exe = env::current_exe().map_err(|e| format!("Cannot locate current executable: {e}"))?;
        if let Some(parent) = desktop_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create autostart dir: {e}"))?;
        }
        let entry = format!(
            "[Desktop Entry]\nType=Application\nName=MemoFlow\nComment=MemoFlow Progressive Learning Workspace\nExec=\"{}\" --minimized\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
            exe.to_string_lossy()
        );
        fs::write(&desktop_path, entry).map_err(|e| format!("Failed to write autostart desktop entry: {e}"))?;
        Ok(true)
    } else {
        if desktop_path.exists() {
            let _ = fs::remove_file(&desktop_path);
        }
        Ok(false)
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
fn set_autostart(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

fn detect_antigravity_plugin() -> (bool, String) {
    let home = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .ok()
        .map(PathBuf::from);
    if let Some(h) = home {
        let installed = h
            .join(".gemini")
            .join("config")
            .join("plugins")
            .join("memoflow")
            .join("plugin.json");
        if installed.exists() {
            return (true, "已在 Antigravity 插件目录检测到 memoflow".to_string());
        }
    }
    (false, "未安装到 Antigravity（可从 dist-plugin 手动安装，离线学习不受影响）".to_string())
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = env::var("MEMOFLOW_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            return PathBuf::from(local_app_data).join("MemoFlow");
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg_data) = env::var("XDG_DATA_HOME") {
            if !xdg_data.trim().is_empty() {
                return PathBuf::from(xdg_data).join("memoflow");
            }
        }
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home).join(".memoflow");
        }
    }
    env::temp_dir().join("MemoFlow")
}

fn resolve_bundled_engine_paths() -> Result<(PathBuf, PathBuf), String> {
    let exe = env::current_exe().map_err(|e| format!("Failed to locate current exe: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Failed to locate executable parent directory".to_string())?;

    let mut node_candidates: Vec<PathBuf> = Vec::new();
    let mut entry_candidates: Vec<PathBuf> = Vec::new();

    #[cfg(windows)]
    {
        node_candidates.push(exe_dir.join("memoflow-node.exe"));
        node_candidates.push(exe_dir.join("memoflow-node-x86_64-pc-windows-msvc.exe"));
        node_candidates.push(exe_dir.join("memoflow-node-aarch64-pc-windows-msvc.exe"));
        entry_candidates.push(exe_dir.join("engine").join("engine.mjs"));
        entry_candidates.push(exe_dir.join("resources").join("engine").join("engine.mjs"));
        if let Some(tauri_dir) = exe_dir.parent().and_then(|p| p.parent()) {
            node_candidates.push(tauri_dir.join("binaries").join("memoflow-node-x86_64-pc-windows-msvc.exe"));
            node_candidates.push(tauri_dir.join("binaries").join("memoflow-node-aarch64-pc-windows-msvc.exe"));
            entry_candidates.push(tauri_dir.join("resources").join("engine").join("engine.mjs"));
        }
    }

    #[cfg(not(windows))]
    {
        // Standard Tauri Linux (.deb / .AppImage / portable / dev) layouts
        node_candidates.push(exe_dir.join("memoflow-node"));
        node_candidates.push(exe_dir.join("memoflow-node-x86_64-unknown-linux-gnu"));
        node_candidates.push(exe_dir.join("memoflow-node-aarch64-unknown-linux-gnu"));
        node_candidates.push(exe_dir.join("memoflow-node-aarch64-apple-darwin"));
        node_candidates.push(exe_dir.join("memoflow-node-x86_64-apple-darwin"));

        entry_candidates.push(exe_dir.join("engine").join("engine.mjs"));
        entry_candidates.push(exe_dir.join("resources").join("engine").join("engine.mjs"));
        if let Some(parent) = exe_dir.parent() {
            // /usr/bin -> /usr/lib/MemoFlow/engine/engine.mjs (Tauri deb & AppImage)
            entry_candidates.push(parent.join("lib").join("MemoFlow").join("engine").join("engine.mjs"));
            entry_candidates.push(parent.join("lib").join("memoflow").join("engine").join("engine.mjs"));
            entry_candidates.push(parent.join("lib").join("com.memoflow.desktop").join("engine").join("engine.mjs"));
            entry_candidates.push(parent.join("share").join("memoflow").join("engine").join("engine.mjs"));
            entry_candidates.push(parent.join("Resources").join("engine").join("engine.mjs"));
        }
        if let Some(tauri_dir) = exe_dir.parent().and_then(|p| p.parent()) {
            node_candidates.push(tauri_dir.join("binaries").join("memoflow-node-x86_64-unknown-linux-gnu"));
            node_candidates.push(tauri_dir.join("binaries").join("memoflow-node-aarch64-unknown-linux-gnu"));
            entry_candidates.push(tauri_dir.join("resources").join("engine").join("engine.mjs"));
        }
    }

    let found_node = node_candidates.into_iter().find(|p| p.exists());
    let found_entry = entry_candidates.into_iter().find(|p| p.exists());

    if let (Some(node), Some(entry)) = (found_node, found_entry) {
        return Ok((node, entry));
    }

    Err(format!(
        "Bundled MemoFlow Node sidecar or engine.mjs not found relative to '{}'. Run `npm run build:server:bundle && npm run prepare:sidecar` first.",
        exe_dir.display()
    ))
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(3))
        .timeout(Duration::from_secs(60))
        .build()
}

fn verify_existing_engine(data_dir: &Path) -> Result<Option<EngineConnection>, String> {
    let disc_path = data_dir.join("engine.discovery.json");
    let tok_path = data_dir.join("engine.token");
    if !disc_path.exists() || !tok_path.exists() {
        return Ok(None);
    }

    let disc_raw = match fs::read_to_string(&disc_path) {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };
    let tok_raw = match fs::read_to_string(&tok_path) {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };

    let disc: DiscoveryRecord = match serde_json::from_str(&disc_raw) {
        Ok(d) => d,
        Err(_) => return Ok(None),
    };
    let tok: TokenRecord = match serde_json::from_str(&tok_raw) {
        Ok(t) => t,
        Err(_) => return Ok(None),
    };

    if disc.instance_id != tok.instance_id {
        return Ok(None);
    }

    let url = format!("http://127.0.0.1:{}/api/status", disc.port);
    let resp = http_agent()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", tok.token))
        .call();

    let body: Value = match resp {
        Ok(r) => match r.into_json() {
            Ok(v) => v,
            Err(_) => return Ok(None),
        },
        Err(_) => return Ok(None),
    };

    let remote_id = body.get("instanceId").and_then(|v| v.as_str()).unwrap_or("");
    let remote_proto = body
        .get("protocolVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    if remote_id != disc.instance_id {
        return Ok(None);
    }
    if remote_proto != EXPECTED_PROTOCOL_VERSION {
        return Err(format!(
            "Incompatible MemoFlow engine protocol '{}' (expected '{}')",
            remote_proto, EXPECTED_PROTOCOL_VERSION
        ));
    }

    Ok(Some(EngineConnection {
        port: disc.port,
        token: tok.token,
        instance_id: disc.instance_id,
        lease_id: None,
    }))
}

fn acquire_desktop_lease(conn: &EngineConnection) -> Result<String, String> {
    let url = format!("http://127.0.0.1:{}/api/leases/acquire", conn.port);
    let resp = http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .send_json(serde_json::json!({
            "clientKind": "desktop",
            "ttlMs": 30000
        }))
        .map_err(|e| format!("Failed to acquire desktop lease: {e}"))?;
    let body: Value = resp
        .into_json()
        .map_err(|e| format!("Invalid lease response: {e}"))?;
    body.get("leaseId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Missing leaseId in acquire response".to_string())
}

fn release_desktop_lease(conn: &EngineConnection) {
    if let Some(lease_id) = &conn.lease_id {
        let url = format!("http://127.0.0.1:{}/api/leases/release", conn.port);
        let _ = http_agent()
            .post(&url)
            .set("Authorization", &format!("Bearer {}", conn.token))
            .send_json(serde_json::json!({ "leaseId": lease_id }));
    }
}

fn ensure_engine_running(data_dir: &Path, idle_exit_ms: u64) -> Result<EngineConnection, String> {
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("Failed to create data dir '{}': {e}", data_dir.display()))?;

    if let Some(mut existing) = verify_existing_engine(data_dir)? {
        existing.lease_id = Some(acquire_desktop_lease(&existing)?);
        return Ok(existing);
    }

    let (node_bin, engine_entry) = resolve_bundled_engine_paths()?;
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&engine_entry)
        .arg("--mode=local")
        .arg(format!("--data-dir={}", data_dir.display()))
        .arg(format!("--idle-exit-ms={idle_exit_ms}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }

    cmd.spawn().map_err(|e| {
        format!(
            "Failed to spawn bundled engine '{}' '{}': {e}",
            node_bin.display(),
            engine_entry.display()
        )
    })?;

    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if let Some(mut ready) = verify_existing_engine(data_dir)? {
            ready.lease_id = Some(acquire_desktop_lease(&ready)?);
            return Ok(ready);
        }
        thread::sleep(Duration::from_millis(100));
    }

    Err(format!(
        "Timed out waiting for MemoFlow engine in '{}'",
        data_dir.display()
    ))
}

fn get_active_conn(state: &AppBridgeState) -> Result<EngineConnection, String> {
    let mut guard = state
        .conn
        .lock()
        .map_err(|_| "Engine connection lock poisoned".to_string())?;
    if guard.is_none() {
        let fresh = ensure_engine_running(&state.data_dir, 15_000)?;
        *guard = Some(fresh);
    }
    Ok(guard.clone().unwrap())
}

fn clear_cached_conn(state: &AppBridgeState) {
    if let Ok(mut guard) = state.conn.lock() {
        *guard = None;
    }
}

/// Strictly validates WebView-requested business API routes (no arbitrary URLs, no backup/lease routes).
fn validate_allowed_business_route(method: &str, path: &str) -> Result<(), String> {
    let allowed_methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    if !allowed_methods.contains(&method) {
        return Err(format!("HTTP method '{method}' is not allowed"));
    }
    if !path.starts_with("/api/") || path.contains("..") || path.contains('\\') || path.contains("://") {
        return Err(format!("Invalid API path '{path}'"));
    }
    let allowed_prefixes = [
        "/api/status",
        "/api/probe",
        "/api/settings",
        "/api/tracks",
        "/api/chapters",
        "/api/documents",
        "/api/anchors",
        "/api/nodes",
        "/api/links",
        "/api/search",
        "/api/queue/",
        "/api/drafts",
        "/api/heatmap",
        "/api/focus/",
        "/api/export/bundle",
        "/api/export/markdown-preview",
        "/api/diagnostics",
        "/api/sync/",
        "/api/blobs/",
        "/api/cache/",
    ];
    if !allowed_prefixes.iter().any(|p| path.starts_with(p)) {
        return Err(format!("API route '{path}' is not exposed to WebView IPC"));
    }
    Ok(())
}

fn engine_request_json(
    state: &AppBridgeState,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    validate_allowed_business_route(method, path)?;
    let conn = get_active_conn(state)?;
    let url = format!("http://127.0.0.1:{}{}", conn.port, path);
    let req = http_agent()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {}", conn.token));

    let resp = match body {
        Some(json_val) => req.send_json(json_val),
        None => req.call(),
    };

    match resp {
        Ok(r) => r
            .into_json::<Value>()
            .map_err(|e| format!("Invalid JSON response from engine: {e}")),
        Err(ureq::Error::Status(code, r)) => {
            let err_text = r.into_string().unwrap_or_default();
            Err(format!("HTTP {code}: {err_text}"))
        }
        Err(e) => {
            clear_cached_conn(state);
            Err(format!("Engine connection error: {e}"))
        }
    }
}

#[tauri::command]
fn engine_status(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    engine_request_json(&state, "GET", "/api/status", None)
}

#[tauri::command]
fn engine_probe(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    engine_request_json(&state, "GET", "/api/probe", None)
}

#[tauri::command]
fn engine_search_nodes(
    state: State<'_, AppBridgeState>,
    query: String,
    track_id: Option<String>,
) -> Result<Value, String> {
    let mut path = format!("/api/search?q={}", urlencoding::encode(&query));
    if let Some(tid) = track_id {
        if !tid.trim().is_empty() {
            path.push_str("&trackId=");
            path.push_str(&urlencoding::encode(tid.trim()));
        }
    }
    engine_request_json(&state, "GET", &path, None)
}

#[tauri::command]
fn engine_api_call(
    state: State<'_, AppBridgeState>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    engine_request_json(&state, &method.to_uppercase(), &path, body)
}

#[tauri::command]
fn engine_fetch_document_bytes(
    state: State<'_, AppBridgeState>,
    doc_id: String,
) -> Result<Response, String> {
    if doc_id.is_empty() || doc_id.contains('/') || doc_id.contains("..") {
        return Err("Invalid document ID".to_string());
    }
    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/documents/{}/file", conn.port, urlencoding::encode(&doc_id));
    let resp = http_agent()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .call()
        .map_err(|e| format!("Failed to fetch document bytes: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(300 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read document stream: {e}"))?;
    Ok(Response::new(bytes))
}

#[tauri::command]
fn engine_fetch_blob_base64(
    state: State<'_, AppBridgeState>,
    sha256: String,
) -> Result<String, String> {
    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid blob sha256".to_string());
    }
    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/blobs/{}", conn.port, sha256.to_lowercase());
    let resp = http_agent()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .call()
        .map_err(|e| format!("Failed to fetch blob: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(20 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read blob stream: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Native Windows file dialog -> streams user-selected PDF/MD/TXT/C source straight to Local Engine.
/// WebView never passes arbitrary host filesystem paths.
#[tauri::command]
fn pick_and_import_document(
    state: State<'_, AppBridgeState>,
    track_id: Option<String>,
    op_id: String,
) -> Result<Value, String> {
    let picked = rfd::FileDialog::new()
        .set_title("选择要导入的学习文档（PDF / Markdown / C 源码 / TXT）")
        .add_filter("学习文档", &["pdf", "md", "txt", "c", "h", "cpp"])
        .pick_file();

    let Some(file_path) = picked else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };

    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "pdf" => "application/pdf",
        "md" => "text/markdown; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "c" | "h" | "cpp" => "text/x-c; charset=utf-8",
        _ => return Err(format!("Unsupported file extension '.{ext}'")),
    };

    let title = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未命名文档")
        .to_string();

    let bytes = fs::read(&file_path).map_err(|e| format!("Failed to read selected file: {e}"))?;
    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/documents/upload-raw", conn.port);
    let mut req = http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .set("Content-Type", "application/octet-stream")
        .set("x-memoflow-op-id", &op_id)
        .set("x-memoflow-title", &urlencoding::encode(&title))
        .set("x-memoflow-ext", &ext)
        .set("x-memoflow-mime", mime)
        .set("x-memoflow-pages", "1");
    if let Some(tid) = track_id {
        if !tid.trim().is_empty() {
            req = req.set("x-memoflow-track-id", tid.trim());
        }
    }

    match req.send_bytes(&bytes) {
        Ok(r) => r
            .into_json::<Value>()
            .map_err(|e| format!("Invalid upload response: {e}")),
        Err(ureq::Error::Status(code, r)) => {
            Err(format!("Upload failed ({code}): {}", r.into_string().unwrap_or_default()))
        }
        Err(e) => Err(format!("Upload transport error: {e}")),
    }
}

/// Native folder picker -> creates consistent VACUUM INTO + Blob full backup in chosen folder.
#[tauri::command]
fn pick_and_create_backup(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    let picked = rfd::FileDialog::new()
        .set_title("选择保存完整备份的目标文件夹")
        .pick_folder();
    let Some(dir) = picked else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/backup/create", conn.port);
    match http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .send_json(serde_json::json!({ "destDir": dir.to_string_lossy() }))
    {
        Ok(r) => r.into_json::<Value>().map_err(|e| format!("Invalid backup response: {e}")),
        Err(ureq::Error::Status(code, r)) => {
            Err(format!("Backup failed ({code}): {}", r.into_string().unwrap_or_default()))
        }
        Err(e) => Err(format!("Backup error: {e}")),
    }
}

/// Native folder pickers -> verifies and restores a backup into a clean empty directory.
#[tauri::command]
fn pick_and_restore_backup(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    let backup_dir = rfd::FileDialog::new()
        .set_title("第 1 步：选择含 manifest.json 的备份文件夹")
        .pick_folder();
    let Some(src) = backup_dir else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    let target_dir = rfd::FileDialog::new()
        .set_title("第 2 步：选择一个空目录用于安全恢复（绝不覆盖当前工作库）")
        .pick_folder();
    let Some(dst) = target_dir else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };

    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/backup/restore", conn.port);
    match http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .send_json(serde_json::json!({
            "backupDir": src.to_string_lossy(),
            "targetDataDir": dst.to_string_lossy()
        })) {
        Ok(r) => r.into_json::<Value>().map_err(|e| format!("Invalid restore response: {e}")),
        Err(ureq::Error::Status(code, r)) => {
            Err(format!("Restore failed ({code}): {}", r.into_string().unwrap_or_default()))
        }
        Err(e) => Err(format!("Restore error: {e}")),
    }
}

/// Native folder picker -> exports portable readable Markdown + JSON archive into chosen folder.
#[tauri::command]
fn pick_and_export_markdown(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    let picked = rfd::FileDialog::new()
        .set_title("选择导出可读 Markdown 与 JSON 文件夹")
        .pick_folder();
    let Some(dir) = picked else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    let conn = get_active_conn(&state)?;
    let url = format!("http://127.0.0.1:{}/api/export/markdown", conn.port);
    match http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .send_json(serde_json::json!({ "destDir": dir.to_string_lossy() }))
    {
        Ok(r) => r.into_json::<Value>().map_err(|e| format!("Invalid export response: {e}")),
        Err(ureq::Error::Status(code, r)) => {
            Err(format!("Export failed ({code}): {}", r.into_string().unwrap_or_default()))
        }
        Err(e) => Err(format!("Export error: {e}")),
    }
}

#[tauri::command]
fn get_desktop_prefs(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    let close_to_tray = state
        .prefs
        .lock()
        .map(|g| g.close_to_tray)
        .unwrap_or(true);
    let auto_start = is_autostart_enabled();
    let (plugin_installed, plugin_status) = detect_antigravity_plugin();
    Ok(serde_json::json!({
        "closeToTray": close_to_tray,
        "autoStart": auto_start,
        "pluginInstalled": plugin_installed,
        "pluginStatus": plugin_status,
        "platform": env::consts::OS,
        "installScope": "currentUser",
        "uninstallPreservesData": true
    }))
}

#[tauri::command]
fn set_desktop_prefs(
    state: State<'_, AppBridgeState>,
    close_to_tray: Option<bool>,
    auto_start: Option<bool>,
) -> Result<Value, String> {
    if let Some(ctt) = close_to_tray {
        let mut guard = state
            .prefs
            .lock()
            .map_err(|_| "Desktop prefs lock poisoned".to_string())?;
        guard.close_to_tray = ctt;
        save_desktop_prefs(&state.data_dir, &guard)?;
    }
    if let Some(auto) = auto_start {
        set_autostart(auto)?;
    }
    get_desktop_prefs(state)
}

fn run_phase0_cli_probe() -> Result<(), String> {
    let data_dir = resolve_data_dir();
    let conn = ensure_engine_running(&data_dir, 800)?;
    let status: Value = http_agent()
        .get(&format!("http://127.0.0.1:{}/api/status", conn.port))
        .set("Authorization", &format!("Bearer {}", conn.token))
        .call()
        .map_err(|e| format!("status failed: {e}"))?
        .into_json()
        .map_err(|e| format!("status json failed: {e}"))?;
    let probe: Value = http_agent()
        .get(&format!("http://127.0.0.1:{}/api/probe", conn.port))
        .set("Authorization", &format!("Bearer {}", conn.token))
        .call()
        .map_err(|e| format!("probe failed: {e}"))?
        .into_json()
        .map_err(|e| format!("probe json failed: {e}"))?;

    let unauth_code = match http_agent()
        .get(&format!("http://127.0.0.1:{}/api/status", conn.port))
        .call()
    {
        Ok(r) => r.status(),
        Err(ureq::Error::Status(code, _)) => code,
        Err(e) => return Err(format!("unauth probe error: {e}")),
    };

    release_desktop_lease(&conn);

    let report = serde_json::json!({
        "ok": true,
        "instanceId": conn.instance_id,
        "port": conn.port,
        "unauthorizedStatus": unauth_code,
        "status": status,
        "probe": probe
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    Ok(())
}

fn main() {
    if env::args().any(|a| a == "--phase0-probe") {
        match run_phase0_cli_probe() {
            Ok(()) => std::process::exit(0),
            Err(err) => {
                eprintln!("Phase 0 probe failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let data_dir = resolve_data_dir();
    let start_minimized = env::args().any(|a| a == "--minimized");
    let conn_arc: Arc<Mutex<Option<EngineConnection>>> = Arc::new(Mutex::new(None));
    let prefs_arc: Arc<Mutex<DesktopPrefs>> = Arc::new(Mutex::new(load_desktop_prefs(&data_dir)));
    let stop_flag = Arc::new(AtomicBool::new(false));
    let quitting_flag = Arc::new(AtomicBool::new(false));

    if let Ok(initial_conn) = ensure_engine_running(&data_dir, 15_000) {
        if let Ok(mut guard) = conn_arc.lock() {
            *guard = Some(initial_conn);
        }
    }

    let hb_conn = Arc::clone(&conn_arc);
    let hb_stop = Arc::clone(&stop_flag);
    thread::spawn(move || {
        while !hb_stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_secs(10));
            if hb_stop.load(Ordering::Relaxed) {
                break;
            }
            let snapshot = hb_conn.lock().ok().and_then(|g| g.clone());
            if let Some(c) = snapshot {
                if let Some(lease_id) = c.lease_id {
                    let url = format!("http://127.0.0.1:{}/api/leases/heartbeat", c.port);
                    let _ = http_agent()
                        .post(&url)
                        .set("Authorization", &format!("Bearer {}", c.token))
                        .send_json(serde_json::json!({
                            "leaseId": lease_id,
                            "ttlMs": 30000
                        }));
                }
            }
        }
    });

    let tray_quit_flag = Arc::clone(&quitting_flag);
    let close_prefs = Arc::clone(&prefs_arc);
    let close_quit_flag = Arc::clone(&quitting_flag);

    let app = tauri::Builder::default()
        .manage(AppBridgeState {
            data_dir,
            conn: Arc::clone(&conn_arc),
            prefs: Arc::clone(&prefs_arc),
        })
        .setup(move |app| {
            let show_item = MenuItem::with_id(app, "show", "显示 MemoFlow 主窗口", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "隐藏到系统托盘", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "彻底退出 MemoFlow", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("memoflow-tray")
                .tooltip("MemoFlow 渐进研习")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app_handle, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "hide" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.hide();
                        }
                    }
                    "quit" => {
                        tray_quit_flag.store(true, Ordering::Relaxed);
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            if start_minimized {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let is_quitting = close_quit_flag.load(Ordering::Relaxed);
                let close_to_tray = close_prefs
                    .lock()
                    .map(|g| g.close_to_tray)
                    .unwrap_or(true);
                if !is_quitting && close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            engine_status,
            engine_probe,
            engine_search_nodes,
            engine_api_call,
            engine_fetch_document_bytes,
            engine_fetch_blob_base64,
            pick_and_import_document,
            pick_and_create_backup,
            pick_and_restore_backup,
            pick_and_export_markdown,
            get_desktop_prefs,
            set_desktop_prefs
        ])
        .build(tauri::generate_context!())
        .expect("error while building MemoFlow Tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            stop_flag.store(true, Ordering::Relaxed);
            if let Ok(mut guard) = conn_arc.lock() {
                if let Some(c) = guard.take() {
                    release_desktop_lease(&c);
                }
            }
        }
    });
}
