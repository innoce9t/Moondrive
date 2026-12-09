'use strict';

/* ============================================================
   organize-ui.js — the guided folder organizer.

   Step 1  The AI looks at the folder and asks 2-4 questions
           (group similar files? what is this folder for? ...).
   Step 2  It proposes a layout; the current and proposed layouts are
           shown side by side, every move can be switched off.
   Step 3  Apply (never overwrites; undo available). The folder is re-read
           so the graph shows the new layout straight away.

   Uses helpers from renderer.js ($, state, toast, formatBytes, ...).
   ============================================================ */

const org = {
  path: null,
  name: '',
  questions: [],
  summary: '',
  answers: [],
  plan: null,
  include: new Set(), // indexes of moves that are switched on
  busy: false,
};

function orgStep(n) {
  $$('#org-steps [data-step]').forEach((el) => {
    const s = Number(el.dataset.step);
    el.classList.toggle('active', s === n);
    el.classList.toggle('done', s < n);
  });
}

function orgLoading(text) {
  $('#organize-loading').hidden = !text;
  $('#organize-loading-text').textContent = text || '';
  $('#organize-plan').hidden = !!text;
  ['#organize-next', '#organize-apply', '#organize-back'].forEach((id) => ($(id).hidden = true));
}

function orgError(message, retry) {
  orgLoading(null);
  $('#organize-plan').innerHTML = `
    <div class="org-error">
      <p>${escapeHtml(message)}</p>
      ${retry ? '<button class="ghost-btn" id="org-retry">Try again</button>' : ''}
    </div>`;
  if (retry) $('#org-retry').onclick = retry;
}

async function openOrganizer(folderPath, name) {
  if (!state.scan) return toast('Run a scan first', 'info');
  if (state.scanning) return toast('Wait for the scan to finish first', 'info');
  if (!ensureAiReady()) return;
  Object.assign(org, { path: folderPath, name: name || basename(folderPath), questions: [], answers: [], plan: null, summary: '' });
  org.include = new Set();
  const backdrop = $('#organize-backdrop');
  backdrop.hidden = false;
  if (motion()) motion().modalIn(backdrop);
  $('#organize-title').textContent = `Organize “${org.name}”`;
  $('#organize-sub').textContent = folderPath;
  const u = await md.organize.canUndo();
  $('#organize-undo').hidden = !u.canUndo;
  await askQuestions();
}

async function askQuestions() {
  orgStep(1);
  orgLoading(`Looking at what’s in “${org.name}”…`);
  let res;
  try {
    res = await md.organize.interview(org.path);
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  if ($('#organize-backdrop').hidden) return;
  if (!res.ok) return orgError(res.error || 'Couldn’t read this folder.', res.error && /AI|read|Try/i.test(res.error) ? askQuestions : null);
  org.questions = res.questions;
  org.summary = res.summary;
  renderQuestions();
}

function renderQuestions() {
  orgStep(1);
  orgLoading(null);
  const plan = $('#organize-plan');
  plan.innerHTML = `
    ${org.summary ? `<div class="org-summary"><span class="org-ai">✦</span>${escapeHtml(org.summary)}</div>` : ''}
    <p class="org-intro">A few questions so the new layout fits how you use this folder:</p>
    ${org.questions
      .map(
        (q, qi) => `
      <div class="org-q" data-qi="${qi}">
        <div class="org-q-text">${escapeHtml(q.question)}</div>
        <div class="org-opts">
          ${q.options
            .map((o, oi) => {
              const prev = org.answers[qi];
              const on = prev ? prev.picked.includes(oi) : oi === q.default;
              return `<button type="button" class="org-opt${on ? ' on' : ''}" data-oi="${oi}">${escapeHtml(o)}</button>`;
            })
            .join('')}
        </div>
        <input class="org-other" type="text" placeholder="Or tell it in your own words (optional)" value="${escapeHtml((org.answers[qi] && org.answers[qi].other) || '')}">
      </div>`
      )
      .join('')}
    ${org.questions.length ? '' : '<p class="org-intro">No questions this time — it’s ready to suggest a layout.</p>'}`;
  plan.querySelectorAll('.org-q').forEach((card) => {
    const q = org.questions[Number(card.dataset.qi)];
    card.querySelectorAll('.org-opt').forEach((btn) =>
      btn.addEventListener('click', () => {
        if (!q.multi) card.querySelectorAll('.org-opt').forEach((b) => b.classList.remove('on'));
        btn.classList.toggle('on', q.multi ? !btn.classList.contains('on') : true);
      })
    );
  });
  if (motion()) motion().rows(plan.querySelectorAll('.org-q'), { max: 6 });
  $('#organize-next').hidden = false;
  $('#organize-next').disabled = false;
}

function collectAnswers() {
  org.answers = $$('#organize-plan .org-q').map((card) => {
    const q = org.questions[Number(card.dataset.qi)];
    const picked = $$(`#organize-plan .org-q[data-qi="${card.dataset.qi}"] .org-opt.on`).map((b) => Number(b.dataset.oi));
    const other = card.querySelector('.org-other').value.trim();
    const answer = [...picked.map((i) => q.options[i]), other].filter(Boolean).join('; ');
    return { question: q.question, answer, picked, other };
  });
}

async function suggestLayout() {
  collectAnswers();
  orgStep(2);
  orgLoading('Designing a new layout…');
  let res;
  try {
    res = await md.organize.propose(org.path, org.answers.map(({ question, answer }) => ({ question, answer })));
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  if ($('#organize-backdrop').hidden) return;
  if (!res.ok) return orgError(res.error || 'Couldn’t plan a layout.', suggestLayout);
  org.plan = res;
  org.include = new Set(res.moves.map((_, i) => i));
  renderCompare();
}

const KIND_ICON = (item) => (item.kind === 'folder' ? '📁' : '📄');

function renderCompare() {
  orgStep(2);
  orgLoading(null);
  const plan = org.plan;
  const el = $('#organize-plan');
  $('#organize-back').hidden = false;

  if (!plan.moves.length) {
    el.innerHTML = `<div class="org-error"><p>The AI didn’t suggest any moves — this folder may already be tidy, or try different answers.</p>${skippedHTML()}</div>`;
    return;
  }

  const moving = new Map(); // name -> move (only switched-on moves)
  plan.moves.forEach((m, i) => org.include.has(i) && moving.set(m.name, { ...m, i }));

  // --- Now (left)
  const nowRows = plan.current
    .map((c) => {
      const m = moving.get(c.name);
      return `<div class="oc-row${m ? ' moving' : ''}${c.protected ? ' protected' : ''}">
        <span class="oc-ico">${KIND_ICON(c)}</span><span class="oc-name" title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</span>
        ${m ? `<span class="oc-to" title="Moves to ${escapeHtml(m.dest)}">→ ${escapeHtml(m.dest)}</span>` : `<span class="oc-size">${formatBytes(c.size)}</span>`}
      </div>`;
    })
    .join('');

  // --- Proposed (right): destination folders with their incoming items, then what stays.
  const tree = new Map(); // top -> { isNew, size, sub: Map(sub -> [moves]), direct: [moves] }
  plan.moves.forEach((m, i) => {
    const [top, sub] = m.dest.split('/');
    if (!tree.has(top)) tree.set(top, { isNew: m.newFolder, sub: new Map(), direct: [] });
    const t = tree.get(top);
    const entry = { ...m, i, on: org.include.has(i) };
    if (sub) {
      if (!t.sub.has(sub)) t.sub.set(sub, []);
      t.sub.get(sub).push(entry);
    } else t.direct.push(entry);
  });
  const moveRow = (m) => `
    <label class="op-row${m.on ? '' : ' off'}" title="${escapeHtml(m.reason || '')}">
      <input type="checkbox" data-i="${m.i}" ${m.on ? 'checked' : ''}>
      <span class="oc-ico">${KIND_ICON(m)}</span><span class="oc-name">${escapeHtml(m.name)}</span>
      <span class="op-reason">${escapeHtml(m.reason || '')}</span>
    </label>`;
  const folders = [...tree.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([top, t]) => {
      const count = t.direct.filter((m) => m.on).length + [...t.sub.values()].flat().filter((m) => m.on).length;
      return `<div class="op-folder${count ? '' : ' empty'}">
        <div class="op-head"><span class="oc-ico">📁</span><b>${escapeHtml(top)}</b>${t.isNew ? '<span class="op-new">new</span>' : '<span class="op-existing">existing</span>'}<span class="op-count">${count} item${count === 1 ? '' : 's'}</span></div>
        ${t.direct.map(moveRow).join('')}
        ${[...t.sub.entries()]
          .map(([sub, ms]) => `<div class="op-sub"><div class="op-head sub"><span class="oc-ico">📁</span>${escapeHtml(sub)}</div>${ms.map(moveRow).join('')}</div>`)
          .join('')}
      </div>`;
    })
    .join('');
  const staying = plan.current.filter((c) => !moving.has(c.name) && !tree.has(c.name));
  const stays = staying.length
    ? `<div class="op-stays"><div class="op-head muted">Stays where it is (${staying.length})</div>${staying
        .slice(0, 30)
        .map((c) => `<div class="oc-row muted"><span class="oc-ico">${KIND_ICON(c)}</span><span class="oc-name">${escapeHtml(c.name)}</span></div>`)
        .join('')}${staying.length > 30 ? `<div class="oc-row muted">…and ${staying.length - 30} more</div>` : ''}</div>`
    : '';

  const n = org.include.size;
  const newFolders = [...tree.entries()].filter(([, t]) => t.isNew && (t.direct.some((m) => m.on) || [...t.sub.values()].flat().some((m) => m.on))).length;
  $('#organize-sub').textContent = plan.summary || org.path;
  el.innerHTML = `
    <div class="org-compare-head">
      <span><b>${n}</b> of ${plan.current.length} items move · <b>${newFolders}</b> new folder${newFolders === 1 ? '' : 's'}</span>
      <span class="org-hint">Untick anything you want to leave where it is.</span>
    </div>
    <div class="org-compare">
      <div class="oc-col"><div class="oc-title">Now</div>${nowRows}</div>
      <div class="oc-arrow">→</div>
      <div class="oc-col proposed"><div class="oc-title">Proposed</div>${folders}${stays}</div>
    </div>
    ${skippedHTML()}`;
  el.querySelectorAll('.op-row input').forEach((cb) =>
    cb.addEventListener('change', () => {
      const i = Number(cb.dataset.i);
      if (cb.checked) org.include.add(i);
      else org.include.delete(i);
      const scroll = [el.querySelector('.oc-col').scrollTop, el.querySelector('.oc-col.proposed').scrollTop];
      renderCompare();
      el.querySelector('.oc-col').scrollTop = scroll[0];
      el.querySelector('.oc-col.proposed').scrollTop = scroll[1];
    })
  );
  const apply = $('#organize-apply');
  apply.hidden = false;
  apply.disabled = n === 0;
  apply.textContent = n ? `Apply ${n} move${n === 1 ? '' : 's'}` : 'Apply moves';
}

function skippedHTML() {
  const sk = (org.plan && org.plan.skipped) || [];
  if (!sk.length) return '';
  return `<details class="org-skipped"><summary>${sk.length} suggestion${sk.length === 1 ? '' : 's'} skipped for safety</summary>${sk
    .map((x) => `<div>${escapeHtml(x.name)} — ${escapeHtml(x.reason)}</div>`)
    .join('')}</details>`;
}

async function applyOrganizer() {
  const moves = org.plan.moves.filter((_, i) => org.include.has(i));
  if (!moves.length) return;
  const btn = $('#organize-apply');
  btn.disabled = true;
  btn.textContent = 'Moving…';
  orgLoading(`Moving ${moves.length} item${moves.length === 1 ? '' : 's'}…`);
  const res = await md.organize.apply(org.path, moves.map((m) => ({ from: m.from, to: m.to })));
  applyRefreshed(res.refreshed);
  const ok = res.results.filter((r) => r.ok).length;
  const failed = res.results.filter((r) => !r.ok);
  orgStep(3);
  orgLoading(null);
  $('#organize-plan').innerHTML = `
    <div class="organize-result">
      <div class="or-big">✨</div>
      <p><strong>${ok}</strong> of ${moves.length} items moved into the new layout.</p>
      ${failed.length ? `<details class="org-skipped" open><summary>${failed.length} couldn’t be moved</summary>${failed
        .map((f) => `<div>${escapeHtml(basename(f.from))} — ${escapeHtml(f.error)}</div>`)
        .join('')}</details>` : ''}
      <p class="setting-desc">The graph already shows the new layout. Changed your mind? Use Undo.</p>
    </div>`;
  $('#organize-undo').hidden = !res.canUndo;
  toast(`Organized ${ok} item${ok === 1 ? '' : 's'}`, ok ? 'success' : 'error');
  if ($('.view.active') && $('.view.active').dataset.view === 'organize') renderOrganizePage();
}

async function undoOrganizer() {
  const btn = $('#organize-undo');
  btn.disabled = true;
  btn.textContent = 'Undoing…';
  const res = await md.organize.undo();
  btn.disabled = false;
  btn.textContent = 'Undo last organize';
  if (!res.ok) return toast(res.error || 'Nothing to undo', 'error');
  applyRefreshed(res.refreshed);
  const ok = res.results.filter((r) => r.ok).length;
  $('#organize-undo').hidden = true;
  toast(`Undid ${ok} moves — everything is back where it was`, 'success');
  closeOrganize();
}

/** Swap in the re-read folder so the graph/treemap show the new layout. */
function applyRefreshed(r) {
  if (!r || !state.scan) return;
  const target = normPath(r.path);
  let node = state.scan.root;
  while (node && normPath(node.path) !== target) {
    node = (node.children || []).find((c) => c.type === 'dir' && (target + '\\').startsWith(normPath(c.path) + '\\'));
  }
  if (!node) return;
  const delta = r.size - node.size;
  node.children = r.children;
  node.size = r.size;
  // ancestors in the renderer's tree
  let cur = state.scan.root;
  while (cur && cur !== node) {
    cur.size += delta;
    cur = (cur.children || []).find((c) => c.type === 'dir' && (target + '\\').startsWith(normPath(c.path) + '\\'));
  }
  state.scan.stats.totalSize = r.totalSize;
  state.scan.stats.files = r.files;
  state.duplicates = null;
  state.junk = null;
  renderCurrentFolder();
  updateTopStats();
}

function closeOrganize() {
  $('#organize-backdrop').hidden = true;
}

function bindOrganizer() {
  $('#organize-cancel').addEventListener('click', closeOrganize);
  $('#organize-next').addEventListener('click', suggestLayout);
  $('#organize-back').addEventListener('click', () => {
    $('#organize-apply').hidden = true;
    renderQuestions();
  });
  $('#organize-apply').addEventListener('click', applyOrganizer);
  $('#organize-undo').addEventListener('click', undoOrganizer);
  $('#org-page-undo').addEventListener('click', async () => {
    await undoOrganizer();
    renderOrganizePage();
  });
}


// ---- Organize page ---------------------------------------------------------------
async function renderOrganizePage() {
  const el = $('#org-page');
  if (!el) return;
  const u = await md.organize.canUndo();
  $('#org-page-undo').hidden = !u.canUndo;
  if (!state.scan) {
    el.innerHTML = '<div class="org-page-empty">Scan a folder first — then Moondrive suggests which folders need tidying.</div>';
    return;
  }
  if (state.scanning) {
    el.innerHTML = '<div class="org-page-empty">Waiting for the scan to finish…</div>';
    return;
  }
  const here = currentFolder() && !currentFolder()._synthetic ? currentFolder() : state.scan.root;
  el.innerHTML = `
    <div class="org-hero">
      <div class="org-hero-ico">✨</div>
      <div class="org-hero-main">
        <h3>Tidy a folder with AI</h3>
        <p>Moondrive asks a few questions (group similar files? what is this folder for?), then shows the current and proposed layout side by side. Nothing moves until you apply, and Undo puts everything back.</p>
      </div>
      <div class="org-hero-actions">
        <button class="primary-btn" id="org-page-here" title="${escapeHtml(here.path)}">Organize “${escapeHtml(here.name || basename(here.path) || here.path)}”</button>
        <button class="ghost-btn" id="org-page-pick">Choose another folder…</button>
      </div>
    </div>
    <div class="org-cands-head">Folders that could use it <small>— most loose files first</small></div>
    <div class="org-cands" id="org-cands"><div class="org-page-empty">Looking for messy folders…</div></div>`;
  $('#org-page-here').onclick = () => openOrganizer(here.path, here.name || basename(here.path));
  $('#org-page-pick').onclick = () => {
    focusSearch();
    toast('Search for a folder, open it, then use ✨ in the sidebar tree', 'info', 4000);
  };
  const res = await md.organize.candidates();
  const box = $('#org-cands');
  if (!box) return;
  if (!res.ok || !res.folders.length) {
    box.innerHTML = '<div class="org-page-empty">No messy folders found here — nothing has lots of loose files. You can still organize any folder from the sidebar tree.</div>';
    return;
  }
  const rootLen = res.root.replace(/[\\/]+$/, '').length;
  box.innerHTML = res.folders
    .map(
      (f, i) => `
    <div class="org-cand" data-i="${i}">
      <span class="oc-ico">📁</span>
      <div class="org-cand-main">
        <div class="org-cand-name">${escapeHtml(f.name)}</div>
        <div class="org-cand-path">${escapeHtml(f.path.slice(rootLen).replace(/^[\\/]/, '') || f.path)}</div>
      </div>
      <div class="org-cand-stats"><b>${formatNumber(f.files)}</b> loose files · ${formatNumber(f.dirs)} folders<br><small>${f.kinds.map(escapeHtml).join(', ') || 'mixed'} · ${formatBytes(f.size)}</small></div>
      <button class="ghost-btn org-cand-open" title="Show in graph">Open</button>
      <button class="primary-btn org-cand-go">✨ Organize</button>
    </div>`
    )
    .join('');
  box.querySelectorAll('.org-cand').forEach((row) => {
    const f = res.folders[Number(row.dataset.i)];
    row.querySelector('.org-cand-go').onclick = () => openOrganizer(f.path, f.name);
    row.querySelector('.org-cand-open').onclick = () => goToPath(f.path, { type: 'dir' });
  });
  if (motion()) motion().rows(box.querySelectorAll('.org-cand'), { max: 20 });
}
