/**
 * S6 overlap policy (MPR-04.8, adopted D4) and run kinds that never consume a scheduled occurrence
 * (MPR-04.9). Flag routine_overlap: off keeps main exactly, log records what it would decide, on acts.
 *
 * Called once from runRoutine, inside its transaction, before the run is reserved. A scheduled
 * occurrence that finds another run of the same routine still going:
 *   - the other run is a "Run now" or "Test run": the occurrence waits (stays pending) and runs after it,
 *     so both run and the manual run never marks the occurrence done (B3.4);
 *   - policy supersede_waiting (default) and the other run waits on a person: that run is cancelled with
 *     the B3.2 copy and the new occurrence starts;
 *   - policy queue_one: the occurrence waits; the scan keeps only the newest waiting occurrence;
 *   - otherwise (policy skip, or a run that is running and not waiting on a person, which is never
 *     superseded): the occurrence is skipped with the B3.1 copy.
 * Waiting needs the occurrence scan (routine_occurrences on). A croner fire cannot wait, so it is skipped.
 */
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { flagMode, observe } from '../lib/flags.js';
import { clockAt } from '../lib/schedule-time.js';
import { writeOwner } from '../deliverables/ownership.js';
import { getRow, updateRow } from '../store.js';

const FLAG = 'routine_overlap';
export const OVERLAP_POLICIES = ['skip', 'supersede_waiting', 'queue_one'] as const;
export type OverlapPolicy = typeof OVERLAP_POLICIES[number];
export const DEFAULT_OVERLAP_POLICY: OverlapPolicy = 'supersede_waiting';
export const policyOf = (value: unknown): OverlapPolicy => OVERLAP_POLICIES.includes(value as OverlapPolicy) ? value as OverlapPolicy : DEFAULT_OVERLAP_POLICY;

/** B3.1 exact copy. */
export const skippedNote = (newAt: number, activeAt: number, tz: string) =>
  `Skipped the ${clockAt(newAt, tz)} run: the ${clockAt(activeAt, tz)} run is waiting for your approval.`;
/** B3.2 exact copy, written on the cancelled run. */
export const supersededNote = (newAt: number, tz: string) =>
  `Replaced by the ${clockAt(newAt, tz)} run because it waited for approval past its next time.`;

/** Kinds started by a person. They have their own fire keys and never mark an occurrence done. */
export const PERSON_KINDS = new Set(['manual', 'test']);

/** Fire key of a run started by a person. "Run now" keeps main's key; a test run has its own namespace. */
export const personFireKey = (kind: 'manual' | 'test') => kind === 'test' ? `test:${newId('run')}` : newId('manual');

/** The scheduled instant a run or fire key stands for: occurrence key, croner fire key, or the time it was created. */
export function scheduledInstant(input: { occurrenceKey?: string | null; fireKey?: string | null; createdAt?: number | null }, fallback = now()) {
  const fromKey = input.occurrenceKey ? Date.parse(input.occurrenceKey) : NaN;
  if (Number.isFinite(fromKey)) return fromKey;
  const m = /^schedule:(\d+)$/.exec(input.fireKey ?? '');
  if (m) { const n = Number(m[1]); return n > 1e11 ? n : n * 60_000; }
  const iso = /^schedule:(\d{4}-.+)$/.exec(input.fireKey ?? '');
  if (iso && Number.isFinite(Date.parse(iso[1]))) return Date.parse(iso[1]);
  return input.createdAt ?? fallback;
}

type ActiveRun = { id: string; bot_id: string; kind: string; status: string; occurrence_key: string | null; fire_key: string; created_at: number };

/** Job ids of a run's lineage that are bound to it. */
const runJobs = (runId: string) => new Set((db.prepare('SELECT job_id FROM routine_execution_jobs WHERE run_id=?').all(runId) as { job_id: string }[]).map(r => r.job_id));

function belongsTo(jobId: string | undefined, jobs: Set<string>, botId: string) {
  for (let id = jobId, hops = 0; id && hops < 8; hops++) {
    if (jobs.has(id)) return true;
    const row = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(id, botId) as { trigger: string } | undefined;
    try { id = row ? JSON.parse(row.trigger)?.parentJobId : undefined; } catch { id = undefined; }
  }
  return false;
}

/** What the run waits on: an approval (pending turn) or a question card, both from its own lineage. */
function personWait(run: ActiveRun) {
  if (run.status !== 'waiting') return null;
  // Checkpoint review owns the original job and checked input. A later slot must
  // not turn a paused approval into a fresh run or abandon uncertain effects.
  if (db.prepare(`SELECT 1 FROM routine_execution_jobs rj
    JOIN agent_jobs j ON j.id=rj.job_id JOIN job_checkpoints c ON c.job_id=j.id
    WHERE rj.run_id=? AND j.bot_id=? AND j.state='uncertain' LIMIT 1`).get(run.id, run.bot_id)) return null;
  const jobs = runJobs(run.id);
  const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(run.bot_id) as { state: string } | undefined;
  let pendingJobId: string | undefined;
  if (pending) { try { pendingJobId = JSON.parse(pending.state)?.jobId; } catch { /* unreadable state is not ours */ } }
  const approval = pendingJobId && belongsTo(pendingJobId, jobs, run.bot_id) ? pendingJobId : undefined;
  const questions = (db.prepare(`SELECT r.seq,r.body FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE r.bot_id=? AND r.kind='card' AND json_extract(r.body,'$.card')='question' AND json_extract(r.body,'$.status')='pending'
      AND json_extract(r.body,'$.answerJobId') IS NULL`).all(run.bot_id) as { seq: number; body: string }[])
    .filter(q => { try { return jobs.has(JSON.parse(q.body).jobId); } catch { return false; } });
  return approval || questions.length ? { approvalJobId: approval, questionSeqs: questions.map(q => q.seq) } : null;
}

let loop: typeof import('../agent/loop.js') | undefined;
// Loaded ahead of use: settling a superseded approval must run synchronously, before the new job's turn checks for pending decisions.
void import('../agent/loop.js').then(m => { loop = m; }).catch(() => {});

/** Ends a superseded run's wait so the replacement is not held behind it. Never replays anything. */
function settle(botId: string, wait: NonNullable<ReturnType<typeof personWait>>) {
  for (const seq of wait.questionSeqs) {
    const row = getRow(botId, seq);
    if (row?.body.type === 'card' && row.body.card === 'question' && row.body.status === 'pending') updateRow(botId, seq, { ...row.body, status: 'dismissed' });
  }
  if (wait.approvalJobId) {
    const jobId = wait.approvalJobId;
    // interrupt() closes the pending batch: the approval card expires, its calls become "Skipped", nothing is dispatched.
    if (loop) loop.interrupt(botId, jobId, 'system');
    else void import('../agent/loop.js').then(m => m.interrupt(botId, jobId, 'system')).catch(() => {});
  }
}

export type OverlapDecision =
  | { action: 'proceed'; settle?: () => void }
  | { action: 'defer'; reason: string }
  | { action: 'skip'; reason: string };

/**
 * The one call in runRoutine (kind 'schedule'). `occurrenceKey` is set when the occurrence scan admits the
 * run, which is the only caller that can wait. Writes the B3.1 history row for a skip and the B3.2 copy
 * on a superseded run, in the caller's transaction.
 */
export function overlapGate(input: { userId: string; routine: { id: string; bot_id: string; name: string; timezone?: string | null; overlap_policy?: string | null };
  fireKey: string; occurrenceKey?: string; at?: number }): OverlapDecision {
  const mode = flagMode(FLAG, input.userId);
  if (mode === 'off') return { action: 'proceed' };
  const r = input.routine, at = input.at ?? now(), tz = r.timezone || 'UTC';
  // The same occurrence again (a duplicate fire): reservation returns the existing run.
  if (db.prepare('SELECT 1 FROM routine_executions WHERE routine_id=? AND fire_key=?').get(r.id, input.fireKey)) return { action: 'proceed' };
  const active = db.prepare("SELECT id,bot_id,kind,status,occurrence_key,fire_key,created_at FROM routine_executions WHERE routine_id=? AND status IN ('queued','running','waiting') LIMIT 1").get(r.id) as ActiveRun | undefined;
  if (!active) return { action: 'proceed' };
  const policy = policyOf(r.overlap_policy);
  const newAt = scheduledInstant({ occurrenceKey: input.occurrenceKey, fireKey: input.fireKey }, at);
  const activeAt = scheduledInstant({ occurrenceKey: active.occurrence_key, fireKey: active.fire_key, createdAt: active.created_at });
  const canWait = !!input.occurrenceKey;
  const wait = PERSON_KINDS.has(active.kind) ? null : policy === 'supersede_waiting' ? personWait(active) : null;
  const decision: 'defer' | 'supersede' | 'skip' =
    PERSON_KINDS.has(active.kind) || policy === 'queue_one' ? canWait ? 'defer' : 'skip'
      : wait ? 'supersede' : 'skip';
  if (mode === 'log') {
    // Recorded after the caller's transaction ends: main's reservation refuses this run and rolls it back.
    const detail = { routineId: r.id, policy, activeRunId: active.id, activeKind: active.kind, activeStatus: active.status, fireKey: input.fireKey };
    queueMicrotask(() => observe({ flag: FLAG, kind: 'overlap', decision, userId: input.userId, botId: r.bot_id, detail }));
    return { action: 'proceed' }; // main's behavior: reservation refuses while a run is going
  }
  if (decision === 'defer') return { action: 'defer', reason: `waiting for the ${clockAt(activeAt, tz)} run to finish` };
  if (decision === 'supersede') {
    const note = supersededNote(newAt, tz);
    db.prepare("UPDATE routine_executions SET status='cancelled',finished_at=?,history_note=?,report_state='superseded' WHERE id=? AND status='waiting'").run(at, note, active.id);
    const settleWait = wait!;
    return { action: 'proceed', settle: () => settle(r.bot_id, settleWait) };
  }
  const note = skippedNote(newAt, activeAt, tz);
  recordSkippedRun({ userId: input.userId, botId: r.bot_id, routineId: r.id, name: r.name, key: input.occurrenceKey ?? input.fireKey, occurrenceKey: input.occurrenceKey, note, at });
  return { action: 'skip', reason: note };
}

/** A history row for an occurrence that was skipped by the overlap policy. Never a run: no job, already finished. */
function recordSkippedRun(input: { userId: string; botId: string; routineId: string; name: string; key: string; occurrenceKey?: string; note: string; at: number }) {
  writeOwner(input.userId, input.botId);
  const rev = (db.prepare('SELECT revision FROM routines WHERE id=?').get(input.routineId) as { revision: number | null } | undefined)?.revision ?? 1;
  db.prepare(`INSERT OR IGNORE INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,finished_at,occurrence_key,definition_rev,report_state,history_note)
    VALUES(?,?,?,?,?,?,'skipped','cancelled',?,?,?,?,'overlap_skipped',?)`)
    .run(newId('routine_run'), input.userId, input.botId, input.routineId, input.name, `skipped:${input.key}`, input.at, input.at, input.occurrenceKey ?? null, rev, input.note);
  if (!input.occurrenceKey) return;
  // The occurrence points at its history row, so lists that also show skipped occurrences (S7) show it once.
  const row = db.prepare('SELECT id FROM routine_executions WHERE routine_id=? AND fire_key=?').get(input.routineId, `skipped:${input.key}`) as { id: string };
  db.prepare("UPDATE routine_occurrences SET status='skipped',run_id=?,reason=?,decided_at=? WHERE routine_id=? AND occurrence_key=? AND status='pending'")
    .run(row.id, input.note, input.at, input.routineId, input.occurrenceKey);
}

/**
 * The min-interval guardrail compares a scheduled run with the last run. With routine_overlap on, a run a
 * person started does not count, so "Run now" just before a scheduled time never cancels that occurrence.
 */
export function lastScheduledRunAt(userId: string, routine: { id: string; last_run_at: number | null }, kind: string, reservedRunId: string) {
  if (kind !== 'schedule' || flagMode(FLAG, userId) !== 'on') return routine.last_run_at;
  const latest = db.prepare("SELECT kind FROM routine_executions WHERE routine_id=? AND id<>? AND kind NOT IN ('missed','skipped') ORDER BY created_at DESC,id DESC LIMIT 1").get(routine.id, reservedRunId) as { kind: string } | undefined;
  if (!latest || !PERSON_KINDS.has(latest.kind)) return routine.last_run_at;
  return (db.prepare("SELECT MAX(created_at) t FROM routine_executions WHERE routine_id=? AND id<>? AND kind NOT IN ('manual','test','missed','skipped')").get(routine.id, reservedRunId) as { t: number | null }).t;
}
