'use strict';

/* ============================================================
   changes-ui.js — "What changed": the loaded scan compared with the
   scan of the same folder before it. A summary up top, then tabs:
   Folders (drill down to where space went), New, Removed, Grew, Shrank.
   Uses helpers from renderer.js / navigator.js.
   ============================================================ */

const chg = { summary: null, tab: 'folders', path: null, rows: [], seq: 0 };

const fmtDelta = (d) => (d > 0 ? '+' : d < 0 ? '−' : '') + formatBytes(Math.abs(d));
const deltaClass = (d) => (d > 0 ? 'grow' : d < 0 ? 'free' : '');

function relPath(p) {
  const root = chg.summary ? chg.summary.root.replace(/[\\/]+$/, '') : '';
  return p.slice(root.length).replace(/^[\\/]/, '') || basename(p) || p;
}

async function renderChanges() {
  const body = $('#changes-body');
  if (!body) return;
  const seq = ++chg.seq;
  if (!state.scan) {
    body.innerHTML = emptyCard('Δ', 'Scan a folder first — then rescan it later to see what changed.');
    return;
  }
  if (state.scanning) {
    body.innerHTML = emptyCard('Δ', 'Waiting for the scan to finish…', true);
    return;
  }
  body.innerHTML = emptyCard('Δ', 'Comparing with the previous scan…', true);
  const res = await md.changes.summary();
  if (seq !== chg.seq) return;
  if (!res.ok) {
    const name = escapeHtml(basename(state.scan.root.path) || state.scan.root.path);
    body.innerHTML =
      res.reason === 'no-previous'
        ? emptyCard('Δ', `There’s only one scan of <b>${name}</b> so far. Rescan it later (or schedule automatic scans) and this page shows what grew, what’s new and what was removed.`, false, 'Rescan now')
        : emptyCard('Δ', 'This scan was cancelled, so there’s nothing to compare. Run a full scan first.', false, 'Rescan now');
    const cta = body.querySelector('.chg-cta');
    if (cta) cta.onclick = () => startScan(state.scan.root.path);
    return;
  }
  if (!chg.summary || normPath(chg.summary.root) !== normPath(res.root)) chg.path = res.root;
  chg.summary = res;
  const t = res.totals;
  const delta = res.after.size - res.before.size;
  const days = (res.after.savedAt - res.before.savedAt) / 86400000;
  const span = days * 24 < 1 ? 'under an hour' : days < 1 ? `${Math.round(days * 24)} h` : `${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'}`;
  body.innerHTML = `
    <div class="chg-hero">
      <div class="chg-big ${deltaClass(delta)}">${delta ? fmtDelta(delta) : 'No change'}</div>
      <div class="chg-hero-main">
        <div class="chg-title">${delta > 0 ? 'More space used' : delta < 0 ? 'Space freed' : 'Same size'} since ${new Date(res.before.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} <small>(${span} between scans)</small></div>
        <div class="chg-sub">${formatBytes(res.before.size)} → <b>${formatBytes(res.after.size)}</b> · ${formatNumber(res.before.files || 0)} → <b>${formatNumber(res.after.files || 0)}</b> files</div>
      </div>
      <div class="chg-chips">
        <span class="chg-chip grow">+${formatNumber(t.addedCount)} new <small>${formatBytes(t.addedBytes)}</small></span>
        <span class="chg-chip free">−${formatNumber(t.removedCount)} removed <small>${formatBytes(t.removedBytes)}</small></span>
        <span class="chg-chip">${formatNumber(t.grownCount)} grew · ${formatNumber(t.shrunkCount)} shrank${t.modifiedCount ? ` · ${formatNumber(t.modifiedCount)} edited` : ''}</span>
      </div>
    </div>
    <div class="segmented chg-tabs">
      ${[
        ['folders', 'Folders'],
        ['added', `New (${formatNumber(res.added.length)}${t.addedCount > res.added.length ? '+' : ''})`],
        ['removed', `Removed (${formatNumber(res.removed.length)})`],
        ['grown', `Grew (${formatNumber(res.grown.length)})`],
        ['shrunk', `Shrank (${formatNumber(res.shrunk.length)})`],
      ]
        .map(([k, l]) => `<button data-tab="${k}" class="${chg.tab === k ? 'active' : ''}">${l}</button>`)
        .join('')}
    </div>
    <div class="chg-panel" id="chg-panel"></div>`;
  body.querySelectorAll('.chg-tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      chg.tab = b.dataset.tab;
      body.querySelectorAll('.chg-tabs button').forEach((x) => x.classList.toggle('active', x === b));
      renderChangesPanel();
    })
  );
  renderChangesPanel();
}

function emptyCard(icon, text, loading = false, cta = '') {
  return `<div class="chg-empty${loading ? ' loading' : ''}"><div class="chg-empty-ico">${loading ? '' : icon}</div><p>${text}</p>${cta ? `<button class="primary-btn chg-cta">${cta}</button>` : ''}</div>`;
}

async function renderChangesPanel() {
  const panel = $('#chg-panel');
  if (!panel || !chg.summary) return;
  if (chg.tab !== 'folders') {
    const list = chg.summary[chg.tab] || [];
    const isDelta = chg.tab === 'grown' || chg.tab === 'shrunk';
    panel.innerHTML = list.length
      ? `<div class="chg-list">${list
          .map(
            (x, i) => `
        <div class="chg-row" data-i="${i}">
          <span class="chg-ico">${x.type === 'dir' ? '📁' : '📄'}</span>
          <div class="chg-main"><div class="chg-name">${escapeHtml(x.name)}</div><div class="chg-path">${escapeHtml(relPath(x.path))}</div></div>
          <div class="chg-num ${isDelta ? deltaClass(x.delta) : chg.tab === 'added' ? 'grow' : 'free'}">${isDelta ? `${formatBytes(x.before)} → ${formatBytes(x.size)} <b>${fmtDelta(x.delta)}</b>` : `<b>${chg.tab === 'added' ? '+' : '−'}${formatBytes(x.size)}</b>`}</div>
          ${chg.tab === 'removed' ? '' : '<button class="ghost-btn chg-open">Show</button>'}
        </div>`
          )
          .join('')}</div>`
      : `<div class="chg-none">Nothing in this list.</div>`;
    panel.querySelectorAll('.chg-open').forEach((b) =>
      b.addEventListener('click', () => {
        const x = list[Number(b.closest('.chg-row').dataset.i)];
        goToPath(x.path, { type: x.type === 'dir' ? 'dir' : 'file' });
      })
    );
    return;
  }

  // Folders: drill down level by level to where the space went.
  const res = await md.changes.children(chg.path);
  const rows = (res && res.ok && res.children) || [];
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.delta)));
  const root = chg.summary.root;
  const crumbs = [];
  let p = chg.path;
  while (p && normPath(p) !== normPath(root) && crumbs.length < 30) {
    crumbs.unshift(p);
    const up = p.replace(/[\\/][^\\/]+[\\/]?$/, '');
    if (up === p) break;
    p = up;
  }
  crumbs.unshift(root);
  panel.innerHTML = `
    <div class="chg-crumbs">${crumbs
      .map((c, i) => `<button class="chg-crumb${i === crumbs.length - 1 ? ' current' : ''}" data-p="${escapeHtml(c)}">${escapeHtml(i ? basename(c) : basename(c) || c)}</button>`)
      .join('<span class="crumb-sep">›</span>')}</div>
    ${
      rows.length
        ? `<div class="chg-list">${rows
            .map(
              (r, i) => `
      <div class="chg-row${r.type === 'dir' ? ' drill' : ''}" data-i="${i}">
        <span class="chg-ico">${r.type === 'dir' ? '📁' : '📄'}</span>
        <div class="chg-main">
          <div class="chg-name">${escapeHtml(r.name)}${r.status === 'added' ? ' <span class="chg-tag new">new</span>' : r.status === 'removed' ? ' <span class="chg-tag gone">removed</span>' : ''}</div>
          <div class="chg-path">${formatBytes(r.before)} → ${formatBytes(r.after)}</div>
        </div>
        <div class="chg-bar"><span class="${deltaClass(r.delta)}" style="width:${Math.max(2, (Math.abs(r.delta) / max) * 100)}%"></span></div>
        <div class="chg-num ${deltaClass(r.delta)}"><b>${fmtDelta(r.delta)}</b></div>
        ${r.status === 'removed' ? '<span class="chg-open-ph"></span>' : '<button class="ghost-btn chg-open">Show</button>'}
      </div>`
            )
            .join('')}</div>`
        : '<div class="chg-none">No size changes inside this folder.</div>'
    }`;
  panel.querySelectorAll('.chg-crumb').forEach((b) =>
    b.addEventListener('click', () => {
      chg.path = b.dataset.p;
      renderChangesPanel();
    })
  );
  panel.querySelectorAll('.chg-row').forEach((row) => {
    const r = rows[Number(row.dataset.i)];
    const open = row.querySelector('.chg-open');
    if (open) {
      open.addEventListener('click', (e) => {
        e.stopPropagation();
        goToPath(r.path, { type: r.type === 'dir' ? 'dir' : 'file' });
      });
    }
    if (r.type === 'dir' && r.status === 'changed') {
      row.addEventListener('click', () => {
        chg.path = r.path;
        renderChangesPanel();
      });
    }
  });
  if (motion()) motion().rows(panel.querySelectorAll('.chg-row'), { max: 25 });
}

function initChanges() {
  md.scan.onSaved(() => {
    if ($('.view.active') && $('.view.active').dataset.view === 'changes') renderChanges();
  });
}
