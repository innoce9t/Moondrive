'use strict';

/* ============================================================
   backup.js — versioned snapshot backups.

   <dest>/<set name>/2026-12-09_0200/...   one browsable folder per run

   Files unchanged since the previous snapshot (same size + modified time)
   are hard-linked to it, so every snapshot looks complete but only changed
   files take new space. If the destination can't hard-link (FAT/exFAT,
   network shares) files are copied instead. A snapshot is written under a
   ".partial-" name and renamed only when finished, so an interrupted run
   never looks like a good backup. Old snapshots beyond `keep` are removed —
   only folders this module created (they carry a manifest) are touched.
   ============================================================ */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MANIFEST = 'moondrive-backup.json';
const SNAP_RE = /^\d{4}-\d{2}-\d{2}_\d{6}$/;
// Skipped when "skip caches" is on: rebuildable and often huge.
const CACHE_DIRS = new Set([
  'node_modules', '.cache', 'cache', 'caches', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.gradle', '.next', '.nuxt', '.turbo', '.parcel-cache', 'dist', 'build', 'out', 'target', '.venv', 'venv',
]);
const ALWAYS_SKIP = new Set(['$recycle.bin', 'system volume information', 'thumbs.db', 'desktop.ini']);
// Skipped when "skip Windows & program files" is on. Top-level names only apply
// directly under a drive root; the rest apply anywhere.
const SYSTEM_TOP = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery', '$winreagent',
  '$windows.~bt', '$windows.~ws', 'windows.old', 'perflogs', 'msocache', 'config.msi', 'onedrivetemp',
]);
const SYSTEM_ANY = new Set(['appdata', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log.tmp', 'ntuser.dat', 'ntuser.dat.log1', 'ntuser.dat.log2']);

/** Normalise the user's exclude list: trimmed, de-duplicated, bounded. */
function cleanExcludes(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/[,;\r\n]+/);
  const out = [];
  for (const raw of arr) {
    const p = String(raw || '').trim().split('\\').join('/').replace(/^\.\//, '').slice(0, 200);
    if (p && !out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p);
    if (out.length >= 200) break;
  }
  return out;
}

function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          re += '(?:.*/)?'; // "**/" = any number of folders, including none
          i++;
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}

/**
 * Build a matcher from exclude patterns:
 *   *.iso          any file/folder whose name matches
 *   Downloads      anything named Downloads, at any depth
 *   Videos/Old     that path, relative to the backed-up folder
 *   temp/          folders only (trailing slash)
 */
function excludeMatcher(patterns) {
  const rules = cleanExcludes(patterns).map((p) => {
    const dirOnly = p.endsWith('/');
    const body = dirOnly ? p.replace(/\/+$/, '') : p;
    const byPath = body.includes('/');
    return { dirOnly, byPath, re: new RegExp(`^${globToRe(byPath ? body.replace(/^\/+/, '') : body)}$`, 'i') };
  });
  if (!rules.length) return () => false;
  return (rel, name, isDir) => {
    const relU = rel.split(path.sep).join('/');
    return rules.some((r) => (!r.dirOnly || isDir) && r.re.test(r.byPath ? relU : name));
  };
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeName(name) {
  return String(name || 'Backup').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Backup';
}

function isInside(child, parent) {
  const c = path.resolve(child).toLowerCase();
  const p = path.resolve(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function setDir(set) {
  return path.join(set.dest, safeName(set.name));
}

/** Validate a backup set definition. Returns an error string or null. */
function validateSet(set) {
  if (!set.source || !set.dest) return 'Choose both a folder to back up and a destination.';
  if (isInside(set.dest, set.source)) return 'The destination can’t be inside the folder being backed up.';
  if (isInside(set.source, set.dest)) return 'The folder being backed up can’t be inside the destination.';
  return null;
}

/** Completed snapshots for a set, newest first: [{ name, path, manifest }] */
async function listSnapshots(set) {
  const dir = setDir(set);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return [];
  }
  const snaps = [];
  for (const e of entries) {
    if (!e.isDirectory() || !SNAP_RE.test(e.name)) continue;
    const p = path.join(dir, e.name);
    let manifest = null;
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(p, MANIFEST), 'utf8'));
    } catch (err) {
      continue; // not ours / incomplete
    }
    snaps.push({ name: e.name, path: p, manifest });
  }
  return snaps.sort((a, b) => (a.name < b.name ? 1 : -1));
}

/**
 * Run one backup. Returns a summary; never throws for per-file problems
 * (locked/unreadable files are listed in the manifest instead).
 */
async function runBackup(set, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const err = validateSet(set);
  if (err) throw new Error(err);
  await fsp.access(set.source).catch(() => {
    throw new Error(`Can't read the source folder: ${set.source}`);
  });
  const root = setDir(set);
  await fsp.mkdir(root, { recursive: true });

  const prev = (await listSnapshots(set))[0] || null;
  const name = stamp();
  const partial = path.join(root, `.partial-${name}`);
  const final = path.join(root, name);
  await fsp.mkdir(partial, { recursive: true });

  const stats = { files: 0, dirs: 0, copied: 0, linked: 0, bytesCopied: 0, totalBytes: 0, excluded: 0, excludedBytes: 0, errors: [] };
  const isExcluded = excludeMatcher(set.exclude);
  const maxBytes = Number(set.maxFileMB) > 0 ? Number(set.maxFileMB) * 1024 * 1024 : 0;
  const skipSystem = set.skipSystem !== false;
  const sourceIsDriveRoot = path.parse(path.resolve(set.source)).root.toLowerCase() === path.resolve(set.source).toLowerCase();
  const started = Date.now();
  let linkWorks = true;
  let lastReport = 0;
  const report = (current) => {
    const now = Date.now();
    if (now - lastReport < 200) return;
    lastReport = now;
    onProgress({ ...stats, errors: stats.errors.length, current });
  };
  const fail = (rel, e) => {
    if (stats.errors.length < 200) stats.errors.push({ path: rel, error: e.code || e.message });
  };

  // Iterative walk; a small pool copies files.
  const queue = [''];
  const fileJobs = [];
  while (queue.length) {
    if (isCancelled()) break;
    const rel = queue.pop();
    let entries;
    try {
      entries = await fsp.readdir(path.join(set.source, rel), { withFileTypes: true });
    } catch (e) {
      fail(rel || '.', e);
      continue;
    }
    await fsp.mkdir(path.join(partial, rel), { recursive: true });
    stats.dirs++;
    for (const ent of entries) {
      const lower = ent.name.toLowerCase();
      if (ALWAYS_SKIP.has(lower)) continue;
      const childRel = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isSymbolicLink()) continue; // never follow links/junctions out of the tree
      if (skipSystem && (SYSTEM_ANY.has(lower) || (!rel && sourceIsDriveRoot && SYSTEM_TOP.has(lower)))) continue;
      if (isExcluded(childRel, ent.name, ent.isDirectory())) {
        stats.excluded++;
        continue;
      }
      if (ent.isDirectory()) {
        if (set.skipCaches !== false && CACHE_DIRS.has(lower)) continue;
        queue.push(childRel);
      } else if (ent.isFile()) {
        fileJobs.push(childRel);
      }
    }
    // Process files in batches so memory stays flat on huge trees.
    if (fileJobs.length >= 256 || !queue.length) await drain();
  }
  await drain();

  async function drain() {
    const batch = fileJobs.splice(0, fileJobs.length);
    let i = 0;
    const worker = async () => {
      while (i < batch.length) {
        if (isCancelled()) return;
        const rel = batch[i++];
        await backupFile(rel);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
  }

  async function backupFile(rel) {
    const src = path.join(set.source, rel);
    const dst = path.join(partial, rel);
    let st;
    try {
      st = await fsp.stat(src);
    } catch (e) {
      return fail(rel, e);
    }
    if (maxBytes && st.size > maxBytes) {
      stats.excluded++;
      stats.excludedBytes += st.size;
      return;
    }
    stats.files++;
    stats.totalBytes += st.size;
    // Unchanged since the previous snapshot? Hard-link instead of copying.
    if (prev && linkWorks) {
      const old = path.join(prev.path, rel);
      try {
        const ost = await fsp.stat(old);
        if (ost.size === st.size && Math.abs(ost.mtimeMs - st.mtimeMs) < 2000) {
          await fsp.link(old, dst);
          stats.linked++;
          report(rel);
          return;
        }
      } catch (e) {
        if (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'ENOTSUP' || e.code === 'EINVAL') linkWorks = false;
        // ENOENT: new file — fall through and copy
      }
    }
    try {
      await fsp.copyFile(src, dst);
      await fsp.utimes(dst, st.atime, st.mtime); // keep times so the next run can compare
      stats.copied++;
      stats.bytesCopied += st.size;
    } catch (e) {
      fail(rel, e);
    }
    report(rel);
  }

  if (isCancelled()) {
    await fsp.rm(partial, { recursive: true, force: true }).catch(() => {});
    return { ok: false, cancelled: true, error: 'Backup cancelled.' };
  }

  const manifest = {
    app: 'Moondrive',
    set: { id: set.id, name: set.name },
    source: set.source,
    startedAt: started,
    finishedAt: Date.now(),
    previous: prev ? prev.name : null,
    hardLinks: linkWorks,
    ...stats,
    errors: stats.errors,
  };
  await fsp.writeFile(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 2));
  await fsp.rename(partial, final);

  // Retention: drop the oldest complete snapshots beyond `keep`.
  const keep = Math.max(1, Math.min(365, Number(set.keep) || 10));
  const snaps = await listSnapshots(set);
  const removed = [];
  for (const s of snaps.slice(keep)) {
    await fsp.rm(s.path, { recursive: true, force: true }).catch(() => {});
    removed.push(s.name);
  }
  // Leftovers from interrupted runs.
  for (const e of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() && e.name.startsWith('.partial-') && e.name !== `.partial-${name}`) {
      await fsp.rm(path.join(root, e.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  onProgress({ ...stats, errors: stats.errors.length, current: null, done: true });
  return {
    ok: true,
    snapshot: final,
    name,
    removed,
    ...stats,
    errors: stats.errors.length,
    ms: Date.now() - started,
    summary: `${stats.files} files · ${stats.copied} copied, ${stats.linked} unchanged${stats.excluded ? ` · ${stats.excluded} excluded` : ''}${stats.errors.length ? ` · ${stats.errors.length} couldn’t be read` : ''}`,
  };
}

module.exports = { runBackup, listSnapshots, validateSet, setDir, safeName, cleanExcludes, excludeMatcher, MANIFEST };
