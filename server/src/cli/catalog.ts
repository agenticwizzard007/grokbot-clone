import { normalizeModelEfforts } from '../lib/model-efforts.js';
import { classifyFailure } from '../lib/failure-cause.js';
import { onHoldCleared } from '../providers/plan-hold-events.js';
import { z } from 'zod';
import { cliRequest, cliStatus, type CliProviders } from './bridge.js';
import { cliRuntime, selectedCli, type CliProvider, type CliRuntime } from './store.js';
import { storedPlanStatus } from './status-history.js';
import { db } from '../db.js';
import { currentBotId, currentUserId } from '../usage-context.js';
import { withRun } from '../agent/run-scope.js';
import { boundCli, boundToPlan } from '../agent/binding.js';
import { clearUsageObservation, CLI_USAGE_CURRENT_MS, usageObservation, saveUsageObservation, type CliUsageObservation } from './usage-history.js';

const effort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const schema = z.object({
  complete: z.boolean().optional(),
  stale: z.boolean().default(false),
  models: z.array(z.object({ id: z.string().max(130), name: z.string().max(160), resolvedModel: z.string().max(120).optional(), efforts: z.array(effort), defaultEffort: effort.nullable(), vision: z.boolean(),
    // Fast is only offered when the CLI reports it: Claude's supportsFastMode, Codex's advertised Fast tier.
    fast: z.boolean().optional(), fastTier: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).optional(),
    // The CLI's own one line description per level (Codex), keyed by level id.
    effortNotes: z.partialRecord(effort, z.string().max(160)).optional() })).max(1000),
  defaultModel: z.string().nullable(), plan: z.string().max(160).nullable(),
  usage: z.object({ available: z.boolean(), checkedAt: z.number().finite(), reason: z.string().max(40).optional(),
    windows: z.array(z.object({ label: z.string().max(700), usedPercent: z.number().finite().min(0), resetsAt: z.number().finite().nullable(), kind: z.enum(['session', 'weekly']).optional() })).max(100) }),
});
const revisions = new Map<string, number>();
const cache = new Map<string, { at: number; value: ReturnType<typeof normalize> }>();
const lastComplete = new Map<string, ReturnType<typeof normalize>>();
const forcedReads = new Map<string, { at: number; request: PendingCatalog }>();
const signedIn = new Map<string, boolean>();
const DEGRADED_TTL_MS = 3_000;
const LOOKUP_REFRESH_MS = 15_000;
const usageRetries = new Map<string, number>();
/** The last usage read that found no windows, by account/runtime/provider. Cleared by a successful read. */
const usageFailures = new Map<string, { at: number; reason: string; explicit?: boolean }>();
/** The outcome of the last usage read (not a turn's report): 'ok' or the bridge's reason code. Logs and backoff only. */
const usageReadOutcomes = new Map<string, { at: number; reason: string }>();
const runsFinished = new Map<string, number>();
const usageRefreshes = new Map<string, Promise<void>>();
/** When this process last read Codex usage (Codex usage is not part of its catalog). */
const usageReads = new Map<string, number>();
const runRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
export const CLI_USAGE_MAX_AGE_MS = 30_000;
/** Background usage reads (summary reads, sidebar refresh) re-read a plan at most this often. */
export const CLI_USAGE_REFRESH_MS = 60_000;
/** After a run, wait for bursts of runs to finish; never re-read sooner than this after the previous read. */
const CLI_USAGE_AFTER_RUN_MS = 15_000;
/**
 * Claude Code answered get_usage without limits (its usage endpoint failed or was rate limited). Asking again every
 * minute keeps that endpoint rate limited, so background reads wait this long; turns still report usage meanwhile.
 */
export const CLAUDE_USAGE_UNREPORTED_RETRY_MS = 5 * 60_000;

/** A hosted sign-in can outlive the process. Prefer live status once it has been observed. */
export function connectedCliProviders(userId: string): CliProvider[] {
  const status = cliStatus(userId);
  const providers = status.connected ? status.providers : status.runtime === 'server' && status.serverLoginAvailable ? storedPlanStatus(userId) : undefined;
  return (['claude', 'codex'] as const).filter(provider => {
    const auth = providers?.[provider];
    return auth?.installed && auth.authenticated && auth.subscription;
  });
}
/**
 * Plans listed in usage (the summary rows and the sidebar card). A status check that fails (a slow Codex
 * probe under a short timeout, a transient CLI error) used to drop that plan from the summary until the
 * next good check, so the card showed one row and grew a second one later. A failed check keeps the last
 * verified connection here, the same rule the stored status history applies; a check that succeeds and
 * reports signed out still removes it. Usage reads and turn readings use the same list, so a status poll that times
 * out (it allows 2 seconds) never leaves a listed plan's row without updates.
 */
export function usageCliProviders(userId: string): CliProvider[] {
  const live = connectedCliProviders(userId);
  const status = cliStatus(userId);
  if (!status.connected) return live;
  const stored = storedPlanStatus(userId);
  return (['claude', 'codex'] as const).filter(provider => {
    if (live.includes(provider)) return true;
    const check = status.providers?.[provider], verified = stored?.[provider];
    return !!check?.error && !!verified?.installed && verified.authenticated && verified.subscription;
  });
}
/**
 * The plan CLI for one agent. Model, effort and Fast are saved per agent: an agent whose saved model
 * belongs to another connected plan runs on that plan, so choosing it never changes any other agent.
 * Billing mode (plan or API) stays an account setting; with per_bot_binding on a Bot may choose its own (agent/binding.ts).
 */
export function agentCli(userId: string | null | undefined, botId: string | null | undefined, draftModel?: string | null): CliProvider | null {
  // per_bot_binding on (S16): a run reads the binding pinned at admission; outside a run, the Bot's own billing choice.
  const bound = userId && botId ? boundCli(userId, botId) : undefined;
  return bound !== undefined ? bound : accountAgentCli(userId, botId, draftModel);
}
/** The account rule (main): the account's plan, or another connected plan the Bot's saved model belongs to. */
export function accountAgentCli(userId: string | null | undefined, botId: string | null | undefined, draftModel?: string | null): CliProvider | null {
  const cli = selectedCli(userId);
  if (!cli || !userId) return cli;
  // Read-only settings previews can supply a draft, including null to clear the saved model.
  const model = draftModel !== undefined ? draftModel : botId
    ? (db.prepare('SELECT model FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { model: string | null } | undefined)?.model : null;
  const other: CliProvider = cli === 'codex' ? 'claude' : 'codex';
  return model?.startsWith(`${other}/`) && connectedCliProviders(userId).includes(other) ? other : cli;
}
/** The plan CLI for the current request's agent. */
export const activeCli = () => agentCli(currentUserId(), currentBotId());

/** Local observation only. Reading usage must never start a provider probe. */
export function cachedCliCatalog(userId: string, provider: CliProvider) {
  return cache.get(`${userId}:${cliRuntime(userId)}:${provider}`)?.value ?? null;
}
interface PendingCatalog {
  controller: AbortController;
  promise: Promise<ReturnType<typeof normalize>>;
  waiters: number;
  settled: boolean;
  forced: boolean;
  invalidated?: boolean;
}
const pending = new Map<string, PendingCatalog>();

/** Saving: a plan model id must be in that plan's known catalog. Unknown catalogs are checked again at run time. */
export async function planModelAllowed(userId: string, model: string): Promise<boolean> {
  const provider = (['codex', 'claude'] as const).find(p => model.startsWith(`${p}/`));
  if (!provider || model === `${provider}/default`) return true;
  return (await lookupPlanModel(userId, provider, model, AbortSignal.timeout(3_000))).status !== 'not-offered';
}

export interface PlanModelLookup {
  info?: ReturnType<typeof normalize>['models'][number];
  status: 'available' | 'not-offered' | 'unknown';
  reason?: 'not-on-plan' | 'catalog-unavailable' | 'usage-limit';
}

/** Display-only readers inside transactions cannot probe. An incomplete list proves no absence. */
export function cachedPlanModel(userId: string, provider: CliProvider, modelId: string): PlanModelLookup {
  const catalog = cachedCliCatalog(userId, provider);
  const info = catalog?.complete && !catalog.stale ? catalog.models.find(m => m.id === catalogModelId(provider, modelId, catalog)) : undefined;
  return info ? { status: 'available', info } : { status: 'unknown', reason: 'catalog-unavailable' };
}

/** Only a successful, complete fresh read can establish that a plan does not offer a model. */
export async function lookupPlanModel(userId: string, provider: CliProvider, modelId: string, signal?: AbortSignal): Promise<PlanModelLookup> {
  const unknown = (error?: unknown): PlanModelLookup => ({ status: 'unknown', reason:
    classifyFailure(error, { provider, billing: 'plan' }).cause === 'usage_limit' ? 'usage-limit' : 'catalog-unavailable' });
  if (signal?.aborted) return unknown();
  const key = `${userId}:${cliRuntime(userId)}:${provider}`;
  let failure: unknown;
  try {
    const catalog = await cliModelCatalog(userId, provider, signal);
    const info = catalog.models.find(m => m.id === catalogModelId(provider, modelId, catalog));
    if (catalog.complete && !catalog.stale && info && !signal?.aborted) return { status: 'available', info };
  } catch (error) { failure = error; }
  if (signal?.aborted) return unknown();
  let forced = forcedReads.get(key);
  if (!forced || (forced.request.settled && Date.now() - forced.at >= LOOKUP_REFRESH_MS)) {
    const request: PendingCatalog = { controller: new AbortController(), promise: null!, waiters: 0, settled: false, forced: true };
    request.promise = cliCatalog(userId, provider, true, request.controller.signal).finally(() => { request.settled = true; });
    forced = { at: Date.now(), request };
    if (forcedReads.size >= 200) {
      for (const [entryKey, entry] of forcedReads) {
        if (entry.request.settled && Date.now() - entry.at >= LOOKUP_REFRESH_MS) forcedReads.delete(entryKey);
      }
    }
    forcedReads.set(key, forced);
  }
  try {
    const catalog = await waitForCatalog(forced.request, signal);
    if (signal?.aborted || forced.request.controller.signal.aborted || !catalog.complete || catalog.stale
      || cache.get(key)?.value !== catalog) return unknown(failure);
    const info = catalog.models.find(m => m.id === catalogModelId(provider, modelId, catalog));
    return info ? { status: 'available', info } : { status: 'not-offered', reason: 'not-on-plan' };
  } catch (error) { return unknown(error); }
}

/** Saved defaults and explicit picker IDs must resolve identically for metadata and generation. */
export function catalogModelId(provider: CliProvider, requested: string, catalog: { defaultModel: string | null }): string {
  return requested === `${provider}/default` ? catalog.defaultModel ?? requested : requested;
}

/** Picker rows for a plan's raw catalog models (shared by the active and the other connected plans). */
export function normalizedPlanModels(provider: CliProvider, models: (Omit<z.infer<typeof schema>['models'][number], 'efforts' | 'defaultEffort'> & { efforts: string[]; defaultEffort: string | null })[]) {
  return models.map(m => normalizeModelEfforts({ ...m, ...(m.fast || m.fastTier ? { fast: true } : {}), short: m.name, author: provider === 'codex' ? 'openai' : 'anthropic', reasoning: m.efforts.length > 0, context: 0, price: null, billing: 'plan' as const }));
}

function normalize(raw: unknown, provider: CliProvider) {
  const data = schema.parse(raw);
  if (data.models.some(m => !m.id.startsWith(`${provider}/`) || !/^[a-zA-Z0-9][a-zA-Z0-9._:[\]-]{0,119}$/.test(m.id.slice(provider.length + 1)))) throw new Error('Invalid subscription model catalog.');
  // Older bridges send Claude's alias label as is. Prefer the exact model it resolves to.
  const alias = data.models.find(m => m.id === `${provider}/default` && /^default\b/i.test(m.name));
  if (alias) {
    const same = alias.resolvedModel ? data.models.find(m => m !== alias && m.resolvedModel === alias.resolvedModel) : undefined;
    if (same) { data.models = data.models.filter(m => m !== alias); if (data.defaultModel === alias.id) data.defaultModel = same.id; }
    else alias.name = provider === 'claude' ? 'Claude Code default' : 'Codex CLI default';
  }
  if (data.defaultModel && !data.models.some(m => m.id === data.defaultModel)) data.defaultModel = null;
  const complete = provider === 'claude' || (data.complete ?? (data.models.length > 0 && data.models.some(m => m.id !== 'codex/default')));
  return { ...data, complete, models: normalizedPlanModels(provider, data.models) };
}

/** Never share an account's capabilities or quota with another account/runtime. */
export async function cliCatalog(userId: string, provider: CliProvider, force = false, signal?: AbortSignal) {
  return selectedCatalog(userId, provider, force, signal, CLI_USAGE_MAX_AGE_MS);
}

/** Passive UI reads share the existing account/runtime cache and never wait on a full CLI probe. */
export async function cliDisplayCatalog(userId: string, provider: CliProvider) {
  const key = `${userId}:${cliRuntime(userId)}:${provider}`;
  const hit = cache.get(key);
  const display = (value: ReturnType<typeof normalize>, stale: boolean) => ({
    ...(!value.complete ? lastComplete.get(key) ?? value : value),
    complete: value.complete && !value.stale, stale: stale || value.stale || !value.complete,
  });
  // The display waiter owns no cancellation signal. A short HTTP read or a
  // remount must not kill the account's cold CLI probe before it can cache data.
  const refresh = cliCatalog(userId, provider);
  if (hit) {
    void refresh.catch(() => {});
    return display(hit.value, Date.now() - hit.at >= CLI_USAGE_MAX_AGE_MS || pending.has(key));
  }
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      refresh.then(value => display(value, false), error => {
        const previous = lastComplete.get(key);
        if (previous) return { ...previous, complete: false, stale: true };
        throw error;
      }),
      new Promise<ReturnType<typeof normalize> & { stale: boolean }>(resolve => {
        timer = setTimeout(() => resolve({ ...(lastComplete.get(key) ?? normalize({ complete: false, models: [], defaultModel: null, plan: null,
          usage: { available: false, checkedAt: 0, windows: [] } }, provider)), complete: false, stale: true }), 200);
      }),
    ]);
  } finally { clearTimeout(timer!); }
}

/** Generation needs capabilities, not fresh quota. Auth is still checked by every generation. */
export async function cliModelCatalog(userId: string, provider: CliProvider, signal?: AbortSignal) {
  return selectedCatalog(userId, provider, false, signal, 5 * 60_000);
}

async function selectedCatalog(userId: string, provider: CliProvider, force: boolean, signal: AbortSignal | undefined, maxAgeMs: number) {
  const changed = () => new Error('The model connection changed. Refresh the model picker.');
  // The account's plan, or another connected plan an agent runs on.
  // per_bot_binding on: a run pinned to this plan may read it while the account itself is on API.
  const usable = () => selectedCli(userId) === provider || (!!selectedCli(userId) && connectedCliProviders(userId).includes(provider)) || boundToPlan(userId, provider);
  if (!usable()) throw changed();
  const value = await loadCatalog(userId, provider, force, signal, maxAgeMs);
  if (!usable()) throw changed();
  return value;
}

/** The last real plan-usage reading for this account's current runner. */
export function cliUsageObservation(userId: string, provider: CliProvider): CliUsageObservation | null {
  return usageObservation(userId, cliRuntime(userId), provider);
}

/**
 * How a bridge's reason code for an empty usage read is shown. Only the CLI saying plan limits do not apply
 * (Claude `rate_limits_available: false`, a Codex login that is not ChatGPT) is not-shared. Limits the CLI could
 * not fetch yet (not-reported, no-windows) are no reading yet: null, shown as "Awaiting update", never 0.
 */
export function usageFailureState(reason: string): 'not-shared' | 'read-failed' | 'bridge-outdated' | null {
  if (reason === 'not-available') return 'not-shared';
  if (reason === 'not-reported' || reason === 'no-windows') return null;
  return reason === 'bridge-outdated' ? 'bridge-outdated' : 'read-failed';
}

/** Why no reading exists: the plan does not share limits, or the last read failed. Null while none was attempted or none arrived yet. */
export function cliUsageFailure(userId: string, provider: CliProvider): 'not-shared' | 'read-failed' | 'bridge-outdated' | null {
  const failure = usageFailures.get(`${userId}:${cliRuntime(userId)}:${provider}`);
  return failure ? usageFailureState(failure.reason) : null;
}

/** Latest failed attempt, separate from the timestamp of the last successful reading. */
export function cliUsageLastCheck(userId: string, provider: CliProvider) {
  const failure = usageFailures.get(`${userId}:${cliRuntime(userId)}:${provider}`);
  if (!failure || (!failure.explicit && cliUsageObservation(userId, provider))) return;
  const reason = usageFailureState(failure.reason);
  if (!reason && !failure.explicit) return;
  return { checkedAt: failure.at, reason: reason ?? 'not-reported' as const };
}

/**
 * Sidebars share the account/runtime/provider catalog and its pending request with the model picker.
 * A read is due when none was made by this process (a restart), when the last one is older than
 * CLI_USAGE_REFRESH_MS, when a reported window has reset or the reading stopped being current, or when a run
 * finished after it. Failures back off for CLI_USAGE_MAX_AGE_MS; a Claude answer without limits for
 * CLAUDE_USAGE_UNREPORTED_RETRY_MS (its turns still report usage). Claude reads through its catalog (`get_usage`);
 * Codex through its own usage read (`codex app-server` → `account/rateLimits/read`), never through the catalog.
 */
export function refreshCliUsage(userId: string, reportUpdated: () => void, force = false): Promise<void> {
  // The plans the usage rows list: a status check that failed (timed out) keeps its last verified connection, so
  // one slow `claude auth status` never stops Claude's usage from being read (FIX-H).
  return Promise.all(usageCliProviders(userId).map(provider => {
    // Concurrent callers share one read per provider; a slow Codex read never holds up Claude's.
    const key = `${userId}:${cliRuntime(userId)}:${provider}`;
    let refresh = usageRefreshes.get(key);
    if (!refresh) {
      const current = readProviderUsage(userId, provider, force ? () => {} : reportUpdated, force).finally(() => { if (usageRefreshes.get(key) === current) usageRefreshes.delete(key); });
      usageRefreshes.set(key, refresh = current);
    }
    return refresh.then(() => {
      if (force) {
        // A manual refresh can join an ordinary probe already in flight.
        const failure = usageFailures.get(key);
        if (failure) failure.explicit = true;
        reportUpdated();
      }
    });
  })).then(() => {});
}

async function readProviderUsage(userId: string, provider: CliProvider, reportUpdated: () => void, force: boolean): Promise<void> {
  const runtime = cliRuntime(userId);
  const key = `${userId}:${runtime}:${provider}`;
  const at = Date.now();
  // Claude's last read is its catalog; Codex keeps its own read time.
  const last = provider === 'codex' ? usageReads.get(key) : cache.get(key)?.at;
  const observation = usageObservation(userId, runtime, provider);
  const boundaries = observation ? [observation.checkedAt + CLI_USAGE_CURRENT_MS, ...observation.windows.map(window => window.resetsAt ?? 0)] : [];
  const crossed = last !== undefined && boundaries.some(boundary => last < boundary && boundary <= at);
  if (crossed) { invalidatePlanModelCatalog(userId, provider); usageRetries.delete(key); }
  const revision = revisions.get(key);
  if (!force && at < (usageRetries.get(key) ?? 0)) return;
  const ranSince = last !== undefined && (runsFinished.get(key) ?? 0) > last;
  if (!force && last !== undefined && at - last < CLI_USAGE_REFRESH_MS && !crossed && !ranSince) return;
  const outcome = usageReadOutcomes.get(key);
  if (!force && provider === 'claude' && outcome?.reason === 'not-reported' && at - outcome.at < CLAUDE_USAGE_UNREPORTED_RETRY_MS) return;
  try {
    if (provider === 'codex') await loadCodexUsage(userId, runtime, revision);
    else await loadCatalog(userId, provider, force || last !== undefined, undefined, CLI_USAGE_REFRESH_MS);
    reportUpdated();
  } catch (error) {
    if (revisions.get(key) === revision) {
      if (provider === 'codex') rememberRead(key);
      if (usageRetries.size >= 200) usageRetries.delete(usageRetries.keys().next().value!);
      usageRetries.set(key, Date.now() + CLI_USAGE_MAX_AGE_MS);
      const firstFailure = !usageFailures.has(key) && !usageObservation(userId, runtime, provider);
      const reason = (error as { code?: unknown })?.code === 'bridge-outdated' ? 'bridge-outdated' : 'read-failed';
      usageFailures.set(key, { at: Date.now(), reason });
      if (firstFailure || force) {
        console.warn(`[usage] ${provider} plan usage read failed (${runtime}): ${reason}`);
        reportUpdated();
      }
    }
  }
}

const codexUsageSchema = schema.shape.usage.extend({ plan: z.string().max(160).nullable().optional() });
function rememberRead(key: string) {
  if (usageReads.size >= 500) usageReads.delete(usageReads.keys().next().value!);
  usageReads.set(key, Date.now());
}

/** One Codex usage read through the account's own signed-in CLI. No prompt or turn is sent. */
async function loadCodexUsage(userId: string, runtime: CliRuntime, revision: number | undefined) {
  const key = `${userId}:${runtime}:codex`;
  const raw = await cliRequest(userId, 'usage', { provider: 'codex' }, 30_000);
  const usage = codexUsageSchema.parse(raw);
  if (cliRuntime(userId) !== runtime || revisions.get(key) !== revision || !usageCliProviders(userId).includes('codex')) throw new Error('The model connection changed.');
  rememberRead(key);
  usageRetries.delete(key);
  recordUsage(userId, runtime, 'codex', usage.plan ?? null, usage);
}

const turnUsageSchema = schema.shape.usage.extend({ source: z.literal('turn').optional() });
/**
 * Claude's plan windows as it reported them during a finished turn (stream-json `rate_limit_event`, from that
 * turn's own response headers). The latest readable one becomes the persisted reading. Returns whether it did.
 */
export function recordCliTurnUsage(userId: string, provider: CliProvider, planUsage: unknown): boolean {
  if (provider !== 'claude' || planUsage === undefined || planUsage === null) return false;
  const parsed = turnUsageSchema.safeParse(planUsage);
  if (!parsed.success || !parsed.data.available || !parsed.data.windows.length) return false;
  const runtime = cliRuntime(userId);
  // The turn itself ran on this signed-in plan. Only a check that succeeded and found it signed out drops it; a check
  // that failed or timed out (the status poll allows 2 seconds) must not discard the turn's reading (FIX-H).
  if (!usageCliProviders(userId).includes(provider)) return false;
  const key = `${userId}:${runtime}:${provider}`;
  const plan = cache.get(key)?.value.plan ?? usageObservation(userId, runtime, provider)?.plan ?? null;
  recordUsage(userId, runtime, provider, plan, parsed.data, 'turn');
  return true;
}

/**
 * A finished generation used the plan, so its usage changed. A Claude turn that reported its plan windows is
 * recorded at once; Swarm still re-reads in the background once runs settle (get_usage also lists per-model weekly
 * windows). The read sends no prompt: Claude's `get_usage` control request, Codex's `account/rateLimits/read`.
 */
export function noteCliRunFinished(userId: string, provider: CliProvider, reportUpdated: () => void, planUsage?: unknown) {
  const key = `${userId}:${cliRuntime(userId)}:${provider}`;
  try { if (recordCliTurnUsage(userId, provider, planUsage)) reportUpdated(); } catch { /* the background read still runs */ }
  runsFinished.set(key, Date.now());
  if (runsFinished.size > 500) runsFinished.delete(runsFinished.keys().next().value!);
  if (runRefreshTimers.has(key)) return;
  const last = (provider === 'codex' ? usageReads.get(key) : cache.get(key)?.at) ?? 0;
  // Outside the run's scope: the run has ended, and its cancellation must not suppress this update.
  withRun(undefined, () => {
    const timer = setTimeout(() => {
      runRefreshTimers.delete(key);
      // Background only: a failure here (including a closed database at shutdown) must never escape.
      try { void refreshCliUsage(userId, reportUpdated).catch(() => {}); } catch { /* the next summary read retries */ }
    }, Math.max(2_000, CLI_USAGE_AFTER_RUN_MS - (Date.now() - last)));
    timer.unref?.();
    runRefreshTimers.set(key, timer);
  });
}

async function loadCatalog(userId: string, provider: CliProvider, force: boolean, signal: AbortSignal | undefined, maxAgeMs: number): Promise<ReturnType<typeof normalize>> {
  if (signal?.aborted) throw new Error('CLI request cancelled.');
  const runtime = cliRuntime(userId);
  const key = `${userId}:${runtime}:${provider}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < (hit.value.complete ? maxAgeMs : Math.min(maxAgeMs, DEGRADED_TTL_MS))) return hit.value;
  let entry = pending.get(key);
  if (force && entry && !entry.forced && !entry.controller.signal.aborted) {
    // A shared ordinary read does not satisfy a request to refresh bundled discovery.
    try { await waitForCatalog(entry, signal); }
    catch (error) { if (signal?.aborted) throw error; }
    return loadCatalog(userId, provider, true, signal, maxAgeMs);
  }
  if (!entry || entry.controller.signal.aborted) {
    const revision = revisions.get(key);
    const next: PendingCatalog = { controller: new AbortController(), promise: null!, waiters: 0, settled: false, forced: force };
    next.promise = (async () => {
      const timeoutMs = provider === 'codex' ? 45_000 : 30_000;
      const deadline = setTimeout(() => next.controller.abort(), timeoutMs);
      let raw: unknown;
      try { raw = await cliRequest(userId, 'catalog', { provider, ...(provider === 'codex' && force ? { refreshModels: true } : {}) }, timeoutMs, next.controller.signal); }
      finally { clearTimeout(deadline); }
      const value = normalize(raw, provider);
      next.controller.signal.throwIfAborted();
      if (cliRuntime(userId) !== runtime || revisions.get(key) !== revision
        || (selectedCli(userId) !== provider && !usageCliProviders(userId).includes(provider) && !boundToPlan(userId, provider))) throw new Error('The model connection changed. Refresh the model picker.');
      if (next.invalidated) return { ...value, stale: true };
      if (cache.size >= 200) cache.delete(cache.keys().next().value!);
      if (value.stale) cache.delete(key);
      else cache.set(key, { at: Date.now(), value });
      if (value.complete && !value.stale) {
        if (lastComplete.size >= 200) lastComplete.delete(lastComplete.keys().next().value!);
        lastComplete.set(key, value);
      }
      usageRetries.delete(key);
      // Codex usage is not in its catalog (exec-only); it has its own read.
      if (provider === 'claude') recordUsage(userId, runtime, provider, value.plan, value.usage);
      return value;
    })().finally(() => {
      next.settled = true;
      if (pending.get(key) === next) pending.delete(key);
    });
    pending.set(key, next);
    entry = next;
  }
  return waitForCatalog(entry, signal);
}

/** Cancelling one bot must not cancel another bot's shared metadata request. */
function waitForCatalog(entry: PendingCatalog, signal?: AbortSignal) {
  entry.waiters++;
  return new Promise<ReturnType<typeof normalize>>((resolve, reject) => {
    let finished = false;
    const finish = (error?: unknown, value?: ReturnType<typeof normalize>) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      if (--entry.waiters === 0 && !entry.settled) entry.controller.abort();
      if (error) reject(error); else resolve(value!);
    };
    const abort = () => finish(new Error('CLI request cancelled.'));
    entry.promise.then(value => finish(undefined, value), error => finish(error));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Only a reading with windows replaces the persisted one. An empty read keeps it and records why. */
function recordUsage(userId: string, runtime: CliRuntime, provider: CliProvider, plan: string | null, usage: z.infer<typeof schema>['usage'], source: 'read' | 'turn' = 'read') {
  const key = `${userId}:${runtime}:${provider}`;
  if (usage.available && usage.windows.length) {
    usageFailures.delete(key);
    if (source === 'read') noteReadOutcome(key, 'ok');
    // The bridge's clock may differ; never date a reading later than its arrival.
    const now = Date.now();
    const checkedAt = usage.checkedAt > 0 && usage.checkedAt <= now ? usage.checkedAt : now;
    saveUsageObservation(userId, runtime, provider, { checkedAt, plan, windows: usage.windows });
    return;
  }
  const reason = usage.reason ?? 'no-windows';
  if (usageFailures.size >= 500) usageFailures.delete(usageFailures.keys().next().value!);
  usageFailures.set(key, { at: Date.now(), reason });
  // Once per change of outcome, not on every poll. No account data or token: provider, runner and the bridge's reason code only.
  if (noteReadOutcome(key, reason)) console.warn(`[usage] ${provider} plan usage unreadable (${runtime}): ${reason.replace(/[^a-z-]/g, '').slice(0, 40)}`);
}

/** Records a usage read's outcome. True when it differs from the previous read's. */
function noteReadOutcome(key: string, reason: string) {
  const changed = usageReadOutcomes.get(key)?.reason !== reason;
  if (usageReadOutcomes.size >= 500 && !usageReadOutcomes.has(key)) usageReadOutcomes.delete(usageReadOutcomes.keys().next().value!);
  usageReadOutcomes.set(key, { at: Date.now(), reason });
  return changed;
}

function clearCatalogEntry(key: string, keepUsage = false) {
  const request = pending.get(key);
  // A pending Codex usage read must not land after a sign-out either.
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  cache.delete(key);
  lastComplete.delete(key);
  forcedReads.get(key)?.request.controller.abort();
  forcedReads.delete(key);
  usageRetries.delete(key);
  pending.delete(key);
  usageReads.delete(key);
  if (!keepUsage) {
    const parts = key.split(':');
    const provider = parts.pop() as CliProvider, runtime = parts.pop() as CliRuntime;
    const userId = parts.join(':');
    usageFailures.delete(key);
    usageReadOutcomes.delete(key);
    runsFinished.delete(key);
    clearUsageObservation(userId, runtime, provider);
  }
  return request;
}

/** Retry after a plan limit or reset without discarding the last real usage observation. */
export function invalidatePlanModelCatalog(userId: string, provider: CliProvider) {
  const key = `${userId}:${cliRuntime(userId)}:${provider}`;
  cache.delete(key);
  // Existing waiters may finish, but their pre-invalidation result cannot refill the cache.
  const request = pending.get(key);
  if (request) request.invalidated = true;
  pending.delete(key);
  forcedReads.delete(key);
}

onHoldCleared(invalidatePlanModelCatalog);

/** Generation failures must not leave catalog decisions from around a limit in place. */
export function noteCliModelFailure(userId: string, provider: CliProvider, error: unknown) {
  const { cause } = classifyFailure(error, { provider, billing: 'plan' });
  if (cause === 'usage_limit' || cause === 'rate_limit' || cause === 'transient') invalidatePlanModelCatalog(userId, provider);
}

/**
 * Credential changes (sign-in, sign-out, disconnect, pairing revoked) also remove the usage reading.
 * `keepUsage` only drops this process's catalog, as when a computer bridge goes offline or the process restarts.
 */
export function clearCliCatalog(userId: string, { keepUsage = false } = {}) {
  for (const runtime of ['server', 'bridge'] as const) {
    for (const provider of ['claude', 'codex'] as const) clearCatalogEntry(`${userId}:${runtime}:${provider}`, keepUsage);
  }
}

/** Observe verified connection changes without changing sign-in or credential handling. */
export function invalidateSignedOutCliCatalogs(userId: string, runtime: CliRuntime, providers: CliProviders) {
  for (const provider of ['claude', 'codex'] as const) {
    const auth = providers[provider];
    const key = `${userId}:${runtime}:${provider}`;
    if (signedIn.size >= 500 && !signedIn.has(key)) signedIn.delete(signedIn.keys().next().value!);
    if (!auth.error && auth.installed && auth.authenticated && auth.subscription) {
      if (signedIn.get(key) === false) clearCatalogEntry(key, true)?.controller.abort();
      signedIn.set(key, true);
    }
    // An unauthenticated result with an error may only mean the status check failed.
    if (!auth.subscription && (auth.authenticated || !auth.error)) {
      signedIn.set(key, false);
      clearCatalogEntry(key)?.controller.abort();
    }
  }
}
