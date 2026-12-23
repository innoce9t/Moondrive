//! Scheduled scans and backups, plus the tray menu that lists them.

use crate::ctx::Ctx;
use crate::util::now_ms;
use crate::{activity, backup, msstore, scheduler, winget};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager};

const LISTS: [(&str, &str); 2] = [("scan", "scanSchedules"), ("backup", "backups")];

/// (key, kind, item) for every scheduled thing.
fn jobs(ctx: &Ctx) -> Vec<(String, &'static str, Value)> {
    LISTS
        .iter()
        .flat_map(|(kind, list)| {
            ctx.store.list(list).into_iter().map(move |item| (format!("{kind}:{}", item["id"].as_str().unwrap_or("")), *kind, item))
        })
        .collect()
}

fn update_job(ctx: &Ctx, key: &str, patch: Value) {
    let Some((kind, id)) = key.split_once(':') else { return };
    let list = if kind == "scan" { "scanSchedules" } else { "backups" };
    ctx.store.update_list(list, |items| {
        for item in items.iter_mut().filter(|x| x["id"] == id) {
            if let (Some(item), Some(patch)) = (item.as_object_mut(), patch.as_object()) {
                item.extend(patch.clone());
            }
        }
    });
    ctx.emit("schedules:changed", json!({}));
    refresh_tray(ctx);
}

pub fn run_backup(ctx: &Ctx, set: &Value, scheduled: bool) -> Value {
    let id = set["id"].as_str().unwrap_or("").to_string();
    let name = set["name"].as_str().unwrap_or("").to_string();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut running = ctx.backups.lock().unwrap();
        if running.contains_key(&id) {
            return json!({ "ok": false, "error": "This backup is already running." });
        }
        running.insert(id.clone(), cancel.clone());
    }
    ctx.emit("backup:progress", json!({ "id": id, "running": true, "files": 0, "bytesCopied": 0 }));
    let result = backup::run(set, &cancel, &|mut p| {
        p["id"] = json!(id);
        p["running"] = json!(true);
        ctx.emit("backup:progress", p);
    });
    ctx.backups.lock().unwrap().remove(&id);
    match result {
        Ok(res) => {
            ctx.emit("backup:progress", json!({ "id": id, "running": false, "result": res }));
            let cancelled = res["cancelled"] == true;
            let summary = res["summary"].as_str().or_else(|| res["error"].as_str()).unwrap_or("").to_string();
            ctx.audit(activity::Entry {
                kind: "backup",
                action: if cancelled { "Backup cancelled" } else if scheduled { "Scheduled backup ran" } else { "Backup ran" }.into(),
                target: format!("{name} ({} → {})", set["source"].as_str().unwrap_or(""), set["dest"].as_str().unwrap_or("")),
                ok: res["ok"] == true || cancelled,
                summary: summary.clone(),
                ..Default::default()
            });
            let hidden = ctx.app.get_webview_window("main").is_none_or(|w| !w.is_visible().unwrap_or(false));
            if res["ok"] == true {
                if scheduled || hidden {
                    ctx.notify(&format!("Backup “{name}” finished"), &summary);
                }
            } else if !cancelled {
                ctx.notify(&format!("Backup “{name}” failed"), &summary);
            }
            res
        }
        Err(e) => {
            ctx.emit("backup:progress", json!({ "id": id, "running": false, "result": { "ok": false, "error": e } }));
            ctx.notify(&format!("Backup “{name}” failed"), &e);
            ctx.audit(activity::Entry { kind: "backup", action: "Backup failed".into(), target: name, ok: false, summary: e.clone(), ..Default::default() });
            json!({ "ok": false, "error": e })
        }
    }
}

/// Run one job now and record the outcome. Progress arrives via events.
pub fn run_now(ctx: &Arc<Ctx>, key: &str) {
    let Some((key, kind, item)) = jobs(ctx).into_iter().find(|j| j.0 == key) else { return };
    if !ctx.running_jobs.lock().unwrap().insert(key.clone()) {
        return;
    }
    let ctx = ctx.clone();
    std::thread::spawn(move || {
        let started = now_ms();
        let result = if kind == "scan" {
            let path = item["path"].as_str().unwrap_or("");
            if ctx.store.is_allowed(path) {
                // The window's scan queue runs it (after any scan in progress).
                ctx.emit("schedule:scan", json!({ "path": path }));
                ctx.audit(activity::Entry { kind: "schedule", action: "Scheduled scan started".into(), target: path.into(), ok: true, ..Default::default() });
                json!({ "ok": true, "summary": "Scan started" })
            } else {
                json!({ "ok": false, "error": "folder is no longer granted" })
            }
        } else {
            run_backup(&ctx, &item, true)
        };
        ctx.running_jobs.lock().unwrap().remove(&key);
        let failed = result["ok"] == false;
        let message = if failed {
            format!("Failed: {}", result["error"].as_str().unwrap_or("error"))
        } else {
            result["summary"].as_str().unwrap_or("Done").to_string()
        };
        update_job(&ctx, &key, json!({
            "lastRun": started, "lastResult": message, "lastOk": !failed, "missed": false,
            "nextRun": scheduler::next_run(&item["schedule"], now_ms(), Some(started)),
        }));
    });
}

pub fn start_scheduler(ctx: Arc<Ctx>) {
    // Missed while closed: run once, a minute after launch.
    let now = now_ms();
    for (key, _, item) in jobs(&ctx) {
        if scheduler::clean(&item["schedule"])["enabled"] != true {
            continue;
        }
        match item["nextRun"].as_f64().map(|n| n as u64).filter(|n| *n > 0) {
            Some(next) if next < now => update_job(&ctx, &key, json!({ "nextRun": now + 60_000, "missed": true })),
            Some(_) => {}
            None => update_job(&ctx, &key, json!({ "nextRun": scheduler::next_run(&item["schedule"], now, item["lastRun"].as_u64()) })),
        }
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        loop {
            let now = now_ms();
            let due: Vec<String> = jobs(&ctx)
                .into_iter()
                .filter(|(_, _, item)| {
                    item["nextRun"].as_f64().is_some_and(|n| n > 0.0 && n <= now as f64) && scheduler::clean(&item["schedule"])["enabled"] == true
                })
                .map(|(key, _, _)| key)
                .collect();
            // With both versions installed, only the GitHub one runs schedules.
            if !due.is_empty() && !msstore::other_copy() {
                for key in due {
                    run_now(&ctx, &key);
                }
            }
            std::thread::sleep(Duration::from_secs(30));
        }
    });
}

pub fn tray_menu(app: &AppHandle, ctx: &Ctx) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    let item = |id: &str, label: &str, enabled: bool| MenuItem::with_id(app, id, label, enabled, None::<&str>);
    menu.append(&item("open", "Open Moondrive", true)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let mut next: Vec<(f64, String)> = jobs(ctx)
        .iter()
        .filter_map(|(_, kind, j)| {
            let at = j["nextRun"].as_f64().filter(|n| *n > 0.0)?;
            let label = if *kind == "scan" { format!("Scan {}", j["path"].as_str()?) } else { format!("Back up {}", j["name"].as_str()?) };
            Some((at, label))
        })
        .collect();
    next.sort_by(|a, b| a.0.total_cmp(&b.0));
    if !next.is_empty() {
        menu.append(&item("heading", "Next scheduled", false)?)?;
        for (i, (at, label)) in next.iter().take(3).enumerate() {
            let when = chrono::DateTime::from_timestamp_millis(*at as i64)
                .map(|d| d.with_timezone(&chrono::Local).format("%d %b %H:%M").to_string())
                .unwrap_or_default();
            menu.append(&item(&format!("next{i}"), &format!("{label} — {when}"), false)?)?;
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    let backups = ctx.store.list("backups");
    if !backups.is_empty() {
        let sub = Submenu::new(app, "Back up now", true)?;
        for b in &backups {
            sub.append(&item(&format!("backup:{}", b["id"].as_str().unwrap_or("")), b["name"].as_str().unwrap_or("Backup"), true)?)?;
        }
        menu.append(&sub)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&item("quit", "Quit Moondrive", true)?)?;
    Ok(menu)
}

pub fn refresh_tray(ctx: &Ctx) {
    if let (Some(tray), Ok(menu)) = (ctx.app.tray_by_id("main"), tray_menu(&ctx.app, ctx)) {
        let _ = tray.set_menu(Some(menu));
    }
}

/// True while something is running that a restart would interrupt.
pub fn busy(ctx: &Ctx) -> bool {
    ctx.active_scan.lock().unwrap().is_some() || !ctx.backups.lock().unwrap().is_empty() || winget::busy()
}

pub fn cancel_backup(ctx: &Ctx, id: &str) -> bool {
    ctx.backups.lock().unwrap().get(id).inspect(|c| c.store(true, Relaxed)).is_some()
}
