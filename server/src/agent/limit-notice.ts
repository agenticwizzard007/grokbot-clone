/**
 * Plan limit notices and carrying on after the reset (PRD MPR-03.4, MPR-03.8 to MPR-03.10, B5.1 to B5.6).
 *
 * Flag plan_limit_hold 'on' turns a plan usage limit into the B5.1/B5.2 notice (times in the account zone, B5.3 when
 * the account also has an API key). With bot_waits 'on' as well the notice offers "Continue when it resets" and
 * "Not now", and a message sent during an active hold is saved as a limit_reset wait and sent exactly once: at the
 * first tick after the reset, or at once on "Send anyway". With plan_limit_hold off or log nothing here acts and
 * today's notice is unchanged.
 *
 * Every saved request is a limit_reset wait (agent/waits.ts), so its one send rides the wait's single fire (or the
 * single cancel for "Send anyway"). The wait keeps the original job id; its job reads the request from that job.
 * No timer: waits fire on tickProactive. During an active hold nothing calls a model for a held message, so no paid
 * API call can happen (the backup plan of a later slice is not read).
 */
import { db, now as clock } from '../db.js';
import { env } from '../env.js';
import { isTenant } from '../deployment.js';
import { flagMode } from '../lib/flags.js';
import { planHoldFor, storedWindowKey, type PlanHold } from '../providers/plan-holds.js';
import { getPlanAccount, LEGACY_ACCOUNT_REF, planDisplayName, runHoldRef } from '../providers/plan-accounts.js';
import { hasPrivateKey } from '../providers/private-keys.js';
import { usesPersonalOpenRouter } from '../providers/openrouter.js';
import { agentCli } from '../cli/catalog.js';
import { cliRuntime } from '../cli/store.js';
import { usageObservation } from '../cli/usage-history.js';
import { appendRow, getBotRow, getRow, updateRow } from '../store.js';
import { backupBeforeTurn, backupReady } from '../providers/backup-plan.js';
import { cancelWait, createWait, getWait, listWaits, setWaitFire, type BotWait, type LimitResetSpec } from './waits.js';
import type { LimitNoticeInfo, RowBody } from '../types.js';

export type PlanName = 'claude' | 'codex';
const PLAN_LABEL: Record<PlanName, string> = { claude: 'Claude', codex: 'Codex' };
export const planLabel = (provider: PlanName) => PLAN_LABEL[provider];

/** The notice copy acts only in mode on. */
export const limitNoticesOn = (userId: string) => flagMode('plan_limit_hold', userId) === 'on';
/** Saving requests for the reset also needs waits. */
export const limitWaitsOn = (userId: string) => limitNoticesOn(userId) && flagMode('bot_waits', userId) === 'on';

// ---------- copy (B5.1 to B5.5) ----------

const spaces = (text: string) => text.replace(/[  ]/g, ' ');
function localDay(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day')) / 86_400_000;
}
function zoneOrUtc(timeZone: string | null | undefined): string {
  if (timeZone) { try { new Intl.DateTimeFormat('en-US', { timeZone }); return timeZone; } catch { /* invalid zone */ } }
  return 'UTC';
}

/**
 * When the reset is, in the account zone. today: "at 3:40 PM" (until: "3:40 PM"). tomorrow: "tomorrow 9:00 AM".
 * Within the week: "Monday 9:00 AM". Later: "December 14 9:00 AM".
 */
export function resetWhen(resetsAt: number, timeZone: string, time: number): { at: string; until: string } {
  const zone = zoneOrUtc(timeZone);
  const clockText = spaces(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(resetsAt)));
  const days = localDay(resetsAt, zone) - localDay(time, zone);
  if (days <= 0) return { at: `at ${clockText}`, until: clockText };
  const day = days === 1 ? 'tomorrow'
    : days < 7 ? new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long' }).format(new Date(resetsAt))
    : new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'long', day: 'numeric' }).format(new Date(resetsAt));
  return { at: `${day} ${clockText}`, until: `${day} ${clockText}` };
}

export interface LimitCopyInput {
  provider: PlanName;
  window: string;
  resetsAt: number | null;
  /** For a per-model weekly window ('model:<scope>'). */
  modelName?: string;
  hasApiKey: boolean;
  timeZone: string;
  now: number;
  /** S22: 'Claude plan "Work"' when the provider has more than one account. Absent: "Claude plan". */
  planName?: string;
}

/** B5.1 (known reset) or B5.2 (no reset), plus B5.3 when the account also has an API key. */
export function limitNoticeText(i: LimitCopyInput): string {
  const plan = i.planName ?? `${planLabel(i.provider)} plan`;
  let text: string;
  if (i.resetsAt === null) text = `Your ${plan} has reached a usage limit and didn't say when it resets. Swarm checks again every 15 minutes.`;
  else {
    const what = i.window === 'five_hour' ? 'its 5-hour usage limit'
      : i.window === 'weekly' ? 'its weekly usage limit'
      : i.window.startsWith('model:') ? `its weekly limit for ${i.modelName || modelLabel(i.window.slice(6))}`
      : 'a usage limit';
    text = `Your ${plan} has reached ${what}. It resets ${resetWhen(i.resetsAt, i.timeZone, i.now).at}.`;
  }
  return i.hasApiKey ? `${text} No API fallback was used.` : text;
}

/** B5.4, when "Continue when it resets" is pressed (and when the wait re-arms once). */
export function carryOnText(botName: string, provider: PlanName, resetsAt: number | null, timeZone: string, time: number): string {
  const name = botName.trim() || 'This Bot';
  return resetsAt === null ? `${name} will carry on when your ${planLabel(provider)} limit resets.`
    : `${name} will carry on ${resetWhen(resetsAt, timeZone, time).at}, when your ${planLabel(provider)} limit resets.`;
}

/** B5.4 at the reset. */
export const resetDoneText = (provider: PlanName) => `Your ${planLabel(provider)} limit has reset. Carrying on.`;

/** B5.5, above the composer during an active hold. */
export function pausedText(provider: PlanName, resetsAt: number | null, timeZone: string, time: number): string {
  return resetsAt === null ? `${planLabel(provider)} is paused until its limit resets. Your message will be sent then.`
    : `${planLabel(provider)} is paused until ${resetWhen(resetsAt, timeZone, time).until}. Your message will be sent then.`;
}

/** "opus" -> "Opus", "claude-opus-4.5" -> "Claude Opus 4.5". */
export function modelLabel(scope: string): string {
  return scope.split('-').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ') || scope;
}

// ---------- account facts ----------

export function accountTimeZone(userId: string): string {
  try { return zoneOrUtc((db.prepare('SELECT timezone FROM users WHERE id=?').get(userId) as { timezone?: string | null } | undefined)?.timezone); }
  catch { return 'UTC'; }
}

/** The account could also reach a model with an API key (its own key, a personal OpenRouter connection, or the server key it runs on). */
export function accountHasApiKey(userId: string): boolean {
  try {
    if (usesPersonalOpenRouter(userId) || hasPrivateKey(userId, 'direct')) return true;
    return !isTenant && !!(env.llmProvider === 'openrouter' ? env.openrouterKey : env.directKey);
  } catch { return false; }
}

/** The plan's own name for a per-model weekly window (its stored usage label), else the scope made readable. */
function modelNameFor(userId: string, provider: PlanName, window: string): string | undefined {
  if (!window.startsWith('model:')) return undefined;
  try {
    const reading = usageObservation(userId, cliRuntime(userId), provider);
    const match = reading?.windows.find(w => storedWindowKey(w) === window);
    const name = match?.label.split(' · ').slice(1).join(' ').trim();
    if (name) return name;
  } catch { /* fall back to the scope */ }
  return modelLabel(window.slice(6));
}

export function noticeFor(userId: string, hold: PlanHold, o: { jobId?: string; actions: boolean; time?: number }): { text: string; limit: LimitNoticeInfo } {
  const time = o.time ?? clock();
  const provider = hold.provider as PlanName;
  const account = held(hold) ? getPlanAccount(userId, hold.accountRef) : null;
  const text = limitNoticeText({ provider, window: hold.window, resetsAt: hold.resetsAt, modelName: modelNameFor(userId, provider, hold.window),
    hasApiKey: accountHasApiKey(userId), timeZone: accountTimeZone(userId), now: time, ...(account ? { planName: planDisplayName(userId, provider, account) } : {}) });
  return { text, limit: { provider, ...accountSpec(hold), window: hold.window, resetsAt: hold.resetsAt, actions: o.actions, ...(o.jobId ? { jobId: o.jobId } : {}) } };
}

// ---------- the active hold ----------

/** S22: a hold on a named plan account (not the provider's default). */
const held = (hold: Pick<PlanHold, 'accountRef'>) => !!hold.accountRef && hold.accountRef !== LEGACY_ACCOUNT_REF;
/** S22: the account a wait or notice follows; nothing for the default, so with the flag off the spec is unchanged. */
const accountSpec = (hold: Pick<PlanHold, 'accountRef'>): { accountRef?: string } => (held(hold) ? { accountRef: hold.accountRef } : {});

/**
 * The hold that pauses this Bot's plan now (both flags on, reset still ahead or unknown), else null. With
 * multi_plan_accounts on it is the hold of the Bot's own plan account (its job's pinned account when jobId is given).
 */
export function activeHold(userId: string, botId: string, time = clock(), jobId?: string | null): PlanHold | null {
  if (!limitWaitsOn(userId)) return null;
  const provider = agentCli(userId, botId);
  if (!provider) return null;
  return planHoldFor(userId, provider, runHoldRef(userId, provider, botId, jobId ?? null), time);
}

const limitReason = 'Carry on when the plan limit resets.';

/**
 * B5.5: a message sent during an active hold is saved as one limit_reset wait instead of calling the model.
 * Returns the wait, or null when the turn should run as usual (no hold, flags off, or the wait could not be saved).
 */
export function holdMessage(userId: string, botId: string, jobId: string, time = clock()): BotWait | null {
  const hold = activeHold(userId, botId, time, jobId);
  if (!hold) return null;
  if (backupBeforeTurn({ userId, botId, jobId, hold, time })) return null; // S21 backup_plan on: runs now on the other plan
  try {
    return createWait({ userId, botId, kind: 'limit_reset', spec: { provider: hold.provider, held: true, ...accountSpec(hold) }, originJobId: jobId, reason: limitReason, now: time });
  } catch (e) {
    console.warn('[limit] message not held:', (e as Error)?.message ?? String(e));
    return null;
  }
}

export interface LimitTurn { type: string; waitId?: string; roomId?: string; audience?: string; voiceAssignment?: boolean }

/**
 * After a plan limit ended a turn (flag on). A turn started by a limit_reset wait that was not yet re-armed re-arms
 * once (B5.6) and returns the event text. Otherwise returns the notice to show: with "Continue when it resets" for a
 * person's own chat request, and without auto-continue on a second failure. null: flag not on (today's notice).
 */
export function afterPlanLimit(i: { userId: string; botId: string; jobId: string; hold: PlanHold; trigger: LimitTurn; time?: number }): { event: string } | { notice: { text: string; limit: LimitNoticeInfo } } | null {
  if (!limitNoticesOn(i.userId)) return null;
  const time = i.time ?? clock();
  const waits = limitWaitsOn(i.userId);
  if (i.trigger.type === 'wait' && i.trigger.waitId) {
    const wait = getWait(i.userId, i.trigger.waitId);
    if (wait?.kind === 'limit_reset' && wait.originJobId) {
      const spec = wait.spec as LimitResetSpec;
      if (spec.attempt !== 2 && waits) {
        try {
          createWait({ userId: i.userId, botId: i.botId, kind: 'limit_reset', spec: { provider: i.hold.provider, attempt: 2, ...(spec.held ? { held: true } : {}), ...accountSpec(i.hold) }, originJobId: wait.originJobId, reason: limitReason, now: time });
          return { event: carryOnText(getBotRow(i.botId)?.name ?? '', i.hold.provider as PlanName, i.hold.resetsAt, accountTimeZone(i.userId), time) };
        } catch (e) { console.warn('[limit] wait not re-armed:', (e as Error)?.message ?? String(e)); }
      }
      return { notice: noticeFor(i.userId, i.hold, { jobId: wait.originJobId, actions: waits, time }) };
    }
  }
  const ownRequest = i.trigger.type === 'user' && !i.trigger.roomId && i.trigger.audience !== 'internal' && !i.trigger.voiceAssignment;
  return { notice: noticeFor(i.userId, i.hold, { jobId: ownRequest ? i.jobId : undefined, actions: ownRequest && waits, time }) };
}

// ---------- the person's actions ----------

export class LimitActionError extends Error { constructor(message: string, public status: 404 | 409 = 409) { super(message); } }

function limitRow(botId: string, seq: number): { createdAt: number; body: Extract<RowBody, { type: 'notice' }> & { limit: LimitNoticeInfo } } {
  const row = getRow(botId, seq);
  if (row?.body.type !== 'notice' || !row.body.limit) throw new LimitActionError('This notice is no longer available.', 404);
  return row as any;
}

/** Reconcile the notice's own profile/window, even if this Bot has since chosen a different plan. */
export function limitNoticeState(userId: string, botId: string, seq: number, time = clock()): { active: boolean | null; text: string; resetsAt: number | null } {
  const row = limitRow(botId, seq), limit = row.body.limit;
  if (!limitNoticesOn(userId)) return { active: null, text: row.body.text, resetsAt: limit.resetsAt };
  const hold = planHoldFor(userId, limit.provider, limit.accountRef, time, limit.window);
  // A later limit must not revive the actions of an older request.
  // Older stored holds have no start marker. Keep their actions until that hold clears or expires.
  const active = !!hold && (hold.startedAt == null || hold.startedAt <= row.createdAt);
  const account = limit.accountRef ? getPlanAccount(userId, limit.accountRef) : null;
  const plan = account ? planDisplayName(userId, limit.provider, account) : `${planLabel(limit.provider)} plan`;
  return { active, resetsAt: active ? hold!.resetsAt : null,
    text: active ? row.body.text : `This request paused because your ${plan} reached a usage limit. That hold is no longer active.` };
}

/**
 * "Continue when it resets": exactly one limit_reset wait for the notice's request, and the B5.4 event row.
 * Replays return the same wait. Call inside transactionWithEffects.
 */
export function continueAfterReset(userId: string, botId: string, seq: number, time = clock()): { waitId: string; replayed: boolean } {
  const row = limitRow(botId, seq);
  const limit = row.body.limit;
  if (limit.waitId) return { waitId: limit.waitId, replayed: true };
  if (!limit.actions || !limit.jobId || !limitWaitsOn(userId)) throw new LimitActionError('This request cannot continue automatically. Send it again after the reset.');
  const state = limitNoticeState(userId, botId, seq, time);
  if (!state.active) throw new LimitActionError('This plan hold has ended. Send a new message to continue.');
  const resetsAt = state.resetsAt;
  const wait = createWait({ userId, botId, kind: 'limit_reset', spec: { provider: limit.provider, ...(limit.accountRef ? { accountRef: limit.accountRef } : {}) }, originJobId: limit.jobId, reason: limitReason, now: time });
  updateRow(botId, seq, { ...row.body, limit: { ...limit, status: 'continuing', waitId: wait.id } });
  appendRow(botId, 'event', { type: 'event', event: 'limit', text: carryOnText(getBotRow(botId)?.name ?? '', limit.provider, resetsAt !== null && resetsAt > time ? resetsAt : null, accountTimeZone(userId), time), audience: 'user' });
  return { waitId: wait.id, replayed: false };
}

/** "Not now": the notice keeps its text and loses its buttons. Nothing else changes. */
export function dismissLimitNotice(botId: string, seq: number): void {
  const row = limitRow(botId, seq);
  if (row.body.limit.status) return;
  updateRow(botId, seq, { ...row.body, limit: { ...row.body.limit, status: 'dismissed' } });
}

/** The request a limit_reset wait carries: the original user job's trigger, read for this account and Bot only. */
function originRequest(userId: string, botId: string, jobId: string | null): { text: string; attachments?: string[]; images?: string[]; channel?: 'imessage' | 'sms' | 'whatsapp' } | null {
  if (!jobId) return null;
  const job = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=?').get(jobId, userId, botId) as { trigger: string } | undefined;
  if (!job) return null;
  try {
    const t = JSON.parse(job.trigger);
    if (t?.type !== 'user' || typeof t.text !== 'string') return null;
    return { text: t.text, ...(Array.isArray(t.attachments) ? { attachments: t.attachments } : {}), ...(Array.isArray(t.images) ? { images: t.images } : {}), ...(t.channel ? { channel: t.channel } : {}) };
  } catch { return null; }
}

/**
 * "Send anyway": cancels each held message's wait (once, so a second press or a firing tick cannot send it twice)
 * and returns the requests to send now, in the order they were written.
 */
export function releaseHeld(userId: string, botId: string, time = clock()): { waitId: string; request: NonNullable<ReturnType<typeof originRequest>> }[] {
  const held = listWaits(userId, { botId, status: 'waiting' }).filter(w => w.kind === 'limit_reset' && (w.spec as LimitResetSpec).held).reverse();
  const out: { waitId: string; request: NonNullable<ReturnType<typeof originRequest>> }[] = [];
  for (const wait of held) {
    const request = originRequest(userId, botId, wait.originJobId);
    if (cancelWait(userId, wait.id, time) && request) out.push({ waitId: wait.id, request });
  }
  return out;
}

/** What the composer shows (B5.5): the paused text while a hold is active, and the held messages waiting for the reset. */
export function pausedState(userId: string, botId: string, time = clock()): { paused: false; enabled: boolean } | { paused: true; provider: PlanName; resetsAt: number | null; text: string; held: number } {
  const hold = activeHold(userId, botId, time);
  // enabled: false tells the app it need not ask again (both flags must be on for a pause).
  if (!hold || backupReady(userId, botId, hold, time)) return { paused: false, enabled: limitWaitsOn(userId) }; // S21: the other plan answers
  const held = listWaits(userId, { botId, status: 'waiting' }).filter(w => w.kind === 'limit_reset' && (w.spec as LimitResetSpec).held).length;
  const provider = hold.provider as PlanName;
  return { paused: true, provider, resetsAt: hold.resetsAt, text: pausedText(provider, hold.resetsAt, accountTimeZone(userId), time), held };
}

// The limit_reset job: the original request, once, as a new turn, after the B5.4 reset row.
setWaitFire('limit_reset', wait => {
  const request = originRequest(wait.userId, wait.botId, wait.originJobId);
  if (!request) return null;
  const { text, ...rest } = request;
  return { prompt: text, sendHeld: true, notice: resetDoneText((wait.spec as LimitResetSpec).provider), ...rest };
});
