//! What changed between two scans of the same folder. Only folders whose size,
//! item count or time changed are opened.

use crate::tree::{find, Node, Scan};
use crate::util::join;
use serde_json::{json, Value};
use std::collections::HashMap;

const TOP: usize = 100;

/// The largest entries by |metric|, without keeping huge lists around.
#[derive(Default)]
struct Top(Vec<(u64, Value)>);

impl Top {
    fn push(&mut self, metric: i64, item: Value) {
        self.0.push((metric.unsigned_abs(), item));
        if self.0.len() > TOP * 4 {
            self.trim();
        }
    }
    fn trim(&mut self) {
        self.0.sort_by(|a, b| b.0.cmp(&a.0));
        self.0.truncate(TOP);
    }
    fn finish(mut self) -> Vec<Value> {
        self.trim();
        self.0.into_iter().map(|x| x.1).collect()
    }
}

fn brief(n: &Node, path: &str) -> Value {
    json!({ "name": n.name, "path": path, "type": n.kind(), "size": n.size, "category": n.category(), "mtimeMs": n.mtime })
}

fn with_delta(n: &Node, path: &str, before: u64) -> Value {
    let mut v = brief(n, path);
    v["before"] = json!(before);
    v["delta"] = json!(n.size as i64 - before as i64);
    v
}

#[derive(Default)]
struct Diff {
    added: Top,
    removed: Top,
    grown: Top,
    shrunk: Top,
    folders: Top,
    added_count: u64,
    added_bytes: u64,
    removed_count: u64,
    removed_bytes: u64,
    grown_count: u64,
    shrunk_count: u64,
    modified_count: u64,
}

impl Diff {
    fn gone(&mut self, o: &Node, path: &str) {
        self.removed_count += o.file_count();
        self.removed_bytes += o.size;
        self.removed.push(o.size as i64, brief(o, path));
    }
    fn walk(&mut self, o: &Node, n: &Node, path: &str) {
        let mut old: HashMap<String, &Node> = o.children.iter().map(|c| (c.name.to_lowercase(), c)).collect();
        for nc in &n.children {
            let p = join(path, &nc.name);
            let oc = old.remove(&nc.name.to_lowercase());
            let Some(oc) = oc.filter(|c| c.dir == nc.dir) else {
                if let Some(oc) = oc {
                    self.gone(oc, &join(path, &oc.name));
                }
                self.added_count += nc.file_count();
                self.added_bytes += nc.size;
                self.added.push(nc.size as i64, brief(nc, &p));
                continue;
            };
            let d = nc.size as i64 - oc.size as i64;
            let touched = (nc.mtime - oc.mtime).abs() > 2000.0;
            if !nc.dir {
                if d > 0 {
                    self.grown_count += 1;
                    self.grown.push(d, with_delta(nc, &p, oc.size));
                } else if d < 0 {
                    self.shrunk_count += 1;
                    self.shrunk.push(d, with_delta(nc, &p, oc.size));
                } else if touched {
                    self.modified_count += 1;
                }
                continue;
            }
            if d == 0 && nc.children.len() == oc.children.len() && !touched {
                continue;
            }
            if d != 0 {
                self.folders.push(d, with_delta(nc, &p, oc.size));
            }
            self.walk(oc, nc, &p);
        }
        for oc in old.into_values() {
            self.gone(oc, &join(path, &oc.name));
        }
    }
}

pub fn diff_trees(old: &Scan, new: &Scan) -> Value {
    let mut d = Diff::default();
    d.walk(&old.root, &new.root, &new.root_path);
    json!({
        "added": d.added.finish(), "removed": d.removed.finish(), "grown": d.grown.finish(),
        "shrunk": d.shrunk.finish(), "folders": d.folders.finish(),
        "totals": {
            "addedCount": d.added_count, "addedBytes": d.added_bytes,
            "removedCount": d.removed_count, "removedBytes": d.removed_bytes,
            "grownCount": d.grown_count, "shrunkCount": d.shrunk_count, "modifiedCount": d.modified_count,
        },
    })
}

/// Every child of `folder` with its size before and after; unchanged ones left out.
pub fn child_changes(old: &Scan, new: &Scan, folder: &str) -> Vec<Value> {
    struct Row<'a> {
        name: &'a str,
        dir: bool,
        path: String,
        before: u64,
        after: u64,
        status: &'static str,
    }
    let o = find(old, folder);
    let n = find(new, folder);
    let mut rows: HashMap<String, Row> = HashMap::new();
    let mut old_kids: HashMap<String, usize> = HashMap::new();
    if let Some((o, path)) = &o {
        for c in &o.children {
            let k = c.name.to_lowercase();
            old_kids.insert(k.clone(), c.children.len());
            rows.insert(k, Row { name: &c.name, dir: c.dir, path: join(path, &c.name), before: c.size, after: 0, status: "removed" });
        }
    }
    if let Some((n, path)) = &n {
        for c in &n.children {
            let k = c.name.to_lowercase();
            match rows.get_mut(&k) {
                Some(r) if r.dir == c.dir => {
                    r.after = c.size;
                    r.path = join(path, &c.name);
                    let same_count = !c.dir || old_kids.get(&k) == Some(&c.children.len());
                    r.status = if c.size == r.before && same_count { "same" } else { "changed" };
                }
                existing => {
                    let key = if existing.is_some() { format!("{k}:new") } else { k };
                    rows.insert(key, Row { name: &c.name, dir: c.dir, path: join(path, &c.name), before: 0, after: c.size, status: "added" });
                }
            }
        }
    }
    let mut out: Vec<Row> = rows.into_values().filter(|r| r.status != "same").collect();
    out.sort_by_key(|r| std::cmp::Reverse((r.after as i64 - r.before as i64).unsigned_abs()));
    out.into_iter()
        .take(300)
        .map(|r| json!({
            "name": r.name, "type": if r.dir { "dir" } else { "file" }, "path": r.path,
            "before": r.before, "after": r.after, "status": r.status, "delta": r.after as i64 - r.before as i64,
        }))
        .collect()
}
