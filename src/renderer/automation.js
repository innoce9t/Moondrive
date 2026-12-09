'use strict';

/* ============================================================
   automation.js — scheduled scans, backups, MCP setup and the
   background/startup settings. Uses helpers from renderer.js.
   ============================================================ */

const auto = { scans: [], backups: [], progress: new Map(), snapshots: new Map(), open: new Set() };
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Quick exclude presets for the backup editor (each adds/removes its patterns).
const EXCLUDE_PRESETS = [
  { label: 'Videos', patterns: ['*.mp4', '*.mkv', '*.mov', '*.avi', '*.wmv', '*.webm', '*.m4v'] },
  { label: 'Disk images', patterns: ['*.iso', '*.img', '*.vhd', '*.vhdx', '*.vmdk'] },
  { label: 'Installers', patterns: ['*.exe', '*.msi', '*.msix', '*.appx'] },
  { label: 'Archives', patterns: ['*.zip', '*.rar', '*.7z', '*.tar', '*.gz'] },
  { label: 'Temp & logs', patterns: ['*.tmp', '*.temp', '*.log', '*.bak', '*.crdownload', '*.part'] },
  { label: 'Downloads folder', patterns: ['Downloads/'] },
  { label: 'Game files', patterns: ['SteamLibrary/', 'Steam/', 'Epic Games/', 'Riot Games/'] },
];

/** A friendly default name: "Documents", or "C drive" for a drive root. */
function backupNameFor(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  if (/^[a-z]:$/i.test(clean)) return `${clean[0].toUpperCase()} drive`;
  return basename(p) || 'Backup';
}

async function loadJobs() {
  const r = await md.schedules.list();
  auto.scans = r.scans;
  auto.backups = r.backups;
}

function nextRunText(ts) {
  if (!ts) return 'Not scheduled';
  const d = new Date(ts);
  const mins = Math.round((ts - Date.now()) / 60000);
  const rel = mins < 1 ? 'in a moment' : mins < 60 ? `in ${mins} min` : mins < 48 * 60 ? `in ${Math.round(mins / 60)} h` : `in ${Math.round(mins / 1440)} days`;
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} (${rel})`;
}

// ---- Scheduled scans (on the Scan history page) ------------------------------
async function renderAutoScans() {
  await loadJobs();
  const el = $('#auto-scans');
  if (!el) return;
  const rows = auto.scans
    .map(
      (s) => `
    <div class="auto-row" data-id="${s.id}">
      <span class="auto-dot ${s.schedule.enabled ? 'on' : ''}"></span>
      <div class="auto-main">
        <div class="auto-name">${escapeHtml(basename(s.path) || s.path)} <span class="auto-desc">${escapeHtml(s.description)}</span></div>
        <div class="auto-sub">${s.schedule.enabled ? `Next: ${nextRunText(s.nextRun)}` : 'Paused'}${s.lastRun ? ` · Last: ${timeAgo(s.lastRun)}${s.lastOk === false ? ` — ${escapeHtml(s.lastResult || 'failed')}` : ''}` : ''}</div>
      </div>
      <button class="ghost-btn auto-run" title="Scan now">Scan now</button>
      <button class="ghost-btn auto-edit">Edit</button>
    </div>`
    )
    .join('');
  el.innerHTML = `
    <div class="auto-head">
      <div><h3>Automatic scans</h3><p>Rescan folders on a schedule so history, saved results and the AI stay up to date.</p></div>
      <button class="primary-btn" id="auto-scan-new">＋ Schedule a scan</button>
    </div>
    ${rows || '<div class="auto-empty">No scheduled scans yet.</div>'}`;
  $('#auto-scan-new').onclick = () => openScanScheduleModal(null);
  el.querySelectorAll('.auto-row').forEach((row) => {
    const s = auto.scans.find((x) => x.id === row.dataset.id);
    row.querySelector('.auto-edit').onclick = () => openScanScheduleModal(s);
    row.querySelector('.auto-run').onclick = () => {
      md.schedules.runNow(`scan:${s.id}`);
      toast(`Scanning ${basename(s.path) || s.path}…`, 'info');
    };
  });
}

// ---- Shared schedule editor ---------------------------------------------------
function scheduleEditorHTML(sch = {}) {
  const s = { enabled: true, freq: 'daily', time: '02:00', days: [1], everyHours: 6, ...sch };
  return `
    <div class="sched">
      <label class="switch-row"><span>Run on a schedule</span><input type="checkbox" class="sch-enabled" ${s.enabled ? 'checked' : ''}></label>
      <div class="sch-body">
        <div class="segmented sch-freq" role="tablist">
          ${[['hours', 'Every few hours'], ['daily', 'Daily'], ['weekly', 'Weekly']]
            .map(([v, l]) => `<button type="button" data-freq="${v}" class="${s.freq === v ? 'active' : ''}">${l}</button>`)
            .join('')}
        </div>
        <div class="sch-row sch-hours">Every <input type="number" class="sch-every" min="1" max="168" value="${s.everyHours}"> hours</div>
        <div class="sch-row sch-days">${DAY_NAMES.map((d, i) => `<button type="button" class="sch-day ${(s.days || []).includes(i) ? 'on' : ''}" data-day="${i}">${d}</button>`).join('')}</div>
        <div class="sch-row sch-time">at <input type="time" class="sch-at" value="${s.time}"></div>
        <div class="sch-preview"></div>
      </div>
    </div>`;
}

function bindScheduleEditor(root) {
  let freq = root.querySelector('.sch-freq .active').dataset.freq;
  const sync = () => {
    const on = root.querySelector('.sch-enabled').checked;
    root.querySelector('.sch-body').classList.toggle('disabled', !on);
    root.querySelector('.sch-hours').hidden = freq !== 'hours';
    root.querySelector('.sch-days').hidden = freq !== 'weekly';
    root.querySelector('.sch-time').hidden = freq === 'hours';
    const sch = readSchedule(root);
    root.querySelector('.sch-preview').textContent = on ? `Next run: ${nextRunText(previewNext(sch))}` : 'Only runs when you start it.';
  };
  root.querySelectorAll('.sch-freq button').forEach((b) =>
    b.addEventListener('click', () => {
      freq = b.dataset.freq;
      root.querySelectorAll('.sch-freq button').forEach((x) => x.classList.toggle('active', x === b));
      sync();
    })
  );
  root.querySelectorAll('.sch-day').forEach((b) =>
    b.addEventListener('click', () => {
      b.classList.toggle('on');
      sync();
    })
  );
  root.querySelectorAll('input').forEach((i) => i.addEventListener('input', sync));
  root.querySelector('.sch-enabled').addEventListener('change', sync);
  sync();
}

function readSchedule(root) {
  return {
    enabled: root.querySelector('.sch-enabled').checked,
    freq: root.querySelector('.sch-freq .active').dataset.freq,
    everyHours: Number(root.querySelector('.sch-every').value) || 6,
    time: root.querySelector('.sch-at').value || '02:00',
    days: $$('.sch-day.on').filter((b) => root.contains(b)).map((b) => Number(b.dataset.day)),
  };
}

/** Same rule as the main-process scheduler, for the live preview. */
function previewNext(s) {
  const now = Date.now();
  if (s.freq === 'hours') return now + Math.max(1, s.everyHours) * 3600000;
  const [h, m] = (s.time || '02:00').split(':').map(Number);
  const days = s.days && s.days.length ? s.days : [1];
  for (let i = 0; i <= 8; i++) {
    const d = new Date(now + i * 86400000);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now) continue;
    if (s.freq === 'weekly' && !days.includes(d.getDay())) continue;
    return d.getTime();
  }
  return null;
}

function openJobModal(html) {
  const modal = $('#job-modal');
  modal.innerHTML = html;
  $('#job-backdrop').hidden = false;
  if (motion()) motion().modalIn($('#job-backdrop'));
  return modal;
}

function closeJobModal() {
  $('#job-backdrop').hidden = true;
}

async function openScanScheduleModal(item) {
  const folders = await md.sandbox.list();
  if (!folders.length) return toast('Grant access to a folder first (sidebar ＋)', 'info');
  const modal = openJobModal(`
    <h3>${item ? 'Edit scheduled scan' : 'Schedule a scan'}</h3>
    <label class="field"><span>Folder</span>
      <select class="job-folder">${folders
        .map((f) => `<option value="${escapeHtml(f)}" ${item && normPath(item.path) === normPath(f) ? 'selected' : ''}>${escapeHtml(f)}</option>`)
        .join('')}</select>
    </label>
    ${scheduleEditorHTML(item ? item.schedule : { enabled: true, freq: 'daily', time: '03:00' })}
    <div class="modal-actions">
      ${item ? '<button class="ghost-btn danger-ghost job-delete">Delete</button>' : ''}
      <span style="flex:1"></span>
      <button class="ghost-btn job-cancel">Cancel</button>
      <button class="primary-btn job-save">Save</button>
    </div>`);
  bindScheduleEditor(modal);
  modal.querySelector('.job-cancel').onclick = closeJobModal;
  modal.querySelector('.job-save').onclick = async () => {
    try {
      await md.schedules.saveScan({ id: item && item.id, path: modal.querySelector('.job-folder').value, schedule: readSchedule(modal) });
      closeJobModal();
      toast('Scan schedule saved', 'success');
      renderAutoScans();
    } catch (e) {
      toast(cleanErr(e), 'error', 5000);
    }
  };
  const del = modal.querySelector('.job-delete');
  if (del) {
    del.onclick = async () => {
      await md.schedules.deleteScan(item.id);
      closeJobModal();
      renderAutoScans();
    };
  }
}

/** Path of `child` relative to `parent` with forward slashes, '' if equal, null if outside. */
function relativeInside(child, parent) {
  const c = normPath(child);
  const p = normPath(parent).replace(/\\$/, '');
  if (c === p) return '';
  if (!c.startsWith(p + '\\')) return null;
  return child.replace(/\\/g, '/').replace(/\/+$/, '').slice(parent.replace(/[\\/]+$/, '').length + 1);
}

function cleanErr(e) {
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---- Backups page ----------------------------------------------------------------
async function renderBackups() {
  await loadJobs();
  const list = $('#backup-list');
  if (!list) return;
  if (!auto.backups.length) {
    list.innerHTML = `
      <div class="backup-empty">
        <div class="be-ico">⛁</div>
        <p>No backups yet. Pick a folder and a destination — ideally another drive — and Moondrive keeps dated copies on a schedule.</p>
        <button class="primary-btn" id="backup-empty-new">＋ Create your first backup</button>
      </div>`;
    $('#backup-empty-new').onclick = () => openBackupModal(null);
    return;
  }
  list.innerHTML = auto.backups.map((b) => backupCardHTML(b)).join('');
  list.querySelectorAll('.backup-card').forEach((card) => bindBackupCard(card));
  for (const id of auto.open) loadSnapshots(id);
}

function backupCardHTML(b) {
  const p = auto.progress.get(b.id);
  const running = b.running || (p && p.running);
  return `
    <div class="backup-card${auto.open.has(b.id) ? ' open' : ''}" data-id="${b.id}">
      <div class="bc-head">
        <span class="bc-ico">⛁</span>
        <div class="bc-main">
          <div class="bc-name">${escapeHtml(b.name)} <span class="auto-desc">${escapeHtml(b.description)}</span></div>
          <div class="bc-route"><span title="${escapeHtml(b.source)}">${escapeHtml(b.source)}</span> <b>→</b> <span title="${escapeHtml(b.dest)}">${escapeHtml(b.dest)}</span></div>
          <div class="bc-sub">${
            running
              ? `<span class="bc-running">Backing up… ${formatNumber((p && p.files) || 0)} files · ${formatBytes((p && p.bytesCopied) || 0)} copied</span>`
              : `${b.lastRun ? `Last: ${timeAgo(b.lastRun)} — ${escapeHtml(b.lastResult || '')}` : 'Never run'}${b.schedule.enabled ? ` · Next: ${nextRunText(b.nextRun)}` : ''}`
          } · keeps ${b.keep}${b.skipCaches ? ' · skips caches' : ''}${(b.exclude || []).length ? ` · ${b.exclude.length} exclude rule${b.exclude.length === 1 ? '' : 's'}` : ''}${b.maxFileMB ? ` · files ≤ ${b.maxFileMB} MB` : ''}</div>
        </div>
        ${running ? '<button class="ghost-btn bc-cancel">Stop</button>' : '<button class="primary-btn bc-run">Back up now</button>'}
        <button class="ghost-btn bc-edit">Edit</button>
        <button class="ghost-btn bc-toggle" title="Show backups">${auto.open.has(b.id) ? 'Hide' : 'History'}</button>
      </div>
      ${running ? '<div class="bc-bar"><span></span></div>' : ''}
      <div class="bc-snaps" ${auto.open.has(b.id) ? '' : 'hidden'}></div>
    </div>`;
}

function bindBackupCard(card) {
  const id = card.dataset.id;
  const b = auto.backups.find((x) => x.id === id);
  const run = card.querySelector('.bc-run');
  if (run) {
    run.onclick = () => {
      md.backups.run(id);
      auto.progress.set(id, { running: true, files: 0, bytesCopied: 0 });
      renderBackups();
    };
  }
  const cancel = card.querySelector('.bc-cancel');
  if (cancel) cancel.onclick = () => md.backups.cancel(id);
  card.querySelector('.bc-edit').onclick = () => openBackupModal(b);
  card.querySelector('.bc-toggle').onclick = () => {
    if (auto.open.has(id)) auto.open.delete(id);
    else auto.open.add(id);
    renderBackups();
  };
}

async function loadSnapshots(id) {
  const card = document.querySelector(`.backup-card[data-id="${id}"] .bc-snaps`);
  if (!card) return;
  card.innerHTML = '<div class="bc-snap muted">Loading…</div>';
  const snaps = await md.backups.snapshots(id);
  if (!snaps.length) {
    card.innerHTML = '<div class="bc-snap muted">No completed backups yet.</div>';
    return;
  }
  card.innerHTML = snaps
    .map(
      (s, i) => `
    <div class="bc-snap">
      <span class="auto-dot on"></span>
      <div class="bs-when"><b>${new Date(s.finishedAt).toLocaleString()}</b>${i === 0 ? ' <span class="op-new">latest</span>' : ''}<small>${timeAgo(s.finishedAt)}</small></div>
      <div class="bs-stat">${formatNumber(s.files)} files · ${formatBytes(s.totalBytes)}</div>
      <div class="bs-stat">${formatNumber(s.copied)} changed (${formatBytes(s.bytesCopied)}) · ${formatNumber(s.linked)} unchanged${s.excluded ? ` · ${formatNumber(s.excluded)} excluded` : ''}${s.errors ? ` · <span class="warn">${s.errors} couldn’t be read</span>` : ''}</div>
      <button class="ghost-btn bs-open" data-name="${s.name}">Open</button>
    </div>`
    )
    .join('');
  card.querySelectorAll('.bs-open').forEach((btn) => (btn.onclick = () => md.backups.openSnapshot(id, btn.dataset.name)));
}

async function openBackupModal(b) {
  const folders = await md.sandbox.list();
  if (!folders.length) return toast('Grant access to a folder first (sidebar ＋)', 'info');
  let dest = b ? b.dest : '';
  const modal = openJobModal(`
    <h3>${b ? 'Edit backup' : 'New backup'}</h3>
    <label class="field"><span>Name</span><input class="bk-name" type="text" value="${escapeHtml(b ? b.name : '')}" placeholder="e.g. Documents"></label>
    <label class="field"><span>Back up this folder</span>
      <select class="bk-source">${folders
        .map((f) => `<option value="${escapeHtml(f)}" ${b && normPath(b.source) === normPath(f) ? 'selected' : ''}>${escapeHtml(f)}</option>`)
        .join('')}</select>
    </label>
    <label class="field"><span>Store backups in <small>(another drive is safest)</small></span>
      <div class="key-row"><input class="bk-dest" type="text" readonly placeholder="Choose a folder…" value="${escapeHtml(dest)}"><button type="button" class="ghost-btn bk-pick">Choose…</button></div>
    </label>
    <div class="bk-grid">
      <label class="field"><span>Keep the last</span><div class="key-row"><input class="bk-keep" type="number" min="1" max="365" value="${b ? b.keep : 10}"><span class="bk-unit">backups</span></div></label>
      <label class="switch-row"><span>Skip caches <small>(node_modules, build output…)</small></span><input type="checkbox" class="bk-skip" ${!b || b.skipCaches ? 'checked' : ''}></label>
    </div>
    <details class="bk-exclude-box" ${b && ((b.exclude || []).length || b.maxFileMB) ? 'open' : ''}>
      <summary>Exclude files &amp; folders <span class="bk-ex-count"></span></summary>
      <div class="bk-presets">${EXCLUDE_PRESETS.map((p, i) => `<button type="button" class="bk-preset" data-i="${i}" title="${escapeHtml(p.patterns.join(' '))}">${escapeHtml(p.label)}</button>`).join('')}</div>
      <textarea class="bk-exclude" rows="4" spellcheck="false" placeholder="One rule per line, e.g.\n*.iso            (files by type)\nnode_modules     (any folder with this name)\nVideos/Old       (a path inside the backed-up folder)">${escapeHtml((b && b.exclude ? b.exclude : []).join('\n'))}</textarea>
      <div class="bk-ex-row">
        <button type="button" class="ghost-btn bk-ex-folder">＋ Exclude a folder…</button>
        <label class="bk-ex-size">Skip files larger than <input type="number" class="bk-maxmb" min="0" step="100" value="${b && b.maxFileMB ? b.maxFileMB : ''}" placeholder="no limit"> MB</label>
      </div>
      <label class="switch-row"><span>Skip Windows &amp; program files <small>(Windows, Program Files, AppData, page file — recommended for whole drives)</small></span><input type="checkbox" class="bk-sys" ${!b || b.skipSystem !== false ? 'checked' : ''}></label>
    </details>
    ${scheduleEditorHTML(b ? b.schedule : { enabled: true, freq: 'daily', time: '01:00' })}
    <div class="modal-actions">
      ${b ? '<button class="ghost-btn danger-ghost bk-delete" title="Removes this backup job. Existing backup folders stay on disk.">Delete job</button>' : ''}
      <span style="flex:1"></span>
      <button class="ghost-btn job-cancel">Cancel</button>
      <button class="primary-btn bk-save">${b ? 'Save' : 'Create backup'}</button>
    </div>`);
  bindScheduleEditor(modal);
  const nameInput = modal.querySelector('.bk-name');
  const sourceSel = modal.querySelector('.bk-source');
  const autoName = () => {
    if (!nameInput.dataset.touched) nameInput.value = backupNameFor(sourceSel.value);
  };
  nameInput.addEventListener('input', () => (nameInput.dataset.touched = '1'));
  sourceSel.addEventListener('change', autoName);
  if (!b) autoName();
  const exArea = modal.querySelector('.bk-exclude');
  const exLines = () => exArea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const syncPresets = () => {
    const have = new Set(exLines().map((l) => l.toLowerCase()));
    modal.querySelectorAll('.bk-preset').forEach((btn) => {
      const p = EXCLUDE_PRESETS[Number(btn.dataset.i)];
      btn.classList.toggle('on', p.patterns.every((x) => have.has(x.toLowerCase())));
    });
    const n = exLines().length + (Number(modal.querySelector('.bk-maxmb').value) > 0 ? 1 : 0);
    modal.querySelector('.bk-ex-count').textContent = n ? `· ${n} rule${n === 1 ? '' : 's'}` : '';
  };
  modal.querySelectorAll('.bk-preset').forEach((btn) =>
    btn.addEventListener('click', () => {
      const p = EXCLUDE_PRESETS[Number(btn.dataset.i)];
      const lines = exLines();
      const lower = new Set(p.patterns.map((x) => x.toLowerCase()));
      exArea.value = (btn.classList.contains('on')
        ? lines.filter((l) => !lower.has(l.toLowerCase()))
        : [...lines, ...p.patterns.filter((x) => !lines.some((l) => l.toLowerCase() === x.toLowerCase()))]
      ).join('\n');
      syncPresets();
    })
  );
  exArea.addEventListener('input', syncPresets);
  modal.querySelector('.bk-maxmb').addEventListener('input', syncPresets);
  modal.querySelector('.bk-ex-folder').onclick = async () => {
    const src = sourceSel.value;
    const r = await md.backups.pickExclude(src);
    if (r.canceled) return;
    const rel = relativeInside(r.dir, src);
    if (rel === null) return toast('Pick a folder inside the one being backed up', 'info');
    if (!rel) return toast('That’s the whole backup folder', 'info');
    exArea.value = [...exLines(), `${rel}/`].join('\n');
    syncPresets();
  };
  syncPresets();
  modal.querySelector('.bk-pick').onclick = async () => {
    const r = await md.backups.pickDest();
    if (!r.canceled) {
      dest = r.dir;
      modal.querySelector('.bk-dest').value = dest;
    }
  };
  modal.querySelector('.job-cancel').onclick = closeJobModal;
  modal.querySelector('.bk-save').onclick = async () => {
    try {
      await md.backups.save({
        id: b && b.id,
        name: nameInput.value.trim() || basename(sourceSel.value),
        source: sourceSel.value,
        dest,
        keep: Number(modal.querySelector('.bk-keep').value) || 10,
        skipCaches: modal.querySelector('.bk-skip').checked,
        skipSystem: modal.querySelector('.bk-sys').checked,
        exclude: exLines(),
        maxFileMB: Number(modal.querySelector('.bk-maxmb').value) || 0,
        schedule: readSchedule(modal),
      });
      closeJobModal();
      toast(b ? 'Backup updated' : 'Backup created — run it now or let the schedule start it', 'success', 4000);
      renderBackups();
    } catch (e) {
      toast(cleanErr(e), 'error', 5000);
    }
  };
  const del = modal.querySelector('.bk-delete');
  if (del) {
    del.onclick = async () => {
      const ok = await confirmModal({
        title: 'Delete this backup job?',
        body: `“${b.name}” will stop running. Backups already made stay in:\n${b.dest}`,
        confirmText: 'Delete job',
      });
      if (!ok) return;
      await md.backups.remove(b.id);
      closeJobModal();
      renderBackups();
    };
  }
}

// ---- MCP card ----------------------------------------------------------------------
async function renderMcpCard() {
  const info = await md.mcp.info();
  auto.mcp = info;
  $('#mcp-status').innerHTML = info.claudeConfigured
    ? '<span class="mcp-ok">● Added to Claude Desktop</span> — restart Claude Desktop to pick up changes.'
    : info.claudeInstalled
    ? 'Claude Desktop found. Add Moondrive with one click, or copy the config for another app.'
    : 'Copy the config into any MCP app (Claude Desktop, Codex, Cursor…).';
  $('#mcp-add-claude').textContent = info.claudeConfigured ? 'Update in Claude Desktop' : 'Add to Claude Desktop';
  $('#mcp-snippet').textContent = info.json;
  if (!info.packaged) $('#mcp-status').innerHTML += ' <small>(development build — paths point at this checkout)</small>';
}

// ---- Wiring ----------------------------------------------------------------------
function initAutomation() {
  $('#backup-new').addEventListener('click', () => openBackupModal(null));
  $('#job-backdrop').addEventListener('mousedown', (e) => {
    if (e.target === $('#job-backdrop')) closeJobModal();
  });

  // Background & startup
  $('#keep-in-tray').checked = state.settings.keepInTray !== false;
  $('#start-with-windows').checked = !!state.settings.startWithWindows;
  $('#keep-in-tray').addEventListener('change', async (e) => {
    state.settings = await md.settings.set('keepInTray', e.target.checked);
    toast(e.target.checked ? 'Closing the window keeps Moondrive running in the tray' : 'Closing the window quits Moondrive (schedules won’t run)', 'info', 3600);
  });
  $('#start-with-windows').addEventListener('change', async (e) => {
    try {
      state.settings = await md.settings.set('startWithWindows', e.target.checked);
    } catch (err) {
      e.target.checked = !e.target.checked;
      toast(cleanErr(err), 'error', 4500);
    }
  });

  // MCP
  $('#mcp-copy-json').addEventListener('click', async () => {
    await md.mcp.copy(auto.mcp ? auto.mcp.json : '');
    toast('MCP config copied', 'success');
  });
  $('#mcp-copy-toml').addEventListener('click', async () => {
    await md.mcp.copy(auto.mcp ? auto.mcp.toml : '');
    toast('Codex config copied — paste it into ~/.codex/config.toml', 'success', 4000);
  });
  $('#mcp-add-claude').addEventListener('click', async () => {
    const ok = await confirmModal({
      title: 'Add Moondrive to Claude Desktop?',
      body: `This adds a “moondrive” entry to Claude Desktop’s MCP config (your current file is backed up first):\n${(auto.mcp && auto.mcp.claudePath) || ''}`,
      confirmText: 'Add',
      danger: false,
    });
    if (!ok) return;
    const r = await md.mcp.addToClaude();
    if (!r.ok) return toast(r.error || 'Couldn’t update Claude’s config', 'error', 5000);
    toast('Added — restart Claude Desktop to use Moondrive there', 'success', 4500);
    renderMcpCard();
  });

  // Live updates from the main process
  md.schedules.onChanged(() => {
    const v = $('.view.active') && $('.view.active').dataset.view;
    if (v === 'history') renderAutoScans();
    if (v === 'backups') renderBackups();
  });
  md.schedules.onScan(({ path }) => {
    toast(`Scheduled scan of ${basename(path) || path} started`, 'info', 3500);
    startScan(path); // queues behind any running scan
  });
  md.backups.onProgress((p) => {
    auto.progress.set(p.id, p);
    if (!p.running && p.result) {
      const r = p.result;
      if (r.ok) toast(`Backup finished: ${r.summary}`, 'success', 5000);
      else if (!r.cancelled) toast(`Backup failed: ${r.error}`, 'error', 6000);
      else toast('Backup stopped', 'info');
    }
    if ($('.view.active') && $('.view.active').dataset.view === 'backups') {
      const card = document.querySelector(`.backup-card[data-id="${p.id}"]`);
      if (card && p.running && card.querySelector('.bc-running')) {
        card.querySelector('.bc-running').textContent = `Backing up… ${formatNumber(p.files || 0)} files · ${formatBytes(p.bytesCopied || 0)} copied`;
      } else renderBackups();
    }
  });
}
