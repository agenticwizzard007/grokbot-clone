import { isTenant } from './deployment.js';
import { tenantMeteringEnabled } from './runtime/meter-contract.js';
import { llmProvider } from './lib/llm.js';
import { openrouterConnection, personalOpenRouterKey, usesPersonalOpenRouter } from './providers/openrouter.js';
import { selectedCli } from './cli/store.js';
import { refreshCliUsage } from './cli/catalog.js';
import { Hono } from 'hono';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { hub } from './lib/hub.js';
import { sha256 } from './lib/ids.js';
import { dailyUsage } from './messaging/signup.js';
import { canManageServer } from './settings.js';
import { usageCsv, usageReport, usageTimezone, type UsageRange } from './usage.js';
import { vmRates } from './usage-vm.js';
import { OPENROUTER_USAGE_MAX_AGE_MS, planUsageSummary } from './plan-usage.js';

/**
 * /api/usage: the AI usage monitor. Everyone sees their own usage; the server's owner (who pays
 * the provider, BYOK) can also see every account and the provider account's own figures.
 */
export const usageApi = new Hono<AuthVars>();
usageApi.use('*', requireUser);

const RANGES: UsageRange[] = ['today', '7d', '30d', 'month'];
const parseRange = (v: string | undefined): UsageRange => (RANGES.includes(v as UsageRange) ? (v as UsageRange) : '30d');

usageApi.get('/summary', async (c) => {
  c.header('Cache-Control', 'no-store');
  const user = c.get('user');
  const personal = openrouterConnection(user.id);
  const hash = personal?.encrypted_key ? personal.key_hash : canManageServer(user) && env.openrouterKey ? sha256(env.openrouterKey) : null;
  const cached = hash ? providerCache.get(hash)?.report : undefined;
  const summary = planUsageSummary(user.id, Date.now(), 'account', cached && { checkedAt: cached.checkedAt, ...cached.body.openrouter });
  if (usageRefreshes.has(user.id)) summary.refreshing = true;
  // A missing or due plan reading is fetched in the background; its usage event re-reads this summary.
  void refreshCliUsage(user.id, () => hub.emit(user.id, { type: 'usage' })).catch(() => {});
  if (isTenant && tenantMeteringEnabled()) {
    try { return c.json(await (await import('./runtime/tenant-meter.js')).tenantAllowanceSummary(summary)); }
    catch { return c.json({ error: 'Monthly allowance is temporarily unavailable.' }, 503); }
  }
  return c.json(summary);
});

const usageRefreshes = new Map<string, Promise<void>>();
const forcedRefreshUntil = new Map<string, number>();
const FORCED_REFRESH_COOLDOWN_MS = 10_000;
usageApi.post('/connections/refresh', (c) => {
  c.header('Cache-Control', 'no-store');
  const user = c.get('user');
  const force = c.req.query('force') === '1', now = Date.now();
  if (force && now < (forcedRefreshUntil.get(user.id) ?? 0)) return c.json({ ok: true }, 202);
  const pending = usageRefreshes.get(user.id);
  if (!pending || force) {
    if (force) {
      for (const [id, until] of forcedRefreshUntil) if (until <= now) forcedRefreshUntil.delete(id);
      forcedRefreshUntil.set(user.id, now + FORCED_REFRESH_COOLDOWN_MS);
    }
    const publish = () => hub.emit(user.id, { type: 'usage' });
    const providerRefresh = pending ?? refreshOpenRouterUsage(user).then(updated => { if (updated) publish(); });
    const refresh = Promise.allSettled([refreshCliUsage(user.id, publish, force), providerRefresh]).then(() => {
      if (usageRefreshes.get(user.id) === refresh) usageRefreshes.delete(user.id);
    });
    usageRefreshes.set(user.id, refresh);
  }
  return c.json({ ok: true }, 202);
});

usageApi.get('/', (c) => {
  const user = c.get('user');
  const owner = canManageServer(user);
  const scope = c.req.query('scope') === 'all' && owner ? 'all' : 'me';
  const report = usageReport(scope === 'all' ? null : user.id, parseRange(c.req.query('range')), usageTimezone(user.id, c.req.query('tz')));
  const daily = dailyUsage(user.id, report.range.to);
  return c.json({
    ...report,
    scope,
    canSeeAll: owner,
    canSeeProvider: owner || usesPersonalOpenRouter(user.id) || !!selectedCli(user.id),
    provider: llmProvider(),
    computerProvider: env.computerProvider,
    computerRates: vmRates(),
    // Free plan (accounts that signed up by text): a daily message allowance that resets at midnight UTC.
    limits: { dailyMessages: daily.limit > 0 ? { used: daily.used, limit: daily.limit, resetsAt: daily.resetsAt } : null },
  });
});

// ---------- personal provider usage, or shared defaults for the owner ----------

function openRouterKeyReport(data: any) {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    provider: llmProvider(),
    openrouter: {
      label: typeof data.label === 'string' ? data.label : null,
      usage: { today: n(data.usage_daily), week: n(data.usage_weekly), month: n(data.usage_monthly), allTime: n(data.usage) },
      byokUsage: { today: n(data.byok_usage_daily), month: n(data.byok_usage_monthly) },
      limit: n(data.limit),
      limitRemaining: n(data.limit_remaining),
      limitReset: typeof data.limit_reset === 'string' ? data.limit_reset : null,
      budgets: Array.isArray(data.budgets)
        ? data.budgets.map((b: any) => ({ scope: String(b.scope ?? ''), limitUsd: n(b.limit_usd), spendUsd: n(b.spend_usd), remainingUsd: n(b.remaining_usd), resetInterval: b.reset_interval ?? null, resetsAt: b.resets_at ?? null }))
        : [],
      freeTier: data.is_free_tier === true,
    },
    note: 'From OpenRouter: everything this key spent, including use outside Swarm. Credits are US dollars.',
  };
}

type ProviderReport = { checkedAt: number; body: ReturnType<typeof openRouterKeyReport> };
type ProviderResult = { report: ProviderReport } | { status: number };
type ProviderCacheEntry = { report?: ProviderReport; pending?: Promise<ProviderResult>; retryAt?: number };
const providerCache = new Map<string, ProviderCacheEntry>();

function openRouterReportFresh(entry: ProviderCacheEntry | undefined) {
  return !!entry?.report && Date.now() - entry.report.checkedAt < OPENROUTER_USAGE_MAX_AGE_MS;
}

function readOpenRouterKey(key: string): Promise<ProviderResult> {
  const hash = sha256(key);
  let cached = providerCache.get(hash);
  if (!cached) {
    if (providerCache.size >= 200) providerCache.delete(providerCache.keys().next().value!);
    cached = {};
    providerCache.set(hash, cached);
  }
  const entry = cached;
  if (openRouterReportFresh(entry)) return Promise.resolve({ report: entry.report! });
  return entry.pending ??= (async () => {
    const response = await fetch(`${env.openrouterBaseUrl}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return { status: response.status };
    const data = ((await response.json()) as any)?.data ?? {};
    const report = { checkedAt: Date.now(), body: openRouterKeyReport(data) };
    entry.report = report;
    return { report };
  })().finally(() => {
    entry.pending = undefined;
    entry.retryAt = Date.now() + 30_000;
  });
}

async function refreshOpenRouterUsage(user: { id: string; email: string }): Promise<boolean> {
  const personal = openrouterConnection(user.id);
  const key = personal?.encrypted_key ? personalOpenRouterKey(user.id) : canManageServer(user) ? env.openrouterKey : '';
  if (!key) return false;
  const cached = providerCache.get(sha256(key));
  if (openRouterReportFresh(cached) || Date.now() < (cached?.retryAt ?? 0)) return false;
  return 'report' in await readOpenRouterKey(key);
}

usageApi.get('/provider', async (c) => {
  const cli = selectedCli(c.get('user').id);
  if (cli) return c.json({ provider: `${cli}-cli`, openrouter: null, note: `Your current connection uses your ${cli === 'codex' ? 'ChatGPT' : 'Claude'} subscription. Check your provider account for remaining limits and any extra usage charges. The report above includes all billing sources used in the selected period.` });
  const personal = usesPersonalOpenRouter(c.get('user').id);
  if (!personal && !canManageServer(c.get('user'))) return c.json({ error: 'Only the owner of this server can see the provider account.' }, 403);
  let key: string;
  try { key = personal ? personalOpenRouterKey(c.get('user').id) : env.openrouterKey; }
  catch { return c.json({ provider: 'openrouter', openrouter: null, note: 'Reconnect your personal OpenRouter key in Settings → API keys.' }); }
  if (!key) {
    return c.json({
      provider: llmProvider(),
      openrouter: null,
      note: env.directKey
        ? "The direct provider doesn't share key usage with apps. Costs on this page are what it reported per request (or estimates), recorded by Swarm."
        : 'No model key is set yet.',
    });
  }
  try {
    const result = await readOpenRouterKey(key);
    if ('status' in result) return c.json({ provider: llmProvider(), openrouter: null, note: `OpenRouter answered ${result.status}.` });
    return c.json({ ...result.report.body, provider: llmProvider() });
  } catch (e) {
    return c.json({ provider: llmProvider(), openrouter: null, note: "Could not reach OpenRouter. Try again shortly." });
  }
});

// ---------- export ----------

usageApi.get('/export.csv', (c) => {
  const user = c.get('user');
  const all = c.req.query('scope') === 'all' && canManageServer(user);
  const range = parseRange(c.req.query('range'));
  return c.body(usageCsv(all ? null : user.id, range, usageTimezone(user.id, c.req.query('tz'))), 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="swarm-usage-${all ? 'all' : 'me'}-${range}.csv"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
});
