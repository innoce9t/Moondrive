'use strict';

/* The window.moondrive API over Tauri. Same surface as the Electron preload:
 * every call goes to the Rust `ipc` command by channel name. */
(() => {
const T = window.__TAURI__;
const listeners = new Map();
const ipcRenderer = {
  invoke: (channel, ...args) =>
    T.core.invoke('ipc', { channel, args }).catch((e) => {
      throw new Error(String(e));
    }),
  on(channel, fn) {
    listeners.set(fn, T.event.listen(channel, (ev) => fn({}, ev.payload)));
  },
  removeListener(channel, fn) {
    const pending = listeners.get(fn);
    if (pending) pending.then((unlisten) => unlisten());
    listeners.delete(fn);
  },
};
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
    platform: 'win32',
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

window.moondrive = api;

// The window has no native frame, so draw the title-bar buttons and dragging.
const win = T.window.getCurrentWindow();
const DRAG = '.topbar, .brand';
const NO_DRAG = 'button, input, .crumb, .stat-pill, .search-wrap, a';
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !e.target.closest(DRAG) || e.target.closest(NO_DRAG)) return;
  if (e.detail === 2) win.toggleMaximize();
  else win.startDragging();
});
window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent =
    // Electron-only scanner options the Rust scanner doesn't need.
    '#fast-windows-row,label:has(>#use-workers),label:has(>#dedup-hardlinks){display:none!important}' +
    '.update-banner{position:fixed;right:18px;bottom:18px;display:flex;gap:10px;align-items:center;padding:12px 14px;border-radius:12px;background:#0d1530;border:1px solid rgba(120,150,220,.3);box-shadow:0 14px 40px rgba(0,0,0,.45);z-index:2147483646}' +
    '.update-banner[hidden]{display:none}' +
    '.about-notes{max-height:260px;overflow:auto}.about-notes h4{margin:10px 0 4px}.about-notes p{margin:2px 0}' +
    '.about-version{font-size:18px;font-weight:600;margin:0}' +
    '.win-controls{position:fixed;top:0;right:0;height:51px;display:flex;z-index:2147483647}' +
    '.win-controls button{width:46px;border:0;background:transparent;color:#9fb0d8;font:13px "Segoe Fluent Icons","Segoe MDL2 Assets";cursor:default}' +
    '.win-controls button:hover{background:rgba(159,176,216,.14)}' +
    '.win-controls button.close:hover{background:#c42b1c;color:#fff}';
  document.head.appendChild(style);
  const box = document.createElement('div');
  box.className = 'win-controls';
  for (const [label, glyph, action] of [
    ['Minimise', '\uE921', () => win.minimize()],
    ['Maximise', '\uE922', () => win.toggleMaximize()],
    ['Close', '\uE8BB', () => win.close()],
  ]) {
    const b = document.createElement('button');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.textContent = glyph;
    if (label === 'Close') b.className = 'close';
    b.addEventListener('click', action);
    box.appendChild(b);
  }
  document.body.appendChild(box);
});

// ---- About, and updates from GitHub Releases --------------------------------
const AUTHOR = 'Ahsan Nawazish';
const REPO_URL = 'https://github.com/innoce9t/Moondrive';
// The Buy me a coffee page on the author's site.
const COFFEE_URL = 'https://ahsan.live/coffee';
window.addEventListener('DOMContentLoaded', () => {
  const invoke = ipcRenderer.invoke;
  const make = (tag, className, text) => {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text) n.textContent = text;
    return n;
  };

  // Settings card
  const card = make('div', 'setting-card');
  const status = make('p', 'setting-desc', 'Moondrive checks GitHub for new versions.');
  const row = make('label', 'switch-row');
  const toggle = make('input');
  toggle.type = 'checkbox';
  const label = make('span', '', 'Install updates automatically ');
  label.appendChild(make('small', '', '(when Moondrive starts and nothing is running)'));
  row.append(label, toggle);
  const actions = make('div', 'setting-actions');
  const check = make('button', 'ghost-btn', 'Check for updates');
  const install = make('button', 'primary-btn', 'Update now');
  install.hidden = true;
  actions.append(check, install);
  const version = make('p', 'about-version', 'Moondrive');
  const by = make('p', 'setting-desc', `Built by ${AUTHOR}`);
  const links = make('div', 'setting-actions');
  const link = (className, text, url) => {
    const b = make('button', className, text);
    b.hidden = !url;
    b.addEventListener('click', () => invoke('fs:open', url));
    return links.appendChild(b);
  };
  link('primary-btn', '☕ Buy me a coffee', COFFEE_URL);
  link('ghost-btn', 'View on GitHub', REPO_URL);
  const fences = link('ghost-btn', '▦ Organised desktop: My Fences', 'https://ahsan.live/myfences/');
  const notes = make('div', 'about-notes');
  notes.hidden = true;
  const whatsNew = make('button', 'ghost-btn', 'What’s new');
  actions.insertBefore(whatsNew, install);
  card.append(make('h3', '', 'About'), version, by, links, status, row, actions, notes);

  // A newer release's notes if there is one, then this version's changelog.
  let pending = null;
  const addNotes = (markdown) => {
    for (const line of String(markdown || '').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('#')) notes.appendChild(make('h4', '', t.replace(/^#+\s*/, '')));
      else notes.appendChild(make('p', 'setting-desc', t.replace(/^[-*]\s+/, '• ')));
    }
  };
  const showNotes = async () => {
    notes.textContent = '';
    if (pending && pending.notes) addNotes(`## New in ${pending.version} (not installed yet)\n${pending.notes}`);
    addNotes(await fetch('CHANGELOG.md').then((r) => r.text()));
    notes.hidden = false;
  };
  whatsNew.addEventListener('click', () => (notes.hidden ? showNotes() : (notes.hidden = true)));
  const other = document.querySelector('.view-settings .setting-card');
  if (other) other.parentElement.appendChild(card);
  invoke('system:info').then((i) => {
    version.textContent = `Moondrive ${i.version}`;
    if (!i.store) return;
    // The Store does the updating, and may only point to other apps that are in the Store.
    status.textContent = 'Updates come from the Microsoft Store.';
    row.hidden = check.hidden = fences.hidden = true;
    if (!i.otherCopy) return;
    bannerText.textContent = 'The GitHub version of Moondrive is installed too. Uninstall it so scheduled scans and backups run from this one.';
    bannerGo.hidden = true;
    banner.hidden = false;
  });

  // Notice shown when a newer version is out
  const banner = make('div', 'update-banner');
  const bannerText = make('span');
  const bannerGo = make('button', 'primary-btn', 'Update now');
  const later = make('button', 'ghost-btn', 'Later');
  banner.append(bannerText, bannerGo, later);
  banner.hidden = true;
  document.body.appendChild(banner);
  later.addEventListener('click', () => (banner.hidden = true));

  const found = (u) => {
    pending = u;
    if (!notes.hidden) showNotes();
    status.textContent = `Version ${u.version} is available (you have ${u.current}).`;
    bannerText.textContent = `Moondrive ${u.version} is available.`;
    install.hidden = false;
    banner.hidden = false;
  };
  const run = async () => {
    install.disabled = bannerGo.disabled = true;
    status.textContent = bannerText.textContent = 'Downloading the update…';
    const res = await invoke('update:install').catch((e) => ({ error: e.message }));
    install.disabled = bannerGo.disabled = false;
    if (res && res.error) status.textContent = bannerText.textContent = res.error;
  };
  install.addEventListener('click', run);
  bannerGo.addEventListener('click', run);
  check.addEventListener('click', async () => {
    check.disabled = true;
    status.textContent = 'Checking…';
    const res = await invoke('update:check').catch((e) => ({ ok: false, error: e.message }));
    check.disabled = false;
    if (!res.ok) status.textContent = `Couldn’t check for updates: ${res.error}`;
    else if (res.available) found(res);
    else status.textContent = `You’re up to date (version ${res.current}).`;
  });
  invoke('settings:getAll').then((s) => (toggle.checked = s.autoUpdate !== false));
  toggle.addEventListener('change', () => invoke('settings:set', { key: 'autoUpdate', value: toggle.checked }));
  ipcRenderer.on('update:available', (_e, u) => found(u));
  ipcRenderer.on('update:progress', (_e, p) => {
    const pct = p.total ? ` ${Math.round((p.received / p.total) * 100)}%` : '';
    status.textContent = bannerText.textContent = `Downloading the update…${pct}`;
  });
});
})();
