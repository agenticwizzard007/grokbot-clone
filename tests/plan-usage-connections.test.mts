import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { PlanUsageSummary } from '../server/src/plan-usage-types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-usage-connections-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'),
  FILES_DIR: path.join(root, 'files'), COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'usage-connection-fixture',
  SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', ADMIN_USER_IDS: '',
  OPENROUTER_BASE_URL: 'http://127.0.0.1:5678', SWARM_PLAN_LIMIT_USD: '', MESSAGING_DAILY_MESSAGES: '4' });
const { db } = await import('../server/src/db.js');
const { createAccount } = await import('../server/src/accounts.js');
const { usageApi } = await import('../server/src/routes-usage.js');
const { planUsageSummary } = await import('../server/src/plan-usage.js');
const { hub } = await import('../server/src/lib/hub.js');
const { createCliPairing, selectCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli } = await import('../server/src/cli/bridge.js');
const { cachedCliCatalog, cliCatalog } = await import('../server/src/cli/catalog.js');
const { CLI_USAGE_CURRENT_MS, CLI_USAGE_HOLD_MS } = await import('../server/src/cli/usage-history.js');
const { savePlanStatus } = await import('../server/src/cli/status-history.js');
const { saveOpenRouterKey } = await import('../server/src/providers/openrouter.js');
const signedIn = { installed: true, authenticated: true, subscription: true };

const app = new Hono().route('/api/usage', usageApi);
function signIn(userId: string) {
  const token = `connection-fixture-${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)')
    .run(token, userId, Date.now(), Date.now() + 30 * 86_400_000); // outlives the tests' mocked clocks (a reading is checked a day later)
  const headers = { cookie: `swarm_session=${token}` };
  return {
    get: async () => {
      const response = await app.request('/api/usage/summary', { headers });
      assert.equal(response.status, 200);
      return response.json() as Promise<PlanUsageSummary>;
    },
    refresh: (query = '', extraHeaders = {}) => app.request(`/api/usage/connections/refresh${query}`, {
      method: 'POST', headers: { ...headers, ...extraHeaders },
    }),
    getReport: async () => {
      const response = await app.request('/api/usage?range=today', { headers });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.ok(predicate(), 'the background refresh completed');
}

async function untilAsync(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) { if (await predicate()) return; await delay(10); }
  assert.ok(await predicate(), 'the background refresh completed');
}

const row = (summary: PlanUsageSummary, id: string) => {
  const connection = summary.connections?.find(connection => connection.id === id);
  assert.ok(connection, `missing ${id} connection`);
  return connection;
};

after(() => { db.close(); fs.rmSync(root, { force: true, recursive: true }); });

test('usage refresh warms independently connected CLI reports and keeps free and API allowances independent', async t => {
  const user = createAccount({ email: 'both@fixture.test', source: 'text' }).id;
  const other = createAccount({ email: 'other@fixture.test' }).id;
  const client = signIn(user), foreign = signIn(other);
  const bot = db.prepare('SELECT id FROM bots WHERE user_id=?').get(user) as { id: string };
  const at = Date.now();
  let now = at;
  t.mock.method(Date, 'now', () => now);
  db.prepare("INSERT INTO usage_events(user_id,kind,provider,model,cost_usd,key_kind,created_at) VALUES (?,'chat','openrouter','fixture',2,'native',?)").run(user, at);
  db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,0,1,1,'message',?,?)")
    .run(bot.id, JSON.stringify({ role: 'user' }), at);
  process.env.SWARM_PLAN_LIMIT_USD = '10';
  t.after(() => { delete process.env.SWARM_PLAN_LIMIT_USD; });

  const server = http.createServer();
  attachCliSocket(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  let claudeProbes = 0, completeClaude: (() => void) | undefined, failClaude = false;
  let claudeSignedIn = true, weeklyUsed = 120;
  socket.on('message', raw => {
    const request = JSON.parse(String(raw));
    const respond = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
    if (request.method === 'status') respond({ claude: claudeSignedIn ? signedIn : { ...signedIn, authenticated: false, subscription: false }, codex: signedIn });
    if (request.method !== 'catalog') return;
    if (request.params.provider === 'codex') {
      respond({ models: [], defaultModel: null, plan: null, usage: { available: false, checkedAt: now, windows: [] } });
      return;
    }
    claudeProbes++;
    const observedPercent = weeklyUsed;
    completeClaude = () => failClaude ? socket.send(JSON.stringify({ id: request.id, error: 'fixture quota failure' }))
      : respond({ models: [], defaultModel: null, plan: 'max', usage: { available: true, checkedAt: at, windows: [
        { label: 'Five hours', usedPercent: 0, resetsAt: at + 10_000 }, { label: 'Weekly', usedPercent: observedPercent, resetsAt: at + 60_000 },
      ] } });
  });
  await once(socket, 'open');
  const welcome = once(socket, 'message');
  // Codex usage reads stay pending in this fixture, so only Claude's read reports updates here.
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, codexUsage: true, token: createCliPairing(user) }));
  await welcome;
  await refreshCli(user);
  selectCli(user, 'codex');

  let events = 0, foreignEvents = 0;
  t.after(hub.subscribe(user, event => { if (event.type === 'usage') events++; }));
  t.after(hub.subscribe(other, event => { if (event.type === 'usage') foreignEvents++; }));
  const cold = await client.get();
  assert.deepEqual(cold.connections?.map(connection => connection.id), ['api-allowance', 'free-allowance', 'claude-cli', 'codex-cli']);
  assert.equal(row(cold, 'claude-cli').state, 'unavailable');
  assert.equal(row(cold, 'claude-cli').reason, 'checking', 'no reading yet: checking, not a number');
  assert.equal(row(cold, 'codex-cli').state, 'unavailable');
  assert.equal(row(cold, 'codex-cli').reason, 'checking', 'no Codex reading yet: awaiting the first one, never a number');
  assert.equal(row(cold, 'codex-cli').checkedAt, null);
  assert.equal(row(cold, 'api-allowance').windows[0].percentUsed, 20);
  assert.equal(row(cold, 'free-allowance').windows[0].percentUsed, 25);
  assert.equal(new Date(row(cold, 'free-allowance').windows[0].resetsAt!).getUTCHours(), 0);
  assert.equal(cold.plan.billing, 'api');
  assert.equal(planUsageSummary(user).plan.provider, 'codex-cli');
  // The summary answered without waiting; a background read without a prompt is now in flight.
  await until(() => !!completeClaude);
  assert.equal(claudeProbes, 1, 'a summary read with no reading starts one background read');
  assert.equal(events, 0);
  assert.equal((await app.request('/api/usage/connections/refresh', { method: 'POST' })).status, 401);
  assert.equal((await client.refresh('', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await foreign.refresh(`?userId=${user}`)).status, 202);
  await foreign.get();
  assert.equal(claudeProbes, 1, 'another account cannot refresh this account’s providers');

  const responses = await Promise.all([client.refresh(), client.refresh(), client.get()]);
  assert.ok(responses.slice(0, 2).every(response => (response as Response).status === 202));
  assert.equal(claudeProbes, 1, 'concurrent summary and sidebar refreshes share the pending read');
  completeClaude!();
  await until(() => events === 1);
  const fresh = await client.get();
  assert.equal(row(fresh, 'claude-cli').checkedAt, at);
  assert.equal(row(fresh, 'claude-cli').state, 'available');
  assert.deepEqual(row(fresh, 'claude-cli').windows.map(window => window.percentUsed), [0, 120]);
  const codexCatalog = await cliCatalog(user, 'codex');
  selectCli(user, 'claude');
  assert.equal(planUsageSummary(user).plan.percentUsed, 120);
  await client.refresh();
  assert.equal(claudeProbes, 1, 'a fresh cached report suppresses new work');

  const oldProbe = assert.rejects(cliCatalog(user, 'claude', true), /cancelled|connection changed/);
  await until(() => claudeProbes === 2);
  const oldReply = completeClaude!;
  claudeSignedIn = false;
  await refreshCli(user);
  await oldProbe;
  assert.equal(planUsageSummary(user).plan.percentUsed, null, 'revoked auth hides even a fresh cached quota');
  assert.ok(!(await client.get()).connections?.some(connection => connection.id === 'claude-cli'));
  assert.equal(cachedCliCatalog(user, 'codex'), codexCatalog, 'Claude sign-out leaves the Codex catalog intact');
  claudeSignedIn = true;
  weeklyUsed = 37;
  oldReply();
  await refreshCli(user);
  const resigned = row(await client.get(), 'claude-cli');
  assert.equal(resigned.state, 'unavailable', 're-sign-in cannot revive the cached, persisted or late quota');
  assert.equal(resigned.reason, 'checking');
  await client.refresh();
  await until(() => claudeProbes === 3);
  completeClaude!();
  await until(() => events === 2);
  assert.equal(planUsageSummary(user).plan.percentUsed, 37);
  assert.deepEqual((await foreign.get()).connections?.map(connection => connection.id), ['api-allowance']);
  assert.equal(foreignEvents, 0);

  now += 10_000;
  failClaude = true;
  // The session window reset: that number is gone at once, and a new read starts.
  assert.deepEqual(row(await client.get(), 'claude-cli').windows.map(window => window.percentUsed), [null, 37]);
  await until(() => claudeProbes === 4);
  now += 20_000;
  completeClaude!();
  await delay(20);
  const kept = row(await client.get(), 'claude-cli');
  assert.equal(kept.state, 'available', 'a failed read keeps the last real reading while it is current');
  assert.equal(kept.checkedAt, at);
  assert.equal(kept.currentUntil, at + CLI_USAGE_HOLD_MS);
  assert.equal(kept.freshUntil, at + CLI_USAGE_CURRENT_MS);
  assert.deepEqual(kept.windows.map(window => window.percentUsed), [null, 37]);
  assert.equal(events, 2, 'a failed read over an existing reading changes nothing shown');

  // Past its fresh period the reading's figures would stay with their age (FIX-H), but both windows have reset
  // since: the reset state, never the old figures.
  now = at + CLI_USAGE_CURRENT_MS;
  const aged = row(await client.get(), 'claude-cli');
  assert.deepEqual([aged.state, aged.reason, aged.checkedAt, aged.windows.map(window => window.percentUsed)], ['stale', 'reset', at, [null, null]]);

  now = at + CLI_USAGE_HOLD_MS;
  const stale = row(await client.get(), 'claude-cli');
  assert.equal(stale.state, 'stale');
  assert.equal(stale.reason, 'expired', 'an old reading is labelled, never shown as current');
  assert.equal(stale.checkedAt, at);
  assert.deepEqual(stale.windows.map(window => window.percentUsed), [null, null]);
  assert.equal(planUsageSummary(user).plan.percentUsed, null);
});

test('hosted connection history warms quota on cold usage boot without reading models', { skip: process.platform !== 'linux' }, async t => {
  const user = createAccount({ email: 'hosted@fixture.test' }).id;
  const client = signIn(user);
  const fixturePath = path.join(root, 'hosted-fixture.cjs');
  const quotaFile = path.join(root, 'hosted-fixture-quota');
  fs.writeFileSync(quotaFile, '29');
  fs.writeFileSync(fixturePath, `#!${process.execPath}
const fs = require('node:fs');
const quotaFile = ${JSON.stringify(quotaFile)};
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({ loggedIn: fs.existsSync(quotaFile), authMethod: 'claude.ai', subscriptionType: 'max' }));
} else if (process.argv[2] === 'login') {
  console.log('Logged in using ChatGPT');
} else if (process.argv[2] === 'app-server') {
  // Codex app-server JSON-RPC: account and rate limits only (primary 300 min, secondary 10080 min, epoch seconds).
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const now = Math.floor(Date.now() / 1000);
    const result = method === 'initialize' ? {} : method === 'account/read' ? { account: { type: 'chatgpt', planType: 'plus' } }
      : method === 'account/rateLimits/read' ? { rateLimits: { planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: now + 3600 },
        secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: now + 5 * 86400 } } } : null;
    console.log(JSON.stringify(result ? { id, result } : { id, error: { code: -32601, message: 'unexpected method' } }));
  });
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { request_id, request } = JSON.parse(line);
    const response = request.subtype === 'initialize' ? { account: { subscriptionType: 'max' }, models: [] }
      : { rate_limits_available: true, rate_limits: { five_hour: { utilization: Number(fs.readFileSync(quotaFile, 'utf8')) } } };
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response } }));
  });
}
`, { mode: 0o700 });
  const overrides = { SWARM_CLI_SERVER_LOGIN: '1', SWARM_CLI_CLAUDE_PATH: fixturePath,
    SWARM_CLI_CODEX_PATH: fixturePath, CLI_PROFILES_DIR: path.join(root, 'hosted-profiles') };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  savePlanStatus(user, { claude: signedIn, codex: signedIn });
  const cold = await client.get();
  assert.equal(row(cold, 'claude-cli').state, 'unavailable');
  assert.equal(row(cold, 'codex-cli').state, 'unavailable');
  let updated = false;
  t.after(hub.subscribe(user, event => { if (event.type === 'usage') updated = true; }));
  assert.equal((await client.refresh()).status, 202);
  await until(() => updated);
  await untilAsync(async () => row(await client.get(), 'claude-cli').windows[0]?.percentUsed === 29);
  // Codex through the hosted profile's own CLI: windows are named by their length.
  await untilAsync(async () => row(await client.get(), 'codex-cli').state === 'available');
  assert.deepEqual(row(await client.get(), 'codex-cli').windows.map(window => [window.label, window.kind, window.percentUsed]),
    [['Session limit', 'session', 12], ['Weekly limit', 'weekly', 40]]);

  fs.rmSync(quotaFile);
  await refreshCli(user);
  assert.ok(!(await client.get()).connections?.some(connection => connection.id === 'claude-cli'));
  fs.writeFileSync(quotaFile, '62');
  await refreshCli(user);
  assert.equal(row(await client.get(), 'claude-cli').state, 'unavailable');
  updated = false;
  await client.refresh();
  await until(() => updated);
  await untilAsync(async () => row(await client.get(), 'claude-cli').windows[0]?.percentUsed === 62);
});

test('free allowance count and reset share the summary and detail observation time across UTC midnight', async t => {
  const midnight = Date.UTC(2026, 10, 1);
  let now = midnight - 1;
  t.mock.method(Date, 'now', () => now);
  const user = createAccount({ email: 'midnight@fixture.test', source: 'text' }).id;
  const client = signIn(user);
  const bot = db.prepare('SELECT id FROM bots WHERE user_id=?').get(user) as { id: string };
  const insert = db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,0,?,?,'message',?,?)");
  for (const [index, created] of [midnight - 1000, midnight - 1, midnight, midnight + 1000].entries()) {
    insert.run(bot.id, index + 1, index + 1, JSON.stringify({ role: 'user' }), created);
  }

  for (const [at, used, resetsAt] of [[midnight - 1, 2, midnight], [midnight, 1, midnight + 86_400_000]]) {
    now = at;
    const summary = await client.get();
    assert.equal(summary.computedAt, at);
    assert.deepEqual(row(summary, 'free-allowance').windows[0], { label: 'Daily messages', percentUsed: used * 25, resetsAt });
    assert.deepEqual((await client.getReport()).limits.dailyMessages, { used, limit: 4, resetsAt });
  }
  assert.equal(row(planUsageSummary(user, midnight - 1), 'free-allowance').windows[0].resetsAt, midnight);
});

test('OpenRouter percentages honor credential access and require a finite positive provider limit', async t => {
  const user = createAccount({ email: 'personal@fixture.test' }).id;
  const other = createAccount({ email: 'member@fixture.test' }).id;
  const owner = createAccount({ email: 'owner@fixture.test' }).id;
  const client = signIn(user), foreign = signIn(other), admin = signIn(owner);
  process.env.OPENROUTER_API_KEY = 'shared-fixture-key';
  process.env.DIRECT_API_KEY = 'direct-fixture-key';
  process.env.ADMIN_USER_IDS = owner;
  t.after(() => { delete process.env.OPENROUTER_API_KEY; delete process.env.DIRECT_API_KEY; delete process.env.ADMIN_USER_IDS; });
  saveOpenRouterKey(user, 'personal-fixture-key', 'manual');
  db.prepare('UPDATE provider_connections SET enabled=0 WHERE user_id=?').run(user);
  selectCli(user, 'codex');

  const keys: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
    const key = new Headers(init.headers).get('authorization')!;
    keys.push(key);
    const data = key === 'Bearer personal-fixture-key' ? { limit: 10, limit_remaining: 7.5, limit_reset: 'monthly' }
      : key === 'Bearer shared-fixture-key' ? { limit: 20, limit_remaining: 10 }
      : key === 'Bearer inconsistent-fixture-key' ? { limit: 10, limit_remaining: 15 } : { limit: null, limit_remaining: 20, usage: 10 };
    return Response.json({ data });
  });
  let events = 0;
  t.after(hub.subscribe(user, event => { if (event.type === 'usage') events++; }));
  assert.equal(row(await client.get(), 'openrouter').state, 'unavailable');
  assert.equal(row(await client.get(), 'direct').windows.length, 0);
  assert.deepEqual(keys, []);
  await Promise.all([client.refresh(), client.refresh(), foreign.refresh()]);
  await until(() => events === 1);
  const personal = row(await client.get(), 'openrouter');
  assert.equal(personal.state, 'available');
  assert.deepEqual(personal.windows, [{ label: 'Monthly key limit', percentUsed: 25, resetsAt: null }]);
  assert.equal(personal.usedCents, 250);
  assert.equal(personal.limitCents, 1000);
  assert.equal(row(await foreign.get(), 'openrouter').state, 'unavailable');
  assert.deepEqual(keys, ['Bearer personal-fixture-key']);
  await admin.refresh();
  await until(() => keys.length === 2);
  assert.equal(row(await admin.get(), 'openrouter').windows[0].percentUsed, 50);
  assert.equal(row(await foreign.get(), 'openrouter').state, 'unavailable');

  saveOpenRouterKey(user, 'unlimited-fixture-key', 'manual');
  assert.equal(row(await client.get(), 'openrouter').state, 'unavailable', 'a replaced key never displays the old balance');
  await client.refresh();
  await until(() => events === 2);
  assert.deepEqual(row(await client.get(), 'openrouter').windows, []);
  assert.equal((await client.get()).plan.percentUsed, null, 'provider key limits never become the account allowance');
  saveOpenRouterKey(user, 'inconsistent-fixture-key', 'manual');
  await client.refresh();
  await until(() => events === 3);
  assert.equal(row(await client.get(), 'openrouter').state, 'unavailable');
});

test('real Claude and Codex readings persist across a restart, are labelled once old, and refresh after runs', async t => {
  const user = createAccount({ email: 'persist@fixture.test' }).id;
  const client = signIn(user);
  const { clearCliCatalog, noteCliRunFinished } = await import('../server/src/cli/catalog.js');
  const { forgetUsageObservationCache } = await import('../server/src/cli/usage-history.js');
  const at = Date.now();
  let now = at;
  t.mock.method(Date, 'now', () => now);
  const server = http.createServer();
  attachCliSocket(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const requests: string[] = [];
  let answer = true, session = 30, codexWeekly = 40, signedInNow = true;
  socket.on('message', raw => {
    const request = JSON.parse(String(raw));
    if (!request.method || request.method === 'cancel') return;
    requests.push(`${request.method}:${request.params?.provider ?? ''}`);
    const respond = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
    if (request.method === 'status') return respond({ claude: signedInNow ? signedIn : { ...signedIn, authenticated: false, subscription: false }, codex: signedIn });
    if ((request.method === 'catalog' || request.method === 'usage') && !answer) return socket.send(JSON.stringify({ id: request.id, error: 'fixture usage read failed' }));
    // What the bridge's codexUsageWindows produces from account/rateLimits/read.
    if (request.method === 'usage') return respond({ available: true, checkedAt: now, plan: 'plus', windows: [
      { label: 'Session limit', kind: 'session', usedPercent: 12, resetsAt: at + 2 * 3_600_000 },
      { label: 'Weekly limit', kind: 'weekly', usedPercent: codexWeekly, resetsAt: at + 4 * 86_400_000 },
    ] });
    if (request.method === 'catalog') respond({ models: [], defaultModel: null, plan: 'max', usage: { available: true, checkedAt: now, windows: [
      // An older bridge's raw Claude keys.
      { label: 'five hour', usedPercent: session, resetsAt: at + 3 * 3_600_000 },
      { label: 'seven day', usedPercent: 70, resetsAt: at + 6 * 86_400_000 },
    ] } });
  });
  await once(socket, 'open');
  const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, codexUsage: true, token: createCliPairing(user) }));
  await welcome;
  await refreshCli(user);
  selectCli(user, 'claude');
  let events = 0;
  t.after(hub.subscribe(user, event => { if (event.type === 'usage') events++; }));

  const cold = await client.get();
  assert.deepEqual([row(cold, 'codex-cli').state, row(cold, 'codex-cli').reason, row(cold, 'codex-cli').windows], ['unavailable', 'checking', []], 'awaiting the first Codex reading');
  await untilAsync(async () => { const summary = await client.get(); return row(summary, 'claude-cli').state === 'available' && row(summary, 'codex-cli').state === 'available'; });
  const fresh = await client.get();
  assert.deepEqual(row(fresh, 'claude-cli').windows, [
    { label: 'Session limit', kind: 'session', percentUsed: 30, resetsAt: at + 3 * 3_600_000 },
    { label: 'Weekly limit', kind: 'weekly', percentUsed: 70, resetsAt: at + 6 * 86_400_000 },
  ]);
  assert.deepEqual(row(fresh, 'codex-cli').windows, [
    { label: 'Session limit', kind: 'session', percentUsed: 12, resetsAt: at + 2 * 3_600_000 },
    { label: 'Weekly limit', kind: 'weekly', percentUsed: 40, resetsAt: at + 4 * 86_400_000 },
  ]);
  assert.equal(row(fresh, 'codex-cli').currentUntil, at + CLI_USAGE_HOLD_MS);
  assert.equal(row(fresh, 'codex-cli').freshUntil, at + CLI_USAGE_CURRENT_MS);
  assert.equal(planUsageSummary(user).plan.percentUsed, 70);
  assert.ok(requests.includes('usage:codex'), 'Codex usage is read through the bridge');
  assert.ok(!requests.includes('catalog:codex'), 'the Codex catalog stays exec-only on the server');
  assert.ok(events >= 2);

  // Restart: this process's catalog, read times and reading cache are gone; the database keeps the last real readings.
  answer = false;
  clearCliCatalog(user, { keepUsage: true });
  forgetUsageObservationCache();
  now += 60_000;
  const restarted = await client.get();
  await delay(50);
  for (const id of ['claude-cli', 'codex-cli']) assert.equal(row(restarted, id).state, 'available', `${id}: a restart does not lose the last real reading`);
  const afterFailure = await client.get();
  assert.deepEqual(row(afterFailure, 'claude-cli').windows.map(window => window.percentUsed), [30, 70], 'a failed read after restart keeps it');
  assert.deepEqual(row(afterFailure, 'codex-cli').windows.map(window => window.percentUsed), [12, 40]);
  assert.equal(row(afterFailure, 'codex-cli').checkedAt, at);

  // Past its fresh period: the same real figures, shown with their age (FIX-H).
  now = at + CLI_USAGE_CURRENT_MS;
  const aged = await client.get();
  for (const id of ['claude-cli', 'codex-cli']) assert.equal(row(aged, id).state, 'available', id);
  assert.equal(planUsageSummary(user).plan.percentUsed, 70);

  // A finished run re-reads usage in the background (no prompt) and announces it.
  answer = true;
  session = 45;
  codexWeekly = 55;
  await delay(50);
  now += 31_000; // past the failed reads' back-off
  const before = requests.length;
  events = 0;
  noteCliRunFinished(user, 'claude', () => hub.emit(user, { type: 'usage' }));
  noteCliRunFinished(user, 'codex', () => hub.emit(user, { type: 'usage' }));
  await delay(2_300);
  await until(() => events >= 1);
  await untilAsync(async () => row(await client.get(), 'codex-cli').windows[1]?.percentUsed === 55);
  assert.ok(requests.slice(before).includes('catalog:claude') && requests.slice(before).includes('usage:codex'));
  const afterRun = await client.get();
  assert.deepEqual(row(afterRun, 'claude-cli').windows.map(window => window.percentUsed), [45, 70]);
  assert.deepEqual(row(afterRun, 'codex-cli').windows.map(window => window.percentUsed), [12, 55]);

  // Old (past the hold, nothing newer): labelled with its time, never presented as current.
  answer = false;
  const checked = row(afterRun, 'codex-cli').checkedAt!;
  now = checked + CLI_USAGE_HOLD_MS;
  const old = planUsageSummary(user); // read directly: a day later the fixture's browser session is idle-expired
  for (const id of ['claude-cli', 'codex-cli']) {
    assert.deepEqual([row(old, id).state, row(old, id).reason], ['stale', 'expired'], id);
    assert.deepEqual(row(old, id).windows.map(window => window.percentUsed), [null, null], id);
  }
  assert.equal(planUsageSummary(user).plan.percentUsed, null);

  // Signing out of Claude removes only Claude's stored reading.
  signedInNow = false;
  await refreshCli(user);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM cli_usage_history WHERE user_id=? AND provider='claude'").get(user) as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM cli_usage_history WHERE user_id=? AND provider='codex'").get(user) as { n: number }).n, 1);
});

test('an older computer bridge without Codex usage reads says so, without a number', async t => {
  const user = createAccount({ email: 'old-bridge@fixture.test' }).id;
  const client = signIn(user);
  const server = http.createServer();
  attachCliSocket(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const methods: string[] = [];
  socket.on('message', raw => {
    const request = JSON.parse(String(raw));
    if (!request.method) return;
    methods.push(request.method);
    if (request.method === 'status') socket.send(JSON.stringify({ id: request.id, result: { claude: { installed: false, authenticated: false, subscription: false }, codex: signedIn } }));
  });
  await once(socket, 'open');
  const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, token: createCliPairing(user) }));
  await welcome;
  await refreshCli(user);
  selectCli(user, 'codex');
  await client.get();
  await untilAsync(async () => row(await client.get(), 'codex-cli').reason === 'bridge-outdated');
  const codexRow = row(await client.get(), 'codex-cli');
  assert.deepEqual([codexRow.state, codexRow.windows], ['unavailable', []]);
  assert.ok(!methods.includes('usage'), 'an older bridge is never sent a usage request');
});
