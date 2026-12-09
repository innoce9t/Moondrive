'use strict';

/**
 * Windows fast-path scanner.
 *
 * Node has no bulk "list directory with sizes" call, so the portable scanner
 * must lstat() every file — on NTFS that is an open + query + close per file,
 * and it is funnelled through libuv's small thread pool. Windows' own
 * FindFirstFileEx already returns size and timestamps for every entry in the
 * directory listing, so a tiny native enumerator (win-fast-scan.ps1, compiled
 * once to a cached DLL) walks the tree and streams a line protocol back. That
 * is typically several times faster than per-file stat.
 *
 * Produces the exact same { root, stats, cancelled } shape as ScanSession, so
 * it is a drop-in replacement. Any failure to start falls back to ScanSession.
 *
 * Differences vs. ScanSession: allocated size = logical size, and hardlinks
 * cannot be detected from a directory listing (rare on Windows).
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const { categorize, extensionOf, SKIP_DIR_NAMES } = require('./scanner');

// Same bounded top-K helper the main scanner uses, kept local to avoid
// exporting internals.
class TopK {
  constructor(cap) {
    this.cap = cap;
    this.a = [];
    this.min = 0;
  }
  add(path, size) {
    const a = this.a;
    if (a.length < this.cap) {
      a.push({ path, size });
      if (a.length === this.cap) this._recalc();
    } else if (size > this.min) {
      // Replace the current minimum (linear scan is fine: cap is small and
      // replacements become rare quickly).
      let mi = 0;
      for (let i = 1; i < a.length; i++) if (a[i].size < a[mi].size) mi = i;
      a[mi] = { path, size };
      this._recalc();
    }
  }
  _recalc() {
    let m = Infinity;
    for (const it of this.a) if (it.size < m) m = it.size;
    this.min = m;
  }
  sorted() {
    return this.a.slice().sort((x, y) => y.size - x.size);
  }
}

function resolveScript() {
  // Inside a packaged asar the .ps1 must be read from the unpacked copy.
  const p = path.join(__dirname, 'win-fast-scan.ps1');
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

class WinFastScanSession {
  /**
   * @param {string} rootPath
   * @param {object} opts  same options as ScanSession, plus `cacheDir` for the DLL
   */
  constructor(rootPath, opts = {}) {
    this.rootPath = path.resolve(rootPath);
    this.onProgress = opts.onProgress || (() => {});
    this.onSubtree = opts.onSubtree || (() => {});
    this.followSymlinks = !!opts.followSymlinks;
    this.skipSystemPaths = opts.skipSystemPaths !== false;
    this.cacheDir = opts.cacheDir || require('os').tmpdir();
    this.cancelled = false;
    this.child = null;
  }

  cancel() {
    this.cancelled = true;
    if (this.child) {
      try {
        this.child.kill();
      } catch (e) {
        /* ignore */
      }
    }
  }

  run() {
    return new Promise((resolve, reject) => {
      let st;
      try {
        st = fs.statSync(this.rootPath);
      } catch (e) {
        reject(new Error(`Cannot access ${this.rootPath}`));
        return;
      }
      if (!st.isDirectory()) {
        reject(new Error(`${this.rootPath} is not a folder`));
        return;
      }

      const stats = {
        files: 0,
        dirs: 0,
        totalSize: 0,
        totalAllocated: 0,
        errors: 0,
        reused: 0,
        byCategory: {},
        largest: [],
      };
      const top = new TopK(200);
      const nodes = new Map(); // id -> dir node (only while open)
      let root = null;

      const skip = this.skipSystemPaths ? [...SKIP_DIR_NAMES].join('|') : '';
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolveScript(),
        '-Root',
        this.rootPath,
        '-DllPath',
        path.join(this.cacheDir, 'moondrive-fastscan-v2.dll'),
        '-SkipNames',
        skip || '|',
        '-FollowLinks',
        this.followSymlinks ? '1' : '0',
      ];

      const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;

      let lastEmit = 0;
      const emit = (force) => {
        const now = Date.now();
        if (!force && now - lastEmit < 120) return;
        lastEmit = now;
        this.onProgress({
          files: stats.files,
          dirs: stats.dirs,
          totalSize: stats.totalSize,
          errors: stats.errors,
          reused: 0,
        });
      };

      const handleLine = (line) => {
        const t = line.charCodeAt(0);
        if (t === 70 /* F */) {
          // F parent size mtime atime name
          const a = line.indexOf('\t', 2);
          const b = line.indexOf('\t', a + 1);
          const c = line.indexOf('\t', b + 1);
          const d = line.indexOf('\t', c + 1);
          const parent = nodes.get(+line.slice(2, a));
          if (!parent) return;
          const size = +line.slice(a + 1, b);
          const name = line.slice(d + 1);
          const ext = extensionOf(name);
          const category = categorize(ext);
          const filePath = parent.path.endsWith(path.sep) ? parent.path + name : parent.path + path.sep + name;
          parent.children.push({
            name,
            path: filePath,
            type: 'file',
            size,
            ext,
            category,
            mtimeMs: +line.slice(b + 1, c),
            atimeMs: +line.slice(c + 1, d),
            allocSize: size,
          });
          stats.files++;
          stats.totalSize += size;
          stats.totalAllocated += size;
          const cat = stats.byCategory[category] || (stats.byCategory[category] = { count: 0, size: 0 });
          cat.count++;
          cat.size += size;
          top.add(filePath, size);
        } else if (t === 68 /* D */) {
          // D id parent mtime name
          const a = line.indexOf('\t', 2);
          const b = line.indexOf('\t', a + 1);
          const c = line.indexOf('\t', b + 1);
          const id = +line.slice(2, a);
          const parentId = +line.slice(a + 1, b);
          const name = line.slice(c + 1);
          let node;
          if (parentId < 0) {
            node = {
              name: path.basename(this.rootPath) || this.rootPath,
              path: this.rootPath,
              type: 'dir',
              size: 0,
              ext: '',
              category: 'folder',
              mtimeMs: st.mtimeMs,
              childCount: 0,
              children: [],
            };
            root = node;
          } else {
            const parent = nodes.get(parentId);
            if (!parent) return;
            node = {
              name,
              path: parent.path.endsWith(path.sep) ? parent.path + name : parent.path + path.sep + name,
              type: 'dir',
              size: 0,
              ext: '',
              category: 'folder',
              mtimeMs: +line.slice(b + 1, c),
              childCount: 0,
              children: [],
              _parent: parent,
            };
          }
          nodes.set(id, node);
          stats.dirs++;
        } else if (t === 69 /* E */) {
          const id = +line.slice(2);
          const node = nodes.get(id);
          if (!node) return;
          nodes.delete(id);
          // All descendants are final: aggregate, sort and attach to parent.
          let size = 0;
          for (const c of node.children) size += c.size;
          node.size = size;
          node.childCount = node.children.length;
          node.children.sort((x, y) => y.size - x.size);
          const parent = node._parent;
          if (parent) {
            delete node._parent;
            parent.children.push(node);
            if (parent === root) this.onSubtree(node);
          }
          emit(false);
        } else if (t === 88 /* X */) {
          const node = nodes.get(+line.slice(2));
          if (node) node.error = true;
          stats.errors++;
        }
      };

      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let start = 0;
        let nl;
        while ((nl = buf.indexOf('\n', start)) !== -1) {
          if (nl > start) handleLine(buf.slice(start, nl));
          start = nl + 1;
        }
        buf = buf.slice(start);
      });

      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        if (stderr.length < 4000) stderr += d;
      });

      child.on('error', (e) => reject(e));
      child.on('close', (code) => {
        this.child = null;
        if (buf) handleLine(buf);
        if (!root) {
          reject(new Error(stderr.trim() || `Fast scanner exited with code ${code}`));
          return;
        }
        // On cancel, close any directories left open so totals stay coherent.
        if (nodes.size) {
          const open = [...nodes.values()].sort((a, b) => depthOf(b) - depthOf(a));
          for (const n of open) {
            let size = 0;
            for (const c of n.children) size += c.size;
            n.size = size;
            n.childCount = n.children.length;
            n.children.sort((x, y) => y.size - x.size);
            if (n._parent) {
              n._parent.children.push(n);
              delete n._parent;
            }
          }
          nodes.clear();
        }
        if (!this.cancelled && code !== 0) {
          // Partial output with a non-zero exit: keep what we have but count it.
          stats.errors++;
        }
        stats.largest = top.sorted();
        emit(true);
        resolve({ root, stats, cancelled: this.cancelled });
      });
    });
  }
}

function depthOf(n) {
  let d = 0;
  while (n._parent) {
    d++;
    n = n._parent;
  }
  return d;
}

module.exports = { WinFastScanSession };
