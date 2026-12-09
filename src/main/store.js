'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Tiny JSON-backed settings store. Holds the sandbox allow-list of folders the
 * user has explicitly granted, the Gemini API key, and UI preferences.
 * No external dependency — writes atomically via a temp file + rename.
 */
class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      allowedFolders: [], // absolute paths the user has granted
      aiProvider: 'gemini', // 'gemini' | 'chatgpt'
      geminiApiKey: '',
      geminiModel: 'gemini-flash-latest',
      chatgptModel: '', // '' = auto (the account's top model)
      chatgptModels: [], // cached [{slug, name, description}] for the connected account
      chatgptAuth: null, // OAuth tokens for "Sign in with ChatGPT" (never sent to the renderer)
      fastWindowsScan: true, // native directory enumeration on Windows
      motionPreference: 'system', // 'system' | 'on' | 'off' (UI animations)
      followSymlinks: false,
      // scan performance / behavior
      scanConcurrency: 48,
      sameDeviceOnly: false,
      skipSystemPaths: true,
      dedupHardlinks: true,
      fastRescan: false,
      useWorkers: false,
      watchDrive: false,
      graphSpacing: 1, // node-graph orbit distance multiplier
      savedScans: {}, // resolvedPath -> { path, savedAt, files, totalSize, bytes } (scan cache index)
      lastOpenedScan: null, // folder whose saved scan is restored on launch
      scanHistory: [], // [{ path, timestamp, files, dirs, totalSize, byCategory }]
      keepInTray: true, // closing the window hides to the tray so schedules keep running
      startWithWindows: false,
      trayHintShown: false,
      scanSchedules: [], // [{ id, path, schedule, lastRun, nextRun, lastResult, lastOk }]
      backups: [], // [{ id, name, source, dest, keep, skipCaches, schedule, lastRun, nextRun, lastResult, lastOk }]
    };
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = { ...this.data, ...parsed };
    } catch (e) {
      // First run or corrupt file — keep defaults.
    }
  }

  _save() {
    const dir = path.dirname(this.filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      /* ignore */
    }
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this._save();
  }

  getAll() {
    // OAuth tokens stay in the main process; the renderer only learns whether
    // an account is connected and which one.
    const { chatgptAuth, ...rest } = this.data;
    return {
      ...rest,
      chatgptConnected: !!(chatgptAuth && chatgptAuth.access_token),
      chatgptEmail: (chatgptAuth && chatgptAuth.email) || null,
      chatgptPlan: (chatgptAuth && chatgptAuth.plan) || null,
    };
  }

  addAllowedFolder(folder) {
    const norm = path.resolve(folder);
    if (!this.data.allowedFolders.includes(norm)) {
      this.data.allowedFolders.push(norm);
      this._save();
    }
    return this.data.allowedFolders;
  }

  removeAllowedFolder(folder) {
    const norm = path.resolve(folder);
    this.data.allowedFolders = this.data.allowedFolders.filter((f) => f !== norm);
    this._save();
    return this.data.allowedFolders;
  }

  /** Record a completed scan. Keeps the most recent 50 entries. */
  addScanHistory(record) {
    this.data.scanHistory = this.data.scanHistory || [];
    this.data.scanHistory.unshift(record);
    // Grouped per folder in the UI, so keep a longer timeline.
    if (this.data.scanHistory.length > 150) {
      this.data.scanHistory = this.data.scanHistory.slice(0, 150);
    }
    this._save();
    return this.data.scanHistory;
  }

  getScanHistory() {
    return this.data.scanHistory || [];
  }

  clearScanHistory() {
    this.data.scanHistory = [];
    this._save();
    return [];
  }

  /**
   * Sandbox gate: a path is permitted only if it is inside (or equal to) one of
   * the explicitly allowed folders. This is the single choke point every
   * filesystem-mutating IPC handler must pass through.
   */
  isPathAllowed(target) {
    const resolved = path.resolve(target);
    return this.data.allowedFolders.some((allowed) => {
      const a = path.resolve(allowed);
      if (resolved === a) return true;
      const withSep = a.endsWith(path.sep) ? a : a + path.sep;
      return resolved.startsWith(withSep);
    });
  }
}

module.exports = { Store };
