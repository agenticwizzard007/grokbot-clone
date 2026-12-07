// Launch regressions against a disposable database. All experimental flags are on;
// jobs are durable receipts with no model, provider, email or computer execution.
// Legacy recovery rollback is explicit; feature-activation-checkpoints qualifies CB-A on mode.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-activation-c-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SWARM_DURABLE_RUNS: '0',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'launch-test-only',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', ROUTINE_MIN_INTERVAL_MIN: '0',
  ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0' });
const metadataPath = new URL('../server/src/lib/flag-metadata.json', import.meta.url);
const productFlags: string[] = fs.existsSync(metadataPath)
  ? JSON.parse(fs.readFileSync(metadataPath, 'utf8')).productFlags.map((f: { feature: string }) => f.feature)
  : Object.keys((await import('../server/src/lib/flags.js')).FLAGS).filter(name => name !== 'boot');
for (const name of productFlags) process.env[`SWARM_FLAG_${name.toUpperCase()}`] = 'on';
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const routines = await import('../server/src/routines.js');
const runs = await import('../server/src/deliverables/runs.js');
const recovery = await import('../server/src/routine-recovery.js');
const checks = await import('../server/src/routines/checks.js');
const followups = await import('../server/src/routines/followups.js');
const jobs = await import('../server/src/agent/jobs.js');
await import('../server/src/agent/loop.js');
const waits = await import('../server/src/agent/waits.js');
const { createFollowUp } = await import('../server/src/agent/follow-ups.js');
const { routineLimits, checkRoutineCreate } = await import('../server/src/routine-limits.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { testRunDraft } = await import('../server/src/routines/test-run.js');
waits.configureWaitRuntime(() => {});
let time = Date.parse('2026-12-07T05:00:00Z'), n = 0;
const realNow = Date.now;
Date.now = () => time;
const user = 'routine-activation-c';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(user, 'fixture@example.test', 'Local test', time);
routines.initRoutines((botId, trigger) => jobs.acceptJob(botId, trigger).id);
const rows = (id: string) => db.prepare('SELECT * FROM routine_executions WHERE routine_id=? ORDER BY rowid').all(id) as any[];
const notices = (bot: string) => (db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='notice'").all(bot) as any[]).map(r => JSON.parse(r.body));
const stored = (id: string) => db.prepare('SELECT * FROM routines WHERE id=?').get(id) as any;
function fixture(schedule = '0 23 * * *') {
  const bot = createBot(user, { name: `Launch ${++n}` }).id, id = `launch_rt_${++n}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,discovered_through) VALUES(?,?,?,?,?,?,1,?,?)')
    .run(id, bot, 'Launch routine', 'Report new items.', schedule, 'UTC', time, time);
  return { bot, id };
}
function finish(id: string) {
  for (const r of rows(id).filter(r => ['queued', 'running', 'waiting'].includes(r.status))) {
    db.prepare("UPDATE agent_jobs SET state='completed',finished_at=? WHERE id=?").run(time, r.job_id);
    runs.onJobFinished({ jobId: r.job_id, botId: r.bot_id, status: 'completed' });
  }
}
function start(run: any) { jobs.beginJob(run.job_id); runs.onJobStarted({ jobId: run.job_id, botId: run.bot_id }); }
async function fire(id: string) {
  routines.runRoutine(id, 'schedule', { fireKey: `launch:${++n}` });
  await checks.settleRoutineChecks();
}
const items = (id: string) => (db.prepare('SELECT trigger FROM agent_jobs WHERE bot_id=? ORDER BY rowid').all(stored(id).bot_id) as any[])
  .map(j => JSON.parse(j.trigger).prompt as string).filter(p => p?.includes(checks.FENCE_OPEN))
  .flatMap(p => JSON.parse(p.split(`${checks.FENCE_OPEN}\n`)[1].split(`\n${checks.FENCE_CLOSE}`)[0]));
beforeEach(() => {
  db.exec("UPDATE routines SET enabled=0; UPDATE routine_executions SET status='completed' WHERE status IN ('queued','running','waiting'); UPDATE agent_jobs SET state='completed' WHERE state IN ('queued','running')");
  time += 86400000;
  routineLimits.minIntervalMin = 0; routineLimits.maxRunsPerDay = 0; routineLimits.maxPerBot = 10;
  checks.checkTestHooks.fetch = undefined; checks.checkTestHooks.app = undefined;
  setOverride(user, 'routine_recovery', 'on'); setOverride(user, 'routine_occurrences', 'on'); setOverride(user, 'bot_waits', 'on');
});
after(async () => { await checks.settleRoutineChecks(); Date.now = realNow; db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('rout-2: restart retains checked input and cursor until the retry completes', async () => {
  const f = fixture(); let body = 'original';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'checked items'; await fire(f.id);
  const original = rows(f.id)[0], input = (db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(original.job_id) as any).trigger;
  const cursor = (db.prepare('SELECT pending_cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_cursor;
  start(original);
  db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('A later edited prompt', f.id);
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  const retry = rows(f.id)[1];
  const retried = JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(retry.job_id) as any).trigger);
  assert.equal(retried.prompt, JSON.parse(input).prompt);
  assert.equal((db.prepare('SELECT pending_run_id FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_run_id, retry.id);
  assert.equal(checks.settleCheckCursor(user, original.id), null);
  finish(f.id);
  const state = db.prepare('SELECT cursor,pending_run_id FROM routine_check_state WHERE routine_id=?').get(f.id) as any;
  assert.equal(state.pending_run_id, null); assert.equal(state.cursor, cursor);
});

test('rout-5: waiting check supersedes with the same items and transfers progress', async () => {
  const f = fixture(); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'items to handle'; await fire(f.id);
  const original = rows(f.id)[0];
  db.prepare("UPDATE routine_executions SET status='waiting' WHERE id=?").run(original.id);
  const { appendRow } = await import('../server/src/store.js');
  appendRow(f.bot, 'card', { type: 'card', card: 'question', status: 'pending', jobId: original.job_id, question: 'Continue?' } as any);
  const key = new Date(time + 60000).toISOString(); time += 60000;
  const result = routines.runRoutine(f.id, 'schedule', { fireKey: `schedule:${key}`, occurrenceKey: key });
  assert.equal(result.ok, true);
  assert.equal(rows(f.id)[0].status, 'cancelled');
  assert.equal(rows(f.id)[1].admitted_input.includes('items to handle'), true);
  assert.equal((db.prepare('SELECT pending_run_id FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_run_id, result.runId);
});

test('rout-6: populated legacy schedule discovers a missed boundary once and adopts legacy admission', () => {
  const f = fixture('* * * * *');
  db.prepare('UPDATE routines SET created_at=?,last_run_at=?,discovered_through=NULL WHERE id=?').run(time - 120000, time - 60000, f.id);
  routines.scanRoutineOccurrences(time); routines.scanRoutineOccurrences(time);
  assert.equal(rows(f.id).filter(r => r.kind === 'schedule').length, 1);
  finish(f.id); time += 60000;
  const legacy = routines.runRoutine(f.id, 'schedule', { fireKey: `schedule:${time}` });
  routines.scanRoutineOccurrences(time);
  assert.equal(rows(f.id).filter(r => r.kind === 'schedule').length, 2);
  assert.equal((db.prepare('SELECT run_id FROM routine_occurrences WHERE routine_id=? AND scheduled_at=?').get(f.id, time) as any).run_id, legacy.runId);
});

test('rout-7: durable reset survives replaced hold and full admission; once retires only after acceptance', () => {
  const f = fixture('limit:claude:once');
  db.prepare('INSERT OR REPLACE INTO plan_limit_holds(user_id,provider,account_ref,window,resets_at,reset_approx,observed_at,source,cleared_at,next_check_at) VALUES(?,?,?,?,?,0,?,?,NULL,?)')
    .run(user, 'claude', 'default', 'five_hour', time + 60000, time, 'fixture', time + 60000);
  time += 60000;
  db.prepare('UPDATE plan_limit_holds SET cleared_at=? WHERE user_id=?').run(time, user);
  db.prepare('UPDATE plan_limit_holds SET cleared_at=NULL,resets_at=? WHERE user_id=?').run(time + 3600000, user);
  recovery.configureRoutineRecovery({ runRoutine: () => ({ ok: false, reason: 'queue full' }) });
  assert.equal(recovery.scanLimitSchedules(time), 0); assert.equal(stored(f.id).enabled, 1);
  recovery.configureRoutineRecovery({ runRoutine: routines.runRoutine });
  assert.equal(recovery.scanLimitSchedules(time), 1); assert.equal(stored(f.id).enabled, 0);
  assert.equal(recovery.scanLimitSchedules(time), 0); assert.equal(rows(f.id).length, 1);
});

test('rout-15: concurrent source completions cannot bypass account admission cap', async () => {
  const fixtures = Array.from({ length: 12 }, () => fixture('* * * * *')); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  for (const f of fixtures) { checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]); await fire(f.id); }
  body = 'changed'; time += 60000; routines.scanRoutineOccurrences(time); await checks.settleRoutineChecks();
  assert.equal(fixtures.flatMap(f => rows(f.id)).filter(r => r.kind === 'schedule').length, 10);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM routine_occurrences WHERE user_id=? AND status='pending'").get(user) as any).n, 2);
  time += 60000; routines.scanRoutineOccurrences(time); await checks.settleRoutineChecks();
  assert.equal(fixtures.flatMap(f => rows(f.id)).filter(r => r.kind === 'schedule').length, 12);
});

test('rout-1: Gmail page token traversal handles every page once and retains overflow', async () => {
  const f = fixture(); let changed = false; const tokens: unknown[] = [];
  checks.checkTestHooks.app = async (_user, input) => {
    tokens.push(input.arguments.page_token);
    return { successful: true, data: { messages: !changed ? [{ id: 'old' }] : input.arguments.page_token ? [{ id: 'last-page' }] : Array.from({ length: 26 }, (_, i) => ({ id: `item-${i}` })), nextPageToken: changed && !input.arguments.page_token ? 'page2' : null } };
  };
  checks.setRoutineChecks(user, f.id, [{ source: 'app_new', connectionId: 'fixture', toolSlug: 'GMAIL_FETCH_EMAILS', itemsPath: 'messages' }]);
  await fire(f.id); changed = true; await fire(f.id); finish(f.id); await fire(f.id); finish(f.id);
  assert.equal(new Set(items(f.id).map(i => i.id)).size, 27); assert.equal(items(f.id).length, 27); assert.ok(tokens.includes('page2'));
});

for (const state of ['dispatching', 'completed', 'uncertain', 'not_dispatched', 'no-write']) test(`cancelled checked run preserves write lineage: ${state}`, async () => {
  const f = fixture(); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'item with an external effect'; await fire(f.id);
  const run = rows(f.id)[0]; start(run);
  const pending = db.prepare('SELECT pending_cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any;
  if (state === 'not_dispatched') (await import('../server/src/store.js')).appendRow(f.bot, 'tool-call', {
    type: 'tool-call', jobId: run.job_id, callId: `cancelled_${++n}`, name: 'external_write', args: {}, status: 'cancelled',
  } as any);
  else if (state !== 'no-write') db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)')
    .run(f.bot, `cancelled_${++n}`, 'external_write', 'fixture', state, time);
  db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE id=?").run(time, run.job_id);
  runs.onJobFinished({ jobId: run.job_id, botId: run.bot_id, status: 'cancelled' });
  const cursor = db.prepare('SELECT pending_run_id,pending_cursor,last_error FROM routine_check_state WHERE routine_id=?').get(f.id) as any;
  const wrote = !['no-write', 'not_dispatched'].includes(state);
  assert.equal(cursor.pending_run_id, wrote ? run.id : null);
  assert.equal(cursor.pending_cursor, wrote ? pending.pending_cursor : null);
  if (wrote) assert.match(cursor.last_error, /Review its result/);
  await fire(f.id); await fire(f.id);
  assert.equal(rows(f.id).length, wrote ? 1 : 2, 'only safe cancellation can reoffer the checked item');
  if (wrote) assert.equal(rows(f.id)[0].job_id, run.job_id);
});

test('rollback drains accepted waits and follow-ups while rejecting new waits', async () => {
  const f = fixture();
  const wait = waits.createWait({ userId: user, botId: f.bot, kind: 'time', spec: { at: time + 60000 }, reason: 'fixture' });
  routines.runRoutine(f.id, 'schedule', { fireKey: 'promise-source' });
  const run = rows(f.id)[0]; start(run);
  assert.equal(followups.requestRunAgain({ userId: user, botId: f.bot, jobId: run.job_id, inMinutes: 5, time }).ok, true);
  assert.equal(followups.saveRoutineNote({ userId: user, botId: f.bot, jobId: run.job_id, text: 'Keep this accepted context', time }).ok, true);
  finish(f.id);
  for (const flag of ['bot_waits', 'routine_followups', 'routine_occurrences'] as const) setOverride(user, flag, 'off');
  assert.throws(() => waits.createWait({ userId: user, botId: f.bot, kind: 'time', spec: { at: time + 60000 } }), /not enabled/);
  time += 5 * 60000; await waits.scanWaits(time); routines.scanRoutineOccurrences(time);
  assert.equal(waits.getWait(user, wait.id)?.status, 'fired');
  assert.equal(rows(f.id).filter(r => r.kind === 'schedule').length, 2);
  assert.match(followups.routineFollowupContext({ routineId: f.id, routineRunId: rows(f.id)[1].id }), /Keep this accepted context/);
  routines.scanRoutineOccurrences(time); await waits.scanWaits(time);
  assert.equal(rows(f.id).filter(r => r.kind === 'schedule').length, 2);
  setOverride(user, 'routine_followups', 'on');
});

test('routine check API and agent tool validate ownership, attestation and current state', async () => {
  const { Hono } = await import('hono');
  const { routineChecksApi } = await import('../server/src/routes-routine-checks.js');
  const { checkConfigTestHooks } = await import('../server/src/routines/check-config.js');
  const { ROUTINE_CHECK_TOOLS } = await import('../server/src/agent/tools-routine-checks.js');
  const f = fixture(); const app = new Hono();
  app.use('*', (c, next) => { c.set('user' as never, { id: user } as never); return next(); }); app.route('/api', routineChecksApi);
  const put = (sources: unknown) => app.request(`/api/routines/${f.id}/checks`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sources }) });
  checks.checkTestHooks.fetch = async () => ({ status: 200, body: 'baseline', contentType: 'text/plain' });
  assert.equal((await put([{ source: 'page', url: 'https://fixture.example.test/page' }])).status, 200);
  await fire(f.id);
  const view = await (await app.request(`/api/routines/${f.id}/checks`)).json() as any;
  assert.equal(view.state.status, 'checked'); assert.equal(rows(f.id).length, 0);
  const replay = await (await put([{ source: 'page', url: 'https://fixture.example.test/page' }])).json() as any;
  assert.equal(replay.state.lastCheckedAt, view.state.lastCheckedAt, 'replaying the same configuration keeps its cursor');
  assert.equal((await put(Array.from({ length: 4 }, () => ({ source: 'page', url: 'https://fixture.example.test' })))).status, 400);
  checkConfigTestHooks.attest = async () => false;
  assert.equal((await put([{ source: 'app_new', connectionId: 'foreign', toolSlug: 'GMAIL_FETCH_EMAILS' }])).status, 400);
  const inspected = await ROUTINE_CHECK_TOOLS[0].impl({ routine_id: f.id }, { userId: user, botId: f.bot } as any);
  assert.equal(JSON.parse(inspected.output).sources[0].source, 'page');
  const refused = await ROUTINE_CHECK_TOOLS[0].impl({ routine_id: f.id, sources: [] }, { userId: 'another-account', botId: f.bot } as any);
  assert.equal(refused.isError, true);
  assert.equal((await app.request('/api/routines/foreign/checks')).status, 404);
  checkConfigTestHooks.attest = undefined;
});

test('job wake schema resolves both flags per owning account and fails closed', async () => {
  const { COMPUTER_JOB_TOOLS, computerJobParameters } = await import('../server/src/agent/computer-job-tools.js');
  const tool = COMPUTER_JOB_TOOLS[0], f = fixture();
  const hasWake = (bot?: string, owner?: string) => 'wake_on_exit' in (computerJobParameters(tool, bot, owner).properties as object);
  assert.equal(hasWake(), false); assert.equal(hasWake(f.bot, 'foreign'), false);
  for (const mode of ['off', 'log', 'on'] as const) {
    setOverride(user, 'job_notify', mode); setOverride(user, 'bot_waits', 'on');
    assert.equal(hasWake(f.bot, user), mode === 'on');
    setOverride(user, 'bot_waits', 'off'); assert.equal(hasWake(f.bot, user), false);
  }
  const other = 'other-wake-account';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(other, 'other@example.test', 'Fixture', time);
  const otherBot = createBot(other, { name: 'Other fixture' }).id;
  setOverride(other, 'job_notify', 'on'); setOverride(other, 'bot_waits', 'on');
  assert.equal(hasWake(otherBot, other), true); assert.equal(hasWake(f.bot, user), false);
});

test('uncertain checked write holds its cursor visibly and never offers the items to a new run', async () => {
  const f = fixture(); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'changed'; await fire(f.id);
  const run = rows(f.id)[0]; start(run);
  db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)').run(f.bot, `unsafe_${++n}`, 'external_write', 'fixture', 'dispatching', time);
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  assert.equal(rows(f.id).length, 1); assert.equal(rows(f.id)[0].status, 'unknown');
  assert.equal(checks.settleCheckCursor(user, run.id), 'pending');
  await fire(f.id); time += 60000;
  routines.runRoutine(f.id, 'schedule', { fireKey: `schedule:${time}`, occurrenceKey: new Date(time).toISOString() });
  await checks.settleRoutineChecks(); assert.equal(rows(f.id).length, 1);
  const { routineCheckConfiguration } = await import('../server/src/routines/check-config.js');
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'trouble');
  db.prepare("UPDATE routine_executions SET status='completed' WHERE id=?").run(run.id);
  assert.equal(checks.settleCheckCursor(user, run.id), 'committed');
  assert.equal(routineCheckConfiguration(user, f.id).state.status, 'checked');
});


test('an edited legacy definition starts at the edit instead of backfilling the new prompt', () => {
  const f = fixture('* * * * *');
  db.prepare('UPDATE routines SET created_at=?,discovered_through=NULL WHERE id=?').run(time - 3600000, f.id);
  db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('New instruction after edit', f.id);
  routines.scanRoutineOccurrences(time);
  assert.equal(rows(f.id).length, 0);
  assert.equal(stored(f.id).discovered_through, time);
});

test('accepted follow-up on every-reset schedule is admitted without parsing the limit as cron', () => {
  const f = fixture('limit:claude:every');
  routines.runRoutine(f.id, 'schedule', { fireKey: 'fixture-limit' });
  const run = rows(f.id)[0]; start(run);
  assert.equal(followups.requestRunAgain({ userId: user, botId: f.bot, jobId: run.job_id, inMinutes: 5, time }).ok, true);
  finish(f.id); time += 5 * 60000;
  routines.scanRoutineOccurrences(time); routines.scanRoutineOccurrences(time);
  assert.equal(rows(f.id).length, 2);
});

test('a paused or retired routine refuses a new extra-run promise', () => {
  const f = fixture();
  routines.runRoutine(f.id, 'manual'); const run = rows(f.id)[0]; start(run);
  db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(f.id);
  assert.equal(followups.requestRunAgain({ userId: user, botId: f.bot, jobId: run.job_id, inMinutes: 5, time }).ok, false);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM routine_followups WHERE routine_id=?').get(f.id) as any).n, 0);
});
