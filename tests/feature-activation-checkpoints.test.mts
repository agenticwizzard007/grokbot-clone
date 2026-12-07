// Launch regressions against a disposable database. All experimental flags are on;
// jobs are durable receipts with no model, provider, email or computer execution.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-checkpoints-c-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SWARM_DURABLE_RUNS: '1',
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


// This contract requires the integrated C + CB-A checkpoint compatibility candidate.
const checkpointPath = new URL('../server/src/agent/checkpoints.js', import.meta.url);
const checkpointSource = new URL('../server/src/agent/checkpoints.ts', import.meta.url);
const checkpoint = fs.existsSync(checkpointSource) ? await import(checkpointPath.href) : null;

test('CB-A: checked routine resumes once with the same run, job, input and pending cursor', { skip: !checkpoint }, async () => {
  const f = fixture(); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'checked input'; await fire(f.id);
  const run = rows(f.id)[0]; start(run); checkpoint.checkpoint(run.job_id);
  const input = (db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(run.job_id) as any).trigger;
  const pending = (db.prepare('SELECT pending_cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_cursor;
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal(rows(f.id).length, 1);
  const job = db.prepare('SELECT * FROM agent_jobs WHERE id=?').get(run.job_id) as any;
  assert.equal(job.state, 'queued'); assert.equal(job.resume_count, 1); assert.equal(job.trigger, input);
  assert.equal(rows(f.id)[0].job_id, run.job_id);
  assert.equal((db.prepare('SELECT pending_run_id FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_run_id, run.id);
  start(run); jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(run.job_id) as any).state, 'uncertain');
  assert.equal(rows(f.id).length, 1);
  assert.equal(rows(f.id)[0].status, 'waiting');
  assert.equal(rows(f.id)[0].finished_at, null);
  assert.equal((db.prepare('SELECT pending_cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_cursor, pending);
});

for (const mode of ['write', 'approval'] as const) test(`CB-A: ${mode} keeps checked lineage pending without replay`, { skip: !checkpoint }, async () => {
  const f = fixture(); let body = 'baseline';
  checks.checkTestHooks.fetch = async () => ({ status: 200, body, contentType: 'text/plain' });
  checks.setRoutineChecks(user, f.id, [{ source: 'page', url: 'https://fixture.example.test/page' }]);
  await fire(f.id); body = 'new items'; await fire(f.id);
  const run = rows(f.id)[0]; start(run); checkpoint.checkpoint(run.job_id);
  if (mode === 'write') checkpoint.checkpointToolStart(run.job_id, 'uncertain-call', 'external_write', {});
  else {
    const approvalId = `checkpoint-approval-${++n}`;
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,0,?,?,?,?)')
      .run(approvalId, f.bot, 'approval-call', 'external_write', 'pending', time);
    db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES(?,?)').run(f.bot, JSON.stringify({ jobId: run.job_id, approvalId }));
  }
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal(rows(f.id).length, 1);
  assert.equal(rows(f.id)[0].status, 'waiting');
  assert.equal(rows(f.id)[0].finished_at, null);
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(run.job_id) as any).state, 'uncertain');
  assert.equal(checks.settleCheckCursor(user, run.id), 'pending');
  const nextSlot = new Date(time + 60000).toISOString();
  const next = routines.runRoutine(f.id, 'schedule', { fireKey: `schedule:${nextSlot}`, occurrenceKey: nextSlot });
  assert.equal(next.ok, false, 'a checkpoint review must not be superseded by a later occurrence');
  assert.equal(rows(f.id).find(r => r.id === run.id)?.status, 'waiting');
  assert.equal((db.prepare('SELECT pending_run_id FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_run_id, run.id);
  assert.ok((db.prepare('SELECT pending_cursor FROM routine_check_state WHERE routine_id=?').get(f.id) as any).pending_cursor);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM agent_jobs WHERE bot_id=?').get(f.bot) as any).n, 1);
});

test('CB-A: a paused test routine keeps its test kind and draft guard when resumed', { skip: !checkpoint }, () => {
  const f = fixture(); db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(f.id);
  assert.equal(routines.testRunRoutine(f.id).ok, true);
  const run = rows(f.id)[0]; start(run); checkpoint.checkpoint(run.job_id);
  jobs.recoverJobs(); runs.recoverRoutineRuns(); recovery.tickRoutineRecovery(time);
  assert.equal(rows(f.id).length, 1); assert.equal(rows(f.id)[0].kind, 'test');
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(run.job_id) as any).state, 'queued');
  assert.ok(testRunDraft({ userId: user, botId: f.bot, jobId: run.job_id, toolCallId: 'fixture-write' }, 'external_write', {}));
  assert.equal((db.prepare('SELECT COUNT(*) n FROM tool_dispatches WHERE bot_id=?').get(f.bot) as any).n, 0);
});
