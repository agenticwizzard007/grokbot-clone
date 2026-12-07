// Launch regressions against a disposable database. All experimental flags are on;
// jobs are durable receipts with no model, provider, email or computer execution.
// Legacy recovery rollback is explicit; feature-activation-checkpoints qualifies CB-A on mode.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-launch-'));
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
const user = 'routines-launch';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(user, 'wizzardagentic@gmail.com', 'Local test', time);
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

for (const dispatch of [null, 'dispatching', 'completed'] as const) test(`rout-17: interrupted fired follow-up has one notice and no replay (${dispatch ?? 'clean'})`, async () => {
  const f = fixture();
  const { wait } = createFollowUp({ userId: user, botId: f.bot, kind: 'time', spec: { at: time + 60000 }, reason: 'Prepare my report', prompted: true, now: time });
  time += 60000; await waits.scanWaits(time);
  const w = db.prepare('SELECT * FROM bot_waits WHERE id=?').get(wait.id) as any;
  jobs.beginJob(w.fired_job_id);
  if (dispatch) db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)')
    .run(f.bot, `dispatch_${++n}`, 'external_write', 'test', dispatch, time);
  jobs.recoverJobs(); jobs.recoverJobs(); await waits.scanWaits(time + 60000);
  assert.equal(notices(f.bot).length, 1);
  assert.match(notices(f.bot)[0].text, dispatch ? /An action may have completed/ : /did not finish/);
  assert.match(notices(f.bot)[0].text, /Nothing was automatically retried/);
  assert.deepEqual(db.prepare('SELECT state FROM agent_jobs WHERE bot_id=?').all(f.bot), [{ state: 'uncertain' }]);
  assert.equal((db.prepare('SELECT status FROM bot_waits WHERE id=?').get(wait.id) as any).status, 'fired');
});
test('rout-17: bot_waits off preserves the existing recovery behavior', () => {
  const f = fixture(); setOverride(user, 'bot_waits', 'off');
  const j = jobs.acceptJob(f.bot, { type: 'wait', waitId: 'old-wait' }); jobs.beginJob(j.id); jobs.recoverJobs();
  assert.equal(notices(f.bot).length, 0);
});

test('rout-10: a paused test run restarts once and the retry still drafts every write', () => {
  const f = fixture(); db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(f.id);
  assert.equal(routines.testRunRoutine(f.id).ok, true); start(rows(f.id)[0]);
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  const retry = rows(f.id)[1]; assert.equal(retry.kind, 'test'); assert.ok(retry.retry_of);
  const drafted = testRunDraft({ userId: user, botId: f.bot, jobId: retry.job_id, toolCallId: 'test-draft' }, 'external_write', {});
  assert.match(drafted!.output, /saved as a draft/);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM tool_dispatches WHERE bot_id=?').get(f.bot) as any).n, 0);
  start(retry); jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal(rows(f.id).length, 2); assert.equal(rows(f.id)[1].status, 'unknown');
});
for (const mode of ['off', 'on'] as const) test(`rout-10: test recovery never replays an uncertain dispatch (${mode})`, () => {
  const f = fixture(); setOverride(user, 'routine_recovery', mode);
  routines.testRunRoutine(f.id); start(rows(f.id)[0]);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,'test','dispatching',?)").run(f.bot, `uncertain_${++n}`, 'external_write', time);
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal(rows(f.id).length, 1);
  if (mode === 'off') assert.match(rows(f.id)[0].error, /owner was lost/);
});

test('rout-9: only a completed scheduled one-time run releases active capacity', () => {
  const f = fixture(new Date(time + 60000).toISOString()); routineLimits.maxPerBot = 1;
  routines.testRunRoutine(f.id); finish(f.id); assert.equal(stored(f.id).enabled, 1);
  routines.runRoutine(f.id, 'manual'); finish(f.id); assert.equal(stored(f.id).enabled, 1);
  assert.match(checkRoutineCreate(f.bot, '0 9 * * *')!, /active routines/);
  time += 60000; routines.scanRoutineOccurrences(time); assert.equal(stored(f.id).enabled, 1);
  finish(f.id); assert.equal(stored(f.id).enabled, 0);
  assert.equal(checkRoutineCreate(f.bot, '0 9 * * *'), null);
});
test('rout-9: edited definitions and flag-off schedules are not retired', () => {
  for (const change of ['edit', 'off']) {
    const f = fixture(new Date(time + 60000).toISOString());
    routines.runRoutine(f.id, 'schedule', { fireKey: `once:${++n}` });
    if (change === 'edit') db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('A different task', f.id);
    else setOverride(user, 'routine_occurrences', 'off');
    finish(f.id); assert.equal(stored(f.id).enabled, 1, change);
  }
});
test('rout-9: failed one-time run stays enabled through recovery, then retires on success', () => {
  const f = fixture(new Date(time + 60000).toISOString());
  routines.runRoutine(f.id, 'schedule', { fireKey: 'once-retry' }); const first = rows(f.id)[0];
  start(first); recovery.noteRoutineFailure(first.job_id, { cause: 'transient' });
  db.prepare("UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE id=?").run(time, first.job_id);
  runs.onJobFinished({ jobId: first.job_id, botId: f.bot, status: 'unknown' });
  assert.equal(stored(f.id).enabled, 1); time += 60000; recovery.tickRoutineRecovery(time);
  finish(f.id); assert.equal(stored(f.id).enabled, 0);
});

test('rout-3: accepted five-minute follow-up bypasses the periodic minimum and unchanged check once', async () => {
  const f = fixture(); let body = 'before'; checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://example.test/launch' }]);
  await fire(f.id); body = 'changed'; await fire(f.id); const first = rows(f.id)[0];
  assert.equal(followups.requestRunAgain({ userId: user, botId: f.bot, jobId: first.job_id, inMinutes: 5, time }).ok, true);
  finish(f.id); routineLimits.minIntervalMin = 15; time += 5 * 60000;
  routines.scanRoutineOccurrences(time); await checks.settleRoutineChecks();
  assert.equal(rows(f.id).length, 2); assert.equal(rows(f.id)[1].occurrence_key, `again:${first.id}`);
  finish(f.id); routines.scanRoutineOccurrences(time + 60000); await checks.settleRoutineChecks();
  assert.equal(rows(f.id).length, 2);
});
test('rout-3: a busy promise survives a newer periodic slot and runs after the original finishes', () => {
  const f = fixture('*/15 * * * *'); time = Math.floor(time / 3600000) * 3600000;
  db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(time, f.id);
  routines.runRoutine(f.id, 'schedule', { fireKey: 'busy-original' }); const first = rows(f.id)[0];
  followups.requestRunAgain({ userId: user, botId: f.bot, jobId: first.job_id, inMinutes: 5, time });
  time += 5 * 60000; routines.scanRoutineOccurrences(time);
  time += 10 * 60000; routines.scanRoutineOccurrences(time);
  const occurrence = () => db.prepare('SELECT status FROM routine_occurrences WHERE routine_id=? AND occurrence_key=?').get(f.id, `again:${first.id}`) as any;
  assert.equal(occurrence().status, 'pending'); assert.equal(rows(f.id).length, 1);
  finish(f.id); time += 60000; routines.scanRoutineOccurrences(time);
  assert.equal(occurrence().status, 'admitted'); assert.equal(rows(f.id).length, 2);
});
test('rout-3: quota refusal reports the failed promise once', () => {
  const f = fixture(); routines.runRoutine(f.id, 'schedule', { fireKey: 'quota-original' });
  followups.requestRunAgain({ userId: user, botId: f.bot, jobId: rows(f.id)[0].job_id, inMinutes: 5, time }); finish(f.id);
  routineLimits.maxRunsPerDay = (db.prepare('SELECT COUNT(*) n FROM routine_runs WHERE user_id=? AND at>?').get(user, time - 86400000) as any).n;
  time += 5 * 60000; routines.scanRoutineOccurrences(time); routines.scanRoutineOccurrences(time + 60000);
  assert.equal(rows(f.id).length, 1); assert.equal(notices(f.bot).length, 1); assert.match(notices(f.bot)[0].text, /promised follow-up.*could not run/);
});
for (const change of ['edit', 'pause'] as const) test(`rout-3: a pending promise reports ${change} cancellation once`, () => {
  const f = fixture(); routines.runRoutine(f.id, 'schedule', { fireKey: `cancel-${change}` });
  followups.requestRunAgain({ userId: user, botId: f.bot, jobId: rows(f.id)[0].job_id, inMinutes: 5, time });
  time += 5 * 60000; routines.scanRoutineOccurrences(time); // held behind the active original
  if (change === 'edit') db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('Updated task', f.id);
  else db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(f.id);
  routines.scanRoutineOccurrences(time); routines.scanRoutineOccurrences(time + 60000);
  assert.equal(rows(f.id).length, 1); assert.equal(notices(f.bot).length, 1);
  assert.match(notices(f.bot)[0].text, change === 'edit' ? /routine changed/ : /routine was paused/);
});
test('rout-9 and rout-3: one-time routine retains a promised follow-up before retiring', () => {
  const f = fixture(new Date(time + 60000).toISOString()); time += 60000; routines.scanRoutineOccurrences(time);
  followups.requestRunAgain({ userId: user, botId: f.bot, jobId: rows(f.id)[0].job_id, inMinutes: 5, time }); finish(f.id);
  assert.equal(stored(f.id).enabled, 1); time += 5 * 60000; routines.scanRoutineOccurrences(time); finish(f.id);
  assert.equal(rows(f.id).length, 2); assert.equal(stored(f.id).enabled, 0);
});

for (const source of ['feed', 'app_new'] as const) test(`rout-1: ${source} drains 26 new items across two runs without loss or duplicates`, async () => {
  const f = fixture(); let ids = ['old']; const boundaries: unknown[] = [];
  checks.checkTestHooks.fetch = async () => ({ status: 200, contentType: 'application/rss+xml', body: `<rss>${ids.map(id => `<item><guid>${id}</guid><title>${id}</title></item>`).join('')}</rss>` });
  checks.checkTestHooks.app = async (_u, input) => { boundaries.push(input.arguments.after); return { successful: true, data: ids.map(id => ({ id })) }; };
  checks.setRoutineChecks(user, f.id, [source === 'feed' ? { source, url: 'https://example.test/feed' }
    : { source, connectionId: 'fixture', toolSlug: 'GMAIL_FETCH_EMAILS', sinceArg: 'after' }]);
  await fire(f.id); ids = [...Array.from({ length: 26 }, (_, i) => `new-${i}`), 'old'];
  time += 60000; await fire(f.id); assert.equal(items(f.id).length, 25); finish(f.id);
  const expected = ids.slice(0, 26).sort();
  ids = []; // A shrinking feed/app result must not erase an already observed tail.
  time += 60000; await fire(f.id); finish(f.id); await fire(f.id);
  assert.deepEqual(items(f.id).map(i => i.id).sort(), expected);
  assert.equal(rows(f.id).length, 2);
  if (source === 'app_new') assert.equal(boundaries[2], boundaries[1], 'overflow keeps the original since boundary');
});
test('rout-1: explicit app pagination is trouble and never advances the cursor', async () => {
  const f = fixture(); let paginated = false;
  checks.checkTestHooks.app = async () => ({ successful: true, data: { messages: [{ id: paginated ? 'new' : 'old' }], nextPageToken: paginated ? 'next' : null } });
  checks.setRoutineChecks(user, f.id, [{ source: 'app_new', connectionId: 'fixture', toolSlug: 'GMAIL_FETCH_EMAILS', itemsPath: 'messages', sinceArg: 'after' }]);
  await fire(f.id);
  const cursor = () => (db.prepare('SELECT cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any).cursor;
  const before = cursor(); paginated = true; time += 60000; await fire(f.id);
  assert.equal(cursor(), before); assert.equal(rows(f.id).length, 0);
  const tick = db.prepare('SELECT outcome,note FROM routine_check_ticks WHERE routine_id=? ORDER BY rowid DESC LIMIT 1').get(f.id) as any;
  assert.equal(tick.outcome, 'failed'); assert.match(tick.note, /partial page/);
});
test('rout-1: a feed beyond the old 500-ID receipt cap drains without repeating delivered batches', async () => {
  const f = fixture(); let ids = ['old'];
  checks.checkTestHooks.fetch = async () => ({ status: 200, contentType: 'application/rss+xml', body: `<rss>${ids.map(id => `<item><guid>${id}</guid></item>`).join('')}</rss>` });
  checks.setRoutineChecks(user, f.id, [{ source: 'feed', url: 'https://example.test/large-feed' }]);
  await fire(f.id); ids = Array.from({ length: 526 }, (_, i) => `large-${i}`);
  for (let i = 0; i < 23; i++) { time += 60000; await fire(f.id); finish(f.id); }
  assert.equal(rows(f.id).length, 22); assert.equal(items(f.id).length, 526);
  assert.equal(new Set(items(f.id).map(i => i.id)).size, 526);
});
test('rout-1: completed routine runs sharing a timestamp cross the 25-item boundary without loss', async () => {
  const watched = fixture(), f = fixture();
  checks.setRoutineChecks(user, f.id, [{ source: 'routine_runs', routineId: watched.id }], time - 60000);
  for (let i = 0; i < 26; i++) {
    const run = runs.reserveRoutineRun({ userId: user, botId: watched.bot, routineId: watched.id, name: 'Watched', kind: 'schedule', fireKey: `item:${i}` }).run;
    db.prepare("UPDATE routine_executions SET status='completed',finished_at=? WHERE id=?").run(time, run.id);
  }
  await fire(f.id); assert.equal(items(f.id).length, 25); finish(f.id);
  await fire(f.id); finish(f.id); await fire(f.id);
  assert.equal(new Set(items(f.id).map(i => i.runId)).size, 26); assert.equal(items(f.id).length, 26); assert.equal(rows(f.id).length, 2);
});
