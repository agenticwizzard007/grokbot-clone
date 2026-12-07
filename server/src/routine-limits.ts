import { validateRoutineSchedule } from './lib/schedule-time.js';
import { Cron } from 'croner';
import { db, now } from './db.js';
import { appendRow } from './store.js';
import { flagMode } from './lib/flags.js';

/**
 * Guardrails for routines. Every run is a full Bot turn (a model call, and computer time if the
 * Bot uses its computer), so how often, how many and for whom they run is limited. All limits are
 * environment settings; 0 turns a limit off.
 *
 *   ROUTINE_MIN_INTERVAL_MIN          15   timed routines run at most this often (checked at creation and at run time)
 *   ROUTINE_MAX_PER_BOT               10   active routines per Bot
 *   ROUTINE_MAX_PER_USER              25   active routines per account
 *   ROUTINE_MAX_RUNS_PER_DAY          100  runs per account in any 24 hours (timed, event and "run now" together)
 *   ROUTINE_EVENT_MIN_GAP_SEC         60   an event routine runs at most once per this many seconds (bursts are coalesced)
 *   ROUTINE_PAUSE_IF_USER_IDLE_DAYS   30   routines of accounts with no message from their user for this long are paused
 *                                          (they resume on their own when the user is back)
 * A run is also skipped while the same routine's previous run is still queued or running.
 */

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const routineLimits = {
  minIntervalMin: num(process.env.ROUTINE_MIN_INTERVAL_MIN, 15),
  maxPerBot: num(process.env.ROUTINE_MAX_PER_BOT, 10),
  maxPerUser: num(process.env.ROUTINE_MAX_PER_USER, 25),
  maxRunsPerDay: num(process.env.ROUTINE_MAX_RUNS_PER_DAY, 100),
  eventGapSec: num(process.env.ROUTINE_EVENT_MIN_GAP_SEC, 60),
  pauseIfIdleDays: num(process.env.ROUTINE_PAUSE_IF_USER_IDLE_DAYS, 30),
};

db.exec(`
CREATE TABLE IF NOT EXISTS routine_runs (
  user_id TEXT NOT NULL,
  routine_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS routine_runs_user_at ON routine_runs(user_id, at);`);

const DAY = 24 * 3600_000;

/** The shortest gap, in minutes, between upcoming runs of a cron schedule. */
export function minGapMinutes(schedule: string, timezone = 'UTC'): number {
  const c = new Cron(schedule, { paused: true, timezone });
  const runs = c.nextRuns(24).map((d) => d.getTime());
  c.stop();
  let gap = Infinity;
  for (let i = 1; i < runs.length; i++) gap = Math.min(gap, runs[i] - runs[i - 1]);
  return gap / 60_000;
}

const userOfBot = (botId: string) => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined)?.user_id ?? null;

/** Can this Bot get another active routine (with this schedule)? Returns a message for the Bot if not. */
export function checkRoutineCreate(botId: string, schedule: string | null, opts: { timezone?: string; excludeRoutineId?: string } = {}): string | null {
  const userId = userOfBot(botId);
  if (!userId) return 'Unknown Bot.';
  const ex = opts.excludeRoutineId ?? '';
  const L = routineLimits;
  if (L.maxPerBot) {
    const n = (db.prepare('SELECT COUNT(*) n FROM routines WHERE bot_id=? AND (enabled=1 OR activation_target=1) AND id<>?').get(botId, ex) as { n: number }).n;
    if (n >= L.maxPerBot) return `This Bot already has ${n} active routines (the limit is ${L.maxPerBot}). Pause or delete one first, or combine them into one routine.`;
  }
  if (L.maxPerUser) {
    const n = (db.prepare('SELECT COUNT(*) n FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND (r.enabled=1 OR r.activation_target=1) AND r.id<>?').get(userId, ex) as { n: number }).n;
    if (n >= L.maxPerUser) return `This account already has ${n} active routines (the limit is ${L.maxPerUser}). Pause or delete one first.`;
  }
  if (schedule && !schedule.startsWith('event:') && !isLimitScheduleFor(botId, schedule)) {
    try { validateRoutineSchedule(schedule, opts.timezone || 'UTC'); } catch (e) { return `Invalid schedule: ${(e as Error).message}`; }
  }
  if (schedule && !schedule.startsWith('event:') && L.minIntervalMin && !isLimitScheduleFor(botId, schedule)) {
    let gap: number;
    try { gap = minGapMinutes(schedule, opts.timezone || 'UTC'); } catch (e: any) { return `Invalid schedule: ${e?.message ?? e}`; }
    if (gap < L.minIntervalMin) {
      return `Routines can run at most every ${L.minIntervalMin} minutes, and this schedule runs every ${Math.max(1, Math.round(gap))}. Pick a slower schedule, or for things that need a quick reaction (a new email, a Slack message…) create an event routine instead: it runs only when the event happens.`;
    }
  }
  return null;
}

// ---------- at run time ----------

export type RunKind = 'schedule' | 'event' | 'manual';
export type RunCheck = { ok: true } | { ok: false; reason: string };

/** Routines whose previous run is still queued or running (cleared when that turn finishes). */
const inflight = new Map<string, number>();
const INFLIGHT_MAX_MS = 30 * 60_000;

function lastUserActivity(userId: string): number {
  const msg = db.prepare(`SELECT MAX(r.created_at) t FROM rows r JOIN bots b ON b.id=r.bot_id
    WHERE b.user_id=? AND r.kind='message' AND json_extract(r.body,'$.role')='user'`).get(userId) as { t: number | null };
  const created = (db.prepare('SELECT created_at FROM users WHERE id=?').get(userId) as { created_at: number } | undefined)?.created_at ?? 0;
  return Math.max(msg?.t ?? 0, created);
}

/** May this routine run now? Records the run when it may. */
export function checkRoutineRun(r: { id: string; bot_id: string; last_run_at: number | null }, kind: RunKind, promisedFollowup = false): RunCheck {
  const userId = userOfBot(r.bot_id);
  if (!userId) return { ok: false, reason: 'its Bot no longer exists' };
  const L = routineLimits;
  const t = now();
  const started = inflight.get(r.id);
  if (started && t - started < INFLIGHT_MAX_MS) return { ok: false, reason: 'its previous run is still going' };
  if (kind === 'schedule' && !promisedFollowup && L.minIntervalMin && r.last_run_at && t - r.last_run_at < L.minIntervalMin * 60_000 - 60_000) {
    return { ok: false, reason: `routines run at most every ${L.minIntervalMin} minutes` };
  }
  if (kind === 'event' && L.eventGapSec && r.last_run_at && t - r.last_run_at < L.eventGapSec * 1000) {
    return { ok: false, reason: `events are retained until ${L.eventGapSec} seconds after the last run` };
  }
  if (kind !== 'manual' && L.pauseIfIdleDays && t - lastUserActivity(userId) > L.pauseIfIdleDays * DAY) {
    return { ok: false, reason: `paused: no message from you in ${L.pauseIfIdleDays} days (send any message to resume)` };
  }
  if (L.maxRunsPerDay) {
    const n = (db.prepare('SELECT COUNT(*) n FROM routine_runs WHERE user_id=? AND at>?').get(userId, t - DAY) as { n: number }).n;
    if (n >= L.maxRunsPerDay) return { ok: false, reason: `this account reached its limit of ${L.maxRunsPerDay} routine runs in 24 hours` };
  }
  db.prepare('INSERT INTO routine_runs(user_id,routine_id,kind,at) VALUES (?,?,?,?)').run(userId, r.id, kind, t);
  if (Math.random() < 0.02) db.prepare('DELETE FROM routine_runs WHERE at<?').run(t - 2 * DAY);
  return { ok: true };
}

/** After queuing a routine's turn: it counts as running until that turn (and anything ahead of it) finishes. */
export function trackRun(routineId: string, botId: string) {
  inflight.set(routineId, now());
  // Lazy: the agent loop imports modules that import this one.
  void import('./agent/loop.js').then(({ runInBotQueue }) => runInBotQueue(botId, async () => { inflight.delete(routineId); })).catch(() => inflight.delete(routineId));
}

const told = new Set<string>();

/** Tell the user (in the Bot's chat) why a run was skipped, at most once per routine and reason per day. */
export function noteSkipped(r: { id: string; bot_id: string; name: string }, reason: string) {
  console.log(`[routines] skipped "${r.name}" (${r.id}): ${reason}`);
  const key = `${r.id}:${reason}:${Math.floor(now() / DAY)}`;
  if (told.has(key)) return;
  told.add(key);
  if (told.size > 5000) told.clear();
  appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Routine "${r.name}" skipped: ${reason}.`, ref: r.id });
}

// ---------- S8 (flag routine_recovery): busy waits, owner notices, failure streaks, self cap ----------
// owner_notices is additive and scoped per account (user_id). Rows are written in log and on; only on posts.
db.exec(`CREATE TABLE IF NOT EXISTS owner_notices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  cause TEXT NOT NULL,
  run_id TEXT,
  row_seq INTEGER,
  created_at INTEGER NOT NULL,
  cleared_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS owner_notice_open ON owner_notices(bot_id, cause) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS owner_notice_user ON owner_notices(user_id, created_at);`);

/** MPR-09.1 / B6.2: a busy Bot is rechecked this often (on the next due tick), for at most an hour. */
export const BUSY_RECHECK_MS = 30_000;
export const BUSY_MAX_MS = 3600_000;

/** B6.2: start the held run, wait again, or skip it after an hour of waiting. */
export function busyDecision(holdSince: number, time: number, occupied: boolean): 'admit' | 'wait' | 'skip' {
  if (!occupied) return 'admit';
  return time - holdSince >= BUSY_MAX_MS ? 'skip' : 'wait';
}

/** Display name of the plan behind a plan provider ('claude', 'claude-cli', 'codex', ...). */
export function planName(provider: string | null | undefined): string {
  const p = String(provider ?? '').replace(/-cli$/, '').toLowerCase();
  return p === 'codex' || p === 'openai' ? 'ChatGPT' : 'Claude';
}

/** MPR-09.2: owner-fixable causes and the cause clause of B6.4. */
export const OWNER_NOTICE_CAUSES = ['signed_out', 'key_rejected', 'credits', 'setup'] as const;
export type OwnerNoticeCause = typeof OWNER_NOTICE_CAUSES[number];
export const isOwnerNoticeCause = (cause: unknown): cause is OwnerNoticeCause => OWNER_NOTICE_CAUSES.includes(cause as OwnerNoticeCause);

export function ownerCauseClause(cause: OwnerNoticeCause, provider?: string | null): string {
  if (cause === 'signed_out') return `your ${planName(provider)} plan is signed out`;
  if (cause === 'key_rejected') return 'your API key was rejected';
  if (cause === 'credits') return 'your API credits ran out';
  return "its model isn't set up";
}

/** B6.4, exact copy. */
export function ownerNoticeText(botName: string, cause: OwnerNoticeCause, provider?: string | null): string {
  return `${botName}'s routines can't run: ${ownerCauseClause(cause, provider)}. Sign in again in Settings, Models. Routines start again by themselves once one run works.`;
}

/**
 * MPR-09.2: one notice per Bot and cause until a run of that Bot succeeds. Log records the row without posting;
 * a later on-mode failure posts once for a row that was only logged. Returns true when a notice was posted.
 */
export function sendOwnerNotice(input: { userId: string; botId: string; cause: OwnerNoticeCause; runId: string; provider?: string | null; post: boolean; time?: number }): boolean {
  const time = input.time ?? now();
  return db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO owner_notices(id,user_id,bot_id,cause,run_id,created_at) VALUES (?,?,?,?,?,?)')
      .run(`on_${input.botId}_${input.cause}_${time}_${Math.random().toString(36).slice(2, 8)}`, input.userId, input.botId, input.cause, input.runId, time);
    const open = db.prepare('SELECT id,row_seq FROM owner_notices WHERE bot_id=? AND cause=? AND cleared_at IS NULL AND user_id=?')
      .get(input.botId, input.cause, input.userId) as { id: string; row_seq: number | null } | undefined;
    if (!input.post || !open || open.row_seq !== null) return false;
    const bot = db.prepare('SELECT name FROM bots WHERE id=? AND user_id=?').get(input.botId, input.userId) as { name: string } | undefined;
    if (!bot) return false;
    const row = appendRow(input.botId, 'notice', { type: 'notice', tone: 'warn', audience: 'user', text: ownerNoticeText(bot.name, input.cause, input.provider) });
    db.prepare('UPDATE owner_notices SET row_seq=? WHERE id=?').run(row.seq, open.id);
    return true;
  })();
}

/** A run of this Bot succeeded: its owner notices are closed, so the next owner-fixable failure tells the owner again. */
export function clearOwnerNotices(userId: string, botId: string, time = now()): number {
  return db.prepare('UPDATE owner_notices SET cleared_at=? WHERE user_id=? AND bot_id=? AND cleared_at IS NULL').run(time, userId, botId).changes;
}

/** MPR-09.3 / B6.6: this many failures in a row with the same signature pause the routine. */
export const PAUSE_AFTER_FAILURES = 5;

/** B6.6, exact copy. */
export const pausedText = (reason: string) => `Paused after ${PAUSE_AFTER_FAILURES} failures in a row: ${reason}. Turn it back on when it's fixed.`;

/**
 * Length of the newest run of same-signature failures, newest first. `latest` is the failure being recorded now (its
 * row may not be terminal yet). Any other terminal result, or a different or missing signature, ends the streak.
 */
export function failureStreak(rows: readonly { status: string; failure_signature: string | null }[], latest: string): number {
  let count = 1;
  for (const r of rows) {
    if (count >= PAUSE_AFTER_FAILURES) break;
    if ((r.status === 'failed' || r.status === 'unknown') && r.failure_signature === latest) count++;
    else break;
  }
  return count;
}

/** The previous terminal runs of a routine, newest first, excluding one run. */
export function recentRunResults(routineId: string, exceptRunId: string, limit = PAUSE_AFTER_FAILURES) {
  return db.prepare(`SELECT status,failure_signature FROM routine_executions WHERE routine_id=? AND id<>? AND kind<>'missed'
    AND status IN ('completed','failed','unknown','cancelled') ORDER BY COALESCE(finished_at,created_at) DESC, rowid DESC LIMIT ?`)
    .all(routineId, exceptRunId, limit) as { status: string; failure_signature: string | null }[];
}

/** MPR-35.1: median of a list (mean of the two middle values for an even count). */
export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b), mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** MPR-35.1: per-run cap, 3 times the median of the last 3 or more priced runs; null when there is no baseline yet. */
export function selfCapLimit(previous: readonly number[]): number | null {
  const priced = previous.filter(v => Number.isFinite(v) && v > 0);
  return priced.length >= 3 ? 3 * median(priced) : null;
}

// ---------- PAR-06 / B6.7: limit-reset schedules (flag limit_schedules, ships off) ----------
const LIMIT_SCHEDULE = /^limit:(claude|codex):(once|every)$/;
/** limit:<provider>:once or limit:<provider>:every. */
export function parseLimitSchedule(schedule: string | null | undefined): { provider: 'claude' | 'codex'; repeat: 'once' | 'every' } | null {
  const m = LIMIT_SCHEDULE.exec(String(schedule ?? '').trim());
  return m ? { provider: m[1] as 'claude' | 'codex', repeat: m[2] as 'once' | 'every' } : null;
}
/** A limit schedule is accepted only while limit_schedules is on for the Bot's account; off keeps main's "Invalid schedule". */
export function isLimitScheduleFor(botId: string, schedule: string | null | undefined): boolean {
  if (!parseLimitSchedule(schedule)) return false;
  const userId = userOfBot(botId);
  return !!userId && flagMode('limit_schedules', userId) === 'on';
}
