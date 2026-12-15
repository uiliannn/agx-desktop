use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct AppState {
    pub http: reqwest::Client,
    pub active_cancel: Arc<Mutex<Option<(u64, oneshot::Sender<()>)>>>,
    pub cancel_seq: AtomicU64,
    pub mcp: crate::agx_mcp::McpManager,
}

impl AppState {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .read_timeout(std::time::Duration::from_secs(120))
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()
            .expect("failed to build reqwest client");
        Self {
            http,
            active_cancel: Arc::new(Mutex::new(None)),
            cancel_seq: AtomicU64::new(1),
            mcp: crate::agx_mcp::McpManager::new(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct GatewayKeyEntry {
    key: String,
    enabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct GatewayConfigFile {
    host: Option<String>,
    port: Option<u16>,
    keys: Option<Vec<GatewayKeyEntry>>,
}

#[derive(Debug, Clone)]
pub struct GatewayConnection {
    pub base_url: String,
    pub api_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub owned_by: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GatewayStatus {
    pub running: bool,
    pub base_url: String,
    pub models: Vec<ModelInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountStatus {
    pub logged_in: bool,
    pub summary: String,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChatMessageInput {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum StreamEvent {
    ThinkingDelta { text: String },
    ContentDelta { text: String },
    Done,
    Error { message: String },
}

fn agx_config_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("AGX_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".config").join("agx")
}

pub fn agx_executable() -> (String, Vec<String>) {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    if !home.is_empty() {
        let pyz = PathBuf::from(&home).join(".local").join("bin").join("agx");
        if pyz.is_file() {
            #[cfg(target_os = "windows")]
            {
                let local_py = PathBuf::from(&home)
                    .join("AppData")
                    .join("Local")
                    .join("Programs")
                    .join("Python")
                    .join("Python313")
                    .join("python.exe");
                let python_bin = if local_py.is_file() {
                    local_py.to_string_lossy().to_string()
                } else {
                    "python".to_string()
                };
                return (python_bin, vec![pyz.to_string_lossy().to_string()]);
            }
            #[cfg(not(target_os = "windows"))]
            {
                return (pyz.to_string_lossy().to_string(), vec![]);
            }
        }
    }
    ("agx".to_string(), vec![])
}

async fn run_agx_cli(args: &[&str]) -> Result<String, String> {
    let (bin, mut prefix) = agx_executable();
    prefix.extend(args.iter().map(|s| s.to_string()));

    let mut cmd = Command::new(&bin);
    cmd.args(&prefix)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Falha ao executar agx ({bin}): {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.status.success() {
        Ok(stdout)
    } else {
        Err(format!(
            "agx {:?} falhou ({}): {}",
            args,
            output.status,
            if stderr.trim().is_empty() { &stdout } else { &stderr }
        ))
    }
}

fn normalize_loopback_host(raw: Option<String>) -> Result<String, String> {
    let host = raw.unwrap_or_else(|| "127.0.0.1".to_string());
    let trimmed = host.trim();
    match trimmed {
        "" | "0.0.0.0" | "::" | "localhost" | "127.0.0.1" => Ok("127.0.0.1".to_string()),
        "::1" | "[::1]" => Ok("[::1]".to_string()),
        other => Err(format!(
            "Host não-loopback recusado em gateway_config.json: {other}"
        )),
    }
}

async fn load_gateway_connection() -> Result<GatewayConnection, String> {
    let cfg_path = agx_config_dir().join("gateway_config.json");
    if !cfg_path.is_file() {
        let _ = run_agx_cli(&["gateway", "init"]).await?;
    }

    let raw = tokio::fs::read_to_string(&cfg_path)
        .await
        .map_err(|e| format!("Erro ao ler {}: {e}", cfg_path.display()))?;

    let parsed: GatewayConfigFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Erro ao parsear gateway_config.json: {e}"))?;

    let host = normalize_loopback_host(parsed.host)?;
    let port = parsed.port.unwrap_or(18080);
    let api_key = parsed
        .keys
        .unwrap_or_default()
        .into_iter()
        .find(|k| k.enabled.unwrap_or(true) && !k.key.trim().is_empty())
        .map(|k| k.key)
        .ok_or_else(|| "Nenhuma API key ativa encontrada em gateway_config.json".to_string())?;

    Ok(GatewayConnection {
        base_url: format!("http://{host}:{port}"),
        api_key,
    })
}

async fn fetch_models(client: &reqwest::Client, conn: &GatewayConnection) -> Result<Vec<ModelInfo>, String> {
    let url = format!("{}/v1/models", conn.base_url);
    let resp = client
        .get(&url)
        .bearer_auth(&conn.api_key)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }

    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let models = body
        .get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let id = item.get("id")?.as_str()?.to_string();
                    let owned_by = item
                        .get("owned_by")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    Some(ModelInfo { id, owned_by })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(models)
}

#[tauri::command]
pub async fn get_gateway_status(state: State<'_, AppState>) -> Result<GatewayStatus, String> {
    let conn = match load_gateway_connection().await {
        Ok(c) => c,
        Err(e) => {
            return Ok(GatewayStatus {
                running: false,
                base_url: "http://127.0.0.1:18080".to_string(),
                models: vec![],
                error: Some(e),
            });
        }
    };

    match fetch_models(&state.http, &conn).await {
        Ok(models) => Ok(GatewayStatus {
            running: true,
            base_url: conn.base_url,
            models,
            error: None,
        }),
        Err(e) => Ok(GatewayStatus {
            running: false,
            base_url: conn.base_url,
            models: vec![],
            error: Some(e),
        }),
    }
}

#[tauri::command]
pub async fn ensure_gateway_running(state: State<'_, AppState>) -> Result<GatewayStatus, String> {
    let conn = load_gateway_connection().await?;
    if let Ok(models) = fetch_models(&state.http, &conn).await {
        return Ok(GatewayStatus {
            running: true,
            base_url: conn.base_url,
            models,
            error: None,
        });
    }

    run_agx_cli(&["gateway", "start", "--daemon"]).await?;

    // Wait up to 6 seconds for the gateway HTTP server to accept connections.
    for _ in 0..24 {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        if let Ok(models) = fetch_models(&state.http, &conn).await {
            return Ok(GatewayStatus {
                running: true,
                base_url: conn.base_url,
                models,
                error: None,
            });
        }
    }

    Ok(GatewayStatus {
        running: false,
        base_url: conn.base_url,
        models: vec![],
        error: Some("Gateway iniciou, mas não respondeu a tempo em /v1/models.".to_string()),
    })
}

#[tauri::command]
pub async fn stop_gateway(state: State<'_, AppState>) -> Result<GatewayStatus, String> {
    let _ = run_agx_cli(&["gateway", "stop"]).await?;
    get_gateway_status(state).await
}

#[tauri::command]
pub async fn get_agx_status() -> Result<AccountStatus, String> {
    let summary = run_agx_cli(&["status"]).await?;
    let logged_in = summary.contains("logged in");
    let email = summary.lines().find_map(|line| {
        let idx = line.find("email=")?;
        let rest = &line[idx + 6..];
        let end = rest.find(' ').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    });

    Ok(AccountStatus {
        logged_in,
        summary,
        email,
    })
}

#[tauri::command]
pub async fn cancel_chat_stream(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state.active_cancel.lock().await;
    if let Some((_, tx)) = guard.take() {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn send_chat_stream(
    state: State<'_, AppState>,
    model: String,
    messages: Vec<ChatMessageInput>,
    on_event: Channel<StreamEvent>,
) -> Result<(), String> {
    let gen_id = state.cancel_seq.fetch_add(1, Ordering::Relaxed);

    // Cancel any previous in-flight stream before starting a new one.
    {
        let mut guard = state.active_cancel.lock().await;
        if let Some((_, prev)) = guard.take() {
            let _ = prev.send(());
        }
    }

    let conn = load_gateway_connection().await?;
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut guard = state.active_cancel.lock().await;
        *guard = Some((gen_id, cancel_tx));
    }

    let payload = serde_json::json!({
        "model": model,
        "stream": true,
        "messages": messages.iter().map(|m| {
            serde_json::json!({ "role": m.role, "content": m.content })
        }).collect::<Vec<_>>()
    });

    let url = format!("{}/v1/chat/completions", conn.base_url);
    let resp = state
        .http
        .post(&url)
        .bearer_auth(&conn.api_key)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Erro ao conectar ao gateway: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_body = resp.text().await.unwrap_or_default();
        let msg = format!("Gateway retornou {status}: {err_body}");
        let _ = on_event.send(StreamEvent::Error {
            message: msg.clone(),
        });
        let mut guard = state.active_cancel.lock().await;
        if guard.as_ref().map(|(id, _)| *id) == Some(gen_id) {
            *guard = None;
        }
        return Err(msg);
    }

    let mut stream = resp.bytes_stream();
    // Buffer raw bytes to avoid splitting multibyte UTF-8 characters across TCP chunks.
    let mut byte_buf: Vec<u8> = Vec::new();
    let mut finished = false;

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = on_event.send(StreamEvent::Done);
                break;
            }
            next_chunk = stream.next() => {
                match next_chunk {
                    Some(Ok(bytes)) => {
                        byte_buf.extend_from_slice(&bytes);

                        while let Some(pos) = byte_buf.iter().position(|&b| b == b'\n') {
                            let raw_line: Vec<u8> = byte_buf.drain(..=pos).collect();
                            let line = String::from_utf8_lossy(&raw_line)
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();

                            if !line.starts_with("data:") {
                                continue;
                            }
                            let data = line[5..].trim();
                            if data == "[DONE]" {
                                let _ = on_event.send(StreamEvent::Done);
                                finished = true;
                                break;
                            }
                            if data.is_empty() {
                                continue;
                            }
                            if let Ok(json) = serde_json::from_str::<serde_json::Value>(data) {
                                if let Some(err) = json.get("error") {
                                    let msg = err
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("Erro desconhecido no stream")
                                        .to_string();
                                    let _ = on_event.send(StreamEvent::Error { message: msg });
                                    finished = true;
                                    break;
                                }
                                if let Some(delta) = json
                                    .get("choices")
                                    .and_then(|c| c.get(0))
                                    .and_then(|c| c.get("delta"))
                                {
                                    if let Some(thinking) = delta.get("reasoning_content").and_then(|v| v.as_str()) {
                                        if !thinking.is_empty() {
                                            let _ = on_event.send(StreamEvent::ThinkingDelta {
                                                text: thinking.to_string(),
                                            });
                                        }
                                    }
                                    if let Some(content) = delta.get("content").and_then(|v| v.as_str()) {
                                        if !content.is_empty() {
                                            let _ = on_event.send(StreamEvent::ContentDelta {
                                                text: content.to_string(),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        if finished {
                            break;
                        }
                    }
                    Some(Err(e)) => {
                        let _ = on_event.send(StreamEvent::Error {
                            message: format!("Erro de leitura no stream: {e}"),
                        });
                        break;
                    }
                    None => {
                        if !finished {
                            let _ = on_event.send(StreamEvent::Done);
                        }
                        break;
                    }
                }
            }
        }
    }

    let mut guard = state.active_cancel.lock().await;
    if guard.as_ref().map(|(id, _)| *id) == Some(gen_id) {
        *guard = None;
    }
    Ok(())
}
