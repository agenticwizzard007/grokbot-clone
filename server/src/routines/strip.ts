// S7 run outcome strip and truthful run rows (flag routine_strip, default off).
//
// MPR-13.1: each routine carries its last 7 outcomes (B2.1), the week count, the next time and the
// last check tick, built from routine_executions, routine_occurrences and check ticks.
// MPR-12.1: a run counts as "Ran" only when its report was delivered with a receipt (or there was
// nothing to deliver), or the run was quiet. A failed or unknown delivery is B2.3 and never counts.
// MPR-13.2: a running row carries its age and last step from the activity log (B2.2).
//
// Off: nothing here runs and every response equals main. Log: delivery outcomes are recorded as
// gate observations only. On: the routine and run responses gain the fields below.
// Read only, except gate observations. No timers, no new tables.
import { db, now } from '../db.js';
import { assertTenant } from '../deployment.js';
import { flagMode, isOn, observe } from '../lib/flags.js';
import { hub } from '../lib/hub.js';
import { pickLastStep } from '../activity/last-step.js';
import type { ActivityEvent } from '../activity/types.js';
import type { RoutineRun } from '../deliverables/types.js';
import type { Routine } from '../types.js';
import type { RoutineStripFields, RunProgress, StripKind, StripOutcome } from './strip-types.js';
import { checkTickTimes } from './checks.js';

export type { RoutineStripFields, RunProgress, StripKind, StripOutcome } from './strip-types.js';

const FLAG = 'routine_strip';
export const STRIP_SIZE = 7;
const WEEK_MS = 7 * 24 * 3600_000;
/** report_state a quiet run carries (S9 writes it); a quiet run counts as ran and is never delivered. */
export const QUIET_REPORT_STATE = 'quiet';
/** Occurrence skip reasons that are bookkeeping, not something the person should see. */
const HIDDEN_SKIP_REASONS = new Set(['flag off', 'log']);

export const stripOn = (userId: string) => isOn(FLAG, userId);

// ---------- copy (B2.1, B2.3) ----------

export const COPY = {
  ran: 'Ran',
  quiet: 'Quiet: nothing new',
  failed: (reason: string) => `Failed: ${reason}`,
  missed: 'Missed: Swarm was offline',
  skipped: (reason: string) => `Skipped: ${reason}`,
  checked: (time: string) => `Checked ${time}`,
  undelivered: "couldn't deliver the report",
} as const;

const clock = (time: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(time)).replace(/[  ]/g, ' ');

/** A short, plain reason from a stored error: first sentence, no trailing period, at most 60 characters. */
export function shortReason(text: string | null | undefined): string | null {
  if (!text) return null;
  let s = text.replace(/\s+/g, ' ').replace(/\s*[\u2013\u2014]\s*/g, ', ').trim();
  s = (s.split(/(?<=[.!?;])\s/)[0] ?? s).replace(/[.;!]+$/, '').trim();
  if (!s) return null;
  if (s.length > 60) s = `${s.slice(0, 57).replace(/\s+\S*$/, '')}…`;
  // "Provider returned 503" reads "Failed: provider returned 503"; "API key missing" keeps its case.
  if (/^[A-Z][a-z]/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}

const failedReason = (status: string, error: string | null) => {
  if (status === 'unknown' && (!error || /owner was lost/i.test(error))) return error ? 'Swarm restarted during the run' : 'it stopped before finishing';
  return shortReason(error) ?? 'the run hit an error';
};

const skipReason = (reason: string | null) => reason === 'paused' ? 'the routine was paused' : shortReason(reason) ?? 'it did not run';

// ---------- pure builder ----------

/** Report delivery state of one run, from its artifacts' deliveries. */
export type DeliveryState = 'none' | 'pending' | 'delivered' | 'failed';

export interface StripRun {
  id: string; kind: string; status: string; error: string | null; reportState: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null;
  delivery: DeliveryState;
  /** Slots one missed row stands for. */
  coalesced?: number;
}
export interface StripOccurrence { key: string; status: 'skipped' | 'missed'; reason: string | null; at: number; coalesced?: number }

type Weighted = StripOutcome & { weight: number };

/** The outcome of one run row, or null while it has none yet (queued, running, waiting, delivery pending). */
export function runOutcome(r: StripRun): StripOutcome | null {
  const base = { at: r.createdAt, runId: r.id };
  if (r.kind === 'missed' || r.reportState === 'missed') return { ...base, kind: 'missed', label: COPY.missed };
  switch (r.status) {
    case 'completed':
      if (r.reportState === QUIET_REPORT_STATE) return { ...base, kind: 'quiet', label: COPY.quiet };
      if (r.delivery === 'failed') return { ...base, kind: 'failed', label: COPY.failed(COPY.undelivered) };
      if (r.delivery === 'pending') return null;
      return { ...base, kind: 'ran', label: COPY.ran };
    case 'failed': case 'unknown':
      return { ...base, kind: 'failed', label: COPY.failed(failedReason(r.status, r.error)) };
    case 'cancelled':
      return { ...base, kind: 'skipped', label: COPY.skipped('it was stopped') };
    default:
      return null;
  }
}

export function occurrenceOutcome(o: StripOccurrence): StripOutcome | null {
  if (o.status === 'missed') return o.reason === 'log' ? null : { kind: 'missed', at: o.at, label: COPY.missed };
  if (HIDDEN_SKIP_REASONS.has(o.reason ?? '')) return null;
  return { kind: 'skipped', at: o.at, label: COPY.skipped(skipReason(o.reason)) };
}

/** "Next: Today 6:00 PM" in the routine's zone: Today, Tomorrow, a weekday within the week, then a date. */
export function nextLabel(nextAt: number | null, tz: string, time = now()): string | null {
  if (nextAt === null || !Number.isFinite(nextAt)) return null;
  const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  const days = Math.round((Date.parse(`${day(nextAt)}T00:00:00Z`) - Date.parse(`${day(time)}T00:00:00Z`)) / 86_400_000);
  const name = days <= 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7
    ? new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(new Date(nextAt))
    : new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(new Date(nextAt));
  return `Next: ${name} ${clock(nextAt, tz)}`;
}

/** B2.1: last 7 outcomes oldest first, the week count and the last check, from runs, occurrences and check ticks. */
export function buildStrip(input: { runs: StripRun[]; occurrences?: StripOccurrence[]; checks?: number[]; time?: number; tz?: string }) {
  const time = input.time ?? now(), tz = input.tz || 'UTC';
  const items: Weighted[] = [];
  for (const r of input.runs) {
    const o = runOutcome(r);
    if (o) items.push({ ...o, weight: o.kind === 'missed' ? Math.max(1, r.coalesced ?? 1) : 1 });
  }
  for (const occ of input.occurrences ?? []) {
    const o = occurrenceOutcome(occ);
    if (o) items.push({ ...o, weight: o.kind === 'missed' ? Math.max(1, occ.coalesced ?? 1) : 1 });
  }
  for (const at of input.checks ?? []) items.push({ kind: 'checked', at, label: COPY.checked(clock(at, tz)), weight: 0 });
  items.sort((a, b) => a.at - b.at || (a.runId ?? '').localeCompare(b.runId ?? ''));
  const week = { ok: 0, total: 0 };
  for (const o of items) {
    if (o.kind === 'checked' || o.at < time - WEEK_MS || o.at > time) continue;
    week.total += o.weight;
    if (o.kind === 'ran' || o.kind === 'quiet') week.ok += o.weight;
  }
  const strip = items.slice(-STRIP_SIZE).map(({ weight: _weight, ...o }) => o);
  const checks = input.checks ?? [];
  return { strip, week, checkedAt: checks.length ? Math.max(...checks) : null };
}

// ---------- database readers ----------

interface RunDbRow { id: string; kind: string; status: string; error: string | null; report_state: string | null; occurrence_key: string | null;
  created_at: number; started_at: number | null; finished_at: number | null }

/** Per run: any failed or unknown delivery fails it; any pending or sending one leaves it open; else delivered (or none). */
export function deliveryStates(userId: string, runIds: string[]): Map<string, DeliveryState> {
  const out = new Map<string, DeliveryState>();
  if (!runIds.length) return out;
  const rows = db.prepare(`SELECT a.run_id run_id, d.status status FROM output_artifacts a JOIN artifact_deliveries d ON d.artifact_id=a.id AND d.user_id=a.user_id
    WHERE a.user_id=? AND a.run_id IN (SELECT value FROM json_each(?))`).all(userId, JSON.stringify(runIds)) as { run_id: string; status: string }[];
  const rank: Record<string, number> = { delivered: 1, pending: 2, sending: 2, failed: 3, unknown: 3 };
  const state = ['none', 'delivered', 'pending', 'failed'] as const;
  for (const r of rows) {
    const next = rank[r.status] ?? 0, current = state.indexOf(out.get(r.run_id) ?? 'none');
    if (next > current) out.set(r.run_id, state[next]);
  }
  return out;
}

function stripRuns(userId: string, routineId: string, since: number): StripRun[] {
  const rows = db.prepare(`SELECT id,kind,status,error,report_state,occurrence_key,created_at,started_at,finished_at FROM routine_executions
    WHERE user_id=? AND routine_id=? AND (created_at>=? OR id IN (SELECT id FROM routine_executions WHERE user_id=? AND routine_id=? ORDER BY created_at DESC,id DESC LIMIT ?))
    ORDER BY created_at DESC,id DESC LIMIT 1000`).all(userId, routineId, since, userId, routineId, STRIP_SIZE * 3) as RunDbRow[];
  const delivery = deliveryStates(userId, rows.map(r => r.id));
  const coalesced = new Map((db.prepare(`SELECT occurrence_key k, coalesced c FROM routine_occurrences WHERE user_id=? AND routine_id=? AND status='missed'
    AND occurrence_key IN (SELECT value FROM json_each(?))`).all(userId, routineId, JSON.stringify(rows.filter(r => r.kind === 'missed' && r.occurrence_key).map(r => r.occurrence_key))) as { k: string; c: number }[]).map(r => [r.k, r.c]));
  return rows.map(r => ({ id: r.id, kind: r.kind, status: r.status, error: r.error, reportState: r.report_state, createdAt: r.created_at,
    startedAt: r.started_at, finishedAt: r.finished_at, delivery: delivery.get(r.id) ?? 'none', coalesced: r.occurrence_key ? coalesced.get(r.occurrence_key) : undefined }));
}

/** Skipped occurrences, and missed ones that have no history row of their own (the run list already shows those). */
function stripOccurrences(userId: string, routineId: string, limit: number): StripOccurrence[] {
  const rows = db.prepare(`SELECT o.occurrence_key k,o.status,o.reason,COALESCE(o.decided_at,o.created_at) at,o.coalesced FROM routine_occurrences o
    WHERE o.user_id=? AND o.routine_id=? AND o.run_id IS NULL AND (o.status='skipped' OR (o.status='missed' AND NOT EXISTS
      (SELECT 1 FROM routine_executions e WHERE e.routine_id=o.routine_id AND e.fire_key='missed:'||o.occurrence_key)))
      AND COALESCE(o.reason,'') NOT IN ('flag off','log')
    ORDER BY at DESC LIMIT ?`).all(userId, routineId, limit) as { k: string; status: 'skipped' | 'missed'; reason: string | null; at: number; coalesced: number }[];
  return rows.map(r => ({ key: r.k, status: r.status, reason: r.reason, at: r.at, coalesced: r.coalesced }));
}

/** Check ticks for a routine: successful checks that started no run (S10, routine_checks; none are written otherwise). */
export function routineCheckTicks(userId: string, routineId: string, since: number): number[] {
  return checkTickTimes(userId, routineId, since);
}

/** MPR-13.1 for one routine. */
export function routineStrip(userId: string, routine: Pick<Routine, 'id' | 'timezone' | 'nextRunAt'>, time = now()): RoutineStripFields {
  const since = time - WEEK_MS, tz = routine.timezone || 'UTC';
  const built = buildStrip({ runs: stripRuns(userId, routine.id, since), occurrences: stripOccurrences(userId, routine.id, 1000),
    checks: routineCheckTicks(userId, routine.id, since), time, tz });
  return { ...built, nextAt: routine.nextRunAt, nextLabel: nextLabel(routine.nextRunAt, tz, time) };
}

/** GET /api/bots/:id/routines: adds the strip fields while routine_strip is on; otherwise returns the list unchanged. */
export function withRunStrips<T extends Routine>(userId: string, routines: T[], time = now()): (T | (T & RoutineStripFields))[] {
  if (!stripOn(userId)) return routines;
  assertTenant(userId);
  return routines.map(r => {
    try { return { ...r, ...routineStrip(userId, r, time) }; }
    catch (e) { console.warn('[routines] strip', r.id, (e as Error).message); return r; }
  });
}

// ---------- run rows (list path) ----------

const lineage = `WITH RECURSIVE lineage(id) AS (
  SELECT job_id FROM routine_execution_jobs WHERE run_id=?
  UNION SELECT j.id FROM agent_jobs j JOIN lineage l ON json_extract(j.trigger,'$.parentJobId')=l.id
    WHERE j.bot_id=? AND j.user_id=?
)`;

/** B2.2: the last step of a running run, from the activity log of its job lineage. Null when no step was recorded. */
export function runProgress(userId: string, run: Pick<RoutineRun, 'id' | 'botId' | 'startedAt' | 'createdAt'>): RunProgress {
  const startedAt = run.startedAt ?? run.createdAt;
  const jobs = new Set((db.prepare(`${lineage} SELECT id FROM lineage`).all(run.id, run.botId, userId) as { id: string }[]).map(r => r.id));
  const events = (db.prepare('SELECT data FROM activity_events WHERE user_id=? AND bot_id=? AND created_at>=? ORDER BY id DESC LIMIT 200')
    .all(userId, run.botId, startedAt) as { data: string }[]).map(r => JSON.parse(r.data) as ActivityEvent)
    .map(e => ({ ...e, runId: e.runId && jobs.has(e.runId) ? run.id : e.runId }));
  const last = pickLastStep(events, run.id, startedAt);
  if (!last || !last.stepText) return { startedAt, step: null };
  const at = last.status === 'running' ? last.startedAt ?? last.createdAt : last.completedAt ?? last.updatedAt ?? last.createdAt;
  return { startedAt, step: { label: last.stepText, at } };
}

/**
 * The list path while routine_strip is on: each run row carries its truthful outcome, a running row
 * its progress, and skipped (or otherwise unrecorded missed) occurrences join as history rows.
 */
export function withRunOutcomes(userId: string, botId: string, routineId: string | undefined, runs: RoutineRun[], limit: number, time = now()): RoutineRun[] {
  if (!stripOn(userId)) return runs;
  assertTenant(userId);
  const raw = new Map((runs.length ? db.prepare(`SELECT id,report_state FROM routine_executions WHERE user_id=? AND id IN (SELECT value FROM json_each(?))`)
    .all(userId, JSON.stringify(runs.map(r => r.id))) as { id: string; report_state: string | null }[] : []).map(r => [r.id, r]));
  const delivery = deliveryStates(userId, runs.map(r => r.id));
  const rows: RoutineRun[] = runs.map(run => {
    const outcome = runOutcome({ id: run.id, kind: run.kind, status: run.status, error: run.error, reportState: raw.get(run.id)?.report_state ?? null,
      createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt, delivery: delivery.get(run.id) ?? 'none' });
    let progress: RunProgress | undefined;
    if (run.status === 'running') {
      try { progress = runProgress(userId, run); } catch (e) { console.warn('[routines] run progress', run.id, (e as Error).message); }
    }
    return { ...run, ...(outcome ? { outcome } : {}), ...(progress ? { progress } : {}) };
  });
  const routines = routineId ? [routineId] : (db.prepare('SELECT id FROM routines WHERE bot_id=?').all(botId) as { id: string }[]).map(r => r.id);
  const names = new Map((db.prepare('SELECT id,name FROM routines WHERE bot_id=?').all(botId) as { id: string; name: string }[]).map(r => [r.id, r.name]));
  for (const id of routines) {
    for (const o of stripOccurrences(userId, id, limit)) {
      const outcome = occurrenceOutcome(o);
      if (!outcome) continue;
      rows.push({ id: `occurrence:${id}:${o.key}`, botId, routineId: id, routineName: names.get(id) ?? '', jobId: null, kind: o.status, status: 'cancelled',
        error: null, createdAt: o.at, startedAt: null, finishedAt: o.at, outcome, occurrence: true });
    }
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, limit);
}

// ---------- delivery receipt hook ----------

/**
 * Called once from sendDelivery (and reconcileDelivery) after a delivery reaches a new status. The
 * receipt itself is the delivery row; this records which way it counts for the run (log and on) and
 * refreshes the routine rows (on). Never throws into delivery.
 */
export function noteReportDelivery(input: { userId: string; artifactId: string; deliveryId: string; status: string }) {
  try {
    const mode = flagMode(FLAG, input.userId);
    if (mode === 'off') return;
    const a = db.prepare('SELECT bot_id,run_id,job_id FROM output_artifacts WHERE id=? AND user_id=?').get(input.artifactId, input.userId) as { bot_id: string; run_id: string | null; job_id: string | null } | undefined;
    if (!a?.run_id) return;
    const decision = input.status === 'delivered' ? 'counts_ran' : input.status === 'failed' || input.status === 'unknown' ? 'failed_delivery' : 'pending';
    observe({ flag: FLAG, kind: 'report_delivery', decision, userId: input.userId, botId: a.bot_id, jobId: a.job_id,
      detail: { runId: a.run_id, deliveryId: input.deliveryId, status: input.status } });
    if (mode === 'on') hub.emit(input.userId, { type: 'routines', botId: a.bot_id });
  } catch (e) {
    console.warn('[routines] report delivery note', (e as Error)?.message ?? String(e));
  }
}
