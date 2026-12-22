//! Shared state: settings, the loaded scan, and saving it.

use crate::store::Store;
use crate::tree::{self, Scan};
use crate::util::{now_ms, resolve};
use crate::{activity, apps, cache, scan};
use notify::Watcher;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

const MAX_SAVED_SCANS: usize = 10;

pub struct Ctx {
    pub app: AppHandle,
    pub store: Store,
    /// Cancel flag of the running scan.
    pub active_scan: Mutex<Option<Arc<AtomicBool>>>,
    /// Last completed scan; shared so long reads don't block edits.
    pub last_scan: Mutex<Option<Arc<Scan>>>,
    /// The "What changed" baseline, loaded lazily, keyed by lowercase root.
    pub previous: Mutex<Option<(String, Arc<Scan>)>>,
    pub organize_batch: Mutex<Option<(Vec<(String, String)>, String)>>,
    pub apps: Mutex<HashMap<String, apps::App>>,
    pub backups: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub dupes: Mutex<Option<Arc<AtomicBool>>>,
    pub running_jobs: Mutex<HashSet<String>>,
    pub watcher: Mutex<Option<notify::RecommendedWatcher>>,
    save_lock: Mutex<()>,
    save_gen: AtomicU64,
}

impl Ctx {
    pub fn new(app: AppHandle) -> Self {
        Ctx {
            app,
            store: Store::load(),
            active_scan: Default::default(),
            last_scan: Default::default(),
            previous: Default::default(),
            organize_batch: Default::default(),
            apps: Default::default(),
            backups: Default::default(),
            dupes: Default::default(),
            running_jobs: Default::default(),
            watcher: Default::default(),
            save_lock: Default::default(),
            save_gen: Default::default(),
        }
    }

    pub fn emit(&self, event: &str, payload: Value) {
        let _ = self.app.emit(event, payload);
    }

    pub fn audit(&self, entry: activity::Entry) {
        let saved = activity::add(entry);
        self.emit("activity:new", saved);
    }

    pub fn notify(&self, title: &str, body: &str) {
        let _ = self.app.notification().builder().title(title).body(body).show();
    }

    pub fn scan(&self) -> Option<Arc<Scan>> {
        self.last_scan.lock().unwrap().clone()
    }

    /// Change the loaded tree (after trash, move, organise) and re-save shortly.
    pub fn edit_scan(self: &Arc<Self>, edit: impl FnOnce(&mut Scan)) {
        {
            let mut guard = self.last_scan.lock().unwrap();
            let Some(arc) = guard.as_mut() else { return };
            let scan = Arc::make_mut(arc);
            edit(scan);
            scan.stats.total_size = scan.root.size;
        }
        let gen = self.save_gen.fetch_add(1, Relaxed) + 1;
        let ctx = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            if ctx.save_gen.load(Relaxed) == gen {
                ctx.save_current(false);
            }
        });
    }

    /// Write the current scan to disk and index it.
    pub fn save_current(&self, rotate: bool) {
        let _one_at_a_time = self.save_lock.lock().unwrap();
        let Some(scan) = self.scan().filter(|s| !s.cancelled) else { return };
        let bytes = match cache::save(&scan, rotate) {
            Ok(b) => b,
            Err(e) => return eprintln!("[moondrive] could not save scan: {e}"),
        };
        if rotate {
            *self.previous.lock().unwrap() = None; // the baseline just changed
        }
        if self.scan().is_none_or(|s| s.root_path != scan.root_path) {
            return; // superseded while writing
        }
        let mut saved = self.store.get("savedScans").as_object().cloned().unwrap_or_default();
        let entry = json!({
            "path": scan.root_path, "savedAt": if scan.saved_at > 0 { scan.saved_at } else { now_ms() },
            "files": scan.stats.files, "totalSize": scan.stats.total_size, "bytes": bytes,
        });
        saved.insert(resolve(&scan.root_path), entry.clone());
        // Keep the most recent few; delete the files of the rest.
        let mut keys: Vec<(String, f64)> = saved.iter().map(|(k, v)| (k.clone(), v["savedAt"].as_f64().unwrap_or(0.0))).collect();
        keys.sort_by(|a, b| b.1.total_cmp(&a.1));
        for (k, _) in keys.into_iter().skip(MAX_SAVED_SCANS) {
            if let Some(v) = saved.remove(&k) {
                cache::remove(v["path"].as_str().unwrap_or(&k));
            }
        }
        self.store.set("savedScans", Value::Object(saved));
        self.store.set("lastOpenedScan", json!(scan.root_path));
        self.emit("scan:saved", entry);
    }

    pub fn open_saved(&self, folder: &str) -> Value {
        let Some(loaded) = cache::load(folder, false) else {
            return json!({ "ok": false, "error": "No saved scan for this folder yet." });
        };
        if self.active_scan.lock().unwrap().is_some() {
            return json!({ "ok": false, "error": "A scan is running." });
        }
        let mut out = tree::serialize_scan(&loaded);
        out["ok"] = json!(true);
        out["saved"] = json!(true);
        out["savedAt"] = json!(loaded.saved_at);
        let root = loaded.root_path.clone();
        *self.last_scan.lock().unwrap() = Some(Arc::new(loaded));
        self.store.set("lastOpenedScan", json!(root));
        self.watch(&root);
        out
    }

    pub fn previous_scan(&self) -> Option<Arc<Scan>> {
        let scan = self.scan()?;
        let key = resolve(&scan.root_path).to_lowercase();
        if let Some((k, s)) = self.previous.lock().unwrap().as_ref() {
            if *k == key {
                return Some(s.clone());
            }
        }
        let loaded = Arc::new(cache::load(&scan.root_path, true)?);
        *self.previous.lock().unwrap() = Some((key, loaded.clone()));
        Some(loaded)
    }

    pub fn scan_options<'a>(
        &self,
        cancel: &'a AtomicBool,
        previous: Option<&'a tree::Node>,
        on_progress: &'a (dyn Fn(Value) + Sync),
        on_subtree: &'a (dyn Fn(&tree::Node, &str) + Sync),
    ) -> scan::Options<'a> {
        scan::Options {
            follow_links: self.store.flag("followSymlinks"),
            skip_system: self.store.on("skipSystemPaths"),
            threads: self.store.get("scanConcurrency").as_f64().unwrap_or(48.0) as usize,
            cancel,
            previous,
            on_progress,
            on_subtree,
        }
    }

    pub fn stop_watch(&self) {
        *self.watcher.lock().unwrap() = None;
    }

    /// Tell the UI when the scanned folder changes (opt-in).
    pub fn watch(&self, root: &str) {
        self.stop_watch();
        if !self.store.flag("watchDrive") {
            return;
        }
        let (tx, rx) = mpsc::channel::<()>();
        let Ok(mut watcher) = notify::recommended_watcher(move |_| {
            let _ = tx.send(());
        }) else {
            return;
        };
        if watcher.watch(std::path::Path::new(root), notify::RecursiveMode::Recursive).is_err() {
            return;
        }
        let (app, root) = (self.app.clone(), root.to_string());
        std::thread::spawn(move || {
            // Report once things go quiet; ends when the watcher is dropped.
            while rx.recv().is_ok() {
                while rx.recv_timeout(Duration::from_millis(1500)).is_ok() {}
                let _ = app.emit("scan:driveChanged", json!({ "path": root }));
            }
        });
        *self.watcher.lock().unwrap() = Some(watcher);
    }
}
