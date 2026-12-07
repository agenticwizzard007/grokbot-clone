import { FLAG_METADATA, INTENDED_FLAG_DEFAULTS } from '../server/src/lib/flag-metadata.js';
// Exercise the legacy recovery contract with the durable-runs rollback switch.
process.env.SWARM_DURABLE_RUNS = '0';
// S8 routine recovery (server/src/routine-recovery.ts, flag routine_recovery; limit schedules flag limit_schedules).
// Isolated database, fake clock (every tick gets an explicit time), fake enqueue. No model, VM or real timers fire.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-routine-recovery-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'test-only-secret', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
});
for (const k of Object.keys(process.env)) if (k.startsWith('SWARM_FLAG_')) delete process.env[k];
// Preserve this fixture's isolated baseline; each case opts its named gates in explicitly.
for (const { feature } of FLAG_METADATA.productFlags) process.env[`SWARM_FLAG_${feature.toUpperCase()}`] = 'off';

const { db, now } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const { setOverride, flagMode, FLAGS } = await import('../server/src/lib/flags.js');
await import('../server/src/agent/tools.js'); // registers effect classes
const routines = await import('../server/src/routines.js');
const runs = await import('../server/src/deliverables/runs.js');
const jobs = await import('../server/src/agent/jobs.js');
const R = await import('../server/src/routine-recovery.js');
const L = await import('../server/src/routine-limits.js');
const { classifyFailure } = await import('../server/src/lib/failure-cause.js');
const { listRows, appendRow } = await import('../server/src/store.js');
const { tickProactive } = await import('../server/src/proactive.js');

const enqueued: { botId: string; t: any; id: string }[] = [];
let jobN = 0;
function enqueue(botId: string, t: any) {
  const id = `job_rr_${++jobN}`;
  const user = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any).user_id;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'queued',?)").run(id, user, botId, JSON.stringify(t), Date.now());
  enqueued.push({ botId, t, id });
  return id;
}
routines.initRoutines(enqueue);

let n = 0;
function account(mode: 'off' | 'log' | 'on', name = 'Scout') {
  const user = `u_rr_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.com`, user, Date.now());
  const bot = createBot(user, { name, isPrimary: true });
  setOverride(user, 'routine_recovery', mode);
  return { user, bot: bot.id };
}
function routine(botId: string, schedule = '0 9 * * *', tz = 'UTC') {
  const id = `rt_rr_${++n}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, botId, `Routine ${n}`, 'Check the inbox.', schedule, tz, Date.now());
  return id;
}
/** A started run: reserved, one running job bound, owned by this process (or by a lost owner). */
function startRun(a: { user: string; bot: string }, rt: string, o: { lost?: boolean; fireKey?: string } = {}) {
  const { run } = runs.reserveRoutineRun({ userId: a.user, botId: a.bot, routineId: rt, name: 'Routine', kind: 'schedule', fireKey: o.fireKey ?? `schedule:${++n}`, occurrenceKey: `occ-${n}` });
  const jobId = `job_rr_${++jobN}`;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES(?,?,?,?,'running',?,?)")
    .run(jobId, a.user, a.bot, JSON.stringify({ type: 'routine', routineId: rt, routineRunId: run.id, name: 'Routine', prompt: 'Check the inbox.' }), Date.now() - 2000, Date.now() - 1000);
  runs.onJobStarted({ jobId, botId: a.bot });
  if (o.lost) db.prepare("UPDATE routine_executions SET owner_birth='lost-owner' WHERE id=?").run(run.id);
  return { runId: run.id, jobId };
}
let callN = 0;
/** A tool call of the run's job: its row and, unless not dispatched, its dispatch row. */
function toolCall(a: { bot: string }, jobId: string, name: string, args: unknown, dispatch: 'completed' | 'dispatching' | 'uncertain' | null, status = 'running') {
  const callId = `call_rr_${++callN}`;
  appendRow(a.bot, 'tool-call', { type: 'tool-call', callId, name, label: `Run ${name}`, status, args, jobId } as any);
  if (dispatch) db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES (?,?,?,?,?,?)').run(a.bot, callId, name, 'h', dispatch, Date.now());
  return callId;
}
const http503 = () => Object.assign(new Error('Service Unavailable: upstream overloaded'), { status: 503 });
const failureOf = (e: unknown) => ({ ...classifyFailure(e, { provider: 'claude', billing: 'plan' }), provider: 'claude' });
/** What the agent loop does when a routine turn fails: note the cause, settle the job, finish the run. */
function fail(a: { bot: string }, jobId: string, failure: any) {
  R.noteRoutineFailure(jobId, failure);
  db.prepare("UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE id=?").run(Date.now(), jobId);
  return runs.onJobFinished({ jobId, botId: a.bot, status: 'unknown' });
}
function succeed(a: { bot: string }, jobId: string) {
  db.prepare("UPDATE agent_jobs SET state='completed',finished_at=? WHERE id=?").run(Date.now(), jobId);
  return runs.onJobFinished({ jobId, botId: a.bot, status: 'completed' });
}
const runRows = (rt: string) => db.prepare("SELECT * FROM routine_executions WHERE routine_id=? AND kind<>'missed' ORDER BY created_at,rowid").all(rt) as any[];
const notices = (bot: string) => listRows(bot, { limit: 500 }).map(r => r.body as any).filter(b => b.type === 'notice');
const enqueuedFor = (rt: string) => enqueued.filter(e => e.t.routineId === rt);
const observations = (user: string, kind?: string) => db.prepare('SELECT * FROM gate_observations WHERE user_id=? AND flag=? AND (? IS NULL OR kind=?) ORDER BY created_at,rowid').all(user, 'routine_recovery', kind ?? null, kind ?? null) as any[];

test('AF-C: event retries keep the accepted payload and definition rather than a later edit', () => {
  const a = account('on'), rt = routine(a.bot, 'event:TEST_EVENT');
  const original = startRun(a, rt);
  const prompt = 'Original event request\n[Event: TEST_EVENT]\n{"finding":"invoice-ready"}';
  db.prepare("UPDATE agent_jobs SET trigger=json_set(trigger,'$.prompt',?) WHERE id=?").run(prompt, original.jobId);
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('Edited request with no event data', rt);
  assert.equal(R.tickRoutineRecovery(retry.hold_until), 1);
  const admitted = enqueuedFor(rt)[0];
  assert.equal(admitted.t.prompt, prompt);
  assert.equal(admitted.t.routineRunId, retry.id);
  succeed(a, admitted.id);
});

test('AF-C: watch cursor follows a safe retry and commits only after its success', () => {
  const a = account('on'), rt = routine(a.bot), original = startRun(a, rt);
  const prompt = 'Check the inbox.\n<<<CHECK_ITEMS\n[{"finding":"new"}]\nCHECK_ITEMS>>>';
  db.prepare("UPDATE agent_jobs SET trigger=json_set(trigger,'$.prompt',?) WHERE id=?").run(prompt, original.jobId);
  db.prepare('INSERT INTO routine_check_state(user_id,routine_id,cursor,pending_cursor,pending_run_id,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a.user, rt, '{"seen":[]}', '{"seen":["new"]}', original.runId, Date.now());
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  const cursor = () => db.prepare('SELECT * FROM routine_check_state WHERE routine_id=?').get(rt) as any;
  assert.equal(cursor().pending_run_id, retry.id);
  assert.equal(cursor().cursor, '{"seen":[]}');
  R.tickRoutineRecovery(retry.hold_until);
  const admitted = enqueuedFor(rt)[0];
  assert.equal(admitted.t.prompt, prompt);
  succeed(a, admitted.id);
  assert.equal(cursor().cursor, '{"seen":["new"]}');
  assert.equal(cursor().pending_run_id, null);
});

test('AF-C: automatic event pause handles asynchronous provider refusal', async () => {
  const a = account('on'), rt = routine(a.bot, 'event:TEST_EVENT');
  let attempts = 0;
  R.configureRoutineRecovery({ unschedule: async () => { attempts++; throw new Error('Provider temporarily unavailable'); } });
  try {
    for (let i = 0; i < 5; i++) fail(a, startRun(a, rt).jobId, { cause: 'signed_out', provider: 'claude' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 0);
  } finally { R.configureRoutineRecovery({ unschedule: routines.unscheduleRoutine }); }
});

// ================= flags =================
test('flags: routine recovery defaults match the shipping inventory and explicit off wins', () => {
  assert.equal(FLAGS.routine_recovery, INTENDED_FLAG_DEFAULTS.routine_recovery);
  assert.equal(FLAGS.limit_schedules, INTENDED_FLAG_DEFAULTS.limit_schedules);
  assert.equal(flagMode('routine_recovery'), 'off');
});

// ================= decision table (pure) =================
test('decision table: every cause with and without a dispatched write (MPR-06.3, B6.1 to B6.4)', () => {
  const base = { isRetry: false, holdCount: 0, holdSince: null, time: Date.UTC(2026, 11, 6, 12), botName: 'Scout', tz: 'UTC', provider: 'claude' };
  const table: [string, boolean, string, string?][] = [
    ['transient', false, 'retry'], ['transient', true, 'fail', 'write_dispatched'],
    ['rate_limit', false, 'retry'], ['rate_limit', true, 'fail', 'write_dispatched'],
    ['usage_limit', false, 'hold'], ['usage_limit', true, 'fail', 'write_dispatched'],
    ['busy', false, 'hold'], ['busy', true, 'fail', 'write_dispatched'],
    ['signed_out', false, 'fail', 'owner_fixable'], ['signed_out', true, 'fail', 'owner_fixable'],
    ['key_rejected', false, 'fail', 'owner_fixable'], ['credits', false, 'fail', 'owner_fixable'], ['setup', true, 'fail', 'owner_fixable'],
    ['context_overflow', false, 'fail', 'not_retryable'], ['policy', false, 'fail', 'not_retryable'], ['bad_request', false, 'fail', 'not_retryable'],
    ['stalled', false, 'fail', 'not_retryable'], ['unknown', false, 'fail', 'not_retryable'], ['cancelled', false, 'fail', 'not_retryable'],
  ];
  for (const [cause, writes, action, why] of table) {
    const d = R.decideFailure({ ...base, cause, writes });
    assert.equal(d.action, action, `${cause} writes=${writes}`);
    if (why) assert.equal((d as any).why, why, `${cause} writes=${writes}`);
  }
  const retry = R.decideFailure({ ...base, cause: 'transient', writes: false });
  assert.deepEqual(retry, { action: 'retry', at: base.time + 60_000, note: 'Retried once after a model service error.' });
  assert.deepEqual(R.decideFailure({ ...base, cause: 'transient', writes: false, isRetry: true }),
    { action: 'fail', note: 'Failed twice: the model service had an error. It will run again at its next time.', why: 'failed_twice' });
  assert.equal((R.decideFailure({ ...base, cause: 'signed_out', writes: false }) as any).ownerNotice, 'signed_out');
  // restart (B6.5)
  assert.deepEqual(R.decideRestart({ writes: false, isRetry: false }), { action: 'restart', note: 'Restarted after Swarm restarted. Nothing had been changed yet.' });
  assert.deepEqual(R.decideRestart({ writes: true, isRetry: false }), { action: 'stop', note: 'Stopped by a Swarm restart. Some steps may have run. Check before running it again.' });
  assert.equal(R.decideRestart({ writes: false, isRetry: true }).action, 'stop', 'a cut retry is never retried again');
});

test('B6.3 copy: known reset, weekly window, unknown reset; at most 8 waits', () => {
  const reset = Date.UTC(2026, 11, 6, 15, 40);
  const base = { writes: false, isRetry: false, holdSince: null, time: reset - 3600_000, botName: 'Scout', tz: 'UTC', provider: 'claude', cause: 'usage_limit' };
  const d = R.decideFailure({ ...base, holdCount: 0, resetsAt: reset, window: 'five_hour' }) as any;
  assert.equal(d.action, 'hold');
  assert.equal(d.until, reset + 60_000);
  assert.equal(d.note, "Waiting for your Claude plan's 5-hour limit to reset at 3:40 PM UTC. It will run then.");
  assert.equal((R.decideFailure({ ...base, holdCount: 0, resetsAt: reset, window: 'weekly' }) as any).note, "Waiting for your Claude plan's weekly limit to reset at 3:40 PM UTC. It will run then.");
  const unknown = R.decideFailure({ ...base, holdCount: 0 }) as any;
  assert.equal(unknown.note, "Waiting for your Claude plan's limit to reset. Swarm checks again every 15 minutes.");
  assert.equal(unknown.until, base.time + 15 * 60_000);
  assert.equal(R.decideFailure({ ...base, holdCount: 7, resetsAt: reset }).action, 'hold');
  assert.equal(R.decideFailure({ ...base, holdCount: 8, resetsAt: reset }).action, 'fail');
});

test('B6.4 and B6.6 copy', () => {
  assert.equal(L.ownerNoticeText('Scout', 'signed_out', 'claude'), "Scout's routines can't run: your Claude plan is signed out. Sign in again in Settings, Models. Routines start again by themselves once one run works.");
  assert.equal(L.ownerNoticeText('Scout', 'key_rejected'), "Scout's routines can't run: your API key was rejected. Sign in again in Settings, Models. Routines start again by themselves once one run works.");
  assert.equal(L.ownerNoticeText('Scout', 'credits'), "Scout's routines can't run: your API credits ran out. Sign in again in Settings, Models. Routines start again by themselves once one run works.");
  assert.equal(L.ownerNoticeText('Scout', 'setup'), "Scout's routines can't run: its model isn't set up. Sign in again in Settings, Models. Routines start again by themselves once one run works.");
  assert.equal(L.pausedText('the model service had an error'), "Paused after 5 failures in a row: the model service had an error. Turn it back on when it's fixed.");
  assert.equal(R.busyNote('Scout'), 'Waiting to start: Scout is busy with another task.');
  assert.equal(R.busySkippedNote('Scout'), 'Skipped: Scout was busy for an hour.');
  assert.equal(R.limitRanNote('claude', Date.UTC(2026, 11, 6, 15, 40), 'UTC'), 'Ran when your Claude limit reset at 3:40 PM UTC.');
});

test('MPR-09.3: failure streak counts only same-signature failures in a row', () => {
  const f = (status: string, sig: string | null) => ({ status, failure_signature: sig });
  assert.equal(L.failureStreak([f('failed', 'transient:503'), f('unknown', 'transient:503'), f('failed', 'transient:503'), f('failed', 'transient:503')], 'transient:503'), 5);
  assert.equal(L.failureStreak([f('failed', 'transient:503'), f('completed', null), f('failed', 'transient:503')], 'transient:503'), 2);
  assert.equal(L.failureStreak([f('failed', 'signed_out'), f('failed', 'transient:503')], 'transient:503'), 1);
});

test('MPR-35.1: median math and the self cap', () => {
  assert.equal(L.median([3, 1, 2]), 2);
  assert.equal(L.median([4, 1, 2, 3]), 2.5);
  assert.equal(L.selfCapLimit([0.1, 0.2]), null, 'fewer than 3 priced runs: no cap');
  assert.equal(L.selfCapLimit([0.1, 0, 0.2]), null, 'unpriced runs do not count');
  assert.equal(L.selfCapLimit([0.1, 0.3, 0.2]), 3 * 0.2);
  assert.equal(L.selfCapLimit([4, 6, 5, 100]), 3 * 5.5);
});

test('MPR-09.1: busy decision on a fake clock', () => {
  const t0 = 1_000_000;
  assert.equal(L.busyDecision(t0, t0 + 30_000, false), 'admit');
  assert.equal(L.busyDecision(t0, t0 + 30_000, true), 'wait');
  assert.equal(L.busyDecision(t0, t0 + 3600_000 - 1, true), 'wait');
  assert.equal(L.busyDecision(t0, t0 + 3600_000, true), 'skip');
});

// ================= failures through onJobFinished =================
test('PAR-05 / B6.1: 503 once then 200 gives one retry row, admitted after 60 s; the old row stays terminal', () => {
  const a = account('on'), rt = routine(a.bot);
  const { runId, jobId } = startRun(a, rt, { fireKey: 'schedule:2026-12-06T09:00:00.000Z' });
  const t0 = Date.now();
  fail(a, jobId, failureOf(http503()));
  let rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, runId);
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[1].fire_key, 'schedule:2026-12-06T09:00:00.000Z#retry1');
  assert.equal(rows[1].status, 'queued');
  assert.equal(rows[1].retry_of, runId);
  assert.equal(rows[1].occurrence_key, rows[0].occurrence_key, 'the same occurrence');
  assert.equal(rows[1].history_note, 'Retried once after a model service error.');
  assert.ok(rows[1].hold_until >= t0 + 60_000 && rows[1].hold_until <= Date.now() + 60_000);
  R.tickRoutineRecovery(rows[1].hold_until - 1);
  assert.equal(enqueuedFor(rt).length, 0, 'not before 60 s');
  R.tickRoutineRecovery(rows[1].hold_until);
  assert.equal(enqueuedFor(rt).length, 1);
  R.tickRoutineRecovery(rows[1].hold_until + 60_000);
  assert.equal(enqueuedFor(rt).length, 1, 'admitted once');
  const retryJob = enqueuedFor(rt)[0];
  assert.equal(retryJob.t.routineRunId, rows[1].id);
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), retryJob.id);
  runs.onJobStarted({ jobId: retryJob.id, botId: a.bot });
  succeed(a, retryJob.id);
  rows = runRows(rt);
  assert.deepEqual(rows.map(r => r.status), ['failed', 'completed']);
  assert.equal(rows.length, 2, 'one retry row');
});

test('B6.1: a retry that fails again is not retried and says so', () => {
  const a = account('on'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt);
  fail(a, jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  R.tickRoutineRecovery(retry.hold_until);
  const job = enqueuedFor(rt)[0];
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), job.id);
  runs.onJobStarted({ jobId: job.id, botId: a.bot });
  fail(a, job.id, failureOf(http503()));
  const rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].status, 'unknown');
  assert.equal(rows[1].history_note, 'Retried once after a model service error. Failed twice: the model service had an error. It will run again at its next time.');
  assert.equal(runs.getRoutineRun(a.user, rows[1].id).note, rows[1].history_note, 'shown in the run view');
});

test('MPR-06.3: a dispatched send_email then 503 is not retried', () => {
  const a = account('on'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt);
  toolCall(a, jobId, 'GMAIL_SEND_EMAIL', { to: 'x@example.com' }, 'completed', 'done');
  fail(a, jobId, failureOf(http503()));
  const rows = runRows(rt);
  assert.equal(rows.length, 1, 'no retry row');
  assert.equal(rows[0].status, 'unknown', 'ends exactly as main');
  R.tickRoutineRecovery(Date.now() + 120_000);
  assert.equal(enqueuedFor(rt).length, 0);
  assert.equal(observations(a.user, 'failure:transient').at(-1).decision, 'fail');
});

test('MPR-06.3: read-only and undispatched calls allow the retry; an uncertain or approval-pending write does not', () => {
  const a = account('on');
  const readOnly = routine(a.bot);
  const r1 = startRun(a, readOnly);
  toolCall(a, r1.jobId, 'web_search', { q: 'x' }, 'completed', 'done');
  toolCall(a, r1.jobId, 'save_file', { path: 'a' }, null, 'interrupted');
  fail(a, r1.jobId, failureOf(http503()));
  assert.equal(runRows(readOnly).length, 2, 'retry row');
  R.tickRoutineRecovery(runRows(readOnly)[1].hold_until); // admit, so the next run of this Bot is not blocked
  const b = account('on');
  const uncertain = routine(b.bot);
  const r2 = startRun(b, uncertain);
  toolCall(b, r2.jobId, 'save_file', { path: 'a' }, 'uncertain');
  fail(b, r2.jobId, failureOf(http503()));
  assert.equal(runRows(uncertain).length, 1);
  const c = account('on');
  const approval = routine(c.bot);
  const r3 = startRun(c, approval);
  toolCall(c, r3.jobId, 'GMAIL_SEND_EMAIL', { to: 'x' }, null, 'awaiting-approval');
  fail(c, r3.jobId, failureOf(http503()));
  assert.equal(runRows(approval).length, 1);
});

test('MPR-03.13 / B6.3: a usage limit holds the run as queued until reset + 60 s, on a fake clock', () => {
  const a = account('on'), rt = routine(a.bot);
  const reset = Date.now() + 2 * 3600_000;
  const { runId, jobId } = startRun(a, rt);
  fail(a, jobId, { cause: 'usage_limit', provider: 'claude', resetsAt: reset, window: 'five_hour', retryable: false, ownerFixable: true });
  let row = runRows(rt)[0];
  assert.equal(runRows(rt).length, 1, 'the same row is held');
  assert.equal(row.status, 'queued');
  assert.equal(row.hold_reason, 'usage_limit:claude');
  assert.equal(row.hold_until, reset + 60_000);
  assert.equal(row.hold_count, 1);
  const clockText = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' }).format(new Date(reset)).replace(/[  ]/g, ' ') + ' UTC';
  assert.equal(row.history_note, `Waiting for your Claude plan's 5-hour limit to reset at ${clockText}. It will run then.`);
  assert.equal(runs.getRoutineRun(a.user, runId).status, 'queued');
  // A restart while held does not mark it unknown.
  runs.recoverRoutineRuns();
  assert.equal(runRows(rt)[0].status, 'queued');
  R.tickRoutineRecovery(reset + 59_999);
  assert.equal(enqueuedFor(rt).length, 0, 'not before reset + 60 s');
  R.tickRoutineRecovery(reset + 60_000);
  assert.equal(enqueuedFor(rt).length, 1, 'runs at reset + 60 s');
  const job = enqueuedFor(rt)[0];
  assert.equal(job.t.routineRunId, runId);
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), job.id);
  runs.onJobStarted({ jobId: job.id, botId: a.bot });
  row = runRows(rt)[0];
  assert.equal(row.status, 'running');
  assert.equal(row.history_note, null, 'the wait note is cleared once it runs');
  succeed(a, job.id);
  assert.equal(runRows(rt)[0].status, 'completed');
});

test('MPR-03.13: at most 8 waits per run', () => {
  const a = account('on'), rt = routine(a.bot);
  const { runId } = startRun(a, rt);
  for (let i = 1; i <= 9; i++) {
    const job = runRows(rt)[0].job_id && i === 1 ? runRows(rt)[0].job_id : enqueuedFor(rt).at(-1)!.id;
    if (i > 1) { db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), job); runs.onJobStarted({ jobId: job, botId: a.bot }); }
    fail(a, job, { cause: 'usage_limit', provider: 'claude', resetsAt: Date.now() + 3600_000, window: 'five_hour' });
    const row = runRows(rt)[0];
    if (i <= 8) { assert.equal(row.status, 'queued', `wait ${i}`); assert.equal(row.hold_count, i); R.tickRoutineRecovery(row.hold_until); }
    else assert.equal(row.status, 'unknown', 'the ninth limit ends the run');
  }
  assert.equal(runRows(rt).length, 1);
  assert.equal(runRows(rt)[0].id, runId);
});

test('MPR-09.1 / B6.2: busy waits 30 s rechecks up to 1 hour, then skipped', () => {
  const a = account('on'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt);
  const t0 = Date.now();
  fail(a, jobId, { cause: 'busy', provider: 'claude' });
  let row = runRows(rt)[0];
  assert.equal(row.status, 'queued');
  assert.equal(row.hold_reason, 'busy');
  assert.equal(row.history_note, 'Waiting to start: Scout is busy with another task.');
  // The Bot is in another turn.
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES('job_rr_other',?,?,?,'running',?)").run(a.user, a.bot, JSON.stringify({ type: 'user', text: 'hi' }), Date.now());
  R.tickRoutineRecovery(row.hold_until);
  row = runRows(rt)[0];
  assert.equal(row.status, 'queued');
  assert.ok(row.hold_until >= t0 + 30_000, 'rechecked 30 s later');
  R.tickRoutineRecovery(row.hold_since + 30 * 60_000);
  assert.equal(runRows(rt)[0].status, 'queued', 'still waiting at 30 minutes');
  R.tickRoutineRecovery(row.hold_since + 3600_000);
  row = runRows(rt)[0];
  assert.equal(row.status, 'cancelled');
  assert.equal(row.history_note, 'Skipped: Scout was busy for an hour.');
  assert.equal(enqueuedFor(rt).length, 0);
  db.prepare("UPDATE agent_jobs SET state='completed' WHERE id='job_rr_other'").run();
});

test('a held run of a routine paused meanwhile is cancelled, not run', () => {
  const a = account('on'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt);
  fail(a, jobId, failureOf(http503()));
  db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(rt);
  R.tickRoutineRecovery(runRows(rt)[1].hold_until);
  assert.equal(enqueuedFor(rt).length, 0);
  assert.equal(runRows(rt)[1].status, 'cancelled');
});

test('MPR-09.2 / B6.4: 5 signed-out failures produce 1 notice; a success re-arms it', () => {
  const a = account('on'), rt = routine(a.bot);
  const signedOut = failureOf(Object.assign(new Error('Not logged in. Please run /login'), {}));
  assert.equal(signedOut.cause, 'signed_out');
  const text = "Scout's routines can't run: your Claude plan is signed out. Sign in again in Settings, Models. Routines start again by themselves once one run works.";
  for (let i = 0; i < 5; i++) { const { jobId } = startRun(a, rt); fail(a, jobId, signedOut); }
  assert.equal(notices(a.bot).filter(b => b.text === text).length, 1);
  assert.equal(runRows(rt).every(r => r.status === 'unknown'), true, 'runs end as on main');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM owner_notices WHERE bot_id=? AND user_id=? AND cleared_at IS NULL').get(a.bot, a.user) as any).n, 1);
  // 5 in a row with the same signature also pause the routine (B6.6).
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 0);
  assert.equal(notices(a.bot).filter(b => b.text === "Paused after 5 failures in a row: your Claude plan is signed out. Turn it back on when it's fixed.").length, 1);
  db.prepare('UPDATE routines SET enabled=1 WHERE id=?').run(rt);
  const ok = startRun(a, rt);
  succeed(a, ok.jobId);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM owner_notices WHERE bot_id=? AND cleared_at IS NULL').get(a.bot) as any).n, 0);
  const again = startRun(a, rt);
  fail(a, again.jobId, signedOut);
  assert.equal(notices(a.bot).filter(b => b.text === text).length, 2, 'told again after a run worked');
  // A different cause is its own notice.
  const other = startRun(a, rt);
  fail(a, other.jobId, { cause: 'credits', provider: 'openai' });
  assert.equal(notices(a.bot).filter(b => b.text === "Scout's routines can't run: your API credits ran out. Sign in again in Settings, Models. Routines start again by themselves once one run works.").length, 1);
});

test('MPR-09.3 / B6.6: 5 failures in a row with the same signature pause the routine; mixed signatures do not', () => {
  const a = account('on'), rt = routine(a.bot);
  const policy = { cause: 'policy', provider: 'claude' };
  for (let i = 0; i < 4; i++) { const { jobId } = startRun(a, rt); fail(a, jobId, policy); }
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 1);
  const mixed = startRun(a, rt); fail(a, mixed.jobId, { cause: 'bad_request', provider: 'claude' });
  for (let i = 0; i < 4; i++) { const { jobId } = startRun(a, rt); fail(a, jobId, policy); }
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 1, 'the streak restarted');
  const fifth = startRun(a, rt); fail(a, fifth.jobId, policy);
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 0);
  assert.equal(notices(a.bot).filter(b => b.text === "Paused after 5 failures in a row: the model declined the request. Turn it back on when it's fixed.").length, 1);
});

// ================= restart recovery (PAR-34, MPR-05.1, B6.5) =================
test('PAR-34 crash fixture, no write: one retry row and one dispatch; B6.5 in run view and chat; one notice per run', () => {
  const a = account('on'), rt = routine(a.bot);
  const { runId, jobId } = startRun(a, rt, { lost: true, fireKey: 'schedule:2026-12-05T18:10:00.000Z' });
  toolCall(a, jobId, 'web_search', { q: 'invoices' }, 'completed', 'done');
  jobs.recoverJobs();
  runs.recoverRoutineRuns();
  let rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, runId);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(runs.getRoutineRun(a.user, runId).note, 'Restarted after Swarm restarted. Nothing had been changed yet.');
  assert.equal(rows[1].fire_key, 'schedule:2026-12-05T18:10:00.000Z#retry1');
  assert.equal(rows[1].status, 'queued');
  const chat = notices(a.bot).filter(b => b.jobId === jobId || b.recovery?.jobId === jobId);
  assert.equal(chat.length, 1);
  assert.equal(chat[0].text, 'Restarted after Swarm restarted. Nothing had been changed yet.');
  assert.equal(chat[0].rerun, undefined);
  // The start tick admits the retry row once.
  tickProactive(Date.now());
  tickProactive(Date.now() + 60_000);
  assert.equal(enqueuedFor(rt).length, 1, 'one dispatch');
  assert.equal(enqueuedFor(rt)[0].t.routineRunId, rows[1].id);
  // Another restart: no new notice, no new row.
  jobs.recoverJobs();
  runs.recoverRoutineRuns();
  rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.equal(notices(a.bot).filter(b => b.jobId === jobId || b.recovery?.jobId === jobId).length, 1, 'one notice per run, never per restart');
});

test('PAR-34 crash fixture, write dispatched: zero new dispatches and one notice with the recovery list and Run it again', () => {
  const a = account('on'), rt = routine(a.bot);
  const { runId, jobId } = startRun(a, rt, { lost: true });
  toolCall(a, jobId, 'web_search', { q: 'invoices' }, 'completed', 'done');
  toolCall(a, jobId, 'GMAIL_SEND_EMAIL', { to: 'x@example.com' }, 'dispatching');
  toolCall(a, jobId, 'save_file', { path: 'later.txt' }, null, 'queued');
  jobs.recoverJobs();
  runs.recoverRoutineRuns();
  const rows = runRows(rt);
  assert.equal(rows.length, 1, 'nothing replayed');
  assert.equal(rows[0].status, 'unknown');
  assert.equal(runs.getRoutineRun(a.user, runId).note, 'Stopped by a Swarm restart. Some steps may have run. Check before running it again.');
  tickProactive(Date.now() + 120_000);
  assert.equal(enqueuedFor(rt).length, 0, 'zero new dispatches');
  const chat = notices(a.bot).filter(b => b.recovery?.jobId === jobId || b.jobId === jobId);
  assert.equal(chat.length, 1);
  assert.equal(chat[0].text, 'Stopped by a Swarm restart. Some steps may have run. Check before running it again.');
  assert.deepEqual(chat[0].recovery.activity.map((s: any) => s.status), ['done', 'uncertain', 'interrupted'], 'done, uncertain and not-started steps');
  assert.deepEqual(chat[0].rerun, { routineId: rt, runId });
  jobs.recoverJobs();
  runs.recoverRoutineRuns();
  assert.equal(notices(a.bot).filter(b => b.recovery?.jobId === jobId || b.jobId === jobId).length, 1);
});

test('PAR-34: a retry row cut again is stopped, not retried a second time', () => {
  const a = account('on'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt, { lost: true });
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  tickProactive(Date.now());
  const job = enqueuedFor(rt)[0];
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), job.id);
  runs.onJobStarted({ jobId: job.id, botId: a.bot });
  db.prepare("UPDATE routine_executions SET owner_birth='lost-owner' WHERE id=?").run(job.t.routineRunId);
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  const rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.status), ['unknown', 'unknown']);
  assert.ok(jobId);
});

// ================= off and log equal main =================
test('off: a restart-cut routine run ends exactly as main (unknown, no notice, no retry)', () => {
  const a = account('off'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt, { lost: true });
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  const rows = runRows(rt);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].error, 'Execution owner was lost; work was not replayed.');
  assert.equal(rows[0].history_note, null);
  assert.equal(notices(a.bot).length, 0);
  assert.equal(observations(a.user).length, 0);
  assert.ok(jobId);
});

test('off: a 503 failure ends as main with nothing written', () => {
  const a = account('off'), rt = routine(a.bot);
  const { jobId } = startRun(a, rt);
  fail(a, jobId, failureOf(http503()));
  const rows = runRows(rt);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].failure_signature, null);
  assert.equal(observations(a.user).length, 0);
});

test('log: decisions are observed, runs end as on main, nothing reaches the person', () => {
  const a = account('log'), rt = routine(a.bot);
  const one = startRun(a, rt);
  fail(a, one.jobId, failureOf(http503()));
  let rows = runRows(rt);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(observations(a.user, 'failure:transient')[0].decision, 'retry');
  assert.equal(observations(a.user, 'failure:transient')[0].mode, 'log');
  const two = startRun(a, rt, { lost: true });
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  rows = runRows(rt);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].status, 'unknown');
  assert.equal(rows[1].error, 'Execution owner was lost; work was not replayed.');
  assert.equal(observations(a.user, 'owner_lost')[0].decision, 'restart');
  const signedOut = { cause: 'signed_out', provider: 'claude' };
  for (let i = 0; i < 5; i++) { const r = startRun(a, rt); fail(a, r.jobId, signedOut); }
  assert.equal(notices(a.bot).length, 0, 'no notice in log');
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(rt) as any).enabled, 1, 'not paused in log');
  assert.equal(observations(a.user, 'failure_streak')[0].decision, 'would_pause');
  assert.ok(two.jobId);
});

// ================= PAR-06 limit schedules =================
test('PAR-06 / B6.7: a fake hold clear admits one occurrence; Once retires the routine; flag off ignores it', () => {
  const a = account('on');
  setOverride(a.user, 'limit_schedules', 'on');
  assert.equal(L.parseLimitSchedule('limit:claude:every')?.repeat, 'every');
  assert.equal(L.checkRoutineCreate(a.bot, 'limit:claude:once'), null, 'accepted while the flag is on');
  const every = routine(a.bot, 'limit:claude:every'), once = routine(a.bot, 'limit:claude:once');
  const t0 = Date.now();
  R.tickRoutineRecovery(t0); // first sight: never back-fills
  assert.equal(enqueuedFor(every).length + enqueuedFor(once).length, 0);
  const reset = Date.UTC(2026, 11, 6, 15, 40);
  db.prepare("INSERT INTO plan_limit_holds(user_id,provider,account_ref,window,resets_at,reset_approx,observed_at,source,cleared_at,next_check_at) VALUES (?,?,?,?,?,0,?,?,?,NULL)")
    .run(a.user, 'claude', 'default', 'five_hour', reset, t0 - 3600_000, 'cli_error', t0 + 1000);
  R.tickRoutineRecovery(t0 + 2000);
  assert.equal(enqueuedFor(every).length, 1);
  assert.equal(enqueuedFor(once).length, 1);
  const row = runRows(every)[0];
  assert.equal(row.history_note, 'Ran when your Claude limit reset at 3:40 PM UTC.');
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get(once) as any).enabled, 0, 'Once runs one time');
  R.tickRoutineRecovery(t0 + 62_000);
  assert.equal(enqueuedFor(every).length, 1, 'one occurrence per clear');
  const b = account('on');
  assert.equal(L.isLimitScheduleFor(b.bot, 'limit:claude:once'), false, 'flag off keeps main');
  assert.equal(L.isLimitScheduleFor(a.bot, 'limit:claude:once'), true);
});

// ================= MPR-35.1 integration =================
test('MPR-35.1: a run past 3 times the median stops with one notice text (on); log only observes', () => {
  for (const mode of ['on', 'log'] as const) {
    const a = account(mode), rt = routine(a.bot);
    for (const cost of [0.1, 0.2, 0.3]) {
      const r = startRun(a, rt);
      db.prepare("INSERT INTO usage_events(user_id,bot_id,kind,provider,model,cost_usd,job_id,created_at) VALUES (?,?,'chat','openai','m',?,?,?)").run(a.user, a.bot, cost, r.jobId, Date.now());
      succeed(a, r.jobId);
    }
    const r = startRun(a, rt);
    R.routineSpendGuard(a.user, a.bot, r.jobId); // under the cap
    db.prepare("INSERT INTO usage_events(user_id,bot_id,kind,provider,model,cost_usd,job_id,created_at) VALUES (?,?,'chat','openai','m',0.61,?,?)").run(a.user, a.bot, r.jobId, Date.now());
    if (mode === 'on') assert.throws(() => R.routineSpendGuard(a.user, a.bot, r.jobId), (e: Error) => e.message === R.SELF_CAP_TEXT);
    else assert.doesNotThrow(() => R.routineSpendGuard(a.user, a.bot, r.jobId));
    assert.doesNotThrow(() => R.routineSpendGuard(a.user, a.bot, r.jobId), 'once per run');
    assert.equal(observations(a.user, 'self_cap').length, 1);
    assert.equal(observations(a.user, 'self_cap')[0].decision, mode === 'on' ? 'stop' : 'would_stop');
    succeed(a, r.jobId);
  }
});

test('rout-10: test runs keep failure behavior but safely restart once with their test kind', () => {
  const a = account('on'), rt = routine(a.bot);
  const one = startRun(a, rt);
  db.prepare("UPDATE routine_executions SET kind='test' WHERE id=?").run(one.runId);
  fail(a, one.jobId, failureOf(http503()));
  assert.equal(runRows(rt).length, 1);
  assert.equal(runRows(rt)[0].status, 'unknown');
  const two = startRun(a, rt, { lost: true });
  db.prepare("UPDATE routine_executions SET kind='test' WHERE id=?").run(two.runId);
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  const rows = runRows(rt);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].error, null);
  assert.equal(rows[2].kind, 'test');
  assert.equal(rows[2].retry_of, two.runId);
  R.tickRoutineRecovery();
  const retry = runRows(rt)[2];
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), retry.job_id);
  runs.onJobStarted({ jobId: retry.job_id, botId: a.bot });
  jobs.recoverJobs(); runs.recoverRoutineRuns();
  assert.equal(runRows(rt).length, 3, 'a second cut must not create another retry');
});

test('tenancy: owner_notices rows carry user_id', () => {
  const cols = (db.prepare('PRAGMA table_info(owner_notices)').all() as any[]).map(c => c.name);
  assert.ok(cols.includes('user_id'));
  assert.ok(now() > 0);
});

for (const pendingPause of [false, true]) test(`AF-C: cancelling a watch retry releases its cursor, pending pause=${pendingPause}`, () => {
  const a = account('on'), rt = routine(a.bot), original = startRun(a, rt);
  db.prepare('INSERT INTO routine_check_state(user_id,routine_id,cursor,pending_cursor,pending_run_id,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a.user, rt, 'old', 'new', original.runId, Date.now());
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  if (pendingPause) db.prepare('UPDATE routines SET activation_target=0 WHERE id=?').run(rt);
  else db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(rt);
  assert.equal(R.tickRoutineRecovery(retry.hold_until), 0);
  assert.equal(runRows(rt)[1].status, 'cancelled');
  const state = db.prepare('SELECT * FROM routine_check_state WHERE routine_id=?').get(rt) as any;
  assert.equal(state.pending_run_id, null);
  assert.equal(state.pending_cursor, null);
  assert.equal(state.cursor, 'old');
});

test('AF-C: a failed watch retry releases findings without making a second retry', () => {
  const a = account('on'), rt = routine(a.bot), original = startRun(a, rt);
  db.prepare('INSERT INTO routine_check_state(user_id,routine_id,cursor,pending_cursor,pending_run_id,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a.user, rt, 'old', 'new', original.runId, Date.now());
  fail(a, original.jobId, failureOf(http503()));
  R.tickRoutineRecovery(runRows(rt)[1].hold_until);
  fail(a, enqueuedFor(rt)[0].id, failureOf(http503()));
  assert.equal(runRows(rt).length, 2);
  const state = db.prepare('SELECT * FROM routine_check_state WHERE routine_id=?').get(rt) as any;
  assert.equal(state.pending_run_id, null);
  assert.equal(state.cursor, 'old');
});

test('AF-C: retry waits through a subscription outage instead of cancelling desired work', () => {
  const a = account('on'), rt = routine(a.bot, 'event:TEST_EVENT'), original = startRun(a, rt);
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  db.prepare('UPDATE routines SET enabled=0,activation_target=1 WHERE id=?').run(rt);
  assert.equal(R.tickRoutineRecovery(retry.hold_until), 0);
  assert.equal(runRows(rt)[1].status, 'queued');
  assert.ok(runRows(rt)[1].hold_until > retry.hold_until);
  assert.equal(enqueuedFor(rt).length, 0);
  db.prepare('UPDATE routines SET enabled=1,activation_target=NULL WHERE id=?').run(rt);
  assert.equal(R.tickRoutineRecovery(runRows(rt)[1].hold_until), 1);
  succeed(a, enqueuedFor(rt)[0].id);
  assert.equal(runRows(rt)[1].status, 'completed');
});

test('AF-C: a run held through a long subscription outage is cancelled after 24 hours and settles its watch cursor', () => {
  const a = account('on'), rt = routine(a.bot, 'event:GMAIL_NEW_GMAIL_MESSAGE'), original = startRun(a, rt);
  db.prepare('INSERT INTO routine_check_state(user_id,routine_id,cursor,pending_cursor,pending_run_id,updated_at) VALUES(?,?,?,?,?,?)')
    .run(a.user, rt, 'old', 'new', original.runId, Date.now());
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  db.prepare('UPDATE routines SET enabled=0,activation_target=1 WHERE id=?').run(rt);
  const start = retry.hold_until;
  assert.equal(R.tickRoutineRecovery(start), 0);
  assert.equal(runRows(rt)[1].disconnected_since, start);
  // Still waiting just before the cap.
  assert.equal(R.tickRoutineRecovery(start + R.MAX_UNKNOWN_HOLD_MS - 1), 0);
  assert.equal(runRows(rt)[1].status, 'queued');
  assert.equal(runRows(rt)[1].disconnected_since, start, 'the wait start is not reset by rechecks');
  assert.equal(R.tickRoutineRecovery(Math.max(start + R.MAX_UNKNOWN_HOLD_MS, runRows(rt)[1].hold_until)), 0);
  const settled = runRows(rt)[1];
  assert.equal(settled.status, 'cancelled');
  assert.equal(settled.history_note, R.disconnectedSkippedNote('Gmail'));
  assert.equal(settled.history_note, 'Canceled: Gmail stayed disconnected for 24 hours. Reconnect it, then turn the routine on.');
  assert.equal(enqueuedFor(rt).length, 0);
  const state = db.prepare('SELECT * FROM routine_check_state WHERE routine_id=?').get(rt) as any;
  assert.equal(state.pending_run_id, null);
  assert.equal(state.pending_cursor, null);
  assert.equal(state.cursor, 'old', 'unprocessed findings are released, not committed');
  assert.equal(observations(a.user, 'disconnected_hold').length, 1);
});

test('AF-C: a reconnect resets the outage clock for a held run', () => {
  const a = account('on'), rt = routine(a.bot, 'event:TEST_EVENT'), original = startRun(a, rt);
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  db.prepare('UPDATE routines SET enabled=0,activation_target=1 WHERE id=?').run(rt);
  R.tickRoutineRecovery(retry.hold_until);
  assert.ok(runRows(rt)[1].disconnected_since);
  // Reconnected while the bot is busy: the run keeps waiting, but no longer on the outage clock.
  db.prepare('UPDATE routines SET enabled=1,activation_target=NULL WHERE id=?').run(rt);
  db.prepare("UPDATE routine_executions SET hold_reason='busy',hold_since=? WHERE id=?").run(retry.hold_until, retry.id);
  R.tickRoutineRecovery(runRows(rt)[1].hold_until);
  succeed(a, enqueuedFor(rt)[0].id);
  assert.equal(runRows(rt)[1].disconnected_since, null);
});

test('AF-C: a routine that gave up reconnecting cancels its held run with the reconnect message', () => {
  const a = account('on'), rt = routine(a.bot, 'event:TEST_EVENT'), original = startRun(a, rt);
  fail(a, original.jobId, failureOf(http503()));
  const retry = runRows(rt)[1];
  db.prepare("UPDATE routines SET enabled=0,activation_target=NULL,activation_error='Could not reconnect Test. Reconnect it, then turn the routine on.' WHERE id=?").run(rt);
  assert.equal(R.tickRoutineRecovery(retry.hold_until), 0);
  assert.equal(runRows(rt)[1].status, 'cancelled');
  assert.equal(runRows(rt)[1].history_note, 'Could not reconnect Test. Reconnect it, then turn the routine on.');
});
