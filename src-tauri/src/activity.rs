//! Append-only record of everything Moondrive changes or runs (one JSON per line).

use crate::util::{data_dir, now_ms};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;

const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_DETAIL: usize = 80;

pub fn file() -> PathBuf {
    data_dir().join("activity-log.jsonl")
}

static SEQ: AtomicU64 = AtomicU64::new(0);
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Default)]
pub struct Entry {
    pub kind: &'static str,
    pub action: String,
    pub target: String,
    pub ok: bool,
    pub summary: String,
    pub detail: Vec<String>,
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub fn add(e: Entry) -> Value {
    let now = now_ms();
    let mut entry = json!({
        "id": format!("{now:x}-{:x}", SEQ.fetch_add(1, Relaxed)),
        "t": now, "kind": e.kind, "action": e.action, "target": e.target,
        "ok": e.ok, "summary": clip(&e.summary, 500),
    });
    let lines: Vec<String> = e.detail.iter().filter(|l| !l.trim().is_empty()).map(|l| clip(l, 400)).collect();
    if !lines.is_empty() {
        entry["detail"] = json!(&lines[lines.len().saturating_sub(MAX_DETAIL)..]);
    }
    let _guard = LOCK.lock().unwrap();
    let path = file();
    let written = fs::create_dir_all(data_dir())
        .and_then(|_| fs::OpenOptions::new().create(true).append(true).open(&path))
        .and_then(|mut f| writeln!(f, "{entry}"));
    if written.is_err() {
        eprintln!("[moondrive] activity log write failed");
    }
    // Trim to the newer half once it gets large.
    if fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BYTES) {
        if let Ok(text) = fs::read(&path) {
            let half = &text[text.len() / 2..];
            let start = half.iter().position(|&b| b == b'\n').map_or(0, |i| i + 1);
            let _ = fs::write(&path, &half[start..]);
        }
    }
    entry
}

/// Newest first. Filters: kind, ok, q (text search).
pub fn list(opts: &Value) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(file()) else { return Vec::new() };
    let limit = opts["limit"].as_u64().unwrap_or(500) as usize;
    let kind = opts["kind"].as_str().unwrap_or("");
    let ok = opts["ok"].as_bool();
    let needle = opts["q"].as_str().unwrap_or("").to_lowercase();
    text.lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|e| kind.is_empty() || e["kind"] == kind)
        .filter(|e| ok.is_none_or(|ok| e["ok"] == ok))
        .filter(|e| {
            if needle.is_empty() {
                return true;
            }
            let mut hay = String::new();
            for k in ["action", "target", "summary"] {
                hay.push_str(e[k].as_str().unwrap_or(""));
                hay.push(' ');
            }
            for l in e["detail"].as_array().into_iter().flatten() {
                hay.push_str(l.as_str().unwrap_or(""));
                hay.push(' ');
            }
            hay.to_lowercase().contains(&needle)
        })
        .take(limit)
        .collect()
}

pub fn clear() {
    let _ = fs::write(file(), "");
}
