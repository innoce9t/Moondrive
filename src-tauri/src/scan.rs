//! Parallel folder walk. `read_dir` on Windows is FindFirstFile, which already
//! returns sizes and times, so no per-file stat is needed.

use crate::tree::{CatStat, Largest, Node, Scan, Stats};
use crate::util::{basename, join, ms_of, resolve};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashSet};
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::Instant;

const SKIP_DIR_NAMES: [&str; 7] = ["$recycle.bin", "system volume information", "$sysreset", ".trash", ".trashes", ".spotlight-v100", ".fseventsd"];
const LARGEST_CAP: usize = 200;

pub struct Options<'a> {
    pub follow_links: bool,
    pub skip_system: bool,
    pub threads: usize,
    pub cancel: &'a AtomicBool,
    pub previous: Option<&'a Node>,
    pub on_progress: &'a (dyn Fn(Value) + Sync),
    /// Called as each direct child folder of the root finishes.
    pub on_subtree: &'a (dyn Fn(&Node, &str) + Sync),
}

#[derive(Default)]
struct Shared {
    files: AtomicU64,
    dirs: AtomicU64,
    size: AtomicU64,
    errors: AtomicU64,
    reused: AtomicU64,
    by_category: Mutex<BTreeMap<&'static str, CatStat>>,
    largest: Mutex<BinaryHeap<Reverse<(u64, String)>>>,
    floor: AtomicU64,
    emitted: Mutex<Option<Instant>>,
    linked: Mutex<HashSet<String>>,
}

impl Shared {
    fn progress(&self) -> Value {
        json!({
            "files": self.files.load(Relaxed), "dirs": self.dirs.load(Relaxed),
            "totalSize": self.size.load(Relaxed), "errors": self.errors.load(Relaxed),
            "reused": self.reused.load(Relaxed),
        })
    }
    fn tick(&self, opts: &Options) {
        let Ok(mut last) = self.emitted.try_lock() else { return };
        if last.is_some_and(|t| t.elapsed().as_millis() < 120) {
            return;
        }
        *last = Some(Instant::now());
        (opts.on_progress)(self.progress());
    }
    fn add_files(&self, dir_path: &str, children: &[Node]) {
        let mut cats: BTreeMap<&'static str, CatStat> = BTreeMap::new();
        let (mut count, mut bytes) = (0u64, 0u64);
        for f in children.iter().filter(|c| !c.dir) {
            count += 1;
            bytes += f.size;
            let c = cats.entry(f.category()).or_default();
            c.count += 1;
            c.size += f.size;
            if f.size > self.floor.load(Relaxed) {
                let mut heap = self.largest.lock().unwrap();
                heap.push(Reverse((f.size, join(dir_path, &f.name))));
                if heap.len() > LARGEST_CAP {
                    heap.pop();
                }
                if heap.len() == LARGEST_CAP {
                    self.floor.store(heap.peek().map(|r| r.0 .0).unwrap_or(0), Relaxed);
                }
            }
        }
        if count == 0 {
            return;
        }
        self.files.fetch_add(count, Relaxed);
        self.size.fetch_add(bytes, Relaxed);
        let mut all = self.by_category.lock().unwrap();
        for (k, v) in cats {
            let c = all.entry(k).or_default();
            c.count += v.count;
            c.size += v.size;
        }
    }
    /// Count a subtree reused from the previous scan (in memory only).
    fn absorb(&self, node: &Node, path: &str) {
        self.dirs.fetch_add(1, Relaxed);
        self.add_files(path, &node.children);
        for c in node.children.iter().filter(|c| c.dir) {
            self.absorb(c, &join(path, &c.name));
        }
    }
}

fn walk(path: &str, name: String, mtime: f64, depth: usize, prev: Option<&Node>, shared: &Shared, opts: &Options) -> Node {
    let mut node = Node { name, dir: true, mtime, ..Node::default() };
    if opts.cancel.load(Relaxed) {
        return node;
    }
    shared.dirs.fetch_add(1, Relaxed);
    let entries = match fs::read_dir(path) {
        Ok(rd) => rd,
        Err(_) => {
            shared.errors.fetch_add(1, Relaxed);
            node.error = true;
            return node;
        }
    };

    let mut subdirs: Vec<(String, String, f64)> = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            shared.errors.fetch_add(1, Relaxed);
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(mut meta) = entry.metadata() else {
            shared.errors.fetch_add(1, Relaxed);
            continue;
        };
        let link = meta.file_type().is_symlink();
        if link {
            if !opts.follow_links {
                continue;
            }
            match fs::metadata(entry.path()) {
                Ok(m) => meta = m,
                Err(_) => continue,
            }
        }
        if meta.is_dir() {
            if opts.skip_system && SKIP_DIR_NAMES.contains(&name.to_lowercase().as_str()) {
                continue;
            }
            let child_path = join(path, &name);
            if link {
                // A link can point back up the tree; visit each target once.
                let Ok(real) = fs::canonicalize(&child_path) else { continue };
                if depth > 64 || !shared.linked.lock().unwrap().insert(real.to_string_lossy().to_lowercase()) {
                    continue;
                }
            }
            subdirs.push((child_path, name, ms_of(meta.modified())));
        } else if meta.is_file() {
            let size = meta.len();
            node.children.push(Node {
                name,
                size,
                alloc: size,
                mtime: ms_of(meta.modified()),
                atime: ms_of(meta.accessed()),
                ..Node::default()
            });
        }
    }
    shared.add_files(path, &node.children);
    shared.tick(opts);

    let dirs: Vec<Node> = subdirs
        .into_par_iter()
        .map(|(child_path, name, mtime)| {
            let old = prev.and_then(|p| p.children.iter().find(|c| c.dir && c.name == name));
            let child = match old {
                Some(old) if old.mtime == mtime => {
                    shared.reused.fetch_add(1, Relaxed);
                    shared.absorb(old, &child_path);
                    old.clone()
                }
                _ => walk(&child_path, name, mtime, depth + 1, old, shared, opts),
            };
            if depth == 0 && !opts.cancel.load(Relaxed) {
                (opts.on_subtree)(&child, &child_path);
            }
            child
        })
        .collect();

    node.children.extend(dirs);
    node.size = node.children.iter().map(|c| c.size).sum();
    node.children.sort_by(|a, b| b.size.cmp(&a.size));
    node
}

pub fn run(root: &str, opts: &Options) -> Result<Scan, String> {
    let root = resolve(root);
    let meta = fs::metadata(&root).map_err(|_| format!("Cannot access {root}"))?;
    if !meta.is_dir() {
        return Err(format!("{root} is not a folder"));
    }
    let shared = Shared::default();
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(opts.threads.clamp(4, 64))
        .stack_size(8 << 20)
        .build()
        .map_err(|e| e.to_string())?;
    let node = pool.install(|| walk(&root, basename(&root), ms_of(meta.modified()), 0, opts.previous, &shared, opts));
    (opts.on_progress)(shared.progress());

    let heap = std::mem::take(&mut *shared.largest.lock().unwrap());
    let largest = heap.into_sorted_vec().into_iter().map(|Reverse((size, path))| Largest { path, size }).collect();
    let by_category = std::mem::take(&mut *shared.by_category.lock().unwrap());
    let stats = Stats {
        files: shared.files.load(Relaxed),
        dirs: shared.dirs.load(Relaxed),
        total_size: node.size,
        total_allocated: node.size,
        errors: shared.errors.load(Relaxed),
        reused: shared.reused.load(Relaxed),
        by_category: by_category.into_iter().map(|(k, v)| (k.to_string(), v)).collect(),
        largest,
    };
    Ok(Scan { root_path: root, root: node, stats, cancelled: opts.cancel.load(Relaxed), saved_at: 0 })
}
