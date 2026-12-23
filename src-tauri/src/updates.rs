//! Self-update from GitHub Releases. Each release carries `latest.json` and a
//! signed installer; the signature is checked against the key in tauri.conf.json.

use crate::activity;
use crate::ctx::Ctx;
use crate::jobs;
use crate::msstore;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri_plugin_updater::{Update, UpdaterExt};

fn check_now(ctx: &Ctx) -> Result<Option<Update>, String> {
    tauri::async_runtime::block_on(async { ctx.app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string()) })
}

fn describe(u: &Update) -> Value {
    json!({ "ok": true, "available": true, "version": u.version, "current": u.current_version, "notes": u.body })
}

pub fn check(ctx: &Ctx) -> Value {
    if msstore::is_store() {
        return json!({ "ok": true, "available": false, "current": ctx.app.package_info().version.to_string() });
    }
    match check_now(ctx) {
        Ok(Some(u)) => describe(&u),
        Ok(None) => json!({ "ok": true, "available": false, "current": ctx.app.package_info().version.to_string() }),
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// Download, verify and install. On Windows the installer closes the app and
/// starts the new version.
pub fn install(ctx: &Ctx) -> Value {
    if msstore::is_store() {
        return json!({ "ok": false, "error": "The Microsoft Store updates this copy of Moondrive." });
    }
    if jobs::busy(ctx) {
        return json!({ "ok": false, "error": "Wait for the running scan, backup or app update to finish first." });
    }
    let update = match check_now(ctx) {
        Ok(Some(u)) => u,
        Ok(None) => return json!({ "ok": false, "error": "Moondrive is already up to date." }),
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    ctx.audit(activity::Entry { kind: "apps", action: "Updating Moondrive".into(), target: update.version.clone(), ok: true, ..Default::default() });
    let mut received = 0u64;
    let done = tauri::async_runtime::block_on(update.download_and_install(
        |chunk, total| {
            received += chunk as u64;
            ctx.emit("update:progress", json!({ "received": received, "total": total }));
        },
        || {},
    ));
    match done {
        Ok(()) => ctx.app.restart(),
        Err(e) => {
            ctx.audit(activity::Entry { kind: "apps", action: "Moondrive update failed".into(), target: update.version.clone(), summary: e.to_string(), ..Default::default() });
            json!({ "ok": false, "error": e.to_string() })
        }
    }
}

/// Check at launch and every 6 hours. A launch-time update installs itself when
/// "autoUpdate" is on and nothing is running; later ones only show a notice.
pub fn start(ctx: Arc<Ctx>) {
    if cfg!(debug_assertions) || msstore::is_store() {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        let mut at_launch = true;
        let mut announced = String::new();
        loop {
            if let Ok(Some(u)) = check_now(&ctx) {
                if at_launch && ctx.store.on("autoUpdate") && !jobs::busy(&ctx) {
                    install(&ctx);
                }
                ctx.emit("update:available", describe(&u));
                if announced != u.version {
                    announced = u.version.clone();
                    ctx.notify("Moondrive update available", &format!("Version {announced} is ready to install."));
                }
            }
            at_launch = false;
            std::thread::sleep(Duration::from_secs(6 * 3600));
        }
    });
}
