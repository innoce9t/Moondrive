'use strict';

/* ============================================================
   navigator.js — find things and move around the scanned tree.

   - goToPath(path): open the graph at any folder (or a file's folder,
     with the file selected), loading folders lazily on the way.
   - Search box in the top bar (Ctrl+F): files and folders by name.
   - Folder tree in the sidebar: the scanned folder's structure, with
     ✨ Organize on every folder.
   Uses helpers from renderer.js / organize-ui.js.
   ============================================================ */

const nav = { expanded: new Set(), searchSeq: 0, results: [], active: -1 };

const pkey = (p) => normPath(p);
const isUnder = (child, parent) => {
  const c = pkey(child);
  const p = pkey(parent);
  return c === p || c.startsWith(p.endsWith('\\') ? p : `${p}\\`);
};

/** Open the graph at `target` (a folder, or a file whose folder opens with it selected). */
async function goToPath(target, { type } = {}) {
  if (!state.scan || !target) return false;
  const root = state.scan.root;
  if (!isUnder(target, root.path)) return false;
  const stack = [root];
  let node = root;
  while (pkey(node.path) !== pkey(target)) {
    await ensureChildren(node);
    const next = (node.children || []).find((c) => isUnder(target, c.path) && (c.type === 'dir' || pkey(c.path) === pkey(target)));
    if (!next) break;
    if (next.type !== 'dir') break; // a file: stay on its folder
    stack.push(next);
    node = next;
  }
  state.navStack = stack;
  const view = $('.view.active') && $('.view.active').dataset.view;
  if (view !== 'graph' && view !== 'treemap') switchView('graph');
  await renderCurrentFolder();
  // Expand the sidebar tree down to here.
  for (const n of stack) nav.expanded.add(pkey(n.path));
  renderFolderTree();
  if (type === 'file' || pkey(currentFolder().path) !== pkey(target)) {
    setTimeout(() => {
      const hit = graph.selectByPath(target);
      if (!hit) toast(`${basename(target)} is grouped with other small items here`, 'info', 3000);
    }, 350);
  }
  return true;
}

// ---- Search ------------------------------------------------------------------
function bindSearch() {
  const input = $('#search-input');
  const box = $('#search-results');
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 140);
  });
  input.addEventListener('focus', () => {
    if (input.value.trim() && nav.results.length) box.hidden = false;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!nav.results.length) return;
      nav.active = (nav.active + (e.key === 'ArrowDown' ? 1 : -1) + nav.results.length) % nav.results.length;
      paintActive();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const r = nav.results[nav.active >= 0 ? nav.active : 0];
      if (r) pickResult(r);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      closeSearch(true);
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!box.hidden && !box.contains(e.target) && e.target !== input) box.hidden = true;
  });
}

async function runSearch() {
  const input = $('#search-input');
  const box = $('#search-results');
  const q = input.value.trim();
  if (!q) {
    nav.results = [];
    box.hidden = true;
    return;
  }
  if (!state.scan) {
    box.innerHTML = '<div class="sr-empty">Scan a folder first, then search it here.</div>';
    box.hidden = false;
    return;
  }
  const seq = ++nav.searchSeq;
  const res = await md.scan.search(q, 50);
  if (seq !== nav.searchSeq) return; // a newer search replaced this one
  nav.results = (res && res.ok && res.results) || [];
  nav.active = nav.results.length ? 0 : -1;
  const rootLen = state.scan.root.path.replace(/[\\/]+$/, '').length;
  box.innerHTML = nav.results.length
    ? `<div class="sr-head">${formatNumber(res.total)} match${res.total === 1 ? '' : 'es'}${res.total > nav.results.length ? ` · best ${nav.results.length}` : ''}</div>` +
      nav.results
        .map(
          (r, i) => `
        <button class="sr-item" data-i="${i}" title="${escapeHtml(r.path)}">
          <span class="sr-ico">${r.type === 'dir' ? '📁' : '📄'}</span>
          <span class="sr-main"><span class="sr-name">${highlight(r.name, q)}</span><span class="sr-path">${escapeHtml(r.parent.slice(rootLen).replace(/^[\\/]/, '') || basename(state.scan.root.path) || state.scan.root.path)}</span></span>
          <span class="sr-size">${formatBytes(r.size)}</span>
        </button>`
        )
        .join('')
    : `<div class="sr-empty">Nothing named “${escapeHtml(q)}” in ${escapeHtml(basename(state.scan.root.path) || state.scan.root.path)}.</div>`;
  box.hidden = false;
  box.querySelectorAll('.sr-item').forEach((b) => {
    b.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the input
    b.addEventListener('click', () => pickResult(nav.results[Number(b.dataset.i)]));
    b.addEventListener('mousemove', () => {
      nav.active = Number(b.dataset.i);
      paintActive();
    });
  });
  paintActive();
}

function highlight(name, q) {
  if (/[*?]/.test(q)) return escapeHtml(name);
  const i = name.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return escapeHtml(name);
  return `${escapeHtml(name.slice(0, i))}<mark>${escapeHtml(name.slice(i, i + q.length))}</mark>${escapeHtml(name.slice(i + q.length))}`;
}

function paintActive() {
  $$('#search-results .sr-item').forEach((b) => b.classList.toggle('active', Number(b.dataset.i) === nav.active));
  const a = $('#search-results .sr-item.active');
  if (a) a.scrollIntoView({ block: 'nearest' });
}

async function pickResult(r) {
  closeSearch(false);
  await goToPath(r.path, { type: r.type === 'dir' ? 'dir' : 'file' });
}

function closeSearch(clear) {
  $('#search-results').hidden = true;
  if (clear) {
    $('#search-input').value = '';
    nav.results = [];
    $('#search-input').blur();
  }
}

function focusSearch() {
  const input = $('#search-input');
  input.focus();
  input.select();
}

// ---- Sidebar folder tree ---------------------------------------------------------
async function renderFolderTree() {
  const el = $('#folder-tree');
  if (!el) return;
  if (!state.scan || state.scanning) {
    el.innerHTML = state.scanning ? '<div class="ft-empty">Scanning…</div>' : '';
    el.hidden = !state.scanning;
    return;
  }
  el.hidden = false;
  const root = state.scan.root;
  nav.expanded.add(pkey(root.path));
  const current = currentFolder() ? pkey(currentFolder().path) : '';
  const rows = [];
  const walk = async (node, depth) => {
    const open = nav.expanded.has(pkey(node.path));
    if (open) await ensureChildren(node);
    const dirs = (node.children || []).filter((c) => c.type === 'dir').sort((a, b) => b.size - a.size);
    const hasKids = node.children ? dirs.length > 0 : node.hasChildren !== false && (node.childCount || 0) > 0;
    rows.push({ node, depth, open, hasKids });
    if (open) {
      for (const d of dirs.slice(0, 150)) await walk(d, depth + 1);
      if (dirs.length > 150) rows.push({ more: dirs.length - 150, depth: depth + 1 });
    }
  };
  await walk(root, 0);
  el.innerHTML = `
    <div class="ft-title"><span>Inside ${escapeHtml(basename(root.path) || root.path)}</span><small>${formatBytes(root.size)}</small></div>
    <div class="ft-list">${rows
      .map((r) =>
        r.more
          ? `<div class="ft-more" style="--d:${r.depth}">…${r.more} more folders</div>`
          : `<div class="ft-row${pkey(r.node.path) === current ? ' current' : ''}" style="--d:${r.depth}" data-path="${escapeHtml(r.node.path)}" title="${escapeHtml(r.node.path)}">
              <button class="ft-caret${r.hasKids ? '' : ' none'}${r.open ? ' open' : ''}" tabindex="-1">${r.hasKids ? '›' : ''}</button>
              <span class="ft-name">${escapeHtml(r.depth ? r.node.name : basename(r.node.path) || r.node.path)}</span>
              <span class="ft-size">${formatBytes(r.node.size)}</span>
              <button class="ft-org" title="Organize “${escapeHtml(r.node.name || r.node.path)}” with AI">✨</button>
            </div>`
      )
      .join('')}</div>`;
  el.querySelectorAll('.ft-row').forEach((row) => {
    const p = row.dataset.path;
    const node = findLoaded(p);
    row.querySelector('.ft-caret').addEventListener('click', (e) => {
      e.stopPropagation();
      const k = pkey(p);
      if (nav.expanded.has(k)) nav.expanded.delete(k);
      else nav.expanded.add(k);
      renderFolderTree();
    });
    row.querySelector('.ft-org').addEventListener('click', (e) => {
      e.stopPropagation();
      openOrganizer(p, node ? node.name || basename(p) : basename(p));
    });
    row.addEventListener('click', () => goToPath(p, { type: 'dir' }));
    row.addEventListener('dblclick', () => {
      nav.expanded.add(pkey(p));
      renderFolderTree();
    });
  });
  const cur = el.querySelector('.ft-row.current');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

/** Find an already-loaded node by path in the renderer's tree. */
function findLoaded(p) {
  if (!state.scan) return null;
  let node = state.scan.root;
  while (node && pkey(node.path) !== pkey(p)) {
    node = (node.children || []).find((c) => c.type === 'dir' && isUnder(p, c.path));
  }
  return node || null;
}

function initNavigator() {
  bindSearch();
}
