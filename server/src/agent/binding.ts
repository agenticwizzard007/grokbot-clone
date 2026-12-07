/**
 * Per-bot billing choice and a binding pinned per run (S16: MPR-03.5, MPR-03.6, B11.1 to B11.3). Flag per_bot_binding.
 *
 * bots.billing is the Bot's choice: NULL (account default), 'plan_claude', 'plan_codex' or 'api'. bots.plan_account_ref
 * is stored only (one sign-in per provider today; the account picker arrives in S22).
 *
 * A run's binding (provider, account ref, model, effort, fast, billing) is resolved once when the job is admitted
 * (acceptJob) or the routine run is reserved (reserveRoutineRun) and written to agent_jobs.binding or
 * routine_executions.binding. Continuations of a run (a parent job, a routine run, a fired wait's origin job) inherit
 * it. While a job runs, agentCli and the model request read the job row, so a settings change mid-run never changes
 * that run's provider, billing, model, effort or Fast.
 *
 * Mode off: nothing is written or read, behavior equals main. Mode log: the binding is written and observed, never
 * read. Mode on: the binding is read for the run, and the Bot's choice applies to new runs.
 */
import { addColumn, db } from '../db.js';
import { env } from '../env.js';
import { assertTenant } from '../deployment.js';
import { flagMode, isOn, observe } from '../lib/flags.js';
import { currentBotId, currentJobId, currentUserId } from '../usage-context.js';
import { isCliProvider, selectedCli, type CliProvider } from '../cli/store.js';
import { openrouterConnection, usesPersonalOpenRouter } from '../providers/openrouter.js';
import { cachedPlanModel, lookupPlanModel, connectedCliProviders } from '../cli/catalog.js';
import { appendRow } from '../store.js';
import { pinnedAccountRef, planAccountsMode } from '../providers/plan-accounts.js';
import { backupCliFor } from '../providers/backup-plan-runs.js';

export type BotBilling = 'plan_claude' | 'plan_codex' | 'api';
export const BOT_BILLINGS: readonly BotBilling[] = ['plan_claude', 'plan_codex', 'api'];
export const isBotBilling = (v: unknown): v is BotBilling => typeof v === 'string' && (BOT_BILLINGS as readonly string[]).includes(v);

export interface RunBinding {
  /** 'claude' | 'codex' for a plan; the API provider ('openrouter' | 'direct') for API billing. */
  provider: string;
  /** Which sign-in of the provider. 'default' while there is one per provider (S22 adds more). Null for API. */
  account_ref: string | null;
  model: string | null;
  effort: string | null;
  fast: boolean;
  billing: 'plan' | 'api';
  /** The Bot's choice the binding came from (null: the account default). */
  choice: BotBilling | null;
  /** Set when this run stopped because its plan was signed out; resumed once B11.3 was shown. */
  blocked?: boolean;
  resumed?: boolean;
}

let schemaReady = false;
const tableExists = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
/** Additive columns. Lazy, because jobs.ts imports this module before it creates agent_jobs. */
export function ensureBindingSchema() {
  if (schemaReady) return;
  let ready = true;
  for (const [table, cols] of [['bots', ['billing', 'plan_account_ref']], ['agent_jobs', ['binding']], ['routine_executions', ['binding']]] as const) {
    if (!tableExists(table)) { ready = false; continue; }
    for (const col of cols) addColumn(table, col, 'TEXT');
  }
  schemaReady = ready;
}

export const bindingMode = (userId: string | null | undefined) => (userId ? flagMode('per_bot_binding', userId) : 'off');
export const bindingOn = (userId: string | null | undefined) => !!userId && isOn('per_bot_binding', userId);

function parse(raw: string | null | undefined): RunBinding | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as RunBinding;
    return v && typeof v === 'object' && (v.billing === 'plan' || v.billing === 'api') && typeof v.provider === 'string' ? v : null;
  } catch { return null; }
}

interface BotChoiceRow { billing: string | null; plan_account_ref: string | null; model: string | null; effort: string | null; fast: number | null }
function botChoiceRow(userId: string, botId: string): BotChoiceRow | undefined {
  ensureBindingSchema();
  return db.prepare('SELECT billing,plan_account_ref,model,effort,fast FROM bots WHERE id=? AND user_id=?').get(botId, userId) as BotChoiceRow | undefined;
}

/** The Bot's saved choice (null: account default). */
export function botBilling(userId: string, botId: string): BotBilling | null {
  const v = botChoiceRow(userId, botId)?.billing;
  return isBotBilling(v) ? v : null;
}

export function setBotBilling(userId: string, botId: string, billing: BotBilling | null): boolean {
  assertTenant(userId);
  ensureBindingSchema();
  return db.prepare('UPDATE bots SET billing=? WHERE id=? AND user_id=?').run(billing, botId, userId).changes > 0;
}

/** Plan or API for a choice. undefined: the choice is the account default (resolved by agentCli's account rule). */
export function choicePlan(choice: BotBilling | null): CliProvider | null | undefined {
  return choice === 'api' ? null : choice === 'plan_claude' ? 'claude' : choice === 'plan_codex' ? 'codex' : undefined;
}

/** The API provider an API-billed run goes to (same rule as llmProvider without a plan). */
export const apiProviderFor = (userId: string) => (usesPersonalOpenRouter(userId) ? 'openrouter' : env.llmProvider);

/** The model an API-billed run of this Bot uses: the same rule as llm.ts modelFor and defaultModel without a plan. */
export function apiModelFor(userId: string, botModel: string | null | undefined): string {
  const provider = apiProviderFor(userId);
  const personal = openrouterConnection(userId);
  const fallback = personal?.enabled ? personal.model || env.openrouterModel : provider === 'openrouter' ? env.openrouterModel : env.directModel;
  if (!botModel || /^(codex|claude)\//.test(botModel)) return fallback;
  return (provider === 'openrouter') === botModel.includes('/') ? botModel : fallback;
}

/**
 * The binding for a new run of this Bot. accountPlan is the account rule (agentCli as on main) for a Bot on the
 * account default. Pure apart from reads.
 */
export function resolveBinding(userId: string, botId: string, accountPlan: (userId: string, botId: string) => CliProvider | null): RunBinding | null {
  const bot = botChoiceRow(userId, botId);
  if (!bot) return null;
  const choice = isBotBilling(bot.billing) ? bot.billing : null;
  const chosen = choicePlan(choice);
  const plan = chosen === undefined ? accountPlan(userId, botId) : chosen;
  return {
    provider: plan ?? apiProviderFor(userId),
    account_ref: plan ? bot.plan_account_ref ?? 'default' : null,
    model: bot.model ?? null, effort: bot.effort ?? null, fast: !!bot.fast,
    billing: plan ? 'plan' : 'api', choice,
  };
}

const runBinding = (r?: { binding: string | null }) => parse(r?.binding);

/** The binding pinned on a job of this Bot and account, or null. */
export function jobBinding(userId: string, botId: string, jobId: string | null | undefined): RunBinding | null {
  if (!jobId) return null;
  ensureBindingSchema();
  return runBinding(db.prepare('SELECT binding FROM agent_jobs WHERE id=? AND bot_id=? AND user_id=?').get(jobId, botId, userId) as { binding: string | null } | undefined);
}

/** A permitted backup switch pins the target profile before the next provider request. Continuations inherit it. */
export function pinBackupBinding(userId: string, botId: string, jobId: string, provider: CliProvider, accountRef: string): void {
  const bot = botChoiceRow(userId, botId);
  if (!bot) throw new Error('The backup Bot is no longer available.');
  const prior = jobBinding(userId, botId, jobId);
  const binding: RunBinding = {
    provider, account_ref: accountRef, billing: 'plan', model: `${provider}/default`,
    effort: prior?.effort ?? bot.effort, fast: prior?.fast ?? !!bot.fast,
    choice: prior?.choice ?? botBilling(userId, botId),
  };
  if (!db.prepare('UPDATE agent_jobs SET binding=? WHERE id=? AND user_id=? AND bot_id=?').run(JSON.stringify(binding), jobId, userId, botId).changes)
    throw new Error('The backup request is no longer available.');
}

export function routineRunBinding(userId: string, botId: string, runId: string | null | undefined): RunBinding | null {
  if (!runId) return null;
  ensureBindingSchema();
  return runBinding(db.prepare('SELECT binding FROM routine_executions WHERE id=? AND bot_id=? AND user_id=?').get(runId, botId, userId) as { binding: string | null } | undefined);
}

/** The plan a binding runs on (null: API). */
export const bindingPlan = (b: RunBinding): CliProvider | null => (b.billing === 'plan' && isCliProvider(b.provider) ? b.provider : null);

/**
 * agentCli's per-bot override (mode on only). Inside a run of this Bot: the pinned binding. Outside a run: the Bot's
 * own choice. undefined: no override, the account rule applies (always the case with the flag off or log).
 */
export function boundCli(userId: string, botId: string): CliProvider | null | undefined {
  const backup = backupCliFor(userId, botId, currentJobId()); // S21 backup_plan on: this run moved to the other plan (off: undefined)
  if (backup) return backup;
  if (!bindingOn(userId)) return undefined;
  const pinned = jobBinding(userId, botId, currentJobId());
  if (pinned) return bindingPlan(pinned);
  return choicePlan(botBilling(userId, botId));
}

/** True when the current run (mode on) is pinned to this plan, so the plan's catalog may be read even if the account is on API. */
export function boundToPlan(userId: string, provider: CliProvider): boolean {
  const botId = currentBotId();
  return !!botId && bindingOn(userId) && boundCli(userId, botId) === provider;
}

/** Plan billing for the current request: the run's binding in mode on, else the account's plan preference (main). */
export function planBilled(): boolean {
  const userId = currentUserId(), botId = currentBotId();
  if (userId && botId && bindingOn(userId)) {
    const bound = boundCli(userId, botId);
    if (bound !== undefined) return !!bound;
  }
  return !!selectedCli(userId);
}

/** The Bot row a model request uses: model, effort and Fast from the run's binding (mode on), else unchanged. */
export function pinnedBot<T extends { id: string; user_id: string; model?: string | null; effort?: string | null; fast?: number | boolean | null }>(bot: T, jobId: string | null | undefined): T {
  if (!bot || !bindingOn(bot.user_id)) return bot;
  const b = jobBinding(bot.user_id, bot.id, jobId);
  if (!b) return bot;
  return { ...bot, model: b.model, effort: b.effort, fast: typeof bot.fast === 'boolean' ? b.fast : (b.fast ? 1 : 0) };
}

interface TriggerLike { type?: string; parentJobId?: string; routineRunId?: string; waitId?: string; audience?: string; roomId?: string; workflowId?: string; proactiveSlotKey?: string }

/** The binding a continuation inherits: its parent job, its routine run, or a fired wait's origin job. */
function inherited(userId: string, botId: string, t: TriggerLike): RunBinding | null {
  const fromParent = jobBinding(userId, botId, t.parentJobId);
  if (fromParent) return fromParent;
  const fromRun = routineRunBinding(userId, botId, t.routineRunId);
  if (fromRun) return fromRun;
  if (t.type === 'wait' && t.waitId) {
    const origin = (db.prepare('SELECT origin_job_id FROM bot_waits WHERE id=? AND bot_id=? AND user_id=?').get(t.waitId, botId, userId) as { origin_job_id: string | null } | undefined)?.origin_job_id;
    return jobBinding(userId, botId, origin);
  }
  return null;
}

/** S22: a plan binding names the concrete account (the provider's default resolved now), so a later default change never moves it. */
function pinAccount(userId: string, botId: string, binding: RunBinding, accountRule?: CliProvider | null): void {
  // per_bot_binding off: the run follows the account rule, not a saved Bot choice, so the account is pinned for that plan.
  if (accountRule !== undefined && accountRule !== null && bindingPlan(binding) !== accountRule) {
    Object.assign(binding, { provider: accountRule, billing: 'plan', account_ref: botChoiceRow(userId, botId)?.plan_account_ref ?? 'default' });
  }
  const plan = bindingPlan(binding);
  if (plan) binding.account_ref = pinnedAccountRef(userId, plan, binding.account_ref === 'default' ? null : binding.account_ref);
}

const clean = (b: RunBinding): RunBinding => { const { blocked: _b, resumed: _r, ...rest } = b; return rest; };

/**
 * acceptJob: pins the job's binding inside the admission transaction (mode log or on). A continuation keeps the run's
 * binding; anything else resolves it now. Never throws into admission.
 */
export function pinJobBinding(jobId: string, userId: string, botId: string, trigger: unknown, accountPlan: (userId: string, botId: string) => CliProvider | null, onResume?: (b: RunBinding) => void): void {
  const mode = bindingMode(userId);
  // S22 (multi_plan_accounts on): the plan account is pinned even while per_bot_binding is off. Only the account is
  // read from such a binding (providers/plan-accounts.ts); provider, model and billing stay the account rule.
  const accounts = planAccountsMode(userId) === 'on';
  if (mode === 'off' && !accounts) return;
  try {
    const t = (trigger && typeof trigger === 'object' ? trigger : {}) as TriggerLike;
    const from = inherited(userId, botId, t);
    const binding = from ? clean(from) : resolveBinding(userId, botId, accountPlan);
    if (!binding) return;
    if (accounts && !from) pinAccount(userId, botId, binding, mode === 'off' ? accountPlan(userId, botId) : undefined);
    db.prepare('UPDATE agent_jobs SET binding=? WHERE id=? AND user_id=?').run(JSON.stringify(binding), jobId, userId);
    if (mode === 'off') return;
    if (mode === 'log') {
      const main = accountPlan(userId, botId);
      const decision = (bindingPlan(binding) ?? 'api') === (main ?? 'api') ? 'same' : 'differs';
      observe({ flag: 'per_bot_binding', kind: 'binding', decision, userId, botId, jobId, detail: { billing: binding.billing, provider: binding.provider, choice: binding.choice, inherited: !!from } });
      return;
    }
    if (onResume && resumeAfterBlock(userId, botId, binding, t)) onResume(binding);
  } catch (e) {
    console.warn('[binding] not pinned:', (e as Error)?.message ?? String(e));
  }
}

/** reserveRoutineRun: pins the routine run's binding (mode log or on). The run's jobs inherit it. */
export function pinRoutineBinding(runId: string, userId: string, botId: string, accountPlan: (userId: string, botId: string) => CliProvider | null): void {
  const accounts = planAccountsMode(userId) === 'on';
  if (bindingMode(userId) === 'off' && !accounts) return;
  try {
    const binding = resolveBinding(userId, botId, accountPlan);
    if (binding && accounts) pinAccount(userId, botId, binding, bindingMode(userId) === 'off' ? accountPlan(userId, botId) : undefined);
    if (binding) db.prepare('UPDATE routine_executions SET binding=? WHERE id=? AND user_id=? AND binding IS NULL').run(JSON.stringify(binding), runId, userId);
  } catch (e) {
    console.warn('[binding] routine run not pinned:', (e as Error)?.message ?? String(e));
  }
}

/** After a turn failed (mode on): a plan run stopped by a signed-out plan is marked, so its fix can say B11.3. */
export function noteRunFailure(userId: string, botId: string, jobId: string, cause: string | undefined): void {
  if (cause !== 'signed_out' || !bindingOn(userId)) return;
  try {
    const b = jobBinding(userId, botId, jobId);
    if (!b || b.billing !== 'plan') return;
    db.prepare('UPDATE agent_jobs SET binding=? WHERE id=? AND user_id=?').run(JSON.stringify({ ...b, blocked: true }), jobId, userId);
  } catch { /* never into the failure path */ }
}

const userFacing = (t: TriggerLike) => t.audience !== 'internal' && !t.roomId && !t.workflowId && !t.proactiveSlotKey
  && ['user', 'system', 'resume', 'wait'].includes(String(t.type));

/**
 * A run of this Bot was blocked by its signed-out plan, and the new run is on that same plan: the fix worked, so the
 * old run is marked resumed (B11.3 once). Only while the plan is signed in again.
 */
function resumeAfterBlock(userId: string, botId: string, binding: RunBinding, t: TriggerLike): boolean {
  const plan = bindingPlan(binding);
  if (!plan || !userFacing(t) || !connectedCliProviders(userId).includes(plan)) return false;
  const prior = db.prepare(`SELECT id,binding FROM agent_jobs WHERE user_id=? AND bot_id=? AND json_extract(binding,'$.blocked')=1
    AND json_extract(binding,'$.resumed') IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(userId, botId) as { id: string; binding: string } | undefined;
  const before = parse(prior?.binding);
  if (!prior || !before || before.provider !== binding.provider || before.billing !== binding.billing) return false;
  db.prepare('UPDATE agent_jobs SET binding=? WHERE id=?').run(JSON.stringify({ ...before, resumed: true }), prior.id);
  return true;
}

// ---------- copy (B11.1 to B11.3) ----------

const PLAN_LABEL: Record<CliProvider, string> = { claude: 'Claude', codex: 'Codex' };
export const CHOICE_LABEL: Record<BotBilling, string> = { plan_claude: 'Claude plan', plan_codex: 'Codex plan', api: 'API (OpenRouter)' };

/** B11.1: "Account default (Claude plan)", naming what the account default is today. */
export function accountDefaultLabel(accountPlan: CliProvider | null): string {
  return `Account default (${accountPlan ? `${PLAN_LABEL[accountPlan]} plan` : 'API'})`;
}

/** B11.1: "Model: <model>. Effort: <effort>." */
export const modelEffortText = (model: string, effort: string) => `Model: ${model}. Effort: ${effort}.`;

/** B11.2, when the plan this Bot runs on is signed out. */
export function blockedText(botName: string, plan: CliProvider): string {
  const name = botName.trim() || 'This Bot';
  return `${name} runs on your ${PLAN_LABEL[plan]} plan, which is signed out. Sign in again, or switch ${name} to another AI.`;
}

/** B11.3, the first run after the plan was signed in again. */
export const resumedText = (plan: CliProvider, model: string) => `Resumed on your ${PLAN_LABEL[plan]} plan with ${model}, as before.`;

/** The level's display name, as the web picker names it ("Extra" for Claude plan xhigh). */
export function effortName(effort: string | null | undefined, plan: CliProvider | null): string {
  const level = effort || 'medium';
  if (level === 'xhigh' && plan === 'claude') return 'Extra';
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/** The plan's own name for a model (its cached catalog), else the id without the plan prefix. */
export function planModelName(userId: string, plan: CliProvider, model: string | null): string {
  const id = model?.startsWith(`${plan}/`) ? model : `${plan}/default`;
  const found = cachedPlanModel(userId, plan, id).info;
  if (found?.name) return found.name;
  return id === `${plan}/default` ? (plan === 'claude' ? 'Claude Code default' : 'Codex CLI default') : id.slice(plan.length + 1);
}

/** Settings can refresh metadata; admission notices use the safe cached display above. */
export async function refreshedPlanModelName(userId: string, plan: CliProvider, model: string | null): Promise<string> {
  const id = model?.startsWith(`${plan}/`) ? model : `${plan}/default`;
  const { info } = await lookupPlanModel(userId, plan, id, AbortSignal.timeout(3_000));
  return info?.name ?? planModelName(userId, plan, model);
}

/** acceptJob's B11.3 writer for one Bot: a notice in the chat, inside the admission transaction. */
export function resumedNotice(botId: string) {
  return (b: RunBinding) => {
    const plan = bindingPlan(b);
    const userId = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined)?.user_id;
    if (!plan || !userId) return;
    appendRow(botId, 'notice', { type: 'notice', tone: 'info', audience: 'user', text: resumedText(plan, planModelName(userId, plan, b.model)) });
  };
}
