// Claude Code plan usage on Settings > Usage: real readings show, no reading yet and old readings are
// "Awaiting update", and only Claude itself saying plan limits do not apply is "Not shared".
// Fixtures (tests/fixtures/claude-usage) follow Claude Code 2.1.322's own get_usage and stream-json shapes.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test, type TestContext } from 'node:test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { tsImport } from 'tsx/esm/api';
import type { PlanUsageConnection, PlanUsageSummary } from '../server/src/plan-usage-types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-plan-usage-d-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'),
  FILES_DIR: path.join(root, 'files'), COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'claude-plan-usage-fixture',
  SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', ADMIN_USER_IDS: '',
  OPENROUTER_BASE_URL: 'http://127.0.0.1:5679', SWARM_PLAN_LIMIT_USD: '' });
const { db } = await import('../server/src/db.js');
const { createAccount } = await import('../server/src/accounts.js');
const { usageApi } = await import('../server/src/routes-usage.js');
const { createCliPairing, selectCli } = await import('../server/src/cli/store.js');
const { attachCliSocket, refreshCli, cliRequest } = await import('../server/src/cli/bridge.js');
const { usageFailureState } = await import('../server/src/cli/catalog.js');
const { CLI_USAGE_CURRENT_MS, CLI_USAGE_HOLD_MS } = await import('../server/src/cli/usage-history.js');
const { claudeUsageWindows, claudeRateLimitWindows, observedClaudeRateLimits } = await import('../companion/cli-bridge.mjs');
const { connectionUnavailable, connectionWindows, limitingWindow, readingAge, remainingUsage } =
  await tsImport('../web/src/lib/usageConnections.ts', { parentURL: import.meta.url, tsconfig: 'web/tsconfig.json' });

const fixtures = path.join(import.meta.dirname, 'fixtures', 'claude-usage');
const fixture = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8');
const json = (name: string) => JSON.parse(fixture(name));
const signedIn = { installed: true, authenticated: true, subscription: true };
const SESSION_RESET = Date.parse('2026-12-05T13:00:00Z');
const WEEKLY_RESET = Date.parse('2026-12-09T08:00:00Z');

/** What the bridge's readCatalog sends for a get_usage answer. */
function catalogFor(getUsage: unknown, checkedAt: number) {
  const { windows, reason } = claudeUsageWindows(getUsage);
  return { models: [], defaultModel: null, plan: 'max', usage: { windows, available: windows.length > 0, checkedAt, ...(reason ? { reason } : {}) } };
}
/** What the bridge's generation observes from a turn's stream-json output, fed in uneven chunks as stdout arrives. */
function turnReading(stream: string) {
  const observer = observedClaudeRateLimits();
  const bytes = Buffer.from(stream);
  for (let i = 0; i < bytes.length; i += 97) observer.observe(bytes.subarray(i, i + 97));
  return observer.reading();
}

const app = new Hono().route('/api/usage', usageApi);
function summaryClient(userId: string) {
  const token = `claude-usage-fixture-${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)')
    .run(token, userId, Date.now(), Date.now() + 30 * 86_400_000); // outlives the mocked clock (a reading is checked a day later)
  return async () => {
    const response = await app.request('/api/usage/summary', { headers: { cookie: `swarm_session=${token}` } });
    assert.equal(response.status, 200);
    const summary = await response.json() as PlanUsageSummary;
    const row = summary.connections?.find(connection => connection.id === 'claude-cli');
    assert.ok(row, 'the Claude Code row is listed');
    return row;
  };
}
async function untilAsync(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(10); }
  assert.ok(await predicate(), 'the background read completed');
}

/** A paired computer bridge that answers Claude's catalog with `catalog()` and generations with `generate()`. */
async function pairBridge(t: TestContext, user: string, catalog: () => unknown, generate: () => unknown = () => ({ text: '{"text":"","tool_calls":[]}' })) {
  const server = http.createServer();
  attachCliSocket(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  t.after(async () => { socket.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const requests: string[] = [];
  socket.on('message', raw => {
    const request = JSON.parse(String(raw));
    if (!request.method || request.method === 'cancel') return;
    requests.push(`${request.method}:${request.params?.provider ?? ''}`);
    const respond = (result: unknown) => socket.send(JSON.stringify({ id: request.id, result }));
    if (request.method === 'status') respond({ claude: signedIn, codex: { installed: false, authenticated: false, subscription: false } });
    else if (request.method === 'catalog') respond(catalog());
    else if (request.method === 'generate') respond(generate());
  });
  await once(socket, 'open');
  const welcome = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', version: 1, codexExecOnly: true, codexUsage: true, token: createCliPairing(user) }));
  await welcome;
  await refreshCli(user);
  selectCli(user, 'claude');
  return requests;
}

after(() => { db.close(); fs.rmSync(root, { force: true, recursive: true }); });

test('a real reading parses into windows with percent and reset time', () => {
  // A turn: Claude Code reports its plan windows (from the turn's own rate-limit headers) as rate_limit_event.
  const reading = turnReading(fixture('stream-turn-rate-limit.jsonl'));
  assert.ok(reading);
  assert.equal(reading.available, true);
  assert.deepEqual(reading.windows, [
    { label: 'Session limit', kind: 'session', usedPercent: 37, resetsAt: SESSION_RESET },
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 58, resetsAt: WEEKLY_RESET },
  ], 'the latest event wins; fractions become percentages, epoch seconds become milliseconds');
  // An event without window data is no reading, never 0%.
  assert.equal(turnReading(fixture('stream-turn-no-rate-limit.jsonl')), null);
  assert.deepEqual(claudeRateLimitWindows({ status: 'allowed' }), []);
  assert.deepEqual(claudeRateLimitWindows({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: WEEKLY_RESET / 1000 }),
    [{ label: 'Weekly limit', kind: 'weekly', usedPercent: 50, resetsAt: WEEKLY_RESET }], 'the limiting window alone when no per-window data is sent');
  assert.deepEqual(claudeRateLimitWindows({ unifiedWindows: { five_hour: { utilization: -1, resetsAt: 1 }, seven_day: { utilization: 'x' } } }), []);

  // get_usage when Claude Code's usage endpoint answered.
  assert.deepEqual(claudeUsageWindows(json('get-usage-ok.json')), { windows: [
    { label: 'Session limit', kind: 'session', usedPercent: 23, resetsAt: SESSION_RESET },
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 41, resetsAt: WEEKLY_RESET },
    { label: 'Weekly limit · Sonnet', kind: 'weekly', usedPercent: 12, resetsAt: WEEKLY_RESET },
  ] });
  // get_usage when it did not: limits apply but are null. That is no reading yet, not "not shared".
  assert.deepEqual(claudeUsageWindows(json('get-usage-unavailable.json')), { windows: [], reason: 'not-reported' });
  assert.equal(usageFailureState('not-reported'), null);
  assert.equal(usageFailureState('no-windows'), null);
  // Only Claude saying plan limits do not apply is not shared.
  assert.deepEqual(claudeUsageWindows(json('get-usage-not-available.json')), { windows: [], reason: 'not-available' });
  assert.equal(usageFailureState('not-available'), 'not-shared');
  assert.equal(usageFailureState('request-failed'), 'read-failed');
});

test('no reading yet is Awaiting update, a turn reading shows real numbers, an older one keeps them with its age, and a day-old one is Awaiting update', async t => {
  const user = createAccount({ email: 'claude-usage@fixture.test' }).id;
  const at = Date.parse('2026-12-05T10:00:00Z');
  let now = at;
  t.mock.method(Date, 'now', () => now);
  const get = summaryClient(user);
  const warnings: string[] = [];
  const warn = console.warn;
  t.mock.method(console, 'warn', (...args: unknown[]) => { if (String(args[0]).startsWith('[usage]')) warnings.push(String(args[0])); else warn(...args); });
  let turn = fixture('stream-turn-rate-limit.jsonl');
  const requests = await pairBridge(t, user, () => catalogFor(json('get-usage-unavailable.json'), now),
    () => ({ text: '{"text":"Done.","tool_calls":[]}', ...(turnReading(turn) ? { planUsage: turnReading(turn) } : {}) }));

  // The server reads get_usage; Claude Code answers with rate_limits null.
  await get();
  await untilAsync(async () => requests.includes('catalog:claude') && warnings.length > 0);
  const cold = await get();
  assert.deepEqual([cold.state, cold.reason, cold.checkedAt, cold.windows], ['unavailable', 'checking', null, []], 'no reading yet: checking, never not-shared');
  assert.deepEqual(connectionUnavailable(cold, now), { short: 'Awaiting update', detail: 'Checking usage…' });
  assert.deepEqual(connectionWindows(cold, now), []);

  // Polling again does not re-ask Claude every minute or repeat the log line.
  for (const step of [61_000, 61_000, 61_000]) { now += step; await get(); await delay(30); }
  assert.equal(requests.filter(request => request === 'catalog:claude').length, 1, 'an unreported answer backs off');
  assert.deepEqual(warnings, ['[usage] claude plan usage unreadable (bridge): not-reported'], 'logged once per change, not on every poll');

  // A turn: its rate_limit_event becomes the reading at once.
  turn = fixture('stream-turn-no-rate-limit.jsonl');
  await cliRequest(user, 'generate', { provider: 'claude', prompt: 'Hi', schema: {}, timeoutMs: 10_000 }, 11_000);
  await delay(30);
  assert.equal((await get()).reason, 'checking', 'a turn without window data changes nothing');
  turn = fixture('stream-turn-rate-limit.jsonl');
  await cliRequest(user, 'generate', { provider: 'claude', prompt: 'Hi', schema: {}, timeoutMs: 10_000 }, 11_000);
  await untilAsync(async () => (await get()).state === 'available');
  const fresh = await get();
  assert.equal(fresh.checkedAt, now);
  assert.equal(fresh.currentUntil, now + CLI_USAGE_HOLD_MS);
  assert.equal(fresh.freshUntil, now + CLI_USAGE_CURRENT_MS);
  assert.equal(readingAge(fresh as PlanUsageConnection, now), null);
  assert.equal(fresh.reason, undefined);
  assert.deepEqual(fresh.windows, [
    { label: 'Session limit', kind: 'session', percentUsed: 37, resetsAt: SESSION_RESET },
    { label: 'Weekly limit', kind: 'weekly', percentUsed: 58, resetsAt: WEEKLY_RESET },
  ]);
  const limit = limitingWindow(fresh as PlanUsageConnection, now);
  assert.deepEqual([limit?.label, remainingUsage(limit?.percentUsed ?? null)], ['Weekly limit', 42]);

  // Later get_usage answers that still carry no limits keep the reading.
  now += 6 * 60_000;
  await get();
  await delay(50);
  assert.equal((await get()).state, 'available');

  // Older than 15 minutes, nothing newer and no window reset: the same real figures with their age (FIX-H).
  const checkedAt = fresh.checkedAt!;
  now = checkedAt + CLI_USAGE_CURRENT_MS + 1;
  const aged = await get();
  assert.deepEqual([aged.state, aged.reason, aged.checkedAt], ['available', undefined, checkedAt]);
  assert.deepEqual(connectionWindows(aged, now).map(window => window.percentUsed), [37, 58]);
  assert.equal(readingAge(aged, now), 'Last checked 15m ago');

  // A day old: Awaiting update with the time it was checked, never a number.
  now = checkedAt + CLI_USAGE_HOLD_MS + 1;
  const old = await get();
  assert.deepEqual([old.state, old.reason, old.checkedAt], ['stale', 'expired', checkedAt]);
  assert.deepEqual(old.windows.map(window => window.percentUsed), [null, null]);
  assert.equal(connectionUnavailable(old, now).short, 'Awaiting update');
  assert.equal(connectionUnavailable(old, now).detail, 'Last checked 1 day ago');
  assert.deepEqual(connectionWindows(old, now).map(window => window.percentUsed), [null, null]);
});

test('Claude saying plan limits do not apply is Not shared', async t => {
  const user = createAccount({ email: 'claude-not-shared@fixture.test' }).id;
  const get = summaryClient(user);
  const requests = await pairBridge(t, user, () => catalogFor(json('get-usage-not-available.json'), Date.now()));
  await get();
  await untilAsync(async () => requests.includes('catalog:claude') && (await get()).reason === 'not-shared');
  const row = await get();
  assert.deepEqual([row.state, row.checkedAt, row.windows], ['unavailable', null, []]);
  assert.deepEqual(connectionUnavailable(row), { short: 'Not shared', detail: 'Claude Code hasn’t shared its plan limits with Swarm.' });
});
