import { useEffect, useState } from 'react';
import type { PlanUsage } from './models';

const legacyFreshness = 30_000;
/** When the server's reading stops being current. Older servers did not say: 30 seconds. */
const currentUntil = (usage: PlanUsage, checkedAt: number | null) =>
  Number.isFinite(usage.currentUntil) ? usage.currentUntil! : checkedAt === null ? 0 : checkedAt + legacyFreshness;

export function reportedPlanUsage(usage: PlanUsage | null, now = Date.now()) {
  const checkedAt = usage && Number.isFinite(usage.checkedAt) && usage.checkedAt > 0 && usage.checkedAt <= now + legacyFreshness ? usage.checkedAt : null;
  const valid = usage?.available ? usage.windows.filter(window => Number.isFinite(window.usedPercent) && window.usedPercent >= 0) : [];
  const stale = valid.length > 0 && (checkedAt === null || now >= currentUntil(usage!, checkedAt));
  const windows = stale ? [] : valid.map(window => ({ ...window, resetsAt: Number.isFinite(window.resetsAt) ? window.resetsAt : null }))
    .filter(window => window.resetsAt === null || window.resetsAt > now);
  const reason = usage && !usage.available ? usage.reason ?? null : null;
  return { state: windows.length ? 'reported' : stale || valid.length ? 'stale' : 'unavailable', checkedAt, windows, reason } as const;
}

export function useReportedPlanUsage(usage: PlanUsage | null) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!usage?.available) return;
    const update = () => tick(value => value + 1);
    const now = Date.now();
    const boundary = [currentUntil(usage, usage.checkedAt), ...usage.windows.map(window => window.resetsAt ?? 0)];
    const timers = boundary.filter(time => Number.isFinite(time) && time > now && time - now < 2_147_483_647)
      .map(time => window.setTimeout(update, time - now + 1));
    // Relative reset phrases move with time.
    const minute = window.setInterval(update, 60_000);
    window.addEventListener('focus', update);
    return () => { timers.forEach(window.clearTimeout); window.clearInterval(minute); window.removeEventListener('focus', update); };
  }, [usage]);
  return reportedPlanUsage(usage);
}
