//! Gemini (API key) and "Sign in with ChatGPT" (the Codex CLI's OAuth flow).

use crate::store::Store;
use crate::tree::Scan;
use crate::util::{home, join, now_ms, random_bytes};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

pub const SYSTEM_PROMPT: &str = include_str!("prompts/assistant.txt");
const GEMINI_DEFAULT: &str = "gemini-flash-latest";
const CHATGPT_DEFAULT: &str = "gpt-6.2-sol";

const ISSUER: &str = "https://auth.openai.com";
const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const PORT: u16 = 1455;
const RESPONSES_URL: &str = "https://chatgpt.com/backend-api/codex/responses";
// Models newer than the advertised client version are hidden, so use a high one.
const MODELS_URL: &str = "https://chatgpt.com/backend-api/codex/models?client_version=99.0.0";

fn agent(timeout: u64) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(timeout)).build()
}

/// (status, message) from a failed request.
fn failure(e: ureq::Error) -> (u16, String) {
    match e {
        ureq::Error::Status(code, res) => {
            let text = res.into_string().unwrap_or_default();
            let j: Value = serde_json::from_str(&text).unwrap_or_default();
            let msg = ["/error_description", "/detail", "/error/message", "/message", "/error"]
                .iter()
                .find_map(|p| j.pointer(p).and_then(Value::as_str).map(String::from))
                .unwrap_or_else(|| if text.is_empty() { format!("HTTP {code}") } else { text.chars().take(300).collect() });
            (code, msg)
        }
        // Never echo the transport error's URL: it may carry the API key.
        ureq::Error::Transport(t) => (0, t.kind().to_string()),
    }
}

pub fn gemini(api_key: &str, model: &str, system: &str, messages: &[(String, String)]) -> Result<String, String> {
    if api_key.is_empty() {
        return Err("No Gemini API key configured. Add one in Settings.".into());
    }
    let contents: Vec<Value> = messages
        .iter()
        .map(|(role, text)| json!({ "role": if role == "assistant" { "model" } else { "user" }, "parts": [{ "text": text }] }))
        .collect();
    let mut payload = json!({ "contents": contents, "generationConfig": { "temperature": 0.6, "maxOutputTokens": 2048 } });
    if !system.is_empty() {
        payload["systemInstruction"] = json!({ "parts": [{ "text": system }] });
    }
    let model: String = model.chars().filter(|c| c.is_ascii_alphanumeric() || "-._".contains(*c)).collect();
    let url = format!("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent");
    let res: Value = agent(60)
        .post(&url)
        .set("x-goog-api-key", api_key)
        .send_json(payload)
        .map_err(|e| match failure(e) {
            (0, m) => format!("Network error contacting Gemini: {m}"),
            (_, m) => format!("Gemini error: {m}"),
        })?
        .into_json()
        .map_err(|_| "Gemini returned an unreadable response.".to_string())?;
    let text: Vec<&str> = res["candidates"][0]["content"]["parts"].as_array().into_iter().flatten().filter_map(|p| p["text"].as_str()).collect();
    if text.is_empty() {
        return Err(match res["candidates"][0]["finishReason"].as_str() {
            Some(r) => format!("Gemini stopped ({r}) without producing text."),
            None => "Gemini returned no content.".into(),
        });
    }
    Ok(text.join("\n").trim().to_string())
}

fn fmt_size(n: u64) -> String {
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < 4 {
        v /= 1024.0;
        i += 1;
    }
    format!("{v:.1} {}", ["B", "KB", "MB", "GB", "TB"][i])
}

/// Aggregate stats and the names of the largest items. Never file contents.
pub fn scan_summary(scan: Option<&Scan>) -> String {
    let Some(s) = scan else { return "No scan has been performed yet.".into() };
    let mut cats: Vec<_> = s.stats.by_category.iter().collect();
    cats.sort_by(|a, b| b.1.size.cmp(&a.1.size));
    let list = |v: Vec<String>| if v.is_empty() { "  (none)".into() } else { v.join("\n") };
    let folders = s.root.children.iter().filter(|c| c.dir).take(12).map(|c| format!("  - {}  {}", fmt_size(c.size), c.name)).collect();
    let largest = s.stats.largest.iter().take(15).map(|f| format!("  - {}  {}", fmt_size(f.size), f.path)).collect();
    let mut out = vec![
        format!("Scanned root: {}", join(&s.root_path, "")),
        format!("Total: {} files, {} folders, {}", s.stats.files, s.stats.dirs, fmt_size(s.stats.total_size)),
    ];
    if s.stats.errors > 0 {
        out.push(format!("Skipped {} items (permission or access errors).", s.stats.errors));
    }
    out.extend([String::new(), "By category:".into()]);
    out.push(list(cats.iter().map(|(k, v)| format!("  - {k}: {} files, {}", v.count, fmt_size(v.size))).collect()));
    out.extend([String::new(), "Top-level folders by size:".into(), list(folders), String::new(), "Largest files:".into(), list(largest)]);
    out.join("\n")
}

// ---- ChatGPT sign-in ---------------------------------------------------------

fn claims(token: &str) -> Value {
    token
        .split('.')
        .nth(1)
        .and_then(|p| B64.decode(p.trim_end_matches('=')).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}

fn to_record(tokens: &Value, prev: &Value) -> Value {
    let pick = |k: &str| {
        tokens[k].as_str().filter(|s| !s.is_empty()).or_else(|| prev[k].as_str()).unwrap_or("").to_string()
    };
    let (id_token, access, refresh, account) = (pick("id_token"), pick("access_token"), pick("refresh_token"), pick("account_id"));
    let idc = claims(&id_token);
    let acc = claims(&access);
    let auth_of = |c: &Value| c.get("https://api.openai.com/auth").cloned();
    let auth = auth_of(&idc).or_else(|| auth_of(&acc)).unwrap_or_default();
    let account_id = if account.is_empty() { auth["chatgpt_account_id"].clone() } else { json!(account) };
    let email = idc["email"].as_str().or_else(|| acc["https://api.openai.com/profile"]["email"].as_str());
    let expires = acc["exp"].as_u64().map_or_else(|| now_ms() + 50 * 60 * 1000, |e| e * 1000);
    json!({ "id_token": id_token, "access_token": access, "refresh_token": refresh, "account_id": account_id,
            "email": email, "plan": auth["chatgpt_plan_type"], "expiresAt": expires })
}

fn token_request(params: &[(&str, &str)]) -> Result<Value, String> {
    agent(60)
        .post(&format!("{ISSUER}/oauth/token"))
        .set("Accept", "application/json")
        .send_form(params)
        .map_err(|e| format!("ChatGPT sign-in failed: {}", failure(e).1))?
        .into_json()
        .map_err(|_| "ChatGPT sign-in failed: unreadable response".into())
}

/// Bumped to cancel (or replace) a sign-in that is waiting.
static LOGIN: AtomicU64 = AtomicU64::new(0);

pub fn cancel_login() {
    LOGIN.fetch_add(1, Relaxed);
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn respond(mut stream: impl Write, status: &str, title: &str, msg: &str) {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{title}</title><body style=\"background:#050813;color:#e7edfb;font-family:Segoe UI,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"text-align:center\"><div style=\"font-size:42px\">🌙</div><h2 style=\"margin:8px 0\">{title}</h2><p style=\"color:#9fb0d8\">{msg}</p></div></body>"
    );
    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

/// Browser sign-in: PKCE plus a one-shot callback server on localhost.
pub fn login() -> Result<Value, String> {
    let ticket = LOGIN.fetch_add(1, Relaxed) + 1;
    let verifier = B64.encode(random_bytes::<48>());
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    let state = B64.encode(random_bytes::<24>());
    let redirect = format!("http://localhost:{PORT}/auth/callback");
    let query: Vec<String> = [
        ("response_type", "code"), ("client_id", CLIENT_ID), ("redirect_uri", &redirect),
        ("scope", "openid profile email offline_access"), ("code_challenge", &challenge),
        ("code_challenge_method", "S256"), ("id_token_add_organizations", "true"),
        ("codex_cli_simplified_flow", "true"), ("state", &state), ("originator", "codex_cli_rs"),
    ]
    .iter()
    .map(|(k, v)| format!("{k}={}", encode(v)))
    .collect();

    // A cancelled earlier attempt may take a moment to release the port.
    let mut bound = TcpListener::bind(("127.0.0.1", PORT));
    for _ in 0..10 {
        if bound.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
        bound = TcpListener::bind(("127.0.0.1", PORT));
    }
    let server = bound.map_err(|_| format!("Port {PORT} is busy (is the Codex CLI signing in?). Close it and try again."))?;
    server.set_nonblocking(true).map_err(|e| e.to_string())?;
    open::that_detached(format!("{ISSUER}/oauth/authorize?{}", query.join("&"))).map_err(|e| e.to_string())?;

    let started = Instant::now();
    loop {
        if LOGIN.load(Relaxed) != ticket {
            return Err("Sign-in cancelled.".into());
        }
        if started.elapsed() > Duration::from_secs(300) {
            return Err("Sign-in timed out.".into());
        }
        let Ok((mut stream, _)) = server.accept() else {
            std::thread::sleep(Duration::from_millis(150));
            continue;
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut line = String::new();
        if BufReader::new(&mut stream).read_line(&mut line).is_err() {
            continue;
        }
        let target = line.split_whitespace().nth(1).unwrap_or("");
        let Some(q) = target.strip_prefix("/auth/callback?") else {
            respond(&mut stream, "404 Not Found", "Not found", "");
            continue;
        };
        // The code and state are URL-safe already apart from percent escapes.
        let param = |name: &str| q.split('&').find_map(|p| p.split_once('=').filter(|(k, _)| *k == name).map(|(_, v)| decode(v)));
        let (code, error) = (param("code"), param("error"));
        if error.is_some() || code.is_none() || param("state").as_deref() != Some(&state) {
            respond(&mut stream, "400 Bad Request", "Sign-in failed", "You can close this tab and try again from Moondrive.");
            return Err(error.map_or("Invalid sign-in response.".into(), |e| format!("Sign-in was cancelled ({e}).")));
        }
        let tokens = token_request(&[
            ("grant_type", "authorization_code"), ("code", &code.unwrap_or_default()),
            ("redirect_uri", &redirect), ("client_id", CLIENT_ID), ("code_verifier", &verifier),
        ]);
        return match tokens {
            Ok(t) => {
                respond(&mut stream, "200 OK", "Connected to ChatGPT", "You can close this tab and return to Moondrive.");
                Ok(to_record(&t, &Value::Null))
            }
            Err(e) => {
                respond(&mut stream, "500 Internal Server Error", "Sign-in failed", "Token exchange failed. Return to Moondrive and try again.");
                Err(e)
            }
        };
    }
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Use an existing Codex CLI login (~/.codex/auth.json).
pub fn import_codex() -> Result<Value, String> {
    let dir = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(home()).join(".codex"));
    let raw: Value = std::fs::read_to_string(dir.join("auth.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .ok_or("No Codex CLI sign-in found (~/.codex/auth.json).")?;
    let t = &raw["tokens"];
    if t["access_token"].as_str().is_none() || t["refresh_token"].as_str().is_none() {
        return Err("The Codex CLI sign-in has no ChatGPT tokens (it may use an API key).".into());
    }
    Ok(to_record(t, &Value::Null))
}

fn refresh(store: &Store, record: &Value) -> Result<Value, String> {
    let token = record["refresh_token"].as_str().filter(|s| !s.is_empty()).ok_or("Not signed in to ChatGPT.")?;
    let t = token_request(&[("grant_type", "refresh_token"), ("refresh_token", token), ("client_id", CLIENT_ID), ("scope", "openid profile email")])?;
    let next = to_record(&t, record);
    store.set("chatgptAuth", next.clone());
    Ok(next)
}

/// A valid token record, refreshed if it expires within 2 minutes.
fn fresh(store: &Store) -> Result<Value, String> {
    let record = store.get("chatgptAuth");
    if record["access_token"].as_str().is_none_or(str::is_empty) {
        return Err("Not signed in to ChatGPT. Connect it in Settings.".into());
    }
    if record["expiresAt"].as_f64().is_some_and(|e| e - now_ms() as f64 > 120_000.0) {
        return Ok(record);
    }
    refresh(store, &record)
}

fn authorised(req: ureq::Request, record: &Value) -> ureq::Request {
    let req = req
        .set("Authorization", &format!("Bearer {}", record["access_token"].as_str().unwrap_or("")))
        .set("originator", "codex_cli_rs");
    match record["account_id"].as_str() {
        Some(id) => req.set("chatgpt-account-id", id),
        None => req,
    }
}

fn uuid() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = crate::util::hex(&b);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// Read the server-sent events, passing text on as it arrives.
fn read_stream(body: impl Read, on_delta: &dyn Fn(&str)) -> Result<String, String> {
    let mut out = String::new();
    let mut failed: Option<String> = None;
    for line in BufReader::new(body).lines() {
        let line = line.map_err(|e| e.to_string())?;
        let Some(data) = line.strip_prefix("data:") else { continue };
        let Ok(ev) = serde_json::from_str::<Value>(data.trim()) else { continue };
        match ev["type"].as_str() {
            Some("response.output_text.delta") => {
                if let Some(d) = ev["delta"].as_str() {
                    out.push_str(d);
                    on_delta(d);
                }
            }
            Some("response.failed" | "error") => {
                let msg = ["/response/error/message", "/error/message", "/message"].iter().find_map(|p| ev.pointer(p).and_then(Value::as_str));
                failed = Some(msg.unwrap_or("ChatGPT request failed.").to_string());
            }
            _ => {}
        }
    }
    match (out.is_empty(), failed) {
        (false, _) => Ok(out.trim().to_string()),
        (true, Some(f)) => Err(f),
        (true, None) => Err("ChatGPT returned no content.".into()),
    }
}

fn stream_once(record: &Value, model: &str, instructions: &str, messages: &[(String, String)], on_delta: &dyn Fn(&str)) -> Result<String, (u16, String)> {
    let input: Vec<Value> = messages
        .iter()
        .map(|(role, text)| {
            let assistant = role == "assistant";
            json!({ "type": "message", "role": if assistant { "assistant" } else { "user" },
                    "content": [{ "type": if assistant { "output_text" } else { "input_text" }, "text": text }] })
        })
        .collect();
    let body = json!({ "model": model, "instructions": instructions, "input": input, "tools": [], "tool_choice": "auto",
                       "parallel_tool_calls": false, "store": false, "stream": true, "include": [] });
    let res = authorised(agent(120).post(RESPONSES_URL), record)
        .set("Accept", "text/event-stream")
        .set("OpenAI-Beta", "responses=experimental")
        .set("session_id", &uuid())
        .send_json(body)
        .map_err(failure)?;
    read_stream(res.into_reader(), on_delta).map_err(|e| (200, e))
}

fn chatgpt(store: &Store, model: &str, system: &str, messages: &[(String, String)], on_delta: &dyn Fn(&str)) -> Result<String, String> {
    let record = fresh(store)?;
    let system = if system.is_empty() { "You are a helpful assistant." } else { system };
    match stream_once(&record, model, system, messages, on_delta) {
        Ok(t) => Ok(t),
        // Token revoked or expired early: refresh once and retry.
        Err((401, _)) => stream_once(&refresh(store, &record)?, model, system, messages, on_delta).map_err(|e| format!("ChatGPT error: {}", e.1)),
        // Some backends only accept their own instructions; send ours as a message.
        Err((400, m)) if m.to_lowercase().contains("instruction") => {
            let mut with = vec![("user".to_string(), format!("Instructions for this conversation:\n{system}"))];
            with.extend_from_slice(messages);
            stream_once(&record, model, "You are a helpful assistant.", &with, on_delta).map_err(|e| format!("ChatGPT error: {}", e.1))
        }
        Err((429, _)) => Err("ChatGPT usage limit reached for your plan. Try again later.".into()),
        Err((_, m)) => Err(format!("ChatGPT error: {m}")),
    }
}

/// Models this ChatGPT account can use, best first.
pub fn list_models(store: &Store) -> Result<Vec<Value>, String> {
    let record = fresh(store)?;
    let get = |r: &Value| authorised(agent(20).get(MODELS_URL), r).set("Accept", "application/json").call().map_err(failure);
    let res = match get(&record) {
        Err((401, _)) => get(&refresh(store, &record)?),
        other => other,
    }
    .map_err(|(c, _)| format!("Could not load ChatGPT models (HTTP {c})."))?;
    let json: Value = res.into_json().map_err(|_| "ChatGPT returned an unreadable model list.")?;
    let mut list: Vec<Value> = json["models"].as_array().or_else(|| json["data"].as_array()).cloned().unwrap_or_default();
    list.retain(|m| (m["slug"].is_string() || m["id"].is_string()) && m["visibility"] != "hide" && m["supported_in_api"] != false);
    list.sort_by_key(|m| m["priority"].as_i64().unwrap_or(999));
    Ok(list
        .iter()
        .map(|m| {
            let slug = m["slug"].as_str().or_else(|| m["id"].as_str()).unwrap_or("");
            json!({ "slug": slug, "name": m["display_name"].as_str().unwrap_or(slug),
                    "description": m["description"].as_str().unwrap_or("").chars().take(200).collect::<String>() })
        })
        .collect())
}

fn uses_chatgpt(store: &Store) -> bool {
    store.get_str("aiProvider") == "chatgpt"
}

/// An error to show if the chosen provider isn't set up yet.
pub fn ready_error(store: &Store) -> Option<&'static str> {
    let id = store.get_str("aiProvider");
    if crate::providers::handles(&id) {
        crate::providers::ready_error(store, &id)
    } else if uses_chatgpt(store) {
        let ok = store.get("chatgptAuth")["access_token"].as_str().is_some_and(|s| !s.is_empty());
        (!ok).then_some("Connect your ChatGPT account in Settings first.")
    } else {
        store.get_str("geminiApiKey").is_empty().then_some("Add your Gemini API key in Settings first.")
    }
}

/// Generate text with whichever provider the user selected.
pub fn generate(store: &Store, system: &str, messages: &[(String, String)], on_delta: &dyn Fn(&str)) -> Result<String, String> {
    let id = store.get_str("aiProvider");
    if crate::providers::handles(&id) {
        return crate::providers::generate(store, &id, system, messages);
    }
    if uses_chatgpt(store) {
        // The user's pick if still offered, else the account's top model.
        let pick = store.get_str("chatgptModel");
        let models = store.list("chatgptModels");
        let model = if !pick.is_empty() && (models.is_empty() || models.iter().any(|m| m["slug"] == pick.as_str())) {
            pick
        } else {
            models.first().and_then(|m| m["slug"].as_str()).unwrap_or(CHATGPT_DEFAULT).to_string()
        };
        return chatgpt(store, &model, system, messages, on_delta);
    }
    let model = store.get_str("geminiModel");
    let model = if model.is_empty() { GEMINI_DEFAULT } else { &model };
    gemini(&store.get_str("geminiApiKey"), model, system, messages)
}
