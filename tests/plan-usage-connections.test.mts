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
const { savePlanStatus } = await import('../server/src/cli/status-history.js');
const { saveOpenRouterKey } = await import('../server/src/providers/openrouter.js');
const signedIn = { installed: true, authenticated: true, subscription: true };

const app = new Hono().route('/api/usage', usageApi);
function signIn(userId: string) {
  const token = `connection-fixture-${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)')
    .run(token, userId, Date.now(), Date.now() + 3_600_000);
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
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, token: createCliPairing(user) }));
  await welcome;
  await refreshCli(user);
  selectCli(user, 'codex');

  const cold = await client.get();
  assert.deepEqual(cold.connections?.map(connection => connection.id), ['api-allowance', 'free-allowance', 'claude-cli', 'codex-cli']);
  assert.equal(row(cold, 'claude-cli').state, 'unavailable');
  assert.equal(row(cold, 'codex-cli').state, 'unavailable');
  assert.equal(row(cold, 'codex-cli').checkedAt, null);
  assert.equal(row(cold, 'api-allowance').windows[0].percentUsed, 20);
  assert.equal(row(cold, 'free-allowance').windows[0].percentUsed, 25);
  assert.equal(new Date(row(cold, 'free-allowance').windows[0].resetsAt!).getUTCHours(), 0);
  assert.equal(cold.plan.billing, 'api');
  assert.equal(planUsageSummary(user).plan.provider, 'codex-cli');
  assert.equal(claudeProbes, 0, 'summary never requests a quota');
  assert.equal((await app.request('/api/usage/connections/refresh', { method: 'POST' })).status, 401);
  assert.equal((await client.refresh('', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await foreign.refresh(`?userId=${user}`)).status, 202);
  assert.equal(claudeProbes, 0, 'another account cannot refresh this account’s providers');

  let events = 0, foreignEvents = 0;
  t.after(hub.subscribe(user, event => { if (event.type === 'usage') events++; }));
  t.after(hub.subscribe(other, event => { if (event.type === 'usage') foreignEvents++; }));
  const responses = await Promise.all([client.refresh(), client.refresh()]);
  assert.ok(responses.every(response => response.status === 202));
  await until(() => !!completeClaude);
  assert.equal(claudeProbes, 1);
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
  assert.equal(row(await client.get(), 'claude-cli').state, 'unavailable', 're-sign-in cannot revive the cached or late quota');
  await client.refresh();
  await until(() => claudeProbes === 3);
  completeClaude!();
  await until(() => events === 2);
  assert.equal(planUsageSummary(user).plan.percentUsed, 37);
  assert.deepEqual((await foreign.get()).connections?.map(connection => connection.id), ['api-allowance']);
  assert.equal(foreignEvents, 0);

  now += 10_000;
  assert.deepEqual(row(await client.get(), 'claude-cli').windows.map(window => window.percentUsed), [null, 37]);
  now += 20_000;
  failClaude = true;
  await client.refresh();
  await until(() => claudeProbes === 4);
  completeClaude!();
  const stale = row(await client.get(), 'claude-cli');
  assert.equal(stale.state, 'stale');
  assert.equal(stale.checkedAt, at);
  assert.deepEqual(stale.windows.map(window => window.percentUsed), [null, null]);
  assert.equal(events, 2);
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
  assert.equal(row(await client.get(), 'claude-cli').windows[0].percentUsed, 29);

  fs.rmSync(quotaFile);
  await refreshCli(user);
  assert.ok(!(await client.get()).connections?.some(connection => connection.id === 'claude-cli'));
  fs.writeFileSync(quotaFile, '62');
  await refreshCli(user);
  assert.equal(row(await client.get(), 'claude-cli').state, 'unavailable');
  updated = false;
  await client.refresh();
  await until(() => updated);
  assert.equal(row(await client.get(), 'claude-cli').windows[0].percentUsed, 62);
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
