//! Antigravity sessions for the chat view, driven through `agy acp` (Agent
//! Client Protocol: JSON-RPC 2.0, one JSON message per line on stdio). One
//! process per tab. What it reports becomes the same chat entries and hook
//! events the other agents produce, so tab state, the permission queue and
//! notifications work unchanged.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::chat::{agent_hook, emit_entries, ChatEntry, StartInfo};
use crate::hooks::{now_ms, raise_permission, PORT, TOKEN_HEADER};
use crate::permissions::Decision;
use crate::sessions::truncate;

const PROVIDER: &str = "antigravity";
/// How long a request may take before it counts as failed. A prompt is not a
/// request in this sense: its answer comes when the turn ends.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Loading a long conversation replays all of it first.
const LOAD_TIMEOUT: Duration = Duration::from_secs(180);
/// An approval waits in the queue this long; the chat has no terminal to fall
/// back to, so it is long.
const APPROVAL_WAIT: Duration = Duration::from_secs(3600);
const STEP_TEXT: usize = 400;

#[derive(Default)]
pub struct AntigravitySessions(Mutex<HashMap<String, Arc<Session>>>);

/// The message being written by one side, while its chunks arrive.
struct Streaming {
    kind: &'static str,
    id: String,
    text: String,
}

struct Session {
    tab_id: String,
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
    session_id: Mutex<Option<String>>,
    model: Mutex<String>,
    /// A turn is running: a prompt was sent and its answer has not come.
    running: AtomicBool,
    /// While a saved conversation is replayed, nothing is reported as live.
    replaying: AtomicBool,
    /// Steps started and not finished, closed by hand when a turn is cut short.
    open_steps: Mutex<HashSet<String>>,
    streaming: Mutex<Option<Streaming>>,
    /// Gives each message of the session its own id.
    message_seq: AtomicU64,
}

impl Session {
    fn write(&self, msg: &Value) -> Result<(), String> {
        let mut stdin = self.stdin.lock().unwrap();
        writeln!(stdin, "{msg}")
            .and_then(|_| stdin.flush())
            .map_err(|e| e.to_string())
    }

    fn send_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Receiver<Result<Value, String>>, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        Ok(rx)
    }

    fn request_for(&self, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
        self.send_request(method, params)?
            .recv_timeout(wait)
            .map_err(|_| format!("o Antigravity não respondeu a {method}"))?
    }

    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.request_for(method, params, REQUEST_TIMEOUT)
    }

    fn session(&self) -> Result<String, String> {
        self.session_id
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "sessão do Antigravity sem conversa".into())
    }

    fn live(&self) -> bool {
        !self.replaying.load(Ordering::SeqCst)
    }

    /// Ends the message being streamed, so the next chunk starts a new one.
    fn close_message(&self) {
        *self.streaming.lock().unwrap() = None;
    }

    /// Adds a chunk to the current message of `kind`, starting one if needed,
    /// and returns the message so far.
    fn chunk(&self, kind: &'static str, text: &str) -> ChatEntry {
        let mut streaming = self.streaming.lock().unwrap();
        if streaming.as_ref().is_none_or(|s| s.kind != kind) {
            let n = self.message_seq.fetch_add(1, Ordering::SeqCst);
            *streaming = Some(Streaming {
                kind,
                id: format!("m{n}"),
                text: String::new(),
            });
        }
        let s = streaming.as_mut().unwrap();
        s.text.push_str(text);
        entry(kind, &s.id, s.text.clone())
    }
}

fn entry(kind: &'static str, id: &str, text: String) -> ChatEntry {
    ChatEntry {
        kind,
        id: id.to_string(),
        text,
        tool: None,
        error: false,
    }
}

fn hook(app: &AppHandle, tab_id: &str, name: &str, extra: Value) {
    agent_hook(app, tab_id, PROVIDER, name, extra);
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

/// The text of a content block, or a mark for one that is not text.
fn content_text(content: &Value) -> String {
    match str_of(content, "type") {
        "text" => str_of(content, "text").to_string(),
        "image" => "[imagem]".into(),
        "resource" | "resource_link" => format!("[{}]", str_of(content, "uri")),
        _ => String::new(),
    }
}

/// Arguments of a tool call, wherever this version puts them.
fn tool_args(update: &Value) -> Value {
    update
        .get("rawInput")
        .or_else(|| update.get("args"))
        .cloned()
        .unwrap_or_default()
}

/// A tool call as a chat step: the label shown, the tool name Claude would
/// use for the same thing, and its input in Claude's shape.
fn step_of(update: &Value) -> (ChatEntry, &'static str, Value) {
    let id = str_of(update, "toolCallId");
    let args = tool_args(update);
    let title = str_of(update, "title");
    let path = update
        .pointer("/locations/0/path")
        .and_then(|p| p.as_str())
        .unwrap_or("");
    let (tool, label, text, input) = match str_of(update, "kind") {
        "execute" => {
            let cmd = args
                .get("CommandLine")
                .and_then(|c| c.as_str())
                .unwrap_or(title);
            (
                "Bash",
                "Comando",
                cmd.to_string(),
                json!({ "command": cmd }),
            )
        }
        "edit" | "delete" | "move" => (
            "Edit",
            "Edição",
            if path.is_empty() { title } else { path }.to_string(),
            json!({ "file_path": path }),
        ),
        "read" => (
            "Read",
            "Leitura",
            if path.is_empty() { title } else { path }.to_string(),
            json!({ "file_path": path }),
        ),
        "search" => ("Grep", "Busca", title.to_string(), args.clone()),
        "fetch" => ("WebFetch", "Web", title.to_string(), args.clone()),
        _ => {
            let name = str_of(update, "name");
            let shown = if title.is_empty() { name } else { title };
            ("mcp", "Ferramenta", shown.to_string(), args.clone())
        }
    };
    let step = ChatEntry {
        tool: Some(label.to_string()),
        ..entry("step", id, truncate(&text, STEP_TEXT))
    };
    (step, tool, input)
}

/// The output of a finished tool call, for the result under its step.
fn result_of(update: &Value) -> ChatEntry {
    let id = str_of(update, "toolCallId");
    let failed = str_of(update, "status") == "failed";
    let raw = update.get("rawOutput").cloned().unwrap_or_default();
    let code = raw.get("exit_code").and_then(|c| c.as_i64());
    let text = match &raw {
        Value::String(s) => s.clone(),
        Value::Object(o) => o
            .get("output")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| raw.to_string()),
        _ => update
            .get("content")
            .and_then(|c| c.as_array())
            .map(|parts| {
                parts
                    .iter()
                    .filter_map(|p| p.get("content"))
                    .map(content_text)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
    };
    ChatEntry {
        error: failed || code.is_some_and(|c| c != 0),
        ..entry("result", id, truncate(text.trim(), STEP_TEXT))
    }
}

fn on_update(app: &AppHandle, s: &Session, update: &Value) {
    let tab = s.tab_id.as_str();
    match str_of(update, "sessionUpdate") {
        "user_message_chunk" => {
            let text = update.get("content").map(content_text).unwrap_or_default();
            if !text.is_empty() {
                emit_entries(app, tab, vec![s.chunk("user", &text)]);
            }
        }
        "agent_message_chunk" => {
            let text = update.get("content").map(content_text).unwrap_or_default();
            if !text.is_empty() {
                emit_entries(app, tab, vec![s.chunk("text", &text)]);
            }
        }
        "tool_call" => {
            s.close_message();
            // A saved conversation replays its tool calls without their
            // results; like the other agents, its history keeps only messages.
            if !s.live() {
                return;
            }
            let (step, tool, input) = step_of(update);
            emit_entries(app, tab, vec![step.clone()]);
            if s.live() {
                s.open_steps.lock().unwrap().insert(step.id);
                hook(
                    app,
                    tab,
                    "PreToolUse",
                    json!({ "tool_name": tool, "tool_input": input }),
                );
            }
        }
        "tool_call_update" => match str_of(update, "status") {
            "completed" | "failed" => {
                let result = result_of(update);
                let was_open = s.open_steps.lock().unwrap().remove(&result.id);
                emit_entries(app, tab, vec![result]);
                if was_open {
                    hook(app, tab, "PostToolUse", json!({}));
                }
            }
            _ => {}
        },
        _ => {}
    }
}

/// The option of a permission request that allows or rejects this once.
fn option_id(options: &Value, allow: bool) -> Option<String> {
    let want = if allow { "allow_once" } else { "reject_once" };
    let list = options.as_array()?;
    list.iter()
        .find(|o| str_of(o, "kind") == want)
        .or_else(|| {
            list.iter()
                .find(|o| str_of(o, "kind").starts_with(if allow { "allow" } else { "reject" }))
        })
        .map(|o| str_of(o, "optionId").to_string())
}

/// A permission the agent asks of the client, answered from the queue.
fn on_permission(app: &AppHandle, s: &Session, id: Value, params: &Value) {
    let tab = s.tab_id.clone();
    let call = params.get("toolCall").cloned().unwrap_or_default();
    let (_, tool, mut input) = step_of(&call);
    // An MCP tool is named the way Claude names them, so its rules match.
    let tool = if tool == "mcp" {
        format!("mcp__{}", str_of(&call, "name"))
    } else {
        tool.to_string()
    };
    if let Some(obj) = input.as_object_mut() {
        obj.entry("description")
            .or_insert_with(|| json!(str_of(&call, "title")));
    }
    let payload = json!({ "tool_name": tool, "tool_input": input });
    hook(app, &tab, "PermissionRequest", json!({ "tool_name": tool }));
    let answer = raise_permission(app, Some(tab.clone()), payload, now_ms(), APPROVAL_WAIT);
    let allowed = matches!(answer, Some((Decision::Allow, _)));
    let options = params.get("options").cloned().unwrap_or_default();
    let outcome = match option_id(&options, allowed) {
        Some(option) => json!({ "outcome": "selected", "optionId": option }),
        None => json!({ "outcome": "cancelled" }),
    };
    let _ = s.write(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }));
    hook(app, &tab, "PreToolUse", json!({ "tool_name": tool }));
}

fn error_message(err: &Value) -> String {
    let msg = str_of(err, "message");
    match err.get("data").and_then(|d| {
        d.as_str().map(str::to_string).or_else(|| {
            d.get("details")
                .and_then(|x| x.as_str())
                .map(str::to_string)
        })
    }) {
        Some(detail) if !detail.is_empty() && detail != msg => format!("{msg}: {detail}"),
        _ => msg.to_string(),
    }
}

fn read_loop(app: AppHandle, s: Arc<Session>, stdout: std::process::ChildStdout) {
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let method = msg.get("method").and_then(|m| m.as_str());
        let params = msg.get("params").cloned().unwrap_or_default();
        match (method, msg.get("id")) {
            (Some("session/request_permission"), Some(id)) => {
                let (app, s, id) = (app.clone(), s.clone(), id.clone());
                // Approvals block until someone decides; the reader keeps going.
                std::thread::spawn(move || on_permission(&app, &s, id, &params));
            }
            // Files and terminals stay with the agent: the client does not offer them.
            (Some(_), Some(id)) => {
                let _ = s.write(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "não suportado pelo Shellhive" } }));
            }
            (Some("session/update"), None) => {
                if let Some(update) = params.get("update") {
                    on_update(&app, &s, update);
                }
            }
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { continue };
                if let Some(tx) = s.pending.lock().unwrap().remove(&id) {
                    let result = match msg.get("error") {
                        Some(err) => Err(error_message(err)),
                        None => Ok(msg.get("result").cloned().unwrap_or_default()),
                    };
                    let _ = tx.send(result);
                }
            }
            _ => {}
        }
    }
    // The process ended: the tab's Antigravity session is over.
    if let Some(sessions) = app.try_state::<AntigravitySessions>() {
        let mut map = sessions.0.lock().unwrap();
        if map.get(&s.tab_id).is_some_and(|cur| Arc::ptr_eq(cur, &s)) {
            map.remove(&s.tab_id);
        }
    }
    hook(&app, &s.tab_id, "SessionEnd", json!({}));
}

fn session(state: &AntigravitySessions, tab_id: &str) -> Result<Arc<Session>, String> {
    state
        .0
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| "o Antigravity não está rodando nesta aba".into())
}

/// The models a session offers, and the one in use.
fn models_of(reply: &Value) -> (Vec<String>, Option<String>) {
    let models = reply.get("models").cloned().unwrap_or_default();
    let names = models
        .get("availableModels")
        .and_then(|m| m.as_array())
        .map(|list| {
            list.iter()
                .map(|m| str_of(m, "modelId").to_string())
                .filter(|m| !m.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let current = Some(str_of(&models, "currentModelId").to_string()).filter(|m| !m.is_empty());
    (names, current)
}

/// Starts the tab's Antigravity: a new conversation, or the saved one
/// `session_id` loaded. Uses `model` when given and offered.
#[tauri::command]
pub async fn antigravity_start(
    app: AppHandle,
    tab_id: String,
    cwd: String,
    session_id: Option<String>,
    model: Option<String>,
) -> Result<StartInfo, String> {
    tauri::async_runtime::spawn_blocking(move || start(&app, tab_id, cwd, session_id, model))
        .await
        .map_err(|e| e.to_string())?
}

fn start(
    app: &AppHandle,
    tab_id: String,
    cwd: String,
    saved: Option<String>,
    model: Option<String>,
) -> Result<StartInfo, String> {
    let state = app.state::<AntigravitySessions>();
    if let Some(old) = state.0.lock().unwrap().remove(&tab_id) {
        crate::process::kill_tree(&mut old.child.lock().unwrap());
    }
    // With the user's shell PATH: an app opened from the Dock misses Homebrew.
    let mut child = crate::connections::tool("agy")
        .arg("acp")
        .current_dir(&cwd)
        // Its hooks must not reach a tab: the app reports this session itself.
        .env_remove("SHELLHIVE_TAB_ID")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("não foi possível abrir o Antigravity: {e}"))?;
    let stdin = child.stdin.take().ok_or("sem stdin")?;
    let stdout = child.stdout.take().ok_or("sem stdout")?;
    let s = Arc::new(Session {
        tab_id: tab_id.clone(),
        stdin: Mutex::new(stdin),
        child: Mutex::new(child),
        next_id: AtomicU64::new(1),
        pending: Mutex::default(),
        session_id: Mutex::default(),
        model: Mutex::default(),
        running: AtomicBool::new(false),
        replaying: AtomicBool::new(false),
        open_steps: Mutex::default(),
        streaming: Mutex::default(),
        message_seq: AtomicU64::new(0),
    });
    state.0.lock().unwrap().insert(tab_id.clone(), s.clone());
    {
        let (app, s) = (app.clone(), s.clone());
        std::thread::spawn(move || read_loop(app, s, stdout));
    }

    let fail = |e: String| {
        crate::process::kill_tree(&mut s.child.lock().unwrap());
        e
    };
    s.request(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
            "clientInfo": { "name": "shellhive", "title": "Shellhive", "version": env!("CARGO_PKG_VERSION") },
        }),
    )
    .map_err(fail)?;

    let mcp = json!([{
        "type": "http",
        "name": "shellhive",
        "url": format!("http://127.0.0.1:{PORT}/mcp"),
        "headers": [
            { "name": "X-Tab-Id", "value": tab_id },
            { "name": TOKEN_HEADER, "value": crate::hooks::token() },
        ],
    }]);
    let new = |s: &Session| s.request("session/new", json!({ "cwd": cwd, "mcpServers": mcp }));
    let (id, reply) = match &saved {
        Some(id) => {
            s.replaying.store(true, Ordering::SeqCst);
            let loaded = s.request_for(
                "session/load",
                json!({ "sessionId": id, "cwd": cwd, "mcpServers": mcp }),
                LOAD_TIMEOUT,
            );
            s.replaying.store(false, Ordering::SeqCst);
            s.close_message();
            match loaded {
                Ok(reply) => (id.clone(), reply),
                // A conversation that is gone, or never got a message, has
                // nothing to load; the tab starts a new one.
                Err(_) => {
                    let reply = new(&s).map_err(fail)?;
                    (str_of(&reply, "sessionId").to_string(), reply)
                }
            }
        }
        None => {
            let reply = new(&s).map_err(fail)?;
            (str_of(&reply, "sessionId").to_string(), reply)
        }
    };
    if id.is_empty() {
        return Err(fail("o Antigravity não devolveu a conversa".into()));
    }
    *s.session_id.lock().unwrap() = Some(id.clone());
    let (names, current) = models_of(&reply);
    let mut using = current.unwrap_or_default();
    if let Some(wanted) = model.filter(|m| names.contains(m) && *m != using) {
        if s.request(
            "session/set_model",
            json!({ "sessionId": id, "modelId": wanted }),
        )
        .is_ok()
        {
            using = wanted;
        }
    }
    *s.model.lock().unwrap() = using.clone();
    hook(app, &tab_id, "SessionStart", json!({ "session_id": id }));
    Ok(StartInfo {
        session_id: id,
        model: using,
        models: names,
    })
}

/// Sends a message as a new turn. The turn's end comes as the answer to the
/// prompt, read on its own thread.
#[tauri::command]
pub async fn antigravity_send(
    app: AppHandle,
    tab_id: String,
    text: String,
    model: Option<String>,
    images: Option<Vec<String>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let s = session(&app.state::<AntigravitySessions>(), &tab_id)?;
        let id = s.session()?;
        if s.running.load(Ordering::SeqCst) {
            return Err(
                "O Antigravity ainda está respondendo. Espere o fim do turno ou interrompa.".into(),
            );
        }
        if let Some(m) = model.filter(|m| *m != *s.model.lock().unwrap()) {
            s.request(
                "session/set_model",
                json!({ "sessionId": id, "modelId": m }),
            )?;
            *s.model.lock().unwrap() = m;
        }
        let mut prompt = vec![json!({ "type": "text", "text": text })];
        for path in images.unwrap_or_default() {
            prompt.push(image_block(&path)?);
        }
        s.close_message();
        let n = s.message_seq.fetch_add(1, Ordering::SeqCst);
        emit_entries(
            &app,
            &tab_id,
            vec![entry("user", &format!("m{n}"), text.clone())],
        );
        hook(&app, &tab_id, "UserPromptSubmit", json!({ "prompt": text }));
        s.running.store(true, Ordering::SeqCst);
        let rx = match s.send_request(
            "session/prompt",
            json!({ "sessionId": id, "prompt": prompt }),
        ) {
            Ok(rx) => rx,
            Err(e) => {
                s.running.store(false, Ordering::SeqCst);
                return Err(e);
            }
        };
        std::thread::spawn(move || {
            let answer = rx
                .recv()
                .unwrap_or_else(|_| Err("o Antigravity fechou".into()));
            s.running.store(false, Ordering::SeqCst);
            s.close_message();
            // A turn cut short leaves its running steps without an end.
            let open: Vec<String> = s.open_steps.lock().unwrap().drain().collect();
            let mut entries: Vec<ChatEntry> = open
                .iter()
                .map(|id| ChatEntry {
                    error: true,
                    ..entry("result", id, "interrompido".into())
                })
                .collect();
            match answer {
                Err(e) => {
                    let n = s.message_seq.fetch_add(1, Ordering::SeqCst);
                    entries.push(entry("error", &format!("m{n}"), e));
                }
                Ok(reply) if str_of(&reply, "stopReason") == "refusal" => {
                    let n = s.message_seq.fetch_add(1, Ordering::SeqCst);
                    entries.push(entry(
                        "error",
                        &format!("m{n}"),
                        "O modelo se recusou a responder.".into(),
                    ));
                }
                Ok(_) => {}
            }
            emit_entries(&app, &s.tab_id, entries);
            hook(&app, &s.tab_id, "Stop", json!({}));
        });
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// An image file as a prompt block.
fn image_block(path: &str) -> Result<Value, String> {
    use base64::Engine;
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let lower = path.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/jpeg"
    };
    Ok(json!({
        "type": "image",
        "mimeType": mime,
        "data": base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

#[tauri::command]
pub async fn antigravity_interrupt(app: AppHandle, tab_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let s = session(&app.state::<AntigravitySessions>(), &tab_id)?;
        if !s.running.load(Ordering::SeqCst) {
            return Ok(());
        }
        s.write(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": s.session()? } }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ends the tab's Antigravity process. The conversation stays saved and can
/// be loaded again.
#[tauri::command]
pub fn antigravity_stop(state: tauri::State<AntigravitySessions>, tab_id: String) {
    if let Some(s) = state.0.lock().unwrap().remove(&tab_id) {
        crate::process::kill_tree(&mut s.child.lock().unwrap());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_becomes_a_bash_step_and_its_exit_code_an_error() {
        let call = json!({"sessionUpdate":"tool_call","toolCallId":"c1","name":"run_command","kind":"execute","title":"echo oi","rawInput":{"CommandLine":"echo oi"},"status":"in_progress"});
        let (step, tool, input) = step_of(&call);
        assert_eq!(
            (step.kind, step.id.as_str(), step.text.as_str(), tool),
            ("step", "c1", "echo oi", "Bash")
        );
        assert_eq!(input["command"], "echo oi");
        let done = json!({"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed","rawOutput":{"output":"boom","exit_code":2}});
        let r = result_of(&done);
        assert!(r.error && r.text == "boom");
    }

    #[test]
    fn a_read_shows_its_path_and_text_output() {
        let call = json!({"toolCallId":"c2","kind":"read","title":"File a.txt","locations":[{"path":"/w/a.txt"}],"rawInput":{"Path":"/w/a.txt"}});
        let (step, tool, input) = step_of(&call);
        assert_eq!((step.text.as_str(), tool), ("/w/a.txt", "Read"));
        assert_eq!(input["file_path"], "/w/a.txt");
        let done = json!({"toolCallId":"c2","status":"completed","rawOutput":"1: hello"});
        assert_eq!(result_of(&done).text, "1: hello");
    }

    #[test]
    fn permission_picks_the_one_time_options() {
        let opts = json!([{"optionId":"allow","kind":"allow_once"},{"optionId":"always","kind":"allow_always"},{"optionId":"deny","kind":"reject_once"}]);
        assert_eq!(option_id(&opts, true).as_deref(), Some("allow"));
        assert_eq!(option_id(&opts, false).as_deref(), Some("deny"));
        assert_eq!(option_id(&json!([]), true), None);
    }

    #[test]
    fn reads_the_offered_models() {
        let reply = json!({"models":{"availableModels":[{"modelId":"g-high"},{"modelId":"g-low"}],"currentModelId":"g-high"}});
        assert_eq!(
            models_of(&reply),
            (
                vec!["g-high".to_string(), "g-low".to_string()],
                Some("g-high".to_string())
            )
        );
    }
}
