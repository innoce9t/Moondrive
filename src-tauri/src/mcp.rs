//! MCP server over stdio (`moondrive.exe --mcp`): read-only questions about the
//! saved scans, for AI apps such as Claude Desktop or Codex.

use crate::tree::{find, join_search, Node, Scan};
use crate::util::{data_dir, is_inside, now_ms, resolve};
use crate::{cache, dupes};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

fn settings() -> Value {
    std::fs::read_to_string(data_dir().join("moondrive-settings.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn saved_index() -> Vec<Value> {
    let mut list: Vec<Value> = settings()["savedScans"].as_object().map(|o| o.values().cloned().collect()).unwrap_or_default();
    list.sort_by(|a, b| b["savedAt"].as_f64().unwrap_or(0.0).total_cmp(&a["savedAt"].as_f64().unwrap_or(0.0)));
    list
}

fn path_of(e: &Value) -> &str {
    e["path"].as_str().unwrap_or("")
}

fn fmt(bytes: u64) -> String {
    let mut v = bytes as f64;
    let mut i = 0;
    while v >= 1024.0 && i < 4 {
        v /= 1024.0;
        i += 1;
    }
    let digits = usize::from(i > 0);
    format!("{v:.digits$} {}", ["B", "KB", "MB", "GB", "TB"][i])
}

fn age(ms: f64) -> String {
    let m = ((now_ms() as f64 - ms) / 60000.0).round() as i64;
    let h = (m as f64 / 60.0).round() as i64;
    if m < 60 {
        format!("{m} min ago")
    } else if h < 48 {
        format!("{h} h ago")
    } else {
        format!("{} days ago", (h as f64 / 24.0).round())
    }
}

/// Loaded scans stay in memory for the life of the server.
#[derive(Default)]
struct Loaded(HashMap<String, (f64, Scan)>);

impl Loaded {
    /// The saved scan whose root contains `target` (deepest root wins).
    fn scan_for(&mut self, target: Option<&str>) -> Result<(f64, &Scan), String> {
        let index = saved_index();
        if index.is_empty() {
            return Err("Moondrive has no saved scans yet. Open Moondrive and scan a folder first.".into());
        }
        let entry = match target {
            Some(t) => index.iter().filter(|e| is_inside(t, path_of(e))).max_by_key(|e| path_of(e).len()).ok_or_else(|| {
                format!("No saved scan covers {t}. Saved scans: {}", index.iter().map(path_of).collect::<Vec<_>>().join(", "))
            })?,
            None => {
                let last = settings()["lastOpenedScan"].as_str().map(|s| resolve(s).to_lowercase());
                index.iter().find(|e| Some(resolve(path_of(e)).to_lowercase()) == last).unwrap_or(&index[0])
            }
        };
        let root = path_of(entry).to_string();
        let saved_at = entry["savedAt"].as_f64().unwrap_or(0.0);
        let key = resolve(&root).to_lowercase();
        if self.0.get(&key).is_none_or(|(at, _)| *at != saved_at) {
            let scan = cache::load(&root, false).ok_or_else(|| format!("The saved scan for {root} couldn't be read. Rescan it in Moondrive."))?;
            self.0.insert(key.clone(), (saved_at, scan));
        }
        let (at, scan) = &self.0[&key];
        Ok((*at, scan))
    }
    fn node_for(&mut self, p: Option<&str>) -> Result<(f64, &Scan, &Node, String), String> {
        let (at, scan) = self.scan_for(p)?;
        let (node, path) = match p {
            Some(p) => find(scan, p).filter(|(n, _)| n.dir).ok_or_else(|| format!("{p} isn't in the saved scan of {}.", scan.root_path))?,
            None => (&scan.root, scan.root_path.clone()),
        };
        Ok((at, scan, node, path))
    }
}

fn tools() -> Value {
    let path = json!({ "type": "string", "description": "Folder path (optional — defaults to the folder last open in Moondrive)." });
    let tool = |name: &str, description: &str, props: Value| json!({ "name": name, "description": description, "inputSchema": { "type": "object", "properties": props } });
    let mut list = vec![
        tool("list_scans", "List the folders/drives Moondrive has saved scans for, with size, file count and when they were scanned.", json!({})),
        tool("folder_summary", "Size breakdown of a folder from the saved scan: its biggest subfolders and files, and space by file type.", json!({ "path": path, "limit": { "type": "number", "description": "Items to list (default 25)." } })),
        tool("largest_files", "The largest files under a folder, from the saved scan.", json!({ "path": path, "limit": { "type": "number", "description": "How many (default 25, max 200)." } })),
        tool("search_files", "Find files or folders by name (case-insensitive substring, or a glob with * and ?) in the saved scan.", json!({ "query": { "type": "string", "description": "Name text or glob, e.g. \"invoice\" or \"*.mp4\"." }, "path": path, "limit": { "type": "number" } })),
        tool("find_junk", "Caches, temp files and build artifacts under a folder that are usually safe to remove (from the saved scan).", json!({ "path": path })),
        tool("find_duplicates", "Find duplicate files under a folder (compares file contents; read-only). Checks the biggest candidates first and stops after the time limit.", json!({ "path": path, "seconds": { "type": "number", "description": "Time limit in seconds (default 30, max 120)." } })),
        tool("scan_history", "How a folder’s size changed across past Moondrive scans.", json!({ "path": path })),
    ];
    list[3]["inputSchema"]["required"] = json!(["query"]);
    json!(list)
}

fn call(loaded: &mut Loaded, name: &str, args: &Value) -> Result<String, String> {
    let p = args["path"].as_str().filter(|s| !s.is_empty());
    let limit = |d: u64, max: u64| args["limit"].as_f64().map_or(d, |n| n as u64).clamp(1, max) as usize;
    match name {
        "list_scans" => {
            let idx = saved_index();
            if idx.is_empty() {
                return Ok("No saved scans yet. Scan a folder in Moondrive first.".into());
            }
            Ok(idx
                .iter()
                .map(|e| format!("{} — {}, {} files, scanned {}", path_of(e), fmt(e["totalSize"].as_u64().unwrap_or(0)), e["files"].as_u64().unwrap_or(0), age(e["savedAt"].as_f64().unwrap_or(0.0))))
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "folder_summary" => {
            let (at, scan, node, path) = loaded.node_for(p)?;
            let mut kids: Vec<&Node> = node.children.iter().collect();
            kids.sort_by(|a, b| b.size.cmp(&a.size));
            let mut lines = vec![format!("{path} — {} (scan of {}, {})", fmt(node.size), scan.root_path, age(at)), String::new()];
            for c in kids.iter().take(limit(25, 200)) {
                let items = if c.dir { format!(", {} items", c.children.len()) } else { String::new() };
                lines.push(format!("{}{} — {}{items}", if c.dir { "[dir] " } else { "      " }, c.name, fmt(c.size)));
            }
            if std::ptr::eq(node, &scan.root) {
                lines.extend([String::new(), "By type:".into()]);
                let mut cats: Vec<_> = scan.stats.by_category.iter().collect();
                cats.sort_by(|a, b| b.1.size.cmp(&a.1.size));
                lines.extend(cats.iter().map(|(k, v)| format!("  {k}: {} in {} files", fmt(v.size), v.count)));
            }
            Ok(lines.join("\n"))
        }
        "largest_files" => {
            let (_, _, node, path) = loaded.node_for(p)?;
            let mut files: Vec<(u64, String)> = Vec::new();
            join_search(node, &path, &mut |n, full| {
                if !n.dir {
                    files.push((n.size, full));
                }
            });
            files.sort_by(|a, b| b.0.cmp(&a.0));
            let out: Vec<String> = files.iter().take(limit(25, 200)).map(|(s, p)| format!("{:>9}  {p}", fmt(*s))).collect();
            Ok(if out.is_empty() { "No files.".into() } else { out.join("\n") })
        }
        "search_files" => {
            let q = args["query"].as_str().unwrap_or("").to_lowercase();
            let max = limit(50, 500);
            let glob = crate::tree::wildcard(&q);
            let (_, _, node, path) = loaded.node_for(p)?;
            let mut out = Vec::new();
            join_search(node, &path, &mut |n, full| {
                let name = n.name.to_lowercase();
                if out.len() < max && glob.as_ref().map_or_else(|| name.contains(&q), |re| re.is_match(&name)) {
                    out.push(format!("{}{full} — {}", if n.dir { "[dir] " } else { "" }, fmt(n.size)));
                }
            });
            Ok(if out.is_empty() { "No matches.".into() } else { out.join("\n") })
        }
        "find_junk" => {
            let (_, _, node, path) = loaded.node_for(p)?;
            let j = dupes::find_junk(node, &path);
            let n = |v: &Value| v.as_u64().unwrap_or(0);
            let mut lines = vec![format!("About {} of junk in {} items:", fmt(n(&j["totalSize"])), j["totalCount"])];
            for g in j["groups"].as_array().into_iter().flatten() {
                lines.push(format!("\n{} — {}", g["label"].as_str().unwrap_or(""), fmt(n(&g["totalSize"]))));
                for i in g["items"].as_array().into_iter().flatten().take(15) {
                    lines.push(format!("  {:>9}  {}", fmt(n(&i["size"])), path_of(i)));
                }
            }
            Ok(lines.join("\n"))
        }
        "find_duplicates" => {
            let secs = args["seconds"].as_f64().unwrap_or(30.0).clamp(5.0, 120.0) as u64;
            let (_, _, node, path) = loaded.node_for(p)?;
            let r = dupes::find_duplicates(dupes::candidates(node, &path), Duration::from_secs(secs), 40, &AtomicBool::new(false), &|_| {});
            let n = |v: &Value| v.as_u64().unwrap_or(0);
            let groups = r["groups"].as_array().cloned().unwrap_or_default();
            let wasted: u64 = groups.iter().map(|g| n(&g["wasted"])).sum();
            let stopped = if r["partial"] == true { " (stopped at the time limit)" } else { "" };
            let mut lines = vec![format!(
                "{} duplicate groups; top {} waste {}. Checked {} of {} candidate files{stopped}.",
                r["totalGroups"], groups.len(), fmt(wasted), r["checked"], r["candidates"]
            )];
            for g in &groups {
                lines.push(format!("\n{} copies × {} ({} wasted):", g["count"], fmt(n(&g["size"])), fmt(n(&g["wasted"]))));
                lines.extend(g["files"].as_array().into_iter().flatten().map(|f| format!("  {}", path_of(f))));
            }
            Ok(lines.join("\n"))
        }
        "scan_history" => {
            let want = p.map(|p| resolve(p).to_lowercase());
            let mut hist: Vec<Value> = settings()["scanHistory"].as_array().cloned().unwrap_or_default();
            hist.retain(|h| want.as_ref().is_none_or(|w| &resolve(path_of(h)).to_lowercase() == w));
            if hist.is_empty() {
                return Ok("No scan history for that folder.".into());
            }
            hist.sort_by(|a, b| b["timestamp"].as_f64().unwrap_or(0.0).total_cmp(&a["timestamp"].as_f64().unwrap_or(0.0)));
            Ok(hist
                .iter()
                .take(50)
                .map(|h| {
                    let when = chrono::DateTime::from_timestamp_millis(h["timestamp"].as_f64().unwrap_or(0.0) as i64)
                        .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_default();
                    format!("{when}  {}  {}  {} files", path_of(h), fmt(h["totalSize"].as_u64().unwrap_or(0)), h["files"].as_u64().unwrap_or(0))
                })
                .collect::<Vec<_>>()
                .join("\n"))
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

fn handle(loaded: &mut Loaded, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg["method"].as_str().unwrap_or("");
    let params = &msg["params"];
    let result: Result<Value, (i64, String)> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "moondrive", "version": env!("CARGO_PKG_VERSION") },
            "instructions": "Moondrive answers questions about the user’s disks from scans saved in the Moondrive app (sizes, largest files, junk, duplicates, history). It is read-only. If a folder has no saved scan, ask the user to scan it in Moondrive.",
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            if tools().as_array().is_some_and(|t| t.iter().any(|t| t["name"] == name)) {
                Ok(match call(loaded, name, &params["arguments"]) {
                    Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
                    Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
                })
            } else {
                Err((-32602, format!("Unknown tool: {name}")))
            }
        }
        m if m.starts_with("notifications/") => return None,
        m => Err((-32601, format!("Method not found: {m}"))),
    };
    let id = id?; // notifications get no reply
    Some(match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    })
}

pub fn run() {
    let mut loaded = Loaded::default();
    let out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&mut loaded, &msg),
            Err(_) => Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })),
        };
        if let Some(reply) = reply {
            let mut w = out.lock();
            let _ = writeln!(w, "{reply}").and_then(|_| w.flush());
        }
    }
}
