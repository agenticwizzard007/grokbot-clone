/**
 * Opt-in plan-to-plan backup (S21: PRD MPR-03.7, AC-03-3, adopted D2). Flag backup_plan, ships off.
 *
 * Bot settings: "If this plan hits its limit: Wait for reset (default) / Use my other plan", saved per Bot in
 * bots.backup_plan (NULL or 'wait' waits; 'other_plan' opts in). When a plan limit hold (S4, plan_limit_hold) is active
 * for the Bot's plan, the Bot opted in, the flag is on and the account's other plan is signed in with a subscription
 * and not held itself, the request runs on the other plan and the chat says so:
 *   "Your Claude plan is at its limit until 3:40 PM, so Scout used your Codex plan for this reply."
 *
 * Where it acts (both only for a person's own chat request, the same requests S4 offers to continue):
 *  - before the model is called, when S4 would hold the message (limit-notice.ts holdMessage): the job itself is
 *    pinned to the other plan, so no call reaches the held plan;
 *  - after a plan limit ended a turn (agent/loop.ts, after S4's notice): when no tool ran and no reply text was shown,
 *    one new job carries the same request on the other plan. S4's notice keeps its text and loses its buttons.
 * Plan to plan only: the target is always 'claude' or 'codex' and must be a signed-in subscription. A paid API is never
 * a backup. A backup run never backs up again (the first plan is held, and a backup job is skipped).
 *
 * Each switch is one backup_plan_runs row (account scoped): the reason, both plans, the hold's window and reset. Its
 * usage is the usage_events rows of the backup job (backupUsage). The pinned job is read by agentCli through
 * binding.ts boundCli, and its continuations (approval resumes, answers) inherit it through parentJobId.
 *
 * Flag modes: off reads nothing and writes nothing (main: always wait for the reset). log computes the decision and
 * records it as a gate observation, never switches. on switches as above. No timer.
 */
import { db, now as clock } from '../db.js';
import { assertTenant, isTenant, tenantId } from '../deployment.js';
import { flagMode, observe } from '../lib/flags.js';
import { newId } from '../lib/ids.js';
import { transactionWithEffects } from '../lib/commit-effects.js';
import { cliRuntime, isCliProvider, type CliProvider } from '../cli/store.js';
import { connectedCliProviders } from '../cli/catalog.js';
import { planHoldFor, type PlanHold } from './plan-holds.js';
import { getPlanAccount, holdRef, LEGACY_ACCOUNT_REF, LEGACY_PROFILE_KEY, planDisplayName, runPlanAccount } from './plan-accounts.js';
import { pinBackupBinding } from '../agent/binding.js';
import { accountTimeZone, dismissLimitNotice, planLabel, resetWhen } from '../agent/limit-notice.js';
import { appendRow, getBotRow, getRow, updateRow } from '../store.js';
import { backupPlanOn, backupRunOf, toRun, type BackupReason, type BackupRun, type RunRow } from './backup-plan-runs.js';
export { backupCliFor, backupPlanOn, backupRunOf, type BackupReason, type BackupRun } from './backup-plan-runs.js';

const FLAG = 'backup_plan' as const;
export type BackupChoice = 'wait' | 'other_plan';
export const BACKUP_CHOICES: readonly BackupChoice[] = ['wait', 'other_plan'];
export const isBackupChoice = (v: unknown): v is BackupChoice => v === 'wait' || v === 'other_plan';

const modeFor = (userId: string) => flagMode(FLAG, userId);
const inScope = (userId: string) => !isTenant || userId === tenantId;

export const otherPlan = (plan: CliProvider): CliProvider => (plan === 'claude' ? 'codex' : 'claude');

// ---------- the setting ----------

export function botBackupChoice(userId: string, botId: string): BackupChoice {
  const v = (db.prepare('SELECT backup_plan FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { backup_plan: string | null } | undefined)?.backup_plan;
  return v === 'other_plan' ? 'other_plan' : 'wait';
}

export function setBotBackupChoice(userId: string, botId: string, choice: BackupChoice): boolean {
  assertTenant(userId);
  if (!isBackupChoice(choice)) throw new Error('choice must be wait or other_plan');
  return db.prepare('UPDATE bots SET backup_plan=? WHERE id=? AND user_id=?').run(choice === 'wait' ? null : choice, botId, userId).changes > 0;
}

// ---------- copy ----------

/** "Your Claude plan is at its limit until 3:40 PM, so Scout used your Codex plan for this reply." Times as B5.1. */
export function backupText(botName: string, from: CliProvider, to: CliProvider, resetsAt: number | null, timeZone: string, time: number, names: { from?: string; to?: string } = {}): string {
  const name = botName.trim() || 'This Bot';
  const until = resetsAt !== null && resetsAt > time ? ` until ${resetWhen(resetsAt, timeZone, time).until}` : '';
  return `Your ${names.from ?? `${planLabel(from)} plan`} is at its limit${until}, so ${name} used your ${names.to ?? `${planLabel(to)} plan`} for this reply.`;
}

// ---------- the decision ----------

export interface BackupRequest {
  type?: string; roomId?: string; audience?: string; voiceAssignment?: boolean;
}

/** A person's own chat request (not a group, internal, voice assignment, routine or wait turn). */
const ownRequest = (t: BackupRequest) => t.type === 'user' && !t.roomId && t.audience !== 'internal' && !t.voiceAssignment;

export type BackupDecision =
  | { switch: true; from: CliProvider; to: CliProvider; accountRef: string; optedIn: true }
  | { switch: false; reason: 'not_plan' | 'not_own_request' | 'tool_dispatched' | 'reply_shown' | 'backup_run' | 'not_opted_in' | 'other_plan_missing' | 'other_plan_held'; from?: CliProvider; to?: CliProvider; optedIn: boolean };

/**
 * Whether this request may run on the other plan now. Pure apart from reads; ignores the flag mode (callers apply it).
 * The other plan must be a signed-in subscription without an active hold of its own.
 */
function backupAccount(userId: string, botId: string, provider: CliProvider): { accountRef: string; holdRef: string } | null {
  const resolved = runPlanAccount(userId, provider, botId, null);
  if (resolved) {
    if (!resolved.ok) return null;
    if (resolved.account.profileKey !== LEGACY_PROFILE_KEY) {
      if (resolved.account.location !== cliRuntime(userId)) return null;
      return { accountRef: resolved.account.id, holdRef: holdRef(resolved.account) };
    }
  }
  // The legacy profile follows the current runtime, as the runner does. Its stored migration location can be stale.
  if (!connectedCliProviders(userId).includes(provider)) return null;
  return { accountRef: resolved?.account?.id ?? LEGACY_ACCOUNT_REF, holdRef: LEGACY_ACCOUNT_REF };
}

export function decideBackup(i: { userId: string; botId: string; jobId: string; hold: Pick<PlanHold, 'provider'>; trigger: BackupRequest; toolDispatched?: boolean; replyShown?: boolean; time?: number }): BackupDecision {
  const optedIn = botBackupChoice(i.userId, i.botId) === 'other_plan';
  const from = isCliProvider(i.hold.provider) ? i.hold.provider : null;
  if (!from) return { switch: false, reason: 'not_plan', optedIn };
  const to = otherPlan(from);
  const no = (reason: Extract<BackupDecision, { switch: false }>['reason']): BackupDecision => ({ switch: false, reason, from, to, optedIn });
  if (!ownRequest(i.trigger)) return no('not_own_request');
  if (i.toolDispatched) return no('tool_dispatched');
  if (i.replyShown) return no('reply_shown');
  if (backupRunOf(i.userId, i.botId, i.jobId)) return no('backup_run');
  if (!optedIn) return no('not_opted_in');
  const account = backupAccount(i.userId, i.botId, to);
  if (!account) return no('other_plan_missing');
  const time = i.time ?? clock();
  if (planHoldFor(i.userId, to, account.holdRef, time)) return no('other_plan_held');
  return { switch: true, from, to, accountRef: account.accountRef, optedIn: true };
}

function note(userId: string, botId: string, jobId: string, reason: BackupReason, decision: BackupDecision, hold: PlanHold, acted: boolean) {
  const mode = modeFor(userId);
  observe({ flag: FLAG, kind: reason, decision: decision.switch ? (acted ? 'switch' : 'would_switch') : 'wait', userId, botId, jobId, mode,
    detail: { from: decision.from ?? null, to: decision.to ?? null, optedIn: decision.optedIn, ...(decision.switch ? {} : { reason: decision.reason }), window: hold.window, resetsAt: hold.resetsAt } });
}

function record(userId: string, botId: string, fromJobId: string, jobId: string, d: Extract<BackupDecision, { switch: true }>, reason: BackupReason, hold: PlanHold, time: number): boolean {
  return db.transaction(() => {
    const added = db.prepare(`INSERT INTO backup_plan_runs(id,user_id,bot_id,from_job_id,job_id,from_provider,to_provider,reason,window,resets_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,from_job_id) DO NOTHING`)
    .run(newId('bkp'), userId, botId, fromJobId, jobId, d.from, d.to, reason, hold.window, hold.resetsAt, time).changes > 0;
    if (added) pinBackupBinding(userId, botId, jobId, d.to, d.accountRef);
    return added;
  })();
}

/** S22: 'Claude plan "Work"' when the provider has more than one account; otherwise "Claude plan". */
function planNames(userId: string, botId: string, d: Extract<BackupDecision, { switch: true }>, hold: PlanHold): { from?: string; to?: string } {
  try {
    const from = hold.accountRef && hold.accountRef !== LEGACY_ACCOUNT_REF ? getPlanAccount(userId, hold.accountRef) : null;
    const to = getPlanAccount(userId, d.accountRef);
    return { ...(from ? { from: planDisplayName(userId, d.from, from) } : {}), ...(to ? { to: planDisplayName(userId, d.to, to) } : {}) };
  } catch { return {}; }
}

function sayBackup(userId: string, botId: string, d: Extract<BackupDecision, { switch: true }>, hold: PlanHold, time: number) {
  appendRow(botId, 'event', { type: 'event', event: 'limit', audience: 'user',
    text: backupText(getBotRow(botId)?.name ?? '', d.from, d.to, hold.resetsAt, accountTimeZone(userId), time, planNames(userId, botId, d, hold)) });
}

// ---------- where it acts ----------

/**
 * Before the model call, where S4 would hold a person's message during an active hold (limit-notice.ts holdMessage).
 * Mode on and a backup decision: this job is pinned to the other plan, the chat says so, and true is returned (do not
 * hold; run now). Mode log records the decision and returns false. Off returns false without reading anything.
 */
export function backupBeforeTurn(i: { userId: string; botId: string; jobId: string; hold: PlanHold; time?: number }): boolean {
  try {
    const mode = modeFor(i.userId);
    if (mode === 'off' || !inScope(i.userId)) return false;
    const time = i.time ?? clock();
    const decision = decideBackup({ ...i, trigger: { type: 'user' }, time });
    if (mode !== 'on' || !decision.switch) { note(i.userId, i.botId, i.jobId, 'plan_hold', decision, i.hold, false); return false; }
    assertTenant(i.userId);
    if (!record(i.userId, i.botId, i.jobId, i.jobId, decision, 'plan_hold', i.hold, time)) return backupRunOf(i.userId, i.botId, i.jobId) !== null;
    sayBackup(i.userId, i.botId, decision, i.hold, time);
    note(i.userId, i.botId, i.jobId, 'plan_hold', decision, i.hold, true);
    return true;
  } catch (e) {
    console.warn('[backup-plan] not used before the turn:', (e as Error)?.message ?? String(e));
    return false;
  }
}

/** For the composer (S4 pausedState): true when a held message would run on the other plan instead (mode on). */
export function backupReady(userId: string, botId: string, hold: PlanHold, time = clock()): boolean {
  try {
    if (!backupPlanOn(userId) || !inScope(userId)) return false;
    return decideBackup({ userId, botId, jobId: '', hold, trigger: { type: 'user' }, time }).switch;
  } catch { return false; }
}

export interface BackupRetryTrigger {
  type: 'user'; text: string; attachments?: string[]; images?: string[]; channel?: 'imessage' | 'sms' | 'whatsapp'; retryOf: number; bypassHold: true;
}

/**
 * The hook after a plan limit ended a turn (agent/loop.ts, after S4's notice). With a decision in mode on, one new job
 * carries the same request on the other plan: it is enqueued through `enqueue` (the loop's own), pinned here, and the
 * chat says so. The request is already in model history, so the job is a retry of it (no second history item, no new
 * message row). Never when a tool ran or reply text was shown. Never throws into the failure path.
 */
export function backupAfterLimit(i: {
  userId: string; botId: string; jobId: string; hold: PlanHold | null; trigger: BackupRequest & { text?: unknown; attachments?: string[]; images?: string[]; channel?: 'imessage' | 'sms' | 'whatsapp' };
  toolDispatched: boolean; replyShown: boolean; enqueue: (trigger: BackupRetryTrigger) => string; time?: number;
}): string | null {
  if (!i.hold) return null;
  try {
    const mode = modeFor(i.userId);
    if (mode === 'off' || !inScope(i.userId)) return null;
    const time = i.time ?? clock();
    const decision = decideBackup({ ...i, hold: i.hold, time });
    if (mode !== 'on' || !decision.switch || typeof i.trigger.text !== 'string') { note(i.userId, i.botId, i.jobId, 'plan_limit', decision, i.hold, false); return null; }
    assertTenant(i.userId);
    const notice = latestNotice(i.botId);
    const t = i.trigger;
    // Pinned in the admission transaction, so the job never starts on the held plan.
    const jobId = transactionWithEffects(() => {
      if (db.prepare('SELECT 1 FROM backup_plan_runs WHERE user_id=? AND from_job_id=?').get(i.userId, i.jobId)) return null;
      const id = i.enqueue({ type: 'user', text: t.text as string, ...(t.attachments?.length ? { attachments: t.attachments } : {}), ...(t.images?.length ? { images: t.images } : {}),
        ...(t.channel ? { channel: t.channel } : {}), retryOf: notice?.seq ?? 0, bypassHold: true });
      record(i.userId, i.botId, i.jobId, id, decision, 'plan_limit', i.hold!, time);
      return id;
    });
    if (!jobId) return null;
    if (notice) settleNotice(i.botId, notice.seq);
    sayBackup(i.userId, i.botId, decision, i.hold, time);
    note(i.userId, i.botId, i.jobId, 'plan_limit', decision, i.hold, true);
    return jobId;
  } catch (e) {
    console.warn('[backup-plan] not used after the limit:', (e as Error)?.message ?? String(e));
    return null;
  }
}

/** The failed turn's terminal notice: the latest notice row of the current generation. */
function latestNotice(botId: string): { seq: number } | null {
  const bot = getBotRow(botId);
  if (!bot) return null;
  return (db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='notice' ORDER BY seq DESC LIMIT 1").get(botId, bot.generation) as { seq: number } | undefined) ?? null;
}

/** The backup answers the request: S4's "Continue when it resets" and a Retry would run it a second time. */
function settleNotice(botId: string, seq: number) {
  try {
    const row = getRow(botId, seq);
    if (row?.body.type !== 'notice') return;
    if (row.body.limit) { dismissLimitNotice(botId, seq); return; }
    if (row.body.retry) { const { retry: _retry, ...rest } = row.body; updateRow(botId, seq, rest); }
  } catch { /* the notice stays as it is */ }
}

// ---------- reads ----------

export interface BackupUsage extends BackupRun { requests: number; inputTokens: number; outputTokens: number; providers: string[] }

/** AC-03-3: each backup run with the usage its job recorded (usage_events by job id), newest first. */
export function backupUsage(userId: string, o: { botId?: string; since?: number; limit?: number } = {}): BackupUsage[] {
  assertTenant(userId);
  const rows = db.prepare(`SELECT * FROM backup_plan_runs WHERE user_id=? AND (? IS NULL OR bot_id=?) AND created_at>=? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(userId, o.botId ?? null, o.botId ?? null, o.since ?? 0, Math.min(Math.max(o.limit ?? 50, 1), 500)) as RunRow[];
  return rows.map(r => {
    const usage = db.prepare(`SELECT count(*) requests, coalesce(sum(input_tokens),0) input, coalesce(sum(output_tokens),0) output, group_concat(DISTINCT provider) providers
      FROM usage_events WHERE user_id=? AND job_id=?`).get(userId, r.job_id) as { requests: number; input: number; output: number; providers: string | null };
    return { ...toRun(r), requests: usage.requests, inputTokens: usage.input, outputTokens: usage.output, providers: usage.providers ? usage.providers.split(',') : [] };
  });
}

// ---------- Bot settings view ----------

/** What Bot settings shows. Mode off or log: { enabled: false } and no UI. plan: the Bot's plan now (null: no plan, no choice). */
export function backupSettingView(userId: string, botId: string, plan: CliProvider | null) {
  if (!backupPlanOn(userId)) return { enabled: false as const };
  const other = plan ? otherPlan(plan) : null;
  const ready = !!other && !!backupAccount(userId, botId, other);
  return {
    enabled: true as const,
    choice: botBackupChoice(userId, botId),
    plan, other,
    options: [{ value: 'wait' as const, label: 'Wait for reset' }, { value: 'other_plan' as const, label: 'Use my other plan' }],
    detail: !plan || !other ? null
      : ready ? `Uses your ${planLabel(other)} plan while your ${planLabel(plan)} plan is at its limit. Never an API key.`
      : `Connect your ${planLabel(other)} plan to use it while your ${planLabel(plan)} plan is at its limit.`,
    otherConnected: ready,
  };
}
