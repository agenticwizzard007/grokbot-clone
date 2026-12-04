import { normalizeModelEfforts } from '../lib/model-efforts.js';
import { z } from 'zod';
import { cliRequest, cliStatus, type CliProviders } from './bridge.js';
import { cliRuntime, selectedCli, type CliProvider, type CliRuntime } from './store.js';
import { storedPlanStatus } from './status-history.js';
import { db } from '../db.js';
import { currentBotId, currentUserId } from '../usage-context.js';

const effort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const schema = z.object({
  models: z.array(z.object({ id: z.string().max(130), name: z.string().max(160), resolvedModel: z.string().max(120).optional(), efforts: z.array(effort), defaultEffort: effort.nullable(), vision: z.boolean(),
    // Fast is only offered when the CLI reports it: Claude's supportsFastMode, Codex's advertised Fast tier.
    fast: z.boolean().optional(), fastTier: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).optional() })).max(1000),
  defaultModel: z.string().nullable(), plan: z.string().max(160).nullable(),
  usage: z.object({ available: z.boolean(), checkedAt: z.number().finite(), windows: z.array(z.object({ label: z.string().max(700), usedPercent: z.number().finite().min(0), resetsAt: z.number().finite().nullable() })).max(100) }),
});
const revisions = new Map<string, number>();
const cache = new Map<string, { at: number; value: ReturnType<typeof normalize> }>();
const usageRetries = new Map<string, number>();
export const CLI_USAGE_MAX_AGE_MS = 30_000;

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
 * The plan CLI for one agent. Model, effort and Fast are saved per agent: an agent whose saved model
 * belongs to another connected plan runs on that plan, so choosing it never changes any other agent.
 * Billing mode (plan or API) stays an account setting.
 */
export function agentCli(userId: string | null | undefined, botId: string | null | undefined): CliProvider | null {
  const cli = selectedCli(userId);
  if (!cli || !userId || !botId) return cli;
  const model = (db.prepare('SELECT model FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { model: string | null } | undefined)?.model;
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
}
const pending = new Map<string, PendingCatalog>();

/** Saving: a plan model id must be in that plan's known catalog. Unknown catalogs are checked again at run time. */
export function planModelAllowed(userId: string, model: string): boolean {
  const provider = (['codex', 'claude'] as const).find(p => model.startsWith(`${p}/`));
  if (!provider || model === `${provider}/default`) return true;
  const catalog = cachedCliCatalog(userId, provider);
  return !catalog || catalog.models.some(m => m.id === model);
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
  return { ...data, models: normalizedPlanModels(provider, data.models) };
}

/** Never share an account's capabilities or quota with another account/runtime. */
export async function cliCatalog(userId: string, provider: CliProvider, force = false, signal?: AbortSignal) {
  return selectedCatalog(userId, provider, force, signal, CLI_USAGE_MAX_AGE_MS);
}

/** Passive UI reads share the existing account/runtime cache and never wait on a full CLI probe. */
export async function cliDisplayCatalog(userId: string, provider: CliProvider) {
  const key = `${userId}:${cliRuntime(userId)}:${provider}`;
  const hit = cache.get(key);
  // The display waiter owns no cancellation signal. A short HTTP read or a
  // remount must not kill the account's cold CLI probe before it can cache data.
  const refresh = cliCatalog(userId, provider);
  if (hit) {
    void refresh.catch(() => {});
    return { ...hit.value, stale: Date.now() - hit.at >= CLI_USAGE_MAX_AGE_MS || pending.has(key) };
  }
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      refresh.then(value => ({ ...value, stale: false })),
      new Promise<ReturnType<typeof normalize> & { stale: boolean }>(resolve => {
        timer = setTimeout(() => resolve({ ...normalize({ models: [], defaultModel: null, plan: null,
          usage: { available: false, checkedAt: 0, windows: [] } }, provider), stale: true }), 200);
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
  const usable = () => selectedCli(userId) === provider || (!!selectedCli(userId) && connectedCliProviders(userId).includes(provider));
  if (!usable()) throw changed();
  const value = await loadCatalog(userId, provider, force, signal, maxAgeMs);
  if (!usable()) throw changed();
  return value;
}

/** Sidebars share the account/runtime/provider catalog and its pending request with the model picker. */
export async function refreshCliUsage(userId: string, reportUpdated: () => void): Promise<void> {
  await Promise.all(connectedCliProviders(userId).map(async provider => {
    // The exec-only Codex catalog checks login status and has no quota probe.
    if (provider === 'codex') return;
    const key = `${userId}:${cliRuntime(userId)}:${provider}`;
    const revision = revisions.get(key);
    const at = Date.now();
    const hit = cache.get(key);
    if (at < (usageRetries.get(key) ?? 0)) return;
    const expired = hit?.value.usage.available && [hit.value.usage.checkedAt + CLI_USAGE_MAX_AGE_MS,
      ...hit.value.usage.windows.map(window => window.resetsAt ?? 0)].some(boundary => hit.at < boundary && boundary <= at);
    if (hit && at - hit.at < CLI_USAGE_MAX_AGE_MS && !expired) return;
    try {
      const report = await loadCatalog(userId, provider, !!expired, undefined, CLI_USAGE_MAX_AGE_MS);
      if (report.usage.available || hit?.value.usage.available) reportUpdated();
    } catch {
      if (revisions.get(key) === revision) {
        if (usageRetries.size >= 200) usageRetries.delete(usageRetries.keys().next().value!);
        usageRetries.set(key, Date.now() + CLI_USAGE_MAX_AGE_MS);
      }
    }
  }));
}

async function loadCatalog(userId: string, provider: CliProvider, force: boolean, signal: AbortSignal | undefined, maxAgeMs: number) {
  if (signal?.aborted) throw new Error('CLI request cancelled.');
  const runtime = cliRuntime(userId);
  const key = `${userId}:${runtime}:${provider}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < maxAgeMs) return hit.value;
  let entry = pending.get(key);
  if (!entry || entry.controller.signal.aborted) {
    const revision = revisions.get(key);
    const next: PendingCatalog = { controller: new AbortController(), promise: null!, waiters: 0, settled: false };
    next.promise = (async () => {
      const deadline = setTimeout(() => next.controller.abort(), 30_000);
      let raw: unknown;
      try { raw = await cliRequest(userId, 'catalog', { provider }, 30_000, next.controller.signal); }
      finally { clearTimeout(deadline); }
      const value = normalize(raw, provider);
      if (cliRuntime(userId) !== runtime || revisions.get(key) !== revision
        || (selectedCli(userId) !== provider && !connectedCliProviders(userId).includes(provider))) throw new Error('The model connection changed. Refresh the model picker.');
      if (cache.size >= 200) cache.delete(cache.keys().next().value!);
      cache.set(key, { at: Date.now(), value });
      usageRetries.delete(key);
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

function clearCatalogEntry(key: string) {
  const request = pending.get(key);
  if (request || cache.has(key) || usageRetries.has(key)) revisions.set(key, (revisions.get(key) ?? 0) + 1);
  cache.delete(key);
  usageRetries.delete(key);
  pending.delete(key);
  return request;
}

export function clearCliCatalog(userId: string) {
  for (const runtime of ['server', 'bridge'] as const) {
    for (const provider of ['claude', 'codex'] as const) clearCatalogEntry(`${userId}:${runtime}:${provider}`);
  }
}

/** A verified sign-out or switch to API credentials invalidates the corresponding profile's catalog. */
export function invalidateSignedOutCliCatalogs(userId: string, runtime: CliRuntime, providers: CliProviders) {
  for (const provider of ['claude', 'codex'] as const) {
    const auth = providers[provider];
    // An unauthenticated result with an error may only mean the status check failed.
    if (!auth.subscription && (auth.authenticated || !auth.error)) {
      clearCatalogEntry(`${userId}:${runtime}:${provider}`)?.controller.abort();
    }
  }
}
