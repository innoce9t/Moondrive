'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * The only surface the renderer can touch. Everything is funnelled through
 * named IPC channels handled in main.js — the renderer has no direct fs, path,
 * or Node access. Filesystem mutations are additionally sandbox-gated in main.
 */
const api = {
  settings: {
    getAll: () => ipcRenderer.invoke('settings:getAll'),
    set: (key, value) => ipcRenderer.invoke('settings:set', { key, value }),
  },

  sandbox: {
    pickFolder: () => ipcRenderer.invoke('sandbox:pickFolder'),
    addRoot: () => ipcRenderer.invoke('sandbox:addRoot'),
    removeFolder: (folder) => ipcRenderer.invoke('sandbox:removeFolder', folder),
    list: () => ipcRenderer.invoke('sandbox:list'),
    suggestFolders: () => ipcRenderer.invoke('sandbox:suggestFolders'),
    grantSuggested: (folder) => ipcRenderer.invoke('sandbox:grantSuggested', folder),
  },

  scan: {
    start: (folderPath) => ipcRenderer.invoke('scan:start', folderPath),
    cancel: () => ipcRenderer.invoke('scan:cancel'),
    restore: () => ipcRenderer.invoke('scan:restore'),
    openSaved: (folderPath) => ipcRenderer.invoke('scan:openSaved', folderPath),
    savedList: () => ipcRenderer.invoke('scan:savedList'),
    duplicates: () => ipcRenderer.invoke('scan:duplicates'),
    duplicatesCancel: () => ipcRenderer.invoke('scan:duplicatesCancel'),
    onDuplicatesProgress: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('scan:duplicatesProgress', listener);
      return () => ipcRenderer.removeListener('scan:duplicatesProgress', listener);
    },
    junk: () => ipcRenderer.invoke('scan:junk'),
    getChildren: (folderPath) => ipcRenderer.invoke('scan:getChildren', folderPath),
    search: (query, limit) => ipcRenderer.invoke('scan:search', { query, limit }),
    onProgress: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('scan:progress', listener);
      return () => ipcRenderer.removeListener('scan:progress', listener);
    },
    onPartial: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('scan:partial', listener);
      return () => ipcRenderer.removeListener('scan:partial', listener);
    },
    onSaved: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('scan:saved', listener);
      return () => ipcRenderer.removeListener('scan:saved', listener);
    },
    onDriveChanged: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('scan:driveChanged', listener);
      return () => ipcRenderer.removeListener('scan:driveChanged', listener);
    },
  },

  files: {
    trash: (p) => ipcRenderer.invoke('fs:trash', p),
    trashMany: (paths) => ipcRenderer.invoke('fs:trashMany', paths),
    reveal: (p) => ipcRenderer.invoke('fs:reveal', p),
    open: (p) => ipcRenderer.invoke('fs:open', p),
    createFolder: (parent, name) => ipcRenderer.invoke('fs:createFolder', { parent, name }),
    move: (from, to) => ipcRenderer.invoke('fs:move', { from, to }),
    pickDestination: () => ipcRenderer.invoke('fs:pickDestination'),
  },

  history: {
    list: () => ipcRenderer.invoke('history:list'),
    clear: () => ipcRenderer.invoke('history:clear'),
  },

  ai: {
    ask: (messages, requestId) => ipcRenderer.invoke('ai:ask', { messages, requestId }),
    onDelta: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('ai:delta', listener);
      return () => ipcRenderer.removeListener('ai:delta', listener);
    },
  },

  chatgpt: {
    status: () => ipcRenderer.invoke('chatgpt:status'),
    login: () => ipcRenderer.invoke('chatgpt:login'),
    cancelLogin: () => ipcRenderer.invoke('chatgpt:cancelLogin'),
    importCodex: () => ipcRenderer.invoke('chatgpt:importCodex'),
    logout: () => ipcRenderer.invoke('chatgpt:logout'),
    models: (refresh = false) => ipcRenderer.invoke('chatgpt:models', { refresh }),
  },

  organize: {
    interview: (folderPath) => ipcRenderer.invoke('organize:interview', folderPath),
    candidates: () => ipcRenderer.invoke('organize:candidates'),
    propose: (folderPath, answers) => ipcRenderer.invoke('organize:propose', { folderPath, answers }),
    apply: (folderPath, moves) => ipcRenderer.invoke('organize:apply', { folderPath, moves }),
    undo: () => ipcRenderer.invoke('organize:undo'),
    canUndo: () => ipcRenderer.invoke('organize:canUndo'),
  },

  system: {
    platform: process.platform,
    info: () => ipcRenderer.invoke('system:info'),
  },

  winget: {
    available: () => ipcRenderer.invoke('winget:available'),
    list: () => ipcRenderer.invoke('winget:list'),
    cancelList: () => ipcRenderer.invoke('winget:cancelList'),
    upgradeElevated: (id) => ipcRenderer.invoke('winget:upgradeElevated', id),
    others: () => ipcRenderer.invoke('winget:others'),
    upgrade: (ids) => ipcRenderer.invoke('winget:upgrade', ids),
    cancel: (id) => ipcRenderer.invoke('winget:cancel', id),
    cancelAll: () => ipcRenderer.invoke('winget:cancelAll'),
    onStatus: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('winget:status', listener);
      return () => ipcRenderer.removeListener('winget:status', listener);
    },
    onProgress: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('winget:progress', listener);
      return () => ipcRenderer.removeListener('winget:progress', listener);
    },
  },

  startup: {
    list: () => ipcRenderer.invoke('startup:list'),
    set: (entry, enable) => ipcRenderer.invoke('startup:set', { entry, enable }),
  },

  apps: {
    list: () => ipcRenderer.invoke('apps:list'),
    uninstall: (id) => ipcRenderer.invoke('apps:uninstall', id),
    onProgress: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('apps:progress', listener);
      return () => ipcRenderer.removeListener('apps:progress', listener);
    },
  },
  activity: {
    list: (opts) => ipcRenderer.invoke('activity:list', opts),
    clear: () => ipcRenderer.invoke('activity:clear'),
    openFile: () => ipcRenderer.invoke('activity:openFile'),
    onNew: (cb) => {
      const listener = (_e, data) => cb(data);
      ipcRenderer.on('activity:new', listener);
      return () => ipcRenderer.removeListener('activity:new', listener);
    },
  },
  changes: {
    summary: () => ipcRenderer.invoke('changes:summary'),
    children: (folderPath) => ipcRenderer.invoke('changes:children', folderPath),
  },
  schedules: {
    list: () => ipcRenderer.invoke('schedules:list'),
    saveScan: (item) => ipcRenderer.invoke('schedules:saveScan', item),
    deleteScan: (id) => ipcRenderer.invoke('schedules:deleteScan', id),
    runNow: (key) => ipcRenderer.invoke('schedules:runNow', key),
    onChanged: (cb) => {
      const l = () => cb();
      ipcRenderer.on('schedules:changed', l);
      return () => ipcRenderer.removeListener('schedules:changed', l);
    },
    onScan: (cb) => {
      const l = (_e, d) => cb(d);
      ipcRenderer.on('schedule:scan', l);
      return () => ipcRenderer.removeListener('schedule:scan', l);
    },
  },
  backups: {
    save: (set) => ipcRenderer.invoke('backups:save', set),
    remove: (id) => ipcRenderer.invoke('backups:delete', id),
    run: (id) => ipcRenderer.invoke('backups:run', id),
    cancel: (id) => ipcRenderer.invoke('backups:cancel', id),
    snapshots: (id) => ipcRenderer.invoke('backups:snapshots', id),
    openSnapshot: (id, name) => ipcRenderer.invoke('backups:openSnapshot', { id, name }),
    pickDest: () => ipcRenderer.invoke('backups:pickDest'),
    pickExclude: (source) => ipcRenderer.invoke('backups:pickExclude', source),
    onProgress: (cb) => {
      const l = (_e, d) => cb(d);
      ipcRenderer.on('backup:progress', l);
      return () => ipcRenderer.removeListener('backup:progress', l);
    },
  },
  mcp: {
    info: () => ipcRenderer.invoke('mcp:info'),
    copy: (text) => ipcRenderer.invoke('mcp:copy', text),
    addToClaude: () => ipcRenderer.invoke('mcp:addToClaude'),
  },
};

contextBridge.exposeInMainWorld('moondrive', api);
