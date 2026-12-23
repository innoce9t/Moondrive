//! Every call the UI makes, by channel name (the same names the Electron app used).

use crate::ctx::Ctx;
use crate::tree::{self, Scan};
use crate::util::{self, basename, dirname, join, now_ms, resolve};
use crate::{activity, ai, apps, backup, diff, dupes, jobs, msstore, organize, scan, scheduler, updates, winget};
use crate::providers;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

type Reply = Result<Value, String>;

const WRITABLE: &[&str] = &[
    "aiProvider", "chatgptModel", "fastWindowsScan", "motionPreference", "geminiApiKey", "geminiModel", "followSymlinks",
    "scanConcurrency", "sameDeviceOnly", "skipSystemPaths", "dedupHardlinks", "fastRescan", "useWorkers", "watchDrive",
    "graphSpacing", "keepInTray", "startWithWindows", "autoUpdate",
];

fn text(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}

fn fail(e: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "error": e.to_string() })
}

pub fn handle(ctx: &Arc<Ctx>, channel: &str, args: Vec<Value>) -> Reply {
    let result = dispatch(ctx, channel, &args);
    if let Some(mut entry) = audit_entry(channel, &args, &result) {
        match &result {
            Ok(r) => entry.ok = entry.ok && r["ok"] != false && r["error"].as_str().is_none_or(str::is_empty),
            Err(e) => {
                entry.ok = false;
                entry.summary = e.clone();
            }
        }
        ctx.audit(entry);
    }
    result
}

/// The activity log entry for a call that changes something.
fn audit_entry(channel: &str, args: &[Value], result: &Reply) -> Option<activity::Entry> {
    let null = Value::Null;
    let a = args.first().unwrap_or(&null);
    let r = result.as_ref().unwrap_or(&null);
    let err = r["error"].as_str().or_else(|| r["reason"].as_str()).unwrap_or("").to_string();
    let entry = |kind, action: &str, target: String| {
        Some(activity::Entry { kind, action: action.into(), target, ok: true, summary: err.clone(), detail: Vec::new() })
    };
    match channel {
        "scan:start" => {
            if r["superseded"] == true {
                return None;
            }
            let mut e = entry("scan", if r["cancelled"] == true { "Scan cancelled" } else { "Scanned folder" }, text(a))?;
            if r["stats"].is_object() {
                e.summary = format!("{} files · {} folders", r["stats"]["files"], r["stats"]["dirs"]);
            }
            Some(e)
        }
        "fs:trash" => entry("files", "Moved to Trash", text(a)),
        "fs:trashMany" => {
            let paths: Vec<String> = a.as_array().into_iter().flatten().map(text).collect();
            let mut e = entry("files", &format!("Moved {} items to Trash", paths.len()), paths.first().cloned().unwrap_or_default())?;
            e.ok = !r.as_array().is_some_and(|l| l.iter().any(|x| x["ok"] == false));
            e.detail = paths;
            Some(e)
        }
        "fs:createFolder" => entry("files", "Created folder", join(&text(&a["parent"]), &text(&a["name"]))),
        "fs:move" => entry("files", "Moved / renamed", format!("{} → {}", text(&a["from"]), text(&a["to"]))),
        "organize:apply" => {
            let list = r["results"].as_array().cloned().unwrap_or_default();
            let ok = list.iter().filter(|x| x["ok"] == true).count();
            let mut e = entry("organize", &format!("Organized folder ({ok} of {} moved)", list.len()), text(&a["folderPath"]))?;
            e.ok = ok == list.len();
            e.summary = list.iter().filter(|x| x["ok"] != true).take(5).map(|x| format!("{}: {}", basename(&text(&x["from"])), text(&x["error"]))).collect::<Vec<_>>().join("; ");
            e.detail = list.iter().map(|x| if x["ok"] == true { format!("{} → {}", text(&x["from"]), text(&x["to"])) } else { format!("FAILED {}: {}", text(&x["from"]), text(&x["error"])) }).collect();
            Some(e)
        }
        "organize:undo" => entry("organize", "Undid organize", String::new()),
        "backups:save" => entry("backup", "Saved backup settings", format!("{} ({} → {})", text(&a["name"]), text(&a["source"]), text(&a["dest"]))),
        "backups:delete" => entry("backup", "Deleted backup", text(a)),
        "schedules:saveScan" => entry("schedule", "Saved scan schedule", text(&a["path"])),
        "schedules:deleteScan" => entry("schedule", "Deleted scan schedule", text(a)),
        "sandbox:addRoot" if r["canceled"] != true => entry("access", "Granted folder access", r["roots"].as_array().into_iter().flatten().map(text).collect::<Vec<_>>().join(", ")),
        "sandbox:removeFolder" => entry("access", "Removed folder access", text(a)),
        "sandbox:grantSuggested" => entry("access", "Granted folder access", text(a)),
        // Never the value: it may be a key.
        "settings:set" => entry("settings", "Changed setting", text(&a["key"])),
        "startup:set" => entry("apps", if a["enable"] == true { "Enabled startup app" } else { "Disabled startup app" }, text(&a["entry"]["name"])),
        "history:clear" => entry("settings", "Cleared scan history", String::new()),
        "chatgpt:logout" => entry("settings", "Signed out of ChatGPT", String::new()),
        "mcp:addToClaude" => entry("settings", "Added Moondrive MCP server to Claude", String::new()),
        _ => None,
    }
}

fn pick_folder(ctx: &Ctx, title: &str, start: Option<&str>) -> Option<String> {
    let mut dialog = ctx.app.dialog().file().set_title(title);
    if let Some(dir) = start.filter(|s| !s.is_empty()) {
        dialog = dialog.set_directory(dir);
    }
    dialog.blocking_pick_folder()?.into_path().ok().map(|p| p.to_string_lossy().into_owned())
}

fn picked(dir: Option<String>) -> Value {
    match dir {
        Some(dir) => json!({ "canceled": false, "dir": dir }),
        None => json!({ "canceled": true }),
    }
}

fn drive_roots() -> Vec<String> {
    ('A'..='Z').map(|c| format!("{c}:\\")).filter(|d| fs::metadata(d).is_ok()).collect()
}

fn suggested_folders() -> Vec<String> {
    let home = util::home();
    std::iter::once(home.clone())
        .chain(["Downloads", "Documents", "Desktop", "Pictures", "Videos", "Music"].map(|n| join(&home, n)))
        .map(|p| resolve(&p))
        .filter(|p| Path::new(p).is_dir())
        .collect()
}

fn set_start_with_windows(on: bool) -> Result<(), String> {
    if msstore::is_store() {
        return msstore::set_start_with_windows(on);
    }
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run").map_err(|e| e.to_string())?;
    if on {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        key.set_value("Moondrive", &format!("\"{}\" --hidden", exe.display())).map_err(|e| e.to_string())
    } else {
        let _ = key.delete_value("Moondrive");
        Ok(())
    }
}

fn start_scan(ctx: &Arc<Ctx>, folder: &str) -> Reply {
    if !ctx.store.is_allowed(folder) {
        return Err("That folder is outside the sandbox. Grant access to it first.".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(old) = ctx.active_scan.lock().unwrap().replace(cancel.clone()) {
        old.store(true, Relaxed);
    }
    ctx.stop_watch();
    // Fast rescan reuses unchanged folders when rescanning the same root.
    let previous = ctx.scan().filter(|s| ctx.store.flag("fastRescan") && !s.cancelled && resolve(&s.root_path) == resolve(folder));
    let progress = |p: Value| ctx.emit("scan:progress", p);
    let subtree = |node: &tree::Node, path: &str| ctx.emit("scan:partial", json!({ "rootPath": folder, "child": tree::shallow(node, path) }));
    let outcome = scan::run(folder, &ctx.scan_options(&cancel, previous.as_ref().map(|s| &s.root), &progress, &subtree));

    {
        // A newer scan may have replaced this one; then this result is stale.
        let mut active = ctx.active_scan.lock().unwrap();
        if active.as_ref().is_none_or(|a| !Arc::ptr_eq(a, &cancel)) {
            return Ok(json!({ "ok": false, "superseded": true, "error": "Scan was replaced by a newer scan." }));
        }
        *active = None;
    }
    let mut result: Scan = match outcome {
        Ok(r) => r,
        Err(e) => return Ok(fail(e)),
    };
    result.saved_at = now_ms();
    let mut out = tree::serialize_scan(&result);
    out["ok"] = json!(true);
    let cancelled = result.cancelled;
    let history = (!cancelled).then(|| {
        let top: Vec<Value> = result.root.children.iter().filter(|c| c.size > 0).take(40).map(|c| json!([c.name, c.size, u8::from(c.dir)])).collect();
        json!({ "path": folder, "timestamp": now_ms(), "files": result.stats.files, "dirs": result.stats.dirs,
                "totalSize": result.stats.total_size, "byCategory": result.stats.by_category, "top": top })
    });
    *ctx.last_scan.lock().unwrap() = Some(Arc::new(result));
    // A cancelled scan stays viewable but isn't saved or logged as history.
    if let Some(record) = history {
        let save = ctx.clone();
        std::thread::spawn(move || save.save_current(true));
        ctx.store.update_list("scanHistory", |list| {
            list.insert(0, record);
            list.truncate(150);
        });
        ctx.watch(folder);
    }
    Ok(out)
}

/// Re-read one folder and splice it into the loaded scan.
fn refresh_folder(ctx: &Arc<Ctx>, folder: &str) -> Value {
    let Some(current) = ctx.scan() else { return Value::Null };
    let Some((idx, path)) = tree::locate(&current, folder) else { return Value::Null };
    drop(current);
    let never = AtomicBool::new(false);
    let Ok(fresh) = scan::run(&path, &ctx.scan_options(&never, None, &|_| {}, &|_, _| {})) else { return Value::Null };
    ctx.edit_scan(|s| {
        let files = fresh.stats.files;
        let old = tree::edit_at(&mut s.root, &idx, |node| {
            let old = node.file_count();
            node.children = fresh.root.children;
            node.size = fresh.root.size;
            old
        });
        s.stats.files = (s.stats.files + files).saturating_sub(old);
    });
    let Some(scan) = ctx.scan() else { return Value::Null };
    let Some((node, path)) = tree::find(&scan, folder) else { return Value::Null };
    json!({ "path": path, "size": node.size, "children": tree::shallow_children(node, &path),
            "totalSize": scan.stats.total_size, "files": scan.stats.files })
}

fn apply_moves(ctx: &Arc<Ctx>, folder: &str, moves: &[Value]) -> Value {
    let mut results = Vec::new();
    let mut done = Vec::new();
    for mv in moves {
        let (from, to) = (text(&mv["from"]), text(&mv["to"]));
        let outcome: Result<(), String> = (|| {
            if !ctx.store.is_allowed(&from) || !ctx.store.is_allowed(&to) {
                return Err("outside the granted folders".into());
            }
            if organize::is_protected(&basename(&from)) {
                return Err("protected item".into());
            }
            // Never overwrite: a Windows rename would replace an existing file.
            if Path::new(&to).exists() {
                return Err("something with that name is already there".into());
            }
            fs::create_dir_all(dirname(&to)).map_err(|e| e.to_string())?;
            fs::rename(resolve(&from), resolve(&to)).map_err(|e| e.to_string())
        })();
        match outcome {
            Ok(()) => {
                results.push(json!({ "from": from, "to": to, "ok": true }));
                done.push((from, to));
            }
            Err(e) => results.push(json!({ "from": from, "ok": false, "error": e })),
        }
    }
    let any = !done.is_empty();
    *ctx.organize_batch.lock().unwrap() = any.then(|| (done, folder.to_string()));
    let refreshed = if any && !folder.is_empty() { refresh_folder(ctx, folder) } else { Value::Null };
    json!({ "ok": true, "results": results, "canUndo": any, "refreshed": refreshed })
}

fn undo_moves(ctx: &Arc<Ctx>) -> Value {
    let Some((moves, folder)) = ctx.organize_batch.lock().unwrap().take() else { return fail("Nothing to undo.") };
    let mut results = Vec::new();
    let mut created = Vec::new();
    for (from, to) in &moves {
        if !ctx.store.is_allowed(from) || !ctx.store.is_allowed(to) {
            results.push(fail("outside sandbox"));
            continue;
        }
        let back = if Path::new(from).exists() {
            Err("something with that name is already there".to_string())
        } else {
            fs::create_dir_all(dirname(from)).and_then(|_| fs::rename(to, from)).map_err(|e| e.to_string())
        };
        match back {
            Ok(()) => {
                created.push(dirname(to));
                results.push(json!({ "ok": true }));
            }
            Err(e) => results.push(fail(e)),
        }
    }
    // Remove folders organising created, if now empty (remove_dir refuses others).
    created.sort_by_key(|d| std::cmp::Reverse(d.len()));
    for dir in created {
        let _ = fs::remove_dir(dir);
    }
    json!({ "ok": true, "results": results, "refreshed": refresh_folder(ctx, &folder) })
}

fn public_jobs(ctx: &Ctx) -> Value {
    let with = |key: &str, running: bool| -> Vec<Value> {
        ctx.store
            .list(key)
            .into_iter()
            .map(|mut x| {
                x["description"] = json!(scheduler::describe(&x["schedule"]));
                if running {
                    x["running"] = json!(ctx.backups.lock().unwrap().contains_key(x["id"].as_str().unwrap_or("")));
                }
                x
            })
            .collect()
    };
    json!({ "scans": with("scanSchedules", false), "backups": with("backups", true) })
}

/// Insert or replace a list item by id.
fn upsert(ctx: &Ctx, key: &str, input: &Value, fields: Value) {
    let id = input["id"].as_str().filter(|s| !s.is_empty());
    ctx.store.update_list(key, |list| {
        let at = id.and_then(|id| list.iter().position(|x| x["id"] == id));
        let mut item = at.map(|i| list[i].clone()).unwrap_or_else(|| json!({ "id": util::hex(&util::random_bytes::<6>()) }));
        if let (Some(item), Some(fields)) = (item.as_object_mut(), fields.as_object()) {
            item.extend(fields.clone());
        }
        match at {
            Some(i) => list[i] = item,
            None => list.push(item),
        }
    });
    jobs::refresh_tray(ctx);
}

fn save_backup(ctx: &Ctx, set: &Value) -> Reply {
    if let Some(e) = backup::validate(set) {
        return Err(e.into());
    }
    let source = text(&set["source"]);
    if !ctx.store.is_allowed(&source) {
        return Err("Back up a folder you’ve granted access to.".into());
    }
    let name = text(&set["name"]);
    let name = if name.is_empty() { basename(&source) } else { name };
    let schedule = scheduler::clean(&set["schedule"]);
    // Folders from the picker are stored relative to the source.
    let prefix = util::with_sep(&resolve(&source)).to_lowercase();
    let exclude: Vec<String> = backup::clean_excludes(&set["exclude"])
        .into_iter()
        .filter_map(|p| {
            let absolute = p.get(1..3) == Some(":/") || p.starts_with("//");
            if !absolute {
                return Some(p);
            }
            let full = resolve(&p);
            full.to_lowercase().starts_with(&prefix).then(|| full.chars().skip(prefix.chars().count()).collect::<String>().replace('\\', "/"))
        })
        .collect();
    upsert(ctx, "backups", set, json!({
        "name": backup::safe_name(&name), "source": source, "dest": set["dest"],
        "keep": set["keep"].as_f64().filter(|k| *k != 0.0).unwrap_or(10.0).clamp(1.0, 365.0) as u64,
        "skipCaches": set["skipCaches"] != false, "skipSystem": set["skipSystem"] != false, "exclude": exclude,
        "maxFileMB": set["maxFileMB"].as_f64().unwrap_or(0.0).clamp(0.0, 1048576.0),
        "nextRun": scheduler::next_from_now(&schedule), "schedule": schedule,
    }));
    Ok(public_jobs(ctx))
}

fn claude_config() -> std::path::PathBuf {
    util::env_dir("APPDATA", "AppData\\Roaming").join("Claude").join("claude_desktop_config.json")
}

fn mcp_launch() -> Value {
    let exe = if msstore::is_store() { msstore::alias() } else { std::env::current_exe().unwrap_or_default() };
    json!({ "command": exe.to_string_lossy(), "args": ["--mcp"] })
}

fn mcp_info() -> Value {
    let launch = mcp_launch();
    let path = claude_config();
    let cfg: Value = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    json!({
        "json": serde_json::to_string_pretty(&json!({ "mcpServers": { "moondrive": launch } })).unwrap_or_default(),
        "toml": format!("[mcp_servers.moondrive]\ncommand = {}\nargs = [\"--mcp\"]", launch["command"]),
        "launch": launch, "claudePath": path, "claudeInstalled": path.parent().is_some_and(Path::exists),
        "claudeConfigured": !cfg["mcpServers"]["moondrive"].is_null(), "packaged": !cfg!(debug_assertions),
    })
}

fn add_to_claude() -> Value {
    let file = claude_config();
    // A file the Store version creates here would be private to it; an existing one is shared.
    if msstore::is_store() && !file.exists() {
        return fail("Claude has no config file yet. In Claude Desktop open Settings, Developer, Edit Config once, then try again.");
    }
    let mut cfg = json!({});
    if let Ok(t) = fs::read_to_string(&file) {
        match serde_json::from_str::<Value>(&t) {
            Ok(v) if v.is_object() => cfg = v,
            _ => return fail("Claude’s config file isn’t valid JSON — add the snippet by hand."),
        }
        let _ = fs::copy(&file, file.with_extension("json.moondrive-backup")); // keep the original
    }
    if !cfg["mcpServers"].is_object() {
        cfg["mcpServers"] = json!({});
    }
    cfg["mcpServers"]["moondrive"] = mcp_launch();
    let written = fs::create_dir_all(file.parent().unwrap_or(Path::new(".")))
        .and_then(|_| fs::write(&file, serde_json::to_string_pretty(&cfg).unwrap_or_default()));
    match written {
        Ok(()) => json!({ "ok": true, "file": file }),
        Err(e) => fail(e),
    }
}

fn reveal(path: &str) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("explorer.exe").raw_arg(format!("/select,\"{}\"", resolve(path).replace('"', ""))).spawn();
}

fn trash_one(ctx: &Arc<Ctx>, path: &str) -> Result<(), String> {
    if !ctx.store.is_allowed(path) {
        return Err("Refused: path is outside the sandbox.".into());
    }
    trash::delete(resolve(path)).map_err(|e| e.to_string())?;
    ctx.edit_scan(|s| tree::remove(s, path));
    Ok(())
}

fn ask_ai(ctx: &Ctx, messages: &Value, request_id: &Value) -> Value {
    if let Some(e) = ai::ready_error(&ctx.store) {
        return fail(e);
    }
    let mut list: Vec<(String, String)> = messages.as_array().into_iter().flatten().map(|m| (text(&m["role"]), text(&m["content"]))).collect();
    // The scan summary goes with the latest question.
    if let Some(last) = list.last_mut() {
        last.1 = format!("Current scan summary:\n{}\n\n---\nUser: {}", ai::scan_summary(ctx.scan().as_deref()), last.1);
    }
    let delta = |d: &str| ctx.emit("ai:delta", json!({ "requestId": request_id, "delta": d }));
    match ai::generate(&ctx.store, ai::SYSTEM_PROMPT, &list, &delta) {
        Ok(t) => json!({ "ok": true, "text": t }),
        Err(e) => fail(e),
    }
}

/// Step 1 and 2 of AI organise share these checks.
fn organize_step(ctx: &Ctx, folder: &str, answers: Option<&Value>) -> Value {
    let Some(scan) = ctx.scan() else { return fail("Run a scan first.") };
    if let Some(e) = ai::ready_error(&ctx.store) {
        return fail(e);
    }
    if let Some(e) = organize::blocked_reason(folder) {
        return fail(e);
    }
    if !ctx.store.is_allowed(folder) {
        return fail("That folder is outside the folders you granted.");
    }
    let Some((node, path)) = tree::find(&scan, folder) else { return fail("Folder not found in the current scan.") };
    let name = if node.name.is_empty() { &path } else { &node.name };
    let result = match answers {
        Some(a) => organize::propose(&ctx.store, &path, name, node, a),
        None => {
            let items = node.children.iter().filter(|c| !organize::is_protected(&c.name)).count();
            if items < 2 {
                return fail("There’s nothing here to organise yet.");
            }
            organize::interview(&ctx.store, name, node).map(|mut r| {
                r["ok"] = json!(true);
                r["folderPath"] = json!(path);
                r["itemCount"] = json!(items);
                r
            })
        }
    };
    result.unwrap_or_else(fail)
}

fn upgrade_apps(ctx: &Ctx, ids: &[String]) -> Value {
    winget::upgrade(
        ids,
        &|id, line| ctx.emit("winget:progress", json!({ "id": id, "line": line })),
        &|mut status| {
            let action = match status["status"].as_str() {
                Some("done") => Some("Updated app"),
                Some("failed") => Some("App update failed"),
                Some("skipped") => Some("App update skipped"),
                Some("stopped") => Some("App update stopped"),
                _ => None,
            };
            let lines: Vec<String> = status.as_object_mut().and_then(|o| o.remove("lines")).and_then(|l| serde_json::from_value(l).ok()).unwrap_or_default();
            if let Some(action) = action {
                ctx.audit(activity::Entry {
                    kind: "apps",
                    action: action.into(),
                    target: text(&status["id"]),
                    ok: status["status"] != "failed",
                    summary: explain_text(&status),
                    detail: lines,
                });
            }
            ctx.emit("winget:status", status);
        },
    )
}

fn explain_text(r: &Value) -> String {
    let e = &r["explain"];
    if !e.is_object() {
        return String::new();
    }
    let code = match (e["hex"].as_str(), r["code"].as_i64()) {
        (Some(h), _) => format!(" ({h})"),
        (None, Some(c)) if c != 0 => format!(" (exit {c})"),
        _ => String::new(),
    };
    format!("{}{code} — {}", text(&e["reason"]), text(&e["hint"]))
}

fn upgrade_elevated(ctx: &Ctx, id: &str) -> Value {
    let mut res = winget::upgrade_elevated(id, &|pid, line| ctx.emit("winget:progress", json!({ "id": pid, "line": line })));
    let lines: Vec<String> = res.as_object_mut().and_then(|o| o.remove("lines")).and_then(|l| serde_json::from_value(l).ok()).unwrap_or_default();
    let action = if res["ok"] == true {
        "Updated app (as administrator)"
    } else if res["declined"] == true {
        "Admin permission declined"
    } else {
        "App update failed (as administrator)"
    };
    ctx.audit(activity::Entry { kind: "apps", action: action.into(), target: id.into(), ok: res["ok"] == true, summary: explain_text(&res), detail: lines });
    res
}

fn uninstall(ctx: &Ctx, id: &str) -> Value {
    let Some(app) = ctx.apps.lock().unwrap().get(id).cloned() else { return fail("Unknown app — refresh the list and try again.") };
    let lines = std::cell::RefCell::new(Vec::new());
    let res = apps::uninstall(&app, &|line| {
        lines.borrow_mut().push(line.to_string());
        ctx.emit("apps:progress", json!({ "id": id, "line": line }));
    });
    let ok = res["ok"] == true;
    let summary = if ok {
        if res["restart"] == true { "Restart Windows to finish".into() } else { String::new() }
    } else {
        res["error"].as_str().map(String::from).or_else(|| res["code"].as_i64().map(|c| format!("exit {c}"))).unwrap_or_default()
    };
    ctx.audit(activity::Entry {
        kind: "apps",
        action: if ok { "Uninstalled app" } else if res["declined"] == true { "Admin permission declined" } else { "Uninstall failed" }.into(),
        target: format!("{} {}", app.name, app.version).trim().to_string(),
        ok,
        summary,
        detail: lines.into_inner(),
    });
    res
}

fn dispatch(ctx: &Arc<Ctx>, channel: &str, args: &[Value]) -> Reply {
    let null = Value::Null;
    let a = args.first().unwrap_or(&null);
    let s = text(a);
    let store = &ctx.store;
    Ok(match channel {
        "settings:getAll" => store.public(),
        "settings:set" => {
            let key = text(&a["key"]);
            if !WRITABLE.contains(&key.as_str()) {
                return Err(format!("Setting \"{key}\" is not writable."));
            }
            if key == "startWithWindows" {
                if cfg!(debug_assertions) {
                    return Err("“Start with Windows” works in the installed app only.".into());
                }
                set_start_with_windows(a["value"] == true)?;
            }
            store.set(&key, a["value"].clone());
            store.public()
        }

        "sandbox:pickFolder" => match pick_folder(ctx, "Grant Moondrive access to a folder", None) {
            Some(folder) => json!({ "canceled": false, "folder": folder, "allowedFolders": store.add_folder(&folder) }),
            None => json!({ "canceled": true }),
        },
        "sandbox:addRoot" => {
            let roots = drive_roots();
            let yes = ctx.app.dialog()
                .message(format!("Grant Moondrive access to your entire drive?\n\nThis lets Moondrive scan and (with confirmation) delete anything under:\n\n{}\n\nSystem files may be included. Deletions always move items to the Trash and require confirmation, but proceed with care.", roots.join("\n")))
                .title("Grant root access")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Grant root access".into(), "Cancel".into()))
                .blocking_show();
            if !yes {
                json!({ "canceled": true })
            } else {
                for r in &roots {
                    store.add_folder(r);
                }
                json!({ "canceled": false, "allowedFolders": store.allowed_folders(), "roots": roots })
            }
        }
        "sandbox:removeFolder" => json!(store.remove_folder(&s)),
        "sandbox:list" => json!(store.allowed_folders()),
        "sandbox:suggestFolders" => json!(suggested_folders()),
        // Only paths from the suggestion list can be granted without a dialog.
        "sandbox:grantSuggested" => {
            let folder = resolve(&s);
            if !suggested_folders().contains(&folder) {
                return Err("That folder is not in the suggested list.".into());
            }
            json!({ "ok": true, "allowedFolders": store.add_folder(&folder), "folder": folder })
        }

        "scan:start" => start_scan(ctx, &s)?,
        "scan:restore" => {
            let last = store.get_str("lastOpenedScan");
            if last.is_empty() || !store.is_allowed(&last) { json!({ "ok": false }) } else { ctx.open_saved(&last) }
        }
        "scan:openSaved" => {
            if !store.is_allowed(&s) {
                fail("That folder is outside the sandbox.")
            } else if ctx.active_scan.lock().unwrap().is_some() {
                fail("A scan is running — wait for it to finish or cancel it.")
            } else {
                ctx.open_saved(&s)
            }
        }
        "scan:savedList" => json!(store.get("savedScans").as_object().map(|o| o.values().cloned().collect::<Vec<_>>()).unwrap_or_default()),
        "scan:cancel" => {
            if let Some(c) = ctx.active_scan.lock().unwrap().as_ref() {
                c.store(true, Relaxed);
            }
            json!(true)
        }
        "scan:getChildren" => match ctx.scan() {
            None => fail("No scan loaded."),
            Some(scan) => match tree::find(&scan, &s) {
                Some((node, path)) => json!({ "ok": true, "path": path, "children": tree::shallow_children(node, &path) }),
                None => fail("Folder not found in the current scan."),
            },
        },
        "scan:search" => match ctx.scan() {
            None => fail("No scan loaded."),
            Some(scan) => tree::search(&scan, &text(&a["query"]), a["limit"].as_u64().unwrap_or(40) as usize),
        },
        "scan:duplicates" => {
            let scan = ctx.scan().ok_or("Run a scan first.")?;
            let cancel = Arc::new(AtomicBool::new(false));
            // A new request replaces the old one.
            if let Some(old) = ctx.dupes.lock().unwrap().replace(cancel.clone()) {
                old.store(true, Relaxed);
            }
            let groups = dupes::candidates(&scan.root, &scan.root_path);
            drop(scan);
            dupes::find_duplicates(groups, Duration::from_secs(60), 100, &cancel, &|p| ctx.emit("scan:duplicatesProgress", p))
        }
        "scan:duplicatesCancel" => {
            if let Some(c) = ctx.dupes.lock().unwrap().as_ref() {
                c.store(true, Relaxed);
            }
            Value::Null
        }
        "scan:junk" => dupes::junk_of(&*ctx.scan().ok_or("Run a scan first.")?),

        "organize:interview" => organize_step(ctx, &s, None),
        "organize:propose" => organize_step(ctx, &text(&a["folderPath"]), Some(&a["answers"])),
        "organize:apply" => apply_moves(ctx, &text(&a["folderPath"]), a["moves"].as_array().map(Vec::as_slice).unwrap_or_default()),
        "organize:undo" => undo_moves(ctx),
        "organize:canUndo" => json!({ "canUndo": ctx.organize_batch.lock().unwrap().is_some() }),
        "organize:candidates" => match ctx.scan() {
            None => fail("No scan loaded."),
            Some(scan) => tree::organize_candidates(&scan),
        },

        "changes:summary" => match ctx.scan() {
            None => json!({ "ok": false, "reason": "no-scan" }),
            Some(scan) if scan.cancelled => json!({ "ok": false, "reason": "cancelled" }),
            Some(scan) => match ctx.previous_scan() {
                None => json!({ "ok": false, "reason": "no-previous", "root": scan.root_path }),
                Some(prev) => {
                    let started = std::time::Instant::now();
                    let mut d = diff::diff_trees(&prev, &scan);
                    d["ok"] = json!(true);
                    d["root"] = json!(scan.root_path);
                    d["before"] = json!({ "savedAt": prev.saved_at, "size": prev.root.size, "files": prev.stats.files });
                    d["after"] = json!({ "savedAt": if scan.saved_at > 0 { scan.saved_at } else { now_ms() }, "size": scan.root.size, "files": scan.stats.files });
                    d["ms"] = json!(started.elapsed().as_millis() as u64);
                    d
                }
            },
        },
        "changes:children" => match (ctx.scan(), ctx.previous_scan()) {
            (Some(scan), Some(prev)) => json!({ "ok": true, "path": s, "children": diff::child_changes(&prev, &scan, &s) }),
            _ => json!({ "ok": false }),
        },

        "fs:trash" => {
            trash_one(ctx, &s)?;
            json!({ "ok": true })
        }
        "fs:trashMany" => json!(a.as_array().into_iter().flatten().map(|p| {
            let path = text(p);
            match trash_one(ctx, &path) {
                Ok(()) => json!({ "path": path, "ok": true }),
                Err(e) => json!({ "path": path, "ok": false, "error": e }),
            }
        }).collect::<Vec<_>>()),
        "fs:reveal" => {
            reveal(&s);
            json!(true)
        }
        "fs:open" => {
            let error = open::that_detached(&s).err().map(|e| e.to_string());
            json!({ "ok": error.is_none(), "error": error })
        }
        "fs:createFolder" => {
            let target = resolve(&join(&text(&a["parent"]), &text(&a["name"])));
            if !store.is_allowed(&target) {
                return Err("Refused: outside the sandbox.".into());
            }
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            json!({ "ok": true, "path": target })
        }
        "fs:move" => {
            let (from, to) = (text(&a["from"]), text(&a["to"]));
            if !store.is_allowed(&from) || !store.is_allowed(&to) {
                return Err("Refused: source or destination is outside the sandbox.".into());
            }
            let (from, to) = (resolve(&from), resolve(&to));
            if Path::new(&to).exists() && from.to_lowercase() != to.to_lowercase() {
                return Err("Something with that name is already there.".into());
            }
            fs::rename(&from, &to).map_err(|e| e.to_string())?;
            // Same parent is a rename; otherwise it reappears on the next scan.
            ctx.edit_scan(|scan| {
                if dirname(&from) == dirname(&to) {
                    tree::rename(scan, &from, &to);
                } else {
                    tree::remove(scan, &from);
                }
            });
            json!({ "ok": true })
        }
        "fs:pickDestination" => picked(pick_folder(ctx, "Choose a destination folder", None)),

        "history:list" => json!(store.list("scanHistory")),
        "history:clear" => {
            store.set("scanHistory", json!([]));
            json!([])
        }

        "ai:providers" => providers::list(store),
        "ai:save" => match providers::save(store, a) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => fail(e),
        },
        "ai:login" => match providers::login(&s) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => fail(e),
        },
        "ai:models" => match providers::models(store, &s) {
            Ok(models) => json!({ "ok": true, "models": models }),
            Err(e) => fail(e),
        },
        "ai:test" => {
            let hello = [("user".to_string(), "Reply with just the word: hello".to_string())];
            match ai::ready_error(store).map_or_else(|| ai::generate(store, "", &hello, &|_| {}), |e| Err(e.into())) {
                Ok(t) => json!({ "ok": true, "text": t }),
                Err(e) => fail(e),
            }
        }
        "ai:ask" => ask_ai(ctx, &a["messages"], &a["requestId"]),
        "chatgpt:status" => {
            let public = store.public();
            if public["chatgptConnected"] == true {
                json!({ "connected": true, "email": public["chatgptEmail"], "plan": public["chatgptPlan"] })
            } else {
                json!({ "connected": false })
            }
        }
        "chatgpt:login" | "chatgpt:importCodex" => {
            let importing = channel == "chatgpt:importCodex";
            match if importing { ai::import_codex() } else { ai::login() } {
                Ok(record) => {
                    let (email, plan) = (record["email"].clone(), record["plan"].clone());
                    store.set("chatgptAuth", record);
                    store.set("chatgptModels", json!([])); // reload for this account
                    if importing || ["", "gemini"].contains(&store.get_str("aiProvider").as_str()) {
                        store.set("aiProvider", json!("chatgpt"));
                    }
                    json!({ "ok": true, "connected": true, "email": email, "plan": plan, "settings": store.public() })
                }
                Err(e) => fail(e),
            }
        }
        "chatgpt:cancelLogin" => {
            ai::cancel_login();
            json!(true)
        }
        "chatgpt:models" => {
            let cached = store.list("chatgptModels");
            if !cached.is_empty() && a["refresh"] != true {
                json!({ "ok": true, "models": cached, "cached": true })
            } else {
                match ai::list_models(store) {
                    Ok(models) => {
                        if !models.is_empty() {
                            store.set("chatgptModels", json!(models));
                        }
                        json!({ "ok": true, "models": models })
                    }
                    Err(e) => json!({ "ok": false, "error": e, "models": cached }),
                }
            }
        }
        "chatgpt:logout" => {
            store.set("chatgptModels", json!([]));
            store.set("chatgptAuth", Value::Null);
            if store.get_str("aiProvider") == "chatgpt" {
                store.set("aiProvider", json!("gemini"));
            }
            json!({ "ok": true, "settings": store.public() })
        }

        "system:info" => json!({
            "version": ctx.app.package_info().version.to_string(), "platform": "win32",
            "store": msstore::is_store(), "otherCopy": msstore::other_copy(),
            "home": util::home(), "hostname": std::env::var("COMPUTERNAME").unwrap_or_default(),
        }),

        "winget:available" => winget::available(),
        "winget:list" => winget::list_upgrades(),
        "winget:cancelList" => winget::cancel_list(),
        "winget:others" => winget::others(),
        "winget:upgrade" => upgrade_apps(ctx, &a.as_array().into_iter().flatten().map(text).collect::<Vec<_>>()),
        "winget:upgradeElevated" => upgrade_elevated(ctx, &s),
        "winget:cancel" => winget::cancel(&s),
        "winget:cancelAll" => winget::cancel_all(),

        "startup:list" => apps::list_startup(),
        "startup:set" => apps::set_startup(&a["entry"], a["enable"] == true),

        "apps:list" => {
            let list = apps::list_installed();
            let items: Vec<Value> = list.iter().map(apps::App::public).collect();
            // Uninstall commands stay here; the UI refers to apps by id.
            *ctx.apps.lock().unwrap() = list.into_iter().map(|a| (a.id.clone(), a)).collect();
            json!({ "supported": true, "items": items })
        }
        "apps:uninstall" => uninstall(ctx, &s),

        "activity:list" => json!(activity::list(a)),
        "activity:clear" => {
            activity::clear();
            json!({ "ok": true })
        }
        "activity:openFile" => {
            reveal(&activity::file().to_string_lossy());
            Value::Null
        }

        "schedules:list" => public_jobs(ctx),
        "schedules:saveScan" => {
            let path = text(&a["path"]);
            if path.is_empty() || !store.is_allowed(&path) {
                return Err("Choose a folder you’ve granted access to.".into());
            }
            let schedule = scheduler::clean(&a["schedule"]);
            upsert(ctx, "scanSchedules", a, json!({ "path": path, "nextRun": scheduler::next_from_now(&schedule), "schedule": schedule }));
            public_jobs(ctx)
        }
        "schedules:deleteScan" => {
            store.update_list("scanSchedules", |l| l.retain(|x| x["id"] != s.as_str()));
            jobs::refresh_tray(ctx);
            public_jobs(ctx)
        }
        "schedules:runNow" => {
            jobs::run_now(ctx, &s);
            json!({ "ok": true })
        }

        "backups:save" => save_backup(ctx, a)?,
        "backups:delete" => {
            // Removes the job only; existing snapshots stay on disk.
            store.update_list("backups", |l| l.retain(|x| x["id"] != s.as_str()));
            jobs::refresh_tray(ctx);
            public_jobs(ctx)
        }
        "backups:run" => {
            jobs::run_now(ctx, &format!("backup:{s}"));
            json!({ "ok": true })
        }
        "backups:cancel" => json!({ "ok": jobs::cancel_backup(ctx, &s) }),
        "backups:snapshots" => match store.list("backups").iter().find(|x| x["id"] == s.as_str()) {
            None => json!([]),
            Some(set) => json!(backup::snapshots(set).into_iter().map(|(name, path, m)| json!({
                "name": name, "path": path, "files": m["files"], "copied": m["copied"], "linked": m["linked"],
                "bytesCopied": m["bytesCopied"], "totalBytes": m["totalBytes"], "excluded": m["excluded"].as_u64().unwrap_or(0),
                "errors": m["errors"].as_array().map_or(0, Vec::len), "finishedAt": m["finishedAt"],
            })).collect::<Vec<_>>()),
        },
        "backups:openSnapshot" => {
            let name = text(&a["name"]);
            match store.list("backups").iter().find(|x| x["id"] == a["id"]) {
                Some(set) if backup::is_snapshot_name(&name) => {
                    let _ = open::that_detached(backup::set_dir(set).join(name));
                    json!({ "ok": true })
                }
                _ => json!({ "ok": false }),
            }
        }
        "backups:pickDest" => picked(pick_folder(ctx, "Choose where backups are stored (e.g. an external drive)", None)),
        "backups:pickExclude" => picked(pick_folder(ctx, "Choose a folder to leave out of this backup", Some(&s))),

        "mcp:info" => mcp_info(),
        "mcp:copy" => match arboard::Clipboard::new().and_then(|mut c| c.set_text(s)) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => fail(e),
        },
        "mcp:addToClaude" => add_to_claude(),

        "update:check" => updates::check(ctx),
        "update:install" => updates::install(ctx),

        other => return Err(format!("Unknown request: {other}")),
    })
}
