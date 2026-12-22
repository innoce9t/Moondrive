//! Versioned snapshot backups: <dest>/<name>/YYYY-MM-DD_HHMMSS/...
//! Unchanged files are hard-linked to the previous snapshot. A run is written
//! under ".partial-" and renamed only when finished.

use crate::util::{is_inside, join, now_ms, remove_tree, resolve};
use rayon::prelude::*;
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::{Instant, SystemTime};

pub const MANIFEST: &str = "moondrive-backup.json";

// Skipped when "skip caches" is on: rebuildable and often huge.
const CACHE_DIRS: &[&str] = &["node_modules", ".cache", "cache", "caches", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", ".next", ".nuxt", ".turbo", ".parcel-cache", "dist", "build", "out", "target", ".venv", "venv"];
const ALWAYS_SKIP: &[&str] = &["$recycle.bin", "system volume information", "thumbs.db", "desktop.ini"];
// "Skip Windows & program files": the first list applies under a drive root only.
const SYSTEM_TOP: &[&str] = &["windows", "program files", "program files (x86)", "programdata", "recovery", "$winreagent", "$windows.~bt", "$windows.~ws", "windows.old", "perflogs", "msocache", "config.msi", "onedrivetemp"];
const SYSTEM_ANY: &[&str] = &["appdata", "pagefile.sys", "hiberfil.sys", "swapfile.sys", "dumpstack.log.tmp", "ntuser.dat", "ntuser.dat.log1", "ntuser.dat.log2"];

/// Trimmed, de-duplicated, bounded list of exclude patterns.
pub fn clean_excludes(list: &Value) -> Vec<String> {
    let raw: Vec<String> = match list {
        Value::Array(a) => a.iter().filter_map(|v| v.as_str().map(String::from)).collect(),
        Value::String(s) => s.split([',', ';', '\r', '\n']).map(String::from).collect(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for r in raw {
        let p = r.trim().replace('\\', "/");
        let p: String = p.strip_prefix("./").unwrap_or(&p).chars().take(200).collect();
        if !p.is_empty() && !out.iter().any(|x| x.to_lowercase() == p.to_lowercase()) {
            out.push(p);
        }
        if out.len() >= 200 {
            break;
        }
    }
    out
}

fn glob_to_re(glob: &str) -> String {
    let c: Vec<char> = glob.chars().collect();
    let mut re = String::new();
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '*' if c.get(i + 1) == Some(&'*') => {
                i += 1;
                if c.get(i + 1) == Some(&'/') {
                    re.push_str("(?:.*/)?"); // "**/" = any number of folders
                    i += 1;
                } else {
                    re.push_str(".*");
                }
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            other => re.push_str(&regex::escape(&other.to_string())),
        }
        i += 1;
    }
    re
}

struct Rule {
    dir_only: bool,
    by_path: bool,
    re: Regex,
}

/// `*.iso` or `Downloads` match names at any depth, `Videos/Old` a relative
/// path, and a trailing slash means folders only.
fn matcher(patterns: &[String]) -> impl Fn(&str, &str, bool) -> bool {
    let rules: Vec<Rule> = patterns
        .iter()
        .filter_map(|p| {
            let dir_only = p.ends_with('/');
            let body = if dir_only { p.trim_end_matches('/') } else { p };
            let by_path = body.contains('/');
            let body = if by_path { body.trim_start_matches('/') } else { body };
            let re = Regex::new(&format!("(?i)^{}$", glob_to_re(body))).ok()?;
            Some(Rule { dir_only, by_path, re })
        })
        .collect();
    move |rel, name, is_dir| {
        rules.iter().any(|r| (!r.dir_only || is_dir) && r.re.is_match(if r.by_path { rel } else { name }))
    }
}

fn stamp() -> String {
    chrono::Local::now().format("%Y-%m-%d_%H%M%S").to_string()
}

pub fn is_snapshot_name(n: &str) -> bool {
    n.len() == 17
        && n.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'_',
            _ => b.is_ascii_digit(),
        })
}

pub fn safe_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| if "<>:\"/\\|?*".contains(c) || c < ' ' { '-' } else { c }).collect();
    let cleaned: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let cleaned = cleaned.trim_end_matches(['.', ' ']); // Windows drops these, ".." included
    if cleaned.is_empty() {
        "Backup".into()
    } else {
        cleaned.into()
    }
}

fn text<'a>(set: &'a Value, key: &str) -> &'a str {
    set[key].as_str().unwrap_or("")
}

pub fn set_dir(set: &Value) -> PathBuf {
    Path::new(text(set, "dest")).join(safe_name(text(set, "name")))
}

pub fn validate(set: &Value) -> Option<&'static str> {
    let (source, dest) = (text(set, "source"), text(set, "dest"));
    if source.is_empty() || dest.is_empty() {
        return Some("Choose both a folder to back up and a destination.");
    }
    if is_inside(dest, source) {
        return Some("The destination can’t be inside the folder being backed up.");
    }
    if is_inside(source, dest) {
        return Some("The folder being backed up can’t be inside the destination.");
    }
    None
}

/// Completed snapshots, newest first: (name, path, manifest).
pub fn snapshots(set: &Value) -> Vec<(String, PathBuf, Value)> {
    let mut out: Vec<(String, PathBuf, Value)> = fs::read_dir(set_dir(set))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !is_snapshot_name(&name) || !e.file_type().ok()?.is_dir() {
                return None;
            }
            // No manifest means it isn't ours, or isn't complete.
            let manifest = serde_json::from_str(&fs::read_to_string(e.path().join(MANIFEST)).ok()?).ok()?;
            Some((name, e.path(), manifest))
        })
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

#[derive(Default)]
struct Counts {
    files: AtomicU64,
    dirs: AtomicU64,
    copied: AtomicU64,
    linked: AtomicU64,
    bytes_copied: AtomicU64,
    total_bytes: AtomicU64,
    excluded: AtomicU64,
    excluded_bytes: AtomicU64,
    errors: Mutex<Vec<Value>>,
}

impl Counts {
    fn json(&self) -> Value {
        json!({
            "files": self.files.load(Relaxed), "dirs": self.dirs.load(Relaxed), "copied": self.copied.load(Relaxed),
            "linked": self.linked.load(Relaxed), "bytesCopied": self.bytes_copied.load(Relaxed),
            "totalBytes": self.total_bytes.load(Relaxed), "excluded": self.excluded.load(Relaxed),
            "excludedBytes": self.excluded_bytes.load(Relaxed),
        })
    }
    fn fail(&self, rel: &str, e: &std::io::Error) {
        let mut errors = self.errors.lock().unwrap();
        if errors.len() < 200 {
            errors.push(json!({ "path": rel, "error": e.to_string() }));
        }
    }
}

fn close_times(a: SystemTime, b: SystemTime) -> bool {
    a.duration_since(b).unwrap_or_else(|e| e.duration()).as_millis() < 2000
}

pub fn run(set: &Value, cancel: &AtomicBool, on_progress: &(dyn Fn(Value) + Sync)) -> Result<Value, String> {
    if let Some(e) = validate(set) {
        return Err(e.into());
    }
    let source = resolve(text(set, "source"));
    if fs::read_dir(&source).is_err() {
        return Err(format!("Can't read the source folder: {source}"));
    }
    let root = set_dir(set);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let prev = snapshots(set).into_iter().next();
    let name = stamp();
    let partial = root.join(format!(".partial-{name}"));
    let done = root.join(&name);
    fs::create_dir_all(&partial).map_err(|e| e.to_string())?;

    let counts = Counts::default();
    let excluded = matcher(&clean_excludes(&set["exclude"]));
    let max_bytes = set["maxFileMB"].as_f64().filter(|m| *m > 0.0).map_or(0, |m| (m * 1024.0 * 1024.0) as u64);
    let skip_system = set["skipSystem"] != false;
    let skip_caches = set["skipCaches"] != false;
    let drive_root = Path::new(&source).parent().is_none();
    let started_ms = now_ms();
    let started = Instant::now();
    let link_works = AtomicBool::new(true);
    let last = Mutex::new(Instant::now());
    let report = |current: &str| {
        let Ok(mut t) = last.try_lock() else { return };
        if t.elapsed().as_millis() < 200 {
            return;
        }
        *t = Instant::now();
        let mut p = counts.json();
        p["errors"] = json!(counts.errors.lock().unwrap().len());
        p["current"] = json!(current);
        on_progress(p);
    };

    let backup_file = |rel: &str| {
        let src = join(&source, rel);
        let dst = partial.join(rel);
        let meta = match fs::metadata(&src) {
            Ok(m) => m,
            Err(e) => return counts.fail(rel, &e),
        };
        if max_bytes > 0 && meta.len() > max_bytes {
            counts.excluded.fetch_add(1, Relaxed);
            counts.excluded_bytes.fetch_add(meta.len(), Relaxed);
            return;
        }
        counts.files.fetch_add(1, Relaxed);
        counts.total_bytes.fetch_add(meta.len(), Relaxed);
        // Unchanged since the previous snapshot? Hard-link instead of copying.
        if let Some((_, prev_path, _)) = prev.as_ref().filter(|_| link_works.load(Relaxed)) {
            let old = prev_path.join(rel);
            if let Ok(om) = fs::metadata(&old) {
                let same = om.len() == meta.len() && matches!((om.modified(), meta.modified()), (Ok(a), Ok(b)) if close_times(a, b));
                if same {
                    match fs::hard_link(&old, &dst) {
                        Ok(()) => {
                            counts.linked.fetch_add(1, Relaxed);
                            report(rel);
                            return;
                        }
                        // FAT/exFAT and some shares: copy from now on. 1142 = too many links.
                        Err(e) if e.raw_os_error() != Some(1142) => link_works.store(false, Relaxed),
                        Err(_) => {}
                    }
                }
            }
        }
        // CopyFile keeps the modified time, so the next run can compare.
        match fs::copy(&src, &dst) {
            Ok(_) => {
                counts.copied.fetch_add(1, Relaxed);
                counts.bytes_copied.fetch_add(meta.len(), Relaxed);
            }
            Err(e) => counts.fail(rel, &e),
        }
        report(rel);
    };

    let pool = rayon::ThreadPoolBuilder::new().num_threads(6).build().map_err(|e| e.to_string())?;
    let mut queue = vec![String::new()];
    let mut jobs: Vec<String> = Vec::new();
    while let Some(rel) = queue.pop() {
        if cancel.load(Relaxed) {
            break;
        }
        let dir = if rel.is_empty() { source.clone() } else { join(&source, &rel) };
        match fs::read_dir(&dir) {
            Err(e) => counts.fail(if rel.is_empty() { "." } else { &rel }, &e),
            Ok(entries) => {
                if let Err(e) = fs::create_dir_all(partial.join(&rel)) {
                    counts.fail(&rel, &e);
                    continue;
                }
                counts.dirs.fetch_add(1, Relaxed);
                for ent in entries.flatten() {
                    let file = ent.file_name().to_string_lossy().into_owned();
                    let lower = file.to_lowercase();
                    if ALWAYS_SKIP.contains(&lower.as_str()) {
                        continue;
                    }
                    let child = if rel.is_empty() { file.clone() } else { format!("{rel}\\{file}") };
                    let Ok(kind) = ent.file_type() else { continue };
                    if kind.is_symlink() {
                        continue; // never follow links or junctions out of the tree
                    }
                    if skip_system && (SYSTEM_ANY.contains(&lower.as_str()) || (rel.is_empty() && drive_root && SYSTEM_TOP.contains(&lower.as_str()))) {
                        continue;
                    }
                    if excluded(&child.replace('\\', "/"), &file, kind.is_dir()) {
                        counts.excluded.fetch_add(1, Relaxed);
                        continue;
                    }
                    if kind.is_dir() {
                        if !(skip_caches && CACHE_DIRS.contains(&lower.as_str())) {
                            queue.push(child);
                        }
                    } else if kind.is_file() {
                        jobs.push(child);
                    }
                }
            }
        }
        // Batches keep memory flat on huge trees.
        if jobs.len() >= 256 || queue.is_empty() {
            let batch = std::mem::take(&mut jobs);
            pool.install(|| {
                batch.par_iter().for_each(|rel| {
                    if !cancel.load(Relaxed) {
                        backup_file(rel);
                    }
                })
            });
        }
    }

    if cancel.load(Relaxed) {
        let _ = remove_tree(&partial);
        return Ok(json!({ "ok": false, "cancelled": true, "error": "Backup cancelled." }));
    }

    let errors = counts.errors.lock().unwrap().clone();
    let mut manifest = counts.json();
    manifest["app"] = json!("Moondrive");
    manifest["set"] = json!({ "id": set["id"], "name": set["name"] });
    manifest["source"] = set["source"].clone();
    manifest["startedAt"] = json!(started_ms);
    manifest["finishedAt"] = json!(now_ms());
    manifest["previous"] = json!(prev.as_ref().map(|p| &p.0));
    manifest["hardLinks"] = json!(link_works.load(Relaxed));
    manifest["errors"] = json!(errors);
    fs::write(partial.join(MANIFEST), serde_json::to_string_pretty(&manifest).unwrap_or_default()).map_err(|e| e.to_string())?;
    fs::rename(&partial, &done).map_err(|e| e.to_string())?;

    // Retention: drop the oldest complete snapshots beyond `keep`.
    let keep = set["keep"].as_u64().filter(|k| *k > 0).unwrap_or(10).clamp(1, 365) as usize;
    let mut removed = Vec::new();
    for (old, path, _) in snapshots(set).into_iter().skip(keep) {
        let _ = remove_tree(&path);
        removed.push(old);
    }
    // Leftovers from interrupted runs.
    for e in fs::read_dir(&root).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(".partial-") && e.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = remove_tree(&e.path());
        }
    }

    let n = |k: &str| manifest[k].as_u64().unwrap_or(0);
    let mut summary = format!("{} files · {} copied, {} unchanged", n("files"), n("copied"), n("linked"));
    if n("excluded") > 0 {
        summary.push_str(&format!(" · {} excluded", n("excluded")));
    }
    if !errors.is_empty() {
        summary.push_str(&format!(" · {} couldn’t be read", errors.len()));
    }
    let mut p = counts.json();
    p["errors"] = json!(errors.len());
    p["current"] = Value::Null;
    p["done"] = json!(true);
    on_progress(p);
    let mut result = counts.json();
    result["ok"] = json!(true);
    result["snapshot"] = json!(done);
    result["name"] = json!(name);
    result["removed"] = json!(removed);
    result["errors"] = json!(errors.len());
    result["ms"] = json!(started.elapsed().as_millis() as u64);
    result["summary"] = json!(summary);
    Ok(result)
}
