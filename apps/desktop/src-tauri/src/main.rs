#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{RunEvent, State};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const EXPECTED_PROTOCOL_VERSION: &str = "1.0.0-phase0";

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

struct AppBridgeState {
    data_dir: PathBuf,
    conn: Arc<Mutex<Option<EngineConnection>>>,
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = env::var("MEMOFLOW_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        return PathBuf::from(local_app_data).join("MemoFlow");
    }
    env::temp_dir().join("MemoFlow")
}

fn resolve_bundled_engine_paths() -> Result<(PathBuf, PathBuf), String> {
    let exe = env::current_exe().map_err(|e| format!("Failed to locate current exe: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Failed to locate executable parent directory".to_string())?;

    // 1. Installed / packaged Windows x64 layout (Tauri externalBin + resources)
    let installed_node = exe_dir.join("memoflow-node.exe");
    let installed_entry = exe_dir.join("engine").join("engine.mjs");
    if installed_node.exists() && installed_entry.exists() {
        return Ok((installed_node, installed_entry));
    }

    // Also support Tauri target-triple suffixed sidecar directly in target/<profile>/
    let triple_node = exe_dir.join("memoflow-node-x86_64-pc-windows-msvc.exe");
    let resources_entry = exe_dir.join("resources").join("engine").join("engine.mjs");
    if triple_node.exists() && installed_entry.exists() {
        return Ok((triple_node, installed_entry));
    }
    if installed_node.exists() && resources_entry.exists() {
        return Ok((installed_node, resources_entry));
    }

    // 2. Development layout relative to apps/desktop/src-tauri/target/{debug,release}
    if let Some(tauri_dir) = exe_dir.parent().and_then(|p| p.parent()) {
        let dev_node = tauri_dir
            .join("binaries")
            .join("memoflow-node-x86_64-pc-windows-msvc.exe");
        let dev_entry = tauri_dir
            .join("resources")
            .join("engine")
            .join("engine.mjs");
        if dev_node.exists() && dev_entry.exists() {
            return Ok((dev_node, dev_entry));
        }
    }

    Err(format!(
        "Bundled MemoFlow Node sidecar or engine.mjs not found relative to '{}'. Run `npm run build:server:bundle && npm run prepare:sidecar` first.",
        exe_dir.display()
    ))
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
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

    // Spawn completely detached from parent Tauri window so surviving MCP clients keep the engine alive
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

fn engine_get_json(state: &AppBridgeState, path: &str) -> Result<Value, String> {
    let conn = {
        let mut guard = state
            .conn
            .lock()
            .map_err(|_| "Engine connection lock poisoned".to_string())?;
        if guard.is_none() {
            let fresh = ensure_engine_running(&state.data_dir, 15_000)?;
            *guard = Some(fresh);
        }
        guard.clone().unwrap()
    };

    let url = format!("http://127.0.0.1:{}{}", conn.port, path);
    let resp = http_agent()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", conn.token))
        .call();

    match resp {
        Ok(r) => r
            .into_json::<Value>()
            .map_err(|e| format!("Invalid JSON from engine: {e}")),
        Err(e) => {
            // Connection may have restarted; clear cached handle once so next call reconnects
            if let Ok(mut guard) = state.conn.lock() {
                *guard = None;
            }
            Err(format!("Engine request failed: {e}"))
        }
    }
}

#[tauri::command]
fn engine_status(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    engine_get_json(&state, "/api/status")
}

#[tauri::command]
fn engine_probe(state: State<'_, AppBridgeState>) -> Result<Value, String> {
    engine_get_json(&state, "/api/probe")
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
    engine_get_json(&state, &path)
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

    // Verify unauthorized request is rejected even against bundled sidecar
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
    let conn_arc: Arc<Mutex<Option<EngineConnection>>> = Arc::new(Mutex::new(None));
    let stop_flag = Arc::new(AtomicBool::new(false));

    // Pre-connect or launch local engine on startup
    if let Ok(initial_conn) = ensure_engine_running(&data_dir, 15_000) {
        if let Ok(mut guard) = conn_arc.lock() {
            *guard = Some(initial_conn);
        }
    }

    // Background lease heartbeat thread (every 10s)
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

    let app = tauri::Builder::default()
        .manage(AppBridgeState {
            data_dir,
            conn: Arc::clone(&conn_arc),
        })
        .invoke_handler(tauri::generate_handler![
            engine_status,
            engine_probe,
            engine_search_nodes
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
