'use strict';

/* ============================================================
   ui-polish.js — small UX layers that don't belong to one feature.

   Empty & loading states: pages show a one-line summary above their
   list. While the list is empty, that line becomes a centred card with
   an icon (and a spinner while it reads "Loading…"), plus an optional
   call-to-action that clicks the page's main button. Works for every
   page without touching each page's render code.

   Legend dock: the colour legend floats over the graph / treemap
   (whichever is showing) instead of taking sidebar space.
   ============================================================ */

function initEmptyStates() {
  $$('.dupes-summary[data-empty-icon]').forEach((sum) => {
    const wrap = sum.parentElement.querySelector('.table-wrap');
    let cta = null;
    if (sum.dataset.cta) {
      cta = document.createElement('button');
      cta.className = 'primary-btn empty-cta';
      cta.textContent = sum.dataset.ctaLabel || 'Start';
      cta.addEventListener('click', () => {
        const target = $(sum.dataset.cta);
        if (target && !target.disabled) target.click();
      });
      sum.after(cta);
    }
    const update = () => {
      const list = wrap && (wrap.querySelector('tbody') || wrap.firstElementChild);
      // A lone "empty-list" placeholder row also counts as empty.
      const rows = list ? [...list.children].filter((r) => !r.querySelector('.empty-list')) : [];
      const empty = !rows.length;
      const text = sum.textContent.trim();
      const loading = empty && /(…|\.\.\.)$/.test(text);
      sum.classList.toggle('is-empty', empty);
      sum.classList.toggle('is-loading', loading);
      if (wrap) wrap.classList.toggle('is-empty', empty);
      if (cta) cta.hidden = !empty || loading;
    };
    const mo = new MutationObserver(update);
    mo.observe(sum, { childList: true, characterData: true, subtree: true });
    if (wrap) mo.observe(wrap, { childList: true, subtree: true });
    update();
  });
}

/** Keep the legend over whichever map (graph or treemap) is on screen. */
function dockLegend(view) {
  const legend = $('#legend-dock');
  if (!legend) return;
  const wrap = $(`.view[data-view="${view}"] .graph-wrap`);
  if (wrap && legend.parentElement !== wrap) wrap.appendChild(legend);
}

function initPolish() {
  initEmptyStates();
  const legend = $('#legend-dock');
  if (legend) {
    legend.querySelector('.ld-toggle').addEventListener('click', () => {
      const shown = getComputedStyle(legend.querySelector('.legend')).display !== 'none';
      legend.classList.toggle('collapsed', shown);
      legend.classList.toggle('expanded', !shown);
      try {
        localStorage.setItem('legendCollapsed', legend.classList.contains('collapsed') ? '1' : '');
      } catch (e) {
        /* storage unavailable */
      }
    });
    try {
      if (localStorage.getItem('legendCollapsed')) legend.classList.add('collapsed');
    } catch (e) {
      /* storage unavailable */
    }
  }
  dockLegend('graph');
}
