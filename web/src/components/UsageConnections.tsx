import { Gauge, KeyRound } from 'lucide-react';
import type { PlanUsageConnection } from '@shared/plan-usage-types';
import { ProviderMark } from './ProviderMark';
import { providerBrand } from '../lib/providerBrand';
import { connectionName, connectionSpend, connectionStatus, connectionWindows, limitingWindow, remainingUsage, remainingUsageDescription, usageResetLabel } from '../lib/usageConnections';
import { useStore } from '../store';
import '../styles/usage-connections.css';

function ConnectionName({ connection }: { connection: PlanUsageConnection }) {
  return <span className="usage-connection__name">
    {providerBrand(connection.provider) ? <ProviderMark provider={connection.provider} /> : connection.provider === 'direct' ? <KeyRound size={15} aria-hidden /> : <Gauge size={15} aria-hidden />}
    <span>{connectionName(connection)}</span>
  </span>;
}

const quotaLevel = (remaining: number | null) => remaining === null ? undefined : remaining <= 0 ? 'critical' : remaining <= 20 ? 'warning' : 'normal';

/** Only the tightest quota and its bar belong in the sidebar. Details live in Usage. */
function CompactConnection({ connection, outdated }: { connection: PlanUsageConnection; outdated: boolean }) {
  const name = connectionName(connection);
  const window = limitingWindow(connection);
  const remaining = outdated ? null : remainingUsage(window?.percentUsed ?? null);
  const status = outdated ? 'Update unavailable' : connectionStatus(connection);
  const level = quotaLevel(remaining);
  const description = remaining === null ? status : `${window?.label}: ${remainingUsageDescription(remaining, connection.softLimit)}`;
  return <span className="usage-connection" data-connection={connection.id} title={`${name}. ${description}`}>
    <span className="usage-connection__heading">
      <ConnectionName connection={connection} />
      {remaining !== null ? <strong className="usage-connection__remaining" data-level={level}>{remaining}%</strong>
        : <span className="usage-connection__unavailable">{outdated ? 'Update needed' : connection.state === 'stale' ? 'Updating' : connection.softLimit && connection.limitCents == null ? 'No limit' : 'Unavailable'}</span>}
    </span>
    <span className="usage-connection__window" data-level={level}>
      {remaining !== null
        ? <progress max={100} value={remaining} aria-label={`${name} ${window?.label} remaining`} aria-valuetext={remainingUsageDescription(remaining, connection.softLimit)} />
        : <span className="usage-connection__unknown-bar" aria-hidden />}
    </span>
  </span>;
}

export function UsageConnections({ connections, compact = false, outdated = false }: { connections: PlanUsageConnection[]; compact?: boolean; outdated?: boolean }) {
  const timezone = useStore(s => (s.user as { timezone?: string | null } | null)?.timezone);
  return <span className={`usage-connections${compact ? ' is-compact' : ''}`}>
    {connections.map(connection => {
      if (compact) return <CompactConnection key={connection.id} connection={connection} outdated={outdated} />;
      const name = connectionName(connection);
      const windows = connectionWindows(connection);
      const spend = outdated ? null : connectionSpend(connection);
      const status = outdated ? 'Update unavailable' : connectionStatus(connection);
      return <span className="usage-connection" key={connection.id} data-connection={connection.id}>
        <span className="usage-connection__heading">
          <ConnectionName connection={connection} />
          <span className="usage-connection__type">{connection.billing === 'free' ? 'Free' : connection.billing === 'plan' ? 'Subscription' : 'API'}</span>
        </span>
        {windows.length ? windows.map((window, index) => {
          const remaining = outdated ? null : remainingUsage(window.percentUsed);
          const reset = usageResetLabel(window.resetsAt, timezone);
          const detail = [spend && index === 0 ? spend : null, reset].filter(Boolean).join(' · ');
          return <span className="usage-connection__window" data-level={quotaLevel(remaining)} key={`${window.label}-${index}`}>
            <span className="usage-connection__window-heading"><span>{window.label}</span><strong>{remaining === null ? status : `${remaining}% left`}</strong></span>
            {remaining !== null
              ? <progress max={100} value={remaining} aria-label={`${name} ${window.label} remaining`} aria-valuetext={remainingUsageDescription(remaining, connection.softLimit)} />
              : <span className="usage-connection__unknown-bar" aria-hidden />}
            {(detail || remaining !== null && remaining <= 20) && <span className="usage-connection__detail">
              {remaining !== null && remaining <= 20 && <span className="usage-connection__warning">{remaining <= 0 ? connection.softLimit ? 'Allowance used' : 'Limit reached' : 'Running low'}{detail ? ' · ' : ''}</span>}{detail}
            </span>}
          </span>;
        }) : <span className="usage-connection__window"><span className="usage-connection__unknown-bar" aria-hidden /><span className="usage-connection__detail">{status}</span></span>}
        {spend && !windows.length && <span className="usage-connection__detail">{spend}</span>}
        {connection.softLimit && connection.limitCents != null && <span className="usage-connection__detail">Requests can continue after this allowance is used.</span>}
        {!outdated && !windows.length && connection.provider === 'codex-cli' && <span className="usage-connection__detail">Codex hasn’t shared its plan limits with Swarm.</span>}
      </span>;
    })}
  </span>;
}
