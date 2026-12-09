'use strict';

/* ============================================================
   Moondrive renderer — app logic
   ============================================================ */

const md = window.moondrive; // preload bridge
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  settings: null,
  system: null,
  scan: null, // { root, stats }
  navStack: [], // nodes from root -> current
  selectedNode: null,
  chatHistory: [], // {role, content}
  duplicates: null,
  updates: null, // { supported, items }
  startup: null, // { supported, items }
  junk: null, // { groups, totalSize, totalCount }
  organizePlan: null,
  apps: null, // { supported, items }
  appsFilter: '',
};

let graph = null;
let treemap = null;

// GSAP motion layer (src/renderer/motion.js). Optional: everything works without it.
const motion = () => window.Motion || null;
function animateRows(viewName) {
  const m = motion();
  if (!m) return;
  const view = document.querySelector(`.view[data-view="${viewName}"]`);
  if (view) m.rows(view.querySelectorAll('.data-table tr, .history-card, .dupe-group, .junk-group'));
}

// ------------------------------------------------------------
// Utilities
// ------------------------------------------------------------
function formatBytes(n) {
  if (n === 0 || n == null) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatNumber(n) {
  return (n || 0).toLocaleString();
}

function formatDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function basename(p) {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function toast(message, type = 'info', timeout = 3200) {
  const host = $('#toast-host');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const icons = { success: '✓', error: '✕', info: 'ⓘ' };
  el.innerHTML = `<span class="toast-ico">${icons[type] || 'ⓘ'}</span><span></span>`;
  el.querySelector('span:last-child').textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 300);
  }, timeout);
}

function confirmModal({ title, body, confirmText = 'Confirm', danger = true }) {
  return new Promise((resolve) => {
    const backdrop = $('#modal-backdrop');
    $('#modal-title').textContent = title;
    $('#modal-body').textContent = body;
    const confirmBtn = $('#modal-confirm');
    confirmBtn.textContent = confirmText;
    confirmBtn.className = danger ? 'danger-btn' : 'primary-btn';
    backdrop.hidden = false;
    if (motion()) motion().modalIn(backdrop);

    const cleanup = (result) => {
      backdrop.hidden = true;
      confirmBtn.removeEventListener('click', onConfirm);
      $('#modal-cancel').removeEventListener('click', onCancel);
      resolve(result);
    };
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    confirmBtn.addEventListener('click', onConfirm);
    $('#modal-cancel').addEventListener('click', onCancel);
  });
}

// Very small, safe markdown -> HTML (no raw HTML passthrough).
function renderMarkdown(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = text.split('\n');
  let html = '';
  let inList = false;
  let listType = 'ul';
  const inline = (s) =>
    esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/(?<!\*)\*(?!\*)([^*]+)\*(?!\*)/g, '<em>$1</em>');

  const closeList = () => { if (inList) { html += `</${listType}>`; inList = false; } };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^#{1,6}\s/.test(line)) {
      closeList();
      const level = Math.min(3, line.match(/^#+/)[0].length);
      html += `<h${level}>${inline(line.replace(/^#+\s/, ''))}</h${level}>`;
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (!inList || listType !== 'ul') { closeList(); html += '<ul>'; inList = true; listType = 'ul'; }
      html += `<li>${inline(line.replace(/^\s*[-*]\s+/, ''))}</li>`;
    } else if (/^\s*\d+\.\s+/.test(line)) {
      if (!inList || listType !== 'ol') { closeList(); html += '<ol>'; inList = true; listType = 'ol'; }
      html += `<li>${inline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`;
    } else if (line.trim() === '') {
      closeList();
    } else {
      closeList();
      html += `<p>${inline(line)}</p>`;
    }
  }
  closeList();
  return html;
}

// ------------------------------------------------------------
// Init
// ------------------------------------------------------------
async function init() {
  document.body.classList.add(`platform-${md.system.platform}`);
  state.settings = await md.settings.getAll();
  state.system = await md.system.info();

  window.__fmtBytes = formatBytes; // used by the treemap renderer

  graph = new MoonGraph($('#graph-canvas'), {
    onSelect: onNodeSelect,
    onEnter: onNodeEnter,
  });

  treemap = new MoonTreemap($('#treemap-canvas'), {
    onSelect: (data) => (data ? showTmDetails(data) : clearTmDetails()),
    onEnter: onNodeEnter,
  });

  buildLegend();
  renderFolderLists();
  bindUI();
  bindScanProgress();
  bindScanPartial();
  bindDriveChanged();
  md.scan.onSaved(() => refreshSavedScans()); // a finished scan was written to disk
  bindWingetProgress();
  bindAppsProgress();
  bindAiStream();
  hydrateSettings();
  $('#app-version').textContent = `Moondrive v${state.system.version}`;
  if (motion()) {
    motion().setPreference(state.settings.motionPreference);
    motion().intro();
  }
  // Reopen the last scan from disk instead of making the user rescan.
  await refreshSavedScans();
  await openSavedScan(null, { quiet: true });
  renderActiveFolder();
}

function buildLegend() {
  const legend = $('#legend');
  const cats = ['folder', 'image', 'video', 'audio', 'document', 'archive', 'code', 'other'];
  legend.innerHTML = cats
    .map(
      (c) =>
        `<div class="legend-item"><span class="legend-dot" style="background:${window.CATEGORY_COLORS[c]};color:${window.CATEGORY_COLORS[c]}"></span>${c}</div>`
    )
    .join('');
}

// ------------------------------------------------------------
// Sandbox folders
// ------------------------------------------------------------
async function renderFolderLists() {
  const folders = await md.sandbox.list();
  const makeChip = (f, withScan) => {
    const div = document.createElement('div');
    const isActive = withScan && activeFolder() && samePath(f, activeFolder());
    div.className = `folder-chip${isActive ? ' active' : ''}`;
    div.innerHTML = `
      ${withScan && savedScanFor(f) ? '<span class="fc-saved" title="Saved scan available"></span>' : ''}
      <span class="fc-name" title="${escapeHtml(f)}${withScan ? (savedScanFor(f) ? ' — click to open the saved scan' : ' — click to scan') : ''}">${escapeHtml(basename(f) || f)}</span>
      ${isActive ? '<span class="fc-active" title="Duplicates, Junk, Largest files and the graph use this folder">in use</span>' : ''}
      ${withScan ? '<button class="fc-scan" title="Rescan this folder">↻</button>' : ''}
      <button class="fc-remove" title="Remove access">✕</button>`;
    if (withScan) {
      div.querySelector('.fc-name').addEventListener('click', () => openFolder(f));
      div.querySelector('.fc-scan').addEventListener('click', () => {
        if (!state.scanning) switchView('graph');
        startScan(f);
      });
    }
    div.querySelector('.fc-remove').addEventListener('click', async () => {
      await md.sandbox.removeFolder(f);
      renderFolderLists();
      toast('Folder access removed', 'info');
    });
    return div;
  };

  const side = $('#folder-list');
  side.innerHTML = '';
  const setSide = $('#settings-folder-list');
  setSide.innerHTML = '';

  if (!folders.length) {
    side.innerHTML = '<p style="font-size:11.5px;color:var(--text-faint);padding:4px">No folders granted yet.</p>';
  }
  folders.forEach((f) => {
    side.appendChild(makeChip(f, true));
    setSide.appendChild(makeChip(f, false));
  });
}

async function pickFolder() {
  const res = await md.sandbox.pickFolder();
  if (res.canceled) return;
  renderFolderLists();
  toast(`Granted access to ${basename(res.folder)}`, 'success');
  const doScan = await confirmModal({
    title: 'Scan now?',
    body: `Scan ${res.folder} to build its node graph?`,
    confirmText: 'Scan',
    danger: false,
  });
  if (doScan) {
    switchView('graph');
    startScan(res.folder);
  }
}

async function grantRoot() {
  const res = await md.sandbox.addRoot();
  if (res.canceled) return;
  renderFolderLists();
  toast('Root access granted — scan with care', 'info', 4200);
}

// ------------------------------------------------------------
// Scanning
// ------------------------------------------------------------
// Elapsed time + throughput shown while a scan runs.
const scanClock = { start: 0, timer: null, items: 0 };
function startScanClock() {
  scanClock.start = performance.now();
  scanClock.items = 0;
  clearInterval(scanClock.timer);
  const tick = () => {
    const secs = (performance.now() - scanClock.start) / 1000;
    $('#scan-elapsed').textContent = `${secs.toFixed(1)}s`;
    $('#scan-banner-elapsed').textContent = `${secs.toFixed(0)}s`;
    $('#ss-elapsed').textContent = `${secs.toFixed(0)}s`;
    $('#scan-rate').textContent = formatNumber(Math.round(scanClock.items / Math.max(secs, 0.1)));
  };
  tick();
  scanClock.timer = setInterval(tick, 200);
}
function stopScanClock() {
  clearInterval(scanClock.timer);
  scanClock.timer = null;
  return (performance.now() - scanClock.start) / 1000;
}

function bindScanProgress() {
  md.scan.onProgress((p) => {
    scanClock.items = (p.files || 0) + (p.dirs || 0);
    $('#scan-files').textContent = formatNumber(p.files);
    $('#scan-dirs').textContent = formatNumber(p.dirs);
    $('#scan-size').textContent = formatBytes(p.totalSize);
    // keep the compact live banner + sidebar status card in sync too
    $('#ss-files').textContent = formatNumber(p.files);
    $('#ss-size').textContent = formatBytes(p.totalSize);
    $('#scan-banner-files').textContent = formatNumber(p.files);
    $('#scan-banner-size').textContent = formatBytes(p.totalSize);
    if (p.reused) $('#scan-banner-reused').textContent = ` · ${formatNumber(p.reused)} folders reused`;
  });
}

// Progressive rendering: as each top-level subtree completes, it streams in and
// fills the graph/treemap live.
function bindScanPartial() {
  md.scan.onPartial(({ rootPath, child }) => {
    if (!state.scanning || !state.scan || state.scan.root.path !== rootPath) return;
    state.scan.root.children.push(child);
    state.scan.root.size += child.size;
    scheduleLiveRefresh();
  });
}

function bindDriveChanged() {
  md.scan.onDriveChanged(() => {
    // Only nudge when we're not mid-scan and are viewing the graph.
    if (state.scanning || !state.scan) return;
    $('#drive-changed').hidden = false;
  });
}

let _liveRefreshTimer = null;
function scheduleLiveRefresh() {
  if (_liveRefreshTimer) return;
  _liveRefreshTimer = setTimeout(() => {
    _liveRefreshTimer = null;
    if (state.scanning && state.scan && currentFolder() === state.scan.root) {
      state.scan.root.children.sort((a, b) => b.size - a.size);
      graph.setFolder(state.scan.root);
      if (treemap) treemap.setFolder(state.scan.root);
    }
  }, 220);
}

/**
 * Scans run in the background: the sidebar status card shows progress on every
 * page, so the user can keep using the rest of the app. The graph fills in live
 * as top-level folders finish.
 */
let scanToken = 0;
// Folders waiting to be scanned. Scans run one at a time: two scans of
// the same physical disk in parallel are slower than back-to-back, and the
// graph shows one folder at a time anyway.
const scanQueue = [];

function samePath(a, b) {
  return normPath(a) === normPath(b);
}

/** Start a scan now, or queue it behind the running one. */
async function startScan(folderPath) {
  if (state.scanning) {
    if (samePath(state.scan && state.scan.root.path, folderPath) || scanQueue.some((p) => samePath(p, folderPath))) {
      toast(`${basename(folderPath) || folderPath} is already scanning or queued`, 'info');
      return;
    }
    scanQueue.push(folderPath);
    renderScanQueue();
    toast(`Queued ${basename(folderPath) || folderPath} — it starts when the current scan finishes`, 'info', 3200);
    return;
  }
  return runScan(folderPath);
}

function renderScanQueue() {
  const el = $('#ss-queue');
  if (!el) return;
  el.hidden = !scanQueue.length;
  el.innerHTML = scanQueue.length
    ? `Next: ${scanQueue
        .map((p, i) => `<span class="ss-q-item" title="${escapeHtml(p)}">${escapeHtml(basename(p) || p)}<span class="ss-q-x" data-i="${i}" role="button" title="Remove from queue">✕</span></span>`)
        .join('')}`
    : '';
}

function runNextQueued() {
  const next = scanQueue.shift();
  renderScanQueue();
  if (next) runScan(next);
}

async function runScan(folderPath) {
  const token = ++scanToken;
  $('#empty-state').classList.add('hidden');
  $('#saved-banner').hidden = true;
  $('#drive-changed').hidden = true;

  // Live root the graph renders into while the scan streams subtrees in.
  const liveRoot = {
    name: basename(folderPath) || folderPath,
    path: folderPath,
    type: 'dir',
    category: 'folder',
    size: 0,
    childCount: 0,
    children: [],
  };
  state.scan = { root: liveRoot, stats: { files: 0, dirs: 0, totalSize: 0, errors: 0, byCategory: {}, largest: [] } };
  state.navStack = [liveRoot];
  state.duplicates = null;
  state.junk = null;
  state.scanning = true;
  renderBreadcrumbs();
  graph.setFolder(liveRoot);
  setScanningUI(true, folderPath);
  startScanClock();

  const result = await md.scan.start(folderPath);
  if (token !== scanToken) return; // superseded by a newer scan
  const elapsed = stopScanClock();
  state.scanning = false;
  setScanningUI(false);

  if (!result.ok) {
    toast(result.error || 'Scan failed', 'error', 5000);
    state.scan = null;
    state.navStack = [];
    renderBreadcrumbs();
    $('#rescan-btn').disabled = true;
    $('#empty-state').classList.remove('hidden');
    runNextQueued();
    return;
  }

  applyScanResult(result);
  if (motion() && !result.cancelled) motion().scanDone();

  const skipped = result.stats.errors ? ` · ${formatNumber(result.stats.errors)} skipped` : '';
  const reused = result.stats.reused ? ` · ${formatNumber(result.stats.reused)} folders reused` : '';
  toast(
    `${result.cancelled ? 'Scan cancelled — showing partial results: ' : `Scanned ${basename(folderPath) || folderPath}: `}${formatNumber(result.stats.files)} files · ${formatBytes(result.stats.totalSize)} in ${elapsed.toFixed(1)}s${skipped}${reused}`,
    'success',
    4200
  );
  runNextQueued();
}

/** Load a finished (or saved) scan result into the UI. */
function applyScanResult(result) {
  result.root.children = result.children;
  state.scan = { root: result.root, stats: result.stats, savedAt: result.savedAt || null };
  state.navStack = [result.root];
  state.duplicates = null;
  state.junk = null;
  $('#empty-state').classList.add('hidden');
  $('#rescan-btn').disabled = false;
  renderActiveFolder();
  updateTopStats();
  renderCurrentFolder();
  renderLargest();
  if ($('.view.active') && $('.view.active').dataset.view === 'treemap') switchView('treemap');
}

/** Toggle every bit of UI that depends on whether a scan is running. */
function setScanningUI(on, folderPath) {
  setTimeout(() => typeof renderFolderTree === 'function' && renderFolderTree(), 0);
  $('#scan-overlay').hidden = true; // never block: progress lives in the sidebar card
  $('#scan-banner').hidden = !on;
  const card = $('#scan-status');
  card.hidden = !on;
  if (on) {
    $('#ss-name').textContent = basename(folderPath) || folderPath;
    card.title = `Scanning ${folderPath} — click to watch the graph fill in`;
    $('#ss-files').textContent = '0';
    $('#ss-size').textContent = '0 B';
    $('#scan-banner-files').textContent = '0';
    $('#scan-banner-size').textContent = '0 B';
    $('#scan-banner-reused').textContent = '';
    if (motion()) motion().pop(card, { from: 'top' });
  }
  // Results-dependent actions wait for the scan to finish.
  ['#rescan-btn', '#find-dupes', '#find-junk'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = on || (!state.scan && id !== '#find-dupes' && id !== '#find-junk');
  });
  renderActiveFolder();
  if (!on) renderLargest();
  else {
    $('#largest-table').querySelector('tbody').innerHTML =
      '<tr><td class="empty-list">Scanning… the largest files appear here when the scan finishes.</td></tr>';
    $('#dupes-summary').textContent = 'A scan is running — duplicates can be checked once it finishes.';
    $('#junk-summary').textContent = 'A scan is running — junk can be checked once it finishes.';
  }
}

// ---- Saved scans -----------------------------------------------------------
async function refreshSavedScans() {
  const list = await md.scan.savedList();
  state.savedScans = new Map(list.map((e) => [normPath(e.path), e]));
  renderFolderLists();
  if ($('.view.active') && $('.view.active').dataset.view === 'history') renderHistory();
}

function normPath(p) {
  return String(p || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

function savedScanFor(p) {
  return state.savedScans ? state.savedScans.get(normPath(p)) : null;
}

function timeAgo(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

/** Show a saved scan's results. Returns true if one was loaded. */
async function openSavedScan(folderPath, { quiet = false } = {}) {
  const res = folderPath ? await md.scan.openSaved(folderPath) : await md.scan.restore();
  if (!res.ok) {
    if (!quiet && res.error) toast(res.error, 'info');
    return false;
  }
  applyScanResult(res);
  $('#saved-banner-text').textContent = `Showing saved scan of ${basename(res.root.path) || res.root.path} · ${timeAgo(res.savedAt)}`;
  $('#saved-banner').hidden = false;
  if (motion()) motion().pop($('#saved-banner'), { from: 'top' });
  return true;
}

/** Folder click: open its saved scan if there is one, otherwise scan it. */
async function openFolder(folderPath, { stay = false } = {}) {
  if (state.scanning) {
    // Saved results can't be shown while the graph is filling in; queue a scan
    // only if there's nothing saved to open later.
    if (savedScanFor(folderPath)) toast('A scan is running — open the saved scan once it finishes, or ↻ to queue a rescan', 'info', 4000);
    else startScan(folderPath);
    return;
  }
  if (!stay) switchView('graph');
  if (savedScanFor(folderPath) && (await openSavedScan(folderPath, { quiet: true }))) return;
  startScan(folderPath);
}

// ---- Active folder: what every folder-based tool works on -------------------
function activeFolder() {
  return state.scan && state.scan.root ? state.scan.root.path : null;
}

/** Topbar switcher label, "Working on" lines and sidebar highlight. */
function renderActiveFolder() {
  const p = activeFolder();
  const btn = $('#folder-switch');
  $('#folder-switch-name').textContent = p ? basename(p) || p : 'Choose a folder';
  btn.classList.toggle('empty', !p);
  btn.classList.toggle('scanning', !!state.scanning);
  btn.title = p ? `Working on ${p} — click to switch folder` : 'Choose a folder to work on';
  const info = (() => {
    if (!p) return 'No folder selected yet.';
    if (state.scanning) return `<b>${escapeHtml(basename(p) || p)}</b> <span class="tl-path">${escapeHtml(p)}</span> · scanning now…`;
    const when = state.scan.savedAt ? `scan from ${timeAgo(state.scan.savedAt)}` : 'just scanned';
    return `<b>${escapeHtml(basename(p) || p)}</b> <span class="tl-path">${escapeHtml(p)}</span> · ${when} · ${formatNumber(state.scan.stats.files)} files · ${formatBytes(state.scan.stats.totalSize)}`;
  })();
  $$('[data-target-line]').forEach((el) => {
    el.innerHTML = `<span class="tl-label">Working on</span> ${info} <button class="link-btn tl-change">Change folder</button>`;
    el.querySelector('.tl-change').addEventListener('click', (e) => {
      e.stopPropagation();
      openFolderMenu(e.currentTarget);
    });
  });
  renderFolderLists();
}

async function openFolderMenu(anchor) {
  const menu = $('#folder-menu');
  if (!menu.hidden && menu._anchor === anchor) return closeFolderMenu();
  const folders = await md.sandbox.list();
  const active = activeFolder();
  const items = folders.map((f) => {
    const saved = savedScanFor(f);
    const isActive = active && samePath(f, active);
    const status = isActive && state.scanning
      ? 'Scanning now…'
      : saved
      ? `Saved ${timeAgo(saved.savedAt)} · ${formatBytes(saved.totalSize || 0)} · ${formatNumber(saved.files || 0)} files`
      : 'Not scanned yet — click to scan';
    return `
      <button class="fm-item${isActive ? ' active' : ''}" role="menuitem" data-path="${escapeHtml(f)}">
        <span class="fm-check">${isActive ? '✓' : ''}</span>
        <span class="fm-text">
          <span class="fm-name">${escapeHtml(basename(f) || f)}${saved ? '<span class="fc-saved"></span>' : ''}</span>
          <span class="fm-sub">${escapeHtml(f)}</span>
          <span class="fm-sub">${status}</span>
        </span>
      </button>`;
  });
  menu.innerHTML = `
    <div class="fm-head">Work on folder</div>
    ${items.join('') || '<div class="fm-empty">No folders yet.</div>'}
    <button class="fm-add" role="menuitem">＋ Add a folder…</button>`;
  menu.hidden = false;
  menu._anchor = anchor;
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  menu.style.left = `${Math.min(Math.max(8, r.left), innerWidth - w - 8)}px`;
  menu.style.top = `${r.bottom + 6}px`;
  if (motion()) motion().pop(menu, { from: 'top' });
  menu.querySelectorAll('.fm-item').forEach((b) =>
    b.addEventListener('click', () => {
      closeFolderMenu();
      const p = b.dataset.path;
      if (active && samePath(p, active)) return;
      openFolder(p, { stay: true });
    })
  );
  menu.querySelector('.fm-add').addEventListener('click', () => {
    closeFolderMenu();
    pickFolder();
  });
}

function closeFolderMenu() {
  const menu = $('#folder-menu');
  menu.hidden = true;
  menu._anchor = null;
}

function updateTopStats() {
  if (!state.scan) return;
  if (motion()) {
    motion().count($('#stat-total-value'), state.scan.stats.totalSize, formatBytes);
    motion().count($('#stat-files-value'), state.scan.stats.files, formatNumber);
  } else {
    $('#stat-total-value').textContent = formatBytes(state.scan.stats.totalSize);
    $('#stat-files-value').textContent = formatNumber(state.scan.stats.files);
  }
}

// ------------------------------------------------------------
// Graph navigation
// ------------------------------------------------------------
function currentFolder() {
  return state.navStack[state.navStack.length - 1];
}

/**
 * Lazy loading: nodes arrive from main without their `children`. Fetch a
 * folder's direct children on demand the first time we need them.
 */
async function ensureChildren(node) {
  if (!node || node.type !== 'dir') return;
  if (node.children) return; // already loaded (or a synthetic/group folder)
  const res = await md.scan.getChildren(node.path);
  node.children = res && res.ok ? res.children : [];
}

async function renderCurrentFolder() {
  const folder = currentFolder();
  if (!folder) return;
  await ensureChildren(folder);
  // The folder may have changed while awaiting (fast navigation); re-check.
  if (currentFolder() !== folder) return;
  graph.setFolder(folder);
  if (treemap) {
    treemap.setFolder(folder);
    const hasChildren = (folder.children || []).some((c) => c.size > 0);
    $('#treemap-empty').classList.toggle('hidden', hasChildren);
  }
  renderBreadcrumbs();
  clearDetails();
  clearTmDetails();
  renderFolderTree();
}

function renderBreadcrumbs() {
  const bc = $('#breadcrumbs');
  bc.innerHTML = '';
  state.navStack.forEach((node, i) => {
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      bc.appendChild(sep);
    }
    const crumb = document.createElement('button');
    crumb.className = 'crumb' + (i === state.navStack.length - 1 ? ' current' : '');
    crumb.textContent = i === 0 ? basename(node.path) || node.path : node.name;
    crumb.title = node.path || node.name;
    crumb.addEventListener('click', () => {
      state.navStack = state.navStack.slice(0, i + 1);
      renderCurrentFolder();
    });
    bc.appendChild(crumb);
  });
}

function onNodeSelect(data) {
  state.selectedNode = data;
  if (!data) { clearDetails(); return; }
  showDetails(data);
}

function onNodeEnter(data) {
  if (!data) return;
  if (data._up) {
    if (state.navStack.length > 1) {
      state.navStack.pop();
      renderCurrentFolder();
    }
    return;
  }
  if (data._group) {
    // Expand the overflow bundle into a synthetic folder.
    const synth = {
      name: data.name,
      path: currentFolder().path,
      type: 'dir',
      size: data.size,
      children: data._group,
      _synthetic: true,
    };
    state.navStack.push(synth);
    renderCurrentFolder();
    return;
  }
  if (data.type === 'dir') {
    state.navStack.push(data);
    renderCurrentFolder();
  }
}

// ------------------------------------------------------------
// Details panel (shared by the graph and treemap views)
// ------------------------------------------------------------
function clearDetails() {
  $('#details-empty').hidden = false;
  $('#details-content').hidden = true;
  renderDetailsHere();
}

/** With nothing selected, the details panel offers actions for the folder being viewed. */
function renderDetailsHere() {
  const el = $('#details-here');
  if (!el) return;
  const f = currentFolder();
  if (true || !f || f._synthetic || state.scanning) {
    el.innerHTML = '';
    return;
  }
  const kids = f.children || [];
  const dirs = kids.filter((c) => c.type === 'dir').length;
  el.innerHTML = `
    <div class="dh-label">This folder</div>
    <div class="dh-name" title="${escapeHtml(f.path)}">${escapeHtml(f.name || basename(f.path) || f.path)}</div>
    <div class="dh-meta">${formatBytes(f.size)} · ${formatNumber(kids.length - dirs)} files · ${formatNumber(dirs)} folders</div>
    <button class="primary-btn organize-action" id="dh-organize">✨ Organize this folder…</button>
    <p class="dh-hint">The AI asks a few questions, then shows the current and proposed layout side by side before anything moves.</p>`;
  $('#dh-organize').onclick = () => openOrganizer(f.path, f.name);
}
function clearTmDetails() {
  $('#tm-details-empty').hidden = false;
  $('#tm-details-content').hidden = true;
}

/** Fill the common icon/name/path/grid fields for a details panel. */
function populateDetailsFields(prefix, data) {
  const cat = data.category || (data.type === 'dir' ? 'folder' : 'other');
  const color = window.CATEGORY_COLORS[cat] || '#6d7ba6';
  const iconEl = $(`#${prefix}-icon`);
  iconEl.textContent = window.CATEGORY_ICONS[cat] || '•';
  iconEl.style.background = hexA(color, 0.14);
  iconEl.style.color = color;
  $(`#${prefix}-name`).textContent = data.name;
  $(`#${prefix}-path`).textContent = data.path || '—';
  $(`#${prefix}-size`).textContent = formatBytes(data.size);
  $(`#${prefix}-type`).textContent = data.type === 'dir' ? 'Folder' : (data.ext ? `.${data.ext}` : 'File');
  $(`#${prefix}-mtime`).textContent = formatDate(data.mtimeMs);
  $(`#${prefix}-items`).textContent =
    data.type === 'dir' ? formatNumber(data.childCount || (data.children ? data.children.length : 0)) : '—';
}

function showDetails(data) {
  $('#details-empty').hidden = true;
  $('#details-content').hidden = false;
  populateDetailsFields('details', data);
  if (motion()) motion().pop($('#details-content'), { from: 'right' });

  const isReal = !!data.path && !data._group && !data._synthetic;
  $('#details-enter').hidden = !(data.type === 'dir');
  $('#details-organize').hidden = !(isReal && data.type === 'dir');
  $('#details-organize').onclick = () => openOrganizer(data.path, data.name);
  $('#details-open').hidden = !(isReal && data.type === 'file');
  $('#details-rename').hidden = !isReal;
  $('#details-move').hidden = !isReal;
  $('#details-reveal').hidden = !isReal;
  $('#details-trash').hidden = !isReal;

  $('#details-enter').onclick = () => onNodeEnter(data);
  $('#details-open').onclick = () => md.files.open(data.path);
  $('#details-rename').onclick = () => renameNode(data);
  $('#details-move').onclick = () => moveNode(data);
  $('#details-reveal').onclick = () => md.files.reveal(data.path);
  $('#details-trash').onclick = () => trashPath(data);
}

function showTmDetails(data) {
  $('#tm-details-empty').hidden = true;
  $('#tm-details-content').hidden = false;
  populateDetailsFields('tm-details', data);
  if (motion()) motion().pop($('#tm-details-content'), { from: 'right' });
  const isReal = !!data.path && !data._synthetic;
  $('#tm-details-enter').hidden = !(data.type === 'dir');
  $('#tm-details-organize').hidden = !(isReal && data.type === 'dir');
  $('#tm-details-organize').onclick = () => openOrganizer(data.path, data.name);
  $('#tm-details-reveal').hidden = !isReal;
  $('#tm-details-trash').hidden = !isReal;
  $('#tm-details-enter').onclick = () => onNodeEnter(data);
  $('#tm-details-reveal').onclick = () => md.files.reveal(data.path);
  $('#tm-details-trash').onclick = () => trashPath(data);
}

function hexA(hex, a) {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

async function trashPath(data) {
  const ok = await confirmModal({
    title: 'Move to Trash?',
    body: `“${data.name}” (${formatBytes(data.size)}) will be moved to your system Trash. You can restore it from there.`,
    confirmText: 'Move to Trash',
  });
  if (!ok) return;
  try {
    await md.files.trash(data.path);
    toast(`Moved “${data.name}” to Trash`, 'success');
    removeFromTree(data.path);
    renderCurrentFolder();
    renderLargest();
    updateTopStats();
  } catch (e) {
    toast(e.message || 'Could not move to Trash', 'error', 5000);
  }
}

/** Remove a path from the in-memory tree and re-aggregate sizes along the way. */
function removeFromTree(targetPath) {
  if (!state.scan) return;
  const stack = state.navStack.slice();
  (function recurse(node) {
    if (!node.children) return false;
    const idx = node.children.findIndex((c) => c.path === targetPath);
    if (idx !== -1) {
      const removed = node.children[idx];
      node.children.splice(idx, 1);
      // propagate size reduction up the nav stack
      for (const anc of stack) {
        if (anc !== node && isAncestorPath(anc.path, targetPath)) anc.size -= removed.size;
      }
      node.size -= removed.size;
      state.scan.stats.totalSize -= removed.size;
      if (removed.type === 'file') state.scan.stats.files -= 1;
      return true;
    }
    for (const c of node.children) if (c.type === 'dir' && recurse(c)) return true;
    return false;
  })(state.scan.root);
}

function isAncestorPath(anc, child) {
  if (!anc || !child) return false;
  return child === anc || child.startsWith(anc.endsWith('/') || anc.endsWith('\\') ? anc : anc + '/') || child.startsWith(anc + '\\');
}

// ------------------------------------------------------------
// Largest files view
// ------------------------------------------------------------
function renderLargest() {
  const tbody = $('#largest-table').querySelector('tbody');
  tbody.innerHTML = '';
  if (!state.scan) {
    tbody.innerHTML = '<tr><td class="empty-list">Run a scan to see your largest files.</td></tr>';
    return;
  }
  const files = state.scan.stats.largest || [];
  if (!files.length) {
    tbody.innerHTML = '<tr><td class="empty-list">No files found.</td></tr>';
    return;
  }
  const max = files[0].size || 1;
  files.forEach((f) => {
    const cat = catFromPath(f.path);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="cell-check"><input type="checkbox" data-path="${encodeURIComponent(f.path)}"></td>
      <td>
        <div class="file-name-cell">
          <span class="file-dot" style="background:${window.CATEGORY_COLORS[cat]};color:${window.CATEGORY_COLORS[cat]}"></span>
          <div style="min-width:0">
            <div class="file-name">${basename(f.path)}</div>
            <div class="file-path-sub" title="${f.path}">${f.path}</div>
          </div>
        </div>
      </td>
      <td class="cell-bar"><div class="size-bar"><div class="size-bar-fill" style="width:${(f.size / max) * 100}%"></div></div></td>
      <td><span class="size-text">${formatBytes(f.size)}</span></td>
      <td class="cell-actions">
        <button class="row-btn reveal" title="Reveal">◎</button>
        <button class="row-btn trash" title="Move to Trash">🗑</button>
      </td>`;
    tr.querySelector('.reveal').addEventListener('click', () => md.files.reveal(f.path));
    tr.querySelector('.trash').addEventListener('click', () =>
      trashPath({ name: basename(f.path), path: f.path, size: f.size, type: 'file' })
    );
    tr.querySelector('input').addEventListener('change', updateLargestSelection);
    tbody.appendChild(tr);
  });
  updateLargestSelection();
}

function updateLargestSelection() {
  const checked = $$('#largest-table input:checked');
  $('#largest-trash-selected').disabled = checked.length === 0;
  $('#largest-trash-selected').textContent = checked.length ? `Trash ${checked.length} selected` : 'Trash selected';
}

async function trashSelectedLargest() {
  const checked = $$('#largest-table input:checked');
  const paths = checked.map((c) => decodeURIComponent(c.dataset.path));
  if (!paths.length) return;
  const ok = await confirmModal({
    title: `Move ${paths.length} files to Trash?`,
    body: `${paths.length} selected files will be moved to your system Trash.`,
    confirmText: 'Move to Trash',
  });
  if (!ok) return;
  const results = await md.files.trashMany(paths);
  const okCount = results.filter((r) => r.ok).length;
  results.filter((r) => r.ok).forEach((r) => removeFromTree(r.path));
  renderCurrentFolder();
  renderLargest();
  updateTopStats();
  toast(`Moved ${okCount}/${paths.length} files to Trash`, okCount ? 'success' : 'error');
}

function catFromPath(p) {
  const ext = (p.split('.').pop() || '').toLowerCase();
  const map = window.__extCat || (window.__extCat = buildExtCat());
  return map[ext] || 'other';
}
function buildExtCat() {
  // mirror of scanner category map for renderer-side coloring
  const groups = {
    image: ['jpg','jpeg','png','gif','bmp','tiff','tif','webp','svg','heic','raw','cr2','nef','ico'],
    video: ['mp4','mkv','mov','avi','wmv','flv','webm','m4v','mpg','mpeg','3gp'],
    audio: ['mp3','wav','flac','aac','ogg','m4a','wma','aiff','opus'],
    document: ['pdf','doc','docx','txt','rtf','odt','xls','xlsx','ppt','pptx','csv','md','pages','key','numbers','epub'],
    archive: ['zip','rar','7z','tar','gz','bz2','xz','iso','dmg','pkg','deb','rpm'],
    code: ['js','ts','jsx','tsx','py','java','c','cpp','h','hpp','cs','go','rs','rb','php','html','css','json','xml','yml','yaml','sh','sql','swift','kt'],
    executable: ['exe','msi','app','bin','apk','jar','bat','cmd','com'],
  };
  const map = {};
  for (const [k, arr] of Object.entries(groups)) for (const e of arr) map[e] = k;
  return map;
}

// ------------------------------------------------------------
// Duplicates view
// ------------------------------------------------------------
async function findDuplicates() {
  if (!state.scan) { toast('Run a scan first', 'info'); return; }
  const btn = $('#find-dupes');
  if (state.dupesRunning) {
    md.scan.duplicatesCancel(); // the button doubles as Stop while running
    return;
  }
  state.dupesRunning = true;
  btn.textContent = 'Stop';
  $('#dupes-summary').textContent = 'Grouping files by size…';
  const off = md.scan.onDuplicatesProgress((p) => {
    const pct = p.candidates ? Math.round((p.checked / p.candidates) * 100) : 100;
    $('#dupes-summary').textContent =
      `Comparing content of same-size files… ${formatNumber(p.checked)} / ${formatNumber(p.candidates)} (${pct}%)`;
  });
  try {
    const res = await md.scan.duplicates();
    state.duplicates = res.groups;
    state.duplicatesMeta = res;
    renderDuplicates();
    animateRows('duplicates');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    off();
    state.dupesRunning = false;
    btn.textContent = 'Find duplicates';
  }
}

function renderDuplicates() {
  const list = $('#dupes-list');
  const groups = state.duplicates || [];
  const wasted = groups.reduce((s, g) => s + g.wasted, 0);
  const meta = state.duplicatesMeta;
  const note = meta
    ? ` · checked ${formatNumber(meta.checked)} files over ${formatBytes(meta.minSize)}${
        meta.partial ? ` (stopped early — the biggest candidates were checked first; ${formatNumber(meta.candidates - meta.checked)} left)` : ''
      }`
    : '';
  $('#dupes-summary').textContent = groups.length
    ? `${meta && meta.totalGroups > groups.length ? `Top ${groups.length} of ${formatNumber(meta.totalGroups)}` : groups.length} duplicate groups · about ${formatBytes(wasted)} reclaimable${note}`
    : `No duplicates found. 🎉${note}`;
  list.innerHTML = '';
  groups.forEach((g) => {
    const div = document.createElement('div');
    div.className = 'dupe-group';
    const head = document.createElement('div');
    head.className = 'dupe-group-head';
    head.innerHTML = `<span class="dupe-badge">${g.count} copies</span> <strong>${formatBytes(g.size)}</strong> each · <span style="color:var(--warn)">${formatBytes(g.wasted)} wasted</span>`;
    div.appendChild(head);
    g.files.forEach((f, idx) => {
      const row = document.createElement('div');
      row.className = 'dupe-file';
      // keep the first copy unchecked by default (the "original")
      row.innerHTML = `
        <input type="checkbox" data-path="${encodeURIComponent(f.path)}" ${idx === 0 ? '' : ''}>
        <span class="dupe-path" title="${f.path}">${f.path}</span>
        <button class="row-btn reveal" title="Reveal">◎</button>`;
      row.querySelector('.reveal').addEventListener('click', () => md.files.reveal(f.path));
      row.querySelector('input').addEventListener('change', updateDupeSelection);
      div.appendChild(row);
    });
    list.appendChild(div);
  });
  updateDupeSelection();
}

function updateDupeSelection() {
  const checked = $$('#dupes-list input:checked');
  $('#dupes-trash-selected').disabled = checked.length === 0;
  $('#dupes-trash-selected').textContent = checked.length ? `Trash ${checked.length} selected` : 'Trash selected';
}

async function trashSelectedDupes() {
  const checked = $$('#dupes-list input:checked');
  const paths = checked.map((c) => decodeURIComponent(c.dataset.path));
  if (!paths.length) return;
  const ok = await confirmModal({
    title: `Move ${paths.length} duplicates to Trash?`,
    body: `${paths.length} selected copies will be moved to your system Trash. Make sure you keep at least one copy of each file.`,
    confirmText: 'Move to Trash',
  });
  if (!ok) return;
  const results = await md.files.trashMany(paths);
  const okCount = results.filter((r) => r.ok).length;
  results.filter((r) => r.ok).forEach((r) => removeFromTree(r.path));
  // prune from duplicate groups
  state.duplicates = (state.duplicates || [])
    .map((g) => ({ ...g, files: g.files.filter((f) => !paths.includes(f.path)) }))
    .filter((g) => g.files.length > 1);
  renderDuplicates();
  renderCurrentFolder();
  renderLargest();
  updateTopStats();
  toast(`Moved ${okCount}/${paths.length} duplicates to Trash`, okCount ? 'success' : 'error');
}

// ------------------------------------------------------------
// AI assistant
// ------------------------------------------------------------
function providerLabel() {
  return state.settings && state.settings.aiProvider === 'chatgpt' ? 'ChatGPT' : 'Gemini';
}

/** Returns true if the selected AI provider is configured; otherwise guides the user. */
function ensureAiReady() {
  const s = state.settings;
  const ok = s.aiProvider === 'chatgpt' ? s.chatgptConnected : !!s.geminiApiKey;
  if (ok) return true;
  toast(
    s.aiProvider === 'chatgpt' ? 'Connect your ChatGPT account in Settings first' : 'Add your Gemini API key in Settings first',
    'error',
    4500
  );
  switchView('settings');
  return false;
}

// Streaming: main forwards deltas tagged with the request id; the live bubble
// for that request re-renders as text arrives.
const aiStreams = new Map(); // requestId -> { bubble, text, msg }
function bindAiStream() {
  md.ai.onDelta(({ requestId, delta }) => {
    const st = aiStreams.get(requestId);
    if (!st) return;
    if (st.typing) {
      st.typing.remove();
      st.typing = null;
      const { msg, bubble } = createMessage('assistant');
      st.msg = msg;
      st.bubble = bubble;
    }
    st.text += delta;
    st.bubble.innerHTML = renderMarkdown(st.text);
    const log = $('#chat-log');
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    if (nearBottom) log.scrollTop = log.scrollHeight;
  });
}

async function sendChat(text) {
  if (!text.trim() || state.chatBusy) return;
  if (!ensureAiReady()) return;
  const intro = $('.chat-intro');
  if (intro) intro.remove();

  appendMessage('user', text);
  state.chatHistory.push({ role: 'user', content: text });
  $('#chat-text').value = '';
  autoGrow($('#chat-text'));

  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const stream = { typing: appendTyping(), text: '', bubble: null, msg: null };
  aiStreams.set(requestId, stream);
  state.chatBusy = true;
  $('#chat-send').disabled = true;

  let res;
  try {
    res = await md.ai.ask(state.chatHistory.slice(-12), requestId);
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  aiStreams.delete(requestId);
  if (stream.typing) stream.typing.remove();
  state.chatBusy = false;
  $('#chat-send').disabled = false;
  $('#chat-text').focus();

  if (!res.ok) {
    if (stream.msg) stream.msg.remove();
    appendMessage('assistant', `⚠️ ${res.error}`, { error: true });
    // Drop the unanswered user turn so a retry doesn't send it twice.
    state.chatHistory.pop();
    return;
  }
  if (stream.bubble) stream.bubble.innerHTML = renderMarkdown(res.text);
  else appendMessage('assistant', res.text);
  state.chatHistory.push({ role: 'assistant', content: res.text });
}

function clearChat() {
  state.chatHistory = [];
  const log = $('#chat-log');
  log.querySelectorAll('.msg').forEach((m) => m.remove());
  if (!log.querySelector('.chat-intro')) log.appendChild(state.chatIntroEl);
  renderProviderBadge();
  $('#chat-text').focus();
}

function createMessage(role, { error = false } = {}) {
  const log = $('#chat-log');
  const msg = document.createElement('div');
  msg.className = `msg ${role}${error ? ' error' : ''}`;
  const avatar = role === 'assistant' ? '✦' : '🙂';
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  msg.innerHTML = `<div class="msg-avatar">${avatar}</div>`;
  msg.appendChild(bubble);
  if (role === 'assistant' && !error) {
    const copy = document.createElement('button');
    copy.className = 'msg-copy';
    copy.title = 'Copy reply';
    copy.textContent = '⧉';
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(bubble.innerText).then(() => toast('Copied', 'success', 1200));
    });
    msg.appendChild(copy);
  }
  log.appendChild(msg);
  log.scrollTop = log.scrollHeight;
  if (motion()) motion().pop(msg);
  return { msg, bubble };
}

function appendMessage(role, content, opts = {}) {
  const { bubble } = createMessage(role, opts);
  if (role === 'assistant') bubble.innerHTML = renderMarkdown(content);
  else bubble.textContent = content;
}

function appendTyping() {
  const log = $('#chat-log');
  const msg = document.createElement('div');
  msg.className = 'msg assistant typing';
  msg.innerHTML = `<div class="msg-avatar">✦</div><div class="msg-bubble"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>`;
  log.appendChild(msg);
  log.scrollTop = log.scrollHeight;
  return msg;
}

function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(160, el.scrollHeight) + 'px';
}

// ------------------------------------------------------------
// Settings
// ------------------------------------------------------------
function setProviderUI(provider) {
  state.pendingProvider = provider;
  $$('#ai-provider-seg button').forEach((b) => b.classList.toggle('active', b.dataset.provider === provider));
  const changed = state.shownProvider && state.shownProvider !== provider;
  state.shownProvider = provider;
  $$('.provider-panel').forEach((p) => (p.hidden = p.dataset.providerPanel !== provider));
  if (changed && motion()) motion().pop($(`[data-provider-panel="${provider}"]`));
}

function renderChatgptAccount() {
  const s = state.settings;
  const connected = !!s.chatgptConnected;
  $('#chatgpt-account').classList.toggle('connected', connected);
  $('#chatgpt-account-title').textContent = connected ? s.chatgptEmail || 'ChatGPT account connected' : 'Not connected';
  $('#chatgpt-account-sub').textContent = connected
    ? `Connected${s.chatgptPlan ? ` · ${s.chatgptPlan.charAt(0).toUpperCase()}${s.chatgptPlan.slice(1)} plan` : ''} · requests use your ChatGPT subscription`
    : 'Sign in with your ChatGPT Plus, Pro or Team account — no API key or extra billing.';
  $('#chatgpt-login').hidden = connected;
  $('#chatgpt-logout').hidden = !connected;
  $('#chatgpt-import').hidden = connected;
  renderProviderBadge();
}

function renderProviderBadge() {
  const badge = $('#assistant-provider');
  const name = $('#assistant-provider-name');
  if (!badge || !state.settings) return;
  const s = state.settings;
  const ready = s.aiProvider === 'chatgpt' ? s.chatgptConnected : !!s.geminiApiKey;
  badge.textContent = `${ready ? '●' : '○'} ${providerLabel()}${ready ? '' : ' — not set up'}`;
  badge.classList.toggle('ready', !!ready);
  if (name) name.textContent = providerLabel();
}

async function chatgptLogin() {
  const btn = $('#chatgpt-login');
  btn.disabled = true;
  btn.textContent = 'Waiting for browser…';
  $('#chatgpt-cancel').hidden = false;
  toast('Finish signing in to ChatGPT in your browser', 'info', 5000);
  const res = await md.chatgpt.login();
  btn.disabled = false;
  btn.textContent = 'Sign in with ChatGPT';
  $('#chatgpt-cancel').hidden = true;
  if (!res.ok) {
    if (!/cancel/i.test(res.error)) toast(res.error, 'error', 6000);
    return;
  }
  state.settings = res.settings;
  setProviderUI(state.settings.aiProvider);
  renderChatgptAccount();
  loadChatgptModels({ refresh: true });
  toast(`Connected to ChatGPT${res.email ? ` as ${res.email}` : ''}`, 'success');
}

async function chatgptImport() {
  const res = await md.chatgpt.importCodex();
  if (!res.ok) {
    toast(res.error, 'error', 5000);
    return;
  }
  state.settings = res.settings;
  setProviderUI('chatgpt');
  renderChatgptAccount();
  loadChatgptModels({ refresh: true });
  toast('Imported your Codex CLI ChatGPT login', 'success');
}

async function chatgptLogout() {
  const ok = await confirmModal({
    title: 'Disconnect ChatGPT?',
    body: 'Moondrive will forget its ChatGPT sign-in on this computer. You can reconnect any time.',
    confirmText: 'Disconnect',
  });
  if (!ok) return;
  const res = await md.chatgpt.logout();
  state.settings = res.settings;
  setProviderUI(state.settings.aiProvider);
  renderChatgptAccount();
  loadChatgptModels();
  toast('ChatGPT disconnected', 'info');
}

/** Fill the ChatGPT model picker with the models the account actually offers. */
async function loadChatgptModels({ refresh = false } = {}) {
  const select = $('#chatgpt-model');
  const btn = $('#chatgpt-models-refresh');
  if (!state.settings.chatgptConnected) {
    select.innerHTML = '<option value="">Connect ChatGPT to load models</option>';
    select.disabled = true;
    btn.disabled = true;
    $('#chatgpt-model-desc').textContent = '';
    return;
  }
  select.disabled = false;
  btn.disabled = true;
  btn.classList.add('spinning');
  if (!select.options.length || select.options[0].value === '') {
    select.innerHTML = '<option value="">Loading models…</option>';
  }
  const res = await md.chatgpt.models(refresh);
  btn.disabled = false;
  btn.classList.remove('spinning');
  state.chatgptModels = res.models || [];
  if (!res.ok && !state.chatgptModels.length) {
    select.innerHTML = '<option value="">Auto</option>';
    $('#chatgpt-model-desc').textContent = res.error || 'Could not load models.';
    return;
  }
  const saved = state.settings.chatgptModel || '';
  const top = state.chatgptModels[0];
  select.innerHTML =
    `<option value="">Auto — ${escapeHtml(top ? top.name : 'best available')}</option>` +
    state.chatgptModels.map((m) => `<option value="${escapeHtml(m.slug)}">${escapeHtml(m.name)}</option>`).join('');
  // A saved model the account no longer offers falls back to Auto.
  const stillOffered = state.chatgptModels.some((m) => m.slug === saved);
  select.value = stillOffered ? saved : '';
  describeChatgptModel();
  if (refresh) toast(`Loaded ${state.chatgptModels.length} ChatGPT models`, 'success', 1800);
  if (saved && !stillOffered) {
    toast(`“${saved}” isn't available on your plan — using Auto`, 'info', 4500);
    state.settings = await md.settings.set('chatgptModel', '');
  }
}

function describeChatgptModel() {
  const slug = $('#chatgpt-model').value;
  const models = state.chatgptModels || [];
  const m = slug ? models.find((x) => x.slug === slug) : models[0];
  $('#chatgpt-model-desc').textContent = m
    ? `${slug ? '' : 'Auto uses the top model for your plan. '}${m.description || ''}`.trim()
    : '';
}

function hydrateSettings() {
  const s = state.settings;
  setProviderUI(s.aiProvider === 'chatgpt' ? 'chatgpt' : 'gemini');
  renderChatgptAccount();
  loadChatgptModels();
  $('#fast-windows-scan').checked = s.fastWindowsScan !== false;
  $('#motion-pref').value = ['on', 'off'].includes(s.motionPreference) ? s.motionPreference : 'system';
  const sysReduce = motion() && motion().systemReduce;
  $('#motion-system-note').textContent = sysReduce
    ? '(your system has animation effects turned off)'
    : '(your system allows animation)';
  $('#fast-windows-row').hidden = md.system.platform !== 'win32';
  $('#gemini-key').value = s.geminiApiKey || '';
  // Coerce any previously-stored (now-removed) model to a valid option.
  const modelSelect = $('#gemini-model');
  const validModels = Array.from(modelSelect.options).map((o) => o.value);
  const model = validModels.includes(s.geminiModel) ? s.geminiModel : 'gemini-flash-latest';
  modelSelect.value = model;
  if (model !== s.geminiModel) md.settings.set('geminiModel', model).then((ns) => (state.settings = ns));
  $('#follow-symlinks').checked = !!s.followSymlinks;
  $('#skip-system-paths').checked = s.skipSystemPaths !== false;
  $('#same-device').checked = !!s.sameDeviceOnly;
  $('#dedup-hardlinks').checked = s.dedupHardlinks !== false;
  $('#use-workers').checked = !!s.useWorkers;
  $('#fast-rescan').checked = !!s.fastRescan;
  $('#watch-drive').checked = !!s.watchDrive;
  $('#scan-concurrency').value = s.scanConcurrency || 48;

  const spacing = s.graphSpacing || 1;
  $('#graph-spacing').value = spacing;
  $('#graph-spacing-val').textContent = `${Number(spacing).toFixed(1)}×`;
  if (graph) graph.setSpacing(spacing);
}

async function saveAiSettings() {
  await md.settings.set('aiProvider', state.pendingProvider || 'gemini');
  await md.settings.set('chatgptModel', $('#chatgpt-model').value); // '' = Auto
  await md.settings.set('geminiApiKey', $('#gemini-key').value.trim());
  state.settings = await md.settings.set('geminiModel', $('#gemini-model').value);
  renderProviderBadge();
  const flash = $('#ai-saved');
  flash.hidden = false;
  setTimeout(() => (flash.hidden = true), 2000);
  toast('AI settings saved', 'success');
}

// ------------------------------------------------------------
// App updates (winget)
// ------------------------------------------------------------
function unsupportedRow(table, icon, message) {
  const tbody = $(table).querySelector('tbody');
  tbody.innerHTML = `<tr><td colspan="6"><div class="unsupported-notice"><div class="un-ico">${icon}</div><p>${message}</p></div></td></tr>`;
}

let updatesChecking = false;

async function checkUpdates() {
  const btn = $('#check-updates');
  if (updatesChecking) {
    // The button reads "Cancel" while a check runs.
    btn.disabled = true;
    btn.textContent = 'Cancelling…';
    md.winget.cancelList();
    return;
  }
  updatesChecking = true;
  btn.textContent = 'Cancel';
  const started = Date.now();
  $('#updates-summary').textContent = 'Querying winget for available upgrades…';
  $('#updates-wait').hidden = true;
  // If winget is slow, say why: usually another winget install holds it.
  const slow = setInterval(() => updatesWaitNotice(started), 6000);
  try {
    const res = await md.winget.list();
    if (res && (res.cancelled || res.timeout)) {
      $('#updates-summary').textContent = res.timeout
        ? 'winget didn’t answer within 3 minutes. Another winget task may be running — try again when it finishes.'
        : 'Check cancelled.';
      if (!state.updates) state.updates = null;
    } else {
      state.updates = res;
      renderUpdates();
      animateRows('updates');
    }
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    clearInterval(slow);
    updatesChecking = false;
    $('#updates-wait').hidden = true;
    btn.disabled = false;
    btn.textContent = 'Check for updates';
  }
}

async function updatesWaitNotice(started) {
  if (!updatesChecking) return;
  const secs = Math.round((Date.now() - started) / 1000);
  const others = (await md.winget.others().catch(() => [])) || [];
  if (!updatesChecking) return;
  // Our own check shows up as "upgrade --include-unknown" without an --id.
  const blocking = others.filter((o) => o.id || o.verb === 'install' || o.verb === 'uninstall');
  const box = $('#updates-wait');
  box.hidden = false;
  box.innerHTML = blocking.length
    ? `<b>Waiting for winget (${secs}s).</b> winget runs one task at a time, and ${blocking.length === 1 ? 'another task is' : `${blocking.length} other tasks are`} running:
       <ul>${blocking
         .map((o) => `<li>${escapeHtml(o.verb)} <code>${escapeHtml(o.id || o.cmd.slice(0, 60))}</code>${o.started ? ` · started ${escapeHtml(new Date(o.started).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}` : ''}</li>`)
         .join('')}</ul>
       This check continues when ${blocking.length === 1 ? 'it finishes' : 'they finish'}, or press Cancel.`
    : `<b>Still checking (${secs}s).</b> winget can be slow while it refreshes its package list.`;
}

function renderUpdates() {
  const res = state.updates;
  const tbody = $('#updates-table').querySelector('tbody');
  tbody.innerHTML = '';

  if (!res || !res.supported) {
    $('#updates-summary').textContent = '';
    unsupportedRow('#updates-table', '⊘', (res && res.reason) || 'winget package updates are only available on Windows.');
    $('#updates-upgrade-all').disabled = true;
    $('#updates-upgrade-selected').disabled = true;
    return;
  }

  const items = res.items || [];
  $('#updates-summary').textContent = items.length
    ? `${items.length} update${items.length === 1 ? '' : 's'} available`
    : 'Everything is up to date. 🎉';
  $('#updates-upgrade-all').disabled = items.length === 0;

  items.forEach((it) => {
    const tr = document.createElement('tr');
    tr.dataset.id = it.id;
    tr.innerHTML = `
      <td class="cell-check"><input type="checkbox" data-id="${encodeURIComponent(it.id)}"></td>
      <td>
        <div class="file-name-cell">
          <div style="min-width:0">
            <div class="file-name">${escapeHtml(it.name)}</div>
            <div class="upd-id">${escapeHtml(it.id)}${it.source ? ' · ' + escapeHtml(it.source) : ''}</div>
          </div>
        </div>
      </td>
      <td class="upd-version">
        <span class="from">${escapeHtml(it.version)}</span>
        <span class="arrow">→</span>
        <span class="to">${escapeHtml(it.available)}</span>
      </td>
      <td class="upd-status"></td>`;
    tr.querySelector('input').addEventListener('change', updateUpdatesSelection);
    tbody.appendChild(tr);
  });
  updateUpdatesSelection();
}

function updateUpdatesSelection() {
  const checked = $$('#updates-table input:checked');
  $('#updates-upgrade-selected').disabled = checked.length === 0;
  $('#updates-upgrade-selected').textContent = checked.length ? `Upgrade ${checked.length} selected` : 'Upgrade selected';
}

const upg = { running: false, total: 0, finished: 0, current: null, statuses: new Map() };

async function runUpgrade(ids) {
  if (!ids.length || upg.running) return;
  // Run in the order shown in the table.
  const order = $$('#updates-table tr[data-id]').map((tr) => tr.dataset.id);
  ids = ids.slice().sort((x, y) => order.indexOf(x) - order.indexOf(y));
  const consoleEl = $('#updates-console');
  consoleEl.hidden = false;
  consoleEl.textContent = '';
  Object.assign(upg, { running: true, total: ids.length, finished: 0, current: null, statuses: new Map() });
  setUpgradeRunningUI(true);

  const res = await md.winget.upgrade(ids);
  upg.running = false;
  upg.current = null;
  setUpgradeRunningUI(false);

  if (!res.supported) {
    toast(res.reason || 'winget unavailable', 'error');
    return;
  }
  if (res.busy) {
    toast('Upgrades are already running.', 'error');
    return;
  }
  const count = (s) => res.results.filter((x) => x.status === s).length;
  const ok = count('done');
  const failed = count('failed');
  const skipped = count('skipped') + count('stopped');
  const parts = [`Updated ${ok} of ${res.results.length}`];
  if (failed) parts.push(`${failed} failed`);
  if (skipped) parts.push(`${skipped} skipped or stopped`);
  toast(parts.join(' · '), ok && !failed ? 'success' : failed ? 'error' : 'info');
  $('#updates-summary').textContent = parts.join(' · ');
  // Refresh the list after a short delay so completed items drop off.
  if (ok) setTimeout(checkUpdates, 2500);
}

function setUpgradeRunningUI(on) {
  const stop = $('#updates-stop-all');
  stop.hidden = !on;
  stop.disabled = false;
  stop.textContent = '■ Stop all';
  $('#updates-upgrade-all').hidden = on;
  $('#updates-upgrade-selected').hidden = on;
  $('#check-updates').disabled = on;
  $('#updates-table').classList.toggle('upgrading', on);
  $$('#updates-table input[type=checkbox]').forEach((c) => (c.disabled = on));
  if (!on) {
    $('#updates-upgrade-all').disabled = !(state.updates?.items || []).length;
    updateUpdatesSelection();
    $('#updates-progress').hidden = true;
  }
}

const UPG_PHASE = {
  starting: 'Starting…',
  downloading: 'Downloading',
  verifying: 'Verifying…',
  installing: 'Installing…',
  'waiting for admin': 'Waiting for admin prompt…',
  finishing: 'Finishing…',
};

function onUpgradeStatus(s) {
  const prev = upg.statuses.get(s.id);
  upg.statuses.set(s.id, s);
  const row = $(`#updates-table tr[data-id="${cssEscape(s.id)}"]`);
  if (row) {
    row.classList.remove('upd-queued', 'upd-running', 'upd-done', 'upd-failed', 'upd-skipped');
    row.classList.add('upd-' + (s.status === 'stopped' ? 'skipped' : s.status));
  }
  if (s.status === 'running') {
    upg.current = s.id;
    if (!prev || prev.status !== 'running') {
      if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      setUpdateStatus(s.id, `
        <div class="upd-live">
          <span class="upd-spin"></span>
          <div class="upd-live-main">
            <div class="upd-phase"></div>
            <div class="upd-bar"><span></span></div>
          </div>
          <button class="ghost-btn upd-stop" title="Stop this upgrade">Stop</button>
        </div>`);
      const btn = row && row.querySelector('.upd-stop');
      if (btn) btn.onclick = () => cancelUpgrade(s.id, btn);
    }
    if (row) {
      const label = UPG_PHASE[s.phase] || 'Working…';
      row.querySelector('.upd-phase').textContent = s.phase === 'downloading' && s.pct != null ? `${label} ${s.pct}%` : label;
      const bar = row.querySelector('.upd-bar');
      bar.classList.toggle('indeterminate', s.pct == null);
      bar.querySelector('span').style.width = s.pct == null ? '' : `${Math.max(3, s.pct)}%`;
    }
  } else if (s.status === 'queued') {
    setUpdateStatus(s.id, '<div class="upd-q"><span class="badge-queued">queued</span><button class="ghost-btn upd-skip" title="Don’t upgrade this one">Skip</button></div>');
    const btn = row && row.querySelector('.upd-skip');
    if (btn) btn.onclick = () => cancelUpgrade(s.id, btn);
  } else {
    upg.finished++;
    if (upg.current === s.id) upg.current = null;
    const html = {
      done: '<span class="badge-done">✓ updated</span>',
      failed: s.explain
        ? `<div class="upd-fail" title="${escapeHtml([s.explain.hex || (s.code != null ? 'exit ' + s.code : ''), s.explain.hint].filter(Boolean).join(' — '))}">
             <span class="badge-fail">✕ ${escapeHtml(s.explain.reason)}</span>
             ${s.explain.hint ? `<span class="upd-hint">${escapeHtml(s.explain.hint)}</span>` : ''}
           </div>`
        : `<span class="badge-fail">failed${s.code ? ' (' + s.code + ')' : ''}</span>`,
      skipped: '<span class="badge-skip">skipped</span>',
      stopped: '<span class="badge-skip">stopped</span>',
    }[s.status];
    setUpdateStatus(s.id, html || '');
    if (s.status === 'failed' && s.explain && s.explain.admin && row) {
      const box = row.querySelector('.upd-fail');
      if (box) {
        const b = document.createElement('button');
        b.className = 'ghost-btn upd-admin';
        b.textContent = '🛡 Retry as admin';
        b.onclick = () => retryUpgradeAsAdmin(s.id);
        box.appendChild(b);
      }
    }
  }
  renderUpgradeProgress();
}

function renderUpgradeProgress() {
  const box = $('#updates-progress');
  if (!upg.running) return;
  box.hidden = false;
  const cur = upg.current && upg.statuses.get(upg.current);
  const item = cur && (state.updates?.items || []).find((i) => i.id === upg.current);
  const name = item ? item.name : upg.current;
  const done = upg.finished;
  box.innerHTML = `
    <span class="upd-spin"></span>
    <div class="up-main">
      <div class="up-title">${cur ? `Updating <b>${escapeHtml(name)}</b> — ${escapeHtml((UPG_PHASE[cur.phase] || 'working').replace('…', '').toLowerCase())}` : 'Wrapping up…'}</div>
      <div class="up-sub">${done} of ${upg.total} finished</div>
    </div>
    <div class="up-bar"><span style="width:${(done / Math.max(1, upg.total)) * 100}%"></span></div>`;
}

async function cancelUpgrade(id, btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = btn.classList.contains('upd-stop') ? 'Stopping…' : 'Skipped';
  }
  await md.winget.cancel(id);
}

async function stopAllUpgrades() {
  const btn = $('#updates-stop-all');
  btn.disabled = true;
  btn.textContent = 'Stopping…';
  await md.winget.cancelAll();
}

function setUpdateStatus(id, html) {
  const row = $(`#updates-table tr[data-id="${cssEscape(id)}"]`);
  if (row) row.querySelector('.upd-status').innerHTML = html;
}

function bindWingetProgress() {
  md.winget.onProgress(({ id, line }) => {
    const consoleEl = $('#updates-console');
    consoleEl.hidden = false;
    const div = document.createElement('div');
    div.innerHTML = `<span class="con-id">${escapeHtml(shortId(id))}</span>  ${escapeHtml(line)}`;
    consoleEl.appendChild(div);
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });
}

function shortId(id) {
  return id.length > 24 ? id.slice(0, 23) + '…' : id;
}

async function upgradeSelectedUpdates() {
  const ids = $$('#updates-table input:checked').map((c) => decodeURIComponent(c.dataset.id));
  const ok = await confirmModal({
    title: `Upgrade ${ids.length} app${ids.length === 1 ? '' : 's'}?`,
    body: 'winget will download and install the selected upgrades silently. This may take a few minutes.',
    confirmText: 'Upgrade',
    danger: false,
  });
  if (ok) runUpgrade(ids);
}

async function upgradeAllUpdates() {
  const ids = (state.updates?.items || []).map((i) => i.id);
  const ok = await confirmModal({
    title: `Upgrade all ${ids.length} apps?`,
    body: 'winget will download and install every available upgrade silently. This may take a while.',
    confirmText: 'Upgrade all',
    danger: false,
  });
  if (ok) runUpgrade(ids);
}

// ------------------------------------------------------------
// Startup apps
// ------------------------------------------------------------
async function refreshStartup() {
  const btn = $('#refresh-startup');
  btn.disabled = true;
  btn.textContent = 'Loading…';
  $('#startup-summary').textContent = 'Reading startup entries…';
  try {
    const res = await md.startup.list();
    state.startup = res;
    renderStartup();
    animateRows('startup');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

function renderStartup() {
  const res = state.startup;
  const tbody = $('#startup-table').querySelector('tbody');
  tbody.innerHTML = '';

  if (!res || !res.supported) {
    $('#startup-summary').textContent = '';
    unsupportedRow('#startup-table', '⊘', (res && res.reason) || 'Startup-app management is only available on Windows.');
    return;
  }
  if (res.error) {
    $('#startup-summary').textContent = '';
    unsupportedRow('#startup-table', '⚠', res.error);
    return;
  }

  const items = res.items || [];
  const enabled = items.filter((i) => i.enabled).length;
  $('#startup-summary').textContent = items.length
    ? `${items.length} startup entries · ${enabled} enabled`
    : 'No startup entries found.';

  items.forEach((it, idx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <div class="file-name-cell">
          <div style="min-width:0">
            <div class="file-name">${escapeHtml(it.name || '(unnamed)')}</div>
            <div class="startup-cmd" title="${escapeHtml(it.command || '')}">${escapeHtml(it.command || '')}</div>
          </div>
        </div>
      </td>
      <td class="startup-loc">${escapeHtml(prettyLocation(it.location))}${it.user ? ' · ' + escapeHtml(it.user) : ''}</td>
      <td class="cell-actions"><div class="toggle ${it.enabled ? 'on' : ''}" role="switch" aria-checked="${it.enabled}"></div></td>`;
    const toggle = tr.querySelector('.toggle');
    toggle.addEventListener('click', () => toggleStartup(it, toggle));
    tbody.appendChild(tr);
  });
}

function prettyLocation(loc) {
  if (!loc) return '';
  if (/HKLM/i.test(loc)) return 'Machine · Registry';
  if (/HKU|HKCU/i.test(loc)) return 'User · Registry';
  if (/common/i.test(loc)) return 'Machine · Startup folder';
  if (/startup/i.test(loc)) return 'User · Startup folder';
  return loc;
}

async function toggleStartup(entry, toggleEl) {
  const enable = !entry.enabled;
  toggleEl.classList.add('busy');
  const res = await md.startup.set(entry, enable);
  toggleEl.classList.remove('busy');
  if (!res.supported) {
    toast(res.reason || 'Not supported', 'error');
    return;
  }
  if (!res.ok) {
    toast(res.error || 'Could not change this entry', 'error', 5000);
    return;
  }
  entry.enabled = enable;
  toggleEl.classList.toggle('on', enable);
  toggleEl.setAttribute('aria-checked', String(enable));
  const items = state.startup.items || [];
  const en = items.filter((i) => i.enabled).length;
  $('#startup-summary').textContent = `${items.length} startup entries · ${en} enabled`;
  toast(`${entry.name} ${enable ? 'enabled' : 'disabled'} at startup`, 'success');
}

// small helpers
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function cssEscape(s) {
  return String(s).replace(/["\\]/g, '\\$&');
}

// ------------------------------------------------------------
// Rename & move
// ------------------------------------------------------------
function sepOf(p) {
  return p.includes('\\') ? '\\' : '/';
}
function dirnameOf(p) {
  const s = sepOf(p);
  const idx = p.lastIndexOf(s);
  return idx <= 0 ? p : p.slice(0, idx);
}
function joinPath(dir, name) {
  const s = sepOf(dir);
  return dir.endsWith(s) ? dir + name : dir + s + name;
}

/** Rewrite this node's path (and all descendants) after a rename/move. */
function rewritePaths(node, oldPrefix, newPrefix) {
  if (node.path && node.path.startsWith(oldPrefix)) {
    node.path = newPrefix + node.path.slice(oldPrefix.length);
  }
  if (node.children) node.children.forEach((c) => rewritePaths(c, oldPrefix, newPrefix));
}

function findNodeByPath(root, target) {
  if (root.path === target) return root;
  if (root.children) {
    for (const c of root.children) {
      const found = findNodeByPath(c, target);
      if (found) return found;
    }
  }
  return null;
}

async function renameNode(data) {
  const newName = await promptModal({
    title: 'Rename',
    body: `Rename “${data.name}” to:`,
    value: data.name,
    confirmText: 'Rename',
  });
  if (!newName || newName === data.name) return;
  if (/[\\/]/.test(newName)) { toast('Name cannot contain slashes', 'error'); return; }
  const dir = dirnameOf(data.path);
  const dest = joinPath(dir, newName);
  try {
    await md.files.move(data.path, dest);
    const node = state.scan ? findNodeByPath(state.scan.root, data.path) : null;
    if (node) {
      node.name = newName;
      rewritePaths(node, data.path, dest);
    }
    toast(`Renamed to “${newName}”`, 'success');
    afterMutation();
  } catch (e) {
    toast(e.message || 'Rename failed', 'error', 5000);
  }
}

async function moveNode(data) {
  const res = await md.files.pickDestination();
  if (res.canceled) return;
  if (res.dir === dirnameOf(data.path)) { toast('Already in that folder', 'info'); return; }
  if (res.dir === data.path || res.dir.startsWith(data.path + sepOf(data.path))) {
    toast('Cannot move a folder into itself', 'error');
    return;
  }
  const dest = joinPath(res.dir, data.name);
  const ok = await confirmModal({
    title: 'Move item',
    body: `Move “${data.name}” to:\n${res.dir}\n\n(It must be inside a folder you've granted access to.)`,
    confirmText: 'Move',
    danger: false,
  });
  if (!ok) return;
  try {
    await md.files.move(data.path, dest);
    removeFromTree(data.path);
    toast(`Moved “${data.name}”. Rescan to see it in its new location.`, 'success', 4500);
    afterMutation();
  } catch (e) {
    toast(e.message || 'Move failed', 'error', 5000);
  }
}

function afterMutation() {
  renderCurrentFolder();
  renderLargest();
  updateTopStats();
}

// ------------------------------------------------------------
// Prompt modal
// ------------------------------------------------------------
function promptModal({ title, body, value = '', confirmText = 'Save' }) {
  return new Promise((resolve) => {
    const backdrop = $('#prompt-backdrop');
    $('#prompt-title').textContent = title;
    $('#prompt-body').textContent = body;
    const input = $('#prompt-input');
    input.value = value;
    $('#prompt-confirm').textContent = confirmText;
    backdrop.hidden = false;
    if (motion()) motion().modalIn(backdrop);
    setTimeout(() => { input.focus(); input.select(); }, 30);

    const cleanup = (result) => {
      backdrop.hidden = true;
      $('#prompt-confirm').removeEventListener('click', onOk);
      $('#prompt-cancel').removeEventListener('click', onCancel);
      input.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onOk = () => cleanup(input.value.trim());
    const onCancel = () => cleanup(null);
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
      else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    };
    $('#prompt-confirm').addEventListener('click', onOk);
    $('#prompt-cancel').addEventListener('click', onCancel);
    input.addEventListener('keydown', onKey);
  });
}

// ------------------------------------------------------------
// Scan history
// ------------------------------------------------------------
async function loadHistory() {
  state.history = await md.history.list();
  renderHistory();
  animateRows('history');
}

/**
 * Scan history grouped by folder: one card per folder/drive with its trend,
 * expanding into a timeline of scans. Each scan row can open a breakdown of
 * what changed since the scan before it (by file type and top-level folder).
 */
function renderHistory() {
  const entries = (state.history || []).slice().sort((a, b) => b.timestamp - a.timestamp);
  const list = $('#history-list');
  list.innerHTML = '';
  state.histOpen = state.histOpen || new Set();

  const groups = new Map();
  for (const e of entries) {
    const key = normPath(e.path);
    if (!groups.has(key)) groups.set(key, { key, path: e.path, scans: [] });
    groups.get(key).scans.push(e); // newest first
  }
  $('#history-summary').textContent = entries.length
    ? `${entries.length} scan${entries.length === 1 ? '' : 's'} of ${groups.size} folder${groups.size === 1 ? '' : 's'} · click a folder to see its timeline`
    : 'No scans recorded yet. Scan a folder to start tracking its size over time.';

  for (const g of groups.values()) {
    const latest = g.scans[0];
    const first = g.scans[g.scans.length - 1];
    const prev = g.scans[1] || null;
    const open = state.histOpen.has(g.key);
    const card = document.createElement('div');
    card.className = `history-group${open ? ' open' : ''}`;

    const sinceFirst = latest.totalSize - first.totalSize;
    const vsPrev = prev ? latest.totalSize - prev.totalSize : null;
    card.innerHTML = `
      <div class="hg-head" role="button" tabindex="0" aria-expanded="${open}">
        <span class="hg-chev">›</span>
        <div class="history-spark">${sparklineSVG(g.scans.slice().reverse().map((s) => s.totalSize))}</div>
        <div class="history-main">
          <div class="history-path" title="${escapeHtml(g.path)}">${escapeHtml(basename(g.path) || g.path)}
            <span class="hg-count">${g.scans.length} scan${g.scans.length === 1 ? '' : 's'}</span></div>
          <div class="history-sub">${escapeHtml(g.path)}</div>
          <div class="history-sub">Last scanned ${timeAgo(latest.timestamp)} · ${formatNumber(latest.files)} files · ${formatNumber(latest.dirs)} folders</div>
        </div>
        <div class="history-size">
          <div class="hs-big">${formatBytes(latest.totalSize)}</div>
          ${deltaHTML(vsPrev, 'since last scan')}
          ${g.scans.length > 2 ? `<div class="hg-total">${deltaText(sinceFirst)} since ${new Date(first.timestamp).toLocaleDateString()}</div>` : ''}
        </div>
        <div class="history-actions">
          ${savedScanFor(g.path) ? '<button class="ghost-btn hist-open" title="Open the saved results without rescanning">Open</button>' : ''}
          <button class="ghost-btn hist-rescan">Rescan</button>
        </div>
      </div>
      <div class="hg-body">${open ? timelineHTML(g) : ''}</div>`;

    const head = card.querySelector('.hg-head');
    const toggle = () => {
      const isOpen = card.classList.toggle('open');
      head.setAttribute('aria-expanded', isOpen);
      if (isOpen) {
        state.histOpen.add(g.key);
        card.querySelector('.hg-body').innerHTML = timelineHTML(g);
        if (motion()) motion().rows(card.querySelectorAll('.hg-row'), { max: 12 });
      } else state.histOpen.delete(g.key);
    };
    head.addEventListener('click', (e) => {
      if (!e.target.closest('button')) toggle();
    });
    head.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('button')) {
        e.preventDefault();
        toggle();
      }
    });
    card.querySelector('.hg-body').addEventListener('click', (e) => {
      const row = e.target.closest('.hg-row');
      if (row && row.dataset.diff === '1') row.classList.toggle('show-diff');
    });
    const openBtn = card.querySelector('.hist-open');
    if (openBtn) {
      openBtn.addEventListener('click', async () => {
        if (state.scanning) return toast('A scan is running — wait for it to finish', 'info');
        switchView('graph');
        await openSavedScan(g.path);
      });
    }
    card.querySelector('.hist-rescan').addEventListener('click', () => {
      if (!state.scanning) switchView('graph');
      startScan(g.path);
    });
    list.appendChild(card);
  }
}

function deltaText(d) {
  if (!d) return 'no change';
  return `${d > 0 ? '▲' : '▼'} ${formatBytes(Math.abs(d))}`;
}

function deltaHTML(d, label) {
  if (d === null || d === undefined) return '<div class="history-delta same">first scan</div>';
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'same';
  return `<div class="history-delta ${cls}" title="${label}">${deltaText(d)}</div>`;
}

function countDelta(d) {
  if (!d) return '';
  return ` <span class="hg-cd ${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${formatNumber(Math.abs(d))}</span>`;
}

/** The expanded timeline: one row per scan, newest first, each vs the one before. */
function timelineHTML(g) {
  const rows = g.scans.map((s, i) => {
    const prev = g.scans[i + 1] || null;
    const d = prev ? s.totalSize - prev.totalSize : null;
    const changes = prev ? scanChanges(prev, s) : null;
    const hasDiff = !!(changes && (changes.cats.length || changes.top.length));
    const when = new Date(s.timestamp);
    return `
      <div class="hg-row${hasDiff ? ' has-diff' : ''}" data-diff="${hasDiff ? 1 : 0}">
        <div class="hg-dot ${d > 0 ? 'up' : d < 0 ? 'down' : ''}"></div>
        <div class="hg-when">
          <div>${when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} · ${when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</div>
          <small>${timeAgo(s.timestamp)}${i === 0 ? ' · latest' : ''}</small>
        </div>
        <div class="hg-stat">${formatNumber(s.files)} files${prev ? countDelta(s.files - prev.files) : ''}</div>
        <div class="hg-stat">${formatNumber(s.dirs)} folders${prev ? countDelta(s.dirs - prev.dirs) : ''}</div>
        <div class="hg-size"><b>${formatBytes(s.totalSize)}</b>${deltaHTML(d, 'vs the scan before')}</div>
        <div class="hg-more">${hasDiff ? 'What changed ▾' : prev ? '' : 'first scan'}</div>
        ${hasDiff ? `<div class="hg-diff">${changesHTML(changes)}</div>` : ''}
      </div>`;
  });
  return `<div class="hg-timeline">${rows.join('')}</div>`;
}

/** Differences between two scans of the same folder. */
function scanChanges(a, b) {
  const MIN = 1024 * 1024; // ignore sub-MB noise
  const cats = [];
  const keys = new Set([...Object.keys(a.byCategory || {}), ...Object.keys(b.byCategory || {})]);
  for (const k of keys) {
    const sa = ((a.byCategory || {})[k] || {}).size || 0;
    const sb = ((b.byCategory || {})[k] || {}).size || 0;
    const ca = ((a.byCategory || {})[k] || {}).count || 0;
    const cb = ((b.byCategory || {})[k] || {}).count || 0;
    if (Math.abs(sb - sa) >= MIN || cb !== ca) cats.push({ name: k, d: sb - sa, dc: cb - ca });
  }
  cats.sort((x, y) => Math.abs(y.d) - Math.abs(x.d));

  const top = [];
  if (a.top && b.top) {
    const ma = new Map(a.top.map(([n, s]) => [n, s]));
    const mb = new Map(b.top.map(([n, s]) => [n, s]));
    // Only compare items present in both lists, or clearly new/removed large ones.
    const minA = a.top.length ? a.top[a.top.length - 1][1] : 0;
    const minB = b.top.length ? b.top[b.top.length - 1][1] : 0;
    for (const [n, sb] of mb) {
      if (ma.has(n)) {
        const d = sb - ma.get(n);
        if (Math.abs(d) >= MIN) top.push({ name: n, d });
      } else if (sb > minA) top.push({ name: n, d: sb, tag: 'new' });
    }
    for (const [n, sa] of ma) if (!mb.has(n) && sa > minB) top.push({ name: n, d: -sa, tag: 'gone' });
    top.sort((x, y) => Math.abs(y.d) - Math.abs(x.d));
  }
  return { cats: cats.slice(0, 8), top: top.slice(0, 8) };
}

function changesHTML(c) {
  const chip = (label, d, extra = '') =>
    `<span class="hg-chip ${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${label}<b>${d ? deltaText(d) : '±0'}</b>${extra}</span>`;
  const cats = c.cats
    .map((x) =>
      chip(
        `<i class="hg-cat" style="background:var(--c-${escapeHtml(x.name)}, var(--c-other))"></i>${escapeHtml(x.name)}`,
        x.d,
        x.dc ? `<small>${x.dc > 0 ? '+' : '−'}${formatNumber(Math.abs(x.dc))} files</small>` : ''
      )
    )
    .join('');
  const top = c.top
    .map((x) => chip(`${escapeHtml(x.name)}${x.tag ? ` <em>${x.tag}</em>` : ''}`, x.d))
    .join('');
  return `
    ${cats ? `<div class="hg-diff-row"><span class="hg-diff-label">By type</span>${cats}</div>` : ''}
    ${top ? `<div class="hg-diff-row"><span class="hg-diff-label">Top folders</span>${top}</div>` : ''}`;
}

/** Tiny inline SVG sparkline of totalSize over time. */
function sparklineSVG(values) {
  const w = 92;
  const h = 34;
  if (!values.length) return '';
  if (values.length === 1) {
    return `<svg width="${w}" height="${h}"><circle cx="${w / 2}" cy="${h / 2}" r="3.5" fill="#57a5ff"/></svg>`;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * (w - 6) + 3;
    const y = h - 4 - ((v - min) / range) * (h - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const last = pts[pts.length - 1].split(',');
  return `<svg width="${w}" height="${h}">
    <polyline fill="none" stroke="#3d7bff" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="2.6" fill="#57a5ff"/>
  </svg>`;
}

async function clearHistory() {
  const ok = await confirmModal({
    title: 'Clear scan history?',
    body: 'This removes all recorded scan history. It does not touch any files.',
    confirmText: 'Clear',
  });
  if (!ok) return;
  await md.history.clear();
  state.history = [];
  renderHistory();
  toast('Scan history cleared', 'info');
}

// ------------------------------------------------------------
// Uninstall apps (Windows)
// ------------------------------------------------------------
async function refreshApps() {
  const btn = $('#refresh-apps');
  btn.disabled = true;
  btn.textContent = 'Loading…';
  $('#apps-summary').textContent = 'Reading installed programs…';
  try {
    state.apps = await md.apps.list();
    renderApps();
    animateRows('apps');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

function renderApps() {
  const res = state.apps;
  const tbody = $('#apps-table').querySelector('tbody');
  tbody.innerHTML = '';

  if (!res || !res.supported) {
    $('#apps-summary').textContent = '';
    unsupportedRow('#apps-table', '⊘', (res && res.reason) || 'Uninstalling apps is only available on Windows.');
    return;
  }
  if (res.error) {
    $('#apps-summary').textContent = '';
    unsupportedRow('#apps-table', '⚠', res.error);
    return;
  }

  const filter = state.appsFilter.trim().toLowerCase();
  const all = (res.items || []).slice().sort((a, b) => (b.size || 0) - (a.size || 0));
  const items = filter
    ? all.filter((a) => a.name.toLowerCase().includes(filter) || (a.publisher || '').toLowerCase().includes(filter))
    : all;

  $('#apps-summary').textContent = filter
    ? `${items.length} of ${all.length} apps`
    : `${all.length} installed app${all.length === 1 ? '' : 's'}`;

  if (!items.length) {
    unsupportedRow('#apps-table', '🔍', 'No apps match your filter.');
    return;
  }

  items.forEach((app) => {
    const tr = document.createElement('tr');
    tr.dataset.id = app.id;
    tr.innerHTML = `
      <td>
        <div class="file-name-cell">
          <div class="app-icon">${escapeHtml(initials(app.name))}</div>
          <div style="min-width:0">
            <div class="file-name">${escapeHtml(app.name)}</div>
            <div class="app-pub">${escapeHtml(app.publisher || 'Unknown publisher')}${app.scope === 'user' ? ' · user' : ''}</div>
          </div>
        </div>
      </td>
      <td class="app-ver">${escapeHtml(app.version || '')}</td>
      <td><span class="size-text">${app.size ? formatBytes(app.size) : '—'}</span></td>
      <td class="cell-actions"><button class="uninstall-btn">Uninstall</button></td>`;
    tr.querySelector('.uninstall-btn').addEventListener('click', () => uninstallApp(app, tr));
    tbody.appendChild(tr);
  });
}

function initials(name) {
  const words = String(name).replace(/[^\w\s]/g, ' ').trim().split(/\s+/);
  return ((words[0]?.[0] || '') + (words[1]?.[0] || '')).toUpperCase() || '▦';
}

async function uninstallApp(app, tr) {
  const ok = await confirmModal({
    title: `Uninstall ${app.name}?`,
    body: `This runs ${app.name}'s uninstaller${app.publisher ? ` from ${app.publisher}` : ''}. Some uninstallers open their own window to finish. This cannot be undone from Moondrive.`,
    confirmText: 'Uninstall',
  });
  if (!ok) return;

  const btn = tr.querySelector('.uninstall-btn');
  btn.disabled = true;
  btn.textContent = 'Uninstalling…';
  const consoleEl = $('#apps-console');
  consoleEl.hidden = false;

  const res = await md.apps.uninstall(app.id);
  if (!res.supported) {
    toast(res.reason || 'Not supported', 'error');
    btn.disabled = false;
    btn.textContent = 'Uninstall';
    return;
  }
  if (res.ok) {
    toast(`Uninstalled ${app.name}${res.restart ? ' — restart Windows to finish' : ''}`, 'success');
    tr.style.opacity = '0.4';
    btn.textContent = 'Removed';
    // Drop it from the cached list and refresh shortly.
    if (state.apps) state.apps.items = state.apps.items.filter((a) => a.id !== app.id);
    setTimeout(refreshApps, 1500);
  } else {
    const why = res.declined
      ? 'Administrator permission was declined.'
      : res.code === 1603 || res.code === 1730
        ? 'Windows says it needs administrator rights.'
        : res.code === 1605
          ? 'Windows says it is no longer installed — refresh the list.'
          : res.error || 'The uninstaller reported an error.';
    toast(`Couldn’t uninstall ${app.name}${res.code && !res.declined ? ` (exit ${res.code})` : ''}. ${why}`, 'error', 6000);
    btn.disabled = false;
    btn.textContent = 'Uninstall';
  }
}

function bindAppsProgress() {
  md.apps.onProgress(({ line }) => {
    const consoleEl = $('#apps-console');
    consoleEl.hidden = false;
    const div = document.createElement('div');
    div.textContent = line;
    consoleEl.appendChild(div);
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });
}

// ------------------------------------------------------------
// Junk & cache
// ------------------------------------------------------------
async function findJunkFiles() {
  if (!state.scan) { toast('Run a scan first', 'info'); return; }
  const btn = $('#find-junk');
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  $('#junk-summary').textContent = 'Scanning for caches, temp files and build artifacts…';
  try {
    state.junk = await md.scan.junk();
    renderJunk();
    animateRows('junk');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Scan for junk';
  }
}

function renderJunk() {
  const res = state.junk;
  const list = $('#junk-list');
  list.innerHTML = '';
  const groups = res ? res.groups : [];
  $('#junk-summary').textContent = groups.length
    ? `${formatNumber(res.totalCount)} items · about ${formatBytes(res.totalSize)} reclaimable`
    : 'No obvious junk found. 🎉';

  groups.forEach((g) => {
    const div = document.createElement('div');
    div.className = 'junk-group';
    const head = document.createElement('div');
    head.className = 'junk-group-head';
    head.innerHTML = `<input type="checkbox" class="junk-group-check"> <span class="junk-badge">${g.count}</span> <strong>${escapeHtml(g.label)}</strong> · ${formatBytes(g.totalSize)}${g.truncated ? ' <span style="color:var(--text-faint)">(showing top 500)</span>' : ''}`;
    div.appendChild(head);
    g.items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'junk-file';
      row.innerHTML = `
        <input type="checkbox" data-path="${encodeURIComponent(it.path)}" data-size="${it.size}">
        <span class="jf-kind">${it.kind}</span>
        <span class="jf-path" title="${escapeHtml(it.path)}">${escapeHtml(it.path)}</span>
        <span class="jf-size">${formatBytes(it.size)}</span>
        <button class="row-btn reveal" title="Reveal">◎</button>`;
      row.querySelector('.reveal').addEventListener('click', () => md.files.reveal(it.path));
      row.querySelector('input').addEventListener('change', updateJunkSelection);
      div.appendChild(row);
    });
    head.querySelector('.junk-group-check').addEventListener('change', (e) => {
      div.querySelectorAll('.junk-file input').forEach((c) => (c.checked = e.target.checked));
      updateJunkSelection();
    });
    list.appendChild(div);
  });
  updateJunkSelection();
}

function updateJunkSelection() {
  const checked = $$('#junk-list .junk-file input:checked');
  const total = checked.reduce((s, c) => s + Number(c.dataset.size || 0), 0);
  const btn = $('#junk-trash-selected');
  btn.disabled = checked.length === 0;
  btn.textContent = checked.length ? `Trash ${checked.length} · ${formatBytes(total)}` : 'Trash selected';
}

async function trashSelectedJunk() {
  const checked = $$('#junk-list .junk-file input:checked');
  const paths = checked.map((c) => decodeURIComponent(c.dataset.path));
  if (!paths.length) return;
  const total = checked.reduce((s, c) => s + Number(c.dataset.size || 0), 0);
  const ok = await confirmModal({
    title: `Move ${paths.length} junk items to Trash?`,
    body: `This frees about ${formatBytes(total)}. Everything goes to your system Trash and can be restored. Review that nothing important is selected.`,
    confirmText: 'Move to Trash',
  });
  if (!ok) return;
  const results = await md.files.trashMany(paths);
  const okCount = results.filter((r) => r.ok).length;
  results.filter((r) => r.ok).forEach((r) => removeFromTree(r.path));
  // prune trashed items from the junk view
  const trashed = new Set(results.filter((r) => r.ok).map((r) => r.path));
  if (state.junk) {
    state.junk.groups = state.junk.groups
      .map((g) => {
        const items = g.items.filter((i) => !trashed.has(i.path));
        const removed = g.count - items.length;
        return { ...g, items, count: g.count - removed, totalSize: items.reduce((s, i) => s + i.size, 0) };
      })
      .filter((g) => g.items.length);
    state.junk.totalSize = state.junk.groups.reduce((s, g) => s + g.totalSize, 0);
    state.junk.totalCount = state.junk.groups.reduce((s, g) => s + g.count, 0);
  }
  renderJunk();
  afterMutation();
  toast(`Moved ${okCount}/${paths.length} junk items to Trash`, okCount ? 'success' : 'error');
}

// ------------------------------------------------------------
// AI auto-organize
// ------------------------------------------------------------

// ------------------------------------------------------------
// View switching
// ------------------------------------------------------------
// ---- Floating "Ask AI" pill + panel -----------------------------------------
const PILL_POS_KEY = 'moondrive-ai-pill-pos';
const PILL_HIDDEN_KEY = 'moondrive-ai-pill-hidden';

function pillPos() {
  try {
    const p = JSON.parse(localStorage.getItem(PILL_POS_KEY) || 'null');
    return p && typeof p.x === 'number' && typeof p.y === 'number' ? p : null;
  } catch (e) {
    return null;
  }
}

/** Place the pill at its saved spot (stored as viewport fractions), clamped on-screen. */
function placePill() {
  const pill = $('#ai-pill');
  const pos = pillPos();
  if (!pos) {
    pill.classList.remove('moved');
    pill.style.left = pill.style.top = pill.style.bottom = '';
    return;
  }
  const r = pill.getBoundingClientRect();
  const w = r.width || 240;
  const h = r.height || 42;
  const x = Math.min(Math.max(pos.x * innerWidth, w / 2 + 8), innerWidth - w / 2 - 8);
  const y = Math.min(Math.max(pos.y * innerHeight, h / 2 + 60), innerHeight - h / 2 - 8);
  pill.classList.add('moved');
  pill.style.left = `${x}px`;
  pill.style.top = `${y}px`;
  pill.style.bottom = 'auto';
}

function setPillVisible(show) {
  localStorage.setItem(PILL_HIDDEN_KEY, show ? '0' : '1');
  syncPill();
  const box = $('#show-ai-pill');
  if (box) box.checked = show;
}

function syncPill() {
  const hiddenByUser = localStorage.getItem(PILL_HIDDEN_KEY) === '1';
  // No pill while the panel is open or on the full assistant page.
  $('#ai-pill').hidden = hiddenByUser || !$('#ai-panel').hidden || onAssistantPage();
}

/** Open/close the floating assistant. Anchors the panel to the pill's position. */
function toggleAiPanel(force) {
  const panel = $('#ai-panel');
  const open = typeof force === 'boolean' ? force : panel.hidden;
  if (open === !panel.hidden) {
    if (open) $('#chat-text').focus();
    return;
  }
  if (open && onAssistantPage()) {
    $('#chat-text').focus(); // the full page already shows the chat
    return;
  }
  if (open) {
    mountChat('panel');
    const pill = $('#ai-pill');
    const r = pill.hidden ? null : pill.getBoundingClientRect();
    panel.hidden = false;
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const cx = r ? r.left + r.width / 2 : innerWidth / 2;
    const left = Math.min(Math.max(cx - pw / 2, 12), innerWidth - pw - 12);
    // Prefer opening upwards from the pill; drop below it if there's no room.
    let top = r ? r.bottom - ph : innerHeight - ph - 22;
    if (r && top < 64) top = Math.min(r.top, innerHeight - ph - 12);
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(64, top)}px`;
    renderProviderBadge();
    if (motion()) motion().pop(panel, { from: 'bottom' });
    setTimeout(() => $('#chat-text').focus(), 30);
  } else {
    panel.hidden = true;
  }
  syncPill();
}

function onAssistantPage() {
  const v = $('.view.active');
  return !!v && v.dataset.view === 'assistant';
}

/** Move the single chat element (log, input, history) to the page or the panel. */
function mountChat(where) {
  const chat = $('.chat');
  const target = where === 'page' ? $('#assistant-slot') : $('#ai-panel');
  if (chat.parentElement !== target) target.appendChild(chat);
  const log = $('#chat-log');
  requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));
}

function bindAiPill() {
  const pill = $('#ai-pill');
  let drag = null;
  pill.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('#ai-pill-hide')) return;
    const r = pill.getBoundingClientRect();
    drag = { sx: e.clientX, sy: e.clientY, dx: e.clientX - (r.left + r.width / 2), dy: e.clientY - (r.top + r.height / 2), moved: false };
    pill.setPointerCapture(e.pointerId);
  });
  pill.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
    drag.moved = true;
    pill.classList.add('dragging');
    localStorage.setItem(PILL_POS_KEY, JSON.stringify({ x: (e.clientX - drag.dx) / innerWidth, y: (e.clientY - drag.dy) / innerHeight }));
    placePill();
  });
  const end = () => {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    pill.classList.remove('dragging');
    if (!wasDrag) toggleAiPanel(true);
  };
  pill.addEventListener('pointerup', end);
  pill.addEventListener('pointercancel', () => {
    drag = null;
    pill.classList.remove('dragging');
  });
  pill.addEventListener('dblclick', () => {
    localStorage.removeItem(PILL_POS_KEY);
    placePill();
  });
  pill.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleAiPanel(true);
    }
  });
  $('#ai-pill-hide').addEventListener('click', (e) => {
    e.stopPropagation();
    setPillVisible(false);
    toast('Pill hidden — Ctrl+J still opens the assistant (show it again in Settings → Appearance)', 'info', 4200);
  });
  $('#ai-panel-close').addEventListener('click', () => toggleAiPanel(false));
  $('#ai-panel-expand').addEventListener('click', () => switchView('assistant'));
  $('#show-ai-pill').checked = localStorage.getItem(PILL_HIDDEN_KEY) !== '1';
  $('#show-ai-pill').addEventListener('change', (e) => setPillVisible(e.target.checked));
  window.addEventListener('resize', placePill);
  placePill();
  syncPill();
}

function switchView(view) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const prev = $('.view.active');
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === view));
  // The folder tree sits at the bottom of whichever right panel is showing.
  const treePanel = view === 'treemap' ? $('#treemap-details-panel') : view === 'graph' ? $('#details-panel') : null;
  if (treePanel && $('#folder-tree') && $('#folder-tree').parentElement !== treePanel) treePanel.appendChild($('#folder-tree'));
  if ((view === 'graph' || view === 'treemap') && typeof dockLegend === 'function') dockLegend(view);
  const next = $(`.view[data-view="${view}"]`);
  if (motion() && next && next !== prev) {
    motion().viewIn(next);
    animateRows(view);
  }
  if (view === 'assistant') {
    if (!$('#ai-panel').hidden) toggleAiPanel(false);
    mountChat('page');
    renderProviderBadge();
    setTimeout(() => $('#chat-text').focus(), 30);
  }
  if ($('#ai-pill')) syncPill();
  if (view === 'largest') renderLargest();
  if (view === 'duplicates' && !state.duplicates) $('#dupes-summary').textContent = 'Click “Find duplicates” to scan for repeated files.';
  if (view === 'junk' && !state.junk) $('#junk-summary').textContent = 'Click “Scan for junk” to find caches, temp files and build artifacts.';
  if (view === 'updates' && !state.updates) checkUpdates();
  if (view === 'startup' && !state.startup) refreshStartup();
  if (view === 'apps' && !state.apps) refreshApps();
  if (view === 'history') {
    loadHistory();
    renderAutoScans();
  }
  if (view === 'backups') renderBackups();
  if (view === 'organize') renderOrganizePage();
  if (view === 'changes') renderChanges();
  if (view === 'activity') renderActivity();
  if (view === 'settings') renderMcpCard();
  if (view === 'treemap' && treemap) {
    // The canvas has no size while hidden — measure and lay out now it's visible.
    requestAnimationFrame(() => {
      treemap._resize();
      if (currentFolder()) {
        treemap.setFolder(currentFolder());
        const hasChildren = (currentFolder().children || []).some((c) => c.size > 0);
        $('#treemap-empty').classList.toggle('hidden', hasChildren);
      }
    });
  }
}

// ------------------------------------------------------------
// Bind UI
// ------------------------------------------------------------
function bindUI() {
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  bindAiPill();

  $('#add-folder-btn').addEventListener('click', pickFolder);
  $('#add-root-btn').addEventListener('click', grantRoot);
  $('#settings-add-folder').addEventListener('click', pickFolder);
  $('#settings-add-root').addEventListener('click', grantRoot);
  $('#empty-add-folder').addEventListener('click', pickFolder);
  $('#empty-suggest').addEventListener('click', suggestAndScan);

  $('#rescan-btn').addEventListener('click', () => {
    if (state.scan) startScan(state.scan.root.path);
  });

  $('#scan-cancel').addEventListener('click', () => md.scan.cancel());
  $('#scan-status').addEventListener('click', (e) => {
    if (e.target.closest('#ss-cancel')) {
      md.scan.cancel(); // the next queued scan (if any) starts afterwards
      return;
    }
    const x = e.target.closest('.ss-q-x');
    if (x) {
      scanQueue.splice(Number(x.dataset.i), 1);
      renderScanQueue();
      return;
    }
    switchView('graph');
  });
  $('#saved-banner-rescan').addEventListener('click', () => {
    $('#saved-banner').hidden = true;
    if (state.scan) startScan(state.scan.root.path);
  });
  $('#saved-banner-dismiss').addEventListener('click', () => ($('#saved-banner').hidden = true));
  $('#scan-banner-cancel').addEventListener('click', () => md.scan.cancel());
  $('#drive-changed-rescan').addEventListener('click', () => {
    $('#drive-changed').hidden = true;
    if (state.scan) startScan(state.scan.root.path);
  });
  $('#drive-changed-dismiss').addEventListener('click', () => ($('#drive-changed').hidden = true));

  // graph controls
  $('#zoom-in').addEventListener('click', () => graph.zoomIn());
  $('#zoom-out').addEventListener('click', () => graph.zoomOut());
  $('#zoom-reset').addEventListener('click', () => graph.resetView());
  $('#graph-up').addEventListener('click', () => onNodeEnter({ _up: true }));

  // largest / dupes
  $('#largest-trash-selected').addEventListener('click', trashSelectedLargest);
  $('#find-dupes').addEventListener('click', findDuplicates);
  $('#folder-switch').addEventListener('click', (e) => openFolderMenu(e.currentTarget));
  document.addEventListener('click', (e) => {
    if (!$('#folder-menu').hidden && !e.target.closest('#folder-menu, #folder-switch, .tl-change')) closeFolderMenu();
  });
  window.addEventListener('resize', closeFolderMenu);
  $('#dupes-trash-selected').addEventListener('click', trashSelectedDupes);

  // updates (winget)
  $('#check-updates').addEventListener('click', checkUpdates);
  $('#updates-upgrade-selected').addEventListener('click', upgradeSelectedUpdates);
  $('#updates-upgrade-all').addEventListener('click', upgradeAllUpdates);
  $('#updates-stop-all').addEventListener('click', stopAllUpgrades);
  md.winget.onStatus(onUpgradeStatus);

  // startup apps
  $('#refresh-startup').addEventListener('click', refreshStartup);

  // uninstall apps
  $('#refresh-apps').addEventListener('click', refreshApps);
  $('#apps-filter').addEventListener('input', (e) => {
    state.appsFilter = e.target.value;
    if (state.apps) renderApps();
  });

  // treemap
  $('#treemap-up').addEventListener('click', () => onNodeEnter({ _up: true }));

  // history
  $('#history-clear').addEventListener('click', clearHistory);

  // junk
  $('#find-junk').addEventListener('click', findJunkFiles);
  $('#junk-trash-selected').addEventListener('click', trashSelectedJunk);

  // folder organizer + schedules/backups/MCP live in organize-ui.js / automation.js
  bindOrganizer();
  initAutomation();
  initNavigator();
  initPolish();
  initChanges();
  initActivity();
  $('#changes-rescan').addEventListener('click', () => {
    if (state.scan && !state.scanning) startScan(state.scan.root.path);
  });

  // chat
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat($('#chat-text').value);
  });
  $('#chat-text').addEventListener('input', (e) => autoGrow(e.target));
  $('#chat-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat($('#chat-text').value);
    }
  });
  $$('.chat-suggestions button').forEach((b) =>
    b.addEventListener('click', () => sendChat(b.dataset.prompt))
  );

  $('#chat-clear').addEventListener('click', clearChat);
  $('#assistant-provider').addEventListener('click', () => switchView('settings'));
  state.chatIntroEl = $('.chat-intro');

  // settings
  $('#save-ai').addEventListener('click', saveAiSettings);
  $$('#ai-provider-seg button').forEach((b) => b.addEventListener('click', () => setProviderUI(b.dataset.provider)));
  $('#chatgpt-login').addEventListener('click', chatgptLogin);
  $('#chatgpt-cancel').addEventListener('click', () => md.chatgpt.cancelLogin());
  $('#chatgpt-import').addEventListener('click', chatgptImport);
  $('#chatgpt-logout').addEventListener('click', chatgptLogout);
  $('#chatgpt-model').addEventListener('change', describeChatgptModel);
  $('#chatgpt-models-refresh').addEventListener('click', () => loadChatgptModels({ refresh: true }));
  $('#motion-pref').addEventListener('change', async (e) => {
    state.settings = await md.settings.set('motionPreference', e.target.value);
    if (motion()) {
      motion().setPreference(e.target.value);
      motion().viewIn($('.view.active'));
    }
    toast('Animation setting saved', 'info', 1600);
  });
  $('#fast-windows-scan').addEventListener('change', async (e) => {
    state.settings = await md.settings.set('fastWindowsScan', e.target.checked);
    toast('Scan setting saved', 'info', 1600);
  });
  $('#toggle-key').addEventListener('click', () => {
    const inp = $('#gemini-key');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  $('#follow-symlinks').addEventListener('change', async (e) => {
    state.settings = await md.settings.set('followSymlinks', e.target.checked);
    toast('Symlink preference saved', 'info');
  });

  // scan/performance toggles
  const scanToggle = (id, key) =>
    $(id).addEventListener('change', async (e) => {
      state.settings = await md.settings.set(key, e.target.checked);
      toast('Scan setting saved', 'info', 1600);
    });
  scanToggle('#skip-system-paths', 'skipSystemPaths');
  scanToggle('#same-device', 'sameDeviceOnly');
  scanToggle('#dedup-hardlinks', 'dedupHardlinks');
  scanToggle('#use-workers', 'useWorkers');
  scanToggle('#fast-rescan', 'fastRescan');
  scanToggle('#watch-drive', 'watchDrive');
  $('#scan-concurrency').addEventListener('change', async (e) => {
    const v = Math.max(4, Math.min(256, Number(e.target.value) || 48));
    e.target.value = v;
    state.settings = await md.settings.set('scanConcurrency', v);
    toast('Scan concurrency saved', 'info', 1600);
  });
  // Node-graph spacing: update live while dragging, persist on release.
  $('#graph-spacing').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('#graph-spacing-val').textContent = `${v.toFixed(1)}×`;
    if (graph) graph.setSpacing(v);
  });
  $('#graph-spacing').addEventListener('change', async (e) => {
    state.settings = await md.settings.set('graphSpacing', Number(e.target.value));
  });

  // keyboard shortcuts
  const views = ['graph', 'treemap', 'largest', 'history', 'duplicates', 'junk', 'assistant', 'updates', 'startup'];
  const openView = switchView;
  document.addEventListener('keydown', (e) => {
    const modalOpen = !$('#modal-backdrop').hidden || !$('#prompt-backdrop').hidden || !$('#organize-backdrop').hidden || !$('#job-backdrop').hidden;
    if (e.key === 'Escape') {
      if (!$('#folder-menu').hidden) {
        closeFolderMenu();
        return;
      }
      if (!$('#ai-panel').hidden && modalOpen === false) {
        toggleAiPanel(false);
        return;
      }
      if (!$('#modal-backdrop').hidden) $('#modal-cancel').click();
      else if (!$('#prompt-backdrop').hidden) $('#prompt-cancel').click();
      else if (!$('#organize-backdrop').hidden) closeOrganize();
      else if (!$('#job-backdrop').hidden) closeJobModal();
      else if (state.scanning) md.scan.cancel();
      return;
    }
    if (modalOpen) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      toggleAiPanel();
      return;
    }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      focusSearch();
      return;
    }
    if (mod && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      openView(views[Number(e.key) - 1]);
    } else if (mod && e.key === ',') {
      e.preventDefault();
      switchView('settings');
    } else if (mod && e.key.toLowerCase() === 'r') {
      e.preventDefault(); // never reload the window; rescan instead
      if (state.scan && !state.scanning) startScan(state.scan.root.path);
    } else if (
      (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) &&
      !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) &&
      state.navStack.length > 1
    ) {
      e.preventDefault();
      onNodeEnter({ _up: true });
    }
  });
}

async function suggestAndScan() {
  const suggestions = await md.sandbox.suggestFolders();
  if (!suggestions.length) {
    toast('No suggested folders available — grant one manually', 'info');
    return;
  }
  // Prefer Downloads (usually the most cluttered), else the first suggestion.
  const preferred = suggestions.find((s) => /downloads/i.test(s)) || suggestions[0];
  try {
    const res = await md.sandbox.grantSuggested(preferred);
    renderFolderLists();
    toast(`Scanning ${basename(res.folder)}…`, 'info');
    startScan(res.folder);
  } catch (e) {
    toast(e.message || 'Could not grant folder', 'error');
  }
}

// ------------------------------------------------------------
document.addEventListener('DOMContentLoaded', init);
