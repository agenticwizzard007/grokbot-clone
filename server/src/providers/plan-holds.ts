/**
 * Plan limit holds (PRD MPR-03.3, MPR-03.11, MPR-03.12). One row per (account, plan provider, account_ref, window)
 * says a subscription plan is out of room and when it resets. Every Bot of the account on that plan shares it.
 *
 * Reset times come from structured fields only: the CLI bridge's RunnerError fields (window, resetsAt, read on
 * the user's computer from Claude's rate_limit_event and Codex account/rateLimits windows), structured limit
 * objects on the error, and the stored plan usage reading. Message text is a last resort: such a hold is
 * marked reset_approx=1 with source 'cli_error_text'. Every limit event without a structured reset also writes
 * a 'parse_failed' gate observation, which is the parsing success measure for MPR-03.12.
 *
 * Flag plan_limit_hold: off writes nothing and reads nothing. log records holds and observations and changes no
 * behavior. on records the same; the gate that acts on a hold (MPR-03.4) belongs to a later slice.
 * planHoldFor() is the only reader. No timer: rechecks ride tickProactive.
 */
import { addColumn, db, now as clock } from '../db.js';
import { assertTenant, isTenant, tenantId } from '../deployment.js';
import { flagMode, observe } from '../lib/flags.js';
import { classifyFailure, parseCliReset } from '../lib/failure-cause.js';
import { limitEpoch, structuredLimitReset } from '../../../companion/limit-reset.mjs';
import { usageObservation, type CliUsageObservation, type CliUsageWindow } from '../cli/usage-history.js';
import { invalidatePlanModelCatalog } from '../cli/catalog.js';
import { cliRuntime, type CliProvider } from '../cli/store.js';

export type HoldWindow = 'five_hour' | 'weekly' | 'unknown' | `model:${string}`;
export type HoldSource = 'cli_error' | 'cli_error_text' | 'plan_usage';
export interface PlanHold {
  userId: string;
  provider: CliProvider;
  accountRef: string;
  window: HoldWindow;
  /** UTC ms, or null when no reset is known. */
  resetsAt: number | null;
  resetApprox: boolean;
  observedAt: number;
  /** Start of this uninterrupted hold, so re-observing it does not retire its notices. */
  startedAt?: number | null;
  source: HoldSource;
  nextCheckAt: number | null;
}

/** MPR-03.11: a hold without a known reset is rechecked this often. */
export const PLAN_HOLD_RECHECK_MS = 15 * 60_000;
export const DEFAULT_ACCOUNT_REF = 'default';
const FLAG = 'plan_limit_hold' as const;
const RECHECK_BATCH = 200;

db.exec(`CREATE TABLE IF NOT EXISTS plan_limit_holds (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  account_ref TEXT NOT NULL DEFAULT 'default',
  window TEXT NOT NULL,
  resets_at INTEGER,
  reset_approx INTEGER NOT NULL DEFAULT 0,
  observed_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  cleared_at INTEGER,
  next_check_at INTEGER,
  PRIMARY KEY (user_id, provider, account_ref, window));
CREATE INDEX IF NOT EXISTS plan_limit_holds_due ON plan_limit_holds(cleared_at, next_check_at);`);

addColumn('plan_limit_holds', 'started_at', 'INTEGER');

interface HoldRow {
  user_id: string; provider: string; account_ref: string; window: string; resets_at: number | null; reset_approx: number;
  started_at: number | null; observed_at: number; source: string; cleared_at: number | null; next_check_at: number | null;
}
const toHold = (r: HoldRow): PlanHold => ({
  userId: r.user_id, provider: r.provider as CliProvider, accountRef: r.account_ref, window: r.window as HoldWindow,
  resetsAt: r.resets_at, resetApprox: r.reset_approx === 1, observedAt: r.observed_at, startedAt: r.started_at, source: r.source as HoldSource, nextCheckAt: r.next_check_at,
});

/** 'claude' or 'codex' for a plan CLI provider name ('claude-cli', 'codex'), else null. API providers never hold. */
export function planProvider(provider: unknown): CliProvider | null {
  if (typeof provider !== 'string') return null;
  const name = provider.replace(/-cli$/, '');
  return name === 'claude' || name === 'codex' ? name : null;
}

/** The hold window for a classifier window ('5h', 'weekly', 'daily', 'unknown'). */
export function holdWindow(window: unknown): HoldWindow {
  return window === '5h' ? 'five_hour' : window === 'weekly' ? 'weekly' : 'unknown';
}

/** The hold window a stored plan usage window describes: session, weekly, or a model scoped weekly window. */
export function storedWindowKey(w: Pick<CliUsageWindow, 'label' | 'kind'>): HoldWindow {
  const scope = w.label.split(' · ').slice(1).join(' ').trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
  if (w.kind === 'session') return 'five_hour';
  if (w.kind === 'weekly') return scope ? `model:${scope}` : 'weekly';
  return 'unknown';
}

const tenantScoped = (userId: string) => !isTenant || userId === tenantId;
const modeFor = (userId: string) => flagMode(FLAG, userId);

/** The stored plan usage reading for this account's current runner. Never throws. */
function storedReading(userId: string, provider: CliProvider): CliUsageObservation | null {
  try { return usageObservation(userId, cliRuntime(userId), provider); } catch { return null; }
}

/**
 * The reset of a full stored window that matches the hold. A window counts when it is at or over 100 percent and its
 * reset is still ahead. For an unknown hold window the latest such reset wins, with that window's key.
 */
function storedReset(reading: CliUsageObservation | null, window: HoldWindow, time: number): { resetsAt: number; window: HoldWindow } | null {
  if (!reading) return null;
  let best: { resetsAt: number; window: HoldWindow } | null = null;
  for (const w of reading.windows) {
    if (typeof w.resetsAt !== 'number' || !(w.resetsAt > time) || !(w.usedPercent >= 100)) continue;
    const key = storedWindowKey(w);
    const matches = window === 'unknown' || key === window || (window === 'weekly' && key.startsWith('model:'));
    if (matches && (!best || w.resetsAt > best.resetsAt)) best = { resetsAt: w.resetsAt, window: window === 'unknown' ? key : window };
  }
  return best;
}

/** A reading taken after `after` shows room in the hold's window: every matching window is under 100 percent. */
function readingShowsRoom(reading: CliUsageObservation | null, window: HoldWindow, after: number): boolean {
  if (!reading || !(reading.checkedAt >= after)) return false;
  const relevant = reading.windows.filter(w => {
    if (window === 'unknown') return true;
    const key = storedWindowKey(w);
    return key === window || (window === 'weekly' && key.startsWith('model:'));
  });
  return relevant.length > 0 && relevant.every(w => w.usedPercent < 100);
}

/** Structured reset fields on the error: the bridge's own fields first, then structured limit objects. Never text. */
function structuredReset(error: any, time: number): { resetsAt?: number; approx?: boolean; window?: string } {
  try {
    const own = limitEpoch(error?.resetsAt);
    if (own !== undefined) return { resetsAt: own, approx: error?.resetApprox === true, window: error?.window };
    for (const value of [error, error?.error, error?.cause]) {
      if (!value || typeof value !== 'object') continue;
      const found = structuredLimitReset(value, { now: time });
      if (found.resetsAt !== undefined) return { resetsAt: found.resetsAt, approx: found.approx === true, window: found.window };
    }
    return { window: typeof error?.window === 'string' ? error.window : undefined };
  } catch { return {}; }
}

function errorText(error: any): string {
  try { return [error?.message, error?.error?.message, typeof error === 'string' ? error : undefined].filter(v => typeof v === 'string').join('\n'); } catch { return ''; }
}

export interface PlanLimitInput {
  userId: string;
  /** The provider the failed call ran on ('claude-cli', 'codex-cli', 'claude', ...). API providers are ignored. */
  provider: string;
  error: unknown;
  botId?: string | null;
  jobId?: string | null;
  accountRef?: string;
  now?: number;
}

/**
 * Records a plan limit from a failed plan call. usage_limit always holds; rate_limit holds only with a structured
 * reset (a short request rate without one is not a plan window). Returns the hold, or null when nothing was
 * recorded. Never throws into the failure path.
 */
export function recordPlanLimit(input: PlanLimitInput): PlanHold | null {
  try {
    const provider = planProvider(input.provider);
    if (!provider || modeFor(input.userId) === 'off') return null;
    assertTenant(input.userId);
    const time = input.now ?? clock();
    const failure = classifyFailure(input.error, { provider, billing: 'plan', now: time });
    if (failure.cause !== 'usage_limit' && failure.cause !== 'rate_limit') return null;
    const structured = structuredReset(input.error, time);
    if (failure.cause === 'rate_limit' && structured.resetsAt === undefined) return null;

    let window = holdWindow(structured.window ?? failure.window);
    let resetsAt: number | null = null, approx = false, source: HoldSource = 'cli_error';
    if (structured.resetsAt !== undefined && structured.resetsAt > time) {
      resetsAt = structured.resetsAt; approx = structured.approx === true;
    } else {
      // The stored usage reading is today's profile's (the default account). S22: another plan account's hold never borrows it.
      const accountRef = input.accountRef ?? DEFAULT_ACCOUNT_REF;
      const stored = accountRef === DEFAULT_ACCOUNT_REF ? storedReset(storedReading(input.userId, provider), window, time) : null;
      if (stored) { resetsAt = stored.resetsAt; window = stored.window; source = 'plan_usage'; }
      else {
        // Last resort. Text parsing scored poorly on real CLI output, so the reset is approximate.
        const text = parseCliReset(errorText(input.error), { provider, now: time });
        if (text.resetsAt !== undefined && text.resetsAt > time) { resetsAt = text.resetsAt; approx = true; source = 'cli_error_text'; if (window === 'unknown') window = holdWindow(text.window); }
      }
    }
    const structuredFound = resetsAt !== null && source !== 'cli_error_text';
    const hold = writeHold({ userId: input.userId, provider, accountRef: input.accountRef ?? DEFAULT_ACCOUNT_REF, window, resetsAt, resetApprox: approx, source, time });
    const detail = { provider, accountRef: hold.accountRef, cause: failure.cause, source: hold.source, resetsAt: hold.resetsAt, resetApprox: hold.resetApprox, nextCheckAt: hold.nextCheckAt };
    if (!structuredFound) observe({ flag: FLAG, kind: hold.window, decision: 'parse_failed', userId: input.userId, botId: input.botId, jobId: input.jobId, detail: { ...detail, fallback: source === 'cli_error_text' ? 'text' : 'none' } });
    observe({ flag: FLAG, kind: hold.window, decision: 'hold', userId: input.userId, botId: input.botId, jobId: input.jobId, detail });
    return hold;
  } catch (e) {
    console.warn('[plan-holds] limit not recorded:', (e as Error)?.message ?? String(e));
    return null;
  }
}

/** Upsert one hold. A new event without a reset keeps a still active hold's known future reset. */
function writeHold(h: { userId: string; provider: CliProvider; accountRef: string; window: HoldWindow; resetsAt: number | null; resetApprox: boolean; source: HoldSource; time: number }): PlanHold {
  return db.transaction(() => {
    const prior = db.prepare('SELECT * FROM plan_limit_holds WHERE user_id=? AND provider=? AND account_ref=? AND window=?')
      .get(h.userId, h.provider, h.accountRef, h.window) as HoldRow | undefined;
    let { resetsAt, resetApprox, source } = h;
    if (resetsAt === null && prior && prior.cleared_at === null && prior.resets_at !== null && prior.resets_at > h.time) {
      resetsAt = prior.resets_at; resetApprox = prior.reset_approx === 1; source = prior.source as HoldSource;
    }
    const startedAt = prior && prior.cleared_at === null && (prior.resets_at === null || prior.resets_at > h.time)
      ? prior.started_at : h.time;
    const nextCheckAt = resetsAt ?? h.time + PLAN_HOLD_RECHECK_MS;
    db.prepare(`INSERT INTO plan_limit_holds(user_id,provider,account_ref,window,resets_at,reset_approx,observed_at,source,cleared_at,next_check_at,started_at)
      VALUES (?,?,?,?,?,?,?,?,NULL,?,?)
      ON CONFLICT(user_id,provider,account_ref,window) DO UPDATE SET resets_at=excluded.resets_at,reset_approx=excluded.reset_approx,
        observed_at=excluded.observed_at,source=excluded.source,cleared_at=NULL,next_check_at=excluded.next_check_at,started_at=excluded.started_at`)
      .run(h.userId, h.provider, h.accountRef, h.window, resetsAt, resetApprox ? 1 : 0, h.time, source, nextCheckAt, startedAt);
    return { userId: h.userId, provider: h.provider, accountRef: h.accountRef, window: h.window, resetsAt, resetApprox, observedAt: h.time, startedAt, source, nextCheckAt };
  })();
}

/**
 * A successful plan call on this provider: every active hold for it is cleared. Returns how many were cleared.
 * Off mode reads and writes nothing. Never throws into the success path.
 */
export function clearPlanHold(userId: string, provider: string, o: { botId?: string | null; jobId?: string | null; accountRef?: string; now?: number; reason?: string } = {}): number {
  try {
    const plan = planProvider(provider);
    if (!plan || modeFor(userId) === 'off') return 0;
    assertTenant(userId);
    const time = o.now ?? clock();
    const accountRef = o.accountRef ?? DEFAULT_ACCOUNT_REF;
    const cleared = db.transaction(() => {
      const rows = db.prepare('SELECT * FROM plan_limit_holds WHERE user_id=? AND provider=? AND account_ref=? AND cleared_at IS NULL').all(userId, plan, accountRef) as HoldRow[];
      if (rows.length) db.prepare('UPDATE plan_limit_holds SET cleared_at=?,next_check_at=NULL WHERE user_id=? AND provider=? AND account_ref=? AND cleared_at IS NULL').run(time, userId, plan, accountRef);
      return rows;
    })();
    for (const row of cleared) observe({ flag: FLAG, kind: row.window, decision: 'clear', userId, botId: o.botId, jobId: o.jobId,
      detail: { provider: plan, accountRef, reason: o.reason ?? 'success', resetsAt: row.resets_at, heldMs: time - row.observed_at } });
    if (cleared.length) invalidatePlanModelCatalog(userId, plan);
    return cleared.length;
  } catch (e) {
    console.warn('[plan-holds] hold not cleared:', (e as Error)?.message ?? String(e));
    return 0;
  }
}

/**
 * The only reader: the account's active hold on this plan provider, or null. With several windows held, the one that
 * holds longest (latest known reset, then an unknown reset) is returned. Off mode always returns null.
 */
export function planHoldFor(userId: string, provider: string, accountRef = DEFAULT_ACCOUNT_REF, time?: number, window?: string): PlanHold | null {
  const plan = planProvider(provider);
  if (!plan || modeFor(userId) === 'off') return null;
  assertTenant(userId);
  // Acting callers pass their clock: an expired window must not hide another window that still blocks work.
  // Without a clock this remains the stored observation reader, including in log mode.
  const row = db.prepare(`SELECT * FROM plan_limit_holds WHERE user_id=? AND provider=? AND account_ref=? AND cleared_at IS NULL
    AND (? IS NULL OR resets_at IS NULL OR resets_at>?)
    AND (? IS NULL OR window=?)
    ORDER BY resets_at IS NULL, resets_at DESC, observed_at DESC LIMIT 1`).get(userId, plan, accountRef, time ?? null, time ?? null, window ?? null, window ?? null) as HoldRow | undefined;
  return row ? toHold(row) : null;
}

export interface RecheckOptions {
  /** A status read for the plan. Defaults to the stored plan usage reading. */
  statusRead?: (userId: string, provider: CliProvider) => CliUsageObservation | null;
}

/**
 * Called from tickProactive. Due holds (next_check_at reached) are cleared when their reset has passed (or is unknown)
 * and a status read taken after it shows room. Otherwise an unknown reset is learned from the stored reading when
 * it carries one, or the hold is rechecked in 15 minutes. Returns how many holds were cleared. Never throws.
 */
export function recheckPlanHolds(time = clock(), options: RecheckOptions = {}): number {
  if (!db.open) return 0;
  const read = options.statusRead ?? storedReading;
  let cleared = 0;
  const due = db.prepare('SELECT * FROM plan_limit_holds WHERE cleared_at IS NULL AND next_check_at IS NOT NULL AND next_check_at<=? ORDER BY next_check_at LIMIT ?')
    .all(time, RECHECK_BATCH) as HoldRow[];
  for (const row of due) {
    try {
      if (!tenantScoped(row.user_id) || modeFor(row.user_id) === 'off') continue;
      const provider = planProvider(row.provider);
      if (!provider) continue;
      const window = row.window as HoldWindow;
      // S22: only the default account's hold is read against the stored usage reading (today's profile).
      const reading = row.account_ref === DEFAULT_ACCOUNT_REF ? read(row.user_id, provider) : null;
      const resetPassed = row.resets_at === null || row.resets_at <= time;
      // S22: another plan account has no stored reading to show room; its hold ends at its reset, or (no reset known)
      // after one recheck interval, so its next run tries again and records a new hold if the plan is still out of room.
      if (row.account_ref !== DEFAULT_ACCOUNT_REF && (row.resets_at === null ? time - row.observed_at >= PLAN_HOLD_RECHECK_MS : row.resets_at <= time)) {
        cleared += clearOne(row, time);
        continue;
      }
      if (resetPassed && readingShowsRoom(reading, window, Math.max(row.observed_at, row.resets_at ?? 0))) {
        cleared += clearOne(row, time);
        continue;
      }
      const learned = row.resets_at === null ? storedReset(reading, window, time) : null;
      if (learned && learned.window === window) {
        db.prepare("UPDATE plan_limit_holds SET resets_at=?,reset_approx=0,source='plan_usage',next_check_at=? WHERE user_id=? AND provider=? AND account_ref=? AND window=? AND cleared_at IS NULL")
          .run(learned.resetsAt, learned.resetsAt, row.user_id, row.provider, row.account_ref, row.window);
      } else {
        db.prepare('UPDATE plan_limit_holds SET next_check_at=? WHERE user_id=? AND provider=? AND account_ref=? AND window=? AND cleared_at IS NULL')
          .run(time + PLAN_HOLD_RECHECK_MS, row.user_id, row.provider, row.account_ref, row.window);
      }
      // Only an acting gate asks the plan for a fresh reading (a control request, never a model turn).
      if (modeFor(row.user_id) === 'on' && !options.statusRead) void import('../cli/catalog.js').then(m => m.refreshCliUsage(row.user_id, () => {})).catch(() => {});
    } catch (e) {
      console.warn('[plan-holds] recheck failed:', (e as Error)?.message ?? String(e));
    }
  }
  return cleared;
}

function clearOne(row: HoldRow, time: number): number {
  const changed = db.prepare('UPDATE plan_limit_holds SET cleared_at=?,next_check_at=NULL WHERE user_id=? AND provider=? AND account_ref=? AND window=? AND cleared_at IS NULL')
    .run(time, row.user_id, row.provider, row.account_ref, row.window).changes;
  if (changed) invalidatePlanModelCatalog(row.user_id, row.provider as CliProvider);
  if (changed) observe({ flag: FLAG, kind: row.window, decision: 'clear', userId: row.user_id,
    detail: { provider: row.provider, accountRef: row.account_ref, reason: 'status_read', resetsAt: row.resets_at, heldMs: time - row.observed_at } });
  return changed;
}
