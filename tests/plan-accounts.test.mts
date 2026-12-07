// S22: more than one Claude or Codex plan sign-in per account (PAR-40 to PAR-49, PAR-59). Flag multi_plan_accounts.
// Real agent loop with a fake Claude CLI (tests/fixtures/plan-accounts-fake-claude.mjs) that names the plan account it
// ran for from its own CLAUDE_CONFIG_DIR. No external requests.
// Run: npm run test:plan-accounts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { after, mock, test } from 'node:test';
import Database from 'better-sqlite3';

import { FLAG_METADATA } from '../server/src/lib/flag-metadata.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-plan-accounts-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_') || key === 'SWARM_PLAN_ACCOUNTS_MAX') delete process.env[key];
// These cases isolate their named gates; account overrides below enable each tested feature.
for (const { feature } of FLAG_METADATA.productFlags) process.env[`SWARM_FLAG_${feature.toUpperCase()}`] = 'off';
const fake = path.join(root, 'claude.mjs');
fs.copyFileSync(new URL('./fixtures/plan-accounts-fake-claude.mjs', import.meta.url), fake);
fs.chmodSync(fake, 0o755);
const profiles = path.join(root, 'profiles');

Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: profiles, SESSION_SECRET: 'plan-accounts-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0', SWARM_CLI_CLAUDE_PATH: fake,
});
mock.method(globalThis, 'fetch', async (input: any) => { throw new Error(`No external requests in plan account tests: ${String(input?.url ?? input)}`); });
mock.method(console, 'warn', () => {});

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const { cliApi } = await import('../server/src/cli/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { savePlanStatus } = await import('../server/src/cli/status-history.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { acceptJob } = await import('../server/src/agent/jobs.js');
const { accountAgentCli } = await import('../server/src/cli/catalog.js');
const { hostedOptions, profilePath, requestPlanAccount, deleteHostedAccountProfile } = await import('../server/src/cli/hosted.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { scanWaits } = await import('../server/src/agent/waits.js');
const { planHoldFor, recheckPlanHolds, PLAN_HOLD_RECHECK_MS } = await import('../server/src/providers/plan-holds.js');
const { listRows } = await import('../server/src/store.js');
const limit = await import('../server/src/agent/limit-notice.js');
const pa = await import('../server/src/providers/plan-accounts.js');
const { planAccountEnvironment } = await import('../companion/cli-bridge.mjs');
const { RESTORE_DISCARDED_TABLES, RESTORE_KEPT_CLI_TABLES } = await import('../server/src/platform/backup.js');
const { unclassifiedMergeOwnership } = await import('../server/src/messaging/account-merge-data.js');
const { inventoryLegacySource } = await import('../server/src/platform/migration-inventory.js');

const app = new Hono().route('/api/cli', cliApi).route('/api', api);
after(async () => {
  await settleAgentJobs(); mock.restoreAll(); db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

type Mode = 'ok' | 'limit' | 'slow';
const setCase = (modes: Record<string, Mode> = {}, reset = 0) => fs.writeFileSync(path.join(root, 'case.json'), JSON.stringify({ modes, reset }));
setCase();
type Call = { key: string; configDir: string; home: string; mode: Mode; input: string };
const calls = (): Call[] => {
  const file = path.join(root, 'calls.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
};
const callsFor = (text: string) => calls().filter(c => c.input.includes(text));

let counter = 0;
function account(o: { flag?: 'on' | 'log' | 'off'; limits?: boolean } = {}) {
  const userId = `usr_planacct_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture account', Date.now(), 'UTC');
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(userId, userId, Date.now(), Date.now() + 3600_000, Date.now());
  selectCli(userId, 'claude');
  setOverride(userId, 'multi_plan_accounts', o.flag ?? 'on');
  if (o.limits) { setOverride(userId, 'plan_limit_hold', 'on'); setOverride(userId, 'bot_waits', 'on'); }
  const bot = (name: string, primary = false) => {
    const b = createBot(userId, { name, isPrimary: primary });
    db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
    db.prepare('UPDATE bots SET model=? WHERE id=?').run('claude/default', b.id);
    return b;
  };
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api${url}`, { method, headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'http://localhost:5173' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const post = async (botId: string, text: string) => { const r = await request('POST', `/bots/${botId}/messages`, { text }); assert.equal(r.status, 200, JSON.stringify(r.body)); };
  const send = async (botId: string, text: string) => { await post(botId, text); await settleAgentJobs(); };
  const rows = (botId: string) => listRows(botId, { limit: 500 }).map(r => ({ seq: r.seq, ...(r.body as any) }));
  const jobs = (botId: string) => db.prepare('SELECT id,state,binding FROM agent_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at,rowid').all(userId, botId) as { id: string; state: string; binding: string | null }[];
  /** A connected server account, as after a verified sign-in. */
  const connected = (label: string) => { const a = pa.addPlanAccount(userId, 'claude', label); pa.setPlanAccountStatus(userId, a.id, true); return pa.getPlanAccount(userId, a.id)!; };
  return { userId, bot, request, post, send, rows, jobs, connected };
}
const binding = (raw: string | null) => (raw ? JSON.parse(raw) : null);
const accountDir = (userId: string, key: string) => path.join(profilePath(userId), 'accounts', key);
const notices = (rows: any[]) => rows.filter(r => r.type === 'notice');
const replies = (rows: any[]) => rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string);

function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      out.push(r);
      if (fs.statSync(path.join(dir, r)).isDirectory()) walk(r);
    }
  };
  walk('');
  return out;
}

// ---------- PAR-40: registry and legacy migration ----------

test('legacy migration: one Claude and one Codex sign-in become 2 default rows and no file moves', async () => {
  const a = account();
  savePlanStatus(a.userId, { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: true, authenticated: true, subscription: true } });
  const home = profilePath(a.userId);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/.credentials.json'), 'fixture-claude-credential-not-real');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex/auth.json'), 'fixture-codex-credential-not-real');
  const before = tree(home);
  assert.equal(pa.ensureLegacyAccounts(a.userId), 2);
  assert.equal(pa.ensureLegacyAccounts(a.userId), 0, 'idempotent');
  const rows = db.prepare('SELECT provider,profile_key,is_default,status,label FROM cli_accounts WHERE user_id=? ORDER BY provider').all(a.userId);
  assert.deepEqual(rows, [
    { provider: 'claude', profile_key: 'legacy', is_default: 1, status: 'connected', label: 'Main' },
    { provider: 'codex', profile_key: 'legacy', is_default: 1, status: 'connected', label: 'Main' },
  ]);
  assert.deepEqual(tree(home), before, 'no file moved');
  // The legacy account keeps pointing at today's profile directory.
  assert.equal((await hostedOptions(a.userId)).env.CLAUDE_CONFIG_DIR, path.join(home, '.claude'));
  assert.equal(fs.readFileSync(path.join(home, '.claude/.credentials.json'), 'utf8'), 'fixture-claude-credential-not-real');
  // migrateLegacyPlanAccounts covers every account the same way and adds nothing twice.
  assert.equal(db.prepare('SELECT count(*) n FROM cli_accounts WHERE user_id=?').pluck().get(a.userId), 2);
  pa.migrateLegacyPlanAccounts();
  assert.equal(db.prepare('SELECT count(*) n FROM cli_accounts WHERE user_id=?').pluck().get(a.userId), 2);
});

test('the sixth account is refused; labels are unique per provider; one default per provider', async () => {
  const a = account();
  for (const label of ['Work', 'Personal', 'Side', 'Team']) pa.addPlanAccount(a.userId, 'claude', label);
  assert.equal(pa.listPlanAccounts(a.userId, 'claude').length, 5, 'legacy Main plus four');
  assert.throws(() => pa.addPlanAccount(a.userId, 'claude', 'Sixth'), (e: Error) => e.message === 'You can connect up to 5 Claude accounts.');
  const viaRoute = await a.request('POST', '/cli/accounts', { provider: 'claude', label: 'Sixth' });
  assert.equal(viaRoute.status, 409);
  assert.equal(viaRoute.body.error, 'You can connect up to 5 Claude accounts.');
  assert.throws(() => pa.addPlanAccount(a.userId, 'claude', 'Work'), /already have a Claude account named "Work"/);
  // Codex counts on its own.
  pa.addPlanAccount(a.userId, 'codex', 'Work');
  assert.equal(db.prepare("SELECT count(*) FROM cli_accounts WHERE user_id=? AND provider='claude' AND is_default=1").pluck().get(a.userId), 1);
  assert.throws(() => db.prepare("UPDATE cli_accounts SET is_default=1 WHERE user_id=? AND provider='claude'").run(a.userId), /UNIQUE/);
  const work = pa.listPlanAccounts(a.userId, 'claude').find(x => x.label === 'Work')!;
  pa.makeDefaultPlanAccount(a.userId, work.id);
  assert.equal(pa.defaultPlanAccount(a.userId, 'claude')!.id, work.id);
  // SWARM_PLAN_ACCOUNTS_MAX tunes the cap.
  process.env.SWARM_PLAN_ACCOUNTS_MAX = '6';
  try { assert.equal(pa.addPlanAccount(a.userId, 'claude', 'Sixth').label, 'Sixth'); }
  finally { delete process.env.SWARM_PLAN_ACCOUNTS_MAX; }
});

// ---------- PAR-49: credentials grep ----------

test('credentials grep: no cli_accounts column can hold a token', async () => {
  const columns = (db.prepare("SELECT name,type FROM pragma_table_info('cli_accounts') ORDER BY cid").all() as { name: string; type: string }[]);
  assert.deepEqual(columns.map(c => c.name), [...pa.CLI_ACCOUNT_COLUMNS], 'a new column needs review here');
  for (const c of columns) assert.doesNotMatch(c.name, /token|secret|credential|password|passwd|auth|cookie|session|hash|bearer|api_?key|oauth|refresh/i, c.name);
  const a = account();
  const token = `sk-ant-oat01-${'x'.repeat(90)}`;
  const insert = (label: string, key: string) => db.prepare(`INSERT INTO cli_accounts(id,user_id,provider,label,profile_key,location,status,is_default,created_at)
    VALUES (?,?,'claude',?,?,'server','signed_out',0,?)`).run(`pla_grep_${key.length}_${label.length}`, a.userId, label, key, Date.now());
  // A credential is far longer than a label, and has characters a profile key refuses.
  assert.throws(() => insert(token, 'grepkey'), /CHECK/);
  for (const key of [token, 'a/b', '../x', 'Upper', 'with_underscore', 'dot.key', '']) assert.throws(() => insert(`L${key.length}${Math.random()}`.slice(0, 20), key), /CHECK/, key);
  assert.throws(() => pa.addPlanAccount(a.userId, 'claude', token), /1 to 40 characters/);
  // After a sign-in the account's credential file exists on disk only; no row carries any of it.
  const work = a.connected('Work');
  const options = await hostedOptions(a.userId, work.profileKey);
  fs.writeFileSync(path.join(options.env.CLAUDE_CONFIG_DIR!, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  const dump = JSON.stringify(db.prepare('SELECT * FROM cli_accounts').all());
  assert.ok(!dump.includes(token) && !dump.includes('accessToken'));
  // The module never reads a credential file.
  const source = fs.readFileSync(new URL('../server/src/providers/plan-accounts.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /readFile|credentials\.json|auth\.json/);
});

// ---------- PAR-41: isolation ----------

test('isolation: each account has its own 0700 profile, and parallel runs never see the other account', async () => {
  const a = account();
  setCase();
  const work = a.connected('Work'), personal = a.connected('Personal');
  const optWork = await hostedOptions(a.userId, work.profileKey);
  const optPersonal = await hostedOptions(a.userId, personal.profileKey);
  const dirWork = accountDir(a.userId, work.profileKey), dirPersonal = accountDir(a.userId, personal.profileKey);
  for (const [opts, own, other] of [[optWork, dirWork, dirPersonal], [optPersonal, dirPersonal, dirWork]] as const) {
    for (const name of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
      assert.ok(opts.env[name]!.startsWith(own), `${name} under its own account`);
    }
    assert.ok(Object.values(opts.env).every(v => !String(v).startsWith(other)), 'no path under the other account');
    assert.equal(fs.statSync(own).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(own, '.claude')).mode & 0o777, 0o700);
  }
  assert.equal(fs.statSync(path.join(profilePath(a.userId), 'accounts')).mode & 0o777, 0o700);
  // Two Bots on two accounts, run in parallel through the agent loop; the fake CLI prints its CLAUDE_CONFIG_DIR.
  const scout = a.bot('Scout', true), reed = a.bot('Reed');
  pa.setBotPlanAccount(a.userId, scout.id, work.id);
  pa.setBotPlanAccount(a.userId, reed.id, personal.id);
  await Promise.all([a.post(scout.id, 'isolation scout'), a.post(reed.id, 'isolation reed')]);
  await settleAgentJobs();
  // Scout (the primary Bot) also sees Reed's chat in its prompt, so each call is matched by the folder it ran in.
  const runs = calls().filter(c => c.input.includes('isolation scout') || c.input.includes('isolation reed'));
  assert.deepEqual(runs.map(c => c.key).sort(), [work.profileKey, personal.profileKey].sort());
  for (const c of runs) {
    const own = c.key === work.profileKey ? dirWork : dirPersonal, other = c.key === work.profileKey ? dirPersonal : dirWork;
    assert.equal(c.configDir, path.join(own, '.claude'));
    assert.equal(c.home, own);
    assert.ok(!c.configDir.startsWith(other) && !c.home.startsWith(other));
  }
  assert.deepEqual(replies(a.rows(scout.id)), [`Reply from ${work.profileKey}.`]);
  assert.deepEqual(replies(a.rows(reed.id)), [`Reply from ${personal.profileKey}.`]);
});

// ---------- PAR-42: pinning ----------

test('pinning: each job binding names its own account; a settings change mid-run does not change the running job', async () => {
  const a = account();
  const work = a.connected('Work'), personal = a.connected('Personal');
  const scout = a.bot('Scout', true), reed = a.bot('Reed');
  pa.setBotPlanAccount(a.userId, scout.id, work.id);
  pa.setBotPlanAccount(a.userId, reed.id, personal.id);
  setCase({ [work.profileKey]: 'slow' });
  await a.post(scout.id, 'pinned slow run');
  await a.post(reed.id, 'pinned reed run');
  // Wait until Scout's CLI is running (the fake logs its call, then takes 700 ms to reply).
  for (let i = 0; i < 200 && !callsFor('pinned slow run').length; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(a.jobs(scout.id)[0].state, 'running');
  // Mid-run: Scout is moved to Personal and Personal becomes the default.
  const moved = await a.request('PUT', `/cli/accounts/bots/${scout.id}`, { account: personal.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  pa.makeDefaultPlanAccount(a.userId, personal.id);
  await settleAgentJobs();
  assert.equal(binding(a.jobs(scout.id)[0].binding).account_ref, work.id);
  assert.equal(binding(a.jobs(reed.id)[0].binding).account_ref, personal.id);
  assert.equal(callsFor('pinned slow run')[0].key, work.profileKey, 'the running job kept its account');
  assert.deepEqual(replies(a.rows(scout.id)), [`Reply from ${work.profileKey}.`], 'the running job finished on its account');
  assert.deepEqual(replies(a.rows(reed.id)), [`Reply from ${personal.profileKey}.`]);
  setCase();
  await a.send(scout.id, 'pinned next run');
  assert.equal(callsFor('pinned next run')[0].key, personal.profileKey, 'the next run uses the new choice');
  // A Bot on the provider default pins the concrete default at admission, so a later default change never moves it.
  const lark = a.bot('Lark');
  const job = acceptJob(lark.id, { type: 'user', text: 'queued on default' });
  pa.makeDefaultPlanAccount(a.userId, work.id);
  const pinned = binding(db.prepare('SELECT binding FROM agent_jobs WHERE id=?').pluck().get(job.id) as string);
  assert.equal(pinned.account_ref, personal.id);
  assert.equal(withUsage({ userId: a.userId, botId: lark.id, jobId: job.id, kind: 'chat' }, () => pa.requirePlanAccount(a.userId, 'claude'))!.id, personal.id);
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(job.id);
  // per_bot_binding off: a saved Bot billing choice left from S16 is not what runs; the account rule's plan is pinned.
  db.prepare("UPDATE bots SET billing='api' WHERE id=?").run(lark.id);
  const ruled = acceptJob(lark.id, { type: 'user', text: 'queued under the account rule' });
  pa.makeDefaultPlanAccount(a.userId, personal.id);
  const ruledBinding = binding(db.prepare('SELECT binding FROM agent_jobs WHERE id=?').pluck().get(ruled.id) as string);
  assert.deepEqual([ruledBinding.provider, ruledBinding.account_ref], ['claude', work.id]);
  assert.equal(withUsage({ userId: a.userId, botId: lark.id, jobId: ruled.id, kind: 'chat' }, () => pa.requirePlanAccount(a.userId, 'claude'))!.id, work.id);
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(ruled.id);
});

// ---------- PAR-43, PAR-46: routing and per-account holds ----------

test('routing: account A held, B free: A waits and runs on A after the reset, B runs at once, nothing crosses', async () => {
  const a = account({ limits: true });
  const work = a.connected('Work'), personal = a.connected('Personal');
  const scout = a.bot('Scout', true), reed = a.bot('Reed');
  pa.setBotPlanAccount(a.userId, scout.id, work.id);
  pa.setBotPlanAccount(a.userId, reed.id, personal.id);
  const reset = Date.now() + 2 * 3600_000;
  setCase({ [work.profileKey]: 'limit' }, reset);
  await a.send(scout.id, 'routing first on A');
  const hold = planHoldFor(a.userId, 'claude', work.id);
  assert.ok(hold, 'A is held');
  assert.equal(planHoldFor(a.userId, 'claude', personal.id), null, 'B is not held');
  assert.equal(planHoldFor(a.userId, 'claude', 'default'), null, 'the default key is not held');
  const [notice] = notices(a.rows(scout.id)).filter(n => n.limit);
  assert.match(notice.text, /^Your Claude plan "Work" has reached its 5-hour usage limit\. It resets /);
  assert.equal(notice.limit.accountRef, work.id);
  assert.equal(limit.activeHold(a.userId, reed.id), null, 'a hold on A does not pause B');
  assert.ok(limit.activeHold(a.userId, scout.id));
  // B runs at once.
  await a.send(reed.id, 'routing B runs now');
  assert.deepEqual(callsFor('routing B runs now').map(c => c.key), [personal.profileKey]);
  // A's next message waits for A's reset as one limit_reset wait; no CLI call.
  await a.send(scout.id, 'routing A waits');
  assert.equal(callsFor('routing A waits').length, 0);
  const wait = db.prepare("SELECT spec FROM bot_waits WHERE user_id=? AND bot_id=? AND kind='limit_reset' AND status='waiting'").pluck().get(a.userId, scout.id) as string;
  assert.equal(JSON.parse(wait).accountRef, work.id);
  // Before the reset nothing fires; after it, the message runs on A.
  setCase();
  await scanWaits(reset - 60_000); await settleAgentJobs();
  assert.equal(callsFor('routing A waits').length, 0);
  await scanWaits(reset + 1000); await settleAgentJobs();
  assert.deepEqual(callsFor('routing A waits').map(c => c.key), [work.profileKey]);
  // Every reply names the account it ran on: Scout only ever ran on Work, Reed only on Personal.
  assert.deepEqual([...new Set(replies(a.rows(scout.id)))], [`Reply from ${work.profileKey}.`], 'no job crossed accounts');
  assert.deepEqual([...new Set(replies(a.rows(reed.id)))], [`Reply from ${personal.profileKey}.`], 'no job crossed accounts');
});

test('per-account holds on a fake clock: a hold on A never pauses B, and never borrows the default account reading', () => {
  const a = account({ limits: true });
  const work = a.connected('Work'), personal = a.connected('Personal');
  const t0 = Date.UTC(2026, 11, 7, 10, 0);
  const hold = db.prepare(`INSERT INTO plan_limit_holds(user_id,provider,account_ref,window,resets_at,reset_approx,observed_at,source,cleared_at,next_check_at)
    VALUES (?,?,?,?,?,0,?,'cli_error',NULL,?)`);
  hold.run(a.userId, 'claude', work.id, 'five_hour', null, t0, t0 + PLAN_HOLD_RECHECK_MS);
  hold.run(a.userId, 'claude', personal.id, 'five_hour', t0 + 3600_000, t0, t0 + 3600_000);
  assert.ok(planHoldFor(a.userId, 'claude', work.id));
  assert.equal(planHoldFor(a.userId, 'claude', 'default'), null);
  // Fake clock: A (no reset known) is retried after one recheck interval; B ends at its own reset, not before.
  recheckPlanHolds(t0 + PLAN_HOLD_RECHECK_MS - 1);
  assert.ok(planHoldFor(a.userId, 'claude', work.id));
  recheckPlanHolds(t0 + PLAN_HOLD_RECHECK_MS);
  assert.equal(planHoldFor(a.userId, 'claude', work.id), null);
  assert.ok(planHoldFor(a.userId, 'claude', personal.id), 'B keeps its own hold');
  recheckPlanHolds(t0 + 3600_000);
  assert.equal(planHoldFor(a.userId, 'claude', personal.id), null);
});

test('copy: notices with one account are unchanged; with two they name the label', () => {
  const a = account();
  const legacy = pa.listPlanAccounts(a.userId, 'claude')[0];
  assert.equal(pa.planDisplayName(a.userId, 'claude', legacy), 'Claude plan');
  const base = { provider: 'claude' as const, window: 'five_hour', resetsAt: Date.UTC(2026, 11, 7, 15, 40), hasApiKey: false, timeZone: 'UTC', now: Date.UTC(2026, 11, 7, 10, 0) };
  assert.equal(limit.limitNoticeText(base), 'Your Claude plan has reached its 5-hour usage limit. It resets at 3:40 PM.');
  assert.equal(limit.limitNoticeText({ ...base, planName: pa.planDisplayName(a.userId, 'claude', legacy) }), 'Your Claude plan has reached its 5-hour usage limit. It resets at 3:40 PM.');
  const work = a.connected('Work');
  assert.equal(limit.limitNoticeText({ ...base, planName: pa.planDisplayName(a.userId, 'claude', work) }), 'Your Claude plan "Work" has reached its 5-hour usage limit. It resets at 3:40 PM.');
  assert.equal(pa.accountOptionLabel('claude', 'Work'), 'Claude plan: Work');
});

// ---------- PAR-47: removal and sign out ----------

test('removal: a queued job gets the blocker, nothing runs, the profile directory is gone, other accounts untouched', async () => {
  const a = account();
  setCase();
  const work = a.connected('Work'), personal = a.connected('Personal');
  const scout = a.bot('Scout', true), reed = a.bot('Reed');
  pa.setBotPlanAccount(a.userId, scout.id, work.id);
  pa.setBotPlanAccount(a.userId, reed.id, personal.id);
  await hostedOptions(a.userId, work.profileKey);
  const other = await hostedOptions(a.userId, personal.profileKey);
  fs.writeFileSync(path.join(other.env.CLAUDE_CONFIG_DIR!, '.credentials.json'), 'fixture-personal-credential');
  const queued = acceptJob(scout.id, { type: 'user', text: 'queued before removal' });
  // Without confirmation nothing changes; the confirmation names the Bots that use the account.
  const preview = await a.request('DELETE', `/cli/accounts/${work.id}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.needsConfirm, true);
  assert.equal(preview.body.confirm, 'Remove the Claude account "Work"? Scout uses it. They will not switch to another account; you choose one for them.');
  assert.equal(preview.body.queued, 1);
  assert.ok(fs.existsSync(accountDir(a.userId, work.profileKey)), 'not deleted before confirmation');
  // A run in progress on the account blocks removal.
  await assert.rejects(pa.retirePlanAccount(a.userId, work.id, { remove: true, confirm: true, botPlan: accountAgentCli, isRunning: () => true, deleteProfile: async () => {} }), /working on this account right now/);
  const removed = await a.request('DELETE', `/cli/accounts/${work.id}?confirm=1`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(pa.getPlanAccount(a.userId, work.id)!.status, 'removed');
  assert.ok(!fs.existsSync(accountDir(a.userId, work.profileKey)), 'profile directory removed');
  assert.equal(fs.readFileSync(path.join(other.env.CLAUDE_CONFIG_DIR!, '.credentials.json'), 'utf8'), 'fixture-personal-credential', 'other account untouched');
  assert.equal(db.prepare('SELECT plan_account_ref FROM bots WHERE id=?').pluck().get(scout.id), work.id, 'the Bot keeps its choice');
  const blocker = 'Scout\'s plan account "Work" was removed. Choose another account to continue.';
  // The queued job stays pinned to Work and resolves to the blocker, never to another account.
  assert.equal(binding(db.prepare('SELECT binding FROM agent_jobs WHERE id=?').pluck().get(queued.id) as string).account_ref, work.id);
  assert.throws(() => withUsage({ userId: a.userId, botId: scout.id, jobId: queued.id, kind: 'chat' }, () => pa.requirePlanAccount(a.userId, 'claude')), (e: Error) => e instanceof pa.PlanAccountBlocked && e.message === blocker);
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(queued.id);
  // A new message shows the blocker and no CLI runs.
  const before = calls().length;
  await a.send(scout.id, 'after removal');
  assert.equal(calls().length, before, 'nothing ran');
  const [notice] = notices(a.rows(scout.id));
  assert.equal(notice.text, blocker);
  const picker = await a.request('GET', `/cli/accounts/bots/${scout.id}`);
  assert.equal(picker.body.blocked, blocker);
  assert.ok(picker.body.options.some((o: any) => o.label === 'Claude plan: Work (removed)'));
  // Reed on Personal is untouched.
  await a.send(reed.id, 'reed after removal');
  assert.deepEqual(callsFor('reed after removal').map(c => c.key), [personal.profileKey]);
  // Signing out keeps the row and blocks its Bots the same way.
  await a.request('POST', `/cli/accounts/${personal.id}/sign-out`);
  assert.equal(pa.getPlanAccount(a.userId, personal.id)!.status, 'signed_out');
  assert.ok(!fs.existsSync(accountDir(a.userId, personal.profileKey)));
  await a.send(reed.id, 'reed after sign out');
  assert.equal(callsFor('reed after sign out').length, 0);
  assert.equal(notices(a.rows(reed.id)).at(-1).text, 'Reed\'s plan account "Personal" is signed out. Sign in again, or choose another account to continue.');
});

// ---------- PAR-45: the account key crosses every runner boundary ----------

test('tenant and bridge boundary: the key selects its own profile, a bad or missing key fails closed', async () => {
  // Server side: a malformed key never falls back to the default profile.
  assert.equal(requestPlanAccount({ provider: 'claude' }), undefined);
  assert.equal(requestPlanAccount({ account: 'legacy' }), undefined);
  for (const bad of ['../etc', 'A', 'a/b', 7, '']) assert.throws(() => requestPlanAccount({ account: bad }), /No other account was used/);
  const a = account();
  await assert.rejects(hostedOptions(a.userId, '../escape'), /No other account was used/);
  // Bridge fixture: the account's own folder on the computer, or a refusal.
  const bridgeRoot = path.join(root, 'bridge-accounts');
  fs.mkdirSync(path.join(bridgeRoot, 'bkey'), { recursive: true });
  const base = { PATH: '/usr/bin', HOME: '/home/someone', SWARM_PLAN_ACCOUNTS_DIR: bridgeRoot };
  assert.equal(await planAccountEnvironment(undefined, base), undefined);
  assert.equal(await planAccountEnvironment('legacy', base), undefined);
  const envB = await planAccountEnvironment('bkey', base);
  for (const name of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) assert.ok(envB[name].startsWith(path.join(bridgeRoot, 'bkey')), name);
  await assert.rejects(planAccountEnvironment('missing', base), /no sign-in for this plan account/);
  // macOS keeps one Claude sign-in in the Keychain for every folder: a second Claude account is refused there, Codex is not.
  await assert.rejects(planAccountEnvironment('bkey', base, 'claude', 'darwin'), /Keychain/);
  assert.ok((await planAccountEnvironment('bkey', base, 'codex', 'darwin')).CODEX_HOME.startsWith(path.join(bridgeRoot, 'bkey')));
  assert.ok((await planAccountEnvironment('bkey', base, 'claude', 'linux')).CLAUDE_CONFIG_DIR.startsWith(path.join(bridgeRoot, 'bkey')));
  await assert.rejects(planAccountEnvironment('../x', base), /No other account was used/);
  // Tenant fixture: the isolated worker refuses a malformed key before any CLI starts.
  const worker = spawn(process.execPath, [new URL('../infra/tenant-host/worker.mjs', import.meta.url).pathname, 'cli'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  worker.stdout.on('data', d => { out += d; });
  worker.stdin.write(JSON.stringify({ provider: 'claude', operation: 'status', account: '../other-tenant' }) + '\n');
  const code = await new Promise<number | null>(resolve => worker.on('exit', resolve));
  assert.equal(code, 1);
  assert.match(out, /"type":"error"/);
  assert.doesNotMatch(out, /"type":"ready"/);
  // A tenant generation for account B carries B's key to the worker (subscription client message).
  const client = fs.readFileSync(new URL('../server/src/runtime/subscription-client.ts', import.meta.url), 'utf8');
  assert.match(client, /options\.planAccount \? \{ account: options\.planAccount \}/);
});

// ---------- MPR-33.3: tenant isolation of reads ----------

test('tenant isolation of cli_accounts reads: another account never sees or uses these rows', async () => {
  const one = account(), two = account();
  const work = one.connected('Work');
  const oneBot = one.bot('Scout', true), twoBot = two.bot('Reed', true);
  assert.ok(pa.listPlanAccounts(two.userId).every(x => x.userId === two.userId));
  assert.ok(!pa.listPlanAccounts(two.userId).some(x => x.id === work.id));
  assert.equal(pa.getPlanAccount(two.userId, work.id), null);
  assert.deepEqual(pa.resolvePlanAccount(two.userId, 'claude', work.id), { ok: false, reason: 'missing', account: null });
  assert.throws(() => pa.setBotPlanAccount(two.userId, twoBot.id, work.id), /no longer available/);
  assert.equal((await two.request('PUT', `/cli/accounts/bots/${twoBot.id}`, { account: work.id })).status, 404);
  assert.equal((await two.request('GET', `/cli/accounts/bots/${oneBot.id}`)).status, 404);
  assert.equal((await two.request('DELETE', `/cli/accounts/${work.id}?confirm=1`)).status, 404);
  assert.equal((await two.request('PATCH', `/cli/accounts/${work.id}`, { label: 'Mine' })).status, 404);
  const listed = await two.request('GET', '/cli/accounts');
  assert.ok(!JSON.stringify(listed.body).includes(work.id));
  // A forged reference on a Bot resolves to the blocker, never to the other account's profile.
  db.prepare('UPDATE bots SET plan_account_ref=? WHERE id=?').run(work.id, twoBot.id);
  const before = calls().length;
  await two.send(twoBot.id, 'forged reference');
  assert.equal(calls().length, before);
  assert.equal(notices(two.rows(twoBot.id))[0].text, 'Reed has no Claude plan account to run on. Choose another account to continue.');
});

// ---------- flag off: one sign-in per provider, no picker ----------

test('flag off: one sign-in per provider exactly as main, no picker, nothing written', async () => {
  const a = account({ flag: 'off' });
  setCase();
  const scout = a.bot('Scout', true);
  assert.deepEqual((await a.request('GET', '/cli/accounts')).body, { enabled: false });
  assert.deepEqual((await a.request('GET', `/cli/accounts/bots/${scout.id}`)).body, { enabled: false });
  assert.equal((await a.request('POST', '/cli/accounts', { provider: 'claude', label: 'Work' })).status, 404);
  await a.send(scout.id, 'flag off run');
  assert.equal(db.prepare('SELECT count(*) FROM cli_accounts WHERE user_id=?').pluck().get(a.userId), 0);
  assert.equal(a.jobs(scout.id)[0].binding, null);
  assert.equal(callsFor('flag off run')[0].configDir, path.join(profilePath(a.userId), '.claude'));
  // log: legacy rows and observations only; runs still use today's profile.
  const b = account({ flag: 'log' });
  const reed = b.bot('Reed', true);
  await b.send(reed.id, 'flag log run');
  assert.equal(callsFor('flag log run')[0].configDir, path.join(profilePath(b.userId), '.claude'));
  assert.equal(b.jobs(reed.id)[0].binding, null);
  assert.ok((db.prepare("SELECT count(*) FROM gate_observations WHERE user_id=? AND flag='multi_plan_accounts'").pluck().get(b.userId) as number) >= 1);
});

// ---------- PAR-44, PAR-59: picker data ----------

test('picker: shown only with more than one account; options read "Claude plan: <label>"', async () => {
  const a = account();
  savePlanStatus(a.userId, { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
  const scout = a.bot('Scout', true);
  const one = await a.request('GET', `/cli/accounts/bots/${scout.id}`);
  assert.equal(one.body.show, false, 'one account: no picker');
  const work = a.connected('Work');
  const two = await a.request('GET', `/cli/accounts/bots/${scout.id}`);
  assert.equal(two.body.show, true);
  assert.deepEqual(two.body.options.map((o: any) => o.label), ['Default (Claude plan: Main)', 'Claude plan: Main', 'Claude plan: Work']);
  const set = await a.request('PUT', `/cli/accounts/bots/${scout.id}`, { account: work.id });
  assert.equal(set.body.value, work.id);
  const list = await a.request('GET', '/cli/accounts');
  const claude = list.body.providers.find((p: any) => p.provider === 'claude');
  assert.deepEqual(claude.accounts.map((x: any) => [x.label, x.statusText, x.isDefault]), [['Main', 'Connected', true], ['Work', 'Connected', false]]);
});

// ---------- PAR-48: backup, tenant migration and account merge ----------

test('backup, tenant migration and account merge list cli_accounts like cli_pairings', async () => {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'cli\\_%' ESCAPE '\\'").pluck().all() as string[]).sort();
  assert.ok(tables.includes('cli_accounts'));
  const discarded = new Set<string>(RESTORE_DISCARDED_TABLES), kept = new Set<string>(RESTORE_KEPT_CLI_TABLES);
  for (const table of tables) assert.ok(discarded.has(table) !== kept.has(table), `backup restore classifies ${table} exactly once`);
  assert.ok(kept.has('cli_accounts') && discarded.has('cli_pairings'));
  assert.deepEqual(unclassifiedMergeOwnership(db).filter(c => c.startsWith('cli_accounts.')), [], 'account merge classifies cli_accounts');
  const merge = fs.readFileSync(new URL('../server/src/messaging/account-merge-data.ts', import.meta.url), 'utf8');
  assert.match(merge, /cli_accounts: discard,/);
  assert.match(merge, /cli_pairings: discard,/);

  // Migration inventory: a registered account's credentials map into its provider's tenant profile.
  const sum = (v: string) => createHash('sha256').update(v).digest('hex');
  const dir = path.join(root, 'inventory');
  const sourceSnapshot = path.join(dir, 'source.db'), filesRoot = path.join(dir, 'files'), cliProfilesRoot = path.join(dir, 'cli');
  fs.mkdirSync(filesRoot, { recursive: true });
  const tenant = 'usr_inventory_fixture';
  const source = new Database(sourceSnapshot);
  source.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);CREATE TABLE bots(id TEXT PRIMARY KEY,user_id TEXT,hidden INTEGER DEFAULT 0);
    CREATE TABLE cli_accounts(id TEXT PRIMARY KEY,user_id TEXT,provider TEXT,label TEXT,profile_key TEXT,location TEXT,status TEXT,is_default INTEGER,created_at INTEGER,last_used_at INTEGER,signed_out_at INTEGER);`);
  source.prepare('INSERT INTO users VALUES(?)').run(tenant);
  source.prepare("INSERT INTO cli_accounts VALUES('pla_1',?,'claude','Work','work1','server','connected',0,0,NULL,NULL)").run(tenant);
  source.close();
  const owner = sum(tenant);
  fs.mkdirSync(path.join(cliProfilesRoot, owner, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cliProfilesRoot, owner, '.claude/.credentials.json'), 'legacy fixture');
  fs.mkdirSync(path.join(cliProfilesRoot, owner, 'accounts/work1/.claude'), { recursive: true });
  fs.writeFileSync(path.join(cliProfilesRoot, owner, 'accounts/work1/.claude/.credentials.json'), 'work fixture');
  fs.mkdirSync(path.join(cliProfilesRoot, owner, 'accounts/stray'), { recursive: true });
  fs.writeFileSync(path.join(cliProfilesRoot, owner, 'accounts/stray/file'), 'unknown');
  const inventory = await inventoryLegacySource({ tenant, sourceSnapshot, filesRoot, cliProfilesRoot }) as any;
  assert.deepEqual(inventory.planAccounts, [{ provider: 'claude', profileKey: 'work1', location: 'server' }]);
  const destinations = inventory.entries.map((e: any) => e.destination);
  assert.ok(destinations.includes('subscriptions/claude/.claude/.credentials.json'));
  assert.ok(destinations.includes('subscriptions/claude/accounts/work1/.claude/.credentials.json'));
  assert.ok(inventory.issues.some((i: any) => i.code === 'unmapped_profile_file' && i.location.endsWith('accounts/stray/file')), 'an unknown account folder is reported, never discarded');
});

test('deleting one account profile in the hosted runner leaves today\'s profile and other accounts', async () => {
  const a = account();
  const work = a.connected('Work'), personal = a.connected('Personal');
  await hostedOptions(a.userId, work.profileKey); await hostedOptions(a.userId, personal.profileKey);
  const legacy = await hostedOptions(a.userId);
  fs.writeFileSync(path.join(legacy.env.CLAUDE_CONFIG_DIR!, '.credentials.json'), 'legacy');
  await deleteHostedAccountProfile(a.userId, work);
  assert.ok(!fs.existsSync(accountDir(a.userId, work.profileKey)));
  assert.ok(fs.existsSync(accountDir(a.userId, personal.profileKey)));
  assert.ok(fs.existsSync(path.join(legacy.env.CLAUDE_CONFIG_DIR!, '.credentials.json')));
  // The legacy account removes only its provider's files, never the accounts folder.
  await deleteHostedAccountProfile(a.userId, { profileKey: 'legacy', provider: 'claude' });
  assert.ok(!fs.existsSync(path.join(profilePath(a.userId), '.claude')));
  assert.ok(fs.existsSync(accountDir(a.userId, personal.profileKey)));
});
