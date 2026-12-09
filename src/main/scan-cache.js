'use strict';

/**
 * Saved scans. A finished scan is written to disk so reopening the app (or a
 * folder) shows its results instantly instead of rescanning.
 *
 * The tree is stored compactly — paths, extensions, categories, child counts
 * and folder sizes are all derivable, so they are rebuilt on load rather than
 * stored — then gzipped. 440k files ≈ a few MB on disk.
 *
 *   file node: [name, size, mtimeMs, atimeMs, allocSize?]
 *   dir node:  [name, mtimeMs, [children...], error?]
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');

const { categorize, extensionOf } = require('./scanner');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const FORMAT = 1;

function encodeNode(n) {
  if (n.type === 'dir') {
    const kids = (n.children || []).map(encodeNode);
    return n.error ? [n.name, n.mtimeMs || 0, kids, 1] : [n.name, n.mtimeMs || 0, kids];
  }
  const alloc = n.allocSize != null && n.allocSize !== n.size ? n.allocSize : undefined;
  const a = [n.name, n.size, n.mtimeMs || 0, n.atimeMs || 0];
  if (alloc !== undefined) a.push(alloc);
  return a;
}

function decodeNode(a, parentPath, isRoot, rootPath) {
  const name = a[0];
  const nodePath = isRoot ? rootPath : parentPath.endsWith(path.sep) ? parentPath + name : parentPath + path.sep + name;
  if (Array.isArray(a[2])) {
    const children = a[2].map((c) => decodeNode(c, nodePath, false));
    let size = 0;
    for (const c of children) size += c.size;
    const node = {
      name,
      path: nodePath,
      type: 'dir',
      size,
      ext: '',
      category: 'folder',
      mtimeMs: a[1],
      childCount: children.length,
      children,
    };
    if (a[3]) node.error = true;
    return node;
  }
  const ext = extensionOf(name);
  return {
    name,
    path: nodePath,
    type: 'file',
    size: a[1],
    ext,
    category: categorize(ext),
    mtimeMs: a[2],
    atimeMs: a[3],
    allocSize: a.length > 4 ? a[4] : a[1],
  };
}

class ScanCache {
  constructor(dir) {
    this.dir = dir;
  }

  fileFor(rootPath) {
    const key = crypto.createHash('sha1').update(path.resolve(rootPath).toLowerCase()).digest('hex').slice(0, 16);
    return path.join(this.dir, `scan-${key}.json.gz`);
  }

  /** The scan before the current one (kept so "What changed" can compare). */
  prevFileFor(rootPath) {
    return this.fileFor(rootPath).replace(/\.json\.gz$/, '.prev.json.gz');
  }

  /**
   * Serialize + gzip a scan result to disk. Returns the file path.
   * `rotate`: this is a new scan (not a re-save after an edit), so the
   * previous saved scan is kept as the comparison baseline.
   */
  async save(result, meta = {}, { rotate = false } = {}) {
    const root = result.root;
    const payload = JSON.stringify({
      format: FORMAT,
      rootPath: root.path,
      savedAt: Date.now(),
      meta,
      stats: result.stats,
      tree: encodeNode(root),
    });
    const buf = await gzip(payload, { level: 6 });
    await fsp.mkdir(this.dir, { recursive: true });
    const file = this.fileFor(root.path);
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, buf);
    if (rotate) {
      await fsp.rename(file, this.prevFileFor(root.path)).catch(() => {}); // no earlier scan yet
    }
    await fsp.rename(tmp, file);
    return { file, bytes: buf.length };
  }

  /** Load a saved scan; returns { root, stats, cancelled:false, savedAt } or null. */
  async load(rootPath, { previous = false } = {}) {
    const file = previous ? this.prevFileFor(rootPath) : this.fileFor(rootPath);
    let buf;
    try {
      buf = await fsp.readFile(file);
    } catch (e) {
      return null;
    }
    try {
      const data = JSON.parse((await gunzip(buf)).toString('utf8'));
      if (data.format !== FORMAT) return null;
      const root = decodeNode(data.tree, '', true, data.rootPath);
      return { root, stats: data.stats, cancelled: false, savedAt: data.savedAt, meta: data.meta || {} };
    } catch (e) {
      return null; // corrupt / partial file — treat as no cache
    }
  }

  async remove(rootPath) {
    for (const f of [this.fileFor(rootPath), this.prevFileFor(rootPath)]) {
      try {
        await fsp.unlink(f);
      } catch (e) {
        /* already gone */
      }
    }
  }
}

module.exports = { ScanCache };
