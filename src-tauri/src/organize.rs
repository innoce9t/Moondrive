//! Guided folder organisation: the AI asks questions, then proposes moves. Every
//! move is validated against the real listing here.

use crate::ai;
use crate::store::Store;
use crate::tree::Node;
use crate::util::{join, resolve, with_sep};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

const INTERVIEW: &str = include_str!("prompts/interview.txt");
const PROPOSE: &str = include_str!("prompts/propose.txt");

pub fn is_protected(name: &str) -> bool {
    let n = name.to_lowercase();
    ["windows", "program files", "program files (x86)", "programdata", "users", "appdata", "perflogs", "recovery", "boot", "system volume information", "$recycle.bin", "msocache", "intel", "onedrivetemp", "node_modules", ".git", "desktop.ini", "thumbs.db"].contains(&n.as_str())
        || n.starts_with('$')
        || n.starts_with('.')
}

/// Refuse places where moving things around would break Windows or apps.
pub fn blocked_reason(folder: &str) -> Option<&'static str> {
    let resolved = resolve(folder);
    if Path::new(&resolved).parent().is_none() {
        return Some("Organising a whole drive’s top level isn’t supported — pick a folder inside it.");
    }
    let lower = resolved.to_lowercase();
    let parts: Vec<&str> = lower.split(['\\', '/']).collect();
    if parts.iter().any(|p| ["windows", "program files", "program files (x86)", "programdata", "appdata"].contains(p)) {
        return Some("System and program folders can’t be organised — moving files there can break Windows or apps.");
    }
    if parts.len() == 3 && parts[1] == "users" {
        return Some("Your user folder’s top level holds special folders — pick Documents, Downloads, Desktop or another folder inside it.");
    }
    None
}

fn date(ms: f64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64).filter(|_| ms > 0.0).map_or("?".into(), |d| d.format("%Y-%m-%d").to_string())
}

/// Names, sizes and types only, never file contents.
fn describe(node: &Node) -> Vec<String> {
    node.children
        .iter()
        .filter(|c| !is_protected(&c.name))
        .take(220)
        .map(|c| {
            if !c.dir {
                return format!("- [file] {} — {}, {} bytes, modified {}", c.name, c.category(), c.size, date(c.mtime));
            }
            let mut kids: Vec<&Node> = c.children.iter().collect();
            kids.sort_by(|a, b| b.size.cmp(&a.size));
            let peek: Vec<String> = kids.iter().take(6).map(|k| format!("{}{}", k.name, if k.dir { "/" } else { "" })).collect();
            let contains = if peek.is_empty() { String::new() } else { format!("; contains: {}", peek.join(", ")) };
            format!("- [folder] {} — {} bytes, {} items{contains}", c.name, c.size, c.children.len())
        })
        .collect()
}

fn parse_json(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    serde_json::from_str(text.get(start..=end)?).ok()
}

fn clip(v: &Value, n: usize) -> String {
    v.as_str().map(String::from).unwrap_or_else(|| if v.is_null() { String::new() } else { v.to_string() }).chars().take(n).collect()
}

pub fn interview(store: &Store, folder_name: &str, node: &Node) -> Result<Value, String> {
    let lines = describe(node);
    let msg = format!("Folder: {folder_name}\nItems ({}):\n{}", lines.len(), lines.join("\n"));
    let text = ai::generate(store, INTERVIEW, &[("user".into(), msg)], &|_| {})?;
    let j = parse_json(&text).ok_or("The AI’s questions couldn’t be read. Try again.")?;
    let questions: Vec<Value> = j["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .take(4)
        .enumerate()
        .filter_map(|(i, q)| {
            let question = clip(&q["question"], 240);
            let options: Vec<String> = q["options"].as_array().into_iter().flatten().map(|o| clip(o, 120)).filter(|o| !o.is_empty()).take(5).collect();
            let id = clip(&q["id"], 20);
            (!question.is_empty() && options.len() >= 2).then(|| {
                json!({ "id": if id.is_empty() { format!("q{}", i + 1) } else { id }, "question": question, "options": options,
                        "default": q["default"].as_i64().unwrap_or(0), "multi": q["multi"] == true })
            })
        })
        .collect();
    Ok(json!({ "summary": clip(&j["summary"], 400), "questions": questions }))
}

/// "Work / Invoices" → ["Work", "Invoices"], unsafe characters removed, 2 levels.
fn clean_dest(to: &str) -> Vec<String> {
    to.split(['\\', '/'])
        .map(|s| {
            let s: String = s.chars().filter(|c| !"<>:\"|?*".contains(*c) && *c >= ' ').collect();
            s.trim_end_matches('.').trim().chars().take(60).collect::<String>().trim_end_matches(['.', ' ']).to_string()
        })
        .filter(|s| !s.is_empty())
        .take(2)
        .collect()
}

pub fn propose(store: &Store, folder: &str, folder_name: &str, node: &Node, answers: &Value) -> Result<Value, String> {
    let lines = describe(node);
    let qa: Vec<String> = answers
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| {
            let answer = a["answer"].as_str().filter(|s| !s.is_empty()).unwrap_or("(no preference)");
            format!("Q: {}\nA: {answer}", a["question"].as_str().unwrap_or(""))
        })
        .collect();
    let qa = if qa.is_empty() { "(none)".into() } else { qa.join("\n\n") };
    let msg = format!("Folder: {folder_name}\nItems ({}):\n{}\n\nThe user's answers:\n{qa}\n\nReturn the JSON layout.", lines.len(), lines.join("\n"));
    let text = ai::generate(store, PROPOSE, &[("user".into(), msg)], &|_| {})?;
    let j = parse_json(&text).ok_or("The AI returned a layout that couldn’t be read. Try again.")?;

    let folder = resolve(folder);
    let mut seen = HashSet::new();
    let mut targets = HashSet::new();
    let mut moves = Vec::new();
    let mut skipped = Vec::new();
    for m in j["moves"].as_array().into_iter().flatten() {
        let wanted = m["item"].as_str().unwrap_or("");
        let Some(item) = node.children.iter().find(|c| c.name == wanted && !is_protected(&c.name)) else { continue };
        let segs = clean_dest(m["to"].as_str().unwrap_or(""));
        if segs.is_empty() || seen.contains(&item.name) {
            continue;
        }
        let dest_dir = segs.iter().fold(folder.clone(), |p, s| join(&p, s));
        let from = join(&folder, &item.name);
        let to = join(&dest_dir, &item.name);
        if resolve(&dest_dir) == folder {
            continue; // already there
        }
        if item.dir && with_sep(&resolve(&dest_dir)).to_lowercase().starts_with(&with_sep(&from).to_lowercase()) {
            skipped.push(json!({ "name": item.name, "reason": "would move a folder into itself" }));
            continue;
        }
        if !store.is_allowed(&to) {
            continue;
        }
        if targets.contains(&to.to_lowercase()) || Path::new(&to).exists() {
            skipped.push(json!({ "name": item.name, "reason": format!("“{}/{}” already exists", segs.join("/"), item.name) }));
            continue;
        }
        seen.insert(item.name.clone());
        targets.insert(to.to_lowercase());
        moves.push(json!({
            "from": from, "to": to, "name": item.name, "kind": if item.dir { "folder" } else { "file" },
            "dest": segs.join("/"), "newFolder": !Path::new(&join(&folder, &segs[0])).exists(),
            "size": item.size, "category": item.category(), "reason": clip(&m["reason"], 140),
        }));
    }
    // The current layout, for the old-vs-new comparison.
    let mut current: Vec<&Node> = node.children.iter().collect();
    current.sort_by(|a, b| b.dir.cmp(&a.dir).then(b.size.cmp(&a.size)));
    let current: Vec<Value> = current
        .iter()
        .map(|c| json!({ "name": c.name, "kind": if c.dir { "folder" } else { "file" }, "size": c.size, "category": c.category(), "protected": is_protected(&c.name) }))
        .collect();
    Ok(json!({ "ok": true, "folderPath": folder, "summary": clip(&j["summary"], 300), "moves": moves, "skipped": skipped, "current": current }))
}
