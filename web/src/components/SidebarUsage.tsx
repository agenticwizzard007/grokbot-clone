import { ArrowUpRight, Gauge } from 'lucide-react';
import { useConfigUI } from '../configStore';
import { usePlanUsage } from '../lib/planUsage';
import { connectionName, connectionStatus, limitingWindow, remainingUsage, remainingUsageDescription, usageConnections } from '../lib/usageConnections';
import { UsageConnections } from './UsageConnections';

/** Every connected allowance stays visible, independently of the active model. */
export function SidebarUsage({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { summary, error, refresh } = usePlanUsage();
  const connections = usageConnections(summary);
  const details = connections.map(connection => {
    const remaining = remainingUsage(limitingWindow(connection)?.percentUsed ?? null);
    return `${connectionName(connection)}: ${error ? 'update unavailable' : remaining === null ? connectionStatus(connection) : remainingUsageDescription(remaining, connection.softLimit)}`;
  }).join('. ');
  const label = `Usage. ${summary ? details : error ? 'Usage unavailable' : 'Loading usage'}. View all usage`;
  return <button type="button" className="sidebar-usage usage-card" aria-label={label} title={collapsed ? label : undefined}
    onClick={() => { if (error) void refresh(); useConfigUI.getState().openAppSettings('usage'); onNavigate?.(); }}>
    {collapsed ? <Gauge size={20} aria-hidden /> : <>
      <span className="usage-card__heading"><strong>Usage</strong><span>Remaining <ArrowUpRight size={13} aria-hidden /></span></span>
      {summary ? connections.length ? <UsageConnections connections={connections} compact outdated={error} /> : <span className="usage-card__empty">Connect a plan or API to track usage.</span>
        : <span className="usage-card__empty" role="status">{error ? 'Usage unavailable. Click to retry.' : 'Loading usage…'}</span>}
    </>}
  </button>;
}
