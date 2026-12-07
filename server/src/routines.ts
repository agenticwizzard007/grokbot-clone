import { registerShutdown } from './lifecycle/shutdown.js';
import { Cron } from 'croner';
import { addColumn, db, now } from './db.js';
import { appendRow } from './store.js';
import type { Routine } from './types.js';
import { isEventSchedule, setEventRoutineEnabled } from './triggers.js';
import { checkRoutineRun, noteSkipped, type RunCheck } from './routine-limits.js';
import { legacyWorkHeld } from './security/legacy-work.js';
import { bindRoutineJob, recordMissedRun, reserveRoutineRun } from './deliverables/runs.js';
import { DeliverableError } from './deliverables/types.js';
import { flagMode, observe, type FlagMode } from './lib/flags.js';
import { gapRunNote, scheduleSlotsBetween } from './lib/schedule-time.js';
import { lastScheduledRunAt, overlapGate, personFireKey } from './routines/overlap.js';
import { testRunNote } from './routines/test-run.js';
import { assertTenant, isTenant, tenantId } from './deployment.js';
import { promisedFollowup, promoteDueFollowups } from './routines/followups.js';
import { configureRoutineRecovery, parseLimitSchedule } from './routine-recovery.js';
import { configureRoutineChecks, routineCheckGate } from './routines/checks.js';
export { onJobStarted, onJobFinished } from './deliverables/runs.js';
export { recordArtifact } from './deliverables/artifacts.js';

// ---------- durable occurrences (S5, flag routine_occurrences) ----------
// Additive only. Rows are written only while the flag is log or on.
db.exec(`CREATE TABLE IF NOT EXISTS routine_occurrences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  occurrence_key TEXT NOT NULL, scheduled_at INTEGER NOT NULL, definition_rev INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','admitted','missed','skipped','superseded')),
  run_id TEXT, coalesced INTEGER NOT NULL DEFAULT 1, first_key TEXT, reason TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER,
  PRIMARY KEY(routine_id, occurrence_key)
);
CREATE INDEX IF NOT EXISTS routine_occurrence_owner ON routine_occurrences(user_id, routine_id, status);`);
// routines columns and the revision trigger live in deliverables/schema.ts, which every run path loads.

const FLAG = 'routine_occurrences';
/** A slot found this late or less is simply on time (the scan runs every 60 s). */
export const ON_TIME_GRACE_MS = 120_000;
/** One-time schedules run up to this late, then are recorded missed and retired (MPR-04.3). */
export const ONE_TIME_GRACE_MS = 15 * 60_000;
/** Herd control (MPR-04.5): admissions per account per tick. At most one per routine. */
export const MAX_ADMISSIONS_PER_ACCOUNT = 10;
const MAX_SLOTS = 100_000;
addColumn('routines', 'occurrence_initialized', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS routine_admission_windows (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, window INTEGER NOT NULL, count INTEGER NOT NULL,
 PRIMARY KEY(user_id,window));`);
function initializeDiscovery(id: string, time: number) {
  db.prepare(`UPDATE routines SET discovered_through=CASE WHEN occurrence_initialized=0 AND COALESCE(revision,1)=1
    THEN MIN(?,MAX(created_at,COALESCE(last_run_at,created_at))) ELSE ? END,occurrence_initialized=1
    WHERE id=? AND discovered_through IS NULL`).run(time, time, id);
}


const jobs = new Map<string, Cron>();
/** Routines whose croner timer was deliberately not armed because the flag was on for their account. */
const unarmed = new Set<string>();
let enqueueFn: ((botId: string, t: any) => string | void) | null = null;

const ownerOfBot = (botId: string) => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined)?.user_id;
const modeForBot = (botId: string): FlagMode => flagMode(FLAG, ownerOfBot(botId));

let finalScanRegistered = false;
export function initRoutines(enqueue: (botId: string, t: any) => string | void) {
  enqueueFn = enqueue;
  // A deploy never loses a scheduled fire: after the drain, one last scan admits every slot that came due during it
  // (a stored run and a queued job, which boot recovery starts), so none waits for the next boot's catch-up window.
  if (!finalScanRegistered) {
    finalScanRegistered = true;
    registerShutdown({ force: () => { try { scanRoutineOccurrences(); } catch (e) { console.warn('[routines] final occurrence scan', (e as Error).message); } } });
  }
  configureRoutineRecovery({ enqueue, runRoutine, unschedule: unscheduleRoutine });
  const all = db.prepare("SELECT * FROM routines WHERE enabled=1 AND schedule NOT LIKE 'event:%'").all() as any[];
  for (const r of all) scheduleRoutine({ id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone } as Routine);
  console.log(`[routines] scheduled ${jobs.size}`);
}

function arm(r: Pick<Routine, 'id' | 'botId' | 'schedule' | 'timezone'>) {
  try {
    const job = new Cron(r.schedule, { timezone: r.timezone || 'UTC', protect: true }, () => {
      // During a drain the fire is still admitted: runRoutine stores its run and a queued job,
      // which boot recovery starts. Only execution waits for the next process.
      const owner = ownerOfBot(r.botId), mode = flagMode(FLAG, owner);
      // The flag was turned on after this timer was armed: the proactive scan owns the routine now.
      if (mode === 'on') return;
      const firedAt = Date.now();
      const firedFor = job.previousRun()?.getTime() ?? Date.now();
      const result = runRoutine(r.id, 'schedule', { fireKey: `schedule:${firedFor}`, historyNote: dstGapNote(owner, r.schedule, r.timezone || 'UTC', firedFor) });
      if (mode === 'log' && owner) observe({ flag: FLAG, kind: 'croner_fire', decision: result.ok ? 'fired' : 'skipped', userId: owner,
        detail: { routineId: r.id, firedAt, runId: result.ok ? result.runId ?? null : null, reason: result.ok ? null : result.reason } });
    });
    jobs.set(r.id, job);
  } catch (e) {
    console.warn('[routines] bad schedule', r.id, r.schedule, (e as Error).message);
  }
}

export function scheduleRoutine(r: Pick<Routine, 'id' | 'botId' | 'name' | 'prompt' | 'schedule' | 'timezone'>) {
  if (isEventSchedule(r.schedule)) return setEventRoutineEnabled(r.id, true);
  disarm(r.id);
  const mode = modeForBot(r.botId);
  // First activation reconciles durable scheduling state; resumes and edits start fresh.
  if (mode !== 'off') initializeDiscovery(r.id, now());
  if (mode === 'on') { unarmed.add(r.id); return; }
  arm(r);
}

/** main's unscheduleRoutine body. */
function disarm(id: string) {
  const row = db.prepare('SELECT schedule FROM routines WHERE id=?').get(id) as any;
  if (row && isEventSchedule(row.schedule)) return setEventRoutineEnabled(id, false);
  jobs.get(id)?.stop();
  jobs.delete(id);
  unarmed.delete(id);
}

export function unscheduleRoutine(id: string) {
  const result = disarm(id);
  // A paused routine owes nothing for the pause: discovery restarts when it is scheduled again.
  const row = db.prepare('SELECT r.bot_id FROM routines r WHERE r.id=?').get(id) as { bot_id: string } | undefined;
  if (row && modeForBot(row.bot_id) !== 'off') db.prepare('UPDATE routines SET discovered_through=NULL WHERE id=?').run(id);
  return result;
}

/** Test seam: ids of routines with an armed croner timer. */
export function armedRoutineIds() { return [...jobs.keys()].sort(); }

// checkData: S10 fenced new items from the check before the model (routines/checks.ts), appended to the prompt.
type RunOptions = { admissionWindow?: number; fireKey?: string; occurrenceKey?: string; definitionRev?: number; historyNote?: string; reportState?: string; checkData?: string };
type RunResult = RunCheck & { runId?: string; jobId?: string; deferred?: boolean };

/**
 * Run a routine now (on its schedule, "Run now" from the app, or a "Test run"), within the guardrails in
 * routine-limits.ts. Runs a person starts have their own fire keys and never mark an occurrence done (S6).
 */
export function runRoutine(id: string, kind: 'schedule' | 'manual' | 'test' = 'manual', options: RunOptions = {}): RunResult {
  const r = db.prepare('SELECT * FROM routines WHERE id=?').get(id) as any;
  if (!r || !enqueueFn) return { ok: false, reason: 'routine not found' };
  const owner = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(r.bot_id) as { user_id: string } | undefined)?.user_id;
  if (legacyWorkHeld(owner)) return { ok: false, reason: 'account migration in progress' };
  if (!owner || (kind === 'schedule' && !r.enabled)) return { ok: false, reason: 'routine is disabled or unavailable' };
  // S10 (routine_checks): a scheduled run of a check-first routine reads its sources first. off and log proceed as main.
  const promised = kind === 'schedule' && promisedFollowup(owner, id, options.occurrenceKey);
  const gate = promised ? { action: 'proceed' as const } : routineCheckGate({ userId: owner, routine: r, kind, options });
  if (gate.action === 'defer') return { ok: false, reason: gate.reason, deferred: true };
  try {
    const result = db.transaction(() => {
      const fireKey = options.fireKey ?? (kind === 'schedule' ? `schedule:${Math.floor(now() / 60_000)}` : personFireKey(kind));
      if (promised && db.prepare("SELECT 1 FROM routine_executions WHERE routine_id=? AND fire_key<>? AND status IN ('queued','running','waiting')").get(id, fireKey))
        return { ok: false as const, reason: 'waiting for the previous run to finish', deferred: true };
      // S6 overlap policy (flag routine_overlap): off returns proceed, so this equals main.
      const overlap = kind === 'schedule' ? overlapGate({ userId: owner, routine: r, fireKey, occurrenceKey: options.occurrenceKey }) : { action: 'proceed' as const };
      if (overlap.action !== 'proceed') return { ok: false as const, reason: overlap.reason, deferred: overlap.action === 'defer' };
      const reserved = reserveRoutineRun({ userId: owner, botId: r.bot_id, routineId: id, name: r.name, kind, fireKey,
        occurrenceKey: options.occurrenceKey, definitionRev: options.definitionRev, historyNote: options.historyNote, reportState: options.reportState });
      if (!reserved.created) return { ok: true as const, runId: reserved.run.id, jobId: reserved.run.jobId ?? undefined, created: false, settle: overlap.settle };
      if (kind === 'schedule' && options.occurrenceKey) {
        const window = options.admissionWindow ?? Math.floor(now() / 60_000);
        db.prepare('INSERT OR IGNORE INTO routine_admission_windows VALUES(?,?,0)').run(owner, window);
        const changed = db.prepare('UPDATE routine_admission_windows SET count=count+1 WHERE user_id=? AND window=? AND count<?').run(owner, window, MAX_ADMISSIONS_PER_ACCOUNT).changes;
        if (!changed) throw new DeliverableError('routine admission capacity is full; waiting for the next tick', 503);
        db.prepare('DELETE FROM routine_admission_windows WHERE user_id=? AND window<?').run(owner, window - 2);
      }
      const check = checkRoutineRun({ ...r, last_run_at: lastScheduledRunAt(owner, r, kind, reserved.run.id) }, kind === 'test' ? 'manual' : kind, promised);
      if (!check.ok) throw new DeliverableError(check.reason, 409);
      // A test run is not a run of the schedule: it leaves the schedule's last run time alone.
      if (kind !== 'test') db.prepare('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), id);
      const input = { type: 'routine', routineId: id, routineRunId: reserved.run.id, name: r.name, prompt: options.checkData ? r.prompt + options.checkData : r.prompt };
      db.prepare('UPDATE routine_executions SET admitted_input=? WHERE id=?').run(JSON.stringify(input), reserved.run.id);
      db.prepare("UPDATE routine_check_state SET pending_run_id=? WHERE user_id=? AND routine_id=? AND pending_run_id IN (SELECT id FROM routine_executions WHERE status='cancelled' AND report_state='superseded')").run(reserved.run.id, owner, id);
      const jobId = enqueueFn!(r.bot_id, input);
      if (jobId) bindRoutineJob(owner, reserved.run.id, jobId);
      return { ok: true as const, runId: reserved.run.id, jobId: jobId || undefined, created: true, settle: overlap.settle };
    })();
    if (!result.ok) return { ok: false, reason: result.reason, ...(result.deferred ? { deferred: true } : {}) };
    result.settle?.();
    if (result.created) appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Running routine: ${r.name}`, ref: id });
    if (result.created && !result.jobId) {
      // Compatibility for embedded/legacy enqueue callbacks without durable receipts.
      // Queue drain is not proof of successful execution, so retain an unknown outcome.
      void import('./agent/loop.js').then(({ runInBotQueue }) => runInBotQueue(r.bot_id, async () => {
        db.prepare("UPDATE routine_executions SET status='unknown',error='Legacy queue returned no durable job receipt.',finished_at=? WHERE id=? AND job_id IS NULL AND status='queued'")
          .run(now(), result.runId);
      })).catch(() => {});
    }
    return { ok: true, runId: result.runId, jobId: result.jobId };
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'Routine could not be queued.';
    if (/capacity is full|queue.*full|too many.*queued/i.test(reason)) return { ok: false, reason, deferred: true };
    noteSkipped(r, reason);
    return { ok: false, reason };
  }
}

configureRoutineChecks({ runRoutine });

// ---------- occurrence scan (called once per proactive tick) ----------

export const isOneTimeSchedule = (schedule: string) => /^\d{4}-\d{2}-\d{2}T/.test(schedule.trim());

const clock = (time: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(time)).replace(/[  ]/g, ' ');
const dayClock = (time: number, tz: string) =>
  `${new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(new Date(time))} ${clock(time, tz)}`;
function windowText(minutes: number) {
  if (minutes % 60 === 0) { const h = minutes / 60; return `${h} hour${h === 1 ? '' : 's'}`; }
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** B1.1: the admitted run row when it ran late. */
export function catchUpNote(ranAt: number, scheduledAt: number, tz: string, oneTime = false) {
  return `Ran at ${clock(ranAt, tz)} to catch up on the ${clock(scheduledAt, tz)} ${oneTime ? 'reminder' : 'run'}.`;
}

/** B1.2 to B1.5: the coalesced missed row. */
export function missedNote(m: { count: number; first: number; last: number; tz: string; ranNewer: boolean; oneTime: boolean; windowMinutes: number }) {
  const range = `Missed ${m.count} runs while Swarm was offline (${dayClock(m.first, m.tz)} to ${dayClock(m.last, m.tz)}).`;
  if (m.oneTime) return `Missed the ${clock(m.last, m.tz)} reminder while Swarm was offline. It was more than 15 minutes late, so it was not run.`;
  if (m.ranNewer) return m.count === 1 ? `Missed the ${clock(m.last, m.tz)} run while Swarm was offline.` : `${range} Ran once to catch up.`;
  const one = `Missed the ${clock(m.last, m.tz)} run while Swarm was offline.`;
  if (m.windowMinutes <= 0) return m.count === 1 ? `${one} Catch-up is off for this routine, so it was not run.` : `${range} Catch-up is off for this routine, so none were run.`;
  const late = windowText(m.windowMinutes);
  return m.count === 1 ? `${one} It was more than ${late} late, so it was not run.` : `${range} The latest was more than ${late} late, so none were run.`;
}

/** Slots in (from, to], computed with croner as a calculator only (no callback, never started). */
function slotsBetween(schedule: string, tz: string, from: number, to: number) {
  const cron = new Cron(schedule, { timezone: tz, paused: true });
  let count = 0, first = 0, last = 0, prev = 0;
  for (let d = cron.nextRun(new Date(from)); d && d.getTime() <= to && count < MAX_SLOTS; d = cron.nextRun(d)) {
    count++; prev = last; last = d.getTime(); if (count === 1) first = last;
  }
  return count ? { count, first, last, prev } : null;
}

const iso = (t: number) => new Date(t).toISOString();

/** MPR-04.7: the one DST rule (lib/schedule-time.ts) when dst_unified is on; log compares it with croner. */
function occurrenceSlots(userId: string, schedule: string, tz: string, from: number, to: number) {
  const mode = flagMode('dst_unified', userId);
  if (mode === 'on') return scheduleSlotsBetween(schedule, tz, from, to);
  const slots = slotsBetween(schedule, tz, from, to);
  if (mode === 'log') {
    let unified: ReturnType<typeof scheduleSlotsBetween> | 'error';
    try { unified = scheduleSlotsBetween(schedule, tz, from, to); } catch { unified = 'error'; }
    if (JSON.stringify(unified) !== JSON.stringify(slots)) observe({ flag: 'dst_unified', kind: 'routine_slots', decision: 'differs', userId, detail: { schedule, tz, from, to, croner: slots, unified } });
  }
  return slots;
}

/** B3.3 copy for a run at the first valid minute after a spring gap (dst_unified on only). */
function dstGapNote(userId: string | undefined, schedule: string, tz: string, instant: number) {
  if (!userId || flagMode('dst_unified', userId) !== 'on') return undefined;
  try { return gapRunNote(schedule, tz, instant); } catch { return undefined; }
}

/** B14.1: "Test run" from the app (flag routine_test_run, checked by the route). Outbound actions become drafts. */
export function testRunRoutine(id: string) {
  return runRoutine(id, 'test', { historyNote: testRunNote(0), reportState: 'test_run' });
}

/** Test seam: called inside each routine's transaction just before admission. */
export const occurrenceTestHooks: { beforeAdmit?: (routineId: string) => void } = {};

/** Discovery plus admission for one routine, in one immediate transaction. Returns true when an occurrence was admitted (or would be, in log). */
function scanRoutine(id: string, userId: string, mode: 'log' | 'on', time: number, mayAdmit: boolean): boolean {
  return db.transaction(() => {
    const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(id, userId) as any;
    if (r && r.discovered_through == null) { initializeDiscovery(id, time); r.discovered_through = (db.prepare('SELECT discovered_through FROM routines WHERE id=?').get(id) as any).discovered_through; }
    if (!r || isEventSchedule(r.schedule)) return false;
    const pendingOff = (reason: 'paused' | 'edited', revision?: number) => {
      const where = "routine_id=? AND status='pending' AND (? IS NULL OR definition_rev<>?)";
      for (const p of db.prepare(`SELECT occurrence_key FROM routine_occurrences WHERE ${where}`).all(id, revision ?? null, revision ?? null) as { occurrence_key: string }[]) {
        if (promisedFollowup(userId, id, p.occurrence_key)) appendRow(r.bot_id, 'notice', {
          type: 'notice', tone: 'warn', text: `The promised follow-up for "${r.name}" could not run: ${reason === 'edited' ? 'the routine changed' : 'the routine was paused'}.`,
        });
      }
      db.prepare(`UPDATE routine_occurrences SET status=?,reason=?,decided_at=? WHERE ${where}`)
        .run(reason === 'edited' ? 'superseded' : 'skipped', reason, time, id, revision ?? null, revision ?? null);
    };
    if (!r.enabled) {
      pendingOff('paused');
      if (r.discovered_through !== null) db.prepare('UPDATE routines SET discovered_through=NULL WHERE id=?').run(id);
      return false;
    }
    const rev = r.revision ?? 1, tz = r.timezone || 'UTC', oneTime = isOneTimeSchedule(r.schedule);
    pendingOff('edited', rev);
    if (r.discovered_through === null || r.discovered_through === undefined) {
      db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(time, id);
    } else if (time > r.discovered_through) {
      let slots: ReturnType<typeof slotsBetween>;
      try { slots = parseLimitSchedule(r.schedule) ? null : occurrenceSlots(userId, r.schedule, tz, r.discovered_through, time); }
      catch { return false; } // a bad schedule is never armed by croner either
      if (slots) {
        const windowMinutes = Math.max(0, Number(r.catch_up_minutes ?? 720) || 0);
        const allowed = Math.max(oneTime ? ONE_TIME_GRACE_MS : windowMinutes * 60_000, ON_TIME_GRACE_MS);
        const admit = time - slots.last <= allowed;
        if (admit) {
          db.prepare("UPDATE routine_occurrences SET status='superseded',reason='newer occurrence',decided_at=? WHERE routine_id=? AND status='pending' AND (?=0 OR occurrence_key NOT LIKE 'again:%')").run(time, id, 1);
          db.prepare("INSERT OR IGNORE INTO routine_occurrences(user_id,routine_id,occurrence_key,scheduled_at,definition_rev,status,reason,created_at) VALUES(?,?,?,?,?,'pending',?,?)")
            .run(userId, id, iso(slots.last), slots.last, rev, mode === 'log' ? 'log' : null, time);
        }
        const missed = admit ? slots.count - 1 : slots.count;
        if (missed > 0) {
          const lastMissed = admit ? slots.prev : slots.last;
          const why = mode === 'log' ? 'log' : admit ? 'offline' : oneTime ? 'one_time_late' : windowMinutes <= 0 ? 'catch_up_off' : 'too_late';
          db.prepare("INSERT OR IGNORE INTO routine_occurrences(user_id,routine_id,occurrence_key,scheduled_at,definition_rev,status,coalesced,first_key,reason,created_at,decided_at) VALUES(?,?,?,?,?,'missed',?,?,?,?,?)")
            .run(userId, id, iso(lastMissed), lastMissed, rev, missed, iso(slots.first), why, time, time);
          if (mode === 'on') {
            recordMissedRun({ userId, botId: r.bot_id, routineId: id, name: r.name, occurrenceKey: iso(lastMissed), definitionRev: rev, at: time,
              note: missedNote({ count: missed, first: slots.first, last: lastMissed, tz, ranNewer: admit, oneTime, windowMinutes }) });
            if (oneTime && !admit) { // retired: nothing is left to run
              db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(id);
              jobs.get(id)?.stop(); jobs.delete(id); unarmed.delete(id);
            }
          }
        }
      }
      db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(time, id);
    }
    promoteDueFollowups(id, userId, mode, time); // S11: due run-again requests become pending occurrences again:<run_id>
    if (!mayAdmit) return false;
    const p = db.prepare("SELECT * FROM routine_occurrences WHERE routine_id=? AND status='pending' ORDER BY (?=1 AND occurrence_key LIKE 'again:%') DESC,scheduled_at DESC LIMIT 1").get(id, 1) as any;
    if (!p) return false;
    // Adopt a slot already accepted by the legacy timer during the handover.
    const legacy = db.prepare("SELECT id FROM routine_executions WHERE routine_id=? AND kind='schedule' AND fire_key IN (?,?) LIMIT 1")
      .get(id, `schedule:${p.scheduled_at}`, `schedule:${Math.floor(p.scheduled_at / 60_000)}`) as { id: string } | undefined;
    if (legacy) {
      db.prepare("UPDATE routine_occurrences SET status='admitted',run_id=?,decided_at=? WHERE routine_id=? AND occurrence_key=?").run(legacy.id, time, id, p.occurrence_key);
      return false;
    }
    occurrenceTestHooks.beforeAdmit?.(id);
    if (mode === 'on' && p.reason === 'log') {
      // Discovered while croner still fired (log). Croner may already have run it, so it is never run here.
      db.prepare("UPDATE routine_occurrences SET status='superseded',decided_at=? WHERE routine_id=? AND occurrence_key=? AND status='pending'").run(time, id, p.occurrence_key);
      return false;
    }
    if (mode === 'log') {
      db.prepare("UPDATE routine_occurrences SET status='admitted',reason='log',decided_at=? WHERE routine_id=? AND occurrence_key=? AND status='pending'").run(time, id, p.occurrence_key);
      return true;
    }
    const late = p.created_at - p.scheduled_at > ON_TIME_GRACE_MS;
    const result = runRoutine(id, 'schedule', { admissionWindow: Math.floor(time / 60_000), fireKey: `schedule:${p.occurrence_key}`, occurrenceKey: p.occurrence_key, definitionRev: p.definition_rev,
      historyNote: late ? catchUpNote(time, p.scheduled_at, tz, oneTime) : dstGapNote(userId, r.schedule, tz, p.scheduled_at), reportState: late ? 'catch_up' : undefined });
    if (result.deferred) return false; // S6: another run is going; the occurrence stays pending and runs after it
    if (!result.ok && promisedFollowup(userId, id, p.occurrence_key)) appendRow(r.bot_id, 'notice', {
      type: 'notice', tone: 'warn', text: `The promised follow-up for "${r.name}" could not run: ${result.reason}.`,
    });
    db.prepare('UPDATE routine_occurrences SET status=?,run_id=?,reason=?,decided_at=? WHERE routine_id=? AND occurrence_key=? AND status=\'pending\'')
      .run(result.ok ? 'admitted' : 'skipped', result.ok ? result.runId ?? null : null, result.ok ? null : result.reason, time, id, p.occurrence_key);
    return true;
  }).immediate();
}

/** Keeps croner timers in line with the account's mode when the flag changes without a restart. */
function reconcileTimers(rows: { id: string; bot_id: string; enabled: number; schedule: string; timezone: string }[], mode: FlagMode) {
  for (const r of rows) {
    if (mode === 'on') {
      if (jobs.has(r.id)) { jobs.get(r.id)!.stop(); jobs.delete(r.id); if (r.enabled) unarmed.add(r.id); }
    } else if (unarmed.has(r.id)) {
      unarmed.delete(r.id);
      if (r.enabled) arm({ id: r.id, botId: r.bot_id, schedule: r.schedule, timezone: r.timezone });
    }
  }
}

/**
 * MPR-04.1 to 04.5: the one due scan, called by tickProactive every 60 s. off does nothing but forget
 * discovery (so turning the flag on later never back-fills); log records would-admit and would-miss rows
 * while croner still fires; on admits through runRoutine with fire_key schedule:<occurrence_key>.
 */
export function scanRoutineOccurrences(time = now()) {
  // Runs during a drain too: admission only stores the run and a queued job (as a croner fire does), and
  // boot recovery starts it. Skipping it would push a deploy-time slot into the catch-up window, where a
  // routine with catch-up off or a one-time routine would record it as missed.
  if (!db.open) return;
  const rows = db.prepare(`SELECT r.id,r.bot_id,r.enabled,r.schedule,r.timezone,b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id
    WHERE r.schedule NOT LIKE 'event:%'
    ORDER BY b.user_id,(SELECT MIN(o.scheduled_at) FROM routine_occurrences o WHERE o.routine_id=r.id AND o.status='pending') IS NULL,
      (SELECT MIN(o.scheduled_at) FROM routine_occurrences o WHERE o.routine_id=r.id AND o.status='pending'),r.id`).all() as any[];
  const byUser = new Map<string, any[]>();
  for (const r of rows) { const list = byUser.get(r.user_id) ?? []; list.push(r); byUser.set(r.user_id, list); }
  for (const [userId, list] of byUser) {
    if (isTenant && userId !== tenantId) continue;
    try {
      assertTenant(userId);
      const mode = flagMode(FLAG, userId);
      reconcileTimers(list, mode);
      if (mode === 'off') {
        db.prepare('UPDATE routines SET discovered_through=?,occurrence_initialized=1 WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(time, userId);
        if (!legacyWorkHeld(userId) && enqueueFn) for (const r of list) scanRoutine(r.id, userId, 'on', time, true);
        db.prepare('UPDATE routines SET discovered_through=NULL WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
        continue;
      }
      if (legacyWorkHeld(userId) || (mode === 'on' && !enqueueFn)) continue;
      let admissions = 0;
      for (const r of list) {
        try { if (scanRoutine(r.id, userId, mode, time, admissions < MAX_ADMISSIONS_PER_ACCOUNT)) admissions++; }
        catch (e) { console.warn('[routines] occurrence scan', r.id, (e as Error).message); }
      }
    } catch (e) {
      console.warn('[routines] occurrence scan', userId, (e as Error).message);
    }
  }
}
