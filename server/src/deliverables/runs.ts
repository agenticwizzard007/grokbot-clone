import './schema.js';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { ownBot, ownerAlive, ownerBirth, writeOwner } from './ownership.js';
import { DeliverableError, type RoutineRun, type RoutineRunStatus } from './types.js';
import { legacyWritableRows } from '../platform/legacy-database-fence.js';
import { pinRoutineBinding } from '../agent/binding.js';
import { accountAgentCli } from '../cli/catalog.js';
import { stripOn, withRunOutcomes } from '../routines/strip.js';
import { routineOwnerLost, routineRunFinishing } from '../routine-recovery.js';
import { checkHistory, checksOn, settleCheckCursor } from '../routines/checks.js';
import { flagMode } from '../lib/flags.js';
import { isOneTimeSchedule } from '../lib/schedule-time.js';

interface RunRow {
  id: string; user_id: string; bot_id: string; routine_id: string; routine_name: string;
  job_id: string | null; kind: string; status: RoutineRunStatus; error: string | null;
  created_at: number; started_at: number | null; finished_at: number | null; history_note?: string | null;
}
// note is only present on rows written while routine_occurrences is on, so the response is unchanged otherwise.
const view = (r: RunRow): RoutineRun => ({ id: r.id, botId: r.bot_id, routineId: r.routine_id,
  routineName: r.routine_name, jobId: r.job_id, kind: r.kind, status: r.status, error: r.error,
  createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at, ...(r.history_note ? { note: r.history_note } : {}) });

export function getRoutineRun(userId: string, runId: string): RoutineRun {
  const r = db.prepare('SELECT * FROM routine_executions WHERE id=? AND user_id=?').get(runId, userId) as RunRow | undefined;
  if (!r) throw new DeliverableError('Not found.', 404);
  ownBot(userId, r.bot_id);
  return view(r);
}
export function listRoutineRuns(userId: string, botId: string, routineId?: string, limit = 50): RoutineRun[] {
  ownBot(userId, botId);
  const max = Math.max(1, Math.min(limit, 100));
  const runs = (db.prepare('SELECT * FROM routine_executions WHERE user_id=? AND bot_id=? AND (? IS NULL OR routine_id=?) ORDER BY created_at DESC,id DESC LIMIT ?')
    .all(userId, botId, routineId ?? null, routineId ?? null, max) as RunRow[]).map(view);
  // S7 (routine_strip): truthful outcomes, running progress and skipped occurrences. Off: unchanged.
  return withCheckRows(userId, botId, routineId, withRunOutcomes(userId, botId, routineId, runs, max), max);
}

/** S10 (routine_checks on): checks that did not become a run join the history (B7.3, B7.5, B7.6). Off: unchanged. */
function withCheckRows(userId: string, botId: string, routineId: string | undefined, runs: RoutineRun[], max: number): RoutineRun[] {
  if (!checksOn(userId)) return runs;
  const checks = checkHistory(userId, botId, routineId, max);
  if (!checks.length) return runs;
  const strip = stripOn(userId);
  const kind = { unchanged: 'checked', failed: 'failed', capped: 'skipped' } as const;
  const rows: RoutineRun[] = checks.map(c => ({ id: `check:${c.id}`, botId, routineId: c.routineId, routineName: c.routineName, jobId: null, kind: 'check',
    status: 'cancelled', error: c.outcome === 'failed' ? c.note : null, createdAt: c.at, startedAt: null, finishedAt: c.at, note: c.note,
    occurrence: true, ...(strip ? { outcome: { kind: kind[c.outcome], at: c.at, label: c.note } } : {}) }));
  return [...runs, ...rows].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, max);
}

/** Called inside the same transaction as durable job acceptance; duplicate fire slots never enqueue. */
export function reserveRoutineRun(input: { userId: string; botId: string; routineId: string; name: string; kind: string; fireKey: string;
  occurrenceKey?: string; definitionRev?: number; reportState?: string; historyNote?: string }) {
  writeOwner(input.userId, input.botId);
  const routine = db.prepare('SELECT revision FROM routines WHERE id=? AND bot_id=?').get(input.routineId, input.botId) as { revision: number | null } | undefined;
  if (!routine) throw new DeliverableError('Routine not found.', 404);
  const existing = db.prepare('SELECT * FROM routine_executions WHERE routine_id=? AND fire_key=?').get(input.routineId, input.fireKey) as RunRow | undefined;
  if (existing) {
    if (existing.user_id !== input.userId || existing.bot_id !== input.botId) throw new DeliverableError('Not found.', 404);
    return { run: view(existing), created: false };
  }
  const active = db.prepare("SELECT 1 FROM routine_executions WHERE routine_id=? AND status IN ('queued','running','waiting')").get(input.routineId);
  if (active) throw new DeliverableError('its previous run is still going', 409);
  const id = newId('routine_run');
  // The run pins the routine revision it was admitted under (MPR-02.1); a later edit does not change it.
  db.prepare(`INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,occurrence_key,definition_rev,report_state,history_note)
    VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?)`)
    .run(id, input.userId, input.botId, input.routineId, input.name, input.fireKey, input.kind, now(),
      input.occurrenceKey ?? null, input.definitionRev ?? routine.revision ?? 1, input.reportState ?? null, input.historyNote ?? null);
  pinRoutineBinding(id, input.userId, input.botId, accountAgentCli); // S16 per_bot_binding: the run's jobs inherit it (off: nothing written)
  return { run: getRoutineRun(input.userId, id), created: true };
}

/**
 * A history row for scheduled runs that did not happen (routine_occurrences on only). It is never a run:
 * no job, already finished, status cancelled (the status list is unchanged), kind 'missed'.
 * Idempotent on (routine_id, fire_key) with fire_key missed:<occurrence_key>.
 */
export function recordMissedRun(input: { userId: string; botId: string; routineId: string; name: string; occurrenceKey: string; definitionRev: number; note: string; at: number }) {
  writeOwner(input.userId, input.botId);
  db.prepare(`INSERT OR IGNORE INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,finished_at,occurrence_key,definition_rev,report_state,history_note)
    VALUES(?,?,?,?,?,?,'missed','cancelled',?,?,?,?,'missed',?)`)
    .run(newId('routine_run'), input.userId, input.botId, input.routineId, input.name, `missed:${input.occurrenceKey}`, input.at, input.at, input.occurrenceKey, input.definitionRev, input.note);
}

function jobOwner(jobId: string, botId: string) {
  const j = db.prepare('SELECT user_id,bot_id,trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(jobId, botId) as { user_id: string; bot_id: string; trigger: string } | undefined;
  if (!j) throw new DeliverableError('Job not found.', 404);
  writeOwner(j.user_id, botId);
  return j;
}
export function bindRoutineJob(userId: string, runId: string, jobId: string) {
  const r = getRoutineRun(userId, runId);
  jobOwner(jobId, r.botId);
  const existing = db.prepare('SELECT run_id FROM routine_execution_jobs WHERE job_id=?').get(jobId) as { run_id: string } | undefined;
  if (existing && existing.run_id !== runId) throw new DeliverableError('Job belongs to another routine run.', 409);
  db.prepare('INSERT OR IGNORE INTO routine_execution_jobs(job_id,run_id) VALUES(?,?)').run(jobId, runId);
  db.prepare('UPDATE routine_executions SET job_id=COALESCE(job_id,?) WHERE id=?').run(jobId, runId);
}

export function runIdForJob(jobId: string): string | null {
  return (db.prepare('SELECT run_id FROM routine_execution_jobs WHERE job_id=?').get(jobId) as { run_id: string } | undefined)?.run_id ?? null;
}

export function onJobStarted(input: { jobId: string; botId: string; trigger?: unknown }): RoutineRun | null {
  return db.transaction(() => {
    const j = jobOwner(input.jobId, input.botId);
    // Trust the durably accepted trigger, not a caller's replacement object.
    const t = JSON.parse(j.trigger) as { type?: string; routineId?: string; routineRunId?: string; parentJobId?: string; name?: string };
    let runId = runIdForJob(input.jobId);
    const previouslyBound = !!runId;
    if (!runId && t.parentJobId) runId = runIdForJob(t.parentJobId);
    if (!runId && t.type === 'routine' && t.routineId) {
      if (t.routineRunId) runId = t.routineRunId;
      else {
        const routine = db.prepare('SELECT name FROM routines WHERE id=? AND bot_id=?').get(t.routineId, input.botId) as { name: string } | undefined;
        if (!routine) throw new DeliverableError('Routine not found.', 404);
        runId = reserveRoutineRun({ userId: j.user_id, botId: input.botId, routineId: t.routineId, name: routine.name,
          kind: 'event', fireKey: `job:${input.jobId}` }).run.id;
      }
    }
    if (!runId) return null;
    const r = getRoutineRun(j.user_id, runId);
    if (r.botId !== input.botId || (t.type === 'routine' && r.routineId !== t.routineId)) throw new DeliverableError('Routine run does not belong to this job.', 404);
    if (r.status === 'unknown') throw new DeliverableError('Unknown routine work cannot be replayed.', 409);
    if (previouslyBound && !['queued', 'running', 'waiting'].includes(r.status)) return r;
    if (r.status === 'failed' || r.status === 'cancelled') throw new DeliverableError('Terminal routine work cannot be replayed.', 409);
    bindRoutineJob(j.user_id, runId, input.jobId);
    db.prepare("UPDATE routine_executions SET status='running',started_at=COALESCE(started_at,?),finished_at=NULL,error=NULL,owner_pid=?,owner_birth=? WHERE id=? AND status IN ('queued','running','waiting','completed')")
      .run(now(), process.pid, ownerBirth, runId);
    return getRoutineRun(j.user_id, runId);
  })();
}

const lineage = `WITH RECURSIVE lineage(id) AS (
  SELECT job_id FROM routine_execution_jobs WHERE run_id=?
  UNION SELECT j.id FROM agent_jobs j JOIN lineage l ON json_extract(j.trigger,'$.parentJobId')=l.id
    WHERE j.bot_id=? AND j.user_id=?
)`;
function pendingDecision(runId: string, botId: string, userId: string) {
  const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as { state: string } | undefined;
  if (pending) {
    const id = JSON.parse(pending.state).jobId;
    if (id && db.prepare(`${lineage} SELECT 1 FROM lineage WHERE id=?`).get(runId, botId, userId, id)) return true;
  }
  return !!db.prepare(`${lineage} SELECT 1 FROM rows r JOIN bots b ON b.id=r.bot_id
    WHERE r.bot_id=? AND r.generation=b.generation AND r.kind='card'
      AND json_extract(r.body,'$.jobId') IN (SELECT id FROM lineage)
      AND json_extract(r.body,'$.answerJobId') IS NULL
      AND ((json_extract(r.body,'$.card')='question' AND json_extract(r.body,'$.status') IN ('pending','answered'))
        OR (json_extract(r.body,'$.card')='connect' AND json_extract(r.body,'$.status') IN ('pending','connecting','connected','skipped')))
    LIMIT 1`).get(runId, botId, userId, botId);
}
function descendantWork(runId: string, botId: string, userId: string, exceptJob?: string) {
  return db.prepare(`${lineage} SELECT j.state FROM agent_jobs j JOIN lineage l ON l.id=j.id
    WHERE j.id<>? AND j.state IN ('queued','running') ORDER BY (j.state='running') DESC LIMIT 1`)
    .get(runId, botId, userId, exceptJob ?? '') as { state: string } | undefined;
}

export function onJobFinished(input: { jobId: string; botId: string; status: 'waiting' | 'completed' | 'failed' | 'unknown' | 'cancelled'; error?: string }): RoutineRun | null {
  const j = jobOwner(input.jobId, input.botId);
  const id = runIdForJob(input.jobId);
  if (!id) return null;
  const r = getRoutineRun(j.user_id, id);
  if (r.botId !== input.botId) throw new DeliverableError('Not found.', 404);
  const descendant = input.status === 'completed' ? descendantWork(id, input.botId, j.user_id, input.jobId) : undefined;
  if (input.status === 'waiting' || input.status === 'completed' && (pendingDecision(id, input.botId, j.user_id) || descendant)) {
    db.prepare("UPDATE routine_executions SET status=?,finished_at=NULL WHERE id=? AND status IN ('queued','running','waiting')")
      .run(descendant?.state === 'running' ? 'running' : 'waiting', id);
    return getRoutineRun(j.user_id, id); // S10: a run waiting on a person keeps its check cursor pending
  }
  // S8 (routine_recovery): a failure handled by cause (hold, skip or retry row) settles the run itself. Off = as main.
  if (routineRunFinishing({ jobId: input.jobId, botId: input.botId, userId: j.user_id, runId: id, status: input.status })) return settledCheck(j.user_id, id);
  db.prepare("UPDATE routine_executions SET status=?,error=?,finished_at=? WHERE id=? AND status IN ('queued','running','waiting')")
    .run(input.status, input.error?.slice(0, 500) ?? null, now(), id);
  return settledCheck(j.user_id, id);
}

/** S10 (PAR-09): commit the run's check cursor when it completed, release it on failed, unknown or cancelled. No pending cursor: nothing. */
function settledCheck(userId: string, runId: string): RoutineRun {
  try { settleCheckCursor(userId, runId); } catch (e) { console.warn('[routines] check cursor', runId, (e as Error).message); }
  retireOneTime(userId, runId);
  return getRoutineRun(userId, runId);
}

/** Retire only the successfully completed scheduled definition, preserving any
 * promised follow-up. Manual/test runs and edited definitions owe their own slot. */
function retireOneTime(userId: string, runId: string) {
  if (flagMode('routine_occurrences', userId) !== 'on') return;
  const r = db.prepare(`SELECT r.id,r.schedule FROM routines r JOIN routine_executions e ON e.routine_id=r.id
    WHERE e.id=? AND e.user_id=? AND e.status='completed' AND e.kind='schedule'
      AND e.definition_rev=r.revision AND r.enabled=1`).get(runId, userId) as { id: string; schedule: string } | undefined;
  if (!r || !isOneTimeSchedule(r.schedule)) return;
  // Some embedded deliverable consumers do not load the optional scheduler tables.
  const tables = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('routine_followups','routine_occurrences')").get() as { n: number };
  if (tables.n === 2 && db.prepare(`SELECT 1 FROM routine_followups f WHERE f.routine_id=? AND
    (f.status='waiting' OR (f.status='queued' AND EXISTS (SELECT 1 FROM routine_occurrences o
      WHERE o.routine_id=f.routine_id AND o.occurrence_key=f.occurrence_key AND o.status='pending')))` ).get(r.id)) return;
  db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(r.id);
}

export function recoverRoutineRuns() {
  let count = 0;
  const writable = legacyWritableRows(db, 'routine_executions');
  for (const r of db.prepare(`SELECT id,user_id,bot_id,job_id,status,owner_pid,owner_birth FROM routine_executions WHERE status IN ('queued','running','waiting') AND ${writable}`).all() as { id: string; user_id: string; bot_id: string; job_id: string | null; status: string; owner_pid: number | null; owner_birth: string | null }[]) {
    const job = r.job_id ? db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(r.job_id) as { state: string } | undefined : undefined;
    const unknown = db.prepare(`${lineage} SELECT 1 FROM agent_jobs j JOIN lineage l ON l.id=j.id WHERE j.state='uncertain' LIMIT 1`).get(r.id, r.bot_id, r.user_id);
    if (!unknown && (pendingDecision(r.id, r.bot_id, r.user_id) || r.status === 'waiting' && descendantWork(r.id, r.bot_id, r.user_id))) {
      db.prepare(`UPDATE routine_executions SET status='waiting',finished_at=NULL WHERE id=? AND ${writable}`).run(r.id);
      continue;
    }
    if (r.status === 'running' && ownerAlive(r.owner_pid, r.owner_birth) && job?.state !== 'uncertain') continue;
    if (job?.state === 'queued' && db.prepare('SELECT 1 FROM agent_jobs WHERE id=? AND resume_mode IS NOT NULL').get(r.job_id)) continue;
    if (r.status === 'queued' && job?.state === 'queued') continue;
    // A checkpoint card owns this interrupted run. Do not replace it with legacy recovery or admit a duplicate.
    if (job?.state === 'uncertain' && db.prepare('SELECT 1 FROM job_checkpoints WHERE job_id=?').get(r.job_id)) {
      // The process is gone and the checkpoint needs review. Keep its cursor pending,
      // but do not present this run as executing while it waits for the owner.
      db.prepare(`UPDATE routine_executions SET status='waiting',finished_at=NULL WHERE id=? AND ${writable}`).run(r.id);
      continue;
    }
    // S8 (routine_recovery): held runs wait for the due tick; on, B6.5 settles the run (retry row only without writes).
    if (routineOwnerLost(r, writable)) continue;
    // No re-enqueue: after a crash, an external action may already have happened.
    const lost = db.prepare(`UPDATE routine_executions SET status='unknown',error='Execution owner was lost; work was not replayed.',finished_at=? WHERE id=? AND status IN ('queued','running','waiting') AND ${writable}`).run(now(), r.id).changes;
    if (lost) settledCheck(r.user_id, r.id); // S10: an unknown run releases its check cursor
    count += lost;
  }
  return count;
}
