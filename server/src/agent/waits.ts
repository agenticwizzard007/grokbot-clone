/**
 * Bot waits: a Bot asks to be woken when something becomes true (a time passes, a plan limit resets).
 * Rows live in bot_waits; scanWaits() runs on the one tickProactive pass (no timer of its own).
 *
 * A fire accepts one agent job ({ type: 'wait', waitId }) inside the same transaction that moves the row from
 * 'waiting' to 'fired' and stores fired_job_id (UNIQUE). The guard on status='waiting' makes a fire happen once
 * across concurrent scans, processes and restarts, so a wait can never start its work, or any tool call, twice
 * (MPR-06.2). Nothing here dispatches a tool.
 *
 * Flag bot_waits: off (the default) creates nothing and scanWaits returns at once. log moves rows as it would and
 * writes a gate observation, but accepts no job. on accepts the job.
 *
 * Kinds are a registry: this slice has time and limit_reset; later slices register url_contains, url_missing,
 * computer_job_done and bot_idle with registerWaitKind().
 */
import { db, now as clock } from '../db.js';
import { assertTenant, isTenant, tenantId } from '../deployment.js';
import { newId } from '../lib/ids.js';
import { flagMode, observe } from '../lib/flags.js';
import { acceptJob } from './jobs.js';
import { planHoldFor, planProvider, PLAN_HOLD_RECHECK_MS } from '../providers/plan-holds.js';

db.exec(`CREATE TABLE IF NOT EXISTS bot_waits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  spec TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  origin_job_id TEXT,
  routine_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('waiting','fired','expired','cancelled')),
  next_check_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  errors INTEGER NOT NULL DEFAULT 0,
  fired_job_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  decided_at INTEGER);
CREATE INDEX IF NOT EXISTS bot_waits_due ON bot_waits(status, next_check_at);
CREATE INDEX IF NOT EXISTS bot_waits_owner ON bot_waits(user_id, bot_id, status);`);

export type WaitStatus = 'waiting' | 'fired' | 'expired' | 'cancelled';
export interface WaitContext { userId: string; botId: string; now: number }
/** fire: start the Bot's job now. Otherwise check again at nextCheckAt (UTC ms). */
export type WaitCheck = { fire: true } | { fire: false; nextCheckAt: number };
/**
 * What a fired wait's job runs (agent/loop.ts reads it for a { type: 'wait' } job). prompt is the request text.
 * sendHeld: prompt is the person's own held message (it goes to the model as their message, with its attachments);
 * otherwise it goes in as a system notice. notice: an event row written before the turn starts.
 */
export interface WaitFire {
  prompt: string;
  sendHeld?: boolean;
  notice?: string;
  attachments?: string[];
  images?: string[];
  channel?: 'imessage' | 'sms' | 'whatsapp';
}
export interface WaitKind<Spec = unknown> {
  /** Validates and normalizes a spec. Throws a plain Error for a bad one. */
  parse(spec: unknown, ctx: WaitContext): Spec;
  /** When the first check is due. */
  firstCheckAt(spec: Spec, ctx: WaitContext): number;
  /** Whether the wait is satisfied now. May be async (later kinds read URLs or jobs). */
  check(spec: Spec, ctx: WaitContext): WaitCheck | Promise<WaitCheck>;
  /** What the fired job runs. null (or no hook) runs nothing. */
  onFire?(wait: BotWait): WaitFire | null | Promise<WaitFire | null>;
}

const kinds = new Map<string, WaitKind<any>>();
/** Adds a wait kind. Later slices call this; a kind name is registered once. */
export function registerWaitKind<Spec>(name: string, kind: WaitKind<Spec>): void {
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw new Error(`Invalid wait kind: ${name}`);
  if (kinds.has(name)) throw new Error(`Wait kind already registered: ${name}`);
  kinds.set(name, kind);
}
export const waitKinds = () => [...kinds.keys()];
/** Adds the onFire hook to a registered kind that has none (a kind registered here, run by a later slice). */
export function setWaitFire(name: string, onFire: NonNullable<WaitKind['onFire']>): void {
  const kind = kinds.get(name);
  if (!kind) throw new Error(`Unknown wait kind: ${name}`);
  if (kind.onFire) throw new Error(`Wait kind already has a fire hook: ${name}`);
  kind.onFire = onFire;
}

/** The fired wait's work, for agent/loop.ts. null when the wait is not this account's, not fired, or its kind runs nothing. */
export async function waitFire(userId: string, waitId: string): Promise<{ wait: BotWait; fire: WaitFire } | null> {
  const wait = getWait(userId, waitId);
  if (!wait || wait.status !== 'fired') return null;
  const fire = await kinds.get(wait.kind)?.onFire?.(wait);
  return fire && typeof fire.prompt === 'string' ? { wait, fire } : null;
}

/** Starts an accepted wait job in this process (agent/loop.ts sets it). A restart picks queued jobs up through recoverJobs. */
let startJob: ((jobId: string, userId: string, botId: string) => void) | undefined;
export function configureWaitRuntime(start: (jobId: string, userId: string, botId: string) => void): void { startJob = start; }

export const WAIT_DEFAULT_TTL_MS = 7 * 24 * 3600_000;
export const WAIT_MAX_TTL_MS = 30 * 24 * 3600_000;
const SCAN_BATCH = 200;
const REASON_MAX = 500;
const SPEC_MAX_BYTES = 8 * 1024;
const MAX_WAITING_PER_BOT = 50;

const finiteTime = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${what} must be a time in milliseconds.`);
  return Math.round(value);
};

registerWaitKind<{ at: number }>('time', {
  parse(spec: any) { return { at: finiteTime(spec?.at, 'A time wait'), }; },
  firstCheckAt: spec => spec.at,
  check: (spec, ctx) => ctx.now >= spec.at ? { fire: true } : { fire: false, nextCheckAt: spec.at },
});

/**
 * Fires at the first tick after the provider's plan hold resets (or once no hold is active).
 * attempt 2 is the one re-arm after a reset that was still limited (B5.6). held: the person's message sent during the
 * hold (B5.5), otherwise the request "Continue when it resets" carries on. Its onFire lives in agent/limit-notice.ts.
 */
export type LimitResetSpec = { provider: 'claude' | 'codex'; attempt?: 2; held?: true };
registerWaitKind<LimitResetSpec>('limit_reset', {
  parse(spec: any) {
    const provider = planProvider(spec?.provider);
    if (!provider) throw new Error('A limit reset wait needs a plan provider (claude or codex).');
    return { provider, ...(spec?.attempt === 2 ? { attempt: 2 as const } : {}), ...(spec?.held === true ? { held: true as const } : {}) };
  },
  firstCheckAt: (_spec, ctx) => ctx.now,
  check(spec, ctx) {
    const hold = planHoldFor(ctx.userId, spec.provider);
    if (!hold) return { fire: true };
    if (hold.resetsAt !== null) return hold.resetsAt <= ctx.now ? { fire: true } : { fire: false, nextCheckAt: hold.resetsAt };
    return { fire: false, nextCheckAt: Math.max(ctx.now + 60_000, hold.nextCheckAt ?? ctx.now + PLAN_HOLD_RECHECK_MS) };
  },
});

interface WaitRow {
  id: string; user_id: string; bot_id: string; kind: string; spec: string; reason: string; origin_job_id: string | null; routine_id: string | null;
  status: WaitStatus; next_check_at: number; expires_at: number; errors: number; fired_job_id: string | null; created_at: number; decided_at: number | null;
}
export interface BotWait {
  id: string; userId: string; botId: string; kind: string; spec: unknown; reason: string; originJobId: string | null; routineId: string | null;
  status: WaitStatus; nextCheckAt: number; expiresAt: number; errors: number; firedJobId: string | null; createdAt: number; decidedAt: number | null;
}
const toWait = (r: WaitRow): BotWait => ({
  id: r.id, userId: r.user_id, botId: r.bot_id, kind: r.kind, spec: JSON.parse(r.spec), reason: r.reason, originJobId: r.origin_job_id,
  routineId: r.routine_id, status: r.status, nextCheckAt: r.next_check_at, expiresAt: r.expires_at, errors: r.errors,
  firedJobId: r.fired_job_id, createdAt: r.created_at, decidedAt: r.decided_at,
});

export interface CreateWaitInput {
  userId: string; botId: string; kind: string; spec: unknown; reason?: string;
  originJobId?: string | null; routineId?: string | null; expiresAt?: number; now?: number;
}

/** Server only (tools and routes come later). Throws when bot_waits is off for the account. */
export function createWait(input: CreateWaitInput): BotWait {
  assertTenant(input.userId);
  if (flagMode('bot_waits', input.userId) === 'off') throw new Error('Bot waits are not enabled.');
  const time = input.now ?? clock();
  const kind = kinds.get(input.kind);
  if (!kind) throw new Error(`Unknown wait kind: ${input.kind}`);
  const ctx = { userId: input.userId, botId: input.botId, now: time };
  const spec = kind.parse(input.spec, ctx);
  const specText = JSON.stringify(spec);
  if (Buffer.byteLength(specText) > SPEC_MAX_BYTES) throw new Error('Wait spec is too large.');
  const expiresAt = input.expiresAt === undefined ? time + WAIT_DEFAULT_TTL_MS : finiteTime(input.expiresAt, 'Expiry');
  if (expiresAt <= time || expiresAt > time + WAIT_MAX_TTL_MS) throw new Error('A wait must expire within 30 days.');
  const nextCheckAt = Math.min(Math.max(time, finiteTime(kind.firstCheckAt(spec, ctx), 'First check')), expiresAt);
  const reason = typeof input.reason === 'string' ? input.reason.slice(0, REASON_MAX) : '';
  const id = newId('wait');
  db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(input.botId, input.userId)) throw new Error('Agent not found.');
    const n = (db.prepare("SELECT count(*) n FROM bot_waits WHERE user_id=? AND bot_id=? AND status='waiting'").get(input.userId, input.botId) as { n: number }).n;
    if (n >= MAX_WAITING_PER_BOT) throw new Error('This agent has too many open waits.');
    db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,reason,origin_job_id,routine_id,status,next_check_at,expires_at,errors,created_at)
      VALUES (?,?,?,?,?,?,?,?,'waiting',?,?,0,?)`).run(id, input.userId, input.botId, input.kind, specText, reason, input.originJobId ?? null, input.routineId ?? null, nextCheckAt, expiresAt, time);
  })();
  return getWait(input.userId, id)!;
}

/** Cancels a waiting wait. Returns false when it is not waiting (already fired, expired or cancelled) or not this account's. */
export function cancelWait(userId: string, waitId: string, time = clock()): boolean {
  assertTenant(userId);
  return db.prepare("UPDATE bot_waits SET status='cancelled',decided_at=? WHERE id=? AND user_id=? AND status='waiting'").run(time, waitId, userId).changes === 1;
}

export function getWait(userId: string, waitId: string): BotWait | null {
  assertTenant(userId);
  const row = db.prepare('SELECT * FROM bot_waits WHERE id=? AND user_id=?').get(waitId, userId) as WaitRow | undefined;
  return row ? toWait(row) : null;
}

export function listWaits(userId: string, o: { botId?: string; status?: WaitStatus } = {}): BotWait[] {
  assertTenant(userId);
  const rows = db.prepare(`SELECT * FROM bot_waits WHERE user_id=? AND (? IS NULL OR bot_id=?) AND (? IS NULL OR status=?) ORDER BY created_at DESC LIMIT 200`)
    .all(userId, o.botId ?? null, o.botId ?? null, o.status ?? null, o.status ?? null) as WaitRow[];
  return rows.map(toWait);
}

/** Waits being checked by this process, so an overlapping scan does not run the same check twice. */
const inFlight = new Set<string>();

export interface ScanResult { fired: { waitId: string; jobId: string | null; botId: string }[]; expired: string[] }

/** A server wide off with no account override enabling waits: nothing to scan. */
function waitsOffEverywhere(): boolean {
  if (flagMode('bot_waits') !== 'off') return false;
  try { return !db.prepare("SELECT 1 FROM feature_overrides WHERE flag='bot_waits' AND mode!='off' LIMIT 1").get(); }
  catch { return true; }
}

/** Called from tickProactive. Fires, expires or reschedules due waits. Never throws. */
export async function scanWaits(time = clock()): Promise<ScanResult> {
  const result: ScanResult = { fired: [], expired: [] };
  try {
    if (!db.open || waitsOffEverywhere()) return result;
    const due = db.prepare("SELECT * FROM bot_waits WHERE status='waiting' AND next_check_at<=? ORDER BY next_check_at LIMIT ?").all(time, SCAN_BATCH) as WaitRow[];
    for (const row of due) {
      if (inFlight.has(row.id)) continue;
      inFlight.add(row.id);
      try { await scanOne(row, time, result); }
      catch (e) { console.warn('[waits] scan failed:', row.id, (e as Error)?.message ?? String(e)); }
      finally { inFlight.delete(row.id); }
    }
  } catch (e) {
    console.warn('[waits] scan failed:', (e as Error)?.message ?? String(e));
  }
  return result;
}

async function scanOne(row: WaitRow, time: number, result: ScanResult) {
  if (isTenant && row.user_id !== tenantId) return;
  const mode = flagMode('bot_waits', row.user_id);
  if (mode === 'off') return;
  const kind = kinds.get(row.kind);
  let check: WaitCheck;
  try {
    if (!kind) throw new Error(`Unknown wait kind: ${row.kind}`);
    check = await kind.check(JSON.parse(row.spec), { userId: row.user_id, botId: row.bot_id, now: time });
  } catch (e) {
    return noteError(row, time, e);
  }
  if (check.fire && time < row.expires_at) {
    let fired: string | null | undefined;
    try { fired = fire(row, time, mode === 'on'); }
    catch (e) { return noteError(row, time, e); }
    if (fired === undefined) return;
    const jobId = fired;
    result.fired.push({ waitId: row.id, jobId, botId: row.bot_id });
    observe({ flag: 'bot_waits', kind: row.kind, decision: 'fire', userId: row.user_id, botId: row.bot_id, jobId, detail: { waitId: row.id } });
    if (jobId && startJob) { try { startJob(jobId, row.user_id, row.bot_id); } catch (e) { console.warn('[waits] job not started:', row.id, (e as Error)?.message ?? String(e)); } }
    return;
  }
  if (time >= row.expires_at) {
    if (db.prepare("UPDATE bot_waits SET status='expired',decided_at=? WHERE id=? AND user_id=? AND status='waiting'").run(time, row.id, row.user_id).changes) {
      result.expired.push(row.id);
      observe({ flag: 'bot_waits', kind: row.kind, decision: 'expire', userId: row.user_id, botId: row.bot_id, detail: { waitId: row.id } });
    }
    return;
  }
  const next = check.fire ? row.expires_at : Math.min(Math.max(check.nextCheckAt, time + 1), row.expires_at);
  db.prepare("UPDATE bot_waits SET next_check_at=? WHERE id=? AND user_id=? AND status='waiting'").run(next, row.id, row.user_id);
}

/**
 * The one fire: claim the row (status='waiting' to 'fired'), accept the job and store its id, all in one immediate
 * transaction. Returns the job id (null in log mode), or undefined when another scan already decided the row.
 * A failed acceptJob rolls back the claim, so the wait stays waiting.
 */
function fire(row: WaitRow, time: number, acting: boolean): string | null | undefined {
  return db.transaction((): string | null | undefined => {
    assertTenant(row.user_id);
    const claimed = db.prepare("UPDATE bot_waits SET status='fired',decided_at=? WHERE id=? AND user_id=? AND status='waiting'").run(time, row.id, row.user_id).changes;
    if (!claimed) return undefined;
    if (!acting) return null;
    const bot = db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(row.bot_id, row.user_id);
    if (!bot) throw new Error('Agent not found.');
    const job = acceptJob(row.bot_id, { type: 'wait', waitId: row.id });
    db.prepare('UPDATE bot_waits SET fired_job_id=? WHERE id=? AND user_id=?').run(job.id, row.id, row.user_id);
    return job.id;
  }).immediate();
}

/** A failed check or fire: count it and back off (1, 2, 4 ... up to 15 minutes), never past expiry. */
function noteError(row: WaitRow, time: number, error: unknown) {
  const backoff = Math.min(PLAN_HOLD_RECHECK_MS, 60_000 * 2 ** Math.min(row.errors, 10));
  db.prepare("UPDATE bot_waits SET errors=errors+1,next_check_at=? WHERE id=? AND user_id=? AND status='waiting'").run(Math.min(time + backoff, row.expires_at), row.id, row.user_id);
  console.warn('[waits] check failed:', row.id, (error as Error)?.message ?? String(error));
}
