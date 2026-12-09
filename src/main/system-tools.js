'use strict';

/* ============================================================
   system-tools.js — Windows package updates (winget) and
   startup-app management. All functions are platform-guarded;
   on non-Windows systems they resolve with { supported: false }.
   ============================================================ */

const { spawn, execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');

const IS_WIN = process.platform === 'win32';

// ------------------------------------------------------------
// Small process helpers
// ------------------------------------------------------------
function run(cmd, args, { timeout = 60000, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout, windowsHide: true, maxBuffer: 1024 * 1024 * 8, env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', err });
      }
    );
  });
}

// Matches ANSI/VT escape sequences winget emits (colours, cursor moves) even
// when its output is piped — these otherwise corrupt column alignment.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function stripAnsi(s) {
  return s.replace(ANSI_RE, '');
}

/** Strip escape sequences, carriage-return redraws, and progress-bar noise. */
function cleanConsole(text) {
  return text
    .split('\n')
    // Drop the CR of a CRLF line ending *first*; only then does a remaining
    // '\r' mean an in-place redraw (progress spinners), whose last segment wins.
    // (Splitting before stripping it turned every CRLF line into '' — the
    // cause of "0 updates" when winget had many.)
    .map((line) => stripAnsi(line.replace(/\r+$/, '').split('\r').pop()))
    .filter((line) => !/^[\s█░▒▓·\-─\\|/]*$/.test(line) || line.trim() === '')
    .join('\n');
}

// ------------------------------------------------------------
// winget
// ------------------------------------------------------------
async function wingetAvailable() {
  if (!IS_WIN) return { supported: false, reason: 'winget is only available on Windows.' };
  const res = await run('winget', ['--version'], { timeout: 15000 });
  if (res.code !== 0) {
    return { supported: false, reason: 'winget was not found. Install "App Installer" from the Microsoft Store.' };
  }
  return { supported: true, version: res.stdout.trim() };
}

/**
 * Parse the table produced by `winget upgrade`. winget separates columns with
 * runs of 2+ spaces and pads them, so splitting on /\s{2,}/ recovers the fields
 * reliably — a name's own single spaces stay intact, while column gaps split.
 * This is far more robust than slicing by header character positions, which
 * breaks when piped output uses a different code page or carries escape codes.
 */
function parseWingetUpgrade(raw) {
  const text = cleanConsole(raw);
  const lines = text.split(/\r?\n/);

  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/(^|\s)Name(\s|$)/.test(l) && /\bId\b/.test(l) && /\bVersion\b/.test(l) && /\bAvailable\b/.test(l)) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) return [];

  const header = lines[headerIdx];
  const iId = header.indexOf('Id');
  const iVersion = header.indexOf('Version');
  const iAvailable = header.indexOf('Available');
  const iSource = header.indexOf('Source');
  const canSlice = iId > 0 && iVersion > iId && iAvailable > iVersion;

  const items = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) continue;
    if (/^[-─=\s]+$/.test(t)) continue; // separator row
    if (/^\d+\s+(package|upgrade)/i.test(t)) break; // "N upgrades available." footer
    if (/have version numbers that cannot be determined/i.test(t)) continue;

    let name;
    let id;
    let version;
    let available;
    let source = '';

    // Primary: slice by the header's column positions. This survives winget's
    // truncated long names ("…"), which leave only one space before the Id.
    if (canSlice && line.length >= iAvailable) {
      name = line.slice(0, iId).trim();
      id = line.slice(iId, iVersion).trim();
      version = line.slice(iVersion, iAvailable).trim();
      available = line.slice(iAvailable, iSource > iAvailable ? iSource : undefined).trim();
      source = iSource > iAvailable ? line.slice(iSource).trim() : '';
    }

    // Fallback: if slicing looks wrong (ids/versions never contain spaces),
    // split on runs of 2+ spaces instead.
    if (!id || /\s/.test(id) || !available || /\s/.test(available)) {
      const cols = t.split(/\s{2,}/);
      if (cols.length >= 4) {
        [name, id, version, available, source] = cols;
        source = source || '';
      }
    }

    if (id && available && !/\s/.test(id)) {
      items.push({ name: name || id, id, version: version || '', available, source: source || '' });
    }
  }
  return items;
}

/**
 * Run a command and collect its output, killing the WHOLE process tree on
 * timeout or cancel. (execFile's timeout only kills the direct child — with
 * cmd.exe in front, winget would be left running as an orphan.)
 */
function runTree(cmd, args, { timeout = 60000, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let reason = null;
    const stop = (why) => {
      if (reason) return;
      reason = why;
      killTree(child);
    };
    const timer = setTimeout(() => stop('timeout'), timeout);
    if (signal) signal.onCancel = () => stop('cancelled');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: e.message, reason });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: reason ? 1 : code, stdout, stderr, reason });
    });
  });
}

let listJob = null; // { promise, signal } — one listing at a time, shared

async function wingetListUpgrades() {
  if (listJob) return listJob.promise; // a check is already running: share it
  const signal = {};
  const promise = (async () => {
    const avail = await wingetAvailable();
    if (!avail.supported) return { supported: false, reason: avail.reason, items: [] };
    const list = (extra) =>
      runTree('cmd.exe', ['/d', '/s', '/c', `chcp 65001 >nul & winget upgrade --include-unknown --accept-source-agreements${extra}`], {
        timeout: 180000,
        signal,
      });
    // Run through cmd with `chcp 65001` so winget emits UTF-8 that Node decodes
    // correctly regardless of the machine's default console code page.
    const res = await list(' --disable-interactivity');
    if (res.reason) return { supported: true, items: [], [res.reason]: true };
    let items = parseWingetUpgrade(res.stdout || '');
    // Fallback: some winget builds reject --disable-interactivity; retry without it.
    if (!items.length && /--disable-interactivity|unexpected argument|Unrecognized/i.test(res.stdout + res.stderr)) {
      const res2 = await list('');
      if (res2.reason) return { supported: true, items: [], [res2.reason]: true };
      items = parseWingetUpgrade(res2.stdout || '');
    }
    return { supported: true, items };
  })();
  listJob = { promise, signal };
  try {
    return await promise;
  } finally {
    listJob = null;
  }
}

/** Stop a running "check for updates". */
function wingetCancelList() {
  if (listJob && listJob.signal.onCancel) listJob.signal.onCancel();
  return { ok: !!listJob };
}

/**
 * Other winget processes on this machine (not started by Moondrive). winget
 * handles one install at a time, so these make our check or upgrade wait.
 */
async function wingetOthers() {
  if (!IS_WIN) return [];
  const res = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='winget.exe'" | Select-Object ProcessId, ParentProcessId, CreationDate, CommandLine | ConvertTo-Json -Compress`,
    ],
    { timeout: 15000 }
  );
  let rows = [];
  try {
    rows = parsePsJson(res.stdout);
  } catch (e) {
    return [];
  }
  const mine = new Set([process.pid]);
  if (listJob && listJob.pid) mine.add(listJob.pid);
  return (Array.isArray(rows) ? rows : [rows])
    .filter((r) => r && r.CommandLine)
    .map((r) => {
      const cmd = String(r.CommandLine).replace(/^"[^"]+"\s*|^\S+\s+/, '').trim();
      const verb = (cmd.match(/^(install|upgrade|uninstall|source|list|search)\b/i) || [])[1] || 'task';
      const id = (cmd.match(/--id\s+("?)([^\s"]+)\1/i) || [])[2] || '';
      const started = r.CreationDate ? new Date(String(r.CreationDate).replace(/\/Date\((\d+)\)\//, '$1') * 1 || r.CreationDate) : null;
      return { pid: r.ProcessId, verb: verb.toLowerCase(), id, cmd, started: started && !isNaN(started) ? started.getTime() : null };
    });
}

/** Called when Moondrive quits: don't leave winget children behind. */
function killAllWinget() {
  wingetCancelList();
  if (upgradeJob) {
    upgradeJob.stopAll = true;
    killTree(upgradeJob.child);
  }
}

/**
 * Turn a winget console line into a phase and (when shown) a download percentage.
 * winget prints progress like "  ████▒▒▒  12.0 MB / 40.0 MB" or "  52%".
 */
function wingetPhase(line) {
  const l = line.toLowerCase();
  const unit = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9 };
  const m = line.match(/([\d.]+)\s*(KB|MB|GB|B)\s*\/\s*([\d.]+)\s*(KB|MB|GB|B)/i);
  if (m) {
    const done = parseFloat(m[1]) * unit[m[2].toLowerCase()];
    const total = parseFloat(m[3]) * unit[m[4].toLowerCase()];
    return { phase: 'downloading', pct: total ? Math.min(100, Math.round((done / total) * 100)) : null };
  }
  const p = line.match(/^\s*[█▒\s]*\s(\d{1,3})%\s*$/);
  if (p) return { pct: Math.min(100, Number(p[1])) };
  if (l.startsWith('downloading')) return { phase: 'downloading', pct: 0 };
  if (l.includes('verified installer hash')) return { phase: 'verifying' };
  if (l.includes('starting package install')) return { phase: 'installing', pct: null };
  if (l.includes('request to run as administrator')) return { phase: 'waiting for admin', pct: null };
  if (l.includes('successfully installed')) return { phase: 'finishing', pct: 100 };
  return null;
}

/**
 * Turn a failed winget run into something a person can act on. Matches the
 * console output first (most specific), then winget's own HRESULT codes, then
 * the installer's exit code (MSI codes are the usual suspects).
 * Returns { reason, hint, hex }.
 */
function explainWingetFailure(code, lines = []) {
  const text = lines.join('\n').toLowerCase();
  const hex = typeof code === 'number' && code > 0xffff ? '0x' + (code >>> 0).toString(16).toUpperCase() : null;
  const installerCode = (text.match(/(?:installer|uninstall) failed with exit code:?\s*(-?\d+)/) || [])[1];
  const uninstallStep = /uninstall failed with exit code/.test(text);
  const has = (...needles) => needles.some((n) => text.includes(n));
  const out = (reason, hint, admin = false) => ({ reason, hint, hex, admin });
  // winget removes the old version before installing the new one; for apps
  // installed for all users that step needs administrator rights.
  if (uninstallStep && ['1603', '1730', '5'].includes(installerCode)) {
    return out('Couldn’t remove the old version', 'Removing the old version needs administrator rights. Use “Retry as admin”.', true);
  }

  if (has('version number cannot be determined')) return out('Installed version unknown', 'winget can’t read the installed version — update it from the app itself.');
  if (has('does not apply to your system', 'does not apply to your system or requirements')) return out('Can’t update this install', 'It was installed outside winget (different installer type, scope or architecture). Update it from the app itself, or uninstall and reinstall it with winget.');
  if (has('no applicable upgrade', 'no newer package versions', 'no available upgrade')) return out('Already up to date', 'Refresh the list; this update may already be installed.');
  if (has('is pinned', 'package is pinned')) return out('Pinned in winget', 'Remove the pin with “winget pin remove” to upgrade it.');
  if (has('install technology is different', 'install technology of the newer version')) return out('Different installer type', 'Uninstall the current version, then install the new one.');
  if (has('hash does not match', 'installer hash mismatch')) return out('Download didn’t match', 'The publisher changed the file; try again later.');

  // The installer's own exit code is more specific than anything else below.
  const MSI = {
    1602: ['Cancelled', ''],
    1603: ['Installer error (1603)', 'Often needs admin rights (try “Retry as admin”) or a closed app.', true],
    1618: ['Another install is running', 'Wait for it to finish and try again.'],
    1638: ['Another version is installed', 'Uninstall the current version first.'],
    1730: ['Needs administrator rights', 'Use “Retry as admin”.', true],
    3010: ['Restart needed', 'Restart Windows to finish.'],
  };
  if (installerCode && MSI[Number(installerCode)]) return out(...MSI[Number(installerCode)]);

  if (has('currently running', 'close the application', 'files in use', 'is in use by')) return out('App is open', 'Close the app and try again.');
  if (has('restart required', 'reboot required', 'requires a restart', 'requires a reboot')) return out('Restart needed', 'Restart Windows, then try again.');
  if (has('access is denied', 'requires elevation', 'must be an administrator')) return out('Needs administrator rights', 'Use “Retry as admin”.', true);
  if (has('no package found', 'no installed package found')) return out('Package not found', 'It may have been removed or renamed; refresh the list.');
  if (has('agreements were not agreed', 'agreements were not accepted')) return out('Agreement not accepted', 'Upgrade it once from a terminal with winget to accept its terms.');
  if (has('download failed', 'failed to download', 'unable to download', 'network error', 'no internet', 'timed out', 'could not resolve')) return out('Download failed', 'Check your connection and try again.');
  if (installerCode) return out(`Installer error (${installerCode})`, 'See the log below for details.');

  const W = {
    0x8a15002b: ['No applicable update', 'winget couldn’t match the installed version; refresh the list or update it from the app itself.'],
    0x8a150011: ['Download didn’t match', 'The publisher changed the file; try again later.'],
    0x8a150010: ['Several packages match', 'Update it from the app itself or from a terminal.'],
    0x8a150014: ['Package not found', 'Refresh the list.'],
    0x8a150056: ['Pinned in winget', 'Remove the pin with “winget pin remove”.'],
    0x8a150061: ['Package not found', 'Refresh the list.'],
    0x8a150101: ['App is open', 'Close the app and try again.'],
    0x8a150102: ['Another install is running', 'Wait for it to finish and try again.'],
    0x8a150103: ['A file is in use', 'Close the app and try again.'],
    0x8a150104: ['A dependency is missing', 'Install the missing dependency first.'],
    0x8a150105: ['Disk is full', 'Free up space and try again.'],
    0x8a150106: ['Not enough memory', 'Close other apps and try again.'],
    0x8a150107: ['No internet connection', 'Connect and try again.'],
    0x8a150109: ['Restart needed', 'Restart Windows to finish, then try again.'],
    0x8a15010a: ['Restart needed', 'Restart Windows, then try again.'],
    0x8a15010b: ['Installation was cancelled', ''],
    0x8a15010c: ['A newer version is already installed', 'Refresh the list.'],
    0x8a15010d: ['Blocked by policy', 'Your organisation blocks this install.'],
    0x8a15010e: ['Dependencies failed', 'Try updating it from the app itself.'],
    0x8a15010f: ['App is open', 'Close the app and try again.'],
  };
  const w = typeof code === 'number' && W[code >>> 0];
  if (w) return out(w[0], w[1]);

  if (code === 1603 || code === 1618 || code === 3010) return out(...MSI[code]);
  return out('Update failed', hex ? `winget error ${hex}. See the log below.` : 'See the log below for details.');
}

// The running upgrade queue (one at a time, like winget itself).
let upgradeJob = null;

/** Kill a process and everything it started (winget → installer). */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
    else child.kill('SIGTERM');
  } catch (e) {
    /* already gone */
  }
}

/**
 * Upgrade a list of package ids one after another, streaming console lines
 * through onLine(id, text) and state changes through onStatus({ id, status,
 * phase, pct, index, total }). status: queued | running | done | failed |
 * skipped | stopped. Returns a per-package result summary.
 * Use wingetCancel(id) / wingetCancelAll() while it runs.
 */
async function wingetUpgrade(ids, onLine, onStatus = () => {}) {
  const avail = await wingetAvailable();
  if (!avail.supported) return { supported: false, reason: avail.reason, results: [] };
  if (upgradeJob) return { supported: true, busy: true, results: [] };

  const job = (upgradeJob = { skip: new Set(), stopAll: false, current: null, child: null });
  const results = [];
  ids.forEach((id, i) => onStatus({ id, status: 'queued', index: i, total: ids.length }));
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (job.stopAll || job.skip.has(id)) {
        const status = job.stopAll ? 'stopped' : 'skipped';
        results.push({ id, ok: false, status });
        onStatus({ id, status, index: i, total: ids.length });
        continue;
      }
      job.current = id;
      onStatus({ id, status: 'running', phase: 'starting', pct: null, index: i, total: ids.length });
      const result = await new Promise((resolve) => {
        const child = spawn(
          'winget',
          [
            'upgrade',
            '--id', id,
            '--exact',
            '--silent',
            '--accept-package-agreements',
            '--accept-source-agreements',
            '--disable-interactivity',
            // Upgrade even when winget can't read the installed version, or the
            // package has a non-blocking pin — otherwise it refuses (0x8A15002B).
            '--include-unknown',
            '--include-pinned',
          ],
          { windowsHide: true }
        );
        job.child = child;
        const logTail = [];
        let buf = '';
        let last = { phase: 'starting', pct: null };
        const push = (chunk) => {
          buf += chunk.toString();
          const parts = buf.split(/\r?\n/);
          buf = parts.pop();
          // Progress bars redraw with \r and no newline — look at the tail too.
          const tail = stripAnsi(buf.split('\r').pop());
          for (const raw of parts.concat(tail ? [tail] : [])) {
            const segs = raw.split('\r').map(stripAnsi).filter((x) => x && x.trim());
            if (!segs.length) continue;
            const ph = wingetPhase(segs[segs.length - 1]);
            if (ph) {
              const next = { phase: ph.phase || last.phase, pct: ph.pct !== undefined ? ph.pct : last.pct };
              if (next.phase !== last.phase || next.pct !== last.pct) {
                last = next;
                onStatus({ id, status: 'running', ...next, index: i, total: ids.length });
              }
            }
          }
          for (const line of parts) {
            const clean = stripAnsi(line.split('\r').pop());
            if (clean && clean.trim() && !/^[\s█▒\-\\|/]*$/.test(clean) && !/^\s*[█▒]/.test(clean)) {
              logTail.push(clean);
              if (logTail.length > 60) logTail.shift();
              onLine && onLine(id, clean);
            }
          }
        };
        child.stdout.on('data', push);
        child.stderr.on('data', push);
        child.on('error', (e) => resolve({ id, ok: false, error: e.message }));
        child.on('close', (code) => {
          if (buf.trim()) logTail.push(stripAnsi(buf.split('\r').pop()));
          resolve({ id, ok: code === 0, code, lines: logTail.slice(), explain: code === 0 ? null : explainWingetFailure(code, logTail) });
        });
      });
      job.child = null;
      job.current = null;
      if (job.skip.has(id) || job.stopAll) {
        result.ok = false;
        result.status = 'stopped';
      } else {
        result.status = result.ok ? 'done' : 'failed';
      }
      results.push(result);
      onStatus({ id, status: result.status, code: result.code, explain: result.explain, lines: result.lines, index: i, total: ids.length });
    }
  } finally {
    upgradeJob = null;
  }
  return { supported: true, results, stopped: job.stopAll };
}

/**
 * Upgrade one package with administrator rights: Windows shows its UAC
 * prompt. The elevated process can't stream to us, so winget's output goes
 * to a temp file that we read back afterwards.
 */
async function wingetUpgradeElevated(id, onLine) {
  const safeId = String(id).replace(/[^\w.+-]/g, '');
  if (!safeId) return { ok: false, error: 'Invalid package id.' };
  const logFile = path.join(os.tmpdir(), `moondrive-winget-${process.pid}-${Date.now()}.log`);
  onLine && onLine(id, 'Asking Windows for administrator permission…');
  const code = await runElevated(
    `winget upgrade --id ${safeId} --exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity --include-unknown --include-pinned > "${logFile}" 2>&1`
  );
  let lines = [];
  try {
    lines = fs
      .readFileSync(logFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => stripAnsi(l.split('\r').pop()))
      .filter((l) => l.trim() && !/^[\s█▒\-\\|/]*$/.test(l) && !/^\s*[█▒]/.test(l));
    fs.unlink(logFile, () => {});
  } catch (e) {
    /* no output (declined before winget ran) */
  }
  lines.forEach((l) => onLine && onLine(id, l));
  if (code === 1223) return { ok: false, declined: true, code, lines };
  const ok = code === 0;
  return { ok, code, lines, explain: ok ? null : explainWingetFailure(code, lines) };
}

/** Skip a queued upgrade, or stop it if it is the one running. */
function wingetCancel(id) {
  if (!upgradeJob) return { ok: false };
  upgradeJob.skip.add(id);
  if (upgradeJob.current === id) killTree(upgradeJob.child);
  return { ok: true, running: upgradeJob.current === id };
}

/** Stop the running upgrade and skip everything still queued. */
function wingetCancelAll() {
  if (!upgradeJob) return { ok: false };
  upgradeJob.stopAll = true;
  killTree(upgradeJob.child);
  return { ok: true };
}

// ------------------------------------------------------------
// Startup apps (Windows)
// ------------------------------------------------------------
function ps(script, timeout = 30000) {
  // Force UTF-8 output so Node decodes PowerShell's stdout correctly regardless
  // of the machine's console code page (Windows PowerShell 5.1 otherwise emits
  // in the OEM/ANSI page, which mangles non-ASCII names/paths).
  const utf8Prefix = '$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ';
  return run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', utf8Prefix + script],
    { timeout }
  );
}

/** Parse JSON from PowerShell stdout, tolerating a UTF-8 BOM and stray escapes. */
function parsePsJson(stdout) {
  let out = stripAnsi(String(stdout || '')).trim();
  if (out.charCodeAt(0) === 0xfeff) out = out.slice(1); // strip BOM
  if (!out) return [];
  const json = JSON.parse(out);
  return Array.isArray(json) ? json : [json];
}

const LIST_STARTUP_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'

function Test-Disabled($bytes) {
  if (-not $bytes) { return $false }
  # Task Manager marks disabled entries with an odd first byte (3, 11, ...).
  return (($bytes[0] -band 1) -eq 1)
}

$approved = @{}
$approvedPaths = @(
  @{ Scope='user';    Kind='Run';           Path='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run' },
  @{ Scope='machine'; Kind='Run';           Path='HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run' },
  @{ Scope='machine'; Kind='Run';           Path='HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32' },
  @{ Scope='user';    Kind='StartupFolder'; Path='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder' },
  @{ Scope='machine'; Kind='StartupFolder'; Path='HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder' }
)
foreach ($ap in $approvedPaths) {
  $key = Get-Item -LiteralPath $ap.Path -ErrorAction SilentlyContinue
  if ($key) {
    foreach ($valName in $key.GetValueNames()) {
      $bytes = $key.GetValue($valName)
      $approved[$valName] = @{ disabled = (Test-Disabled $bytes); kind = $ap.Kind; scope = $ap.Scope }
    }
  }
}

$items = Get-CimInstance Win32_StartupCommand -ErrorAction SilentlyContinue | ForEach-Object {
  $name = $_.Name
  $status = $approved[$name]
  $disabled = if ($status) { $status.disabled } else { $false }
  [pscustomobject]@{
    name     = $name
    command  = $_.Command
    location = $_.Location
    user     = $_.User
    enabled  = -not $disabled
    known    = [bool]$status
  }
}

$items | ConvertTo-Json -Depth 4 -Compress
`;

async function listStartupApps() {
  if (!IS_WIN) return { supported: false, reason: 'Startup management is only available on Windows.', items: [] };
  const res = await ps(LIST_STARTUP_SCRIPT);
  if (res.code !== 0) {
    return { supported: true, items: [], error: (res.stderr || 'Could not read startup entries.').trim() };
  }
  let parsed = [];
  try {
    parsed = parsePsJson(res.stdout);
  } catch (e) {
    return { supported: true, items: [], error: 'Could not parse startup entries.' };
  }
  return { supported: true, items: parsed };
}

/**
 * Enable or disable a startup entry using the same StartupApproved mechanism
 * Windows Task Manager uses. This is non-destructive — it never deletes the
 * underlying Run entry or shortcut, only flips the approved flag.
 */
function buildToggleScript(entry, enable) {
  const name = String(entry.name || '').replace(/'/g, "''");
  const location = String(entry.location || '');
  const isFolder = /startup/i.test(location) && !/\\Run/i.test(location);
  const isMachine = /^HKLM/i.test(location) || /Common/i.test(location);

  const subkey = isFolder ? 'StartupFolder' : 'Run';
  const hive = isMachine ? 'HKLM:' : 'HKCU:';
  const keyPath = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\${subkey}`;

  // 02 = enabled, 03 = disabled; both followed by a zeroed FILETIME.
  const firstByte = enable ? 2 : 3;
  return `
$ErrorActionPreference = 'Stop'
$key = '${keyPath}'
if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
$bytes = [byte[]](${firstByte},0,0,0,0,0,0,0,0,0,0,0)
New-ItemProperty -LiteralPath $key -Name '${name}' -PropertyType Binary -Value $bytes -Force | Out-Null
Write-Output 'OK'
`;
}

async function setStartupApp(entry, enable) {
  if (!IS_WIN) return { supported: false, reason: 'Startup management is only available on Windows.' };
  const res = await ps(buildToggleScript(entry, enable));
  if (res.code !== 0 || !/OK/.test(res.stdout)) {
    const msg = (res.stderr || 'Could not change this entry. Machine-wide entries may require running Moondrive as administrator.').trim();
    return { supported: true, ok: false, error: msg };
  }
  return { supported: true, ok: true };
}

// ------------------------------------------------------------
// Installed apps (list + uninstall) — Windows
// ------------------------------------------------------------
const LIST_APPS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$paths = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
$apps = foreach ($p in $paths) { Get-ItemProperty $p -ErrorAction SilentlyContinue }
$apps |
  Where-Object {
    $_.DisplayName -and $_.UninstallString -and
    -not $_.SystemComponent -and
    ($_.ReleaseType -notin @('Security Update','Update Rollup','Hotfix')) -and
    -not $_.ParentKeyName
  } |
  ForEach-Object {
    $scope = if ($_.PSPath -match 'HKEY_CURRENT_USER') { 'user' } else { 'machine' }
    [pscustomobject]@{
      name        = $_.DisplayName
      version     = $_.DisplayVersion
      publisher   = $_.Publisher
      installDate = $_.InstallDate
      size        = if ($_.EstimatedSize) { [int64]$_.EstimatedSize * 1024 } else { 0 }
      uninstall   = $_.UninstallString
      quiet       = $_.QuietUninstallString
      location    = $_.InstallLocation
      key         = $_.PSChildName
      scope       = $scope
    }
  } |
  Sort-Object name -Unique |
  ConvertTo-Json -Depth 3 -Compress
`;

async function listInstalledApps() {
  if (!IS_WIN) return { supported: false, reason: 'Uninstalling apps is only available on Windows.', items: [] };
  const res = await ps(LIST_APPS_SCRIPT, 45000);
  if (res.code !== 0) {
    return { supported: true, items: [], error: (res.stderr || 'Could not read installed apps.').trim() };
  }
  let parsed = [];
  try {
    parsed = parsePsJson(res.stdout);
  } catch (e) {
    return { supported: true, items: [], error: 'Could not parse installed apps.' };
  }
  // Assign a stable composite id and keep only the fields the UI needs.
  const items = parsed.map((a) => ({
    id: `${a.scope}|${a.key}`,
    name: a.name,
    version: a.version || '',
    publisher: a.publisher || '',
    installDate: a.installDate || '',
    size: a.size || 0,
    scope: a.scope,
    _uninstall: a.uninstall || '',
    _quiet: a.quiet || '',
  }));
  return { supported: true, items };
}

/** Turn an app's registry uninstall string into a runnable command. */
function buildUninstallCommand(app) {
  const str = app._quiet || app._uninstall;
  if (!str) return null;
  // MSI products: rewrite the install/repair invocation into a silent uninstall.
  if (/msiexec/i.test(str)) {
    const guid = str.match(/\{[0-9A-Fa-f-]{36}\}/);
    if (guid) return `msiexec.exe /x ${guid[0]} /quiet /norestart`;
  }
  // Otherwise run the vendor uninstaller. QuietUninstallString (when present) is
  // silent; a plain UninstallString may open the vendor's own uninstaller UI.
  return str;
}

let elevatedCache = null;
/** Is Moondrive itself running as administrator? (fltmc only succeeds when elevated.) */
async function isElevated() {
  if (elevatedCache === null) elevatedCache = (await run('fltmc', [], { timeout: 10000 })).code === 0;
  return elevatedCache;
}

/**
 * Run an uninstall command elevated: Windows shows its UAC prompt, and we wait
 * for the uninstaller to finish. The command goes through a temp .cmd file so
 * vendor quoting survives untouched. Exit 1223 = the user declined the prompt.
 */
function runElevated(cmd) {
  const file = path.join(os.tmpdir(), `moondrive-uninstall-${process.pid}-${Date.now()}.cmd`);
  fs.writeFileSync(file, `@echo off\r\n${cmd}\r\nexit /b %errorlevel%\r\n`);
  const q = (s) => "'" + s.replace(/'/g, "''") + "'";
  const script =
    `try { $p = Start-Process -FilePath 'cmd.exe' -ArgumentList ('/d /c ""' + ${q(file)} + '""') -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    timeout: 30 * 60000,
  }).then((res) => {
    fs.unlink(file, () => {});
    return res.code;
  });
}

async function uninstallApp(app, onLine) {
  if (!IS_WIN) return { supported: false, reason: 'Uninstalling apps is only available on Windows.' };
  const cmd = buildUninstallCommand(app);
  if (!cmd) return { supported: true, ok: false, error: 'No uninstall command is registered for this app.' };

  // Apps installed for all users need admin rights to remove. A silent MSI
  // can't ask for them itself (it just fails with 1603), so ask Windows first.
  if (app.scope === 'machine' && !(await isElevated())) {
    onLine && onLine(`Asking Windows for administrator permission to remove ${app.name}…`);
    const code = await runElevated(cmd);
    if (code === 1223) return { supported: true, ok: false, code, declined: true };
    onLine && onLine(code === 0 ? 'Uninstaller finished.' : `Uninstaller exited with code ${code}.`);
    return { supported: true, ok: code === 0 || code === 3010, code, restart: code === 3010 };
  }

  return new Promise((resolve) => {
    // chcp 65001 so any UTF-8 output from the vendor uninstaller reads cleanly.
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `chcp 65001 >nul & ${cmd}`], { windowsHide: true });
    let buf = '';
    const push = (chunk) => {
      buf += chunk.toString();
      const parts = buf.split(/\r?\n/);
      buf = parts.pop();
      for (const line of parts) {
        const clean = stripAnsi(line.split('\r').pop());
        if (clean && clean.trim()) onLine && onLine(clean);
      }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => resolve({ supported: true, ok: false, error: e.message }));
    child.on('close', (code) => resolve({ supported: true, ok: code === 0, code }));
  });
}


module.exports = {
  IS_WIN,
  wingetAvailable,
  wingetListUpgrades,
  wingetUpgrade,
  wingetCancel,
  wingetCancelAll,
  wingetCancelList,
  wingetUpgradeElevated,
  runTree, // exported for testing
  wingetOthers,
  killAllWinget,
  wingetPhase, // exported for testing
  explainWingetFailure, // exported for testing
  parseWingetUpgrade, // exported for testing
  parsePsJson, // exported for testing
  stripAnsi, // exported for testing
  listStartupApps,
  setStartupApp,
  listInstalledApps,
  uninstallApp,
};
