// Two companions on one machine (two Bot computers, or test runs side by side) must never share a virtual screen
// or a Chrome DevTools port: one would drive the other's Chrome and lose it when the other closes.
// Real companions --multi, pinned Playwright MCP and headed Chrome against local fixture servers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const probeModule = fileURLToPath(new URL('../../scripts/browser-latency-probe.mjs', import.meta.url));

// Each probe runs in its own process: it owns an isolated server database and companion.
const runner = `
import readline from 'node:readline';
import { startProbe, resultText } from ${JSON.stringify(probeModule)};
const say = o => console.log('@@' + JSON.stringify(o));
const probe = await startProbe();
const nav = async () => resultText(await probe.browser('browser_navigate', { url: probe.url }));
try { await nav(); say({ ready: true, display: probe.logs().match(/Screen (:\\d+) ready/)?.[1] ?? null }); }
catch (e) { say({ ready: false, error: e.message }); }
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line === 'nav') { try { say({ nav: /Restaurant booking fixture/.test(await nav()) }); } catch (e) { say({ nav: false, error: e.message }); } }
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

const xvfbOn = display => spawnSync('pgrep', ['-f', `^Xvfb ${display} `], { encoding: 'utf8' }).stdout.trim();

test('two companions started together get separate screens, and closing one leaves the other working', { timeout: 240000 }, async t => {
  const a = startRunner(), b = startRunner();
  t.after(() => { a.kill(); b.kill(); });
  const [ra, rb] = await Promise.all([a.next(), b.next()]);
  assert.equal(ra.ready, true, ra.error);
  assert.equal(rb.ready, true, rb.error);
  assert.match(ra.display, /^:\d+$/);
  assert.match(rb.display, /^:\d+$/);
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

test('a display whose DevTools port is already in use is skipped', { timeout: 120000 }, async t => {
  let n = 10;
  while (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) n++;
  // Something else (an orphaned Chrome) answers on the next free display's DevTools port.
  const squatter = net.createServer(sock => sock.destroy());
  squatter.listen(9200 + n, '127.0.0.1');
  await once(squatter, 'listening');
  const c = startRunner();
  t.after(() => { c.kill(); squatter.close(); });
  const ready = await c.next();
  assert.equal(ready.ready, true, ready.error);
  assert.notEqual(ready.display, `:${n}`);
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
