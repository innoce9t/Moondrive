//! winget: list upgrades, upgrade one at a time with live progress, explain failures.

use crate::proc::{self, cmd, command, kill_tree};
use crate::util::{env_dir, hex, now_ms, random_bytes};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

const UPGRADE_FLAGS: &[&str] = &[
    "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity",
    // Upgrade even when winget can't read the installed version, or the package
    // has a non-blocking pin, otherwise it refuses (0x8A15002B).
    "--include-unknown", "--include-pinned",
];

static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]").unwrap());

pub fn strip_ansi(s: &str) -> String {
    ANSI.replace_all(s, "").into_owned()
}

/// Progress spinners redraw with `\r`: only the last segment of a line counts.
fn last_segment(line: &str) -> String {
    strip_ansi(line.trim_end_matches('\r').rsplit('\r').next().unwrap_or(""))
}

fn is_noise(line: &str) -> bool {
    let t = line.trim();
    t.is_empty() || t.chars().all(|c| "█▒-\\|/ ".contains(c)) || t.starts_with(['█', '▒'])
}

pub fn available() -> Value {
    let mut c = command("winget");
    c.arg("--version");
    let res = proc::run(c, 15);
    if res.code != 0 {
        return json!({ "supported": false, "reason": "winget was not found. Install \"App Installer\" from the Microsoft Store." });
    }
    json!({ "supported": true, "version": res.stdout.trim() })
}

/// Parse the `winget upgrade` table by the header's column positions, falling
/// back to splitting on runs of spaces.
pub fn parse_upgrades(raw: &str) -> Vec<Value> {
    static GAP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s{2,}").unwrap());
    static FOOTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\d+\s+(package|upgrade)").unwrap());
    let lines: Vec<String> = raw.split('\n').map(last_segment).collect();
    let is_header = |l: &String| ["Name", "Id", "Version", "Available"].iter().all(|w| l.split_whitespace().any(|x| x == *w));
    let Some(h) = lines.iter().position(is_header) else { return Vec::new() };
    let col = |name: &str| lines[h].find(name).map(|b| lines[h][..b].chars().count());
    let (id_at, ver_at, avail_at, src_at) = (col("Id"), col("Version"), col("Available"), col("Source"));
    let mut items = Vec::new();
    for line in &lines[h + 1..] {
        let t = line.trim();
        if t.is_empty() || t.chars().all(|c| "-─= ".contains(c)) || t.contains("version numbers that cannot be determined") {
            continue;
        }
        if FOOTER.is_match(t) {
            break;
        }
        let chars: Vec<char> = line.chars().collect();
        let cut = |a: usize, b: usize| chars[a.min(chars.len())..b.min(chars.len()).max(a.min(chars.len()))].iter().collect::<String>().trim().to_string();
        let mut f = [String::new(), String::new(), String::new(), String::new(), String::new()];
        if let (Some(i), Some(v), Some(a)) = (id_at, ver_at, avail_at) {
            if i > 0 && v > i && a > v && chars.len() >= a {
                let s = src_at.filter(|&s| s > a).unwrap_or(chars.len());
                f = [cut(0, i), cut(i, v), cut(v, a), cut(a, s), cut(s, chars.len())];
            }
        }
        let bad = |s: &str| s.is_empty() || s.contains(char::is_whitespace);
        if bad(&f[1]) || bad(&f[3]) {
            let cols: Vec<&str> = GAP.split(t).collect();
            if cols.len() >= 4 {
                f = std::array::from_fn(|i| cols.get(i).unwrap_or(&"").to_string());
            }
        }
        let [name, id, version, available, source] = f;
        if !bad(&id) && !available.is_empty() {
            let name = if name.is_empty() { id.clone() } else { name };
            items.push(json!({ "name": name, "id": id, "version": version, "available": available, "source": source }));
        }
    }
    items
}

/// One listing at a time; a second caller waits and shares the result.
static LIST: Mutex<Option<Arc<OnceLock<Value>>>> = Mutex::new(None);
static LIST_CANCEL: AtomicBool = AtomicBool::new(false);

pub fn list_upgrades() -> Value {
    let job = {
        let mut current = LIST.lock().unwrap();
        current
            .get_or_insert_with(|| {
                LIST_CANCEL.store(false, Relaxed);
                Arc::new(OnceLock::new())
            })
            .clone()
    };
    let result = job.get_or_init(run_list).clone();
    let mut current = LIST.lock().unwrap();
    if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, &job)) {
        *current = None;
    }
    result
}

fn run_list() -> Value {
    let avail = available();
    if avail["supported"] != true {
        return json!({ "supported": false, "reason": avail["reason"], "items": [] });
    }
    // Through cmd with chcp 65001 so winget emits UTF-8 whatever the code page.
    let res = proc::run_cancellable(
        cmd("chcp 65001 >nul & winget upgrade --include-unknown --accept-source-agreements --disable-interactivity"),
        Duration::from_secs(180),
        Some(&LIST_CANCEL),
    );
    if res.cancelled {
        return json!({ "supported": true, "items": [], "cancelled": true });
    }
    if res.timed_out {
        return json!({ "supported": true, "items": [], "timeout": true });
    }
    json!({ "supported": true, "items": parse_upgrades(&res.stdout) })
}

pub fn cancel_list() -> Value {
    let running = LIST.lock().unwrap().is_some();
    if running {
        LIST_CANCEL.store(true, Relaxed);
    }
    json!({ "ok": running })
}

/// winget processes Moondrive didn't start; they make ours wait.
pub fn others() -> Value {
    let res = proc::powershell(
        "Get-CimInstance Win32_Process -Filter \"Name='winget.exe'\" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; cmd = $_.CommandLine; started = [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress",
        15,
    );
    static EXE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^"[^"]+"\s*|^\S+\s+"#).unwrap());
    static VERB: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(install|upgrade|uninstall|source|list|search)\b").unwrap());
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)--id\s+"?([^\s"]+)"#).unwrap());
    let rows = parse_ps_json(&res.stdout);
    let out: Vec<Value> = rows
        .iter()
        .filter_map(|r| {
            let line = EXE.replace(r["cmd"].as_str()?, "").trim().to_string();
            let verb = VERB.find(&line).map(|m| m.as_str().to_lowercase()).unwrap_or_else(|| "task".into());
            let id = ID.captures(&line).map(|c| c[1].to_string()).unwrap_or_default();
            Some(json!({ "pid": r["pid"], "verb": verb, "id": id, "cmd": line, "started": r["started"] }))
        })
        .collect();
    json!(out)
}

pub fn parse_ps_json(stdout: &str) -> Vec<Value> {
    let text = strip_ansi(stdout);
    let text = text.trim_start_matches('\u{feff}').trim();
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Array(a)) => a,
        Ok(v @ Value::Object(_)) => vec![v],
        _ => Vec::new(),
    }
}

/// Turn a console line into (phase, percent); either may be unknown.
/// `Some(None)` percent means "clear it".
fn phase(line: &str) -> (Option<&'static str>, Option<Option<u64>>) {
    static BYTES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)([\d.]+)\s*(KB|MB|GB|B)\s*/\s*([\d.]+)\s*(KB|MB|GB|B)").unwrap());
    static PCT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*[█▒\s]*\s(\d{1,3})%\s*$").unwrap());
    let unit = |u: &str| match u.to_ascii_lowercase().as_str() {
        "kb" => 1e3,
        "mb" => 1e6,
        "gb" => 1e9,
        _ => 1.0,
    };
    if let Some(m) = BYTES.captures(line) {
        let done: f64 = m[1].parse().unwrap_or(0.0) * unit(&m[2]);
        let total: f64 = m[3].parse().unwrap_or(0.0) * unit(&m[4]);
        let pct = (total > 0.0).then(|| (done / total * 100.0).round().min(100.0) as u64);
        return (Some("downloading"), Some(pct));
    }
    if let Some(m) = PCT.captures(line) {
        return (None, Some(Some(m[1].parse::<u64>().unwrap_or(0).min(100))));
    }
    let l = line.to_lowercase();
    if l.starts_with("downloading") {
        (Some("downloading"), Some(Some(0)))
    } else if l.contains("verified installer hash") {
        (Some("verifying"), None)
    } else if l.contains("starting package install") {
        (Some("installing"), Some(None))
    } else if l.contains("request to run as administrator") {
        (Some("waiting for admin"), Some(None))
    } else if l.contains("successfully installed") {
        (Some("finishing"), Some(Some(100)))
    } else {
        (None, None)
    }
}

/// Turn a failed winget run into something a person can act on.
pub fn explain_failure(code: i64, lines: &[String]) -> Value {
    static INSTALLER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:installer|uninstall) failed with exit code:?\s*(-?\d+)").unwrap());
    let text = lines.join("\n").to_lowercase();
    let ucode = code as u32;
    let hex_code = (ucode > 0xffff).then(|| format!("0x{ucode:X}"));
    let installer: Option<i64> = INSTALLER.captures(&text).and_then(|c| c[1].parse().ok());
    let out = |reason: &str, hint: &str, admin: bool| json!({ "reason": reason, "hint": hint, "hex": hex_code, "admin": admin });
    let has = |needles: &[&str]| needles.iter().any(|n| text.contains(n));
    // winget removes the old version first; for all-users apps that needs admin.
    if text.contains("uninstall failed with exit code") && matches!(installer, Some(1603 | 1730 | 5)) {
        return out("Couldn’t remove the old version", "Removing the old version needs administrator rights. Use “Retry as admin”.", true);
    }
    const TEXT: &[(&[&str], &str, &str, bool)] = &[
        (&["version number cannot be determined"], "Installed version unknown", "winget can’t read the installed version — update it from the app itself.", false),
        (&["does not apply to your system"], "Can’t update this install", "It was installed outside winget (different installer type, scope or architecture). Update it from the app itself, or uninstall and reinstall it with winget.", false),
        (&["no applicable upgrade", "no newer package versions", "no available upgrade"], "Already up to date", "Refresh the list; this update may already be installed.", false),
        (&["is pinned"], "Pinned in winget", "Remove the pin with “winget pin remove” to upgrade it.", false),
        (&["install technology is different", "install technology of the newer version"], "Different installer type", "Uninstall the current version, then install the new one.", false),
        (&["hash does not match", "installer hash mismatch"], "Download didn’t match", "The publisher changed the file; try again later.", false),
    ];
    for (needles, reason, hint, admin) in TEXT {
        if has(needles) {
            return out(reason, hint, *admin);
        }
    }
    let msi = |c: i64| -> Option<(&str, &str, bool)> {
        Some(match c {
            1602 => ("Cancelled", "", false),
            1603 => ("Installer error (1603)", "Often needs admin rights (try “Retry as admin”) or a closed app.", true),
            1618 => ("Another install is running", "Wait for it to finish and try again.", false),
            1638 => ("Another version is installed", "Uninstall the current version first.", false),
            1730 => ("Needs administrator rights", "Use “Retry as admin”.", true),
            3010 => ("Restart needed", "Restart Windows to finish.", false),
            _ => return None,
        })
    };
    if let Some((r, h, a)) = installer.and_then(msi) {
        return out(r, h, a);
    }
    const LATE: &[(&[&str], &str, &str, bool)] = &[
        (&["currently running", "close the application", "files in use", "is in use by"], "App is open", "Close the app and try again.", false),
        (&["restart required", "reboot required", "requires a restart", "requires a reboot"], "Restart needed", "Restart Windows, then try again.", false),
        (&["access is denied", "requires elevation", "must be an administrator"], "Needs administrator rights", "Use “Retry as admin”.", true),
        (&["no package found", "no installed package found"], "Package not found", "It may have been removed or renamed; refresh the list.", false),
        (&["agreements were not agreed", "agreements were not accepted"], "Agreement not accepted", "Upgrade it once from a terminal with winget to accept its terms.", false),
        (&["download failed", "failed to download", "unable to download", "network error", "no internet", "timed out", "could not resolve"], "Download failed", "Check your connection and try again.", false),
    ];
    for (needles, reason, hint, admin) in LATE {
        if has(needles) {
            return out(reason, hint, *admin);
        }
    }
    if let Some(i) = installer {
        return out(&format!("Installer error ({i})"), "See the log below for details.", false);
    }
    let w = match ucode {
        0x8a15002b => Some(("No applicable update", "winget couldn’t match the installed version; refresh the list or update it from the app itself.")),
        0x8a150011 => Some(("Download didn’t match", "The publisher changed the file; try again later.")),
        0x8a150010 => Some(("Several packages match", "Update it from the app itself or from a terminal.")),
        0x8a150014 | 0x8a150061 => Some(("Package not found", "Refresh the list.")),
        0x8a150056 => Some(("Pinned in winget", "Remove the pin with “winget pin remove”.")),
        0x8a150101 | 0x8a15010f => Some(("App is open", "Close the app and try again.")),
        0x8a150102 => Some(("Another install is running", "Wait for it to finish and try again.")),
        0x8a150103 => Some(("A file is in use", "Close the app and try again.")),
        0x8a150104 => Some(("A dependency is missing", "Install the missing dependency first.")),
        0x8a150105 => Some(("Disk is full", "Free up space and try again.")),
        0x8a150106 => Some(("Not enough memory", "Close other apps and try again.")),
        0x8a150107 => Some(("No internet connection", "Connect and try again.")),
        0x8a150109 => Some(("Restart needed", "Restart Windows to finish, then try again.")),
        0x8a15010a => Some(("Restart needed", "Restart Windows, then try again.")),
        0x8a15010b => Some(("Installation was cancelled", "")),
        0x8a15010c => Some(("A newer version is already installed", "Refresh the list.")),
        0x8a15010d => Some(("Blocked by policy", "Your organisation blocks this install.")),
        0x8a15010e => Some(("Dependencies failed", "Try updating it from the app itself.")),
        _ => None,
    };
    if let Some((r, h)) = w {
        return out(r, h, false);
    }
    if let Some((r, h, a)) = msi(code) {
        return out(r, h, a);
    }
    match &hex_code {
        Some(x) => out("Update failed", &format!("winget error {x}. See the log below."), false),
        None => out("Update failed", "See the log below for details.", false),
    }
}

#[derive(Default)]
struct Job {
    skip: HashSet<String>,
    stop_all: bool,
    current: Option<String>,
    pid: Option<u32>,
}
static JOB: Mutex<Option<Job>> = Mutex::new(None);

fn upgrade_one(id: &str, on_line: &dyn Fn(&str, &str), on_phase: &dyn Fn(Option<&str>, Option<u64>)) -> (i64, Vec<String>, Option<String>) {
    let mut c = command("winget");
    c.args(["upgrade", "--id", id]).args(UPGRADE_FLAGS);
    let child = match c.spawn() {
        Ok(c) => c,
        Err(e) => return (1, Vec::new(), Some(e.to_string())),
    };
    if let Some(job) = JOB.lock().unwrap().as_mut() {
        job.pid = Some(child.id());
        // Skip or stop may have arrived between queuing and starting.
        if job.stop_all || job.skip.contains(id) {
            kill_tree(child.id());
        }
    }
    let mut tail: Vec<String> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    let mut last: (String, Option<u64>) = ("starting".into(), None);
    let mut update = |line: &str| {
        let (p, pct) = phase(line);
        if p.is_none() && pct.is_none() {
            return;
        }
        let next = (p.map(String::from).unwrap_or_else(|| last.0.clone()), pct.unwrap_or(last.1));
        if next != last {
            last = next;
            on_phase(Some(&last.0), last.1);
        }
    };
    let mut take = |line: &[u8], tail: &mut Vec<String>| {
        let text = String::from_utf8_lossy(line);
        let clean = last_segment(&text);
        update(&clean);
        if !is_noise(&clean) {
            tail.push(clean.clone());
            if tail.len() > 60 {
                tail.remove(0);
            }
            on_line(id, &clean);
        }
    };
    let res = proc::stream(child, Duration::from_secs(2 * 3600), None, &mut |_, chunk| {
        buf.extend_from_slice(chunk);
        // Progress bars redraw with \r and no newline, so both end a segment.
        while let Some(i) = buf.iter().position(|&b| b == b'\n' || b == b'\r') {
            let line: Vec<u8> = buf.drain(..=i).collect();
            take(&line[..line.len() - 1], &mut tail);
        }
    });
    take(&buf, &mut tail);
    (res.code, tail, None)
}

/// Upgrade ids one after another. `on_status` gets { id, status, ... } where
/// status is queued | running | done | failed | skipped | stopped.
pub fn upgrade(ids: &[String], on_line: &dyn Fn(&str, &str), on_status: &dyn Fn(Value)) -> Value {
    let avail = available();
    if avail["supported"] != true {
        return json!({ "supported": false, "reason": avail["reason"], "results": [] });
    }
    {
        let mut job = JOB.lock().unwrap();
        if job.is_some() {
            return json!({ "supported": true, "busy": true, "results": [] });
        }
        *job = Some(Job::default());
    }
    let total = ids.len();
    for (i, id) in ids.iter().enumerate() {
        on_status(json!({ "id": id, "status": "queued", "index": i, "total": total }));
    }
    let mut results = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        let skip = {
            let mut guard = JOB.lock().unwrap();
            let job = guard.as_mut().unwrap();
            let skip = (job.stop_all || job.skip.contains(id)).then(|| if job.stop_all { "stopped" } else { "skipped" });
            if skip.is_none() {
                job.current = Some(id.clone());
            }
            skip
        };
        if let Some(status) = skip {
            results.push(json!({ "id": id, "ok": false, "status": status }));
            on_status(json!({ "id": id, "status": status, "index": i, "total": total }));
            continue;
        }
        on_status(json!({ "id": id, "status": "running", "phase": "starting", "pct": null, "index": i, "total": total }));
        let (code, lines, error) = upgrade_one(id, on_line, &|p, pct| {
            on_status(json!({ "id": id, "status": "running", "phase": p, "pct": pct, "index": i, "total": total }))
        });
        let stopped = {
            let mut guard = JOB.lock().unwrap();
            let job = guard.as_mut().unwrap();
            job.current = None;
            job.pid = None;
            job.stop_all || job.skip.contains(id)
        };
        let ok = code == 0 && error.is_none() && !stopped;
        let status = if stopped { "stopped" } else if ok { "done" } else { "failed" };
        let explain = (status == "failed" && error.is_none()).then(|| explain_failure(code, &lines));
        let mut r = json!({ "id": id, "ok": ok, "status": status, "code": code, "explain": explain });
        if let Some(e) = error {
            r["error"] = json!(e);
        }
        let mut s = r.clone();
        s["lines"] = json!(lines);
        s["index"] = json!(i);
        s["total"] = json!(total);
        on_status(s);
        r["lines"] = json!(lines);
        results.push(r);
    }
    let stopped = JOB.lock().unwrap().take().is_some_and(|j| j.stop_all);
    json!({ "supported": true, "results": results, "stopped": stopped })
}

/// Skip a queued upgrade, or stop it if it is running.
pub fn cancel(id: &str) -> Value {
    let mut guard = JOB.lock().unwrap();
    let Some(job) = guard.as_mut() else { return json!({ "ok": false }) };
    job.skip.insert(id.to_string());
    let running = job.current.as_deref() == Some(id);
    if running {
        if let Some(pid) = job.pid {
            kill_tree(pid);
        }
    }
    json!({ "ok": true, "running": running })
}

pub fn cancel_all() -> Value {
    let mut guard = JOB.lock().unwrap();
    let Some(job) = guard.as_mut() else { return json!({ "ok": false }) };
    job.stop_all = true;
    if let Some(pid) = job.pid {
        kill_tree(pid);
    }
    json!({ "ok": true })
}

/// Called on quit so winget isn't left running as an orphan.
pub fn kill_all() {
    cancel_list();
    cancel_all();
}

/// Run a command as administrator (Windows shows its UAC prompt) and wait. It
/// goes through a temp .cmd file so vendor quoting survives. 1223 = declined.
pub fn run_elevated(line: &str) -> i64 {
    let file = env_dir("TEMP", "AppData\\Local\\Temp").join(format!("moondrive-admin-{}-{}.cmd", now_ms(), hex(&random_bytes::<6>())));
    if fs::write(&file, format!("@echo off\r\n{line}\r\nexit /b %errorlevel%\r\n")).is_err() {
        return 1;
    }
    let quoted = format!("'{}'", file.to_string_lossy().replace('\'', "''"));
    let script = format!(
        "try {{ $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/d /c \"\"' + {quoted} + '\"\"') -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode }} catch {{ exit 1223 }}"
    );
    let code = proc::powershell(&script, 30 * 60).code;
    let _ = fs::remove_file(&file);
    code
}

/// Upgrade one package elevated; output comes back through a temp log.
pub fn upgrade_elevated(id: &str, on_line: &dyn Fn(&str, &str)) -> Value {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || "_.+-".contains(*c)).collect();
    if safe.is_empty() {
        return json!({ "ok": false, "error": "Invalid package id." });
    }
    let log = env_dir("TEMP", "AppData\\Local\\Temp").join(format!("moondrive-winget-{}.log", now_ms()));
    on_line(id, "Asking Windows for administrator permission…");
    let code = run_elevated(&format!("winget upgrade --id {safe} {} > \"{}\" 2>&1", UPGRADE_FLAGS.join(" "), log.display()));
    let text = fs::read(&log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let _ = fs::remove_file(&log);
    let lines: Vec<String> = text.lines().map(last_segment).filter(|l| !is_noise(l)).collect();
    for l in &lines {
        on_line(id, l);
    }
    if code == 1223 {
        return json!({ "ok": false, "declined": true, "code": code, "lines": lines });
    }
    let explain = (code != 0).then(|| explain_failure(code, &lines));
    json!({ "ok": code == 0, "code": code, "lines": lines, "explain": explain })
}

pub fn busy() -> bool {
    JOB.lock().unwrap().is_some()
}
