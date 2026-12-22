//! Run console programs without a window, killing the whole process tree on
//! timeout or cancel (killing only the direct child would orphan winget).

use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const NO_WINDOW: u32 = 0x0800_0000;

pub fn command(program: &str) -> Command {
    let mut c = Command::new(program);
    c.creation_flags(NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    c
}

/// cmd.exe with its own quoting rules: `/s` strips just the outer quotes.
pub fn cmd(line: &str) -> Command {
    let mut c = command("cmd.exe");
    c.raw_arg(format!("/d /s /c \"{line}\""));
    c
}

pub fn kill_tree(pid: u32) {
    let _ = command("taskkill").args(["/pid", &pid.to_string(), "/t", "/f"]).output();
}

#[derive(Default)]
pub struct Output {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
}

fn pump(mut r: impl Read + Send + 'static, is_err: bool, tx: mpsc::Sender<(bool, Vec<u8>)>) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 || tx.send((is_err, buf[..n].to_vec())).is_err() {
                break;
            }
        }
    });
}

/// Run to completion, handing each chunk of output to `on_chunk` as it arrives.
pub fn stream(mut child: Child, timeout: Duration, cancel: Option<&AtomicBool>, on_chunk: &mut dyn FnMut(bool, &[u8])) -> Output {
    let (tx, rx) = mpsc::channel();
    if let Some(o) = child.stdout.take() {
        pump(o, false, tx.clone());
    }
    if let Some(e) = child.stderr.take() {
        pump(e, true, tx.clone());
    }
    drop(tx);
    let started = Instant::now();
    let mut out = Output::default();
    let mut exit: Option<(Instant, i64)> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok((is_err, chunk)) => on_chunk(is_err, &chunk),
            Err(mpsc::RecvTimeoutError::Disconnected) if exit.is_some() => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if exit.is_none() {
            if let Ok(Some(status)) = child.try_wait() {
                exit = Some((Instant::now(), status.code().map(i64::from).unwrap_or(1)));
            } else if !out.timed_out && !out.cancelled {
                out.timed_out = started.elapsed() > timeout;
                out.cancelled = cancel.is_some_and(|c| c.load(Relaxed));
                if out.timed_out || out.cancelled {
                    kill_tree(child.id());
                }
            }
        } else if exit.is_some_and(|(at, _)| at.elapsed() > Duration::from_secs(2)) {
            break; // a grandchild is holding the pipe open
        }
    }
    out.code = if out.timed_out || out.cancelled { 1 } else { exit.map_or(1, |e| e.1) };
    out
}

pub fn run_cancellable(mut c: Command, timeout: Duration, cancel: Option<&AtomicBool>) -> Output {
    let child = match c.spawn() {
        Ok(child) => child,
        Err(e) => return Output { code: 1, stderr: e.to_string(), ..Output::default() },
    };
    let (mut so, mut se) = (Vec::new(), Vec::new());
    let mut out = stream(child, timeout, cancel, &mut |is_err, b| {
        let buf = if is_err { &mut se } else { &mut so };
        if buf.len() < 8 << 20 {
            buf.extend_from_slice(b);
        }
    });
    out.stdout = String::from_utf8_lossy(&so).into_owned();
    out.stderr = String::from_utf8_lossy(&se).into_owned();
    out
}

pub fn run(c: Command, timeout_secs: u64) -> Output {
    run_cancellable(c, Duration::from_secs(timeout_secs), None)
}

pub fn powershell(script: &str, timeout_secs: u64) -> Output {
    let mut c = command("powershell.exe");
    let script = format!("$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; {script}");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script]);
    run(c, timeout_secs)
}
