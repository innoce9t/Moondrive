// Runs the real app on a throwaway demo folder and checks that its features work.
//   node scripts/smoke-test.mjs <moondrive.exe>            the GitHub version, with its own settings folder
//   node scripts/smoke-test.mjs <moondrive.exe> --store    the installed Store package (its alias). Writes test
//                                                          data to the real profile, so only for build machines.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = path.resolve(process.argv[2]);
const store = process.argv.includes('--store');
if (store && !process.env.CI) throw new Error('--store changes the real profile; run it on a build machine.');
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'moondrive-test-')));
const demo = path.join(dir, 'demo');
const dest = path.join(dir, 'backups');
const data = store ? path.join(process.env.APPDATA, 'moondrive') : path.join(dir, 'data');
const claude = path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json');
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
fs.mkdirSync(dest);
fs.mkdirSync(data, { recursive: true });
execFileSync(process.execPath, [path.join(import.meta.dirname, 'make-demo-folder.js'), demo]);
fs.writeFileSync(path.join(data, 'moondrive-settings.json'), JSON.stringify({ allowedFolders: [demo], autoUpdate: false, keepInTray: false }));
if (store) {
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, '{"mcpServers":{}}');
  execFileSync('reg', ['add', `${RUN}\\Run`, '/v', 'MoondriveTest', '/d', 'notepad.exe', '/f']);
}

const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' };
if (!store) env.MOONDRIVE_USER_DATA = data;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, tries = 80) => {
  for (let i = 0; i < tries; i++) {
    const v = await f();
    if (v) return v;
    await sleep(250);
  }
};
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`, ok ? '' : JSON.stringify(detail)?.slice(0, 500));
};

const app = spawn(exe, [], { env, stdio: 'ignore' });
try {
  const page = await until(() => fetch('http://127.0.0.1:9333/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null));
  check('window opens', !!page);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const waiting = {};
  const errors = [];
  let id = 0;
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id) waiting[d.id]?.(d);
    else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description);
  };
  const cdp = (method, params = {}) => new Promise((r) => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => (await cdp('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression })).result.result.value;
  const call = (channel, ...args) => evaluate(`window.__TAURI__.core.invoke('ipc', { channel: ${JSON.stringify(channel)}, args: ${JSON.stringify(args)} }).catch((e) => ({ ERR: String(e) }))`);
  await cdp('Runtime.enable');
  await sleep(1500);

  const info = await call('system:info');
  check('knows which version it is', info.store === store, info);
  await call('scan:start', demo);
  const saved = await until(async () => { const l = await call('scan:savedList'); return l.length && l; });
  check('scan and save', saved?.[0]?.files > 0, saved);
  let r = await call('scan:start', 'C:\\Windows');
  check('refuses a folder it was not given', !!r.ERR, r);
  r = await call('scan:duplicates');
  check('duplicates', r.groups?.length > 0, r);
  r = await call('scan:junk');
  check('junk', !r.ERR, r);
  r = await call('scan:search', { query: 'invoice' });
  check('search', r.results?.length > 0, r);
  await call('fs:createFolder', { parent: demo, name: 'New' });
  const file = fs.readdirSync(demo).find((n) => n.endsWith('.txt'));
  r = await call('fs:move', { from: path.join(demo, file), to: path.join(demo, 'New', file) });
  check('create folder and move', fs.existsSync(path.join(demo, 'New', file)), r);
  r = await call('fs:move', { from: path.join(demo, 'New', file), to: path.join(dest, file) });
  check('refuses to move outside', !!r.ERR && !fs.existsSync(path.join(dest, file)), r);
  r = await call('fs:trash', dest);
  check('refuses to delete outside', !!r.ERR && fs.existsSync(dest), r);
  const junk = path.join(demo, 'moondrive-smoke-test.tmp');
  fs.writeFileSync(junk, 'x');
  r = await call('fs:trash', junk);
  check('delete to Recycle Bin', r.ok && !fs.existsSync(junk), r);
  await call('scan:start', demo);
  check('what changed', !!(await until(async () => (await call('changes:summary'))?.ok)));
  r = await call('backups:save', { name: 'test', source: demo, dest, schedule: { enabled: false }, keep: 3 });
  const backup = r.backups?.[0];
  await call('backups:run', backup?.id);
  r = await until(async () => { const s = await call('backups:snapshots', backup?.id); return s.length && s; });
  check('backup', r?.[0]?.files > 0 && r[0].errors === 0, r);
  r = await call('activity:list', {});
  check('activity log', JSON.stringify(r).includes('"backup"'), r);
  r = await call('ai:providers');
  check('AI providers', !r.ERR, r);
  r = await call('apps:list');
  check('installed apps', r.items?.length > 0, r);
  r = await call('startup:list');
  check('startup apps', !r.ERR && !r.error, r);

  if (store) {
    const text = await evaluate(`[...document.querySelectorAll('.setting-card')].find((c) => c.querySelector('.about-version')).textContent`);
    check('About says the Store updates it', text.includes('Updates come from the Microsoft Store'), text);
    r = await call('update:install');
    check('its own updater is off', r.ok === false && r.error.includes('Store'), r);
    r = await call('settings:set', { key: 'startWithWindows', value: true });
    check('start with Windows on', r.startWithWindows === true, r);
    r = await call('settings:set', { key: 'startWithWindows', value: false });
    check('start with Windows off', r.startWithWindows === false, r);
    r = await call('startup:set', { entry: { name: 'MoondriveTest', location: 'HKU\\x\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run' }, enable: false });
    let seen = '';
    try { seen = execFileSync('reg', ['query', `${RUN}\\Explorer\\StartupApproved\\Run`, '/v', 'MoondriveTest'], { encoding: 'utf8' }); } catch { /* not there */ }
    check('startup change reaches Windows', r.ok && /0300000000/.test(seen), { r, seen });
    r = await call('mcp:addToClaude');
    const cfg = JSON.parse(fs.readFileSync(claude, 'utf8'));
    check('Add to Claude reaches Claude', r.ok && !!cfg.mcpServers.moondrive, { r, cfg });
  } else {
    r = await call('update:check');
    check('update check', r.ok, r);
  }
  check('no script errors', !errors.length, errors);

  // The MCP server must see the scans the window saved.
  const launch = (await call('mcp:info')).launch;
  const mcp = spawn(launch.command, launch.args, { env });
  let out = '';
  mcp.stdout.on('data', (d) => (out += d));
  mcp.on('error', (e) => (out += e));
  const send = (m) => mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ id: 2, method: 'tools/list' });
  await until(() => out.includes('"tools":['), 40);
  const tool = out.match(/"name":"(list_\w+)"/)?.[1];
  send({ id: 3, method: 'tools/call', params: { name: tool, arguments: {} } });
  await until(() => out.includes('"id":3'), 40);
  check('MCP server lists the saved scan', out.split('\n').some((l) => l.includes('"id":3') && l.includes('demo')), out.slice(-600));
  mcp.kill();
} catch (e) {
  check('test run', false, String(e.stack));
} finally {
  app.kill();
}
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
