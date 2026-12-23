#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod ai;
mod apps;
mod backup;
mod cache;
mod ctx;
mod diff;
mod dupes;
mod ipc;
mod jobs;
mod mcp;
mod msstore;
mod organize;
mod proc;
mod providers;
mod scan;
mod scheduler;
mod store;
mod tree;
mod updates;
mod util;
mod winget;

use ctx::Ctx;
use serde_json::Value;
use std::sync::Arc;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

/// The one command the UI calls. Each request runs on its own thread with a
/// deep stack, because folder trees are walked recursively.
#[tauri::command]
async fn ipc(app: AppHandle, channel: String, args: Vec<Value>) -> Result<Value, String> {
    let ctx = app.state::<Arc<Ctx>>().inner().clone();
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let _ = tx.blocking_send(ipc::handle(&ctx, &channel, args));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.unwrap_or_else(|| Err("The operation failed unexpectedly.".into()))
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main() {
    if std::env::args().any(|a| a == "--mcp") {
        return mcp::run();
    }
    // Launched by Windows at sign-in: start in the tray.
    let hidden = std::env::args().any(|a| a == "--hidden") || msstore::started_at_sign_in();

    let app = tauri::Builder::default()
        // A second launch just shows the running one.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![ipc])
        .setup(|app| {
            let handle = app.handle().clone();
            let ctx = Arc::new(Ctx::new(handle.clone()));
            app.manage(ctx.clone());

            let menu = jobs::tray_menu(&handle, &ctx)?;
            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("Moondrive")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    match id {
                        "open" => show(app),
                        "quit" => app.exit(0),
                        _ if id.starts_with("backup:") => jobs::run_now(app.state::<Arc<Ctx>>().inner(), id),
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            jobs::start_scheduler(ctx.clone());
            updates::start(ctx);
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if !hidden && payload.event() == tauri::webview::PageLoadEvent::Finished {
                show(webview.app_handle());
            }
        })
        .on_window_event(|window, event| {
            // Closing hides to the tray so scheduled scans and backups keep running.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let ctx = window.state::<Arc<Ctx>>();
                if !ctx.store.on("keepInTray") {
                    return;
                }
                api.prevent_close();
                let _ = window.hide();
                if !ctx.store.flag("trayHintShown") {
                    ctx.store.set("trayHintShown", Value::Bool(true));
                    ctx.notify("Moondrive is still running", "Scheduled scans and backups keep running in the tray. Right-click the tray icon to quit.");
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not start Moondrive");

    app.run(|_, event| {
        if let RunEvent::Exit = event {
            winget::kill_all(); // don't leave winget running as an orphan
        }
    });
}
