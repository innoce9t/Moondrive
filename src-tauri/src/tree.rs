//! The scan tree. Only names are stored; paths, extensions and categories are
//! derived when needed, which keeps a multi-million-file drive small in memory.

use crate::util::{basename, join, resolve, with_sep};
use regex::Regex;
use serde::de::{self, Deserializer, SeqAccess, Visitor};
use serde::ser::{SerializeSeq, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fmt;

#[derive(Clone, Default)]
pub struct Node {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: f64,
    pub atime: f64,
    pub alloc: u64,
    pub error: bool,
    pub children: Vec<Node>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct CatStat {
    pub count: u64,
    pub size: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Largest {
    pub path: String,
    pub size: u64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Stats {
    pub files: u64,
    pub dirs: u64,
    pub total_size: u64,
    pub total_allocated: u64,
    pub errors: u64,
    pub reused: u64,
    pub by_category: BTreeMap<String, CatStat>,
    pub largest: Vec<Largest>,
}

#[derive(Clone)]
pub struct Scan {
    pub root_path: String,
    pub root: Node,
    pub stats: Stats,
    pub cancelled: bool,
    pub saved_at: u64,
}

pub fn extension_of(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn categorize(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" | "png" | "gif" | "bmp" | "tiff" | "tif" | "webp" | "svg" | "heic" | "raw" | "cr2" | "nef" | "ico" => "image",
        "mp4" | "mkv" | "mov" | "avi" | "wmv" | "flv" | "webm" | "m4v" | "mpg" | "mpeg" | "3gp" => "video",
        "mp3" | "wav" | "flac" | "aac" | "ogg" | "m4a" | "wma" | "aiff" | "opus" => "audio",
        "pdf" | "doc" | "docx" | "txt" | "rtf" | "odt" | "xls" | "xlsx" | "ppt" | "pptx" | "csv" | "md" | "pages" | "key" | "numbers" | "epub" => "document",
        "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "iso" | "dmg" | "pkg" | "deb" | "rpm" => "archive",
        "js" | "ts" | "jsx" | "tsx" | "py" | "java" | "c" | "cpp" | "h" | "hpp" | "cs" | "go" | "rs" | "rb" | "php" | "html" | "css" | "json" | "xml" | "yml" | "yaml" | "sh" | "sql" | "swift" | "kt" => "code",
        "exe" | "msi" | "app" | "bin" | "apk" | "jar" | "bat" | "cmd" | "com" => "executable",
        _ => "other",
    }
}

impl Node {
    pub fn category(&self) -> &'static str {
        if self.dir {
            "folder"
        } else {
            categorize(&extension_of(&self.name))
        }
    }
    pub fn kind(&self) -> &'static str {
        if self.dir {
            "dir"
        } else {
            "file"
        }
    }
    pub fn file_count(&self) -> u64 {
        if !self.dir {
            return 1;
        }
        self.children.iter().map(Node::file_count).sum()
    }
}

/// Everything the UI needs to draw one node, without its children.
pub fn shallow(n: &Node, path: &str) -> Value {
    let mut v = json!({
        "name": n.name,
        "path": path,
        "type": n.kind(),
        "size": n.size,
        "ext": if n.dir { String::new() } else { extension_of(&n.name) },
        "category": n.category(),
        "mtimeMs": n.mtime,
        "childCount": n.children.len(),
        "hasChildren": n.dir && !n.children.is_empty(),
    });
    if !n.dir {
        v["atimeMs"] = json!(n.atime);
        v["allocSize"] = json!(n.alloc);
    }
    v
}

pub fn shallow_children(n: &Node, path: &str) -> Vec<Value> {
    n.children.iter().map(|c| shallow(c, &join(path, &c.name))).collect()
}

pub fn serialize_scan(s: &Scan) -> Value {
    let mut stats = serde_json::to_value(&s.stats).unwrap_or_default();
    stats["largest"] = json!(s.stats.largest.iter().take(50).collect::<Vec<_>>());
    json!({
        "root": shallow(&s.root, &s.root_path),
        "children": shallow_children(&s.root, &s.root_path),
        "stats": stats,
        "cancelled": s.cancelled,
    })
}

/// Child indexes leading from the root to `target`, plus the node's real path.
pub fn locate(scan: &Scan, target: &str) -> Option<(Vec<usize>, String)> {
    let root = resolve(&scan.root_path);
    let want = resolve(target);
    if want.to_lowercase() == root.to_lowercase() {
        return Some((Vec::new(), scan.root_path.clone()));
    }
    let prefix = with_sep(&root).to_lowercase();
    if !want.to_lowercase().starts_with(&prefix) {
        return None;
    }
    let rest: String = want.chars().skip(prefix.chars().count()).collect();
    let mut node = &scan.root;
    let mut path = scan.root_path.clone();
    let mut idx = Vec::new();
    for part in rest.split('\\').filter(|p| !p.is_empty()) {
        let lower = part.to_lowercase();
        let i = node
            .children
            .iter()
            .position(|c| c.name == part)
            .or_else(|| node.children.iter().position(|c| c.name.to_lowercase() == lower))?;
        node = &node.children[i];
        path = join(&path, &node.name);
        idx.push(i);
    }
    Some((idx, path))
}

pub fn find<'a>(scan: &'a Scan, target: &str) -> Option<(&'a Node, String)> {
    let (idx, path) = locate(scan, target)?;
    Some((idx.iter().fold(&scan.root, |n, &i| &n.children[i]), path))
}

/// Run `edit` on the node at `idx`, then shift every ancestor's size by the change.
pub fn edit_at<R>(node: &mut Node, idx: &[usize], edit: impl FnOnce(&mut Node) -> R) -> R {
    let before;
    let result;
    let after;
    match idx.split_first() {
        None => return edit(node),
        Some((&i, rest)) => {
            before = node.children[i].size;
            result = edit_at(&mut node.children[i], rest, edit);
            after = node.children[i].size;
        }
    }
    node.size = (node.size + after).saturating_sub(before);
    result
}

/// Remove `target` from the loaded scan.
pub fn remove(scan: &mut Scan, target: &str) {
    let Some((mut idx, _)) = locate(scan, target) else { return };
    let Some(last) = idx.pop() else { return };
    edit_at(&mut scan.root, &idx, |parent| {
        let gone = parent.children.remove(last);
        parent.size = parent.size.saturating_sub(gone.size);
    });
}

pub fn rename(scan: &mut Scan, from: &str, to: &str) {
    let Some((idx, _)) = locate(scan, from) else { return };
    if idx.is_empty() {
        return;
    }
    edit_at(&mut scan.root, &idx, |n| n.name = basename(to));
}

/// `*` and `?` wildcards, matched against the whole (lowercase) name.
pub fn wildcard(q: &str) -> Option<Regex> {
    if !q.contains(['*', '?']) {
        return None;
    }
    let body = regex::escape(q).replace("\\*", ".*").replace("\\?", ".");
    Regex::new(&format!("^{body}$")).ok()
}

/// Depth-first visit of every node below `node`, with each node's parent path.
pub fn walk<'a>(node: &'a Node, path: &str, f: &mut dyn FnMut(&'a Node, &str)) {
    for c in &node.children {
        f(c, path);
        if c.dir && !c.children.is_empty() {
            walk(c, &join(path, &c.name), f);
        }
    }
}

/// Name search over the loaded scan (no disk access). Best matches first.
pub fn search(scan: &Scan, query: &str, limit: usize) -> Value {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return json!({ "ok": true, "results": [], "total": 0 });
    }
    let glob = wildcard(&q);
    let mut hits: Vec<(u8, &Node, String)> = Vec::new();
    let mut total = 0u64;
    walk(&scan.root, &scan.root_path, &mut |n, parent| {
        let name = n.name.to_lowercase();
        let rank = match &glob {
            Some(re) => re.is_match(&name).then_some(2),
            None if name == q => Some(0),
            None if name.starts_with(&q) => Some(1),
            None => name.contains(&q).then_some(2),
        };
        if let Some(rank) = rank {
            total += 1;
            if hits.len() < 2000 {
                hits.push((rank, n, parent.to_string()));
            }
        }
    });
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.dir.cmp(&a.1.dir)).then(b.1.size.cmp(&a.1.size)));
    let results: Vec<Value> = hits
        .iter()
        .take(limit.clamp(1, 200))
        .map(|(_, n, parent)| {
            let mut v = shallow(n, &join(parent, &n.name));
            v["parent"] = json!(parent);
            v
        })
        .collect();
    json!({ "ok": true, "total": total, "results": results })
}

/// Folders that would benefit most from organising: lots of loose files.
pub fn organize_candidates(scan: &Scan) -> Value {
    let skip: HashSet<&str> = ["node_modules", ".git", "dist", "build", "out", "target", "cache", ".cache", "caches", "__pycache__", "venv", ".venv", "vendor", "packages", "bin", "obj", "src", "lib", "assets", "public"].into();
    let markers = ["package.json", ".git", "cargo.toml", "pyproject.toml", "go.mod", ".sln", "pom.xml"];
    let mut out: Vec<(f64, Value)> = Vec::new();
    let mut stack = vec![(&scan.root, scan.root_path.clone(), true)];
    while let Some((n, path, is_root)) = stack.pop() {
        let name = n.name.to_lowercase();
        if !is_root && (skip.contains(name.as_str()) || name.starts_with('.') || name.starts_with('$')) {
            continue;
        }
        if n.children.iter().any(|c| markers.contains(&c.name.to_lowercase().as_str())) {
            continue; // code projects have their own structure
        }
        let (mut files, mut dirs, mut loose, mut user_files) = (0u64, 0u64, 0u64, 0u64);
        let mut cats: Vec<&str> = Vec::new();
        for c in &n.children {
            if c.dir {
                dirs += 1;
                stack.push((c, join(&path, &c.name), false));
            } else {
                files += 1;
                loose += c.size;
                let cat = c.category();
                if !cats.contains(&cat) {
                    cats.push(cat);
                }
                if ["document", "image", "video", "audio", "archive"].contains(&cat) {
                    user_files += 1;
                }
            }
        }
        if user_files < 8 || crate::organize::blocked_reason(&path).is_some() {
            continue;
        }
        let score = user_files as f64 * (1.0 + cats.len() as f64 / 2.0);
        let title = if n.name.is_empty() { &path } else { &n.name };
        out.push((score, json!({
            "path": path, "name": title, "size": n.size, "files": files, "dirs": dirs, "looseBytes": loose,
            "kinds": cats.iter().take(6).collect::<Vec<_>>(), "score": score,
        })));
    }
    out.sort_by(|a, b| b.0.total_cmp(&a.0));
    json!({ "ok": true, "root": scan.root_path, "folders": out.into_iter().take(30).map(|x| x.1).collect::<Vec<_>>() })
}

// ---- compact on-disk form (same as the Electron app) ----------------------
//   file: [name, size, mtimeMs, atimeMs, allocSize?]
//   dir:  [name, mtimeMs, [children...], error?]

impl Serialize for Node {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(None)?;
        seq.serialize_element(&self.name)?;
        if self.dir {
            seq.serialize_element(&self.mtime)?;
            seq.serialize_element(&self.children)?;
            if self.error {
                seq.serialize_element(&1)?;
            }
        } else {
            seq.serialize_element(&self.size)?;
            seq.serialize_element(&self.mtime)?;
            seq.serialize_element(&self.atime)?;
            if self.alloc != self.size {
                seq.serialize_element(&self.alloc)?;
            }
        }
        seq.end()
    }
}

/// The third element tells the two shapes apart: a list means a folder.
enum Third {
    Time(f64),
    Children(Vec<Node>),
}

impl<'de> Deserialize<'de> for Third {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Third;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a time or a child list")
            }
            fn visit_f64<E>(self, v: f64) -> Result<Third, E> {
                Ok(Third::Time(v))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Third, E> {
                Ok(Third::Time(v as f64))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Third, E> {
                Ok(Third::Time(v as f64))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Third, A::Error> {
                let mut out = Vec::new();
                while let Some(n) = seq.next_element::<Node>()? {
                    out.push(n);
                }
                Ok(Third::Children(out))
            }
        }
        d.deserialize_any(V)
    }
}

impl<'de> Deserialize<'de> for Node {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Node;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a scan node")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Node, A::Error> {
                let missing = || de::Error::custom("short scan node");
                let name: String = seq.next_element()?.ok_or_else(missing)?;
                let second: f64 = seq.next_element()?.ok_or_else(missing)?;
                let mut n = Node { name, ..Node::default() };
                match seq.next_element::<Third>()?.ok_or_else(missing)? {
                    Third::Children(children) => {
                        n.dir = true;
                        n.mtime = second;
                        n.size = children.iter().map(|c| c.size).sum();
                        n.children = children;
                        n.error = seq.next_element::<de::IgnoredAny>()?.is_some();
                    }
                    Third::Time(mtime) => {
                        n.size = second as u64;
                        n.mtime = mtime;
                        n.atime = seq.next_element()?.unwrap_or(0.0);
                        n.alloc = seq.next_element::<f64>()?.map(|a| a as u64).unwrap_or(n.size);
                    }
                }
                Ok(n)
            }
        }
        d.deserialize_seq(V)
    }
}

/// Like `walk`, but hands over each node's full path.
pub fn join_search(node: &Node, path: &str, f: &mut dyn FnMut(&Node, String)) {
    walk(node, path, &mut |n, parent| f(n, join(parent, &n.name)));
}
