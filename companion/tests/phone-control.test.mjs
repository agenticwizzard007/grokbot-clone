// Phone control on the Mac companion: the CLI plan status shown on the Mac and the phone, the indicator's
// "Controlled from" name, Stop from the phone, and a local Stop that the server must hear about.
// The end-to-end checks run the real companion (--desktop --local-device) against a fake server with a stub
// xdotool, so they need no display, Mac or network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { AgentActivity } from '../swarm-companion.mjs';
import { cliStatus, LOGIN_COMMAND, openLogin, parseClaudeStatus, parseCodexStatus, parseVersion, terminalScript } from '../mac-cli.mjs';

const script = new URL('../swarm-companion.mjs', import.meta.url).pathname;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 10_000, details = () => '') {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(30); }
  throw new Error(`Timed out. ${details()}`);
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-phone-control-'));

test('CLI versions are read from the usual --version outputs', () => {
  assert.equal(parseVersion('2.1.3 (Claude Code)\n'), '2.1.3');
  assert.equal(parseVersion('codex-cli 0.130.0'), '0.130.0');
  assert.equal(parseVersion('\x1b[1mcodex-cli 0.131.0-alpha.2\x1b[0m'), '0.131.0-alpha.2');
  assert.equal(parseVersion('command not found'), null);
});

test('Claude Code status: signed in, and the plan only for a claude.ai subscription', () => {
  const json = (o) => JSON.stringify(o);
  assert.deepEqual(parseClaudeStatus(json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.test' }), 0),
    { signedIn: true, subscription: true, plan: 'Claude Max', known: true });
  assert.equal(parseClaudeStatus(json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'Pro' }), 0).plan, 'Claude Pro');
  // An API key is signed in, but not a plan.
  assert.deepEqual(parseClaudeStatus(json({ loggedIn: true, authMethod: 'api_key' }), 0), { signedIn: true, subscription: false, plan: null, known: true });
  assert.deepEqual(parseClaudeStatus(json({ loggedIn: false }), 1), { signedIn: false, subscription: false, plan: null, known: true });
  assert.equal(parseClaudeStatus(json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'mystery' }), 0).subscription, false);
  assert.deepEqual(parseClaudeStatus('error: unknown command "auth"', 1), { signedIn: false, subscription: false, plan: null, known: false });
  // Nothing from the status output except these fields is kept.
  assert.ok(!JSON.stringify(parseClaudeStatus(json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'someone@example.test', orgId: 'org_123' }), 0)).includes('example.test'));
});

test('Codex status: a ChatGPT sign-in is a plan; an API key is not', () => {
  assert.deepEqual(parseCodexStatus('Logged in using ChatGPT\n', 0), { signedIn: true, subscription: true, plan: 'ChatGPT plan', known: true });
  assert.deepEqual(parseCodexStatus('Logged in using an API key - sk-proj-***ABCD\n', 0), { signedIn: true, subscription: false, plan: null, known: true });
  assert.deepEqual(parseCodexStatus('Not logged in\n', 1), { signedIn: false, subscription: false, plan: null, known: true });
  assert.equal(parseCodexStatus('\x1b[32mLogged in using ChatGPT\x1b[0m', 0).plan, 'ChatGPT plan');
});

test('cliStatus runs only the documented commands and reports install, version, sign-in and plan', async () => {
  const ran = [];
  const outputs = {
    'command -v claude': { code: 0, stdout: '/opt/homebrew/bin/claude\n' },
    'claude --version': { code: 0, stdout: '2.1.3 (Claude Code)\n' },
    'claude auth status --json': { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }) },
    'command -v codex': { code: 1, stdout: '' },
  };
  const status = await cliStatus({ run: async (cmd) => { ran.push(cmd); return { stderr: '', ...(outputs[cmd] ?? { code: 127, stdout: '' }) }; } });
  assert.deepEqual(ran, ['command -v claude', 'claude --version', 'claude auth status --json', 'command -v codex']);
  assert.deepEqual(status.claude, { label: 'Claude Code', installed: true, version: '2.1.3', signedIn: true, subscription: true, plan: 'Claude Max', path: '/opt/homebrew/bin/claude' });
  assert.deepEqual(status.codex, { label: 'Codex', installed: false, version: null, signedIn: false, subscription: false, plan: null, path: null });
  // No command reads credential files.
  assert.ok(ran.every(cmd => !/credentials|auth\.json|keychain|security /i.test(cmd)));
});

test('Sign in opens the CLI\'s own official login in Terminal, with a fixed command only', async () => {
  assert.equal(terminalScript('claude'), 'tell application "Terminal"\nactivate\ndo script "claude auth login"\nend tell');
  assert.match(terminalScript('codex'), /do script "codex login"/);
  for (const bad of ['bash', 'claude"; do shell script "id', '__proto__', '']) assert.throws(() => terminalScript(bad), /Unknown CLI/);
  const calls = [];
  const exec = Object.assign(async (cmd, args) => { calls.push([cmd, args]); }, { allowAnyPlatform: true });
  assert.deepEqual(await openLogin('codex', { exec }), { opened: true, command: LOGIN_COMMAND.codex });
  assert.deepEqual(calls, [['osascript', ['-e', terminalScript('codex')]]]);
});

test('the indicator status names the phone in control, and forgets it on disconnect', () => {
  const root = tmp();
  const file = path.join(root, 'status.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    const activity = new AgentActivity({ file });
    activity.setConnected(true);
    assert.equal(read().controller, null);
    activity.setController('Alex\u0007 iPhone');
    assert.equal(read().controller, 'Alex  iPhone', 'control characters are blanked');
    activity.setController('x'.repeat(200));
    assert.equal(read().controller.length, 60);
    activity.setController(null);
    assert.equal(read().controller, null);
    activity.setController('Work iPhone');
    activity.setConnected(false);
    assert.equal(read().controller, null);
    activity.setController('Work iPhone');
    activity.clear();
    assert.equal(read().controller, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** Run the real companion against a fake server. */
async function runCompanion(t, extraArgs = []) {
  const root = tmp();
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'xdotool'), '#!/bin/sh\nif [ "$1" = getdisplaygeometry ]; then echo "1280 800"; fi\nexit 0\n', { mode: 0o755 });
  const token = path.join(root, 'token');
  fs.writeFileSync(token, 'swc_test', { mode: 0o600 });
  const status = path.join(root, 'status.json');
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const connections = [];
  wss.on('connection', (socket) => {
    const c = { socket, messages: [] };
    connections.push(c);
    socket.on('message', raw => {
      const msg = JSON.parse(String(raw));
      c.messages.push(msg);
      if (msg.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', protocol: 1, binaryFrames: true, mode: 'desktop' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let output = '';
  const child = spawn(process.execPath, [script, '--server', `http://127.0.0.1:${server.address().port}`, '--token-file', token, '--desktop', '--local-device', '--status-file', status, '--data-dir', path.join(root, 'data'), ...extraArgs],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DISPLAY: ':99' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const c of connections) c.socket.terminate();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const read = () => { try { return JSON.parse(fs.readFileSync(status, 'utf8')); } catch { return null; } };
  await until(() => read()?.connected === true, 15_000, () => output);
  return { root, child, connections, read, exited, output: () => output };
}

test('Stop from the phone ends the companion for good: the Mac app sees "halted" and does not restart it',
  { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
    const run = await runCompanion(t);
    const c = run.connections[0];
    const hello = c.messages.find(m => m.type === 'hello');
    assert.equal(hello.resume, true, 'a user-started connection lifts an earlier Stop');
    assert.equal(hello.capabilities.halt, true);
    assert.equal(hello.capabilities.cli, true);
    c.socket.send(JSON.stringify({ event: 'controller', active: true, name: 'Alex iPhone' }));
    await until(() => run.read()?.controller === 'Alex iPhone', 5_000, run.output);
    c.socket.send(JSON.stringify({ event: 'halt', by: 'phone', name: 'Alex iPhone' }));
    const { code } = await run.exited;
    assert.equal(code, 3);
    assert.deepEqual([run.read()?.connected, run.read()?.controller, run.read()?.reason], [false, null, 'halted']);
    assert.match(run.output(), /Stopped from Alex iPhone/);
    // The server already knows (it sent the halt), so the companion does not report a local Stop.
    assert.ok(!c.messages.some(m => m.event === 'stopped'));
  });

test('an automatic restart cannot lift a Stop, and a local Stop is reported to the server before exiting',
  { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
    const run = await runCompanion(t, ['--restarted']);
    const c = run.connections[0];
    assert.equal(c.messages.find(m => m.type === 'hello').resume, false);
    run.child.kill('SIGTERM');
    const { code } = await run.exited;
    assert.equal(code, 0);
    assert.deepEqual(c.messages.filter(m => m.event === 'stopped'), [{ event: 'stopped', reason: 'local' }]);
    assert.equal(run.read()?.connected, false);
  });


test('native phone switch is advertised, enforced locally and does not cancel agent work', { skip: process.platform === 'win32', timeout: 60000 }, async t => {
  const run = await runCompanion(t, ['--native-commands']);
  const c = run.connections[0];
  assert.equal(c.messages.find(m => m.type === 'hello').remoteControl, true);
  assert.deepEqual(c.messages.find(m => m.type === 'remote-control'), { type: 'remote-control', allowed: true });
  const marker = path.join(run.root, 'phone-finished');
  const quoted = "'" + marker.replaceAll("'", "'\"'\"'") + "'";
  c.socket.send(JSON.stringify({ id: 'pending-phone', method: 'shell', params: { botId: '__desktop', command: 'sleep 1; printf finished > ' + quoted } }));
  c.socket.send(JSON.stringify({ id: 'agent', method: 'shell', params: { botId: 'agent-bot', command: 'printf agent-ok' } }));
  await new Promise(resolve => setTimeout(resolve, 100));
  run.child.stdin.write(JSON.stringify({ type: 'remote-control', allowed: false }) + '\n');
  await until(() => c.messages.some(m => m.type === 'remote-control' && m.allowed === false), 5000, run.output);
  c.socket.send(JSON.stringify({ id: 'blocked', method: 'open_app', params: { botId: '__desktop', app: 'Safari' } }));
  await until(() => c.messages.some(m => m.id === 'blocked') && c.messages.some(m => m.id === 'agent'), 5000, run.output);
  assert.match(c.messages.find(m => m.id === 'blocked').error, /turned off/);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(fs.existsSync(marker), false, 'in-flight phone work was killed before its effect');
  assert.equal(c.messages.find(m => m.id === 'agent').result.output, 'agent-ok');
  assert.equal(run.read().controller, null);
  assert.equal(run.read().remoteControl, false);
  // A stale server cannot restore a controller while the local switch is off.
  c.socket.send(JSON.stringify({ event: 'controller', active: true, name: 'Stale phone' }));
  run.child.stdin.write(JSON.stringify({ type: 'remote-control', allowed: true }) + '\n');
  await until(() => c.messages.filter(m => m.type === 'remote-control' && m.allowed).length === 2, 5000, run.output);
});

test('saved remote-control Off is present in hello and survives websocket reconnect', { skip: process.platform === 'win32', timeout: 60000 }, async t => {
  const run = await runCompanion(t, ['--no-remote-control', '--native-commands', '--restarted']);
  assert.equal(run.connections[0].messages.find(m => m.type === 'hello').remoteControl, false);
  run.connections[0].socket.close();
  await until(() => run.connections.length === 2 && run.connections[1].messages.some(m => m.type === 'remote-control'), 10000, run.output);
  const c = run.connections[1];
  assert.equal(c.messages.find(m => m.type === 'hello').remoteControl, false);
  assert.equal(c.messages.find(m => m.type === 'hello').resume, false);
  assert.deepEqual(c.messages.find(m => m.type === 'remote-control'), { type: 'remote-control', allowed: false });
});

test('ordinary native Quit acknowledges cleanup without setting the persistent Stop latch', { skip: process.platform === 'win32', timeout: 60000 }, async t => {
  const run = await runCompanion(t, ['--native-commands']);
  run.child.stdin.write('{"type":"prepare-quit"}\n');
  assert.equal((await run.exited).code, 0);
  assert.equal(run.read().quitting, true);
  assert.equal(run.read().connected, false);
  assert.ok(!run.connections[0].messages.some(m => m.event === 'stopped'));
});
