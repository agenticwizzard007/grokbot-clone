import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PlanUsageConnection } from '@shared/plan-usage-types';
import { ArrowUpRight, Gauge } from 'lucide-react';
import { useStore } from '../store';
import { useConfigUI } from '../configStore';
import { usePlanUsage } from '../lib/planUsage';
import { connectionName, connectionUnavailable, limitingWindow, lastUsageCheck, readingAge, remainingUsage, remainingUsageDescription, reportingConnections, usageResetPhrase } from '../lib/usageConnections';
import { UsageConnections } from './UsageConnections';
import '../styles/status-states.css';

/** Every connected allowance stays visible, independently of the active model. */
type RowIdentity = Pick<PlanUsageConnection, 'id' | 'provider' | 'name' | 'billing'>;
const rowsKey = (userId: string) => `swarm.sidebarUsageRows:${userId}`;
function cachedRows(userId: string | undefined): RowIdentity[] {
  if (!userId) return [];
  try {
    const rows = JSON.parse(localStorage.getItem(rowsKey(userId)) ?? '[]');
    return Array.isArray(rows) ? rows.filter(row => row && typeof row.id === 'string' && typeof row.name === 'string') : [];
  } catch { return []; }
}

export function SidebarUsage({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { summary, error, refresh } = usePlanUsage();
  const userId = useStore(s => s.user?.id);
  // Until the first summary arrives, show every plan this account last showed, each as "Checking usage",
  // so the card has its final rows from the first paint and never grows a row while checking.
  const remembered = useMemo(() => cachedRows(userId), [userId]);
  const checking = !summary && !error && remembered.length > 0;
  const connections: PlanUsageConnection[] = checking
    ? remembered.map(row => ({ ...row, state: 'unavailable', reason: 'checking', checkedAt: null, windows: [] }))
    : reportingConnections(summary);
  useEffect(() => {
    if (!userId || !summary) return;
    try { localStorage.setItem(rowsKey(userId), JSON.stringify(reportingConnections(summary).map(({ id, provider, name, billing }) => ({ id, provider, name, billing })))); } catch { /* storage full or blocked */ }
  }, [userId, summary]);
  // Nothing connected: say so and send the user to connect, instead of an empty quota bar.
  const notConnected = !!summary && !connections.length;
  const windows = connections.map(connection => limitingWindow(connection));
  const remaining = windows.map((window, index) => connections[index].lastCheck && connections[index].lastCheck.reason !== 'not-reported' ? null : remainingUsage(window?.percentUsed ?? null));
  const details = connections.map((connection, index) => {
    const left = remaining[index], window = windows[index];
    return `${connectionName(connection)}: ${error ? 'update unavailable' : left === null || !window ? (lastUsageCheck(connection) ?? connectionUnavailable(connection)).detail.replace(/\.$/, '')
      : [remainingUsageDescription(left, connection.softLimit), usageResetPhrase(window.label, window.resetsAt), lastUsageCheck(connection)?.detail ?? readingAge(connection)?.toLowerCase()].filter(Boolean).join(', ')}`;
  }).join('. ');
  const label = notConnected ? 'Usage. Not connected. Connect in Models and access'
    : `Usage. ${summary || checking ? details : error ? 'Usage unavailable' : 'Loading usage'}. View all usage`;
  // The numbers arrive after first paint. Hold the card at its last measured height meanwhile, so the
  // rows appearing do not push the card (and its heading) up on every load.
  const heightKey = `swarm.sidebarUsageHeight:${userId ?? ''}`;
  const loading = !summary && !error && !collapsed;
  const [reserved] = useState(() => { try { return Number(localStorage.getItem(heightKey)) || 0; } catch { return 0; } });
  const card = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const element = card.current;
    if (loading || collapsed || !element || !userId) return;
    const remember = () => { try { localStorage.setItem(heightKey, String(Math.round(element.offsetHeight))); } catch { /* storage full or blocked */ } };
    remember();
    const observer = new ResizeObserver(remember);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading, collapsed, heightKey, userId]);
  return <button ref={card} type="button" className="sidebar-usage usage-card" aria-label={label} title={collapsed ? label : undefined} style={loading && reserved ? { minHeight: reserved } : undefined}
    onClick={() => { if (error) void refresh(); useConfigUI.getState().openAppSettings(notConnected ? 'subscriptions' : 'usage'); onNavigate?.(); }}>
    {collapsed ? <Gauge size={20} aria-hidden /> : <>
      <span className="usage-card__heading"><strong>Usage</strong>{!notConnected && <span>{!error && remaining.some(value => value !== null) && 'Remaining '}<ArrowUpRight size={13} aria-hidden /></span>}</span>
      {notConnected ? <span className="usage-card__empty usage-card__not-connected"><span>Not connected</span><span className="usage-card__link">Connect in Models and access <ArrowUpRight size={13} aria-hidden /></span></span>
        : summary || checking ? <UsageConnections connections={connections} compact outdated={error} />
        : <span className="usage-card__empty" role="status">{error ? 'Usage unavailable. Click to retry.' : 'Loading usage…'}</span>}
    </>}
  </button>;
}
