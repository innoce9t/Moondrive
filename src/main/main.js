'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, Notification, clipboard } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = fs.promises;

const { ScanSession, findDuplicates, findJunk } = require('./scanner');
const { ParallelScanSession } = require('./parallel-scan');
const { WinFastScanSession } = require('./win-fast-scan');
const { ScanCache } = require('./scan-cache');
const gemini = require('./gemini');
const chatgpt = require('./chatgpt');
const { Store } = require('./store');
const systemTools = require('./system-tools');
const { Scheduler, cleanSchedule, nextRunOf, describe: describeSchedule } = require('./scheduler');
const backup = require('./backup');
const organizer = require('./organize');
const scanDiff = require('./scan-diff');
const { ActivityLog } = require('./activity-log');

// ---------------------------------------------------------------------------
// Activity log: every handler below that changes something is recorded.
// ---------------------------------------------------------------------------
let activityLog = null;
function audit(entry) {
  if (activityLog) activityLog.add(entry);
}
const brief = (x) => (typeof x === 'string' ? x : (x && (x.path || x.name || x.source || x.folderPath)) || '');
const failed = (res) => !!res && (res.ok === false || !!res.error);
const errOf = (res) => (res && (res.error || res.reason)) || '';
/** channel → (args, result) => log entry, or null to skip */
const AUDIT = {
  'scan:start': ([p], r) => (r && r.superseded ? null : { kind: 'scan', action: r && r.cancelled ? 'Scan cancelled' : 'Scanned folder', target: p, summary: r && r.stats ? `${r.stats.files} files · ${r.stats.dirs} folders` : errOf(r) }),
  'fs:trash': ([p], r) => ({ kind: 'files', action: 'Moved to Trash', target: p, summary: errOf(r) }),
  'fs:trashMany': ([paths], r) => ({ kind: 'files', action: `Moved ${(paths || []).length} items to Trash`, target: (paths || [])[0] || '', summary: errOf(r), detail: paths }),
  'fs:createFolder': ([a], r) => ({ kind: 'files', action: 'Created folder', target: a && a.parent ? path.join(a.parent, a.name || '') : '', summary: errOf(r) }),
  'fs:move': ([a], r) => ({ kind: 'files', action: 'Moved / renamed', target: a ? `${a.from} → ${a.to}` : '', summary: errOf(r) }),
  'organize:apply': ([a], r) => {
    const res = (r && r.results) || [];
    const okN = res.filter((x) => x.ok).length;
    return { kind: 'organize', action: `Organized folder (${okN} of ${res.length} moved)`, target: a && a.folderPath, ok: okN === res.length, summary: res.filter((x) => !x.ok).map((x) => `${path.basename(x.from)}: ${x.error}`).slice(0, 5).join('; '), detail: res.map((x) => (x.ok ? `${x.from} → ${x.to}` : `FAILED ${x.from}: ${x.error}`)) };
  },
  'organize:undo': (_a, r) => ({ kind: 'organize', action: 'Undid organize', summary: errOf(r) }),
  'backups:save': ([set], r) => ({ kind: 'backup', action: 'Saved backup settings', target: set && `${set.name || ''} (${set.source || ''} → ${set.destination || ''})`, summary: errOf(r) }),
  'backups:delete': ([id], r) => ({ kind: 'backup', action: 'Deleted backup', target: id, summary: errOf(r) }),
  'schedules:saveScan': ([s], r) => ({ kind: 'schedule', action: 'Saved scan schedule', target: brief(s), summary: errOf(r) }),
  'schedules:deleteScan': ([id], r) => ({ kind: 'schedule', action: 'Deleted scan schedule', target: id, summary: errOf(r) }),
  'sandbox:addRoot': (_a, r) => (r && r.canceled ? null : { kind: 'access', action: 'Granted folder access', target: brief(r) || (r && r.folders && r.folders.slice(-1)[0]) || '', summary: errOf(r) }),
  'sandbox:removeFolder': ([f], r) => ({ kind: 'access', action: 'Removed folder access', target: f, summary: errOf(r) }),
  'sandbox:grantSuggested': ([f], r) => ({ kind: 'access', action: 'Granted folder access', target: f, summary: errOf(r) }),
  'settings:set': ([a], r) => (a && a.key ? { kind: 'settings', action: 'Changed setting', target: a.key, summary: errOf(r) } : null), // never the value (may be a key)
  'startup:set': ([a], r) => ({ kind: 'apps', action: a && a.enable ? 'Enabled startup app' : 'Disabled startup app', target: a && a.entry && (a.entry.name || a.entry.command), summary: errOf(r) }),
  'history:clear': (_a, r) => ({ kind: 'settings', action: 'Cleared scan history', summary: errOf(r) }),
  'chatgpt:logout': (_a, r) => ({ kind: 'settings', action: 'Signed out of ChatGPT', summary: errOf(r) }),
  'mcp:addToClaude': (_a, r) => ({ kind: 'settings', action: 'Added Moondrive MCP server to Claude', summary: errOf(r) }),
};
{
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) =>
    handle(channel, async (event, ...args) => {
      const rule = AUDIT[channel];
      if (!rule) return fn(event, ...args);
      try {
        const res = await fn(event, ...args);
        const entry = rule(args, res);
        if (entry) audit({ ok: !failed(res), ...entry });
        return res;
      } catch (e) {
        const entry = rule(args, null);
        if (entry) audit({ ...entry, ok: false, summary: e.message });
        throw e;
      }
    });
}
const crypto = require('crypto');

const isDev = process.argv.includes('--dev');
// Launched by Windows at sign-in: start in the tray without showing the window.
const startHidden = process.argv.includes('--hidden');

let tray = null;
let scheduler = null;
let isQuitting = false;
/** Running backups by set id, so they can be cancelled. */
const runningBackups = new Map();

let mainWindow = null;
let store = null;
/** On-disk saved scans, so reopening the app doesn't require a rescan. */
let scanCache = null;
let cacheSaveTimer = null;

/** Currently running scan session, so we can cancel it. */
let activeScan = null;
/** Last completed scan result — kept in main so AI/duplicate calls can reuse it. */
let lastScan = null;
/** Last applied auto-organise batch, for one-click undo. */
let lastOrganizeBatch = null;
/** Cache of installed apps by id, so uninstall runs by id (never a renderer-supplied command). */
const installedAppsById = new Map();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#050813',
    title: 'Moondrive',
    // Taskbar / window icon in dev; packaged builds also embed it via electron-builder.
    icon: path.join(__dirname, '..', '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    show: false,
    // Draw our own title bar: the app's top bar doubles as the window drag
    // region, and the native min/max/close buttons are tinted to match.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform !== 'darwin'
      ? { titleBarOverlay: { color: '#060a17', symbolColor: '#9fb0d8', height: 52 } }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload needs require(); renderer stays isolated
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (!startHidden) mainWindow.show();
  });

  // Closing hides to the tray (when enabled) so scheduled scans/backups keep running.
  mainWindow.on('close', (e) => {
    if (isQuitting || !store || store.get('keepInTray') === false) return;
    e.preventDefault();
    mainWindow.hide();
    if (!store.get('trayHintShown')) {
      store.set('trayHintShown', true);
      notify('Moondrive is still running', 'Scheduled scans and backups keep running in the tray. Right-click the tray icon to quit.');
    }
  });
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Windows groups taskbar entries and notifications by this id; match the build appId.
if (process.platform === 'win32') app.setAppUserModelId('com.moondrive.app');

// One Moondrive at a time: a second launch just shows the running one.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

app.on('before-quit', () => {
  isQuitting = true;
  systemTools.killAllWinget(); // don't leave winget running as an orphan
});

app.whenReady().then(() => {
  if (!gotLock) return;
  store = new Store(path.join(app.getPath('userData'), 'moondrive-settings.json'));
  scanCache = new ScanCache(path.join(app.getPath('userData'), 'scan-cache'));
  activityLog = new ActivityLog(path.join(app.getPath('userData'), 'activity-log.jsonl'), (entry) => sendToUi('activity:new', entry));
  registerIpc();
  createWindow();
  createTray();
  startScheduler();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

function showWindow() {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function notify(title, body) {
  try {
    if (Notification.isSupported()) new Notification({ title, body, icon: appIconPath() }).show();
  } catch (e) {
    /* notifications are best-effort */
  }
}

function appIconPath() {
  return path.join(__dirname, '..', '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
}

function createTray() {
  try {
    let img = nativeImage.createFromPath(appIconPath());
    if (process.platform !== 'win32') img = img.resize({ width: 18, height: 18 });
    tray = new Tray(img);
  } catch (e) {
    console.warn('[moondrive] tray unavailable:', e.message);
    return;
  }
  tray.setToolTip('Moondrive');
  tray.on('click', () => showWindow());
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray) return;
  const backups = store.get('backups') || [];
  const scans = store.get('scanSchedules') || [];
  const nextJobs = [...scans.map((s) => ({ label: `Scan ${s.path}`, next: s.nextRun })), ...backups.map((b) => ({ label: `Back up ${b.name}`, next: b.nextRun }))]
    .filter((j) => j.next)
    .sort((a, b) => a.next - b.next)
    .slice(0, 3);
  const menu = Menu.buildFromTemplate([
    { label: 'Open Moondrive', click: () => showWindow() },
    { type: 'separator' },
    ...(nextJobs.length
      ? [{ label: 'Next scheduled', enabled: false }, ...nextJobs.map((j) => ({ label: `${j.label} — ${new Date(j.next).toLocaleString()}`, enabled: false })), { type: 'separator' }]
      : []),
    ...(backups.length
      ? [{ label: 'Back up now', submenu: backups.map((b) => ({ label: b.name, click: () => scheduler && scheduler.runNow(`backup:${b.id}`) })) }, { type: 'separator' }]
      : []),
    { label: 'Quit Moondrive', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// ---------------------------------------------------------------------------
// Scheduler: scheduled scans + backups
// ---------------------------------------------------------------------------
function listJobs() {
  return [
    ...(store.get('scanSchedules') || []).map((s) => ({ key: `scan:${s.id}`, kind: 'scan', item: s, schedule: s.schedule, lastRun: s.lastRun, nextRun: s.nextRun })),
    ...(store.get('backups') || []).map((b) => ({ key: `backup:${b.id}`, kind: 'backup', item: b, schedule: b.schedule, lastRun: b.lastRun, nextRun: b.nextRun })),
  ];
}

function updateJob(key, patch) {
  const [kind, id] = key.split(':');
  const listKey = kind === 'scan' ? 'scanSchedules' : 'backups';
  const list = (store.get(listKey) || []).map((x) => (x.id === id ? { ...x, ...patch } : x));
  store.set(listKey, list);
  sendToUi('schedules:changed', {});
  refreshTrayMenu();
}

function sendToUi(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
}

async function runJob(job) {
  if (job.kind === 'scan') {
    if (!store.isPathAllowed(job.item.path)) return { ok: false, error: 'folder is no longer granted' };
    if (!mainWindow) createWindow();
    // The window's scan queue runs it (after any scan in progress).
    sendToUi('schedule:scan', { path: job.item.path });
    audit({ kind: 'schedule', action: 'Scheduled scan started', target: job.item.path });
    return { ok: true, summary: 'Scan started' };
  }
  return runBackupSet(job.item, { scheduled: true });
}

async function runBackupSet(set, { scheduled = false } = {}) {
  if (runningBackups.has(set.id)) return { ok: false, error: 'This backup is already running.' };
  const run = { cancelled: false };
  runningBackups.set(set.id, run);
  sendToUi('backup:progress', { id: set.id, running: true, files: 0, bytesCopied: 0 });
  try {
    const res = await backup.runBackup(set, {
      isCancelled: () => run.cancelled,
      onProgress: (p) => sendToUi('backup:progress', { id: set.id, running: true, ...p }),
    });
    sendToUi('backup:progress', { id: set.id, running: false, result: res });
    audit({
      kind: 'backup',
      action: res.cancelled ? 'Backup cancelled' : scheduled ? 'Scheduled backup ran' : 'Backup ran',
      target: `${set.name} (${set.source} → ${set.destination})`,
      ok: !!res.ok || !!res.cancelled,
      summary: res.summary || res.error || '',
    });
    if (res.ok) {
      if (scheduled || !mainWindow || !mainWindow.isVisible()) notify(`Backup “${set.name}” finished`, res.summary);
    } else if (!res.cancelled) notify(`Backup “${set.name}” failed`, res.error || 'Unknown error');
    return res;
  } catch (e) {
    sendToUi('backup:progress', { id: set.id, running: false, result: { ok: false, error: e.message } });
    notify(`Backup “${set.name}” failed`, e.message);
    audit({ kind: 'backup', action: 'Backup failed', target: set.name, ok: false, summary: e.message });
    return { ok: false, error: e.message };
  } finally {
    runningBackups.delete(set.id);
  }
}

function startScheduler() {
  scheduler = new Scheduler({ listJobs, updateJob, runJob });
  scheduler.start();
}

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

// ---------------------------------------------------------------------------
// MCP server registration info
// ---------------------------------------------------------------------------
function mcpLaunch() {
  const script = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar', 'src', 'mcp', 'server.js')
    : path.join(__dirname, '..', 'mcp', 'server.js');
  return { command: process.execPath, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

function claudeConfigPath() {
  const base = process.platform === 'win32' ? process.env.APPDATA : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') : path.join(os.homedir(), '.config');
  return path.join(base, 'Claude', 'claude_desktop_config.json');
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc() {
  // --- Settings / sandbox -------------------------------------------------
  ipcMain.handle('settings:getAll', () => store.getAll());

  ipcMain.handle('settings:set', (_e, { key, value }) => {
    const allowed = [
      'aiProvider',
      'chatgptModel',
      'fastWindowsScan',
      'motionPreference',
      'geminiApiKey',
      'geminiModel',
      'followSymlinks',
      'scanConcurrency',
      'sameDeviceOnly',
      'skipSystemPaths',
      'dedupHardlinks',
      'fastRescan',
      'useWorkers',
      'watchDrive',
      'graphSpacing',
      'keepInTray',
      'startWithWindows',
    ];
    if (!allowed.includes(key)) throw new Error(`Setting "${key}" is not writable.`);
    if (key === 'startWithWindows') {
      if (!app.isPackaged) throw new Error('“Start with Windows” works in the installed app only.');
      app.setLoginItemSettings({ openAtLogin: !!value, args: ['--hidden'] });
    }
    store.set(key, value);
    return store.getAll();
  });

  ipcMain.handle('sandbox:pickFolder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Grant Moondrive access to a folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const folder = result.filePaths[0];
    const folders = store.addAllowedFolder(folder);
    return { canceled: false, folder, allowedFolders: folders };
  });

  ipcMain.handle('sandbox:addRoot', async () => {
    // Grant the system root / drive roots. Requires an explicit confirm dialog.
    const roots = getSystemRoots();
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancel', 'Grant root access'],
      defaultId: 0,
      cancelId: 0,
      title: 'Grant root access',
      message: 'Grant Moondrive access to your entire drive?',
      detail:
        `This lets Moondrive scan and (with confirmation) delete anything under:\n\n${roots.join('\n')}\n\n` +
        'System files may be included. Deletions always move items to the Trash and require confirmation, but proceed with care.',
    });
    if (choice.response !== 1) return { canceled: true };
    let folders = store.getAll().allowedFolders;
    for (const r of roots) folders = store.addAllowedFolder(r);
    return { canceled: false, allowedFolders: folders, roots };
  });

  ipcMain.handle('sandbox:removeFolder', (_e, folder) => {
    return store.removeAllowedFolder(folder);
  });

  ipcMain.handle('sandbox:list', () => store.getAll().allowedFolders);

  ipcMain.handle('sandbox:suggestFolders', () => suggestFolders());

  // Grant one of the *suggested* folders without a dialog. We re-validate the
  // path against the suggestion list so the renderer can't grant arbitrary
  // paths through this channel.
  ipcMain.handle('sandbox:grantSuggested', (_e, folder) => {
    const allowed = suggestFolders();
    if (!allowed.includes(path.resolve(folder))) {
      throw new Error('That folder is not in the suggested list.');
    }
    const folders = store.addAllowedFolder(folder);
    return { ok: true, folder: path.resolve(folder), allowedFolders: folders };
  });

  // --- Scanning -----------------------------------------------------------
  ipcMain.handle('scan:start', async (_e, folderPath) => {
    if (!store.isPathAllowed(folderPath)) {
      throw new Error('That folder is outside the sandbox. Grant access to it first.');
    }
    if (activeScan) activeScan.cancel();
    stopDriveWatch();

    const s = store.getAll();
    const fastRescan = !!s.fastRescan;
    // Incremental reuse only when rescanning the same root we last scanned.
    const previousTree =
      fastRescan && lastScan && lastScan.root && path.resolve(lastScan.root.path) === path.resolve(folderPath)
        ? lastScan.root
        : null;

    const options = {
      followSymlinks: !!s.followSymlinks,
      concurrency: Number(s.scanConcurrency) || 48,
      sameDeviceOnly: !!s.sameDeviceOnly,
      skipSystemPaths: s.skipSystemPaths !== false,
      dedupHardlinks: s.dedupHardlinks !== false,
      fastRescan,
      previousTree,
      recordDirMtimes: fastRescan, // so this scan's tree carries dir mtimes for next time
      onProgress: (p) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scan:progress', p);
      },
      // Progressive rendering: stream each completed top-level subtree (shallow).
      onSubtree: (subtree) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('scan:partial', { rootPath: folderPath, child: shallowNode(subtree) });
        }
      },
    };

    // Fastest available engine first: the native Windows enumerator (sizes come
    // straight from the directory listing), then worker threads, then the
    // portable async scanner. Fast rescan needs per-folder reuse, which only the
    // portable scanner implements, so it keeps that path.
    const useNative = process.platform === 'win32' && s.fastWindowsScan !== false && !previousTree;
    const makePortable = () =>
      s.useWorkers ? new ParallelScanSession(folderPath, { ...options, workers: 0 }) : new ScanSession(folderPath, options);
    let session = useNative
      ? new WinFastScanSession(folderPath, { ...options, cacheDir: app.getPath('userData') })
      : makePortable();
    activeScan = session;

    try {
      let result;
      try {
        result = await session.run();
      } catch (err) {
        if (!(session instanceof WinFastScanSession) || session.cancelled) throw err;
        // Native enumerator unavailable (e.g. PowerShell blocked) — fall back.
        console.warn('[moondrive] fast scan failed, falling back:', err.message);
        session = makePortable();
        activeScan = session;
        result = await session.run();
      }
      // A newer scan may have started (and cancelled this one) meanwhile: in that
      // case this result is stale and must not replace the newer state.
      if (activeScan !== session) return { ok: false, superseded: true, error: 'Scan was replaced by a newer scan.' };
      activeScan = null;
      if (result.cancelled) {
        // Keep the partial result viewable, but don't save it or log it as history.
        lastScan = result;
        return { ok: true, ...serializeScan(result) };
      }
      lastScan = result;
      lastScan.savedAt = Date.now();
      saveCurrentScan({ rotate: true }); // in the background; the UI gets its result right away
      store.addScanHistory({
        path: folderPath,
        timestamp: Date.now(),
        files: result.stats.files,
        dirs: result.stats.dirs,
        totalSize: result.stats.totalSize,
        byCategory: result.stats.byCategory,
        // Largest top-level items, so the history can show what changed.
        top: (result.root.children || [])
          .filter((c) => c && c.size > 0)
          .sort((a, b) => b.size - a.size)
          .slice(0, 40)
          .map((c) => [c.name, c.size, c.type === 'dir' ? 1 : 0]),
      });
      if (!result.cancelled) startDriveWatch(folderPath);
      return { ok: true, ...serializeScan(result) };
    } catch (err) {
      if (activeScan === session) activeScan = null;
      return { ok: false, error: err.message };
    }
  });

  // --- Saved scans --------------------------------------------------------
  // Restore the most recently viewed scan on launch (no rescan needed).
  ipcMain.handle('scan:restore', async () => {
    const last = store.get('lastOpenedScan');
    if (!last || !store.isPathAllowed(last)) return { ok: false };
    return openSaved(last);
  });

  // Open a folder's saved scan, if it has one.
  ipcMain.handle('scan:openSaved', async (_e, folderPath) => {
    if (!store.isPathAllowed(folderPath)) return { ok: false, error: 'That folder is outside the sandbox.' };
    if (activeScan) return { ok: false, error: 'A scan is running — wait for it to finish or cancel it.' };
    return openSaved(folderPath);
  });

  ipcMain.handle('scan:savedList', () => Object.values(store.get('savedScans') || {}));

  ipcMain.handle('scan:cancel', () => {
    if (activeScan) activeScan.cancel();
    return true;
  });

  // Lazy tree: the renderer holds only shallow nodes and fetches a folder's
  // direct children on demand as the user drills in.
  ipcMain.handle('scan:getChildren', (_e, folderPath) => {
    if (!lastScan) return { ok: false, error: 'No scan loaded.' };
    const node = findNodeByPath(lastScan.root, folderPath);
    if (!node) return { ok: false, error: 'Folder not found in the current scan.' };
    return { ok: true, path: node.path, children: (node.children || []).map(shallowNode) };
  });

  // Name search over the loaded scan (no disk access). Plain text matches
  // anywhere in the name; * and ? work as wildcards. Best matches first.
  ipcMain.handle('scan:search', (_e, { query, limit = 40 } = {}) => {
    if (!lastScan) return { ok: false, error: 'No scan loaded.' };
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { ok: true, results: [], total: 0 };
    const glob = /[*?]/.test(q)
      ? new RegExp(`^${q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
      : null;
    const hits = [];
    let total = 0;
    const stack = [lastScan.root];
    while (stack.length) {
      const n = stack.pop();
      if (n !== lastScan.root) {
        const name = String(n.name || '').toLowerCase();
        let rank = -1;
        if (glob) rank = glob.test(name) ? 2 : -1;
        else if (name === q) rank = 0;
        else if (name.startsWith(q)) rank = 1;
        else if (name.includes(q)) rank = 2;
        if (rank >= 0) {
          total++;
          if (hits.length < 2000) hits.push({ n, rank });
        }
      }
      if (n.children) for (const c of n.children) stack.push(c);
    }
    hits.sort((a, b) => a.rank - b.rank || (a.n.type === b.n.type ? 0 : a.n.type === 'dir' ? -1 : 1) || b.n.size - a.n.size);
    const max = Math.max(1, Math.min(200, limit));
    return {
      ok: true,
      total,
      results: hits.slice(0, max).map(({ n }) => ({ ...shallowNode(n), parent: path.dirname(n.path) })),
    };
  });

  // Runs async in the background (no blocking reads), reporting progress.
  let dupesRun = null;
  ipcMain.handle('scan:duplicates', async (e) => {
    if (!lastScan) throw new Error('Run a scan first.');
    if (dupesRun) dupesRun.cancelled = true; // a new request replaces the old one
    const run = (dupesRun = { cancelled: false });
    const scanRoot = lastScan.root;
    try {
      return await findDuplicates(scanRoot, {
        isCancelled: () => run.cancelled || !lastScan || lastScan.root !== scanRoot,
        onProgress: (p) => {
          if (!e.sender.isDestroyed()) e.sender.send('scan:duplicatesProgress', p);
        },
      });
    } finally {
      if (dupesRun === run) dupesRun = null;
    }
  });
  ipcMain.handle('scan:duplicatesCancel', () => {
    if (dupesRun) dupesRun.cancelled = true;
  });

  ipcMain.handle('scan:junk', async () => {
    if (!lastScan) throw new Error('Run a scan first.');
    return findJunk(lastScan.root);
  });

  // --- AI auto-organise ---------------------------------------------------
  // Step 1: the AI looks at the folder (files + subfolders) and asks questions.
  ipcMain.handle('organize:interview', async (_e, folderPath) => {
    if (!lastScan) return { ok: false, error: 'Run a scan first.' };
    const ready = aiReadyError();
    if (ready) return { ok: false, error: ready };
    const blocked = organizer.organizeBlockedReason(folderPath);
    if (blocked) return { ok: false, error: blocked };
    if (!store.isPathAllowed(folderPath)) return { ok: false, error: 'That folder is outside the folders you granted.' };
    const node = findNodeByPath(lastScan.root, folderPath);
    if (!node) return { ok: false, error: 'Folder not found in the current scan.' };
    const items = (node.children || []).filter((c) => !organizer.isProtectedName(c.name));
    if (items.length < 2) return { ok: false, error: 'There’s nothing here to organise yet.' };
    try {
      const res = await organizer.interview({ generate: (args) => aiGenerate(args), folderName: node.name || folderPath, node });
      return { ok: true, folderPath, ...res, itemCount: items.length };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Step 2: with the answers, propose moves (validated against the real listing).
  ipcMain.handle('organize:propose', async (_e, { folderPath, answers }) => {
    if (!lastScan) return { ok: false, error: 'Run a scan first.' };
    const ready = aiReadyError();
    if (ready) return { ok: false, error: ready };
    const blocked = organizer.organizeBlockedReason(folderPath);
    if (blocked) return { ok: false, error: blocked };
    const node = findNodeByPath(lastScan.root, folderPath);
    if (!node) return { ok: false, error: 'Folder not found in the current scan.' };

    let plan;
    try {
      plan = await organizer.propose({ generate: (args) => aiGenerate(args), folderName: node.name || folderPath, node, answers });
    } catch (err) {
      return { ok: false, error: err.message };
    }

    const items = (node.children || []).filter((c) => !organizer.isProtectedName(c.name));
    const byName = new Map(items.map((c) => [c.name, c]));
    const seen = new Set();
    const targets = new Set();
    const moves = [];
    const skipped = [];
    for (const m of plan.moves) {
      const item = byName.get(m && m.item);
      if (!item || seen.has(item.name)) continue;
      const segs = organizer.cleanDest(m.to);
      if (!segs.length) continue;
      const destDir = path.join(folderPath, ...segs);
      const to = path.join(destDir, item.name);
      if (path.resolve(destDir) === path.resolve(path.dirname(item.path))) continue; // already there
      if (item.type === 'dir' && (path.resolve(destDir) + path.sep).toLowerCase().startsWith((path.resolve(item.path) + path.sep).toLowerCase())) {
        skipped.push({ name: item.name, reason: 'would move a folder into itself' });
        continue;
      }
      if (!store.isPathAllowed(to)) continue;
      if (targets.has(to.toLowerCase()) || fs.existsSync(to)) {
        skipped.push({ name: item.name, reason: `“${segs.join('/')}/${item.name}” already exists` });
        continue;
      }
      seen.add(item.name);
      targets.add(to.toLowerCase());
      moves.push({
        from: item.path,
        to,
        name: item.name,
        kind: item.type === 'dir' ? 'folder' : 'file',
        dest: segs.join('/'),
        newFolder: !fs.existsSync(path.join(folderPath, segs[0])),
        size: item.size,
        category: item.category || 'folder',
        reason: String(m.reason || '').slice(0, 140),
      });
    }
    // The current layout, for the old-vs-new comparison.
    const current = (node.children || [])
      .slice()
      .sort((x, y) => (x.type === y.type ? y.size - x.size : x.type === 'dir' ? -1 : 1))
      .map((c) => ({ name: c.name, kind: c.type === 'dir' ? 'folder' : 'file', size: c.size, category: c.category || 'folder', protected: organizer.isProtectedName(c.name) }));
    return { ok: true, folderPath, summary: plan.summary, moves, skipped, current };
  });

  ipcMain.handle('organize:apply', async (_e, { folderPath, moves }) => {
    const results = [];
    const done = [];
    for (const mv of moves) {
      if (!store.isPathAllowed(mv.from) || !store.isPathAllowed(mv.to)) {
        results.push({ from: mv.from, ok: false, error: 'outside the granted folders' });
        continue;
      }
      if (organizer.isProtectedName(path.basename(mv.from))) {
        results.push({ from: mv.from, ok: false, error: 'protected item' });
        continue;
      }
      try {
        // Never overwrite: Windows rename would silently replace an existing file.
        if (fs.existsSync(mv.to)) throw new Error('something with that name is already there');
        await fsp.mkdir(path.dirname(mv.to), { recursive: true });
        await fsp.rename(mv.from, mv.to);
        results.push({ from: mv.from, to: mv.to, ok: true });
        done.push({ from: mv.from, to: mv.to });
      } catch (e) {
        results.push({ from: mv.from, ok: false, error: e.message });
      }
    }
    lastOrganizeBatch = done.length ? { moves: done, folderPath } : null;
    // Re-read just this folder so the graph shows the new layout right away.
    const refreshed = folderPath && done.length ? await refreshFolderInScan(folderPath) : null;
    return { ok: true, results, canUndo: !!lastOrganizeBatch, refreshed };
  });

  ipcMain.handle('organize:undo', async () => {
    if (!lastOrganizeBatch) return { ok: false, error: 'Nothing to undo.' };
    const results = [];
    const createdDirs = new Set();
    for (const mv of lastOrganizeBatch.moves) {
      if (!store.isPathAllowed(mv.from) || !store.isPathAllowed(mv.to)) {
        results.push({ ok: false, error: 'outside sandbox' });
        continue;
      }
      try {
        await fsp.mkdir(path.dirname(mv.from), { recursive: true });
        await fsp.rename(mv.to, mv.from); // move back
        createdDirs.add(path.dirname(mv.to));
        results.push({ ok: true });
      } catch (e) {
        results.push({ ok: false, error: e.message });
      }
    }
    // Clean up now-empty folders the organise step created.
    for (const dir of createdDirs) {
      try {
        const remaining = await fsp.readdir(dir);
        if (!remaining.length) await fsp.rmdir(dir);
      } catch (e) {
        /* leave non-empty dirs alone */
      }
    }
    const folderPath = lastOrganizeBatch.folderPath;
    lastOrganizeBatch = null;
    const refreshed = folderPath ? await refreshFolderInScan(folderPath) : null;
    return { ok: true, results, refreshed };
  });

  // --- Scheduled scans ------------------------------------------------------
  const publicJobs = () => ({
    scans: (store.get('scanSchedules') || []).map((s) => ({ ...s, description: describeSchedule(s.schedule) })),
    backups: (store.get('backups') || []).map((b) => ({ ...b, description: describeSchedule(b.schedule), running: runningBackups.has(b.id) })),
  });
  ipcMain.handle('schedules:list', () => publicJobs());
  ipcMain.handle('schedules:saveScan', (_e, item) => {
    if (!item || !item.path || !store.isPathAllowed(item.path)) throw new Error('Choose a folder you’ve granted access to.');
    const list = store.get('scanSchedules') || [];
    const schedule = cleanSchedule(item.schedule);
    const existing = item.id && list.find((x) => x.id === item.id);
    const next = { ...(existing || {}), id: existing ? existing.id : newId(), path: item.path, schedule, nextRun: nextRunOf(schedule) };
    store.set('scanSchedules', existing ? list.map((x) => (x.id === next.id ? next : x)) : [...list, next]);
    refreshTrayMenu();
    return publicJobs();
  });
  ipcMain.handle('schedules:deleteScan', (_e, id) => {
    store.set('scanSchedules', (store.get('scanSchedules') || []).filter((x) => x.id !== id));
    refreshTrayMenu();
    return publicJobs();
  });
  ipcMain.handle('schedules:runNow', async (_e, key) => {
    if (!scheduler) return { ok: false };
    scheduler.runNow(key); // progress arrives via events
    return { ok: true };
  });

  // --- Backups -----------------------------------------------------------
  ipcMain.handle('backups:save', (_e, set) => {
    const err = backup.validateSet(set || {});
    if (err) throw new Error(err);
    if (!store.isPathAllowed(set.source)) throw new Error('Back up a folder you’ve granted access to.');
    const list = store.get('backups') || [];
    const schedule = cleanSchedule(set.schedule);
    const existing = set.id && list.find((x) => x.id === set.id);
    const next = {
      ...(existing || {}),
      id: existing ? existing.id : newId(),
      name: backup.safeName(set.name || path.basename(set.source) || 'Backup'),
      source: set.source,
      dest: set.dest,
      keep: Math.max(1, Math.min(365, Number(set.keep) || 10)),
      skipCaches: set.skipCaches !== false,
      skipSystem: set.skipSystem !== false,
      // Absolute folder paths (from the folder picker) become paths relative to the source.
      exclude: backup.cleanExcludes(set.exclude)
        .map((p) => {
          if (!/^[a-z]:\//i.test(p) && !p.startsWith('//')) return p;
          const rel = path.relative(set.source, p);
          return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
        })
        .filter(Boolean),
      maxFileMB: Math.max(0, Math.min(1024 * 1024, Number(set.maxFileMB) || 0)),
      schedule,
      nextRun: nextRunOf(schedule),
    };
    store.set('backups', existing ? list.map((x) => (x.id === next.id ? next : x)) : [...list, next]);
    refreshTrayMenu();
    return publicJobs();
  });
  ipcMain.handle('backups:delete', (_e, id) => {
    // Removes the backup job only — existing snapshots stay on disk.
    store.set('backups', (store.get('backups') || []).filter((x) => x.id !== id));
    refreshTrayMenu();
    return publicJobs();
  });
  ipcMain.handle('backups:run', (_e, id) => {
    if (!scheduler) return { ok: false };
    scheduler.runNow(`backup:${id}`);
    return { ok: true };
  });
  ipcMain.handle('backups:cancel', (_e, id) => {
    const run = runningBackups.get(id);
    if (run) run.cancelled = true;
    return { ok: !!run };
  });
  ipcMain.handle('backups:snapshots', async (_e, id) => {
    const set = (store.get('backups') || []).find((x) => x.id === id);
    if (!set) return [];
    return (await backup.listSnapshots(set)).map((s) => ({
      name: s.name,
      path: s.path,
      files: s.manifest.files,
      copied: s.manifest.copied,
      linked: s.manifest.linked,
      bytesCopied: s.manifest.bytesCopied,
      totalBytes: s.manifest.totalBytes,
      excluded: s.manifest.excluded || 0,
      errors: (s.manifest.errors || []).length,
      finishedAt: s.manifest.finishedAt,
    }));
  });
  ipcMain.handle('backups:openSnapshot', async (_e, { id, name }) => {
    const set = (store.get('backups') || []).find((x) => x.id === id);
    if (!set || !/^\d{4}-\d{2}-\d{2}_\d{6}$/.test(name)) return { ok: false };
    await shell.openPath(path.join(backup.setDir(set), name));
    return { ok: true };
  });
  ipcMain.handle('backups:pickExclude', async (_e, source) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a folder to leave out of this backup',
      defaultPath: source || undefined,
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    return { canceled: false, dir: result.filePaths[0] };
  });
  ipcMain.handle('backups:pickDest', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where backups are stored (e.g. an external drive)',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    return { canceled: false, dir: result.filePaths[0] };
  });

  // --- MCP server ----------------------------------------------------------
  ipcMain.handle('mcp:info', () => {
    const launch = mcpLaunch();
    const claudePath = claudeConfigPath();
    let claudeInstalled = false;
    let claudeConfigured = false;
    try {
      claudeInstalled = fs.existsSync(path.dirname(claudePath));
      const cfg = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      claudeConfigured = !!(cfg.mcpServers && cfg.mcpServers.moondrive);
    } catch (e) {
      /* no config yet */
    }
    const json = JSON.stringify({ mcpServers: { moondrive: launch } }, null, 2);
    const toml = `[mcp_servers.moondrive]
command = ${JSON.stringify(launch.command)}
args = [${launch.args.map((a) => JSON.stringify(a)).join(', ')}]
env = { ELECTRON_RUN_AS_NODE = "1" }`;
    return { launch, json, toml, claudePath, claudeInstalled, claudeConfigured, packaged: app.isPackaged };
  });
  ipcMain.handle('mcp:copy', (_e, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });
  ipcMain.handle('mcp:addToClaude', async () => {
    const file = claudeConfigPath();
    let cfg = {};
    try {
      cfg = JSON.parse(await fsp.readFile(file, 'utf8'));
      await fsp.copyFile(file, `${file}.moondrive-backup`); // keep the user's original
    } catch (e) {
      if (e.code !== 'ENOENT') {
        if (e instanceof SyntaxError) return { ok: false, error: 'Claude’s config file isn’t valid JSON — add the snippet by hand.' };
      }
    }
    cfg.mcpServers = { ...(cfg.mcpServers || {}), moondrive: mcpLaunch() };
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify(cfg, null, 2));
    return { ok: true, file };
  });

  ipcMain.handle('organize:canUndo', () => ({ canUndo: !!lastOrganizeBatch }));

  ipcMain.handle('changes:summary', async () => {
    if (!lastScan) return { ok: false, reason: 'no-scan' };
    if (lastScan.cancelled) return { ok: false, reason: 'cancelled' };
    const prev = await loadPreviousScan();
    if (!prev) return { ok: false, reason: 'no-previous', root: lastScan.root.path };
    const t0 = Date.now();
    const d = scanDiff.diffTrees(prev.root, lastScan.root);
    return {
      ok: true,
      root: lastScan.root.path,
      before: { savedAt: prev.savedAt, size: prev.root.size, files: prev.stats && prev.stats.files },
      after: { savedAt: lastScan.savedAt || Date.now(), size: lastScan.root.size, files: lastScan.stats && lastScan.stats.files },
      ...d,
      ms: Date.now() - t0,
    };
  });

  ipcMain.handle('changes:children', async (_e, folderPath) => {
    if (!lastScan) return { ok: false };
    const prev = await loadPreviousScan();
    if (!prev) return { ok: false };
    return { ok: true, path: folderPath, children: scanDiff.childChanges(prev.root, lastScan.root, folderPath) };
  });

  // Folders that would benefit most from organising: lots of loose files at
  // their top level. Skips caches, hidden/tool folders, project internals and
  // anything organize refuses (drive roots, system folders, the user folder).
  ipcMain.handle('organize:candidates', () => {
    if (!lastScan) return { ok: false, error: 'No scan loaded.' };
    const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'cache', '.cache', 'caches', '__pycache__', 'venv', '.venv', 'vendor', 'packages', 'bin', 'obj', 'src', 'lib', 'assets', 'public']);
    const isProject = (n) => (n.children || []).some((c) => ['package.json', '.git', 'cargo.toml', 'pyproject.toml', 'go.mod', '.sln', 'pom.xml'].includes(String(c.name).toLowerCase()));
    const out = [];
    const stack = [lastScan.root];
    while (stack.length) {
      const n = stack.pop();
      if (n.type !== 'dir' || !n.children) continue;
      const name = String(n.name || '').toLowerCase();
      if (n !== lastScan.root && (SKIP.has(name) || name.startsWith('.') || name.startsWith('$'))) continue;
      if (isProject(n)) continue; // code projects have their own structure
      let files = 0;
      let dirs = 0;
      let looseBytes = 0;
      let userFiles = 0; // documents, photos, videos, music, archives — not app data
      const cats = new Set();
      for (const c of n.children) {
        if (c.type === 'dir') {
          dirs++;
          stack.push(c);
        } else {
          files++;
          looseBytes += c.size || 0;
          if (c.category) cats.add(c.category);
          if (['document', 'image', 'video', 'audio', 'archive'].includes(c.category)) userFiles++;
        }
      }
      if (userFiles < 8 || organizer.organizeBlockedReason(n.path)) continue;
      // More loose files and more mixed types = messier.
      out.push({ path: n.path, name: n.name || n.path, size: n.size, files, dirs, looseBytes, kinds: [...cats].slice(0, 6), score: userFiles * (1 + cats.size / 2) });
    }
    out.sort((a, b) => b.score - a.score);
    return { ok: true, root: lastScan.root.path, folders: out.slice(0, 30) };
  });

  // --- File operations (all sandbox-gated) --------------------------------
  ipcMain.handle('fs:trash', async (_e, targetPath) => {
    if (!store.isPathAllowed(targetPath)) {
      throw new Error('Refused: path is outside the sandbox.');
    }
    await shell.trashItem(targetPath);
    if (lastScan) {
      removeFromMainTree(lastScan.root, targetPath);
      scheduleCacheSave();
    }
    return { ok: true };
  });

  ipcMain.handle('fs:trashMany', async (_e, paths) => {
    const results = [];
    for (const p of paths) {
      if (!store.isPathAllowed(p)) {
        results.push({ path: p, ok: false, error: 'outside sandbox' });
        continue;
      }
      try {
        await shell.trashItem(p);
        if (lastScan) {
          removeFromMainTree(lastScan.root, p);
          scheduleCacheSave();
        }
        results.push({ path: p, ok: true });
      } catch (e) {
        results.push({ path: p, ok: false, error: e.message });
      }
    }
    return results;
  });

  ipcMain.handle('fs:reveal', (_e, targetPath) => {
    shell.showItemInFolder(targetPath);
    return true;
  });

  ipcMain.handle('fs:open', async (_e, targetPath) => {
    const err = await shell.openPath(targetPath);
    return { ok: !err, error: err || null };
  });

  ipcMain.handle('fs:createFolder', async (_e, { parent, name }) => {
    const target = path.join(parent, name);
    if (!store.isPathAllowed(target)) throw new Error('Refused: outside the sandbox.');
    await fsp.mkdir(target, { recursive: true });
    return { ok: true, path: target };
  });

  ipcMain.handle('fs:move', async (_e, { from, to }) => {
    if (!store.isPathAllowed(from) || !store.isPathAllowed(to)) {
      throw new Error('Refused: source or destination is outside the sandbox.');
    }
    await fsp.rename(from, to);
    if (lastScan) {
      // Same parent = rename (keep node, rewrite paths); different parent = it
      // left the current subtree, so drop it (reappears on next scan).
      if (path.dirname(from) === path.dirname(to)) renameInMainTree(lastScan.root, from, to);
      else removeFromMainTree(lastScan.root, from);
      scheduleCacheSave();
    }
    return { ok: true };
  });

  // --- AI -----------------------------------------------------------------
  ipcMain.handle('ai:ask', async (e, { messages, requestId }) => {
    const ready = aiReadyError();
    if (ready) return { ok: false, error: ready };
    const summary = gemini.buildScanSummary(lastScan);

    // Prepend the scan summary as context to the first user turn.
    const withContext = messages.slice();
    if (withContext.length) {
      withContext[withContext.length - 1] = {
        ...withContext[withContext.length - 1],
        content: `Current scan summary:\n${summary}\n\n---\nUser: ${withContext[withContext.length - 1].content}`,
      };
    }

    try {
      const text = await aiGenerate({
        systemPrompt: gemini.SYSTEM_PROMPT,
        messages: withContext,
        // Stream tokens to the chat as they arrive (ChatGPT supports this).
        onDelta: (delta) => {
          if (!e.sender.isDestroyed()) e.sender.send('ai:delta', { requestId, delta });
        },
      });
      return { ok: true, text };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // --- ChatGPT subscription sign-in --------------------------------------
  ipcMain.handle('chatgpt:status', () => chatgpt.publicStatus(store.get('chatgptAuth')));
  ipcMain.handle('chatgpt:login', async () => {
    try {
      const record = await chatgpt.login((url) => shell.openExternal(url));
      store.set('chatgptAuth', record);
      store.set('chatgptModels', []); // reload for this account
      if (!store.get('aiProvider') || store.get('aiProvider') === 'gemini') store.set('aiProvider', 'chatgpt');
      return { ok: true, ...chatgpt.publicStatus(record), settings: store.getAll() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('chatgpt:cancelLogin', () => {
    chatgpt.cancelLogin();
    return true;
  });
  ipcMain.handle('chatgpt:importCodex', () => {
    try {
      const record = chatgpt.importCodexAuth();
      store.set('chatgptAuth', record);
      store.set('chatgptModels', []); // reload for this account
      store.set('aiProvider', 'chatgpt');
      return { ok: true, ...chatgpt.publicStatus(record), settings: store.getAll() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // Models available to the connected ChatGPT account (cached; refresh on demand).
  ipcMain.handle('chatgpt:models', async (_e, { refresh: force = false } = {}) => {
    const cached = store.get('chatgptModels') || [];
    if (cached.length && !force) return { ok: true, models: cached, cached: true };
    try {
      const models = await chatgpt.listModels({
        getRecord: () => store.get('chatgptAuth'),
        saveRecord: (r) => store.set('chatgptAuth', r),
      });
      if (models.length) store.set('chatgptModels', models);
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: err.message, models: cached };
    }
  });

  ipcMain.handle('chatgpt:logout', () => {
    store.set('chatgptModels', []);
    store.set('chatgptAuth', null);
    if (store.get('aiProvider') === 'chatgpt') store.set('aiProvider', 'gemini');
    return { ok: true, settings: store.getAll() };
  });

  // --- System info --------------------------------------------------------
  ipcMain.handle('system:info', () => ({
    // Read from package.json so it's right however the app is launched.
    version: require('../../package.json').version || app.getVersion(),
    platform: process.platform,
    home: os.homedir(),
    hostname: os.hostname(),
  }));

  // --- Package updates (winget) ------------------------------------------
  ipcMain.handle('winget:available', () => systemTools.wingetAvailable());
  ipcMain.handle('winget:list', () => systemTools.wingetListUpgrades());
  ipcMain.handle('winget:cancelList', () => systemTools.wingetCancelList());
  ipcMain.handle('winget:others', () => systemTools.wingetOthers());
  ipcMain.handle('winget:upgrade', (_e, ids) =>
    systemTools.wingetUpgrade(
      ids,
      (id, line) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('winget:progress', { id, line });
        }
      },
      (status) => {
        if (['done', 'failed', 'skipped', 'stopped'].includes(status.status)) {
          audit({
            kind: 'apps',
            action: { done: 'Updated app', failed: 'App update failed', skipped: 'App update skipped', stopped: 'App update stopped' }[status.status],
            target: status.id,
            ok: status.status !== 'failed',
            summary: status.explain ? `${status.explain.reason}${status.explain.hex ? ' (' + status.explain.hex + ')' : status.code ? ' (exit ' + status.code + ')' : ''} — ${status.explain.hint}` : '',
            detail: status.lines,
          });
        }
        const { lines, ...rest } = status;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('winget:status', rest);
      }
    )
  );
  ipcMain.handle('winget:upgradeElevated', async (_e, id) => {
    const res = await systemTools.wingetUpgradeElevated(String(id), (pid, line) => sendToUi('winget:progress', { id: pid, line }));
    audit({
      kind: 'apps',
      action: res.ok ? 'Updated app (as administrator)' : res.declined ? 'Admin permission declined' : 'App update failed (as administrator)',
      target: id,
      ok: !!res.ok,
      summary: res.explain ? `${res.explain.reason}${res.explain.hex ? ' (' + res.explain.hex + ')' : ''} — ${res.explain.hint}` : res.code ? `exit ${res.code}` : '',
      detail: res.lines,
    });
    const { lines, ...rest } = res;
    return rest;
  });
  ipcMain.handle('winget:cancel', (_e, id) => systemTools.wingetCancel(String(id)));
  ipcMain.handle('winget:cancelAll', () => systemTools.wingetCancelAll());

  // --- Startup apps -------------------------------------------------------
  ipcMain.handle('startup:list', () => systemTools.listStartupApps());
  ipcMain.handle('startup:set', (_e, { entry, enable }) => systemTools.setStartupApp(entry, enable));

  // --- Installed apps (uninstall) ----------------------------------------
  ipcMain.handle('apps:list', async () => {
    const res = await systemTools.listInstalledApps();
    // Cache the full entries (incl. uninstall strings) so uninstall works by id
    // and the renderer never handles or supplies a raw command line.
    installedAppsById.clear();
    if (res.items) {
      for (const a of res.items) installedAppsById.set(a.id, a);
    }
    // Strip internal command fields before sending to the renderer.
    const items = (res.items || []).map(({ _uninstall, _quiet, ...pub }) => pub);
    return { ...res, items };
  });

  ipcMain.handle('apps:uninstall', async (_e, id) => {
    const app = installedAppsById.get(id);
    if (!app) return { ok: false, error: 'Unknown app — refresh the list and try again.' };
    const lines = [];
    const res = await systemTools.uninstallApp(app, (line) => {
      lines.push(line);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('apps:progress', { id, line });
      }
    });
    audit({
      kind: 'apps',
      action: res.ok ? 'Uninstalled app' : res.declined ? 'Admin permission declined' : 'Uninstall failed',
      target: `${app.name}${app.version ? ' ' + app.version : ''}`,
      ok: !!res.ok,
      summary: res.ok ? (res.restart ? 'Restart Windows to finish' : '') : res.error || (res.code != null ? `exit ${res.code}` : ''),
      detail: lines,
    });
    return res;
  });

  // --- Activity log --------------------------------------------------------
  ipcMain.handle('activity:list', (_e, opts) => (activityLog ? activityLog.list(opts || {}) : []));
  ipcMain.handle('activity:clear', () => {
    if (activityLog) activityLog.clear();
    return { ok: true };
  });
  ipcMain.handle('activity:openFile', () => shell.showItemInFolder(path.join(app.getPath('userData'), 'activity-log.jsonl')));

  // --- Scan history -------------------------------------------------------
  ipcMain.handle('history:list', () => store.getScanHistory());
  ipcMain.handle('history:clear', () => store.clearScanHistory());

  // --- Move destination picker -------------------------------------------
  ipcMain.handle('fs:pickDestination', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a destination folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    return { canceled: false, dir: result.filePaths[0] };
  });
}

// ---------------------------------------------------------------------------
// Saved scans
// ---------------------------------------------------------------------------

const MAX_SAVED_SCANS = 10;

/** Write the current scan to disk and index it. Runs in the background. */
async function saveCurrentScan({ rotate = false } = {}) {
  const scan = lastScan;
  if (!scan || scan.cancelled || !scanCache) return;
  try {
    scan.stats.totalSize = scan.root.size; // keep totals in step with trash/move edits
    const { bytes } = await scanCache.save(scan, {}, { rotate });
    if (rotate) previousScan = null; // the comparison baseline just changed
    if (scan !== lastScan) return; // superseded while writing
    const key = path.resolve(scan.root.path);
    const saved = { ...(store.get('savedScans') || {}) };
    saved[key] = {
      path: scan.root.path,
      savedAt: scan.savedAt || Date.now(),
      files: scan.stats.files,
      totalSize: scan.stats.totalSize,
      bytes,
    };
    // Keep the most recent N; delete the files of evicted entries.
    const entries = Object.entries(saved).sort((a, b) => b[1].savedAt - a[1].savedAt);
    for (const [k, v] of entries.slice(MAX_SAVED_SCANS)) {
      delete saved[k];
      scanCache.remove(v.path);
    }
    store.set('savedScans', saved);
    store.set('lastOpenedScan', scan.root.path);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('scan:saved', saved[key]);
  } catch (e) {
    console.warn('[moondrive] could not save scan:', e.message);
  }
}

// ---------------------------------------------------------------------------
// What changed: compare the loaded scan with the scan before it
// ---------------------------------------------------------------------------
let previousScan = null; // { rootKey, scan } — loaded lazily

async function loadPreviousScan() {
  if (!lastScan || !scanCache) return null;
  const rootKey = path.resolve(lastScan.root.path).toLowerCase();
  if (previousScan && previousScan.rootKey === rootKey) return previousScan.scan;
  const scan = await scanCache.load(lastScan.root.path, { previous: true });
  previousScan = scan ? { rootKey, scan } : null;
  return scan;
}

/** Debounced re-save after the tree is edited (trash / move / organise). */
function scheduleCacheSave() {
  clearTimeout(cacheSaveTimer);
  cacheSaveTimer = setTimeout(saveCurrentScan, 2000);
}

async function openSaved(folderPath) {
  const loaded = scanCache ? await scanCache.load(folderPath) : null;
  if (!loaded) return { ok: false, error: 'No saved scan for this folder yet.' };
  if (activeScan) return { ok: false, error: 'A scan is running.' };
  lastScan = loaded;
  store.set('lastOpenedScan', loaded.root.path);
  stopDriveWatch();
  startDriveWatch(loaded.root.path);
  return { ok: true, saved: true, savedAt: loaded.savedAt, ...serializeScan(loaded) };
}

// ---------------------------------------------------------------------------
// AI provider dispatch
// ---------------------------------------------------------------------------

function aiProvider() {
  return store.get('aiProvider') === 'chatgpt' ? 'chatgpt' : 'gemini';
}

/** Returns a user-facing error if the selected provider isn't configured. */
function aiReadyError() {
  if (aiProvider() === 'chatgpt') {
    const rec = store.get('chatgptAuth');
    return rec && rec.access_token ? null : 'Connect your ChatGPT account in Settings first.';
  }
  return store.get('geminiApiKey') ? null : 'Add your Gemini API key in Settings first.';
}

/**
 * The ChatGPT model to use: the user's pick if the account still offers it,
 * otherwise the account's top model ("Auto"), otherwise a built-in fallback.
 */
function resolveChatgptModel() {
  const pick = store.get('chatgptModel');
  const models = store.get('chatgptModels') || [];
  if (pick && (!models.length || models.some((m) => m.slug === pick))) return pick;
  return models.length ? models[0].slug : chatgpt.DEFAULT_MODEL;
}

/** Generate text with whichever provider the user selected. */
function aiGenerate({ systemPrompt, messages, onDelta }) {
  if (aiProvider() === 'chatgpt') {
    return chatgpt.generate({
      getRecord: () => store.get('chatgptAuth'),
      saveRecord: (r) => store.set('chatgptAuth', r),
      model: resolveChatgptModel(),
      systemPrompt,
      messages,
      onDelta,
    });
  }
  return gemini.generate({
    apiKey: store.get('geminiApiKey'),
    model: store.get('geminiModel') || gemini.DEFAULT_MODEL,
    systemPrompt,
    messages,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Re-scan one folder and splice the fresh subtree into the loaded scan, so
 * changes (e.g. after organising) show without rescanning the whole drive.
 * Returns the folder's new shallow children, or null.
 */
async function refreshFolderInScan(folderPath) {
  if (!lastScan) return null;
  const node = findNodeByPath(lastScan.root, folderPath);
  if (!node) return null;
  const s = store.getAll();
  const opts = { followSymlinks: !!s.followSymlinks, skipSystemPaths: s.skipSystemPaths !== false, concurrency: 32 };
  let result;
  try {
    const session = process.platform === 'win32' && s.fastWindowsScan !== false
      ? new WinFastScanSession(folderPath, { ...opts, cacheDir: app.getPath('userData') })
      : new ScanSession(folderPath, opts);
    result = await session.run();
  } catch (e) {
    try {
      result = await new ScanSession(folderPath, opts).run();
    } catch (e2) {
      return null;
    }
  }
  const fresh = result.root;
  const countFiles = (n) => {
    let c = 0;
    const st = [n];
    while (st.length) {
      const x = st.pop();
      if (x.type === 'file') c++;
      else if (x.children) for (const k of x.children) st.push(k);
    }
    return c;
  };
  const sizeDelta = fresh.size - node.size;
  const fileDelta = countFiles(fresh) - countFiles(node);
  node.children = fresh.children;
  node.size = fresh.size;
  node.childCount = (fresh.children || []).length;
  // Ancestors' sizes include this folder.
  let cur = lastScan.root;
  while (cur && cur !== node) {
    cur.size += sizeDelta;
    cur = (cur.children || []).find((c) => c.type === 'dir' && (path.resolve(folderPath) + path.sep).toLowerCase().startsWith((path.resolve(c.path) + path.sep).toLowerCase()));
  }
  if (lastScan.stats) {
    lastScan.stats.totalSize += sizeDelta;
    lastScan.stats.files += fileDelta;
  }
  scheduleCacheSave();
  return { path: node.path, size: node.size, children: node.children.map(shallowNode), totalSize: lastScan.stats.totalSize, files: lastScan.stats.files };
}

function findNodeByPath(root, target) {
  if (!root) return null;
  if (path.resolve(root.path) === path.resolve(target)) return root;
  if (root.children) {
    for (const c of root.children) {
      if (c.type === 'dir') {
        const found = findNodeByPath(c, target);
        if (found) return found;
      }
    }
  }
  return null;
}

/** Remove a node from the cached tree and subtract its size up the ancestry. */
function removeFromMainTree(root, targetPath) {
  const target = path.resolve(targetPath);
  let removedSize = 0;
  (function recurse(node) {
    if (!node.children) return false;
    const idx = node.children.findIndex((c) => path.resolve(c.path) === target);
    if (idx !== -1) {
      removedSize = node.children[idx].size;
      node.children.splice(idx, 1);
      node.size -= removedSize;
      node.childCount = Math.max(0, (node.childCount || 1) - 1);
      return true;
    }
    for (const c of node.children) {
      if (c.type === 'dir' && recurse(c)) {
        c.size -= removedSize; // propagate the reduction up
        return true;
      }
    }
    return false;
  })(root);
}

/** Rename a node in the cached tree and rewrite its subtree's paths. */
function renameInMainTree(root, fromPath, toPath) {
  const node = findNodeByPath(root, fromPath);
  if (!node) return;
  node.name = path.basename(toPath);
  const from = fromPath;
  (function rewrite(n) {
    if (n.path && n.path.startsWith(from)) n.path = toPath + n.path.slice(from.length);
    if (n.children) n.children.forEach(rewrite);
  })(node);
}

/** Strip anything path-like or unsafe from an AI-proposed folder name. */
function sanitizeFolderName(name) {
  if (!name || typeof name !== 'string') return '';
  const clean = name
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\.\.+/g, '')
    .trim()
    .slice(0, 60);
  if (!clean || clean === '.' || clean === '..') return '';
  return clean;
}

function getSystemRoots() {
  if (process.platform === 'win32') {
    const roots = [];
    for (let c = 65; c <= 90; c++) {
      const drive = `${String.fromCharCode(c)}:\\`;
      try {
        fs.accessSync(drive);
        roots.push(drive);
      } catch (e) {
        /* not present */
      }
    }
    return roots.length ? roots : ['C:\\'];
  }
  return ['/'];
}

function suggestFolders() {
  const home = os.homedir();
  const candidates = [
    home,
    path.join(home, 'Downloads'),
    path.join(home, 'Documents'),
    path.join(home, 'Desktop'),
    path.join(home, 'Pictures'),
    path.join(home, 'Movies'),
    path.join(home, 'Videos'),
    path.join(home, 'Music'),
  ];
  return candidates
    .map((p) => path.resolve(p))
    .filter((p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch (e) {
        return false;
      }
    });
}

/**
 * A "shallow" node: everything the renderer needs to draw one node, minus the
 * children array. `hasChildren` tells the UI a folder can be drilled into; the
 * children themselves are fetched lazily via scan:getChildren. This keeps the
 * initial IPC payload tiny even for multi-million-file drives.
 */
function shallowNode(node) {
  return {
    name: node.name,
    path: node.path,
    type: node.type,
    size: node.size,
    ext: node.ext || '',
    category: node.category,
    mtimeMs: node.mtimeMs,
    atimeMs: node.atimeMs,
    allocSize: node.allocSize,
    childCount: node.childCount || (node.children ? node.children.length : 0),
    hasChildren: node.type === 'dir' && !!(node.children && node.children.length),
  };
}

/**
 * The full tree stays in main; the renderer receives only the root plus its
 * direct children (shallow). Deeper levels are pulled on demand as the user
 * navigates, so the IPC payload and renderer memory stay bounded.
 */
function serializeScan(result) {
  const root = result.root;
  return {
    root: shallowNode(root),
    children: (root.children || []).map(shallowNode),
    stats: {
      files: result.stats.files,
      dirs: result.stats.dirs,
      totalSize: result.stats.totalSize,
      totalAllocated: result.stats.totalAllocated,
      errors: result.stats.errors,
      reused: result.stats.reused,
      byCategory: result.stats.byCategory,
      largest: result.stats.largest.slice(0, 50),
    },
    cancelled: result.cancelled,
  };
}

// ---- drive watcher (opt-in) ----------------------------------------------
let driveWatcher = null;
let driveWatchTimer = null;

function stopDriveWatch() {
  if (driveWatcher) {
    try {
      driveWatcher.close();
    } catch (e) {
      /* ignore */
    }
    driveWatcher = null;
  }
  clearTimeout(driveWatchTimer);
}

function startDriveWatch(rootPath) {
  stopDriveWatch();
  if (!store.get('watchDrive')) return;
  const notify = () => {
    clearTimeout(driveWatchTimer);
    driveWatchTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('scan:driveChanged', { path: rootPath });
      }
    }, 1500);
  };
  try {
    // recursive is supported on macOS/Windows; on Linux it throws and we fall
    // back to watching the root non-recursively (top-level changes only).
    driveWatcher = fs.watch(rootPath, { recursive: true }, notify);
  } catch (e) {
    try {
      driveWatcher = fs.watch(rootPath, notify);
    } catch (e2) {
      driveWatcher = null;
    }
  }
}
