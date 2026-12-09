'use strict';

/* ============================================================
   activity-log.js — an append-only record of everything Moondrive
   changes or runs: deletions, moves, organise, backups, scans, app
   upgrades and uninstalls, settings. One JSON object per line in
   <userData>/activity-log.jsonl, so a crash never corrupts earlier
   entries and the file can be read with any text editor.

   entry: { id, t, kind, action, target, ok, summary, detail[] }
   ============================================================ */

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 4 * 1024 * 1024; // trim to the newer half past this
const MAX_DETAIL = 80; // lines of console output kept per entry

class ActivityLog {
  constructor(file, onAdd) {
    this.file = file;
    this.onAdd = onAdd || (() => {});
    this.seq = 0;
  }

  add({ kind, action, target = '', ok = true, summary = '', detail = [] }) {
    const entry = {
      id: `${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
      t: Date.now(),
      kind,
      action,
      target: String(target || ''),
      ok: ok !== false,
      summary: String(summary || '').slice(0, 500),
    };
    const lines = (Array.isArray(detail) ? detail : [detail]).filter((x) => x != null && String(x).trim());
    if (lines.length) entry.detail = lines.slice(-MAX_DETAIL).map((l) => String(l).slice(0, 400));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
      this.trimIfNeeded();
    } catch (e) {
      console.warn('[moondrive] activity log write failed:', e.message);
    }
    this.onAdd(entry);
    return entry;
  }

  trimIfNeeded() {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch (e) {
      return;
    }
    if (size <= MAX_BYTES) return;
    const text = fs.readFileSync(this.file, 'utf8');
    const keep = text.slice(Math.floor(text.length / 2));
    fs.writeFileSync(this.file, keep.slice(keep.indexOf('\n') + 1));
  }

  /** Newest first. Filters: kind, ok (true/false), q (text search). */
  list({ limit = 500, kind = '', ok = null, q = '' } = {}) {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      return [];
    }
    const needle = String(q || '').toLowerCase();
    const out = [];
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i]) continue;
      let e;
      try {
        e = JSON.parse(lines[i]);
      } catch (err) {
        continue; // partial line from a crash
      }
      if (kind && e.kind !== kind) continue;
      if (ok !== null && e.ok !== ok) continue;
      if (needle && !`${e.action} ${e.target} ${e.summary} ${(e.detail || []).join(' ')}`.toLowerCase().includes(needle)) continue;
      out.push(e);
    }
    return out;
  }

  clear() {
    try {
      fs.writeFileSync(this.file, '');
    } catch (e) {
      /* nothing to clear */
    }
  }
}

module.exports = { ActivityLog };
