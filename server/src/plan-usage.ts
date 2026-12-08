import type { PlanUsageConnection, PlanUsageSummary, PlanUsageWindow } from './plan-usage-types.js';
import { db } from './db.js';
import { env } from './env.js';
import { rangeBounds, usageTimezone, type UsageRange } from './usage.js';
import { reportDay, reportDayStart, shiftDay } from './report-days.js';
import { selectedCli, type CliProvider } from './cli/store.js';
import { cachedCliCatalog, cliUsageFailure, cliUsageLastCheck, cliUsageObservation, usageCliProviders } from './cli/catalog.js';
import { CLI_USAGE_CURRENT_MS, CLI_USAGE_HOLD_MS } from './cli/usage-history.js';
import { getAccount } from './accounts.js';
import { isTenant } from './deployment.js';
import { dailyUsage } from './messaging/signup.js';
import { openrouterConnection } from './providers/openrouter.js';
import { privateKeyStatus } from './providers/private-keys.js';
export { displayUsagePercent } from './plan-usage-percent.js';

export const OWN_KEYS_LABEL = 'On your own keys (does not count toward the plan)';

/** Round every event before summing, using precisely the same rule as the ledger fixtures. */
db.function('plan_event_cents', { deterministic: true }, value => typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : 0);

interface Amounts { usedCents: number; requests: number; estimatedCents: number; unpricedRequests: number }
const empty = (): Amounts => ({ usedCents: 0, requests: 0, estimatedCents: 0, unpricedRequests: 0 });
interface UsageDay { day: string; planUsedCents: number; ownKeysUsedCents: number; uncategorizedCents: number }

/** All intervals are [start, end). The observation includes rows recorded at computedAt. */
function ledgerPeriod(userId: string, start: number, end: number, at: number, timezone: string) {
  const days: UsageDay[] = [];
  for (let day = reportDay(start, timezone); reportDayStart(day, timezone) < end; day = shiftDay(day, 1)) {
    days.push({ day, planUsedCents: 0, ownKeysUsedCents: 0, uncategorizedCents: 0 });
  }
  const plan = empty(), ownKeys = empty(), uncategorized = empty();
  // A small set of calendar boundaries avoids formatting every event in a large ledger.
  const dayCase = `CASE ${days.map(() => 'WHEN created_at>=? THEN ?').join(' ')} END`;
  const boundaries = [...days].reverse().flatMap(({ day }) => [reportDayStart(day, timezone), day]);
  const rows = db.prepare(`SELECT ${dayCase} day, key_kind,
    COALESCE(SUM(plan_event_cents(cost_usd)),0) usedCents, COUNT(*) requests,
    COALESCE(SUM(CASE WHEN cost_source='estimate' THEN plan_event_cents(cost_usd) ELSE 0 END),0) estimatedCents,
    SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) unpricedRequests
    FROM usage_events WHERE user_id=? AND created_at>=? AND created_at<? AND created_at<=?
    GROUP BY day,key_kind`).all(...boundaries, userId, start, end, at) as (Amounts & { day: string; key_kind: string })[];
  for (const row of rows) {
    if (row.key_kind === 'subscription') continue;
    const target = row.key_kind === 'native' ? plan : row.key_kind === 'personal' ? ownKeys : uncategorized;
    for (const key of ['usedCents', 'requests', 'estimatedCents', 'unpricedRequests'] as const) target[key] += row[key];
    const day = days.find(day => day.day === row.day)!;
    day[row.key_kind === 'native' ? 'planUsedCents' : row.key_kind === 'personal' ? 'ownKeysUsedCents' : 'uncategorizedCents'] += row.usedCents;
  }
  return { start, end, plan, ownKeys, uncategorized, days };
}

/** Dashboard costUsd means plan-counted USD, excluding own keys and computer estimates. */
export function planUsageRange(userId: string, range: UsageRange, at = Date.now()) {
  const timezone = usageTimezone(userId);
  const { from } = rangeBounds(range, at, timezone);
  const end = reportDayStart(shiftDay(reportDay(at, timezone), 1), timezone);
  const result = ledgerPeriod(userId, from, end, at, timezone);
  return { ...result, planUsedCents: result.plan.usedCents, ownKeysUsedCents: result.ownKeys.usedCents };
}

function configuredLimit(): number | null {
  const raw = env.planLimitUsd.trim();
  if (!raw) return null;
  const cents = Math.round(Number(raw) * 100);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function subscriptionName(provider: 'claude' | 'codex', plan?: string | null) {
  if (provider === 'codex') return 'Codex plan';
  const code = plan?.trim().toLowerCase().replace(/^claude[ _]+/, '').replace(/[ _]+plan$/, '').replace(/^max[ _](?:5x|20x)$/, 'max') ?? '';
  const tiers: Record<string, string> = { pro: 'Pro', max: 'Max', team: 'Team', ultra: 'Ultra', enterprise: 'Enterprise' };
  return Object.hasOwn(tiers, code) ? `Claude ${tiers[code]} plan` : 'Claude plan';
}

export const OPENROUTER_USAGE_MAX_AGE_MS = 60_000;

/** A cached key report from the usage routes, after checking the account's access to the key. */
export interface OpenRouterUsageObservation {
  checkedAt: number;
  limit: number | null;
  limitRemaining: number | null;
  limitReset: string | null;
}

const openRouterResetLabels = new Map([['daily', 'Daily key limit'], ['weekly', 'Weekly key limit'], ['monthly', 'Monthly key limit']]);

function openRouterUsage(observation: OpenRouterUsageObservation | undefined, at: number): PlanUsageConnection {
  const connection: PlanUsageConnection = { id: 'openrouter', provider: 'openrouter', name: 'OpenRouter', billing: 'api',
    state: 'unavailable', windows: [] };
  if (!observation || observation.checkedAt > at) return connection;
  const { limit, limitRemaining, limitReset, checkedAt } = observation;
  connection.checkedAt = checkedAt;
  if (limit === null || limit <= 0 || limitRemaining === null || limitRemaining > limit) return connection;
  const used = limit - limitRemaining;
  const percentUsed = used / limit * 100;
  if (!Number.isFinite(percentUsed)) return connection;
  // OpenRouter names the reset interval. The key report does not give an exact reset timestamp.
  const label = openRouterResetLabels.get(limitReset ?? '') ?? 'Key limit';
  const fresh = at - checkedAt < OPENROUTER_USAGE_MAX_AGE_MS;
  connection.state = fresh ? 'available' : 'stale';
  connection.windows = [{ label, percentUsed: fresh ? percentUsed : null, resetsAt: null }];
  if (fresh) {
    const usedCents = Math.round(used * 100), limitCents = Math.round(limit * 100);
    if (Number.isSafeInteger(usedCents) && Number.isSafeInteger(limitCents) && limitCents > 0) {
      connection.usedCents = usedCents;
      connection.limitCents = limitCents;
    }
  }
  return connection;
}

function apiAndFreeConnections(userId: string, at: number, accountPlan: PlanUsageConnection, openRouter: OpenRouterUsageObservation | undefined) {
  const connections = [accountPlan];
  if (getAccount(userId)?.signupSource === 'text') {
    const daily = dailyUsage(userId, at);
    if (Number.isFinite(daily.limit) && daily.limit > 0) {
      connections.push({ id: 'free-allowance', provider: 'swarm', name: 'Free allowance', billing: 'free', state: 'available',
        windows: [{ label: 'Daily messages', percentUsed: daily.used / daily.limit * 100, resetsAt: daily.resetsAt }] });
    }
  }
  if (openrouterConnection(userId)?.encrypted_key || (!isTenant && env.openrouterKey)) connections.push(openRouterUsage(openRouter, at));
  const directConnected = isTenant ? (privateKeyStatus(userId) as { provider: string; connected: number }[])
    .some(row => row.provider === 'direct' && row.connected === 1) : !!env.directKey;
  if (directConnected) connections.push({ id: 'direct', provider: 'direct', name: 'Direct API', billing: 'api', state: 'unavailable', windows: [] });
  return connections;
}

function subscriptionConnection(userId: string, cli: CliProvider, at: number): PlanUsageConnection {
  const id = `${cli}-cli` as const;
  const catalog = cachedCliCatalog(userId, cli);
  const observation = cliUsageObservation(userId, cli);
  const lastCheck = cliUsageLastCheck(userId, cli);
  const check = lastCheck && (!observation || lastCheck.checkedAt >= observation.checkedAt) ? { lastCheck } : {};
  const name = cli === 'codex' ? 'Codex ChatGPT plan' : subscriptionName(cli, catalog?.plan ?? observation?.plan);
  if (!observation) return { ...check, id, provider: id, name, billing: 'plan', state: 'unavailable', checkedAt: null, windows: [], reason: cliUsageFailure(userId, cli) ?? 'checking' };
  // The last real reading stays on screen with its age (freshUntil says when to show the age instead of the reset
  // phrase); a window that has reset shows its reset state, never the old figure.
  const currentUntil = observation.checkedAt + CLI_USAGE_HOLD_MS, freshUntil = observation.checkedAt + CLI_USAGE_CURRENT_MS;
  const current = at < currentUntil;
  const windows: PlanUsageWindow[] = observation.windows.map(window => ({ label: window.label, ...(window.kind ? { kind: window.kind } : {}),
    resetsAt: window.resetsAt, percentUsed: current && (window.resetsAt === null || window.resetsAt > at) ? window.usedPercent : null }));
  const available = windows.some(window => window.percentUsed !== null);
  return { ...check, id, provider: id, name, billing: 'plan', state: available ? 'available' : 'stale', checkedAt: observation.checkedAt, currentUntil, freshUntil, windows,
    ...(available ? {} : { reason: current ? 'reset' as const : 'expired' as const }) };
}

/** The model picker's usage details: the same persisted reading and states as the summary row. */
export function cliPlanUsageReport(userId: string, cli: CliProvider) {
  const observation = cliUsageObservation(userId, cli);
  if (!observation) return { available: false, checkedAt: 0, windows: [], reason: cliUsageFailure(userId, cli) ?? 'checking' as const };
  return { available: true, checkedAt: observation.checkedAt, currentUntil: observation.checkedAt + CLI_USAGE_HOLD_MS, freshUntil: observation.checkedAt + CLI_USAGE_CURRENT_MS, windows: observation.windows };
}

/** Read-only account summary. No provider discovery or key-wide billing requests. */
export function planUsageSummary(userId: string, at = Date.now(), basis: 'connection' | 'account' = 'connection', openRouter?: OpenRouterUsageObservation): PlanUsageSummary {
  const timezone = usageTimezone(userId);
  const month = `${reportDay(at, timezone).slice(0, 7)}-01`;
  const nextMonth = new Date(`${month}T00:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const periodStart = reportDayStart(month, timezone);
  const periodEnd = reportDayStart(nextMonth.toISOString().slice(0, 10), timezone);
  const period = ledgerPeriod(userId, periodStart, periodEnd, at, timezone);
  const week = planUsageRange(userId, '7d', at);
  // The account allowance does not change when the user selects a model connection.
  const cli = basis === 'account' ? null : selectedCli(userId);
  const subscriptions = usageCliProviders(userId).map(provider => subscriptionConnection(userId, provider, at));
  const selected = subscriptions.find(connection => connection.id === `${cli}-cli`);
  // A subscription never inherits the configured API dollar allowance.
  const accountLimitCents = configuredLimit();
  const limitCents = cli ? null : accountLimitCents;
  const window = selected?.windows.reduce<PlanUsageWindow | null>((best, item) =>
    item.percentUsed !== null && (best?.percentUsed == null || item.percentUsed > best.percentUsed) ? item : best, null);
  const rawPercent = accountLimitCents === null ? null : period.plan.usedCents / accountLimitCents * 100;
  const accountPercent = rawPercent !== null && Number.isFinite(rawPercent) ? rawPercent : null;
  const accountName = env.planName.trim() || 'API credits';
  return {
    plan: {
      name: cli ? env.planName.trim() || (cli === 'claude' ? selected?.name : null) || subscriptionName(cli) : accountName,
      billing: cli ? 'plan' as const : 'api' as const,
      provider: cli ? `${cli}-cli` : null,
      periodStart, periodEnd,
      usedCents: period.plan.usedCents, limitCents,
      percentUsed: cli ? window?.percentUsed ?? null : accountPercent,
      unit: cli ? 'percent' as const : 'usd' as const,
      resetsAt: cli ? window?.resetsAt ?? null : periodEnd,
      estimatedCents: period.plan.estimatedCents, unpricedRequests: period.plan.unpricedRequests,
    },
    ownKeys: { ...period.ownKeys, label: OWN_KEYS_LABEL },
    connections: [...apiAndFreeConnections(userId, at, {
      id: 'api-allowance', provider: 'swarm', name: accountName, billing: 'api',
      state: accountPercent === null ? 'unavailable' : 'available', usedCents: period.plan.usedCents, limitCents: accountLimitCents,
      windows: [{ label: 'Monthly allowance', percentUsed: accountPercent, resetsAt: periodEnd }],
    }, openRouter), ...subscriptions],
    uncategorized: { ...period.uncategorized, label: 'Historical usage with unknown key source' },
    week: { start: week.start, end: week.end, planUsedCents: week.planUsedCents, ownKeysUsedCents: week.ownKeysUsedCents,
      uncategorizedCents: week.uncategorized.usedCents, days: week.days },
    computedAt: at,
  };
}

export type { PlanUsageSummary } from './plan-usage-types.js';
