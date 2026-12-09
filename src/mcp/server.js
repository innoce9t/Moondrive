'use strict';

/* ============================================================
   Moondrive MCP server (stdio, JSON-RPC 2.0, newline-delimited).

   Lets AI apps (Claude Desktop, Codex, Cursor, ...) ask about your drives
   using the scans Moondrive has saved. Read-only: it never moves, renames
   or deletes anything. Duplicate checks read file contents to compare them
   but don't change files.

   Launched by the AI app as:
     Moondrive.exe <this file>   with env ELECTRON_RUN_AS_NODE=1
   (or plain `node src/mcp/server.js` in development).
   ============================================================ */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ScanCache } = require('../main/scan-cache');
const { findDuplicates, findJunk } = require('../main/scanner');

const VERSION = (() => {
  try {
    return require('../../package.json').version;
  } catch (e) {
    return '0.0.0';
  }
})();

function userDataDir() {
  if (process.env.MOONDRIVE_USER_DATA) return process.env.MOONDRIVE_USER_DATA;
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
      : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'moondrive');
}

const DATA = userDataDir();
const cache = new ScanCache(path.join(DATA, 'scan-cache'));

function settings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA, 'moondrive-settings.json'), 'utf8'));
  } catch (e) {
    return {};
  }
}

const norm = (p) => path.resolve(String(p)).toLowerCase();
const isInside = (child, parent) => {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

function fmt(bytes) {
  if (!bytes) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

// Loaded scans stay in memory for the life of the server (keyed by root).
const loaded = new Map();

function savedIndex() {
  return Object.values(settings().savedScans || {}).sort((a, b) => b.savedAt - a.savedAt);
}

/** Load the saved scan whose root contains `target` (deepest root wins). */
async function scanFor(target) {
  const index = savedIndex();
  if (!index.length) throw new Error('Moondrive has no saved scans yet. Open Moondrive and scan a folder first.');
  let entry;
  if (target) {
    entry = index
      .filter((e) => isInside(target, e.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!entry) {
      throw new Error(`No saved scan covers ${target}. Saved scans: ${index.map((e) => e.path).join(', ')}`);
    }
  } else {
    const last = settings().lastOpenedScan;
    entry = (last && index.find((e) => norm(e.path) === norm(last))) || index[0];
  }
  const key = norm(entry.path);
  const hit = loaded.get(key);
  if (hit && hit.savedAt === entry.savedAt) return hit;
  const scan = await cache.load(entry.path);
  if (!scan) throw new Error(`The saved scan for ${entry.path} couldn't be read. Rescan it in Moondrive.`);
  const value = { ...scan, savedAt: entry.savedAt };
  loaded.set(key, value);
  return value;
}

function findNode(root, target) {
  if (!target || norm(root.path) === norm(target)) return root;
  let node = root;
  while (node) {
    const next = (node.children || []).find((c) => c.type === 'dir' && isInside(target, c.path));
    if (!next) return null;
    if (norm(next.path) === norm(target)) return next;
    node = next;
  }
  return null;
}

async function nodeFor(p) {
  const scan = await scanFor(p);
  const node = findNode(scan.root, p);
  if (!node) throw new Error(`${p} isn't in the saved scan of ${scan.root.path}.`);
  return { scan, node };
}

const age = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

// ---- Tools -----------------------------------------------------------------
const pathProp = { type: 'string', description: 'Folder path (optional — defaults to the folder last open in Moondrive).' };

const TOOLS = [
  {
    name: 'list_scans',
    description: 'List the folders/drives Moondrive has saved scans for, with size, file count and when they were scanned.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const idx = savedIndex();
      if (!idx.length) return 'No saved scans yet. Scan a folder in Moondrive first.';
      return idx.map((e) => `${e.path} — ${fmt(e.totalSize)}, ${(e.files || 0).toLocaleString()} files, scanned ${age(e.savedAt)}`).join('\n');
    },
  },
  {
    name: 'folder_summary',
    description: 'Size breakdown of a folder from the saved scan: its biggest subfolders and files, and space by file type.',
    inputSchema: { type: 'object', properties: { path: pathProp, limit: { type: 'number', description: 'Items to list (default 25).' } } },
    run: async ({ path: p, limit = 25 }) => {
      const { scan, node } = await nodeFor(p);
      const kids = (node.children || []).slice().sort((a, b) => b.size - a.size).slice(0, Math.min(200, limit));
      const lines = [
        `${node.path} — ${fmt(node.size)} (scan of ${scan.root.path}, ${age(scan.savedAt)})`,
        '',
        ...kids.map((c) => `${c.type === 'dir' ? '[dir] ' : '      '}${c.name} — ${fmt(c.size)}${c.type === 'dir' ? `, ${c.childCount || (c.children || []).length} items` : ''}`),
      ];
      if (node === scan.root && scan.stats && scan.stats.byCategory) {
        lines.push('', 'By type:');
        Object.entries(scan.stats.byCategory)
          .sort((a, b) => b[1].size - a[1].size)
          .forEach(([k, v]) => lines.push(`  ${k}: ${fmt(v.size)} in ${v.count.toLocaleString()} files`));
      }
      return lines.join('\n');
    },
  },
  {
    name: 'largest_files',
    description: 'The largest files under a folder, from the saved scan.',
    inputSchema: { type: 'object', properties: { path: pathProp, limit: { type: 'number', description: 'How many (default 25, max 200).' } } },
    run: async ({ path: p, limit = 25 }) => {
      const { node } = await nodeFor(p);
      const top = [];
      const n = Math.min(200, Math.max(1, limit));
      const stack = [node];
      while (stack.length) {
        const x = stack.pop();
        if (x.type === 'file') {
          if (top.length < n) top.push(x);
          else if (x.size > top[top.length - 1].size) top[top.length - 1] = x;
          else continue;
          top.sort((a, b) => b.size - a.size);
        } else if (x.children) for (const c of x.children) stack.push(c);
      }
      return top.map((f) => `${fmt(f.size).padStart(9)}  ${f.path}`).join('\n') || 'No files.';
    },
  },
  {
    name: 'search_files',
    description: 'Find files or folders by name (case-insensitive substring, or a glob with * and ?) in the saved scan.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Name text or glob, e.g. "invoice" or "*.mp4".' }, path: pathProp, limit: { type: 'number' } },
      required: ['query'],
    },
    run: async ({ query, path: p, limit = 50 }) => {
      const { node } = await nodeFor(p);
      const q = String(query || '').toLowerCase();
      const re = /[*?]/.test(q)
        ? new RegExp(`^${q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
        : null;
      const out = [];
      const stack = [node];
      while (stack.length && out.length < Math.min(500, limit)) {
        const x = stack.pop();
        const name = String(x.name || '').toLowerCase();
        if (x !== node && (re ? re.test(name) : name.includes(q))) out.push(x);
        if (x.children) for (const c of x.children) stack.push(c);
      }
      return out.map((x) => `${x.type === 'dir' ? '[dir] ' : ''}${x.path} — ${fmt(x.size)}`).join('\n') || 'No matches.';
    },
  },
  {
    name: 'find_junk',
    description: 'Caches, temp files and build artifacts under a folder that are usually safe to remove (from the saved scan).',
    inputSchema: { type: 'object', properties: { path: pathProp } },
    run: async ({ path: p }) => {
      const { node } = await nodeFor(p);
      const j = findJunk(node);
      const lines = [`About ${fmt(j.totalSize)} of junk in ${j.totalCount} items:`];
      for (const g of j.groups) {
        lines.push(`\n${g.label || g.name} — ${fmt(g.size || g.totalSize || 0)}`);
        (g.items || []).slice(0, 15).forEach((i) => lines.push(`  ${fmt(i.size).padStart(9)}  ${i.path}`));
      }
      return lines.join('\n');
    },
  },
  {
    name: 'find_duplicates',
    description: 'Find duplicate files under a folder (compares file contents; read-only). Checks the biggest candidates first and stops after the time limit.',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, seconds: { type: 'number', description: 'Time limit in seconds (default 30, max 120).' } },
    },
    run: async ({ path: p, seconds = 30 }) => {
      const { node } = await nodeFor(p);
      const r = await findDuplicates(node, { timeBudgetMs: Math.min(120, Math.max(5, seconds)) * 1000, maxGroups: 40 });
      const wasted = r.groups.reduce((s, g) => s + g.wasted, 0);
      const lines = [
        `${r.totalGroups} duplicate groups; top ${r.groups.length} waste ${fmt(wasted)}. Checked ${r.checked} of ${r.candidates} candidate files${r.partial ? ' (stopped at the time limit)' : ''}.`,
      ];
      r.groups.forEach((g) => {
        lines.push(`\n${g.count} copies × ${fmt(g.size)} (${fmt(g.wasted)} wasted):`);
        g.files.forEach((f) => lines.push(`  ${f.path}`));
      });
      return lines.join('\n');
    },
  },
  {
    name: 'scan_history',
    description: 'How a folder’s size changed across past Moondrive scans.',
    inputSchema: { type: 'object', properties: { path: pathProp } },
    run: async ({ path: p }) => {
      const hist = (settings().scanHistory || []).filter((h) => !p || norm(h.path) === norm(p));
      if (!hist.length) return 'No scan history for that folder.';
      return hist
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 50)
        .map((h) => `${new Date(h.timestamp).toLocaleString()}  ${h.path}  ${fmt(h.totalSize)}  ${h.files.toLocaleString()} files`)
        .join('\n');
    },
  },
];

// ---- JSON-RPC over stdio -----------------------------------------------------
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params = {} } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const error = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'moondrive', version: VERSION },
        instructions:
          'Moondrive answers questions about the user’s disks from scans saved in the Moondrive app (sizes, largest files, junk, duplicates, history). It is read-only. If a folder has no saved scan, ask the user to scan it in Moondrive.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return error(-32602, `Unknown tool: ${params.name}`);
      try {
        const text = await tool.run(params.arguments || {});
        return reply({ content: [{ type: 'text', text: String(text) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default:
      if (method && method.startsWith('notifications/')) return undefined;
      return error(-32601, `Method not found: ${method}`);
  }
}

let buf = '';
const pending = new Set();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const job = handle(msg)
      .catch((e) => send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: e.message } }))
      .finally(() => pending.delete(job));
    pending.add(job);
  }
});
// Finish in-flight requests before exiting when the client closes stdin.
process.stdin.on('end', () => Promise.allSettled([...pending]).then(() => process.exit(0)));
// Logs must never go to stdout (that's the protocol channel).
console.log = (...a) => process.stderr.write(`${a.join(' ')}\n`);
