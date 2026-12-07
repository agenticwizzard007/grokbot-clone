// Plan-usage parsing for both providers, without any provider login or inference.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { after, test } from 'node:test';
import { claudeUsageWindows, codexUsageWindows, codexWindowLabel, readCatalog, readUsage } from '../companion/cli-bridge.mjs';

const dbRoot = mkdtempSync(join(tmpdir(), 'cli-usage-quota-db-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DB_PATH: join(dbRoot, 'test.db'), FILES_DIR: join(dbRoot, 'files'),
  COMPUTER_PROVIDER: 'local', SESSION_SECRET: 'usage-quota-fixture', SWARM_NO_SCHEDULER: '1', INKBOX_TUNNEL: '0' });
const { normalizeUsageWindow } = await import('../server/src/cli/usage-history.js');
const { db } = await import('../server/src/db.js');
after(() => { db.close(); rmSync(dbRoot, { recursive: true, force: true }); });

const resets = '2026-12-10T08:00:00.000Z';

test('claude: documented object windows map to Session and Weekly limits with ISO resets', () => {
  const { windows, reason } = claudeUsageWindows({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 23.5, resets_at: '2026-12-04T15:10:00Z' },
    seven_day: { utilization: 61, resets_at: resets },
    seven_day_oauth_apps: { utilization: 99, resets_at: resets },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 12, resets_at: null },
    model_scoped: [{ display_name: 'Fable', utilization: 40, resets_at: resets }],
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  } });
  assert.equal(reason, undefined);
  assert.deepEqual(windows, [
    { label: 'Session limit', kind: 'session', usedPercent: 23.5, resetsAt: Date.parse('2026-12-04T15:10:00Z') },
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 61, resetsAt: Date.parse(resets) },
    { label: 'Weekly limit · Sonnet', kind: 'weekly', usedPercent: 12, resetsAt: null },
    { label: 'Weekly limit · Fable', kind: 'weekly', usedPercent: 40, resetsAt: Date.parse(resets) },
  ]);
});

test('claude: null utilization is unknown, never 0, and the raw limits[] array does not duplicate documented windows', () => {
  const { windows } = claudeUsageWindows({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: null, resets_at: null },
    seven_day: { utilization: 8, resets_at: resets },
    limits: [{ kind: 'weekly_scoped', percent: 50, resets_at: 1_800_000_000, scope: { model: { display_name: 'Fable' } } }],
  } });
  assert.deepEqual(windows.map(window => [window.label, window.usedPercent]), [['Weekly limit', 8]]);
  const none = claudeUsageWindows({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null, resets_at: null }, seven_day: null } });
  assert.deepEqual(none, { windows: [], reason: 'no-windows' });
});

test('claude: the raw limits[] array shape (percent, epoch-second resets, kind/group/scope)', () => {
  const { windows } = claudeUsageWindows({ rate_limits_available: true, rate_limits: { limits: [
    { kind: 'five_hour', group: 'session', percent: 31, resets_at: 1_800_000_000 },
    { kind: 'weekly_scoped', group: 'weekly', percent: 61, resets_at: '2027-01-01T00:00:00Z', scope: { model: { display_name: 'Account model' } } },
    { kind: 'weekly', percent: null, resets_at: 1_800_000_000 },
    { kind: 'mystery_window', percent: 5, resets_at: 1_800_000_000_000 },
  ] } });
  assert.deepEqual(windows, [
    { label: 'Session limit', kind: 'session', usedPercent: 31, resetsAt: 1_800_000_000_000 },
    { label: 'Weekly limit · Account model', kind: 'weekly', usedPercent: 61, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
    { label: 'mystery window', usedPercent: 5, resetsAt: 1_800_000_000_000 },
  ]);
});

test('claude: missing rate_limits_available still reads reported windows; false or null reports the reason', () => {
  assert.deepEqual(claudeUsageWindows({ rate_limits: { seven_day: { utilization: 44, resets_at: resets } } }).windows.map(window => window.usedPercent), [44]);
  assert.deepEqual(claudeUsageWindows({ rate_limits_available: false, rate_limits: null }), { windows: [], reason: 'not-available' });
  assert.deepEqual(claudeUsageWindows({ rate_limits_available: true, rate_limits: null }), { windows: [], reason: 'not-reported' });
  assert.deepEqual(claudeUsageWindows(null), { windows: [], reason: 'invalid-response' });
  // Out-of-range and non-numeric values are not a reading.
  assert.deepEqual(claudeUsageWindows({ rate_limits: { five_hour: { utilization: -1 }, seven_day: { utilization: '50' } } }).windows, []);
});

test('server: labels from older bridges become Session and Weekly limits', () => {
  assert.deepEqual(normalizeUsageWindow({ label: 'five hour', usedPercent: 1, resetsAt: null }), { label: 'Session limit', kind: 'session', usedPercent: 1, resetsAt: null });
  assert.deepEqual(normalizeUsageWindow({ label: 'seven day', usedPercent: 2, resetsAt: 5 }), { label: 'Weekly limit', kind: 'weekly', usedPercent: 2, resetsAt: 5 });
  assert.equal(normalizeUsageWindow({ label: 'seven day opus', usedPercent: 2, resetsAt: 5 }).label, 'Weekly limit · Opus');
  assert.equal(normalizeUsageWindow({ label: 'Account window', usedPercent: 2, resetsAt: 5 }).label, 'Account window');
});

async function fakeCli(t: any, provider: 'claude' | 'codex', usage: 'ok' | 'slow' | 'error') {
  const root = await mkdtemp(join(tmpdir(), 'swarm-usage-quota-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'cli.mjs'), auditFile = join(root, 'audit');
  await writeFile(file, `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify({ args }) + '\\n');
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line); const method = r.request?.subtype;
  fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify({ request: method }) + '\\n');
  const reply = response => console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response } }));
  if (method === 'initialize') reply({ account: { subscriptionType: 'max', apiProvider: 'firstParty' }, models: [{ value: 'opus', displayName: 'Opus' }] });
  if (method === 'get_usage') {
    if (${JSON.stringify(usage)} === 'error') console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: r.request_id, error: 'unsupported' } }));
    // Slower than the former 5s budget, like Claude's own 5s-per-attempt usage fetch with a retry.
    else setTimeout(() => reply({ subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: { utilization: 17, resets_at: ${JSON.stringify(resets)} } } }), ${JSON.stringify(usage)} === 'slow' ? 6000 : 0);
  }
});
`, { mode: 0o700 });
  return { options: { [`${provider}Path`]: file, env: { PATH: process.env.PATH, HOME: root } }, audit: async () => (await readFile(auditFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

test('claude: a usage read slower than 5 seconds is still recorded', { timeout: 20_000 }, async t => {
  const cli = await fakeCli(t, 'claude', 'slow');
  const catalog = await readCatalog({ provider: 'claude' }, cli.options);
  assert.equal(catalog.usage.available, true);
  assert.deepEqual(catalog.usage.windows, [{ label: 'Session limit', kind: 'session', usedPercent: 17, resetsAt: Date.parse(resets) }]);
  assert.ok((await cli.audit()).every(entry => !entry.request || ['initialize', 'get_usage'].includes(entry.request)), 'no prompt or turn is sent');
});

test('claude: a failed usage read keeps the model catalog and says why, without a number', async t => {
  const cli = await fakeCli(t, 'claude', 'error');
  const catalog = await readCatalog({ provider: 'claude' }, cli.options);
  assert.ok(catalog.models.length);
  assert.deepEqual(catalog.usage.windows, []);
  assert.equal(catalog.usage.available, false);
  assert.equal(catalog.usage.reason, 'request-failed');
});

test('codex: the catalog stays exec-only; it never starts app-server or reads quota', async t => {
  const cli = await fakeCli(t, 'codex', 'ok');
  const catalog = await readCatalog({ provider: 'codex' }, cli.options);
  assert.deepEqual(catalog.usage.windows, []);
  assert.equal(catalog.usage.available, false);
  const calls = await cli.audit();
  assert.deepEqual(calls.map(call => call.args), [['login', 'status']], 'only the official login status probe runs');
});

test('codex: windows are classified by window_minutes, not by slot (camelCase app-server shape, epoch seconds)', () => {
  const { windows, plan, reason } = codexUsageWindows({ rateLimits: { planType: 'plus', limitId: 'codex',
    // The weekly window in the primary slot and the session window in the secondary slot: length decides the label.
    primary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1_799_990_000 } } });
  assert.equal(reason, undefined);
  assert.equal(plan, 'plus');
  assert.deepEqual(windows, [
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 64, resetsAt: 1_800_000_000_000 },
    { label: 'Session limit', kind: 'session', usedPercent: 18, resetsAt: 1_799_990_000_000 },
  ]);
});

test('codex: snake_case rate_limits snapshots (token_count events) parse the same way', () => {
  const { windows } = codexUsageWindows({ rate_limits: {
    primary: { used_percent: 22.5, window_minutes: 300, resets_at: 1_800_000_000 },
    secondary: { used_percent: 71, window_minutes: 10080, resets_at: 1_800_500_000 } } });
  assert.deepEqual(windows, [
    { label: 'Session limit', kind: 'session', usedPercent: 22.5, resetsAt: 1_800_000_000_000 },
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 71, resetsAt: 1_800_500_000_000 },
  ]);
  assert.deepEqual(codexUsageWindows({ primary: { used_percent: 5, window_minutes: 300, resets_at: null } }).windows,
    [{ label: 'Session limit', kind: 'session', usedPercent: 5, resetsAt: null }], 'a bare snapshot');
});

test('codex: other metered buckets keep their name; missing or invalid windows are never 0', () => {
  const { windows } = codexUsageWindows({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1 } },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1 }, secondary: null },
      codex_spark: { limitId: 'codex_spark', limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 87, windowDurationMins: 10080, resetsAt: 2 } },
      broken: { primary: { usedPercent: null, windowDurationMins: 300 } },
    } });
  assert.deepEqual(windows.map(window => [window.label, window.usedPercent]), [['Session limit', 10], ['Weekly limit · GPT-5.3-Codex-Spark', 87]]);
  assert.deepEqual(codexUsageWindows({ rateLimits: { primary: null, secondary: { usedPercent: -3, windowDurationMins: 300 } } }), { windows: [], plan: null, reason: 'no-windows' });
  assert.deepEqual(codexUsageWindows({}), { windows: [], plan: null, reason: 'not-reported' });
  assert.deepEqual(codexUsageWindows(null), { windows: [], reason: 'invalid-response' });
  assert.deepEqual([codexWindowLabel(300).label, codexWindowLabel(10080).label, codexWindowLabel(1440).label, codexWindowLabel(60).label, codexWindowLabel(undefined).label],
    ['Session limit', 'Weekly limit', '1-day limit', '1-hour limit', 'Plan limit']);
});

async function fakeAppServer(t: any, mode: 'ok' | 'apikey' | 'error') {
  const root = await mkdtemp(join(tmpdir(), 'swarm-codex-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'codex.mjs'), auditFile = join(root, 'audit');
  await writeFile(file, `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const audit = data => fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify(data) + '\\n');
audit({ args });
if (args[0] !== 'app-server') process.exit(2);
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  audit({ method });
  if (id === undefined) return;
  const send = value => console.log(JSON.stringify({ id, ...value }));
  if (method === 'initialize') return send({ result: { userAgent: 'fixture' } });
  if (method === 'account/read') return send({ result: { account: ${JSON.stringify(mode)} === 'apikey' ? { type: 'apiKey' } : { type: 'chatgpt', planType: 'pro', email: 'secret@example.test' } } });
  if (method === 'account/rateLimits/read') return ${JSON.stringify(mode)} === 'error' ? send({ error: { code: -32600, message: 'private-sentinel' } })
    : send({ result: { rateLimits: { planType: 'pro', primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: 1800300000 } } } });
  send({ error: { code: -32601, message: 'unexpected' } });
});
`, { mode: 0o700 });
  return { options: { codexPath: file, env: { PATH: process.env.PATH, HOME: root }, fileCredentials: true },
    audit: async () => (await readFile(auditFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

test('codex: readUsage reads account/rateLimits/read through the signed-in CLI without a prompt or a turn', async t => {
  const cli = await fakeAppServer(t, 'ok');
  const usage = await readUsage({ provider: 'codex' }, cli.options);
  assert.equal(usage.available, true);
  assert.equal(usage.plan, 'pro');
  assert.deepEqual(usage.windows, [
    { label: 'Session limit', kind: 'session', usedPercent: 33, resetsAt: 1_800_000_000_000 },
    { label: 'Weekly limit', kind: 'weekly', usedPercent: 58, resetsAt: 1_800_300_000_000 },
  ]);
  assert.doesNotMatch(JSON.stringify(usage), /secret@example/);
  const calls = await cli.audit();
  assert.equal(calls[0].args[0], 'app-server');
  assert.ok(calls[0].args.includes('web_search="disabled"'), 'usage probes cannot search');
  assert.ok(calls[0].args.includes('cli_auth_credentials_store="file"'), 'uses the profile’s own CLI credential store');
  assert.deepEqual(calls.filter(call => call.method).map(call => call.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
});

test('codex: an API-key login or a failed read reports why, never a number', async t => {
  const apikey = await readUsage({ provider: 'codex' }, (await fakeAppServer(t, 'apikey')).options);
  assert.deepEqual([apikey.available, apikey.windows, apikey.reason], [false, [], 'not-available']);
  const failed = await fakeAppServer(t, 'error');
  const result = await readUsage({ provider: 'codex' }, failed.options);
  assert.deepEqual([result.available, result.windows, result.reason], [false, [], 'request-failed']);
  assert.doesNotMatch(JSON.stringify(result), /private-sentinel/);
  await assert.rejects(readUsage({ provider: 'claude' }, failed.options), /Codex only/);
});
