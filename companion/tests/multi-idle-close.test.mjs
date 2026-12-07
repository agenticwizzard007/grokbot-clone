// Cloud VM (--multi): an idle Bot's browser closes to save memory and reopens on its next use, with its logins.
// Real companion, Xvfb, Chrome and Playwright MCP; the Swarm server is a fake WebSocket peer. Short test-only
// idle windows (SWARM_BROWSER_IDLE_CLOSE_MIN, SWARM_BROWSER_IDLE_SWEEP_SEC) instead of the real 10 minutes.
// Needs Linux with Xvfb, xdotool, ImageMagick and Chrome. Skipped otherwise.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { descendantPids, findPlaywrightMcp } from '../swarm-companion.mjs';

const script = new URL('../swarm-companion.mjs', import.meta.url).pathname;
const have = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const ready = process.platform === 'linux' && ['Xvfb', 'xdotool', 'import'].every(have)
  && ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].some(have)
  && !!findPlaywrightMcp({ moduleUrl: new URL('../swarm-companion.mjs', import.meta.url).href });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 20000, details = () => '') {
  const end = Date.now() + timeout;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out. ${details()}`); await sleep(50); }
}
const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const cmdline = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return []; } };
const environ = (pid) => { try { return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])); } catch { return {}; } };

/** Running Bot browsers under this companion: botId -> { pid, display }. */
function chromes(rootPid) {
  const out = {};
  for (const pid of new Set([rootPid, ...descendantPids(rootPid)])) {
    const args = cmdline(pid);
    const dir = args.find((a) => a.startsWith('--user-data-dir='))?.slice(16);
    if (!dir || !args.some((a) => a.startsWith('--remote-debugging-port=')) || args.join(' ').includes('--type=')) continue;
    out[path.basename(dir)] = { pid, display: environ(pid).DISPLAY };
  }
  return out;
}

test('idle Bot browsers close to save memory, keep their logins, and reopen on use', { skip: !ready && 'needs Linux, Xvfb, xdotool, ImageMagick, Chrome and Playwright MCP', timeout: 300000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-idle-'));
  const procs = [];
  const site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const bot = u.searchParams.get('bot') ?? '';
    if (u.pathname === '/set') res.setHeader('set-cookie', `owner=${bot}; Path=/; Max-Age=3600`);
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Bot ${bot}</title><h1>Bot ${bot}</h1>`);
  });
  const sockets = [];
  const wss = new WebSocketServer({ server: site });
  wss.on('connection', (socket) => {
    const c = { socket, pending: new Map(), browsers: { bots: [], closed: [] } };
    sockets.push(c);
    socket.on('message', (raw, binary) => {
      if (binary) return;
      const m = JSON.parse(raw.toString());
      if (m.type === 'hello') { c.hello = m; socket.send(JSON.stringify({ type: 'welcome', protocol: 1, mode: 'multi' })); return; }
      if (m.event === 'browsers') { c.browsers = { bots: m.bots, closed: m.closed ?? [] }; return; }
      if (m.event) return;
      const p = c.pending.get(m.id);
      if (p) { c.pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(m.error)) : p.resolve(m.result); }
    });
  });
  t.after(async () => {
    for (const p of procs.reverse()) { try { process.kill(p.pid, 'SIGINT'); } catch { /* gone */ } }
    await sleep(2000);
    spawnSync('pkill', ['-KILL', '-f', '--', root]);
    for (const { socket } of sockets) socket.terminate();
    wss.close();
    await new Promise((r) => site.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}`;
  let id = 0;
  const rpc = (c, method, params, timeoutMs = 90000) => new Promise((resolve, reject) => {
    const rid = ++id;
    const timer = setTimeout(() => { c.pending.delete(rid); reject(new Error(`${method} timed out`)); }, timeoutMs);
    c.pending.set(rid, { resolve, reject, timer });
    c.socket.send(JSON.stringify({ id: rid, method, params }));
  });
  const browser = async (c, botId, tool, args = {}) => { const r = await rpc(c, 'browser', { botId, tool, args }); assert.equal(r.isError, false, text(r)); return r; };
  const cookie = async (c, botId) => text(await browser(c, botId, 'browser_evaluate', { function: '() => document.cookie' })).match(/### Result\n([\s\S]*?)(?:\n### |$)/)?.[1]?.trim();
  async function launch(name, env, args = []) {
    const before = sockets.length;
    let logs = '';
    const token = path.join(root, `${name}.token`);
    fs.writeFileSync(token, 'test-token', { mode: 0o600 });
    const child = spawn(process.execPath, [script, '--server', url, '--token-file', token, '--multi', '--no-sandbox', '--data-dir', path.join(root, name),
      '--screen-width', '1024', '--screen-height', '700', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SWARM_FFMPEG: 'swarm-no-ffmpeg', ...env } });
    procs.push(child);
    child.stdout.on('data', (d) => { logs += d; });
    child.stderr.on('data', (d) => { logs += d; });
    const c = await until(() => sockets.slice(before).find((s) => s.hello), 20000, () => logs);
    return { c, child, logs: () => logs, profiles: path.join(root, name, 'profiles') };
  }

  // Idle window 3 s, checked every 0.5 s; no memory-pressure closing in this companion.
  const vm = await launch('idle', { SWARM_BROWSER_IDLE_CLOSE_MIN: '0.05', SWARM_BROWSER_IDLE_SWEEP_SEC: '0.5', SWARM_BROWSER_MIN_FREE_MB: '0' });
  const { c } = vm;
  const IDLE = 3000;

  await t.test('an idle Bot browser closes; another Bot that keeps working is untouched', async () => {
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/set?bot=A` });
    await browser(c, 'bot-b', 'browser_navigate', { url: `${url}/set?bot=B` });
    const before = chromes(vm.child.pid);
    assert.ok(before['bot-a'] && before['bot-b'], JSON.stringify(before));
    // Bot B keeps working (a screenshot each second); Bot A does nothing.
    const end = Date.now() + IDLE + 2500;
    while (Date.now() < end) { await rpc(c, 'screenshot', { botId: 'bot-b' }); await sleep(1000); }
    await until(() => !chromes(vm.child.pid)['bot-a'], 10000, () => vm.logs());
    const after = chromes(vm.child.pid);
    assert.equal(after['bot-b']?.pid, before['bot-b'].pid, "Bot B's Chrome keeps running");
    assert.equal(after['bot-b']?.display, before['bot-b'].display, "Bot B's display is unchanged");
    assert.ok(fs.existsSync(path.join(vm.profiles, 'bot-a', 'Default')), "Bot A's profile is kept");
    await until(() => c.browsers.closed.some((x) => x.botId === 'bot-a') && !c.browsers.bots.includes('bot-a') && c.browsers.bots.includes('bot-b'));
    assert.ok(c.browsers.closed.find((x) => x.botId === 'bot-a').lastUsedAt > 0, 'the closed Bot keeps its last use time');
    assert.equal(await cookie(c, 'bot-b'), '"owner=B"', "Bot B's cookie is intact");
  });

  await t.test('watching or a thumbnail never reopens a closed browser', async () => {
    await assert.rejects(rpc(c, 'screencast.start', { botId: 'bot-a', mode: 'watch' }), /closed/);
    await assert.rejects(rpc(c, 'screenshot', { botId: 'bot-a', viewer: true }), /closed/);
    await assert.rejects(rpc(c, 'screenshot', { botId: 'bot-a', peek: true }), /closed/);
    await sleep(500);
    assert.ok(!chromes(vm.child.pid)['bot-a'], 'no Chrome was started for the closed Bot');
  });

  await t.test("the Bot's next browser call reopens it, still signed in", async () => {
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/?bot=A` });
    assert.equal(await cookie(c, 'bot-a'), '"owner=A"', 'the login survived the idle close');
    assert.ok(chromes(vm.child.pid)['bot-a']);
    await until(() => c.browsers.bots.includes('bot-a') && !c.browsers.closed.some((x) => x.botId === 'bot-a'));
  });

  await t.test('an active or parked agent lease keeps Chrome warm between calls', async () => {
    const before = chromes(vm.child.pid)['bot-a'];
    c.socket.send(JSON.stringify({method:'browser.keepalive',params:{botIds:['bot-a']}}));
    await sleep(IDLE + 2500);
    assert.equal(chromes(vm.child.pid)['bot-a']?.pid,before.pid);
    // Reset still closes a leased browser and clears its lease.
    await rpc(c, 'close', {botId:'bot-a'});
    await browser(c,'bot-a','browser_navigate',{url:`${url}/?bot=A`});
  });

  await t.test('a Watch in progress keeps the browser open', async () => {
    await rpc(c, 'screencast.start', { botId: 'bot-a', mode: 'watch' });
    await sleep(IDLE + 2500);
    assert.ok(chromes(vm.child.pid)['bot-a'], 'watched: still open');
    await rpc(c, 'screencast.stop', { botId: 'bot-a' });
    await until(() => !chromes(vm.child.pid)['bot-a'], IDLE + 10000, () => vm.logs());
  });

  await t.test('a running background job keeps the browser open', async () => {
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/?bot=A` });
    await rpc(c, 'job.start', { botId: 'bot-a', jobId: 'job-keep', command: 'sleep 60' });
    await sleep(IDLE + 2500);
    assert.ok(chromes(vm.child.pid)['bot-a'], 'job running: still open');
    await rpc(c, 'job.cancel', { botId: 'bot-a', jobId: 'job-keep' });
    await until(() => !chromes(vm.child.pid)['bot-a'], IDLE + 10000, () => vm.logs());
  });

  await t.test('a request in flight keeps the browser open', async () => {
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/?bot=A` });
    // A shell command on the Bot's screen that lasts longer than the idle window.
    const long = rpc(c, 'shell', { botId: 'bot-a', command: 'sleep 5', timeout: 20 });
    await sleep(IDLE + 1500);
    assert.ok(chromes(vm.child.pid)['bot-a'], 'request in flight: still open');
    await long;
    await until(() => !chromes(vm.child.pid)['bot-a'], IDLE + 10000, () => vm.logs());
  });

  await t.test('Reset (close) forgets a closed browser in the list', async () => {
    await until(() => c.browsers.closed.some((x) => x.botId === 'bot-a'));
    await rpc(c, 'close', { botId: 'bot-a' });
    await until(() => !c.browsers.closed.some((x) => x.botId === 'bot-a'));
  });

  await t.test('low memory: the least recently used idle browser closes before another opens', async () => {
    // No idle-time closing here; free memory comes from a fake meminfo file.
    const meminfo = path.join(root, 'meminfo');
    fs.writeFileSync(meminfo, 'MemTotal: 2097152 kB\nMemAvailable: 3000000 kB\n');
    const lru = await launch('lru', { SWARM_BROWSER_IDLE_CLOSE_MIN: '0', SWARM_MEMINFO: meminfo, SWARM_BROWSER_MIN_FREE_MB: '400', SWARM_BROWSER_LRU_MIN_IDLE_SEC: '1' });
    const open = async (bot) => { await browser(lru.c, bot, 'browser_navigate', { url: `${url}/?bot=${bot}` }); };
    await open('bot-1');
    await sleep(300);
    await open('bot-2');
    await sleep(300);
    await open('bot-3');
    await rpc(lru.c, 'screencast.start', { botId: 'bot-1', mode: 'watch' }); // bot-1 is watched: never closed for memory
    await sleep(1500);
    await rpc(lru.c, 'screenshot', { botId: 'bot-3' }); // bot-3 used recently
    fs.writeFileSync(meminfo, 'MemTotal: 2097152 kB\nMemAvailable: 150000 kB\n'); // about 146 MB free
    await open('bot-4');
    const now = chromes(lru.child.pid);
    assert.ok(now['bot-1'], 'the watched browser stays open');
    assert.ok(!now['bot-2'], 'the least recently used unwatched idle browser was closed');
    assert.ok(now['bot-3'], 'only one browser was closed');
    assert.ok(now['bot-4'], 'the new browser opened');
    await until(() => lru.c.browsers.closed.some((x) => x.botId === 'bot-2'));
    await rpc(lru.c, 'screencast.stop', { botId: 'bot-1' });
  });
});
