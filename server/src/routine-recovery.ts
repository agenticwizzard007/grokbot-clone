import { displayTime } from './lib/display-time.js';
/**
 * S8 (flag routine_recovery, ships off): routine failures handled by cause, restart recovery for routine runs and
 * limit-reset schedules (flag limit_schedules, ships off).
 *
 *   off  behavior equals main: nothing here writes or posts.
 *   log  every decision is computed and recorded as a gate observation; failure signatures and owner notice rows are
 *        kept, but runs end exactly as on main and nothing reaches the person.
 *   on   the decisions act (copy B6.1 to B6.7).
 *
 * Never-replay rule (MPR-06.3): a run is never retried or restarted automatically when any of its tool calls with an
 * effect class other than read or local was dispatched, may have been dispatched, or waits on an approval.
 * A retry is always a new run row with fire_key <original>#retry1; the old row stays terminal. Held runs (usage
 * limit, busy) keep their row as status 'queued' with hold_reason and hold_until. The only periodic pass is
 * tickProactive, which calls tickRoutineRecovery.
 */
import './deliverables/schema.js';
import { addColumn, db, now } from './db.js';
import { appendRow, getRow, updateRow } from './store.js';
import { flagMode, observe, type FlagMode } from './lib/flags.js';
import { effectOf, isWriteClass } from './agent/effects.js';
import type { FailureClass } from './lib/failure-cause.js';
import { assertTenant, isTenant, tenantId } from './deployment.js';
import { legacyWorkHeld } from './security/legacy-work.js';
import { botOccupied } from './coordination/requests.js';
import { planHoldFor, planProvider, PLAN_HOLD_RECHECK_MS } from './providers/plan-holds.js';
import { routineHoldRef, runHoldRef } from './providers/plan-accounts.js';
import {
  busyDecision, BUSY_RECHECK_MS, clearOwnerNotices, failureStreak, isOwnerNoticeCause, pausedText, PAUSE_AFTER_FAILURES, planName,
  recentRunResults, selfCapLimit, sendOwnerNotice, parseLimitSchedule, isLimitScheduleFor,
} from './routine-limits.js';
export { parseLimitSchedule, isLimitScheduleFor };
import { settleCheckCursor } from './routines/checks.js';
import { eventAppName } from './lib/event-app.js';
import { TurnRetryEnd } from './agent/turn-retry.js';
import type { NoticeBody, RowBody } from './types.js';

addColumn('routine_executions', 'hold_reason', 'TEXT');
addColumn('routine_executions', 'hold_until', 'INTEGER');
addColumn('routine_executions', 'hold_since', 'INTEGER');
addColumn('routine_executions', 'hold_count', 'INTEGER NOT NULL DEFAULT 0');
addColumn('routine_executions', 'retry_of', 'TEXT');
addColumn('routine_executions', 'admitted_input', 'TEXT');
addColumn('routine_executions', 'failure_signature', 'TEXT');
addColumn('routine_executions', 'recovery_notice', 'INTEGER');
// When accepted event work started waiting for a disconnected app subscription.
addColumn('routine_executions', 'disconnected_since', 'INTEGER');
db.exec("CREATE INDEX IF NOT EXISTS routine_execution_held ON routine_executions(hold_until) WHERE status='queued' AND hold_until IS NOT NULL");
addColumn('routines', 'limit_cleared_through', 'INTEGER');
// Capture reset events in the same transaction that clears a hold. Replacing the hold later cannot erase the promise.
db.exec(`CREATE TABLE IF NOT EXISTS routine_limit_resets (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL, account_ref TEXT NOT NULL,
 cleared_at INTEGER NOT NULL, resets_at INTEGER, PRIMARY KEY(user_id,provider,account_ref,cleared_at)
);
CREATE TRIGGER IF NOT EXISTS routine_limit_reset_receipt AFTER UPDATE OF cleared_at ON plan_limit_holds
 WHEN NEW.cleared_at IS NOT NULL AND OLD.cleared_at IS NULL
 BEGIN INSERT OR IGNORE INTO routine_limit_resets VALUES(NEW.user_id,NEW.provider,NEW.account_ref,NEW.cleared_at,NEW.resets_at); END;
CREATE TRIGGER IF NOT EXISTS routine_limit_reset_import AFTER INSERT ON plan_limit_holds
 WHEN NEW.cleared_at IS NOT NULL
 BEGIN INSERT OR IGNORE INTO routine_limit_resets VALUES(NEW.user_id,NEW.provider,NEW.account_ref,NEW.cleared_at,NEW.resets_at); END;
INSERT OR IGNORE INTO routine_limit_resets SELECT user_id,provider,account_ref,cleared_at,resets_at FROM plan_limit_holds WHERE cleared_at IS NOT NULL;`);


const FLAG = 'routine_recovery' as const;
const LIMIT_FLAG = 'limit_schedules' as const;

// ---------- copy (tests assert the full strings) ----------
export const RETRIED_NOTE = 'Retried once after a model service error.';
export const FAILED_TWICE_NOTE = 'Failed twice: the model service had an error. It will run again at its next time.';
export const RESTART_CLEAN_NOTE = 'Restarted after Swarm restarted. Nothing had been changed yet.';
export const RESTART_WRITES_NOTE = 'Stopped by a Swarm restart. Some steps may have run. Check before running it again.';
export const busyNote = (bot: string) => `Waiting to start: ${bot} is busy with another task.`;
export const busySkippedNote = (bot: string) => `Skipped: ${bot} was busy for an hour.`;
export const disconnectedSkippedNote = (app: string) => `Canceled: ${app} stayed disconnected for 24 hours. Reconnect it, then turn the routine on.`;
export const SELF_CAP_TEXT = 'Stopped this routine run: it used more than 3 times what its recent runs used.';

const clock = displayTime;
const windowLabel = (window?: string | null) => window === 'five_hour' ? '5-hour limit' : window === 'weekly' ? 'weekly limit' : 'limit';

/** B6.3, exact copy. */
export function limitNote(o: { provider?: string | null; window?: string | null; resetsAt?: number | null; tz: string }) {
  const plan = planName(o.provider);
  return o.resetsAt
    ? `Waiting for your ${plan} plan's ${windowLabel(o.window)} to reset at ${clock(o.resetsAt, o.tz)}. It will run then.`
    : `Waiting for your ${plan} plan's limit to reset. Swarm checks again every 15 minutes.`;
}
/** B6.7, exact copy. */
export const limitRanNote = (provider: string, at: number, tz: string) => `Ran when your ${planName(provider)} limit reset at ${clock(at, tz)}.`;

/** Short reasons for B6.6. */
export function shortReason(cause: string, provider?: string | null): string {
  switch (cause) {
    case 'transient': case 'rate_limit': return 'the model service had an error';
    case 'usage_limit': return `your ${planName(provider)} plan's limit was reached`;
    case 'signed_out': return `your ${planName(provider)} plan is signed out`;
    case 'key_rejected': return 'your API key was rejected';
    case 'credits': return 'your API credits ran out';
    case 'setup': return "its model isn't set up";
    case 'context_overflow': return 'the chat is too long for the model';
    case 'policy': return 'the model declined the request';
    case 'bad_request': return 'the model rejected the request';
    case 'stalled': return 'the run stopped making progress';
    default: return 'the run failed';
  }
}

// ---------- decisions (pure) ----------
/** MPR-03.13: at most this many usage-limit waits per run; a run starts 60 s after the reset. */
export const MAX_LIMIT_WAITS = 8;
export const LIMIT_RESET_SLACK_MS = 60_000;
/** PAR-05: a transient failure is retried once after this long. */
export const RETRY_DELAY_MS = 60_000;
/** A limit with no known reset is not held longer than this in total. */
export const MAX_UNKNOWN_HOLD_MS = 24 * 3600_000;

export interface FailureInput {
  cause: string;
  /** A write was dispatched, may have been, or waits on an approval (MPR-06.3). */
  writes: boolean;
  /** This run is itself a retry (#retry1). */
  isRetry: boolean;
  holdCount: number;
  holdSince: number | null;
  time: number;
  resetsAt?: number | null;
  window?: string | null;
  provider?: string | null;
  botName: string;
  tz: string;
}
export type FailureDecision =
  | { action: 'retry'; at: number; note: string }
  | { action: 'hold'; reason: 'usage_limit' | 'busy'; until: number; note: string; countsAsWait: boolean }
  | { action: 'skip'; note: string }
  | { action: 'fail'; note?: string; ownerNotice?: 'signed_out' | 'key_rejected' | 'credits' | 'setup'; why: string };

/** The decision table for a failed routine run (B6.1 to B6.4). Never retries when a write was dispatched. */
export function decideFailure(f: FailureInput): FailureDecision {
  const ownerNotice = isOwnerNoticeCause(f.cause) ? f.cause : undefined;
  if (ownerNotice) return { action: 'fail', ownerNotice, why: 'owner_fixable' };
  if (f.writes) return { action: 'fail', why: 'write_dispatched' };
  if (f.cause === 'transient' || f.cause === 'rate_limit') {
    return f.isRetry ? { action: 'fail', note: FAILED_TWICE_NOTE, why: 'failed_twice' } : { action: 'retry', at: f.time + RETRY_DELAY_MS, note: RETRIED_NOTE };
  }
  if (f.cause === 'usage_limit') {
    if (f.holdCount >= MAX_LIMIT_WAITS) return { action: 'fail', why: 'limit_waits_used' };
    const known = f.resetsAt && f.resetsAt > f.time ? f.resetsAt : null;
    return { action: 'hold', reason: 'usage_limit', countsAsWait: true, until: known ? known + LIMIT_RESET_SLACK_MS : f.time + PLAN_HOLD_RECHECK_MS,
      note: limitNote({ provider: f.provider, window: f.window, resetsAt: known, tz: f.tz }) };
  }
  if (f.cause === 'busy') {
    const since = f.holdSince ?? f.time;
    if (busyDecision(since, f.time, true) === 'skip') return { action: 'skip', note: busySkippedNote(f.botName) };
    return { action: 'hold', reason: 'busy', countsAsWait: false, until: f.time + BUSY_RECHECK_MS, note: busyNote(f.botName) };
  }
  return { action: 'fail', why: 'not_retryable' };
}

/** B6.5 / PAR-34: what a restart that cut a run does. */
export type RestartDecision = { action: 'restart'; note: string } | { action: 'stop'; note: string };
export function decideRestart(o: { writes: boolean; isRetry: boolean }): RestartDecision {
  return o.writes || o.isRetry ? { action: 'stop', note: RESTART_WRITES_NOTE } : { action: 'restart', note: RESTART_CLEAN_NOTE };
}

export const retryFireKey = (fireKey: string) => `${fireKey}#retry1`;

// ---------- wiring ----------
type Enqueue = (botId: string, trigger: any) => string | void;
type RunRoutine = (id: string, kind: 'schedule' | 'manual', options: { fireKey?: string; historyNote?: string }) => { ok: boolean; runId?: string; reason?: string };
const runtime: { enqueue?: Enqueue; runRoutine?: RunRoutine; unschedule?: (id: string) => unknown } = {};
/** routines.ts initRoutines registers its enqueue and runner here (this module never imports routines.ts). */
export function configureRoutineRecovery(r: { enqueue?: Enqueue; runRoutine?: RunRoutine; unschedule?: (id: string) => unknown }) { Object.assign(runtime, r); }

const ownerOf = (botId: string) => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined)?.user_id;
const modeFor = (userId: string | undefined): FlagMode => userId ? flagMode(FLAG, userId) : 'off';
/** recoverChat skip list (agent/jobs.ts): routine turns get the restart activity list only while the flag is on. */
export const routineRecoveryChat = (botId: string) => modeFor(ownerOf(botId)) === 'on';

/** Failure facts from the agent loop, read once by onJobFinished. Bounded; nothing is persisted. */
const failures = new Map<string, Partial<FailureClass>>();
export function noteRoutineFailure(jobId: string, failure: Partial<FailureClass> | undefined) {
  if (!failure) return;
  failures.set(jobId, failure);
  if (failures.size > 500) failures.delete(failures.keys().next().value!);
}

interface ExecRow {
  id: string; user_id: string; bot_id: string; routine_id: string; routine_name: string; job_id: string | null; kind: string; status: string;
  fire_key: string; occurrence_key: string | null; definition_rev: number | null; report_state: string | null; history_note: string | null;
  hold_reason: string | null; hold_until: number | null; hold_since: number | null; disconnected_since: number | null; hold_count: number; retry_of: string | null; created_at: number;
}
const execRow = (id: string) => db.prepare('SELECT * FROM routine_executions WHERE id=?').get(id) as ExecRow | undefined;
const appendNote = (prior: string | null, note: string) => prior && !prior.includes(note) ? `${prior} ${note}` : note;

const lineageSql = `WITH RECURSIVE lineage(id) AS (
  SELECT job_id FROM routine_execution_jobs WHERE run_id=?
  UNION SELECT j.id FROM agent_jobs j JOIN lineage l ON json_extract(j.trigger,'$.parentJobId')=l.id WHERE j.bot_id=? AND j.user_id=?
)`;
function lineageJobs(run: Pick<ExecRow, 'id' | 'bot_id' | 'user_id'>) {
  return db.prepare(`${lineageSql} SELECT j.id,j.state,j.created_at,j.started_at,j.finished_at FROM agent_jobs j JOIN lineage l ON l.id=j.id`)
    .all(run.id, run.bot_id, run.user_id) as { id: string; state: string; created_at: number; started_at: number | null; finished_at: number | null }[];
}

export interface RunDispatch { callId: string; tool: string; state: 'completed' | 'uncertain' | 'dispatching' | 'pending_approval' | 'not_dispatched'; write: boolean }

/**
 * Every tool call of a run's jobs with its dispatch state and whether its effect class writes. Calls come from the
 * run's tool-call rows; dispatch rows of the same Bot inside the run's time window are added too, so a dispatch
 * without a row still counts. Unknown tools resolve to write.
 */
export function runDispatches(run: Pick<ExecRow, 'id' | 'bot_id' | 'user_id'>, time = now()): RunDispatch[] {
  const jobs = lineageJobs(run);
  if (!jobs.length) return [];
  const ids = JSON.stringify(jobs.map(j => j.id));
  const rows = db.prepare(`SELECT body FROM rows WHERE bot_id=? AND kind='tool-call' AND json_extract(body,'$.jobId') IN (SELECT value FROM json_each(?))`)
    .all(run.bot_id, ids) as { body: string }[];
  const calls = new Map<string, { tool: string; args?: unknown; status?: string }>();
  for (const r of rows) { const b = JSON.parse(r.body); if (b.callId) calls.set(b.callId, { tool: b.name, args: b.args, status: b.status }); }
  const from = Math.min(...jobs.map(j => j.started_at ?? j.created_at));
  const to = jobs.some(j => j.finished_at === null) ? time : Math.max(...jobs.map(j => j.finished_at ?? time));
  const states = new Map<string, { tool: string; state: string }>();
  for (const d of db.prepare('SELECT call_id,tool,state FROM tool_dispatches WHERE bot_id=? AND (call_id IN (SELECT value FROM json_each(?)) OR (created_at>=? AND created_at<=?))')
    .all(run.bot_id, JSON.stringify([...calls.keys()]), from, to) as { call_id: string; tool: string; state: string }[]) states.set(d.call_id, d);
  const pending = new Set((db.prepare("SELECT call_id FROM approvals WHERE bot_id=? AND status='pending' AND call_id IN (SELECT value FROM json_each(?))")
    .all(run.bot_id, JSON.stringify([...calls.keys()])) as { call_id: string }[]).map(p => p.call_id));
  const out: RunDispatch[] = [];
  for (const callId of new Set([...calls.keys(), ...states.keys()])) {
    const call = calls.get(callId), d = states.get(callId), tool = call?.tool ?? d?.tool ?? '';
    const raw = d?.state;
    const state: RunDispatch['state'] = raw === 'completed' || raw === 'uncertain' || raw === 'dispatching' ? raw
      : raw ? 'uncertain' : pending.has(callId) || call?.status === 'awaiting-approval' ? 'pending_approval' : 'not_dispatched';
    out.push({ callId, tool, state, write: isWriteClass(effectOf(tool, call?.args)) });
  }
  return out;
}
/** MPR-06.3: true when the run must never be retried or restarted automatically. */
export const writeDispatched = (dispatches: readonly RunDispatch[]) => dispatches.some(d => d.write && d.state !== 'not_dispatched');

const signatureOf = (f: Partial<FailureClass>) => `${f.cause ?? 'unknown'}${f.httpStatus ? `:${f.httpStatus}` : ''}`;

function insertRetry(run: ExecRow, at: number, note: string, reason: string, time: number): string | null {
  const id = `routine_run_${Math.random().toString(36).slice(2, 14)}`;
  const changes = db.prepare(`INSERT OR IGNORE INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,occurrence_key,definition_rev,report_state,history_note,hold_reason,hold_until,hold_since,retry_of)
    VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?,?)`)
    .run(id, run.user_id, run.bot_id, run.routine_id, run.routine_name, retryFireKey(run.fire_key), run.kind, time, run.occurrence_key, run.definition_rev,
      run.report_state, note, reason, at, time, run.id).changes;
  if (changes) {
    const snapshot = db.prepare('SELECT admitted_input FROM routine_executions WHERE id=?').get(run.id) as { admitted_input: string | null };
    // Old deployments already persisted the trigger in agent_jobs. Preserve it on upgrade too.
    const prior = (run.job_id ? db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(run.job_id) : undefined) as { trigger: string } | undefined;
    db.prepare('UPDATE routine_executions SET admitted_input=? WHERE id=?').run(snapshot.admitted_input ?? prior?.trigger ?? null, id);
    db.prepare('UPDATE routine_check_state SET pending_run_id=?,updated_at=? WHERE user_id=? AND routine_id=? AND pending_run_id=?').run(id, time, run.user_id, run.routine_id, run.id);
  }
  return changes ? id : null;
}

/** MPR-09.3: pause after 5 same-signature failures in a row (on), or record that it would (log). */
function maybePause(run: ExecRow, signature: string, reason: string, mode: FlagMode, time: number) {
  const streak = failureStreak(recentRunResults(run.routine_id, run.id), signature);
  if (streak < PAUSE_AFTER_FAILURES) return;
  observe({ flag: FLAG, kind: 'failure_streak', decision: mode === 'on' ? 'pause' : 'would_pause', userId: run.user_id, botId: run.bot_id, detail: { routineId: run.routine_id, runId: run.id, signature, streak } });
  if (mode !== 'on') return;
  if (!db.prepare("UPDATE routines SET enabled=0,activation_target=CASE WHEN schedule LIKE 'event:%' THEN 0 ELSE activation_target END WHERE id=? AND bot_id=? AND enabled=1").run(run.routine_id, run.bot_id).changes) return;
  try { void Promise.resolve(runtime.unschedule?.(run.routine_id)).catch(() => {}); } catch { /* persisted pause is retried by trigger reconciliation */ }
  appendRow(run.bot_id, 'notice', { type: 'notice', tone: 'warn', audience: 'user', text: pausedText(reason) });
}

/**
 * onJobFinished hook (deliverables/runs.ts): called before the run's terminal update. Returns true when this module
 * settled the run (a hold, a skip, or a failed row with its retry row); false leaves main's update in place.
 */
export function routineRunFinishing(input: { jobId: string; botId: string; userId: string; runId: string; status: string }, time = now()): boolean {
  const failure = failures.get(input.jobId);
  failures.delete(input.jobId);
  try {
    const mode = modeFor(input.userId);
    if (mode === 'off') return false;
    if (input.status === 'completed') { clearOwnerNotices(input.userId, input.botId, time); return false; }
    if (input.status !== 'unknown' || !failure?.cause) return false;
    const run = execRow(input.runId);
    // S6 test runs ("Test run" from the app) end as on main: the person started them and can start one again.
    if (!run || run.user_id !== input.userId || run.kind === 'test') return false;
    const routine = db.prepare('SELECT r.timezone,b.name bot FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(run.routine_id, input.userId) as { timezone: string | null; bot: string } | undefined;
    const dispatches = runDispatches(run, time);
    const hold = failure.cause === 'usage_limit' && !failure.resetsAt && failure.provider ? planHoldFor(input.userId, failure.provider, routineHoldRef(input.userId, run.id, failure.provider), time) : null;
    const decision = decideFailure({ cause: failure.cause, writes: writeDispatched(dispatches), isRetry: !!run.retry_of, holdCount: run.hold_count ?? 0,
      holdSince: run.hold_reason === 'busy' ? run.hold_since : null, time, resetsAt: failure.resetsAt ?? hold?.resetsAt ?? null,
      window: failure.window ?? hold?.window ?? null, provider: failure.provider, botName: routine?.bot ?? 'Your Bot', tz: routine?.timezone || 'UTC' });
    const signature = signatureOf(failure);
    db.prepare('UPDATE routine_executions SET failure_signature=? WHERE id=?').run(signature, run.id);
    observe({ flag: FLAG, kind: `failure:${failure.cause}`, decision: decision.action, userId: input.userId, botId: input.botId, jobId: input.jobId,
      detail: { runId: run.id, writes: dispatches.filter(d => d.write && d.state !== 'not_dispatched').map(d => ({ tool: d.tool, state: d.state })), ...(decision.action === 'fail' ? { why: decision.why } : {}) } });
    if (decision.action === 'fail') {
      if (decision.ownerNotice) sendOwnerNotice({ userId: input.userId, botId: input.botId, cause: decision.ownerNotice, runId: run.id, provider: failure.provider, post: mode === 'on', time });
      if (mode === 'on' && decision.note) db.prepare('UPDATE routine_executions SET history_note=? WHERE id=?').run(appendNote(run.history_note, decision.note), run.id);
      maybePause(run, signature, shortReason(failure.cause, failure.provider), mode, time);
      return false;
    }
    if (mode !== 'on') return false;
    return db.transaction(() => {
      const active = "status IN ('queued','running','waiting')";
      if (decision.action === 'retry') {
        if (!db.prepare(`UPDATE routine_executions SET status='failed',error=?,finished_at=? WHERE id=? AND ${active}`).run(shortReason(failure.cause!, failure.provider), time, run.id).changes) return false;
        insertRetry(run, decision.at, decision.note, 'retry', time);
        return true;
      }
      if (decision.action === 'skip') {
        return db.prepare(`UPDATE routine_executions SET status='cancelled',history_note=?,hold_reason=NULL,hold_until=NULL,finished_at=? WHERE id=? AND ${active}`)
          .run(appendNote(run.history_note, decision.note), time, run.id).changes > 0;
      }
      return db.prepare(`UPDATE routine_executions SET status='queued',error=NULL,finished_at=NULL,history_note=?,hold_reason=?,hold_until=?,
        hold_since=COALESCE(hold_since,?),hold_count=hold_count+? WHERE id=? AND ${active}`)
        .run(decision.note, decision.reason === 'usage_limit' && failure.provider ? `usage_limit:${failure.provider}` : decision.reason, decision.until, time, decision.countsAsWait ? 1 : 0, run.id).changes > 0;
    })();
  } catch (e) {
    console.warn('[routine-recovery] failure not handled:', (e as Error)?.message ?? String(e));
    return false;
  }
}

/** The recoverChat notice for one of the run's jobs, if it wrote one. */
function recoveryNotice(run: ExecRow, jobIds: string[]) {
  const row = db.prepare(`SELECT r.seq FROM rows r JOIN bots b ON b.id=r.bot_id WHERE r.bot_id=? AND r.generation=b.generation AND r.kind='notice'
    AND json_extract(r.body,'$.recovery.jobId') IN (SELECT value FROM json_each(?)) ORDER BY r.seq DESC LIMIT 1`).get(run.bot_id, JSON.stringify(jobIds)) as { seq: number } | undefined;
  return row ? getRow(run.bot_id, row.seq) : undefined;
}

/**
 * recoverRoutineRuns hook (deliverables/runs.ts): the run's owner was lost. Returns true when main must not mark it
 * unknown: a held run waiting for the due tick, or (on) a run settled with B6.5. One notice per run, never per restart:
 * the notice and the terminal state commit together and the row leaves the active set.
 */
export function routineOwnerLost(r: { id: string; user_id: string; bot_id: string; status: string }, writable: string, time = now()): boolean {
  try {
    const run = execRow(r.id);
    if (!run) return false;
    // A held run has no live job by design; the due tick admits it. Its re-admitted job may still be queued.
    if (run.status === 'queued' && run.hold_until !== null) return true;
    if (run.status === 'queued' && db.prepare("SELECT 1 FROM routine_execution_jobs x JOIN agent_jobs j ON j.id=x.job_id WHERE x.run_id=? AND j.state='queued'").get(run.id)) return true;
    const mode = modeFor(run.user_id);
    if (mode === 'off') return false;
    const dispatches = runDispatches(run, time);
    const decision = decideRestart({ writes: writeDispatched(dispatches), isRetry: !!run.retry_of });
    observe({ flag: FLAG, kind: 'owner_lost', decision: decision.action, userId: run.user_id, botId: run.bot_id, jobId: run.job_id,
      detail: { runId: run.id, writes: dispatches.filter(d => d.write && d.state !== 'not_dispatched').map(d => ({ tool: d.tool, state: d.state })) } });
    if (mode !== 'on') return false;
    const jobs = lineageJobs(run).map(j => j.id);
    return db.transaction(() => {
      const settled = db.prepare(`UPDATE routine_executions SET status='unknown',error=NULL,history_note=?,recovery_notice=1,finished_at=?
        WHERE id=? AND status IN ('queued','running','waiting') AND COALESCE(recovery_notice,0)=0 AND ${writable}`)
        .run(appendNote(run.history_note, decision.note), time, run.id).changes;
      if (!settled) return false;
      if (decision.action === 'restart') insertRetry(run, time, decision.note, 'restart', time);
      const prior = recoveryNotice(run, jobs);
      const priorBody = prior?.body.type === 'notice' ? prior.body : undefined;
      const activity = priorBody?.recovery?.activity ?? [];
      const body: NoticeBody = {
        type: 'notice', tone: decision.action === 'stop' ? 'warn' : 'info', audience: 'user', jobId: run.job_id ?? undefined, text: decision.note,
        ...(decision.action === 'stop' ? { recovery: { jobId: priorBody?.recovery?.jobId ?? run.job_id ?? run.id, activity }, rerun: { routineId: run.routine_id, runId: run.id } } : {}),
      } as NoticeBody & { audience: 'user' };
      if (prior && priorBody) updateRow(run.bot_id, prior.seq, body as RowBody);
      else appendRow(run.bot_id, 'notice', body as RowBody);
      return true;
    })();
  } catch (e) {
    console.warn('[routine-recovery] restart recovery failed:', (e as Error)?.message ?? String(e));
    return false;
  }
}

const tenantScoped = (userId: string) => !isTenant || userId === tenantId;

/**
 * Due tick (tickProactive): admits held and retry rows whose time came, rechecking a busy Bot and an unknown limit
 * reset, then admits limit-reset schedules. Held rows are admitted in every mode, so a flag change never strands
 * one. Returns how many runs were admitted.
 */
export function tickRoutineRecovery(time = now()): number {
  if (!db.open) return 0;
  let admitted = 0;
  const due = db.prepare("SELECT id,user_id FROM routine_executions WHERE status='queued' AND hold_until IS NOT NULL AND hold_until<=? ORDER BY hold_until,id LIMIT 50").all(time) as { id: string; user_id: string }[];
  for (const d of due) {
    if (!tenantScoped(d.user_id) || legacyWorkHeld(d.user_id) || !runtime.enqueue) continue;
    try {
      assertTenant(d.user_id);
      if (admitHeld(d.id, time)) admitted++;
    } catch (e) { console.warn('[routine-recovery] admission failed:', (e as Error)?.message ?? String(e)); }
  }
  try { admitted += scanLimitSchedules(time); } catch (e) { console.warn('[routine-recovery] limit schedules:', (e as Error)?.message ?? String(e)); }
  return admitted;
}

function admitHeld(id: string, time: number): boolean {
  return db.transaction(() => {
    const run = execRow(id);
    if (!run || run.status !== 'queued' || run.hold_until === null || run.hold_until > time) return false;
    const routine = db.prepare('SELECT r.*,b.name bot FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.id=? AND b.user_id=?').get(run.routine_id, run.bot_id, run.user_id) as any;
    if (!routine || (routine.activation_target ?? routine.enabled) === 0 && run.kind !== 'test') { // tests may run a paused schedule
      // An event routine that gave up reconnecting explains why its waiting run was canceled.
      const note = routine?.activation_target == null && String(routine?.schedule ?? '').startsWith('event:') ? routine?.activation_error ?? null : null;
      db.prepare("UPDATE routine_executions SET status='cancelled',history_note=COALESCE(?,history_note),hold_until=NULL,finished_at=? WHERE id=? AND status='queued'").run(note, time, id);
      settleCheckCursor(run.user_id, id);
      return false;
    }
    // A disconnected event subscription is not an owner pause. Keep its accepted
    // work pending while the trigger reconciler restores delivery, but not forever.
    if (!routine.enabled && run.kind !== 'test') {
      const since = run.disconnected_since ?? time;
      if (time - since >= MAX_UNKNOWN_HOLD_MS) {
        db.prepare("UPDATE routine_executions SET status='cancelled',history_note=?,hold_until=NULL,finished_at=? WHERE id=? AND status='queued'")
          .run(disconnectedSkippedNote(eventAppName(routine.schedule)), time, id);
        settleCheckCursor(run.user_id, id);
        observe({ flag: FLAG, kind: 'disconnected_hold', decision: 'cancel', userId: run.user_id, botId: run.bot_id, detail: { runId: id, heldMs: time - since } });
      } else db.prepare('UPDATE routine_executions SET hold_until=?,disconnected_since=? WHERE id=?').run(time + BUSY_RECHECK_MS, since, id);
      return false;
    }
    if (run.disconnected_since !== null) db.prepare('UPDATE routine_executions SET disconnected_since=NULL WHERE id=?').run(id);
    if (run.hold_reason === 'busy' && botOccupied(run.bot_id)) {
      if (busyDecision(run.hold_since ?? time, time, true) === 'skip') {
        db.prepare("UPDATE routine_executions SET status='cancelled',history_note=?,hold_until=NULL,finished_at=? WHERE id=? AND status='queued'")
          .run(busySkippedNote(routine.bot), time, id);
        settleCheckCursor(run.user_id, id);
      } else db.prepare('UPDATE routine_executions SET hold_until=? WHERE id=?').run(time + BUSY_RECHECK_MS, id);
      return false;
    }
    const provider = run.hold_reason?.startsWith('usage_limit:') ? run.hold_reason.slice('usage_limit:'.length) : null;
    const limitHold = provider && planProvider(provider) ? planHoldFor(run.user_id, provider, routineHoldRef(run.user_id, run.id, provider), time) : null;
    if (limitHold && limitHold.resetsAt === null) {
      if (time - (run.hold_since ?? time) >= MAX_UNKNOWN_HOLD_MS) {
        db.prepare("UPDATE routine_executions SET status='failed',hold_until=NULL,finished_at=? WHERE id=? AND status='queued'").run(time, id);
        settleCheckCursor(run.user_id, id);
      } else db.prepare('UPDATE routine_executions SET hold_until=? WHERE id=?').run(time + PLAN_HOLD_RECHECK_MS, id);
      return false;
    }
    const saved = (db.prepare('SELECT admitted_input FROM routine_executions WHERE id=?').get(id) as { admitted_input: string | null }).admitted_input;
    const original = db.prepare(`SELECT j.trigger FROM routine_execution_jobs x JOIN agent_jobs j ON j.id=x.job_id
      WHERE x.run_id=? AND j.user_id=? AND j.bot_id=? AND json_extract(j.trigger,'$.type')='routine'
        AND json_extract(j.trigger,'$.routineId')=? AND json_extract(j.trigger,'$.routineRunId')=?
      ORDER BY j.created_at,j.id LIMIT 1`).get(run.retry_of ?? run.id, run.user_id, run.bot_id, run.routine_id, run.retry_of ?? run.id) as { trigger: string } | undefined;
    const input = saved ? JSON.parse(saved) : original ? JSON.parse(original.trigger) : { name: run.routine_name, prompt: routine.prompt };
    const jobId = runtime.enqueue!(run.bot_id, { ...input, type: 'routine', routineId: run.routine_id, routineRunId: run.id });
    // A wait note (busy, usage limit) is stale once the run starts; retry and restart notes say why the row exists.
    db.prepare("UPDATE routine_executions SET hold_until=NULL,history_note=CASE WHEN hold_reason='busy' OR hold_reason LIKE 'usage_limit%' THEN NULL ELSE history_note END WHERE id=?").run(id);
    if (jobId) {
      db.prepare('INSERT OR IGNORE INTO routine_execution_jobs(job_id,run_id) VALUES(?,?)').run(jobId, id);
      db.prepare('UPDATE routine_executions SET job_id=COALESCE(job_id,?) WHERE id=?').run(jobId, id);
    }
    observe({ flag: FLAG, kind: 'admit_held', decision: run.hold_reason ?? 'held', userId: run.user_id, botId: run.bot_id, jobId: jobId || null, detail: { runId: id } });
    return true;
  }).immediate();
}

// ---------- PAR-06 / B6.7: limit-reset schedules (flag limit_schedules) ----------
/** Editor labels (B6.7). */
export const LIMIT_SCHEDULE_LABEL = 'When my Claude limit resets';
export const LIMIT_SCHEDULE_REPEAT = { once: 'Once', every: 'Every reset' } as const;

/** Admits one occurrence of each limit schedule per hold clear newer than the last one it saw. First sight never back-fills. */
export function scanLimitSchedules(time = now()): number {
  let admitted = 0;
  const rows = db.prepare("SELECT r.id,r.bot_id,r.schedule,r.timezone,r.created_at,r.limit_cleared_through,b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.enabled=1 AND r.schedule LIKE 'limit:%'").all() as any[];
  for (const r of rows) {
    const s = parseLimitSchedule(r.schedule);
    if (!s || !tenantScoped(r.user_id) || legacyWorkHeld(r.user_id) || flagMode(LIMIT_FLAG, r.user_id) !== 'on') continue;
    assertTenant(r.user_id);
    if (r.limit_cleared_through === null) r.limit_cleared_through = r.created_at;
    const clear = db.prepare('SELECT cleared_at,resets_at FROM routine_limit_resets WHERE user_id=? AND provider=? AND account_ref=? AND cleared_at>? AND cleared_at<=? ORDER BY cleared_at LIMIT 1')
      .get(r.user_id, s.provider, runHoldRef(r.user_id, s.provider, r.bot_id), r.limit_cleared_through, time) as { cleared_at: number; resets_at: number | null } | undefined;
    if (!clear || !runtime.runRoutine) continue;
    db.transaction(() => {
      const result = runtime.runRoutine!(r.id, 'schedule', { fireKey: `limit:${clear.cleared_at}`, historyNote: limitRanNote(s.provider, clear.resets_at ?? clear.cleared_at, r.timezone || 'UTC') });
      observe({ flag: LIMIT_FLAG, kind: s.repeat, decision: result.ok ? 'admitted' : 'deferred', userId: r.user_id, botId: r.bot_id, detail: { routineId: r.id, clearedAt: clear.cleared_at, reason: result.reason ?? null } });
      if (!result.ok) return; // busy or full queue: retain this reset until it is admitted
      db.prepare('UPDATE routines SET limit_cleared_through=? WHERE id=?').run(clear.cleared_at, r.id);
      admitted++;
      if (s.repeat === 'once') db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(r.id);
    }).immediate();

  }
  return admitted;
}

// ---------- MPR-35.1: per-run self cap ----------
const capCache = new Map<string, { runId: string; userId: string; unit: 'cost' | 'turns'; limit: number; done: boolean } | null>();
function runSpend(run: Pick<ExecRow, 'id' | 'bot_id' | 'user_id'>) {
  return db.prepare(`${lineageSql} SELECT COALESCE(SUM(cost_usd),0) cost, COUNT(*) turns FROM usage_events WHERE user_id=? AND job_id IN (SELECT id FROM lineage)`)
    .get(run.id, run.bot_id, run.user_id, run.user_id) as { cost: number; turns: number };
}
/** The cap for a run from its routine's previous completed runs: cost when 3 or more were priced, else turns (plan runs). */
export function selfCapFor(run: Pick<ExecRow, 'id' | 'bot_id' | 'user_id' | 'routine_id'>): { unit: 'cost' | 'turns'; limit: number } | null {
  const previous = (db.prepare("SELECT id,bot_id,user_id FROM routine_executions WHERE routine_id=? AND user_id=? AND id<>? AND status='completed' ORDER BY created_at DESC LIMIT 10")
    .all(run.routine_id, run.user_id, run.id) as Pick<ExecRow, 'id' | 'bot_id' | 'user_id'>[]).map(runSpend);
  const cost = selfCapLimit(previous.map(p => p.cost));
  if (cost !== null) return { unit: 'cost', limit: cost };
  const turns = selfCapLimit(previous.map(p => p.turns));
  return turns !== null ? { unit: 'turns', limit: turns } : null;
}
/**
 * Called by the agent loop before each model call. On: once a routine run's spend passes its cap the run stops with
 * one notice (the loop's terminal notice carries SELF_CAP_TEXT). Log: one observation per run. Never throws otherwise.
 */
export function routineSpendGuard(userId: string, botId: string, jobId: string) {
  let entry = capCache.get(jobId);
  if (entry === undefined) {
    entry = null;
    try {
      const mode = modeFor(userId);
      const runId = mode === 'off' ? null : (db.prepare('SELECT run_id FROM routine_execution_jobs WHERE job_id=?').get(jobId) as { run_id: string } | undefined)?.run_id;
      const run = runId ? execRow(runId) : undefined;
      const cap = run && run.user_id === userId ? selfCapFor(run) : null;
      if (run && cap) entry = { runId: run.id, userId, ...cap, done: false };
    } catch { entry = null; }
    capCache.set(jobId, entry);
    if (capCache.size > 500) capCache.delete(capCache.keys().next().value!);
  }
  if (!entry || entry.done) return;
  let spent: number;
  try { const s = runSpend({ id: entry.runId, bot_id: botId, user_id: userId }); spent = entry.unit === 'cost' ? s.cost : s.turns; } catch { return; }
  if (spent <= entry.limit) return;
  entry.done = true;
  const mode = modeFor(userId);
  observe({ flag: FLAG, kind: 'self_cap', decision: mode === 'on' ? 'stop' : 'would_stop', userId, botId, jobId, detail: { runId: entry.runId, unit: entry.unit, limit: entry.limit, spent } });
  if (mode === 'on') throw new TurnRetryEnd(SELF_CAP_TEXT, 'empty');
}
