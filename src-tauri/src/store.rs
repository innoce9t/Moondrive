//! Settings (same JSON file as the Electron app) and the sandbox gate.

use crate::util::{data_dir, resolve, with_sep};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub struct Store {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
}

fn defaults() -> Value {
    json!({
        "allowedFolders": [], "aiProvider": "gemini", "geminiApiKey": "", "geminiModel": "gemini-flash-latest",
        "chatgptModel": "", "chatgptModels": [], "chatgptAuth": null, "fastWindowsScan": true,
        "motionPreference": "system", "followSymlinks": false, "scanConcurrency": 48, "sameDeviceOnly": false,
        "skipSystemPaths": true, "dedupHardlinks": true, "fastRescan": false, "useWorkers": false,
        "watchDrive": false, "graphSpacing": 1, "savedScans": {}, "lastOpenedScan": null, "scanHistory": [],
        "keepInTray": true, "startWithWindows": false, "trayHintShown": false, "scanSchedules": [], "backups": [],
    })
}

impl Store {
    pub fn load() -> Self {
        let path = data_dir().join("moondrive-settings.json");
        let mut data = defaults().as_object().cloned().unwrap_or_default();
        if let Some(saved) = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Map<String, Value>>(&t).ok()) {
            data.extend(saved);
        }
        Store { path, data: Mutex::new(data) }
    }

    fn save(&self, data: &Map<String, Value>) {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let tmp = self.path.with_extension("json.tmp");
        let Ok(text) = serde_json::to_string_pretty(data) else { return };
        if fs::write(&tmp, text).and_then(|_| fs::rename(&tmp, &self.path)).is_err() {
            eprintln!("[moondrive] could not save settings");
        }
    }

    pub fn get(&self, key: &str) -> Value {
        self.data.lock().unwrap().get(key).cloned().unwrap_or(Value::Null)
    }
    pub fn get_str(&self, key: &str) -> String {
        self.get(key).as_str().unwrap_or("").to_string()
    }
    /// On unless explicitly set to false.
    pub fn on(&self, key: &str) -> bool {
        self.get(key).as_bool() != Some(false)
    }
    pub fn flag(&self, key: &str) -> bool {
        self.get(key).as_bool() == Some(true)
    }
    pub fn list(&self, key: &str) -> Vec<Value> {
        self.get(key).as_array().cloned().unwrap_or_default()
    }

    pub fn set(&self, key: &str, value: Value) {
        let mut data = self.data.lock().unwrap();
        data.insert(key.to_string(), value);
        self.save(&data);
    }

    /// Read-modify-write of a list without losing concurrent changes.
    pub fn update_list(&self, key: &str, f: impl FnOnce(&mut Vec<Value>)) {
        let mut data = self.data.lock().unwrap();
        let mut list = data.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        f(&mut list);
        data.insert(key.to_string(), Value::Array(list));
        self.save(&data);
    }

    /// What the UI may see: OAuth tokens never leave the backend.
    pub fn public(&self) -> Value {
        let mut data = self.data.lock().unwrap().clone();
        let auth = data.remove("chatgptAuth").unwrap_or(Value::Null);
        let field = |k: &str| auth.get(k).cloned().unwrap_or(Value::Null);
        data.insert("chatgptConnected".into(), json!(field("access_token").as_str().is_some_and(|s| !s.is_empty())));
        data.insert("chatgptEmail".into(), field("email"));
        data.insert("chatgptPlan".into(), field("plan"));
        // API keys for the other providers stay in the backend too.
        data.remove("aiKeys");
        Value::Object(data)
    }

    pub fn allowed_folders(&self) -> Vec<String> {
        self.list("allowedFolders").iter().filter_map(|v| v.as_str().map(String::from)).collect()
    }
    pub fn add_folder(&self, folder: &str) -> Vec<String> {
        let norm = resolve(folder);
        self.update_list("allowedFolders", |list| {
            if !list.iter().any(|v| v.as_str() == Some(&norm)) {
                list.push(json!(norm));
            }
        });
        self.allowed_folders()
    }
    pub fn remove_folder(&self, folder: &str) -> Vec<String> {
        let norm = resolve(folder);
        self.update_list("allowedFolders", |list| list.retain(|v| v.as_str() != Some(&norm)));
        self.allowed_folders()
    }

    /// The single choke point for every filesystem change: the path must be a
    /// granted folder or inside one.
    pub fn is_allowed(&self, target: &str) -> bool {
        if target.trim().is_empty() {
            return false;
        }
        let t = resolve(target);
        self.allowed_folders().iter().any(|a| {
            let a = resolve(a);
            t == a || t.starts_with(&with_sep(&a))
        })
    }
}
