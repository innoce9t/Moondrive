'use strict';

/* ============================================================
   activity-ui.js — the Activity log page: every change Moondrive
   made (files, organize, app updates/uninstalls, backups, scans,
   access, settings), newest first, with filters, search and the
   full console output of anything that failed.
   ============================================================ */

const act = { kind: '', failedOnly: false, q: '', items: [], open: new Set(), seq: 0 };

const ACT_KINDS = [
  ['', 'All'],
  ['apps', 'Apps'],
  ['files', 'Files'],
  ['organize', 'Organize'],
  ['backup', 'Backups'],
  ['scan', 'Scans'],
  ['schedule', 'Schedules'],
  ['access', 'Access'],
  ['settings', 'Settings'],
];
const ACT_ICON = { apps: '⭳', files: '🗂', organize: '✨', backup: '⛁', scan: '◎', schedule: '⏱', access: '🔑', settings: '⚙' };

async function renderActivity() {
  const body = $('#activity-body');
  if (!body) return;
  const seq = ++act.seq;
  const items = await md.activity.list({ limit: 1000, kind: act.kind, ok: act.failedOnly ? false : null, q: act.q });
  if (seq !== act.seq) return;
  act.items = items;
  if (!items.length) {
    body.innerHTML = `<div class="chg-empty"><div class="chg-empty-ico">☰</div><p>${
      act.q || act.kind || act.failedOnly ? 'Nothing matches these filters.' : 'Nothing logged yet. Everything Moondrive changes — deletions, moves, organize, app updates, uninstalls, backups — will be listed here.'
    }</p></div>`;
    return;
  }
  let lastDay = '';
  const html = [];
  items.forEach((e, i) => {
    const d = new Date(e.t);
    const day = d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    if (day !== lastDay) {
      html.push(`<div class="act-day">${escapeHtml(day)}</div>`);
      lastDay = day;
    }
    const open = act.open.has(e.id);
    const hasDetail = (e.detail && e.detail.length) || (e.summary && e.summary.length > 90);
    html.push(`
      <div class="act-row${e.ok ? '' : ' failed'}${open ? ' open' : ''}${hasDetail ? ' expandable' : ''}" data-i="${i}">
        <span class="act-time">${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
        <span class="act-ico" title="${escapeHtml(e.kind)}">${ACT_ICON[e.kind] || '•'}</span>
        <div class="act-main">
          <div class="act-line"><span class="act-action">${escapeHtml(e.action)}</span>${e.target ? ` <span class="act-target">${escapeHtml(e.target)}</span>` : ''}</div>
          ${e.summary ? `<div class="act-summary">${escapeHtml(e.summary)}</div>` : ''}
        </div>
        <span class="act-status ${e.ok ? 'ok' : 'bad'}">${e.ok ? '✓' : '✕ failed'}</span>
        ${hasDetail ? `<span class="act-caret">${open ? '▾' : '▸'}</span>` : '<span class="act-caret"></span>'}
      </div>
      ${
        open && hasDetail
          ? `<div class="act-detail"><button class="ghost-btn act-copy">Copy</button><pre>${escapeHtml(
              [e.summary, ...(e.detail || [])].filter(Boolean).join('\n')
            )}</pre></div>`
          : ''
      }`);
  });
  body.innerHTML = html.join('');
  body.querySelectorAll('.act-row.expandable').forEach((row) =>
    row.addEventListener('click', () => {
      const e = act.items[Number(row.dataset.i)];
      if (act.open.has(e.id)) act.open.delete(e.id);
      else act.open.add(e.id);
      renderActivity();
    })
  );
  body.querySelectorAll('.act-copy').forEach((btn) =>
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const pre = btn.parentElement.querySelector('pre');
      navigator.clipboard.writeText(pre.textContent).then(() => toast('Copied', 'success'));
    })
  );
}

function initActivity() {
  const chips = $('#activity-kinds');
  chips.innerHTML = ACT_KINDS.map(([k, l]) => `<button data-kind="${k}" class="${k === act.kind ? 'active' : ''}">${l}</button>`).join('');
  chips.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      act.kind = b.dataset.kind;
      chips.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      renderActivity();
    })
  );
  $('#activity-failed').addEventListener('change', (e) => {
    act.failedOnly = e.target.checked;
    renderActivity();
  });
  let t;
  $('#activity-search').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => {
      act.q = e.target.value.trim();
      renderActivity();
    }, 150);
  });
  $('#activity-open-file').addEventListener('click', () => md.activity.openFile());
  $('#activity-clear').addEventListener('click', async () => {
    const ok = await confirmModal({
      title: 'Clear the activity log?',
      body: 'This permanently deletes every entry in the log. It does not undo anything that was done.',
      confirmText: 'Clear log',
      danger: true,
    });
    if (!ok) return;
    await md.activity.clear();
    renderActivity();
  });
  md.activity.onNew(() => {
    const v = $('.view.active');
    if (v && v.dataset.view === 'activity') renderActivity();
  });
}

/* ---------- App updates: retry a failed upgrade as administrator ---------- */
async function retryUpgradeAsAdmin(id) {
  setUpdateStatus(
    id,
    `<div class="upd-live"><span class="upd-spin"></span><div class="upd-live-main"><div class="upd-phase">Waiting for admin permission…</div><div class="upd-bar indeterminate"><span></span></div></div></div>`
  );
  const row = $(`#updates-table tr[data-id="${cssEscape(id)}"]`);
  if (row) row.className = 'upd-running';
  const res = await md.winget.upgradeElevated(id);
  if (row) row.className = res.ok ? 'upd-done' : 'upd-failed';
  if (res.ok) {
    setUpdateStatus(id, '<span class="badge-done">✓ updated</span>');
    toast('Updated', 'success');
    return;
  }
  const ex = res.declined ? { reason: 'Admin permission declined', hint: '' } : res.explain || { reason: 'Update failed', hint: res.code ? `exit ${res.code}` : '' };
  setUpdateStatus(
    id,
    `<div class="upd-fail"><span class="badge-fail">✕ ${escapeHtml(ex.reason)}</span>${ex.hint ? `<span class="upd-hint">${escapeHtml(ex.hint)}</span>` : ''}<span class="upd-hint">Details in Activity log.</span></div>`
  );
}
