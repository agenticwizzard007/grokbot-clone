// Cloud VM (--multi): every Bot of an account gets its own browser on the account's one computer.
// Real companion, real Xvfb, real Chrome and Playwright MCP; the Swarm server is a fake WebSocket peer.
// Needs Linux with Xvfb, xdotool, ImageMagick (import, convert) and Chrome. Skipped otherwise.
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
const chrome = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(have);
const ready = process.platform === 'linux' && ['Xvfb', 'xdotool', 'import', 'convert'].every(have) && !!chrome
  && !!findPlaywrightMcp({ moduleUrl: new URL('../swarm-companion.mjs', import.meta.url).href });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 20000, details = () => '') {
  const end = Date.now() + timeout;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out. ${details()}`); await sleep(50); }
}
const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const cmdline = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return []; } };
const environ = (pid) => { try { return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])); } catch { return {}; } };
const argValue = (args, name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

/** The colour in the middle of a JPEG (base64), as [r, g, b]. */
function centre(jpegBase64, dir, name) {
  const file = path.join(dir, `${name}.jpg`);
  fs.writeFileSync(file, Buffer.from(jpegBase64, 'base64'));
  const out = spawnSync('convert', [file, '-gravity', 'center', '-crop', '40x40+0+0', '-resize', '1x1!', '-format', '%[fx:int(255*r)] %[fx:int(255*g)] %[fx:int(255*b)]', 'info:'], { encoding: 'utf8' });
  return out.stdout.trim().split(/\s+/).map(Number);
}
const reddish = ([r, g, b]) => r > 150 && g < 90 && b < 90;
const bluish = ([r, g, b]) => b > 150 && r < 90 && g < 120;

/** The DevTools port a Chrome chose (--remote-debugging-port=0): the first line of DevToolsActivePort in its profile. */
const activePort = (profile) => { try { return Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || null; } catch { return null; } };

/** Chrome browser processes (not renderers) started for --multi screens: profile, CDP port and display. */
function chromes(rootPid) {
  return [...new Set([rootPid, ...descendantPids(rootPid)])].map((pid) => ({ pid, args: cmdline(pid) }))
    .filter(({ args }) => args.some((a) => a.startsWith('--user-data-dir=')) && args.some((a) => a.startsWith('--remote-debugging-port=')) && !args.join(' ').includes('--type='))
    .map(({ pid, args }) => ({ pid, profile: argValue(args, '--user-data-dir'), port: activePort(argValue(args, '--user-data-dir')), display: environ(pid).DISPLAY }));
}

test('two Bots on one cloud VM: separate displays, Chrome processes and profiles; isolated cookies, screenshots and viewer frames', { skip: !ready && 'needs Linux, Xvfb, xdotool, ImageMagick, Chrome and Playwright MCP', timeout: 240000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-multi-'));
  const procs = [];
  // A tiny site: /?bot=X&color=C paints the page and shows what it can read; /set also sets a cookie.
  const site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const bot = u.searchParams.get('bot') ?? '';
    const color = u.searchParams.get('color') ?? 'white';
    if (u.pathname === '/set') res.setHeader('set-cookie', `owner=${bot}; Path=/; Max-Age=3600`);
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Bot ${bot}</title><body style="margin:0;background:${color};height:100vh"><h1>Bot ${bot}</h1>
      <script>${u.pathname === '/set' ? `localStorage.setItem('owner', ${JSON.stringify(bot)});` : ''}</script></body>`);
  });
  const sockets = [];
  const wss = new WebSocketServer({ server: site });
  wss.on('connection', (socket) => {
    const c = { socket, frames: new Map(), pending: new Map(), browsers: [] };
    sockets.push(c);
    socket.on('message', (raw, binary) => {
      if (binary) return;
      const m = JSON.parse(raw.toString());
      if (m.type === 'hello') { c.hello = m; socket.send(JSON.stringify({ type: 'welcome', protocol: 1, mode: 'multi' })); return; }
      if (m.event === 'frame') { c.frames.set(m.botId, m.data); return; }
      if (m.event === 'browsers') { c.browsers = m.bots; return; }
      const p = c.pending.get(m.id);
      if (p) { c.pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(m.error)) : p.resolve(m.result); }
    });
  });
  t.after(async () => {
    for (const p of procs.reverse()) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ } }
    await sleep(1500);
    // Anything left over (orphans from the killed companion): stop it by its profile folder.
    spawnSync('pkill', ['-KILL', '-f', root]);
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
  const browser = async (c, botId, tool, args = {}) => {
    const r = await rpc(c, 'browser', { botId, tool, args });
    assert.equal(r.isError, false, text(r));
    return r;
  };
  const evaluate = async (c, botId, fn) => text(await browser(c, botId, 'browser_evaluate', { function: fn })).match(/### Result\n([\s\S]*?)(?:\n### |$)/)?.[1]?.trim();
  async function launch(name) {
    const before = sockets.length;
    let logs = '';
    const token = path.join(root, `${name}.token`);
    fs.writeFileSync(token, 'test-token', { mode: 0o600 });
    const child = spawn(process.execPath, [script, '--server', url, '--token-file', token, '--multi', '--no-sandbox', '--data-dir', path.join(root, 'vm'),
      '--screen-width', '1280', '--screen-height', '800'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SWARM_FFMPEG: 'swarm-no-ffmpeg' } });
    procs.push(child);
    child.stdout.on('data', (d) => { logs += d; });
    child.stderr.on('data', (d) => { logs += d; });
    const c = await until(() => sockets.slice(before).find((s) => s.hello), 20000, () => logs);
    assert.equal(c.hello.mode, 'multi');
    return { c, child, logs: () => logs };
  }

  const vm = await launch('vm');
  const { c } = vm;

  await t.test('each Bot gets its own display, Chrome process, profile and CDP port', async () => {
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/set?bot=A&color=rgb(220,20,20)` });
    await browser(c, 'bot-b', 'browser_navigate', { url: `${url}/?bot=B&color=rgb(20,20,220)` });
    const list = await until(() => { const l = chromes(vm.child.pid); return l.length >= 2 && l; });
    const a = list.find((x) => x.profile.endsWith('/profiles/bot-a'));
    const b = list.find((x) => x.profile.endsWith('/profiles/bot-b'));
    assert.ok(a && b, JSON.stringify(list));
    assert.notEqual(a.pid, b.pid, 'two Chrome processes');
    assert.notEqual(a.profile, b.profile, 'two profiles');
    assert.ok(a.port > 0 && b.port > 0, `each Chrome has its own DevTools port (${a.port}, ${b.port})`);
    assert.notEqual(a.port, b.port, 'two CDP ports');
    assert.ok(a.display && b.display && a.display !== b.display, `two displays (${a.display}, ${b.display})`);
    await until(() => c.browsers.includes('bot-a') && c.browsers.includes('bot-b'));
  });

  await t.test('cookies and localStorage do not leak between Bots on the same site', async () => {
    assert.equal(await evaluate(c, 'bot-a', '() => document.cookie'), '"owner=A"');
    assert.equal(await evaluate(c, 'bot-a', "() => localStorage.getItem('owner')"), '"A"');
    assert.equal(await evaluate(c, 'bot-b', '() => document.cookie'), '""', "Bot B does not see Bot A's cookie");
    assert.equal(await evaluate(c, 'bot-b', "() => localStorage.getItem('owner')"), 'null', "Bot B does not see Bot A's storage");
    await browser(c, 'bot-b', 'browser_navigate', { url: `${url}/set?bot=B&color=rgb(20,20,220)` });
    assert.equal(await evaluate(c, 'bot-b', '() => document.cookie'), '"owner=B"');
    assert.equal(await evaluate(c, 'bot-a', '() => document.cookie'), '"owner=A"', "Bot B's cookie does not overwrite Bot A's");
  });

  await t.test("each Bot's screenshot and live viewer frames show only its own page", async () => {
    const shotA = await rpc(c, 'screenshot', { botId: 'bot-a' });
    const shotB = await rpc(c, 'screenshot', { botId: 'bot-b' });
    assert.ok(reddish(centre(shotA.data, root, 'shot-a')), `A: ${centre(shotA.data, root, 'shot-a')}`);
    assert.ok(bluish(centre(shotB.data, root, 'shot-b')), `B: ${centre(shotB.data, root, 'shot-b')}`);
    // Bot A acting does not change Bot B's screen.
    await rpc(c, 'click', { botId: 'bot-a', x: 640, y: 400 });
    await rpc(c, 'key', { botId: 'bot-a', keys: 'Escape' });
    assert.ok(bluish(centre((await rpc(c, 'screenshot', { botId: 'bot-b' })).data, root, 'shot-b2')));
    // Watching both at once: frames arrive per Bot, each from its own display.
    await rpc(c, 'screencast.start', { botId: 'bot-a', mode: 'watch' });
    await rpc(c, 'screencast.start', { botId: 'bot-b', mode: 'watch' });
    await until(() => c.frames.has('bot-a') && c.frames.has('bot-b'), 30000);
    assert.ok(reddish(centre(c.frames.get('bot-a'), root, 'frame-a')));
    assert.ok(bluish(centre(c.frames.get('bot-b'), root, 'frame-b')));
    await rpc(c, 'screencast.stop', { botId: 'bot-a' });
    await rpc(c, 'screencast.stop', { botId: 'bot-b' });
  });

  await t.test('closing one Bot closes only its browser and keeps its profile', async () => {
    await rpc(c, 'close', { botId: 'bot-a' });
    await until(() => !chromes(vm.child.pid).some((x) => x.profile.endsWith('/profiles/bot-a')), 15000);
    assert.ok(chromes(vm.child.pid).some((x) => x.profile.endsWith('/profiles/bot-b')), "Bot B's browser keeps running");
    assert.ok(fs.existsSync(path.join(root, 'vm', 'profiles', 'bot-a', 'Default')), 'profile kept');
    // Reopened, Bot A is still signed in (its own persistent profile).
    await browser(c, 'bot-a', 'browser_navigate', { url: `${url}/?bot=A&color=rgb(220,20,20)` });
    assert.equal(await evaluate(c, 'bot-a', '() => document.cookie'), '"owner=A"');
  });

  await t.test('a companion restart reuses each Bot profile even with a stale Chrome or profile lock left behind', async () => {
    // A crashed companion leaves its Chrome processes running (holding the profiles), and an archived VM
    // restored on a new machine leaves profile locks that name another host.
    vm.child.kill('SIGKILL');
    await sleep(500);
    fs.rmSync(path.join(root, 'vm', 'profiles', 'bot-b', 'SingletonLock'), { force: true });
    fs.symlinkSync('another-host-12345', path.join(root, 'vm', 'profiles', 'bot-b', 'SingletonLock'));
    const next = await launch('vm-restarted');
    await browser(next.c, 'bot-a', 'browser_navigate', { url: `${url}/?bot=A&color=rgb(220,20,20)` });
    assert.equal(await evaluate(next.c, 'bot-a', '() => document.cookie'), '"owner=A"', 'Bot A keeps its login after the restart');
    await browser(next.c, 'bot-b', 'browser_navigate', { url: `${url}/?bot=B&color=rgb(20,20,220)` });
    assert.equal(await evaluate(next.c, 'bot-b', '() => document.cookie'), '"owner=B"', 'Bot B starts despite the stale lock');
    // One Chrome per profile (allowing a moment for any process still starting or exiting to settle).
    await until(() => {
      const names = chromes(next.child.pid).map((x) => path.basename(x.profile)).sort();
      return names.length === 2 && names[0] === 'bot-a' && names[1] === 'bot-b';
    }, 15000, () => JSON.stringify(chromes(next.child.pid)));
    // The Chrome left behind by the killed companion is gone (it was holding Bot A's profile).
    const pids = spawnSync('pgrep', ['-f', '--', `--user-data-dir=${path.join(root, 'vm', 'profiles', 'bot-a')}( |$)`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);
    // Chrome's child processes rewrite their command line as one string: look for --type= anywhere in it.
    const browsers = pids.filter((pid) => { const args = cmdline(pid).join(' '); return args && !args.includes('--type='); });
    assert.equal(browsers.length, 1, `one browser process for Bot A's profile on the whole VM (${browsers})`);
  });
});
