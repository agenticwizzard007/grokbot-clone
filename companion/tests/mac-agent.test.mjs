// Native Mac companion features: apps by name, files from Swarm, agent activity status and wake reconnect.
// Pure helpers run everywhere; the end-to-end check runs the real companion (--desktop --local-device)
// against a fake server with a stub xdotool, so it needs no display, Mac or network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { AgentActivity, macBackend, putFileExclusive, reconnectsOnWake, safeDownloadName, validateAppName, watchForWake } from '../swarm-companion.mjs';

const script = new URL('../swarm-companion.mjs', import.meta.url).pathname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 10_000, details = () => '') {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(30); }
  throw new Error(`Timed out. ${details()}`);
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mac-agent-'));

test('open_app accepts real app names and rejects shell syntax, paths and options', () => {
  for (const [raw, name] of [['Safari', 'Safari'], ['Microsoft Excel', 'Microsoft Excel'], ['Notes.app', 'Notes'], ['  Final Cut Pro ', 'Final Cut Pro'],
    ['1Password 7', '1Password 7'], ['Adobe Photoshop (Beta)', 'Adobe Photoshop (Beta)'], ['Visual Studio Code', 'Visual Studio Code'], ['Zoom.us', 'Zoom.us']]) {
    assert.equal(validateAppName(raw), name, raw);
  }
  for (const bad of ['', ' ', 'Safari; rm -rf ~', '$(id)', '`id`', 'Notes && open -a Terminal', 'a|b', 'a>b', 'a<b', '"Notes"', "Notes'", 'Notes\nTerminal',
    '../Evil', '/Applications/Terminal.app', '~/Applications/X', '-a', '--args', 'Notes$HOME', 'Notes*', 'Notes?', 'Notes\\', 'x'.repeat(81), null, undefined]) {
    assert.throws(() => validateAppName(bad), /app name/, String(bad));
  }
});

test('macBackend.openApp runs /usr/bin/open -a with one argv entry and never runs for a rejected name', async () => {
  const calls = [];
  const execute = async (cmd, args) => { calls.push([cmd, args]); return Buffer.from(''); };
  assert.deepEqual(await macBackend.openApp('Microsoft Excel', execute), { app: 'Microsoft Excel' });
  assert.deepEqual(calls, [['/usr/bin/open', ['-a', 'Microsoft Excel']]]);
  await assert.rejects(macBackend.openApp('Notes; say hi', execute), /app name/);
  assert.equal(calls.length, 1);
  const missing = async () => { throw new Error("Unable to find application named 'Nope'"); };
  await assert.rejects(macBackend.openApp('Nope', missing), /No app named "Nope" is installed\. Use list_apps/);
});

test('macBackend.listApps reports running apps and installed .app names', async () => {
  const root = tmp();
  for (const name of ['Safari.app', 'Notes.app', '.Hidden.app', 'readme.txt']) fs.mkdirSync(path.join(root, name));
  const execute = async () => Buffer.from(JSON.stringify([{ name: 'Finder', active: true }, { name: 'Notes', active: false }]));
  const apps = await macBackend.listApps(execute, [root, path.join(root, 'missing')]);
  assert.deepEqual(apps, { running: [{ name: 'Finder', active: true }, { name: 'Notes', active: false }], installed: ['Notes', 'Safari'] });
  const broken = await macBackend.listApps(async () => { throw new Error('no osascript'); }, [root]);
  assert.deepEqual(broken.running, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('files from Swarm land in their folder under a safe name and never overwrite or follow links', () => {
  const root = tmp();
  const dir = path.join(root, 'Downloads', 'Swarm');
  assert.equal(safeDownloadName('../../etc/passwd'), 'passwd');
  assert.equal(safeDownloadName('.bashrc'), 'bashrc');
  assert.equal(safeDownloadName('a:b*c?.pdf'), 'a_b_c_.pdf');
  assert.equal(safeDownloadName(''), 'file');
  const first = putFileExclusive(dir, 'report.pdf', Buffer.from('one'));
  const second = putFileExclusive(dir, 'report.pdf', Buffer.from('two'));
  assert.equal(first, path.join(dir, 'report.pdf'));
  assert.equal(second, path.join(dir, 'report (2).pdf'));
  assert.equal(fs.readFileSync(first, 'utf8'), 'one');
  assert.equal(putFileExclusive(dir, '../../outside.txt', Buffer.from('x')), path.join(dir, 'outside.txt'));
  // A planted link with the target name is neither followed nor replaced.
  fs.writeFileSync(path.join(root, 'victim'), 'keep');
  fs.symlinkSync(path.join(root, 'victim'), path.join(dir, 'notes.txt'));
  assert.equal(putFileExclusive(dir, 'notes.txt', Buffer.from('new')), path.join(dir, 'notes (2).txt'));
  assert.equal(fs.readFileSync(path.join(root, 'victim'), 'utf8'), 'keep');
  // The folder itself must not be a link.
  const linked = path.join(root, 'linked');
  fs.symlinkSync(root, linked);
  assert.throws(() => putFileExclusive(linked, 'x.txt', Buffer.from('x')), /not a folder/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('agent activity: start and end events, private status file, expiry and disconnect', () => {
  const root = tmp();
  const file = path.join(root, 'status.json');
  let clock = 1_000;
  const activity = new AgentActivity({ file, maxAgeMs: 60_000, now: () => clock });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(read().active, []);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  activity.setConnected(true);
  assert.equal(read().connected, true);
  assert.equal(activity.event({ botId: 'bot-1', name: 'Researcher', active: true }), true);
  assert.deepEqual(read().active, [{ botId: 'bot-1', name: 'Researcher', since: 1_000 }]);
  assert.equal(activity.event({ botId: '../x', name: 'Bad', active: true }), false);
  activity.event({ botId: 'bot-2', name: 'Writer\nwith newline', active: true });
  assert.deepEqual(read().active.map(a => a.name), ['Researcher', 'Writer with newline']);
  activity.event({ botId: 'bot-1', active: false });
  assert.deepEqual(read().active.map(a => a.botId), ['bot-2']);
  // A lost "done" event never pins the indicator.
  clock += 61_000;
  activity.expire();
  assert.deepEqual(read().active, []);
  activity.event({ botId: 'bot-3', name: 'Mailer', active: true });
  activity.setConnected(false);
  assert.deepEqual(read(), { ...read(), connected: false, active: [] });
  activity.event({ botId: 'bot-3', name: 'Mailer', active: true });
  activity.clear();
  assert.deepEqual([read().connected, read().active], [false, []]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('wake detection: a clock jump triggers reconnect, for cloud VMs and the native Mac', () => {
  assert.equal(reconnectsOnWake({ multi: false, localDevice: true }), true);
  assert.equal(reconnectsOnWake({ multi: true, localDevice: false }), true);
  assert.equal(reconnectsOnWake({ multi: false, localDevice: false }), false);
  let clock = 0, tick = null;
  const woke = [];
  const stop = watchForWake(gap => woke.push(gap), { now: () => clock, setIntervalFn: fn => (tick = fn, 1), clearIntervalFn: () => { tick = null; } });
  for (let i = 0; i < 3; i++) { clock += 1_000; tick(); }
  assert.deepEqual(woke, []);
  clock += 45_000; tick();
  assert.deepEqual(woke, [45_000]);
  stop();
  assert.equal(tick, null);
});

test('wake detection reports the monotonic gap too, which tells a stalled process from a clock that was set', () => {
  let clock = 0, mono = 0, tick = null;
  const woke = [];
  watchForWake((gap, monotonicGap) => woke.push([gap, monotonicGap]), { now: () => clock, monotonic: () => mono, setIntervalFn: fn => (tick = fn, 1), clearIntervalFn: () => {} });
  clock += 6_500; mono += 6_500; tick(); // the process was paused: both clocks moved
  clock += 30_000; mono += 1_000; tick(); // the wall clock was set forward: only it jumped
  assert.deepEqual(woke, [[6_500, 6_500], [30_000, 1_000]]);
});

test('native Mac companion end to end: status file follows connection and agent activity, and a pause reconnects at once',
  { skip: process.platform === 'win32', timeout: 60_000 }, async () => {
    const root = tmp();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // Stub X11 tools: the desktop only needs a size here; nothing is captured or clicked.
    fs.writeFileSync(path.join(bin, 'xdotool'), '#!/bin/sh\nif [ "$1" = getdisplaygeometry ]; then echo "1280 800"; fi\nexit 0\n', { mode: 0o755 });
    const token = path.join(root, 'token');
    fs.writeFileSync(token, 'swc_test', { mode: 0o600 });
    const status = path.join(root, 'status.json');
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    const connections = [];
    wss.on('connection', (socket, req) => {
      const c = { socket, url: req.url, messages: [] };
      connections.push(c);
      socket.on('message', raw => {
        const msg = JSON.parse(String(raw));
        c.messages.push(msg);
        if (msg.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', protocol: 1, binaryFrames: true, mode: 'desktop' }));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    let output = '';
    const child = spawn(process.execPath, [script, '--server', url, '--token-file', token, '--desktop', '--local-device', '--status-file', status, '--data-dir', path.join(root, 'data')],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISPLAY: ':99' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    const read = () => { try { return JSON.parse(fs.readFileSync(status, 'utf8')); } catch { return null; } };
    try {
      await until(() => read()?.connected === true, 15_000, () => output);
      const first = connections[0];
      assert.equal(first.url, '/api/companion/local');
      const hello = first.messages.find(m => m.type === 'hello');
      assert.equal(hello.mode, 'desktop');
      assert.equal(hello.desktop, true);
      first.socket.send(JSON.stringify({ event: 'agent-activity', botId: 'bot-1', name: 'Researcher', active: true }));
      await until(() => read()?.active?.[0]?.name === 'Researcher', 5_000, () => output);
      // App and file RPCs answer cleanly (apps by name are macOS only; this run is not a Mac).
      first.socket.send(JSON.stringify({ id: 7, method: 'open_app', params: { botId: 'bot-1', app: 'Notes' } }));
      const reply = await until(() => first.messages.find(m => m.id === 7), 5_000, () => output);
      assert.match(reply.error, process.platform === 'darwin' ? /Notes|app/ : /only available on macOS/);
      first.socket.send(JSON.stringify({ event: 'agent-activity', botId: 'bot-1', name: 'Researcher', active: false }));
      await until(() => read()?.active?.length === 0, 5_000, () => output);
      // Sleep: the process is frozen past the wake threshold, then resumes; it reconnects right away.
      first.socket.send(JSON.stringify({ event: 'agent-activity', botId: 'bot-2', name: 'Writer', active: true }));
      await until(() => read()?.active?.length === 1, 5_000, () => output);
      child.kill('SIGSTOP');
      await sleep(6_500);
      child.kill('SIGCONT');
      await until(() => connections.length >= 2 && connections[1].messages.some(m => m.type === 'hello'), 10_000, () => output);
      assert.match(output, /Woke up after a pause; reconnecting/);
      await until(() => read()?.connected === true && read()?.active?.length === 0, 5_000, () => output);
      // Stopping clears the activity so the indicator never outlives the companion.
      connections[1].socket.send(JSON.stringify({ event: 'agent-activity', botId: 'bot-3', name: 'Mailer', active: true }));
      await until(() => read()?.active?.length === 1, 5_000, () => output);
      // A revoked pairing records why, so the Mac app does not restart the companion.
      connections[1].socket.close(4401, 'pairing revoked');
      await until(() => child.exitCode !== null || child.signalCode !== null, 10_000);
      assert.deepEqual([read()?.connected, read()?.active, read()?.reason], [false, [], 'rejected']);
      assert.equal(child.exitCode, 1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const c of connections) c.socket.terminate();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
