'use strict';

/* ============================================================
   scan-diff.js — what changed between two scans of the same folder.

   Walks both trees together and only descends into folders whose size or
   item count changed, so comparing two scans of a whole drive stays fast.
   A folder that is new (or gone) is reported as one item rather than
   every file inside it.
   ============================================================ */

const path = require('path');

const key = (name) => String(name).toLowerCase(); // Windows names are case-insensitive
const TOP = 100;

/** Keep only the `TOP` largest entries (by |metric|) without sorting huge arrays. */
function pushTop(list, item, metric) {
  list.push(item);
  if (list.length > TOP * 4) {
    list.sort((a, b) => Math.abs(metric(b)) - Math.abs(metric(a)));
    list.length = TOP;
  }
}
const finish = (list, metric) => list.sort((a, b) => Math.abs(metric(b)) - Math.abs(metric(a))).slice(0, TOP);

const brief = (n) => ({ name: n.name, path: n.path, type: n.type, size: n.size, category: n.category, mtimeMs: n.mtimeMs });
const countFiles = (n) => {
  if (n.type !== 'dir') return 1;
  let c = 0;
  const st = [n];
  while (st.length) {
    const x = st.pop();
    if (x.type === 'file') c++;
    else if (x.children) for (const k of x.children) st.push(k);
  }
  return c;
};

function diffTrees(oldRoot, newRoot) {
  const out = {
    added: [], // new files/folders
    removed: [], // gone files/folders
    grown: [], // files that got bigger
    shrunk: [], // files that got smaller
    folders: [], // folders with the biggest net change (deepest meaningful level)
    totals: { addedCount: 0, addedBytes: 0, removedCount: 0, removedBytes: 0, grownCount: 0, shrunkCount: 0, modifiedCount: 0 },
  };
  const t = out.totals;

  const walk = (o, n) => {
    const oldKids = new Map((o.children || []).map((c) => [key(c.name), c]));
    for (const nc of n.children || []) {
      const oc = oldKids.get(key(nc.name));
      if (oc) oldKids.delete(key(nc.name));
      if (!oc || oc.type !== nc.type) {
        if (oc) {
          t.removedCount += countFiles(oc);
          t.removedBytes += oc.size;
          pushTop(out.removed, brief(oc), (x) => x.size);
        }
        t.addedCount += countFiles(nc);
        t.addedBytes += nc.size;
        pushTop(out.added, brief(nc), (x) => x.size);
        continue;
      }
      if (nc.type === 'file') {
        const d = nc.size - oc.size;
        if (d > 0) {
          t.grownCount++;
          pushTop(out.grown, { ...brief(nc), before: oc.size, delta: d }, (x) => x.delta);
        } else if (d < 0) {
          t.shrunkCount++;
          pushTop(out.shrunk, { ...brief(nc), before: oc.size, delta: d }, (x) => x.delta);
        } else if (Math.abs((nc.mtimeMs || 0) - (oc.mtimeMs || 0)) > 2000) {
          t.modifiedCount++;
        }
        continue;
      }
      // Folder present in both: only look inside if something changed.
      const changed = nc.size !== oc.size || (nc.children || []).length !== (oc.children || []).length || Math.abs((nc.mtimeMs || 0) - (oc.mtimeMs || 0)) > 2000;
      if (!changed) continue;
      const d = nc.size - oc.size;
      if (d) pushTop(out.folders, { ...brief(nc), before: oc.size, delta: d }, (x) => x.delta);
      walk(oc, nc);
    }
    for (const oc of oldKids.values()) {
      t.removedCount += countFiles(oc);
      t.removedBytes += oc.size;
      pushTop(out.removed, brief(oc), (x) => x.size);
    }
  };
  walk(oldRoot, newRoot);

  out.added = finish(out.added, (x) => x.size);
  out.removed = finish(out.removed, (x) => x.size);
  out.grown = finish(out.grown, (x) => x.delta);
  out.shrunk = finish(out.shrunk, (x) => x.delta);
  out.folders = finish(out.folders, (x) => x.delta);
  return out;
}

function findNode(root, target) {
  const want = path.resolve(target).toLowerCase();
  let node = root;
  while (node) {
    if (path.resolve(node.path).toLowerCase() === want) return node;
    node = (node.children || []).find((c) => c.type === 'dir' && (want + path.sep).startsWith(path.resolve(c.path).toLowerCase() + path.sep));
  }
  return null;
}

/**
 * One level of the change tree: every child of `folderPath` with its size
 * before and after. Unchanged children are left out.
 */
function childChanges(oldRoot, newRoot, folderPath) {
  const o = findNode(oldRoot, folderPath);
  const n = findNode(newRoot, folderPath);
  const rows = new Map();
  for (const c of (o && o.children) || []) rows.set(key(c.name), { name: c.name, type: c.type, path: c.path, before: c.size, after: 0, status: 'removed' });
  for (const c of (n && n.children) || []) {
    const r = rows.get(key(c.name));
    if (r && r.type === c.type) {
      r.after = c.size;
      r.path = c.path;
      r.status = c.size === r.before ? 'same' : 'changed';
      if (r.status === 'same' && c.type === 'dir' && (c.children || []).length !== countKids(o, c.name)) r.status = 'changed';
    } else {
      rows.set(key(c.name) + (r ? ':new' : ''), { name: c.name, type: c.type, path: c.path, before: 0, after: c.size, status: 'added' });
    }
  }
  return [...rows.values()]
    .filter((r) => r.status !== 'same')
    .map((r) => ({ ...r, delta: r.after - r.before }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 300);
}

function countKids(parent, name) {
  const c = ((parent && parent.children) || []).find((x) => key(x.name) === key(name));
  return c ? (c.children || []).length : -1;
}

module.exports = { diffTrees, childChanges };
