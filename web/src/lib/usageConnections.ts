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

function observationExpired(connection: PlanUsageConnection, now: number) {
  return connection.checkedAt != null && now - connection.checkedAt >= (connection.provider === 'openrouter' ? 60_000 : 30_000);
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
