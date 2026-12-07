// Bot waits (server/src/agent/waits.ts): fire exactly once across concurrent scans, processes and restarts (MPR-06.2).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-bot-waits-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'bot-waits-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const waits = await import('../server/src/agent/waits.js');
const { createWait, cancelWait, getWait, listWaits, scanWaits, registerWaitKind, waitKinds } = waits;
const { recordPlanLimit, clearPlanHold } = await import('../server/src/providers/plan-holds.js');
const { tickProactive, settleProactive } = await import('../server/src/proactive.js');

mock.method(console, 'warn', () => {});
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.UTC(2026, 11, 6, 12, 0);
const HOUR = 3600_000;
let counter = 0;
function account(mode: 'off' | 'log' | 'on' | null = 'on') {
  const user = `usr_wait_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.test`, user, T0);
  const bot = `${user}_bot`;
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(bot, user, 'Waiter', T0, T0);
  if (mode) setOverride(user, 'bot_waits', mode);
  return { user, bot };
}
const waitJobs = (waitId: string) => db.prepare("SELECT id,state FROM agent_jobs WHERE json_extract(trigger,'$.type')='wait' AND json_extract(trigger,'$.waitId')=?").all(waitId) as { id: string; state: string }[];
const dispatches = () => (db.prepare('SELECT count(*) n FROM tool_dispatches').get() as { n: number }).n;
const row = (id: string) => db.prepare('SELECT * FROM bot_waits WHERE id=?').get(id) as any;
const decisions = (user: string) => (db.prepare("SELECT decision FROM gate_observations WHERE user_id=? AND flag='bot_waits' ORDER BY created_at,rowid").all(user) as any[]).map(o => o.decision);

/** A scan in a separate process; all start together at `startAt` so they overlap. */
function scanInProcess(time: number, startAt: number): Promise<{ fired: { waitId: string; jobId: string | null }[]; expired: string[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(repo, 'tests/fixtures/bot-waits-scan.mts'), String(time), String(startAt)], { cwd: repo, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`scan process exited ${code}: ${err.slice(-2000)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`scan process output: ${out} ${err.slice(-2000)}`)); }
    });
  });
}

test('the registry has time and limit_reset, and later slices can add kinds', () => {
  assert.deepEqual(waitKinds().slice(0, 2), ['time', 'limit_reset']);
  registerWaitKind('test_never', { parse: () => ({}), firstCheckAt: (_s, ctx) => ctx.now, check: (_s, ctx) => ({ fire: false, nextCheckAt: ctx.now + HOUR }) });
  assert.throws(() => registerWaitKind('test_never', { parse: () => ({}), firstCheckAt: () => 0, check: () => ({ fire: true }) }), /already registered/);
  assert.throws(() => registerWaitKind('Bad Kind', { parse: () => ({}), firstCheckAt: () => 0, check: () => ({ fire: true }) }), /Invalid wait kind/);
});

test('a time wait fires exactly once across two concurrent scans in one process', async () => {
  const { user, bot } = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, reason: 'check back in an hour', originJobId: 'job_origin', now: T0 });
  assert.equal(wait.status, 'waiting');
  assert.equal(wait.nextCheckAt, T0 + HOUR);
  // Not due yet.
  const early = await scanWaits(T0 + HOUR - 1);
  assert.equal(early.fired.length, 0);
  const [a, b] = await Promise.all([scanWaits(T0 + HOUR), scanWaits(T0 + HOUR)]);
  assert.equal(a.fired.length + b.fired.length, 1);
  const jobs = waitJobs(wait.id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].state, 'queued');
  const fired = getWait(user, wait.id)!;
  assert.equal(fired.status, 'fired');
  assert.equal(fired.firedJobId, jobs[0].id);
  assert.equal(fired.decidedAt, T0 + HOUR);
  // Later scans never fire it again.
  await scanWaits(T0 + 2 * HOUR);
  assert.equal(waitJobs(wait.id).length, 1);
  assert.equal(dispatches(), 0, 'a wait fire dispatches no tool call');
  assert.deepEqual(decisions(user), ['fire']);
});

test('a time wait fires exactly once across concurrent processes and a simulated restart', async () => {
  const { user, bot } = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  const startAt = Date.now() + 1500;
  const results = await Promise.all([scanInProcess(T0 + HOUR, startAt), scanInProcess(T0 + HOUR, startAt), scanInProcess(T0 + HOUR, startAt)]);
  assert.equal(results.reduce((n, r) => n + r.fired.length, 0), 1, 'one process fires it');
  assert.equal(waitJobs(wait.id).length, 1);
  assert.equal(row(wait.id).fired_job_id, waitJobs(wait.id)[0].id);
  // A restart (a new process) after the fire finds nothing to do.
  const after = await scanInProcess(T0 + 2 * HOUR, 0);
  assert.equal(after.fired.length, 0);
  assert.equal(waitJobs(wait.id).length, 1);
  assert.equal(dispatches(), 0);
});

test('overlapping processes that all see the wait as due still fire it once (the status guard)', async () => {
  const { user, bot } = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  // The child processes register test_slow_time; its check holds every scan open for 300 ms after reading the row.
  db.prepare("UPDATE bot_waits SET kind='test_slow_time' WHERE id=?").run(wait.id);
  const startAt = Date.now() + 1500;
  const results = await Promise.all([scanInProcess(T0 + HOUR, startAt), scanInProcess(T0 + HOUR, startAt), scanInProcess(T0 + HOUR, startAt)]);
  assert.equal(results.reduce((n, r) => n + r.fired.length, 0), 1);
  assert.equal(waitJobs(wait.id).length, 1);
  assert.equal(row(wait.id).status, 'fired');
  assert.equal(row(wait.id).fired_job_id, waitJobs(wait.id)[0].id);
  assert.equal(dispatches(), 0);
});

test('a fire that cannot start its job rolls back and stays waiting; a failing check backs off', async () => {
  const { user, bot } = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  // A full task queue makes acceptJob throw inside the fire transaction: the claim rolls back.
  const fill = db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,?,?,'{\"type\":\"system\",\"text\":\"x\"}','queued',?)");
  for (let i = 0; i < 64; i++) fill.run(`job_fill_${user}_${i}`, user, bot, T0);
  await scanWaits(T0 + HOUR);
  assert.equal(row(wait.id).status, 'waiting');
  assert.equal(row(wait.id).fired_job_id, null);
  assert.equal(row(wait.id).decided_at, null);
  assert.equal(row(wait.id).errors, 1);
  assert.equal(row(wait.id).next_check_at, T0 + HOUR + 60_000, 'backs off one minute');
  assert.equal(waitJobs(wait.id).length, 0);
  db.prepare("DELETE FROM agent_jobs WHERE id LIKE ?").run(`job_fill_${user}_%`);
  await scanWaits(T0 + HOUR + 60_000);
  assert.equal(row(wait.id).status, 'fired');
  assert.equal(waitJobs(wait.id).length, 1);

  // A failing check counts an error and backs off exponentially.
  const broken = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  db.prepare("UPDATE bot_waits SET kind='no_such_kind' WHERE id=?").run(broken.id);
  await scanWaits(T0 + HOUR);
  await scanWaits(T0 + HOUR + 60_000);
  assert.equal(row(broken.id).errors, 2);
  assert.equal(row(broken.id).next_check_at, T0 + HOUR + 60_000 + 120_000);
  assert.equal(row(broken.id).status, 'waiting');
  // fired_job_id is unique: one job can never belong to two fires.
  assert.throws(() => db.prepare('UPDATE bot_waits SET fired_job_id=? WHERE id=?').run(row(wait.id).fired_job_id, broken.id), /UNIQUE/);
  assert.equal(dispatches(), 0);
});

test('limit_reset fires at the first tick after the plan hold resets', async () => {
  const { user, bot } = account('on');
  setOverride(user, 'plan_limit_hold', 'log');
  const resetsAt = T0 + 2 * HOUR;
  recordPlanLimit({ userId: user, provider: 'claude-cli', now: T0,
    error: Object.assign(new Error('Claude subscription rate limit reached. Try again later.'), { name: 'RunnerError', code: 'rate_limit', window: '5h', resetsAt }) });
  const wait = createWait({ userId: user, botId: bot, kind: 'limit_reset', spec: { provider: 'claude-cli' }, now: T0 });
  assert.deepEqual(wait.spec, { provider: 'claude' });
  await scanWaits(T0);
  assert.equal(row(wait.id).status, 'waiting');
  assert.equal(row(wait.id).next_check_at, resetsAt, 'the next check is the reset');
  await scanWaits(resetsAt - 1);
  assert.equal(row(wait.id).status, 'waiting');
  // The first tick at or after the reset fires it, through tickProactive.
  tickProactive(resetsAt + 30_000);
  await settleProactive();
  assert.equal(row(wait.id).status, 'fired');
  assert.equal(waitJobs(wait.id).length, 1);

  // With the hold cleared by a successful call, a limit_reset wait fires on the next tick.
  recordPlanLimit({ userId: user, provider: 'codex-cli', now: T0,
    error: Object.assign(new Error('Codex subscription rate limit reached. Try again later.'), { name: 'RunnerError', code: 'rate_limit' }) });
  const codex = createWait({ userId: user, botId: bot, kind: 'limit_reset', spec: { provider: 'codex' }, now: T0 });
  await scanWaits(T0 + 60_000);
  assert.equal(row(codex.id).status, 'waiting', 'no known reset: wait for the hold');
  assert.ok(row(codex.id).next_check_at >= T0 + 2 * 60_000);
  clearPlanHold(user, 'codex-cli', { now: T0 + 5 * 60_000 });
  await scanWaits(row(codex.id).next_check_at);
  assert.equal(row(codex.id).status, 'fired');
  assert.equal(dispatches(), 0);
});

test('a wait expires at its expiry and never fires afterwards', async () => {
  const { user, bot } = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + 3 * HOUR }, expiresAt: T0 + HOUR, now: T0 });
  assert.equal(wait.nextCheckAt, T0 + HOUR, 'checked no later than its expiry');
  const result = await scanWaits(T0 + HOUR);
  assert.deepEqual(result.expired, [wait.id]);
  assert.equal(row(wait.id).status, 'expired');
  await scanWaits(T0 + 4 * HOUR);
  assert.equal(row(wait.id).status, 'expired');
  assert.equal(waitJobs(wait.id).length, 0);
  assert.deepEqual(decisions(user), ['expire']);
  assert.throws(() => createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, expiresAt: T0 + 31 * 24 * HOUR, now: T0 }), /30 days/);
  assert.throws(() => createWait({ userId: user, botId: bot, kind: 'time', spec: { at: 'soon' }, now: T0 }), /time in milliseconds/);
  assert.throws(() => createWait({ userId: user, botId: bot, kind: 'limit_reset', spec: { provider: 'openai' }, now: T0 }), /plan provider/);
  assert.throws(() => createWait({ userId: user, botId: bot, kind: 'nope', spec: {}, now: T0 }), /Unknown wait kind/);
});

test('a cancelled wait never fires; cancel and reads are scoped to the account', async () => {
  const { user, bot } = account('on');
  const other = account('on');
  const wait = createWait({ userId: user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  assert.equal(cancelWait(other.user, wait.id, T0 + 1), false, 'another account cannot cancel it');
  assert.equal(getWait(other.user, wait.id), null, 'another account cannot read it');
  assert.deepEqual(listWaits(other.user), []);
  assert.throws(() => createWait({ userId: other.user, botId: bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 }), /Agent not found/);
  assert.equal(cancelWait(user, wait.id, T0 + 2), true);
  assert.equal(cancelWait(user, wait.id, T0 + 3), false, 'already cancelled');
  await scanWaits(T0 + 2 * HOUR);
  assert.equal(row(wait.id).status, 'cancelled');
  assert.equal(row(wait.id).decided_at, T0 + 2);
  assert.equal(waitJobs(wait.id).length, 0);
  assert.deepEqual(listWaits(user, { status: 'cancelled' }).map(w => w.id), [wait.id]);
});

test('off rejects new waits but drains accepted promises; log decides without starting a job', async () => {
  const off = account(null);
  assert.throws(() => createWait({ userId: off.user, botId: off.bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 }), /not enabled/);
  assert.equal(listWaits(off.user).length, 0);
  // A promise accepted before rollback drains while new admission stays off.
  db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,status,next_check_at,expires_at,created_at) VALUES ('wait_left',?,?,'time','{"at":1}','waiting',?,?,?)`)
    .run(off.user, off.bot, T0, T0 + HOUR, T0);
  const result = await scanWaits(T0 + 10 * 60_000);
  assert.equal(result.fired.length, 1);
  assert.equal(row('wait_left').status, 'fired');
  assert.equal(waitJobs('wait_left').length, 1);
  assert.deepEqual(decisions(off.user), ['fire']);
  db.prepare("DELETE FROM bot_waits WHERE id='wait_left'").run();

  const log = account('log');
  const wait = createWait({ userId: log.user, botId: log.bot, kind: 'time', spec: { at: T0 + HOUR }, now: T0 });
  const scanned = await scanWaits(T0 + HOUR);
  assert.deepEqual(scanned.fired, [{ waitId: wait.id, jobId: null, botId: log.bot }]);
  assert.equal(row(wait.id).status, 'fired');
  assert.equal(row(wait.id).fired_job_id, null);
  assert.equal(waitJobs(wait.id).length, 0, 'log mode starts no work');
  assert.deepEqual(decisions(log.user), ['fire']);
});
