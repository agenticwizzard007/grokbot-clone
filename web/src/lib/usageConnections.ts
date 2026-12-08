import type { PlanUsageConnection, PlanUsageSummary } from '@shared/plan-usage-types';
import { displayUsagePercent } from '@shared/plan-usage-percent';
import { reportTimezone } from '@shared/report-days';
import { usageDollars } from './planUsageDisplay';

/** Older servers still supply a single plan. Never infer an allowance from spend. */
export function usageConnections(summary: PlanUsageSummary | null): PlanUsageConnection[] {
  if (!summary) return [];
  if (summary.connections) return summary.connections;
  const { plan } = summary;
  return [{
    id: plan.provider === 'claude-cli' || plan.provider === 'codex-cli' ? plan.provider : 'api-allowance',
    provider: plan.provider === 'claude-cli' || plan.provider === 'codex-cli' ? plan.provider : 'swarm',
    name: plan.name, billing: plan.billing,
    ...(plan.softLimit ? { softLimit: true } : {}),
    state: plan.percentUsed === null ? 'unavailable' : 'available',
    windows: [{ label: plan.unit === 'usd' ? 'Monthly allowance' : 'Plan limit', percentUsed: plan.percentUsed, resetsAt: plan.resetsAt }],
    ...(plan.unit === 'usd' ? { usedCents: plan.usedCents, limitCents: plan.limitCents } : {}),
  }];
}

/** Connections that report usage. A deployment allowance with no limit and no spend is not something this account connected. */
export function reportingConnections(summary: PlanUsageSummary | null): PlanUsageConnection[] {
  return usageConnections(summary).filter(connection => !(connection.id === 'api-allowance' && connection.limitCents == null && !connection.usedCents));
}

export function connectionName(connection: PlanUsageConnection) {
  if (connection.provider === 'claude-cli') return 'Claude Code';
  if (connection.provider === 'codex-cli') return 'Codex · ChatGPT';
  if (connection.id === 'api-allowance' && connection.name === 'API credits') return 'API allowance';
  return connection.name;
}

export function remainingUsage(percentUsed: number | null) {
  const used = displayUsagePercent(percentUsed);
  if (used === null) return null;
  const remaining = 100 - used;
  // A small positive balance must not become a false "Limit reached" state.
  return remaining > 0 && remaining < 0.1 ? Number(remaining.toPrecision(1)) : Number(remaining.toFixed(1));
}

export const remainingUsageDescription = (remaining: number, softLimit = false) => `${remaining}% remaining${remaining <= 0 ? softLimit ? ', allowance used' : ', limit reached' : remaining <= 20 ? ', running low' : ''}`;

/** The server says how long a reading stays current. Older servers: OpenRouter 60s, plans 30s. */
export function observationCurrentUntil(connection: PlanUsageConnection) {
  if (connection.currentUntil != null && Number.isFinite(connection.currentUntil)) return connection.currentUntil;
  return connection.checkedAt != null ? connection.checkedAt + (connection.provider === 'openrouter' ? 60_000 : 30_000) : null;
}

function observationExpired(connection: PlanUsageConnection, now: number) {
  const until = observationCurrentUntil(connection);
  return until !== null && now >= until;
}

export function connectionWindows(connection: PlanUsageConnection, now = Date.now()) {
  const expired = observationExpired(connection, now);
  return connection.windows.map(window => ({ ...window,
    percentUsed: connection.state !== 'available' || expired || (window.resetsAt !== null && window.resetsAt <= now) ? null : window.percentUsed,
  }));
}

/** The quota that runs out first is the useful at-a-glance figure. */
export function limitingWindow(connection: PlanUsageConnection, now = Date.now()) {
  const windows = connectionWindows(connection, now);
  return windows.reduce<(typeof windows)[number] | undefined>((limit, window) =>
    window.percentUsed !== null && (limit?.percentUsed == null || window.percentUsed > limit.percentUsed) ? window : limit, undefined) ?? windows[0];
}

export function connectionStatus(connection: PlanUsageConnection) {
  if (connection.state === 'stale') return 'Awaiting update';
  if (connection.softLimit && connection.limitCents == null) return 'No limit';
  if (connection.billing === 'api' && connection.limitCents == null) return 'No limit set';
  return 'Usage unavailable';
}

export function connectionSpend(connection: PlanUsageConnection, now = Date.now()) {
  if (connection.usedCents === undefined || connection.state === 'stale' || observationExpired(connection, now)
    || connection.windows.some(window => window.resetsAt !== null && window.resetsAt <= now)) return null;
  return connection.limitCents != null
    ? `${usageDollars(Math.max(0, connection.limitCents - connection.usedCents))} of ${usageDollars(connection.limitCents)} left`
    : `${usageDollars(connection.usedCents)} used this month`;
}

export function usageResetLabel(resetsAt: number | null, timezone?: string | null, now = Date.now()) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null;
  if (resetsAt <= now) return 'Updating after reset';
  const minutes = Math.ceil((resetsAt - now) / 60_000);
  if (minutes < 60) return `Resets in ${minutes}m`;
  if (minutes < 24 * 60) return `Resets in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  return `Resets ${new Date(resetsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: reportTimezone(timezone) })}`;
}

/** "6 days", "1 day", "3h 10m", "45m": rounded so a reset is never shown sooner than the hour/minute it is due. */
export function relativeDuration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.round(minutes / (24 * 60));
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** "Weekly limit resets in 6 days", "Session limit resets in 3h 10m". */
export function usageResetPhrase(label: string, resetsAt: number | null, now = Date.now()) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return label;
  if (resetsAt <= now) return `${label} has reset · Awaiting update`;
  return `${label} resets in ${relativeDuration(resetsAt - now)}`;
}

/** "NN% left" with one decimal only where it matters (99.96% used is 0.04% left, not 0%). */
export const remainingLabel = (remaining: number) => `${remaining}% left`;

/** Elapsed time rounds down ("2h 1m ago" until 2h 2m have passed); resets round up. */
function elapsed(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(minutes / (24 * 60));
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}
const ago = (checkedAt: number, now: number) => now - checkedAt < 60_000 ? 'just now' : `${elapsed(now - checkedAt)} ago`;

/**
 * A plan reading past its fresh period still shows its real figures; this says how old they are ("Last checked 40m
 * ago"). Null while the reading is fresh, or when the server does not say (older servers hide old figures instead).
 */
export function readingAge(connection: PlanUsageConnection, now = Date.now()) {
  const fresh = connection.freshUntil, checkedAt = connection.checkedAt;
  if (fresh == null || !Number.isFinite(fresh) || now < fresh || checkedAt == null || !Number.isFinite(checkedAt) || checkedAt > now) return null;
  return `Last checked ${ago(checkedAt, now)}`;
}

/** The latest unsuccessful probe is distinct from the retained quota observation. */
export function lastUsageCheck(connection: PlanUsageConnection, now = Date.now()) {
  const plan = connectionName(connection);
  if (connection.lastCheck) {
    const check = connection.lastCheck;
    const detail = check.reason === 'not-reported' ? `${plan} has not reported new usage yet.` : check.reason === 'not-shared' ? `${plan} hasn’t shared its plan limits with Swarm.`
      : check.reason === 'bridge-outdated' ? `Update the computer bridge to show ${plan} usage.` : `Couldn’t read ${plan} usage.`;
    return { short: check.reason === 'not-reported' ? 'Awaiting update' : check.reason === 'bridge-outdated' ? 'Update needed' : check.reason === 'not-shared' ? 'Not shared' : 'Unavailable', detail: `${detail} Last checked ${ago(check.checkedAt, now)}` };
  }
}

/**
 * The most specific honest state for a connection without a current percentage: short (the right-hand
 * status) and a sentence (the sub-line). Never a number.
 */
export function connectionUnavailable(connection: PlanUsageConnection, now = Date.now()): { short: string; detail: string } {
  const plan = connection.provider === 'codex-cli' ? 'Codex' : connection.provider === 'claude-cli' ? 'Claude Code' : connectionName(connection);
  const checked = connection.checkedAt != null && Number.isFinite(connection.checkedAt) && connection.checkedAt <= now
    ? `Last checked ${ago(connection.checkedAt, now)}` : null;
  switch (connection.reason) {
    case 'not-shared': return { short: 'Not shared', detail: `${plan} hasn’t shared its plan limits with Swarm.` };
    // No reading yet: never a number, never 0.
    case 'checking': return { short: 'Awaiting update', detail: 'Checking usage…' };
    case 'bridge-outdated': return { short: 'Update needed', detail: `Update the computer bridge to show ${plan} usage.` };
    case 'read-failed': return { short: 'Retrying', detail: `Couldn’t read ${plan} usage. Retrying soon.` };
    case 'reset': return { short: 'Awaiting update', detail: `Limit reset${checked ? ` · ${checked}` : ''}` };
    case 'expired': return { short: 'Awaiting update', detail: checked ?? 'Awaiting update' };
  }
  if (connection.provider === 'codex-cli') return { short: 'Not shared', detail: 'Codex hasn’t shared its plan limits with Swarm.' };
  if (connection.state === 'stale' || connection.state === 'available') return { short: 'Awaiting update', detail: checked ?? 'Awaiting update' };
  const status = connectionStatus(connection);
  return { short: status === 'Usage unavailable' ? 'Unavailable' : status, detail: status };
}
