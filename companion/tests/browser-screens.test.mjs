// Two companions on one machine (two Bot computers, or test runs side by side) must never share a virtual screen
// or a Chrome DevTools port: one would drive the other's Chrome and lose it when the other closes.
// Real companions --multi, pinned Playwright MCP and headed Chrome against local fixture servers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const probeModule = fileURLToPath(new URL('../../scripts/browser-latency-probe.mjs', import.meta.url));

// Each probe runs in its own process: it owns an isolated server database and companion.
const runner = `
import readline from 'node:readline';
import { startProbe, resultText, probeChrome } from ${JSON.stringify(probeModule)};
const say = o => console.log('@@' + JSON.stringify(o));
const probe = await startProbe();
const nav = async () => resultText(await probe.browser('browser_navigate', { url: probe.url }));
const display = () => probe.screen()?.display ?? null;
try { await nav(); say({ ready: true, display: display() }); }
catch (e) { say({ ready: false, error: e.message }); }
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line === 'nav') { try { const text = await nav(); say({ nav: /Restaurant booking fixture/.test(text), restarted: /browser restarted since the last browser action/.test(text), display: display() }); } catch (e) { say({ nav: false, error: e.message }); } }
  if (line === 'logs') say({ logs: probe.logs() });
  if (line === 'killchrome') { const chrome = await probeChrome(probe); if (chrome?.pid) process.kill(chrome.pid, 'SIGKILL'); say({ killed: chrome?.pid ?? 0, port: chrome?.port ?? 0 }); }
  if (line === 'port') say({ port: probe.screen()?.port ?? 0 });
  if (line === 'close') { await probe.close(); say({ closed: true }); process.exit(0); }
}`;

function startRunner(env = process.env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', runner], { stdio: ['pipe', 'pipe', 'inherit'], env });
  const messages = [];
  let waiting = null;
  readline.createInterface({ input: child.stdout }).on('line', line => {
    if (!line.startsWith('@@')) return;
    messages.push(JSON.parse(line.slice(2)));
    waiting?.();
  });
  const next = async (ms = 90000) => {
    const end = Date.now() + ms;
    while (!messages.length) {
      if (child.exitCode !== null) throw new Error('probe runner exited');
      if (Date.now() > end) throw new Error('probe runner timed out');
      await new Promise(r => { waiting = r; setTimeout(r, 250); });
    }
    return messages.shift();
  };
  const send = line => child.stdin.write(line + '\n');
  return { child, next, send, kill: () => { if (child.exitCode === null) { send('close'); setTimeout(() => child.kill('SIGKILL'), 15000).unref(); } } };
}

/** SIGKILL every process whose argv matches; how many. No pkill: its option parsing differs between procps versions. */
function killWhere(match) {
  let n = 0;
  for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    let args;
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (match(args)) { try { process.kill(Number(pid), 'SIGKILL'); n++; } catch { /* gone */ } }
  }
  return n;
}

/** A display the companion picks by default: 100 to 299, clear of the numbers desktops and seats use. */
const inRange = display => /^:\d+$/.test(display ?? '') && Number(display.slice(1)) >= 100 && Number(display.slice(1)) <= 299;

/** Pids of Xvfb processes serving this display, joined (empty when none). */
const xvfbOn = display => fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).filter(pid => {
  try { const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); return /(^|\/)Xvfb$/.test(args[0]) && args[1] === display; } catch { return false; }
}).join(' ');

test('two companions started together get separate screens, and closing one leaves the other working', { timeout: 240000 }, async t => {
  const a = startRunner(), b = startRunner();
  t.after(() => { a.kill(); b.kill(); });
  const [ra, rb] = await Promise.all([a.next(), b.next()]);
  assert.equal(ra.ready, true, ra.error);
  assert.equal(rb.ready, true, rb.error);
  assert.match(ra.display, /^:\d+$/);
  assert.match(rb.display, /^:\d+$/);
  // Clear of the numbers a machine's own desktops and seats use (a seat manager ends any X server on its number).
  for (const d of [ra.display, rb.display]) assert.ok(inRange(d), `display ${d} is in 100 to 299`);
  assert.notEqual(ra.display, rb.display, 'each companion has its own display and DevTools port');
  a.send('close');
  assert.deepEqual(await a.next(), { closed: true });
  assert.equal(xvfbOn(ra.display), '', 'the closed probe left no Xvfb behind');
  b.send('nav');
  const after = await b.next();
  assert.equal(after.nav, true, `the other companion's browser still works: ${after.error ?? ''}`);
  b.send('close');
  assert.deepEqual(await b.next(), { closed: true });
  assert.equal(xvfbOn(rb.display), '');
});

test('a screen whose X server another process stops (SIGTERM) is named in the log, and the next call works on a new screen', { timeout: 120000 }, async t => {
  // A cleanup elsewhere on a shared machine (pkill Xvfb) ends this screen's Xvfb: it exits with code 0 and its
  // Chrome with it. The companion did not close the screen, so it says so, and the next call reopens the screen.
  const c = startRunner();
  t.after(() => c.kill());
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  const pid = Number(xvfbOn(ready.display).split(' ')[0]);
  assert.ok(pid > 0, `the screen's Xvfb is running (${ready.display})`);
  process.kill(pid, 'SIGTERM');
  const exited = () => { try { return /^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; } };
  for (let i = 0; i < 100 && !exited(); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(exited(), 'Xvfb exited on SIGTERM');
  // At once, while its Chrome may still be shutting down.
  c.send('nav');
  const after = await c.next();
  assert.equal(after.nav, true, `the next call works: ${after.error ?? ''}`);
  assert.equal(after.restarted, true, 'the result says the browser restarted, so the Bot checks before sending a form again');
  assert.ok(inRange(after.display), `the reopened screen ${after.display} is in 100 to 299`);
  c.send('logs');
  const { logs } = await c.next();
  assert.match(logs, new RegExp(`Screen \\${ready.display} of Bot latency-probe lost its X server; it reopens on the next call\\. Xvfb pid ${pid} exited, code 0: a SIGTERM or SIGINT from another process; this companion did not stop it\\.`), logs.slice(-3000));
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
});

test('a program that takes Chrome\'s DevTools port after Chrome dies is never driven', { timeout: 120000 }, async t => {
  // Chrome chooses its own free DevTools port, and the companion only trusts the browser that printed it. Here
  // Chrome dies and another program (a stray Chrome, another test's fixture) takes its port at once, answering
  // like Chrome. A companion that trusted "whatever answers on the port" would drive that program instead.
  const c = startRunner();
  let fake = null;
  const upgrades = [];
  t.after(() => { c.kill(); fake?.close(); });
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  c.send('killchrome');
  const { killed, port } = await c.next();
  assert.ok(killed > 0 && port > 0, `Chrome was killed (${JSON.stringify({ killed, port })})`);
  for (let i = 0; i < 50 && !fake; i++) {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ Browser: 'Chrome/1.0 (impostor)', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/impostor` }));
    });
    server.on('upgrade', (req, sock) => { upgrades.push(req.url); sock.destroy(); });
    const outcome = await new Promise(resolve => { server.once('listening', () => resolve('ok')); server.once('error', e => resolve(e.code)); server.listen(port, '127.0.0.1'); });
    if (outcome === 'ok') fake = server;
    else { assert.equal(outcome, 'EADDRINUSE'); await new Promise(r => setTimeout(r, 20)); }
  }
  assert.ok(fake, `took the dead Chrome's DevTools port ${port}`);
  c.send('nav');
  const after = await c.next();
  assert.equal(after.nav, true, `the next call works on a new Chrome of its own: ${after.error ?? ''}`);
  assert.deepEqual(upgrades, [], 'Playwright never connected to the program on the old port');
  c.send('port');
  const now = (await c.next()).port;
  assert.ok(now > 0 && now !== port, `the new Chrome has its own DevTools port (${now}, old ${port})`);
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
});

test('a display another X server takes at the same moment is not shared', { timeout: 120000 }, async t => {
  const realXvfb = spawnSync('sh', ['-c', 'command -v Xvfb'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realXvfb, 'Xvfb is installed');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-xvfb-race-'));
  const mark = path.join(bin, 'foreign.pid');
  // The first display this companion asks for is taken by another X server just before its own Xvfb starts:
  // exactly what a second companion choosing the same free number at the same moment does.
  fs.writeFileSync(path.join(bin, 'Xvfb'), `#!/bin/sh
if [ ! -e ${JSON.stringify(mark)} ]; then
  ${JSON.stringify(realXvfb)} "$1" -screen 0 640x480x24 -nolisten tcp >/dev/null 2>&1 &
  echo $! "$1" > ${JSON.stringify(mark)}
  i=0; while [ ! -e "/tmp/.X11-unix/X\${1#:}" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
fi
exec ${JSON.stringify(realXvfb)} "$@"
`, { mode: 0o755 });
  const c = startRunner({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
  t.after(() => {
    c.kill();
    try { process.kill(Number(fs.readFileSync(mark, 'utf8').split(' ')[0]), 'SIGTERM'); } catch {}
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  const foreign = fs.readFileSync(mark, 'utf8').trim().split(' ')[1];
  assert.match(foreign, /^:\d+$/);
  assert.notEqual(ready.display, foreign, 'the companion moved on to a display of its own');
  c.send('nav');
  assert.equal((await c.next()).nav, true);
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
});

/** The first of `count` consecutive display numbers from `from` with no X socket, lock file or abstract socket. */
const freeNumbers = (from = 100, count = 1) => {
  const abstract = fs.readFileSync('/proc/net/unix', 'utf8');
  const taken = n => fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`) || abstract.includes(`@/tmp/.X11-unix/X${n}\n`);
  for (let n = from; ; n++) if (Array.from({ length: count }, (_, i) => n + i).every(d => !taken(d))) return n;
};

test('a display number with an X socket file or a lock file is never used', { timeout: 120000 }, async t => {
  // Two numbers marked as in use (a stale lock file, a socket file with no server behind it) and one free number:
  // the companion, limited to these three, takes the free one.
  const n = freeNumbers(200, 3);
  const lock = `/tmp/.X${n}-lock`, sock = `/tmp/.X11-unix/X${n + 1}`;
  fs.writeFileSync(lock, '         1\n');
  fs.writeFileSync(sock, '');
  t.after(() => { fs.rmSync(lock, { force: true }); fs.rmSync(sock, { force: true }); });
  const c = startRunner({ ...process.env, SWARM_DISPLAYS: `${n}-${n + 2}` });
  t.after(() => c.kill());
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  assert.equal(ready.display, `:${n + 2}`);
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
});

test('a display held by an X server whose lock file is invisible (private /tmp, shared network) is skipped', { timeout: 120000 }, async t => {
  // An X server in a container or sandbox with its own /tmp still owns the abstract socket @/tmp/.X11-unix/X<n>,
  // which X clients (Chrome) try first: Chrome would draw on, and die with, that server.
  if (spawnSync('unshare', ['-rm', 'true']).status !== 0) return t.skip('unprivileged mount namespaces are not available');
  // The companion may use only n and n + 1, so the foreign server sits on a number it would otherwise take.
  const n = freeNumbers(100, 2);
  const foreign = spawn('unshare', ['-rm', 'sh', '-c', `mount -t tmpfs tmpfs /tmp && exec Xvfb :${n} -screen 0 640x480x24 -nolisten tcp`], { stdio: 'ignore' });
  t.after(() => foreign.kill('SIGKILL'));
  for (let i = 0; i < 50 && !fs.readFileSync('/proc/net/unix', 'utf8').includes(`@/tmp/.X11-unix/X${n}\n`); i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(fs.existsSync(`/tmp/.X${n}-lock`), false, 'the foreign lock file is not visible here');
  const c = startRunner({ ...process.env, SWARM_DISPLAYS: `${n}-${n + 1}` });
  t.after(() => c.kill());
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  assert.notEqual(ready.display, `:${n}`);
  assert.equal(ready.display, `:${n + 1}`);
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
});

test('a screen survives its Chrome being killed, and a screen whose X server died is reopened on the next call', { timeout: 180000 }, async t => {
  const c = startRunner();
  t.after(() => c.kill());
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  // Chrome dies (crash, OOM kill): the next call starts it again on the same screen.
  c.send('killchrome');
  assert.ok((await c.next()).killed > 0, 'Chrome was killed');
  c.send('nav');
  const afterChrome = await c.next();
  assert.equal(afterChrome.nav, true, `the next call works after Chrome died: ${afterChrome.error ?? ''}`);
  // The X server dies: Chrome cannot start on that display any more, so the next call gets a new screen.
  assert.ok(killWhere(args => /(^|\/)Xvfb$/.test(args[0]) && args[1] === ready.display) >= 1, 'Xvfb was killed');
  await new Promise(r => setTimeout(r, 500));
  c.send('nav');
  const afterX = await c.next();
  assert.equal(afterX.nav, true, `the next call works after the X server died: ${afterX.error ?? ''}`);
  assert.notEqual(afterX.display, ready.display, 'a new screen was opened');
  assert.ok(inRange(afterX.display), `the new screen ${afterX.display} is in 100 to 299`);
  c.send('close');
  assert.deepEqual(await c.next(), { closed: true });
  assert.equal(xvfbOn(afterX.display), '');
});
