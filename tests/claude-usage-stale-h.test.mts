// FIX-H: Claude Code plan usage stayed "Awaiting update" after finished turns. The status poll (GET /api/cli)
// re-checks `claude auth status` with a 2 second limit; when that check timed out, Claude dropped out of the
// connected list, so each turn's reading (rate_limit_event) was thrown away and usage refreshes skipped Claude.
// Hosted runtime, the real Claude Code binary against a local endpoint, a fixture claude.ai login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { tsImport } from 'tsx/esm/api';
import { claudeRateLimitHeaders, mockCliProvider } from './fixtures/real-cli-provider.mjs';
import type { PlanUsageConnection } from '../server/src/plan-usage-types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-stale-h-'));
let limits: { session: number; weekly: number } | null = { session: 0.1, weekly: 0.24 };
const fixture = await mockCliProvider(root, () => ({ structured: 'ok' }), { rateLimitHeaders: () => limits ? claudeRateLimitHeaders(limits) : {} });
const codex = path.join(root, 'codex-signed-out');
fs.writeFileSync(codex, `#!${process.execPath}\nconsole.log('Not logged in'); process.exit(1);\n`, { mode: 0o700 });
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: path.join(root, 'profiles'), SWARM_CLI_SERVER_LOGIN: '1', SWARM_CLI_CLAUDE_PATH: fixture.install('claude', { subscription: true }),
  SWARM_CLI_CODEX_PATH: codex, SESSION_SECRET: 'claude-usage-stale-fixture', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0',
  OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', ADMIN_USER_IDS: '', SWARM_PLAN_LIMIT_USD: '' });
const { db } = await import('../server/src/db.js');
const { createAccount } = await import('../server/src/accounts.js');
const { usageApi } = await import('../server/src/routes-usage.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { cliRequest, cliStatus, refreshCli } = await import('../server/src/cli/bridge.js');
const { connectedCliProviders } = await import('../server/src/cli/catalog.js');
const { profilePath } = await import('../server/src/cli/hosted.js');
const { planUsageSummary } = await import('../server/src/plan-usage.js');
const { CLI_USAGE_CURRENT_MS } = await import('../server/src/cli/usage-history.js');
const { forgetUsageObservationCache } = await import('../server/src/cli/usage-history.js');
const { connectionUnavailable, limitingWindow, readingAge, remainingUsage } =
  await tsImport('../web/src/lib/usageConnections.ts', { parentURL: import.meta.url, tsconfig: 'web/tsconfig.json' });
after(async () => { db.close(); await fixture.close(); fs.rmSync(root, { recursive: true, force: true }); });

const schema = { type: 'object', properties: { text: { type: 'string' }, tool_calls: { type: 'array', items: { type: 'object' }, maxItems: 0 } }, required: ['text', 'tool_calls'], additionalProperties: false };
const app = new Hono().route('/api/usage', usageApi);
const claudeRow = (user: string) => planUsageSummary(user).connections!.find(connection => connection.id === 'claude-cli') as PlanUsageConnection;
const percents = (row: PlanUsageConnection) => row.windows.map(window => window.percentUsed);
/** A turn on the hosted runtime, exactly as an agent runs it. */
const turn = (user: string) => cliRequest(user, 'generate', { provider: 'claude', model: 'default', prompt: 'Reply with just the word ok', schema, timeoutMs: 30_000 }, 30_000);
async function until(predicate: () => boolean, what: string) {
  for (let i = 0; i < 400 && !predicate(); i++) await delay(25);
  assert.ok(predicate(), what);
}
/** Ages the persisted reading, as if it was taken `ms` ago (a process restart re-reads it from the database). */
function age(user: string, ms: number) {
  db.prepare('UPDATE cli_usage_history SET checked_at = checked_at - ? WHERE user_id=?').run(ms, user);
  forgetUsageObservationCache();
}

/** A hosted Claude Max account whose latest status poll timed out, like a busy server under the 2 second limit. */
async function accountWithTimedOutStatus(email: string) {
  const user = createAccount({ email }).id;
  const home = profilePath(user);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // A saved login, so a failed check is "could not check", not "signed out".
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
  await refreshCli(user);
  selectCli(user, 'claude');
  assert.deepEqual(connectedCliProviders(user), ['claude'], 'signed in');
  fs.writeFileSync(path.join(home, 'fixture-status-delay-ms'), '2600');
  await refreshCli(user, undefined, 2000);
  const claude = cliStatus(user).providers.claude;
  assert.ok(claude.error, 'the status poll timed out');
  assert.deepEqual(connectedCliProviders(user), [], 'the live status no longer lists Claude: the condition behind the live report');
  return { user, home };
}

test('hosted turns record their reading while the status poll is timing out; a turn without one keeps the last reading with its age', { timeout: 90_000 }, async () => {
  const { user } = await accountWithTimedOutStatus('claude-usage-stale@fixture.test');
  assert.equal(claudeRow(user).reason, 'checking', 'no reading yet');

  // A turn with a rate_limit_event: the hosted runner passes planUsage through and the row shows it at once.
  limits = { session: 0.1, weekly: 0.24 };
  const first = await turn(user) as { planUsage?: { windows: { label: string; usedPercent: number }[] } };
  assert.deepEqual(first.planUsage?.windows.map(window => [window.label, window.usedPercent]), [['Session limit', 10], ['Weekly limit', 24]], 'hosted path passes planUsage through');
  await until(() => claudeRow(user).state === 'available', 'the turn reading is recorded');
  const fresh = claudeRow(user);
  assert.deepEqual(percents(fresh), [10, 24]);
  assert.equal(remainingUsage(limitingWindow(fresh)?.percentUsed ?? null), 76, '76% left');
  assert.equal(readingAge(fresh), null, 'fresh: the reset phrase shows, not an age');

  // A turn whose responses carry no plan windows: Claude Code sends no rate_limit_event and the reading stays.
  limits = null;
  age(user, 40 * 60_000);
  const second = await turn(user) as { planUsage?: unknown };
  assert.equal(second.planUsage, undefined, 'no rate_limit_event, no reading');
  await delay(100);
  const held = claudeRow(user);
  assert.equal(held.state, 'available', 'not "Awaiting update"');
  assert.deepEqual(percents(held), [10, 24], 'the last real figures, never made up');
  assert.ok(Date.now() >= held.freshUntil!, 'past its fresh period');
  assert.equal(readingAge(held), 'Last checked 40m ago', 'shown with its age');

  // The next turn with a rate_limit_event replaces it.
  limits = { session: 0.12, weekly: 0.31 };
  await turn(user);
  await until(() => percents(claudeRow(user))[1] === 31, 'the new turn reading replaces the old one');
  assert.equal(readingAge(claudeRow(user)), null);
  assert.ok(Date.now() - claudeRow(user).checkedAt! < CLI_USAGE_CURRENT_MS);
});

test('a usage refresh re-reads Claude when its reading is stale, even while the status poll is timing out', { timeout: 90_000 }, async () => {
  const { user, home } = await accountWithTimedOutStatus('claude-usage-refresh@fixture.test');
  limits = { session: 0.1, weekly: 0.24 };
  await turn(user);
  await until(() => claudeRow(user).state === 'available', 'the turn reading is recorded');
  // Claude Code's own get_usage answer (claude.ai's usage endpoint) now reports more usage.
  fs.writeFileSync(path.join(home, 'fixture-get-usage.json'), JSON.stringify({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 15, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
    seven_day: { utilization: 45, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() } }, behaviors: null }));
  age(user, 20 * 60_000);
  const token = 'claude-usage-refresh-session';
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, user, Date.now(), Date.now() + 3_600_000);
  const response = await app.request('/api/usage/connections/refresh', { method: 'POST', headers: { cookie: `swarm_session=${token}` } });
  assert.equal(response.status, 202);
  await until(() => percents(claudeRow(user))[1] === 45, 'the refresh read Claude usage again');
  assert.equal(readingAge(claudeRow(user)), null, 'fresh again');
});

test('a reading whose windows have all reset shows the reset state, and a day-old reading is Awaiting update', async t => {
  const { user } = await accountWithTimedOutStatus('claude-usage-reset@fixture.test');
  limits = { session: 0.1, weekly: 0.24 };
  await turn(user);
  await until(() => claudeRow(user).state === 'available', 'the turn reading is recorded');
  const reading = claudeRow(user);
  const resets = reading.windows.map(window => window.resetsAt!);
  // After the session window resets: only the weekly figure, with its age; the session window shows no figure.
  let now = resets[0] + 1;
  t.mock.method(Date, 'now', () => now);
  const sessionReset = claudeRow(user);
  assert.deepEqual(percents(sessionReset), [null, 24]);
  assert.match(readingAge(sessionReset, now) ?? '', /^Last checked (59m|1h)/);
  // A day later, before the weekly reset: no figure, "Awaiting update" with when it was checked.
  now = reading.checkedAt! + 24 * 60 * 60_000;
  const old = claudeRow(user);
  assert.deepEqual([old.state, old.reason, percents(old)], ['stale', 'expired', [null, null]]);
  assert.deepEqual(connectionUnavailable(old, now), { short: 'Awaiting update', detail: 'Last checked 1 day ago' });
  // After every window has reset: the reset state, never the old figure.
  now = resets[1] + 1;
  assert.deepEqual(percents(claudeRow(user)), [null, null]);
});
