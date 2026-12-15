use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Mutex};

use crate::agx_bridge::{agx_executable, AppState};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum McpTaskEvent {
    Started {
        task_id: String,
        conversation_id: String,
    },
    Progress {
        task_id: String,
        thoughts: Vec<String>,
        statuses: Vec<String>,
        preview: String,
    },
    NeedsApproval {
        task_id: String,
        conversation_id: String,
        prompts: Vec<Value>,
        message: String,
    },
    Completed {
        task_id: String,
        conversation_id: String,
        text: String,
        thoughts: Vec<String>,
    },
    Error {
        message: String,
    },
}

struct McpProcess {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    next_id: u64,
}

impl McpProcess {
    async fn spawn() -> Result<Self, String> {
        let (bin, mut args) = agx_executable();
        args.push("mcp-serve".to_string());

        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Falha ao iniciar agx mcp-serve: {e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Falha ao abrir stdin do agx mcp-serve".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Falha ao abrir stdout do agx mcp-serve".to_string())?;
        let stderr = child.stderr.take();

        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(32)));
        if let Some(err_pipe) = stderr {
            let tail_ref = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_pipe);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let trimmed = line.trim_end().to_string();
                    if !trimmed.is_empty() {
                        let mut guard = tail_ref.lock().await;
                        if guard.len() >= 30 {
                            guard.pop_front();
                        }
                        guard.push_back(trimmed);
                    }
                    line.clear();
                }
            });
        }

        let mut proc = Self {
            _child: child,
            stdin,
            stdout: BufReader::new(stdout),
            stderr_tail,
            next_id: 1,
        };

        let _ = proc
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "agx-desktop", "version": "0.1.0" }
                }),
            )
            .await?;

        proc.notify("notifications/initialized", json!({})).await?;
        Ok(proc)
    }

    async fn recent_stderr(&self) -> String {
        let guard = self.stderr_tail.lock().await;
        if guard.is_empty() {
            String::new()
        } else {
            format!(
                " | stderr: {}",
                guard.iter().cloned().collect::<Vec<_>>().join(" / ")
            )
        }
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let mut line = serde_json::to_string(&msg).map_err(|e| e.to_string())?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("Erro ao escrever notificação MCP: {e}"))?;
        self.stdin.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;

        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let mut line = serde_json::to_string(&msg).map_err(|e| e.to_string())?;
        line.push('\n');

        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("Erro ao enviar requisição MCP: {e}"))?;
        self.stdin.flush().await.map_err(|e| e.to_string())?;

        let mut resp_line = String::new();
        loop {
            resp_line.clear();
            let n = self
                .stdout
                .read_line(&mut resp_line)
                .await
                .map_err(|e| format!("Erro ao ler resposta MCP: {e}"))?;
            if n == 0 {
                let tail = self.recent_stderr().await;
                return Err(format!("agx mcp-serve encerrou a conexão (EOF){tail}"));
            }
            let trimmed = resp_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed: Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if parsed.get("id").and_then(|v| v.as_u64()) == Some(id) {
                if let Some(err) = parsed.get("error") {
                    return Err(format!("Erro MCP: {err}"));
                }
                return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> Result<Result<Value, String>, String> {
        // Outer Result = transport/IO error; Inner Result = MCP tool-level error.
        let result = self
            .request(
                "tools/call",
                json!({
                    "name": name,
                    "arguments": arguments
                }),
            )
            .await?;

        if result.get("isError").and_then(|v| v.as_bool()) == Some(true) {
            let err_text = result
                .get("content")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or("Erro na ferramenta MCP");
            return Ok(Err(err_text.to_string()));
        }

        if let Some(structured) = result.get("structuredContent") {
            if !structured.is_null() {
                return Ok(Ok(structured.clone()));
            }
        }

        if let Some(text) = result
            .get("content")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("text"))
            .and_then(|t| t.as_str())
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                return Ok(Ok(parsed));
            }
            return Ok(Ok(json!({ "display_text": text })));
        }

        Ok(Ok(result))
    }
}

pub struct McpManager {
    proc: Mutex<Option<McpProcess>>,
    cancel: Arc<Mutex<Option<(u64, oneshot::Sender<()>)>>>,
    cancel_seq: AtomicU64,
}

impl McpManager {
    pub fn new() -> Self {
        Self {
            proc: Mutex::new(None),
            cancel: Arc::new(Mutex::new(None)),
            cancel_seq: AtomicU64::new(1),
        }
    }

    async fn call(&self, tool: &str, args: Value, allow_transport_retry: bool) -> Result<Value, String> {
        let mut guard = self.proc.lock().await;
        if guard.is_none() {
            *guard = Some(McpProcess::spawn().await?);
        }

        match guard.as_mut().unwrap().call_tool(tool, args.clone()).await {
            Ok(inner) => inner,
            Err(transport_err) => {
                *guard = None;
                if !allow_transport_retry {
                    return Err(transport_err);
                }
                *guard = Some(McpProcess::spawn().await?);
                guard
                    .as_mut()
                    .unwrap()
                    .call_tool(tool, args)
                    .await
                    .and_then(|inner| inner)
            }
        }
    }
}

fn map_model_alias(model: &str) -> &str {
    let m = model.to_lowercase();
    if m.contains("carbon") {
        "carbon"
    } else if m.contains("neon") {
        "neon"
    } else if m.contains("hydrogen") {
        "hydrogen"
    } else {
        "auto"
    }
}

fn string_vec(val: Option<&Value>) -> Vec<String> {
    val.and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

async fn poll_until_settled(
    mcp: &McpManager,
    task_id: &str,
    mut cancel_rx: oneshot::Receiver<()>,
    on_event: &Channel<McpTaskEvent>,
) -> Result<(), String> {
    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = mcp.call("agx_task_cancel", json!({ "task_id": task_id }), false).await;
                let _ = on_event.send(McpTaskEvent::Error {
                    message: "Tarefa MCP cancelada pelo usuário.".to_string(),
                });
                return Ok(());
            }
            res = mcp.call("agx_task_status", json!({ "task_id": task_id, "wait_seconds": 15 }), true) => {
                let view = res?;
                let status = view.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let conv_id = view.get("conversation_id").and_then(|v| v.as_str()).unwrap_or("").to_string();

                match status {
                    "running" => {
                        let thoughts = string_vec(view.get("live_thoughts"));
                        let statuses = string_vec(view.get("live_statuses"));
                        let preview = view.get("live_text_preview").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let _ = on_event.send(McpTaskEvent::Progress {
                            task_id: task_id.to_string(),
                            thoughts,
                            statuses,
                            preview,
                        });
                    }
                    "needs_approval" | "needs_input" => {
                        let prompts = view
                            .get("interactive_prompts")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let msg = view
                            .get("next_action")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Aguardando confirmação do usuário.")
                            .to_string();
                        let _ = on_event.send(McpTaskEvent::NeedsApproval {
                            task_id: task_id.to_string(),
                            conversation_id: conv_id,
                            prompts,
                            message: msg,
                        });
                        return Ok(());
                    }
                    "completed" => {
                        let text = view.get("display_text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let thoughts = string_vec(view.get("thoughts"));
                        let _ = on_event.send(McpTaskEvent::Completed {
                            task_id: task_id.to_string(),
                            conversation_id: conv_id,
                            text,
                            thoughts,
                        });
                        return Ok(());
                    }
                    "failed" | "cancelled" => {
                        let errs = string_vec(view.get("errors"));
                        let fallback = view.get("display_text").and_then(|v| v.as_str()).unwrap_or("Tarefa falhou.");
                        let msg = if errs.is_empty() { fallback.to_string() } else { errs.join("\n") };
                        let _ = on_event.send(McpTaskEvent::Error { message: msg });
                        return Ok(());
                    }
                    other => {
                        let _ = on_event.send(McpTaskEvent::Error {
                            message: format!("Status MCP inesperado: {other}"),
                        });
                        return Ok(());
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub async fn mcp_run_task(
    state: State<'_, AppState>,
    model: String,
    conversation_id: Option<String>,
    prompt: String,
    on_event: Channel<McpTaskEvent>,
) -> Result<(), String> {
    let gen_id = state.mcp.cancel_seq.fetch_add(1, Ordering::Relaxed);
    {
        let mut guard = state.mcp.cancel.lock().await;
        if let Some((_, prev)) = guard.take() {
            let _ = prev.send(());
        }
    }

    let (cancel_tx, cancel_rx) = oneshot::channel();
    {
        let mut guard = state.mcp.cancel.lock().await;
        *guard = Some((gen_id, cancel_tx));
    }

    let mut args = json!({
        "prompt": prompt,
        "model": map_model_alias(&model),
        "wait_seconds": 2
    });
    if let Some(cid) = conversation_id {
        if !cid.trim().is_empty() {
            args["conversation"] = Value::String(cid);
        }
    }

    let start_res = state.mcp.call("agx_task_start", args, false).await?;
    let task_id = start_res
        .get("task_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "agx_task_start não retornou task_id".to_string())?
        .to_string();
    let conv_id = start_res
        .get("conversation_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let _ = on_event.send(McpTaskEvent::Started {
        task_id: task_id.clone(),
        conversation_id: conv_id,
    });

    let res = poll_until_settled(&state.mcp, &task_id, cancel_rx, &on_event).await;
    let mut guard = state.mcp.cancel.lock().await;
    if guard.as_ref().map(|(id, _)| *id) == Some(gen_id) {
        *guard = None;
    }
    res
}

#[tauri::command]
pub async fn mcp_reply_approval(
    state: State<'_, AppState>,
    task_id: String,
    action_choice: Option<String>,
    user_confirmed: bool,
    on_event: Channel<McpTaskEvent>,
) -> Result<(), String> {
    let gen_id = state.mcp.cancel_seq.fetch_add(1, Ordering::Relaxed);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    {
        let mut guard = state.mcp.cancel.lock().await;
        if let Some((_, prev)) = guard.take() {
            let _ = prev.send(());
        }
        *guard = Some((gen_id, cancel_tx));
    }

    let mut args = json!({
        "task_id": task_id,
        "user_confirmed": user_confirmed,
        "wait_seconds": 2
    });
    if let Some(choice) = action_choice {
        args["action_choice"] = Value::String(choice);
    }

    state.mcp.call("agx_task_reply", args, false).await?;
    let res = poll_until_settled(&state.mcp, &task_id, cancel_rx, &on_event).await;
    let mut guard = state.mcp.cancel.lock().await;
    if guard.as_ref().map(|(id, _)| *id) == Some(gen_id) {
        *guard = None;
    }
    res
}

#[tauri::command]
pub async fn mcp_cancel_task(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state.mcp.cancel.lock().await;
    if let Some((_, tx)) = guard.take() {
        let _ = tx.send(());
    }
    Ok(())
}
