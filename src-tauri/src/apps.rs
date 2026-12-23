//! Installed apps (uninstall) and startup entries.

use crate::msstore;
use crate::proc::{self, cmd, command};
use crate::winget::{parse_ps_json, run_elevated, strip_ansi};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;
use winreg::enums::{RegType, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
use winreg::{RegKey, RegValue};

#[derive(Clone)]
pub struct App {
    pub id: String,
    pub name: String,
    pub version: String,
    pub publisher: String,
    pub install_date: String,
    pub size: u64,
    pub scope: &'static str,
    uninstall: String,
    quiet: String,
}

impl App {
    /// The renderer never sees uninstall command lines.
    pub fn public(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "version": self.version, "publisher": self.publisher,
                "installDate": self.install_date, "size": self.size, "scope": self.scope })
    }
}

pub fn list_installed() -> Vec<App> {
    const UNINSTALL: &str = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
    const WOW: &str = "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
    let mut out: Vec<App> = Vec::new();
    for (hive, path, scope) in [(HKEY_LOCAL_MACHINE, UNINSTALL, "machine"), (HKEY_LOCAL_MACHINE, WOW, "machine"), (HKEY_CURRENT_USER, UNINSTALL, "user")] {
        let Ok(root) = RegKey::predef(hive).open_subkey_with_flags(path, KEY_READ) else { continue };
        for key in root.enum_keys().flatten() {
            let Ok(k) = root.open_subkey_with_flags(&key, KEY_READ) else { continue };
            let text = |n: &str| k.get_value::<String, _>(n).unwrap_or_default();
            let (name, uninstall) = (text("DisplayName"), text("UninstallString"));
            if name.is_empty() || uninstall.is_empty() || k.get_value::<u32, _>("SystemComponent").unwrap_or(0) != 0 {
                continue;
            }
            if !text("ParentKeyName").is_empty() || ["Security Update", "Update Rollup", "Hotfix"].contains(&text("ReleaseType").as_str()) {
                continue;
            }
            out.push(App {
                id: format!("{scope}|{key}"),
                version: text("DisplayVersion"),
                publisher: text("Publisher"),
                install_date: text("InstallDate"),
                size: u64::from(k.get_value::<u32, _>("EstimatedSize").unwrap_or(0)) * 1024,
                quiet: text("QuietUninstallString"),
                name,
                uninstall,
                scope,
            });
        }
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out.dedup_by(|a, b| a.name.eq_ignore_ascii_case(&b.name));
    out
}

fn uninstall_command(app: &App) -> Option<String> {
    static GUID: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\{[0-9A-Fa-f-]{36}\}").unwrap());
    let s = if app.quiet.is_empty() { &app.uninstall } else { &app.quiet };
    if s.is_empty() {
        return None;
    }
    // MSI products: turn the install/repair invocation into a silent uninstall.
    if s.to_lowercase().contains("msiexec") {
        if let Some(g) = GUID.find(s) {
            return Some(format!("msiexec.exe /x {} /quiet /norestart", g.as_str()));
        }
    }
    Some(s.clone())
}

/// fltmc only succeeds when we already run as administrator.
fn is_elevated() -> bool {
    static ELEVATED: LazyLock<bool> = LazyLock::new(|| proc::run(command("fltmc"), 10).code == 0);
    *ELEVATED
}

pub fn uninstall(app: &App, on_line: &dyn Fn(&str)) -> Value {
    let Some(line) = uninstall_command(app) else {
        return json!({ "supported": true, "ok": false, "error": "No uninstall command is registered for this app." });
    };
    // All-users apps need admin rights, and a silent MSI can't ask by itself.
    if app.scope == "machine" && !is_elevated() {
        on_line(&format!("Asking Windows for administrator permission to remove {}…", app.name));
        let code = run_elevated(&line);
        if code == 1223 {
            return json!({ "supported": true, "ok": false, "code": code, "declined": true });
        }
        on_line(&if code == 0 { "Uninstaller finished.".into() } else { format!("Uninstaller exited with code {code}.") });
        return json!({ "supported": true, "ok": code == 0 || code == 3010, "code": code, "restart": code == 3010 });
    }
    let child = match cmd(&format!("chcp 65001 >nul & {line}")).spawn() {
        Ok(c) => c,
        Err(e) => return json!({ "supported": true, "ok": false, "error": e.to_string() }),
    };
    let mut buf: Vec<u8> = Vec::new();
    let res = proc::stream(child, Duration::from_secs(30 * 60), None, &mut |_, chunk| {
        buf.extend_from_slice(chunk);
        while let Some(i) = buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = buf.drain(..=i).collect();
            let text = String::from_utf8_lossy(&raw);
            let clean = strip_ansi(text.trim_end().rsplit('\r').next().unwrap_or(""));
            if !clean.trim().is_empty() {
                on_line(&clean);
            }
        }
    });
    json!({ "supported": true, "ok": res.code == 0, "code": res.code })
}

pub fn list_startup() -> Value {
    let res = proc::powershell(include_str!("list-startup.ps1"), 30);
    if res.code != 0 {
        let msg = if res.stderr.trim().is_empty() { "Could not read startup entries." } else { res.stderr.trim() };
        return json!({ "supported": true, "items": [], "error": msg });
    }
    json!({ "supported": true, "items": parse_ps_json(&res.stdout) })
}

/// Flip the StartupApproved flag, as Task Manager does. Nothing is deleted.
pub fn set_startup(entry: &Value, enable: bool) -> Value {
    let name = entry["name"].as_str().unwrap_or("");
    let location = entry["location"].as_str().unwrap_or("").to_lowercase();
    let folder = location.contains("startup") && !location.contains("\\run");
    let machine = location.starts_with("hklm") || location.contains("common");
    let path = format!(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\{}",
        if folder { "StartupFolder" } else { "Run" }
    );
    if msstore::is_store() && !machine && !name.is_empty() {
        return match msstore::set_user_binary(&path, name, &[if enable { 2 } else { 3 }, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) {
            Ok(()) => json!({ "supported": true, "ok": true }),
            Err(e) => json!({ "supported": true, "ok": false, "error": format!("Could not change this entry ({e}).") }),
        };
    }
    let hive = RegKey::predef(if machine { HKEY_LOCAL_MACHINE } else { HKEY_CURRENT_USER });
    let mut bytes = vec![0u8; 12];
    bytes[0] = if enable { 2 } else { 3 };
    let result = hive.create_subkey(&path).and_then(|(k, _)| k.set_raw_value(name, &RegValue { bytes, vtype: RegType::REG_BINARY }));
    match result {
        Ok(()) if !name.is_empty() => json!({ "supported": true, "ok": true }),
        Ok(()) => json!({ "supported": true, "ok": false, "error": "Unknown startup entry." }),
        Err(e) => json!({ "supported": true, "ok": false,
            "error": format!("Could not change this entry ({e}). Machine-wide entries may require running Moondrive as administrator.") }),
    }
}
