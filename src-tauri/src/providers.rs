//! The other AI choices: vendors' own command-line tools (each signed in by the
//! user with that tool), API keys, and models running on this PC.

use crate::proc;
use crate::store::Store;
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

pub const CLAUDE_DEFAULT: &str = "claude-opus-5-6";

/// (id, name, group, what it needs, program or base URL)
const PROVIDERS: &[(&str, &str, &str, &str, &str)] = &[
    ("claude-cli", "Claude Code", "signin", "your Claude Code login", "claude"),
    ("codex-cli", "Codex", "signin", "your Codex login", "codex"),
    ("gemini-cli", "Gemini CLI", "signin", "your Gemini CLI login", "gemini"),
    ("agy-cli", "Antigravity", "signin", "your Antigravity login", "agy"),
    ("anthropic", "Claude API", "api", "Anthropic API key", "https://api.anthropic.com/v1"),
    ("openai", "OpenAI API", "api", "OpenAI API key", "https://api.openai.com/v1"),
    ("openrouter", "OpenRouter", "api", "one key, many models", "https://openrouter.ai/api/v1"),
    ("custom", "Custom", "api", "OpenAI-compatible URL", ""),
    ("ollama", "Ollama", "local", "nothing leaves this PC", "http://127.0.0.1:11434/v1"),
    ("lmstudio", "LM Studio", "local", "nothing leaves this PC", "http://127.0.0.1:1234/v1"),
];

fn info(id: &str) -> Option<&'static (&'static str, &'static str, &'static str, &'static str, &'static str)> {
    PROVIDERS.iter().find(|p| p.0 == id)
}

pub fn handles(id: &str) -> bool {
    info(id).is_some()
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find_map(|dir| ["exe", "cmd"].iter().map(|e| dir.join(format!("{name}.{e}"))).find(|p| p.is_file()))
}

fn pick(store: &Store, map: &str, id: &str) -> String {
    store.get(map)[id].as_str().unwrap_or("").trim().to_string()
}

fn base_url(store: &Store, id: &str) -> String {
    if id == "custom" {
        return store.get_str("aiCustomUrl").trim().trim_end_matches('/').to_string();
    }
    info(id).map(|p| p.4.to_string()).unwrap_or_default()
}

fn agent(timeout: u64) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(timeout)).build()
}

fn http_error(name: &str, e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, res) => {
            let body: Value = res.into_json().unwrap_or_default();
            let msg = body["error"]["message"].as_str().or_else(|| body["error"].as_str()).or_else(|| body["message"].as_str());
            format!("{name} error: {}", msg.map_or_else(|| format!("HTTP {code}"), String::from))
        }
        // The transport error's text may carry the URL; only say what kind it was.
        ureq::Error::Transport(t) => format!("Couldn’t reach {name}: {}", t.kind()),
    }
}

/// Everything the Settings page needs to draw the choices.
pub fn list(store: &Store) -> Value {
    let items: Vec<Value> = PROVIDERS
        .iter()
        .map(|&(id, name, group, sub, target)| {
            json!({
                "id": id, "name": name, "group": group, "sub": sub,
                "installed": group != "signin" || which(target).is_some(),
                "hasKey": !pick(store, "aiKeys", id).is_empty(),
                "model": pick(store, "aiModels", id),
                "url": if id == "custom" { store.get_str("aiCustomUrl") } else { String::new() },
            })
        })
        .collect();
    Value::Array(items)
}

/// Keep what was typed and make this the active provider. A key left empty
/// stays as it was; "-" removes it.
pub fn save(store: &Store, a: &Value) -> Result<(), String> {
    let id = a["id"].as_str().unwrap_or("");
    let p = info(id).ok_or("Unknown AI provider.")?;
    let put = |map: &str, value: &str| {
        let mut all = store.get(map);
        if !all.is_object() {
            all = json!({});
        }
        all[p.0] = json!(value);
        store.set(map, all);
    };
    if let Some(url) = a["url"].as_str().filter(|_| id == "custom") {
        let url = url.trim();
        if !url.is_empty() && !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("The URL must start with http:// or https://".into());
        }
        store.set("aiCustomUrl", json!(url));
    }
    match a["key"].as_str().map(str::trim) {
        Some("-") => put("aiKeys", ""),
        Some(k) if !k.is_empty() => put("aiKeys", k),
        _ => {}
    }
    if let Some(m) = a["model"].as_str() {
        put("aiModels", m.trim());
    }
    store.set("aiProvider", json!(id));
    Ok(())
}

pub fn ready_error(store: &Store, id: &str) -> Option<&'static str> {
    let &(_, _, group, _, target) = info(id)?;
    let no_key = pick(store, "aiKeys", id).is_empty();
    match group {
        "signin" => which(target).is_none().then_some("That tool isn’t installed. Pick another AI in Settings."),
        "api" if id == "custom" => base_url(store, id).is_empty().then_some("Enter the server URL in Settings first."),
        "api" => no_key.then_some("Add your API key in Settings first."),
        _ => pick(store, "aiModels", id).is_empty().then_some("Choose a model in Settings first."),
    }
}

/// Open a console window running the vendor's own sign-in.
pub fn login(id: &str) -> Result<(), String> {
    let line = match id {
        "claude-cli" => "claude auth login",
        "codex-cli" => "codex login",
        "gemini-cli" => "gemini",
        "agy-cli" => "agy",
        _ => return Err("There is no sign-in for that provider.".into()),
    };
    proc::cmd(&format!("start \"Moondrive sign-in\" cmd /k {line}")).status().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn models(store: &Store, id: &str) -> Result<Vec<Value>, String> {
    let &(_, name, group, _, _) = info(id).ok_or("Unknown AI provider.")?;
    if group == "signin" {
        return Ok(Vec::new());
    }
    let base = base_url(store, id);
    if base.is_empty() {
        return Err("Enter the server URL first.".into());
    }
    let key = pick(store, "aiKeys", id);
    let mut req = agent(15).get(&format!("{base}/models"));
    if id == "anthropic" {
        req = agent(15).get(&format!("{base}/models?limit=100")).set("x-api-key", &key).set("anthropic-version", "2023-06-01");
    } else if !key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {key}"));
    }
    let body: Value = req.call().map_err(|e| http_error(name, e))?.into_json().map_err(|_| format!("{name} sent an unreadable model list."))?;
    let list = body["data"].as_array().cloned().unwrap_or_default();
    Ok(list.iter().filter(|m| !m["id"].as_str().unwrap_or("").contains("embed")).filter_map(|m| m["id"].as_str().map(|id| json!({ "id": id, "name": m["display_name"].as_str().unwrap_or(id) }))).collect())
}

/// One prompt holding the instructions and the whole conversation.
fn transcript(system: &str, messages: &[(String, String)]) -> String {
    let mut out = format!("{system}\n\nAnswer the last message of this conversation in plain text. Do not run tools, commands or read files.\n");
    for (role, text) in messages {
        out.push_str(&format!("\n[{}]\n{text}\n", if role == "assistant" { "You" } else { "User" }));
    }
    out
}

/// Ask a vendor's tool, with its tools off or read-only, in an empty folder so
/// there is nothing for it to read or change.
fn cli(store: &Store, id: &str, system: &str, messages: &[(String, String)]) -> Result<String, String> {
    let &(_, name, _, _, program) = info(id).ok_or("Unknown AI provider.")?;
    let exe = which(program).ok_or_else(|| format!("{name} isn’t installed."))?;
    let dir = std::env::temp_dir().join("moondrive-ai");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let answer = dir.join(format!("answer-{}.txt", crate::util::now_ms()));

    let mut prompt = transcript(system, messages);
    let mut c = proc::command(&exe.to_string_lossy());
    c.current_dir(&dir);
    let mut stdin = true;
    match id {
        "claude-cli" => {
            c.args(["-p", "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""]);
        }
        "codex-cli" => {
            c.args(["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral", "--ignore-rules", "--disable", "shell_tool", "-o"]);
            c.arg(&answer).arg("-");
        }
        "gemini-cli" => {
            c.args(["--approval-mode", "default"]);
        }
        _ => {
            // agy takes the prompt as an argument, which Windows limits in length.
            if prompt.len() > 28_000 {
                let mut end = 28_000;
                while !prompt.is_char_boundary(end) {
                    end -= 1;
                }
                prompt.truncate(end);
            }
            c.args(["--mode", "plan", "--sandbox", "-p"]).arg(&prompt);
            stdin = false;
        }
    }
    let model = pick(store, "aiModels", id);
    if !model.is_empty() && model.chars().all(|ch| ch.is_ascii_alphanumeric() || "-._:/ ()".contains(ch)) {
        c.args(["--model", &model]);
    }
    if stdin {
        c.stdin(Stdio::piped());
    }
    let mut child = c.spawn().map_err(|e| format!("Couldn’t start {name}: {e}"))?;
    if let Some(mut pipe) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = pipe.write_all(prompt.as_bytes());
        });
    }
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let done = proc::stream(child, Duration::from_secs(300), None, &mut |is_err, b| {
        let buf = if is_err { &mut err } else { &mut out };
        if buf.len() < 4 << 20 {
            buf.extend_from_slice(b);
        }
    });
    // Codex prints its progress; only the answer file holds the reply.
    let text = if id == "codex-cli" {
        std::fs::read_to_string(&answer).unwrap_or_default()
    } else {
        String::from_utf8_lossy(&out).into_owned()
    };
    let _ = std::fs::remove_file(&answer);
    if done.timed_out {
        return Err(format!("{name} took too long to answer."));
    }
    if done.code == 0 && !text.trim().is_empty() {
        return Ok(text.trim().to_string());
    }
    let all = format!("{}\n{}", String::from_utf8_lossy(&err), String::from_utf8_lossy(&out));
    let lines: Vec<&str> = all.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let why = lines.iter().find(|l| l.to_lowercase().contains("error")).or(lines.last()).copied().unwrap_or("no reply");
    Err(format!("{name}: {}. If you haven’t signed in, use Sign in under Settings.", why.chars().take(300).collect::<String>().trim_end_matches('.')))
}

fn claude_api(store: &Store, system: &str, messages: &[(String, String)]) -> Result<String, String> {
    let mut model = pick(store, "aiModels", "anthropic");
    if model.is_empty() {
        model = CLAUDE_DEFAULT.to_string();
    }
    let list: Vec<Value> = messages.iter().map(|(r, t)| json!({ "role": r, "content": t })).collect();
    let mut body = json!({ "model": model, "max_tokens": 16000, "messages": list });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    let mut req = agent(300)
        .post("https://api.anthropic.com/v1/messages")
        .set("x-api-key", &pick(store, "aiKeys", "anthropic"))
        .set("anthropic-version", "2023-06-01");
    // These models can decline a request; let the API retry it on a fallback.
    const FALLBACK: [&str; 7] =
        ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-6", "claude-sonnet-5-5"];
    if FALLBACK.contains(&model.as_str()) {
        body["fallbacks"] = json!("default");
        req = req.set("anthropic-beta", "server-side-fallback-2026-07-01");
    }
    let res: Value = req.send_json(body).map_err(|e| http_error("Claude", e))?.into_json().map_err(|_| "Claude sent an unreadable reply.")?;
    if res["stop_reason"] == "refusal" {
        return Err("Claude declined to answer that.".into());
    }
    let text: Vec<&str> = res["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
    if text.is_empty() {
        return Err("Claude returned no text.".into());
    }
    Ok(text.join("").trim().to_string())
}

fn openai_compatible(store: &Store, id: &str, system: &str, messages: &[(String, String)]) -> Result<String, String> {
    let &(_, name, group, _, _) = info(id).ok_or("Unknown AI provider.")?;
    let model = pick(store, "aiModels", id);
    if model.is_empty() {
        return Err("Choose a model in Settings first.".into());
    }
    let mut list: Vec<Value> = Vec::new();
    if !system.is_empty() {
        list.push(json!({ "role": "system", "content": system }));
    }
    list.extend(messages.iter().map(|(r, t)| json!({ "role": r, "content": t })));
    // A local model can take minutes on a slow PC.
    let mut req = agent(if group == "local" { 900 } else { 300 }).post(&format!("{}/chat/completions", base_url(store, id)));
    let key = pick(store, "aiKeys", id);
    if !key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {key}"));
    }
    let res: Value = req
        .send_json(json!({ "model": model, "messages": list, "stream": false }))
        .map_err(|e| http_error(name, e))?
        .into_json()
        .map_err(|_| format!("{name} sent an unreadable reply."))?;
    let text = res["choices"][0]["message"]["content"].as_str().unwrap_or("");
    // Reasoning models on this PC often put their thinking in the reply.
    let text = text.rsplit("</think>").next().unwrap_or(text).trim();
    if text.is_empty() {
        return Err(format!("{name} returned no text."));
    }
    Ok(text.to_string())
}

pub fn generate(store: &Store, id: &str, system: &str, messages: &[(String, String)]) -> Result<String, String> {
    match info(id).map(|p| p.2) {
        Some("signin") => cli(store, id, system, messages),
        Some(_) if id == "anthropic" => claude_api(store, system, messages),
        Some(_) => openai_compatible(store, id, system, messages),
        None => Err("Unknown AI provider.".into()),
    }
}
