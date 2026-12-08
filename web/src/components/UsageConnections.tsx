import { useEffect, useMemo, useState } from 'react';
import { Gauge, KeyRound } from 'lucide-react';
import type { PlanUsageConnection } from '@shared/plan-usage-types';
import { ProviderMark } from './ProviderMark';
import { providerBrand } from '../lib/providerBrand';
import { connectionName, connectionSpend, connectionUnavailable, connectionWindows, limitingWindow, lastUsageCheck, readingAge, remainingLabel, remainingUsage, remainingUsageDescription, usageResetPhrase } from '../lib/usageConnections';
import '../styles/usage-connections.css';

function ConnectionName({ connection }: { connection: PlanUsageConnection }) {
  return <span className="usage-connection__name">
    {providerBrand(connection.provider) ? <ProviderMark provider={connection.provider} /> : connection.provider === 'direct' ? <KeyRound size={15} aria-hidden /> : <Gauge size={15} aria-hidden />}
    <span>{connectionName(connection)}</span>
  </span>;
}

const quotaLevel = (remaining: number | null) => remaining === null ? undefined : remaining <= 0 ? 'critical' : remaining <= 20 ? 'warning' : 'normal';

/**
 * Relative reset phrases ("resets in 3h 10m") move with time; re-render each minute while shown. New
 * connections read the time again, so rows shown while checking (before the summary) never phrase the
 * arriving reading with the time they first appeared.
 */
function useMinuteClock(connections: PlanUsageConnection[]) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const received = useMemo(() => Date.now(), [connections]);
  return Math.max(now, received);
}

/**
 * Sidebar row: logo + plan name, "Usage" with the tightest window's reset phrase, "NN% left", and a bar
 * for the remaining share. Without a current reading: the most specific honest state, no number, no bar.
 */
function CompactConnection({ connection, outdated, now }: { connection: PlanUsageConnection; outdated: boolean; now: number }) {
  const name = connectionName(connection);
  const window = limitingWindow(connection, now);
  const remaining = outdated || (connection.lastCheck && connection.lastCheck.reason !== 'not-reported') ? null : remainingUsage(window?.percentUsed ?? null);
  const level = quotaLevel(remaining);
  const unavailable = outdated ? { short: 'Update needed', detail: 'Usage couldn’t be updated.' } : lastUsageCheck(connection, now) ?? connectionUnavailable(connection, now);
  // A reading past its fresh period keeps its figure; the sub-line then says how old it is, in the same single line
  // the reset phrase used, so the row never changes height. The reset phrase stays in the title.
  const age = remaining !== null ? readingAge(connection, now) : null;
  const reset = remaining !== null && window ? usageResetPhrase(window.label, window.resetsAt, now) : null;
  const detail = (!outdated && lastUsageCheck(connection, now)?.detail) || age || reset || unavailable.detail;
  const description = remaining !== null ? `${[reset, age, lastUsageCheck(connection, now)?.detail].filter(Boolean).join('. ')}. ${remainingUsageDescription(remaining, connection.softLimit)}` : detail;
  return <span className="usage-connection" data-connection={connection.id} data-state={remaining === null ? 'unavailable' : 'available'} title={`${name}. ${description}`}>
    <span className="usage-connection__heading"><ConnectionName connection={connection} /></span>
    {/* "Usage" and the status share one row (two columns); the sub-line has its own full-width row below. */}
    <span className="usage-connection__body">
      <span className="usage-connection__summary">
        <span className="usage-connection__label">Usage</span>
        {remaining !== null ? <strong className="usage-connection__remaining" data-level={level}>{remainingLabel(remaining)}</strong>
          : <span className="usage-connection__unavailable">{unavailable.short}</span>}
      </span>
      <span className="usage-connection__sub">{detail}</span>
    </span>
    {/* No current reading: no bar, so nothing reads as 0% or 100%. While the first reading is still being
        checked the bar's slot is kept (empty and hidden), so the number arriving never moves the rows below. */}
    {remaining === null && !outdated && connection.reason === 'checking' && <span className="usage-connection__window" data-reserved aria-hidden><span className="usage-connection__unknown-bar" /></span>}
    {remaining !== null && <span className="usage-connection__window" data-level={level}>
      <progress max={100} value={remaining} aria-label={`${name} ${window?.label ?? 'usage'} remaining`} aria-valuetext={remainingUsageDescription(remaining, connection.softLimit)} />
    </span>}
  </span>;
}

export function UsageConnections({ connections, compact = false, outdated = false }: { connections: PlanUsageConnection[]; compact?: boolean; outdated?: boolean }) {
  const now = useMinuteClock(connections);
  return <span className={`usage-connections${compact ? ' is-compact' : ''}`}>
    {connections.map(connection => {
      if (compact) return <CompactConnection key={connection.id} connection={connection} outdated={outdated} now={now} />;
      const name = connectionName(connection);
      const windows = connectionWindows(connection, now);
      const spend = outdated ? null : connectionSpend(connection, now);
      const unavailable = outdated ? { short: 'Update unavailable', detail: 'Usage couldn’t be updated.' } : lastUsageCheck(connection, now) ?? connectionUnavailable(connection, now);
      const note = unavailable.detail !== unavailable.short && unavailable.detail !== 'Usage unavailable' ? unavailable.detail : null;
      const age = outdated ? null : readingAge(connection, now);
      return <span className="usage-connection" key={connection.id} data-connection={connection.id}>
        <span className="usage-connection__heading">
          <ConnectionName connection={connection} />
          <span className="usage-connection__type">{connection.billing === 'free' ? 'Free' : connection.billing === 'plan' ? 'Subscription' : 'API'}</span>
        </span>
        {windows.length ? windows.map((window, index) => {
          const remaining = outdated || (connection.lastCheck && connection.lastCheck.reason !== 'not-reported') ? null : remainingUsage(window.percentUsed);
          // Plans without a current reading explain why; allowances keep their calendar reset.
          const reset = remaining === null && connection.billing === 'plan' ? index === 0 ? note : null
            : window.resetsAt !== null && (remaining !== null || window.resetsAt > now) ? usageResetPhrase(window.label, window.resetsAt, now) : null;
          const detail = [spend && index === 0 ? spend : null, reset, remaining !== null && index === 0 ? lastUsageCheck(connection, now)?.detail ?? age : null].filter(Boolean).join(' · ');
          return <span className="usage-connection__window" data-level={quotaLevel(remaining)} key={`${window.label}-${index}`}>
            <span className="usage-connection__window-heading"><span>{window.label}</span><strong>{remaining === null ? unavailable.short : remainingLabel(remaining)}</strong></span>
            {remaining !== null
              ? <progress max={100} value={remaining} aria-label={`${name} ${window.label} remaining`} aria-valuetext={remainingUsageDescription(remaining, connection.softLimit)} />
              : <span className="usage-connection__unknown-bar" aria-hidden />}
            {(detail || remaining !== null && remaining <= 20) && <span className="usage-connection__detail">
              {remaining !== null && remaining <= 20 && <span className="usage-connection__warning">{remaining <= 0 ? connection.softLimit ? 'Allowance used' : 'Limit reached' : 'Running low'}{detail ? ' · ' : ''}</span>}{detail}
            </span>}
          </span>;
        }) : <span className="usage-connection__window">
          <span className="usage-connection__window-heading"><span>Usage</span><strong>{unavailable.short}</strong></span>
          <span className="usage-connection__unknown-bar" aria-hidden />
          {note && <span className="usage-connection__detail">{note}</span>}
        </span>}
        {spend && !windows.length && <span className="usage-connection__detail">{spend}</span>}
        {connection.softLimit && connection.limitCents != null && <span className="usage-connection__detail">Requests can continue after this allowance is used.</span>}
      </span>;
    })}
  </span>;
}
