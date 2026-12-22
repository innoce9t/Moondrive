//! Duplicate files and junk/cache detection over a loaded scan.

use crate::tree::{extension_of, walk, Node, Scan};
use crate::util::{hex, join};
use rayon::prelude::*;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const VERIFY_MAX: u64 = 16 * 1024 * 1024;
const CHUNK: u64 = 64 * 1024;

pub struct Candidate {
    pub path: String,
    pub name: String,
    pub size: u64,
}

/// Size groups with more than one file, biggest possible saving first. Collected
/// up front so the scan isn't held while files are being read.
pub fn candidates(node: &Node, path: &str) -> Vec<Vec<Candidate>> {
    let mut by_size: HashMap<u64, Vec<Candidate>> = HashMap::new();
    walk(node, path, &mut |n, parent| {
        if !n.dir && n.size >= 1024 {
            by_size.entry(n.size).or_default().push(Candidate { path: join(parent, &n.name), name: n.name.clone(), size: n.size });
        }
    });
    let mut groups: Vec<_> = by_size.into_values().filter(|g| g.len() > 1).collect();
    groups.sort_by_key(|g| std::cmp::Reverse(g[0].size * (g.len() as u64 - 1)));
    groups
}

/// size + the whole file (<= 128 KB) or its first, middle and last 64 KB.
fn partial_hash(path: &str, size: u64) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha1::new();
    h.update(size.to_string());
    if size <= CHUNK * 2 {
        let mut buf = Vec::with_capacity(size as usize);
        f.take(size).read_to_end(&mut buf)?;
        h.update(&buf);
    } else {
        let mut buf = vec![0u8; CHUNK as usize];
        for at in [0, size / 2 - CHUNK / 2, size - CHUNK] {
            f.seek(SeekFrom::Start(at))?;
            f.read_exact(&mut buf)?;
            h.update(&buf);
        }
    }
    Ok(hex(&h.finalize()))
}

fn full_hash(path: &str) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha1::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(hex(&h.finalize()));
        }
        h.update(&buf[..n]);
    }
}

pub fn find_duplicates(
    groups: Vec<Vec<Candidate>>,
    budget: Duration,
    max_groups: usize,
    cancel: &AtomicBool,
    on_progress: &(dyn Fn(Value) + Sync),
) -> Value {
    let started = Instant::now();
    let total: usize = groups.iter().map(Vec::len).sum();
    let checked = AtomicU64::new(0);
    let partial = AtomicBool::new(false);
    let last = Mutex::new(Instant::now());
    let report = |found: usize| on_progress(json!({ "checked": checked.load(Relaxed), "candidates": total, "found": found }));
    report(0);

    let pool = rayon::ThreadPoolBuilder::new().num_threads(16).build().expect("thread pool");
    let hashes: Vec<Vec<Option<String>>> = pool.install(|| {
        groups
            .par_iter()
            .map(|g| {
                g.par_iter()
                    .map(|f| {
                        if cancel.load(Relaxed) || started.elapsed() > budget {
                            partial.store(true, Relaxed);
                            return None;
                        }
                        let h = partial_hash(&f.path, f.size).ok();
                        checked.fetch_add(1, Relaxed);
                        if let Ok(mut t) = last.try_lock() {
                            if t.elapsed() > Duration::from_millis(250) {
                                *t = Instant::now();
                                report(0);
                            }
                        }
                        h
                    })
                    .collect()
            })
            .collect()
    });

    let mut results: Vec<(u64, Value)> = Vec::new();
    for (group, hashes) in groups.iter().zip(hashes) {
        let mut by_hash: HashMap<String, Vec<&Candidate>> = HashMap::new();
        for (f, h) in group.iter().zip(hashes) {
            if let Some(h) = h {
                by_hash.entry(h).or_default().push(f);
            }
        }
        for mut files in by_hash.into_values() {
            // Large files were only sampled; confirm those up to 16 MB in full.
            let size = files[0].size;
            if files.len() > 1 && size > CHUNK * 2 && size <= VERIFY_MAX && started.elapsed() < budget {
                let mut full: HashMap<String, Vec<&Candidate>> = HashMap::new();
                for f in &files {
                    if let Ok(h) = full_hash(&f.path) {
                        full.entry(h).or_default().push(f);
                    }
                }
                files = full.into_values().max_by_key(Vec::len).unwrap_or_default();
            }
            if files.len() > 1 {
                let wasted = size * (files.len() as u64 - 1);
                results.push((wasted, json!({
                    "size": size, "count": files.len(), "wasted": wasted,
                    "files": files.iter().map(|f| json!({ "path": f.path, "name": f.name })).collect::<Vec<_>>(),
                })));
            }
        }
    }
    report(results.len());
    results.sort_by(|a, b| b.0.cmp(&a.0));
    let total_groups = results.len();
    json!({
        "groups": results.into_iter().take(max_groups).map(|x| x.1).collect::<Vec<_>>(),
        "totalGroups": total_groups, "checked": checked.load(Relaxed), "candidates": total,
        "partial": partial.load(Relaxed), "minSize": 1024, "ms": started.elapsed().as_millis() as u64,
    })
}

fn junk_dir(name: &str) -> Option<&'static str> {
    Some(match name {
        "node_modules" => "Dependency caches",
        ".cache" | "cache" | "caches" => "Caches",
        ".npm" | ".yarn-cache" => "Package-manager caches",
        ".gradle" | "__pycache__" | ".pytest_cache" | ".mypy_cache" => "Build caches",
        "build" | "dist" | "target" | ".next" | ".nuxt" | ".parcel-cache" | "deriveddata" => "Build artifacts",
        "tmp" | "temp" | ".tmp" => "Temporary files",
        "crashdumps" => "Crash dumps",
        _ => return None,
    })
}

fn junk_file(name: &str) -> Option<&'static str> {
    if [".ds_store", "thumbs.db", "desktop.ini"].contains(&name) {
        return Some("System clutter");
    }
    Some(match extension_of(name).as_str() {
        "tmp" | "temp" => "Temporary files",
        "log" => "Log files",
        "bak" | "old" => "Backup files",
        "cache" => "Caches",
        "dmp" => "Crash dumps",
        "crdownload" | "part" | "download" => "Incomplete downloads",
        _ => return None,
    })
}

type Groups = HashMap<&'static str, Vec<(u64, String, String, &'static str)>>;

fn junk_walk(node: &Node, path: &str, groups: &mut Groups) {
    for c in &node.children {
        let p = join(path, &c.name);
        let lower = c.name.to_lowercase();
        if c.dir {
            // A whole junk folder is one item; don't look inside.
            match junk_dir(&lower) {
                Some(label) => groups.entry(label).or_default().push((c.size, p, c.name.clone(), "folder")),
                None => junk_walk(c, &p, groups),
            }
        } else if let Some(label) = junk_file(&lower) {
            groups.entry(label).or_default().push((c.size, p, c.name.clone(), "file"));
        }
    }
}

pub fn find_junk(node: &Node, path: &str) -> Value {
    let mut groups = Groups::new();
    junk_walk(node, path, &mut groups);
    let mut list: Vec<(u64, u64, Value)> = groups
        .into_iter()
        .map(|(label, mut items)| {
            items.sort_by(|a, b| b.0.cmp(&a.0));
            let size: u64 = items.iter().map(|i| i.0).sum();
            let count = items.len() as u64;
            let shown: Vec<Value> = items.iter().take(500).map(|(s, p, n, k)| json!({ "path": p, "name": n, "size": s, "kind": k })).collect();
            (size, count, json!({ "label": label, "totalSize": size, "count": count, "truncated": count > 500, "items": shown }))
        })
        .collect();
    list.sort_by(|a, b| b.0.cmp(&a.0));
    let total_size: u64 = list.iter().map(|x| x.0).sum();
    let total_count: u64 = list.iter().map(|x| x.1).sum();
    json!({ "groups": list.into_iter().map(|x| x.2).collect::<Vec<_>>(), "totalSize": total_size, "totalCount": total_count })
}

pub fn junk_of(scan: &Scan) -> Value {
    find_junk(&scan.root, &scan.root_path)
}
