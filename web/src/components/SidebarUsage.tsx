import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Gauge } from 'lucide-react';
import { useStore } from '../store';
import { useConfigUI } from '../configStore';
import { usePlanUsage } from '../lib/planUsage';
import { connectionName, connectionUnavailable, limitingWindow, remainingUsage, remainingUsageDescription, reportingConnections, usageResetPhrase } from '../lib/usageConnections';
import { UsageConnections } from './UsageConnections';
import '../styles/status-states.css';

/** Every connected allowance stays visible, independently of the active model. */
export function SidebarUsage({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { summary, error, refresh } = usePlanUsage();
  const connections = reportingConnections(summary);
  // Nothing connected: say so and send the user to connect, instead of an empty quota bar.
  const notConnected = !!summary && !connections.length;
  const windows = connections.map(connection => limitingWindow(connection));
  const remaining = windows.map(window => remainingUsage(window?.percentUsed ?? null));
  const details = connections.map((connection, index) => {
    const left = remaining[index], window = windows[index];
    return `${connectionName(connection)}: ${error ? 'update unavailable' : left === null || !window ? connectionUnavailable(connection).detail.replace(/\.$/, '')
      : `${remainingUsageDescription(left, connection.softLimit)}, ${usageResetPhrase(window.label, window.resetsAt)}`}`;
  }).join('. ');
  const label = notConnected ? 'Usage. Not connected. Connect in Models and access'
    : `Usage. ${summary ? details : error ? 'Usage unavailable' : 'Loading usage'}. View all usage`;
  // The numbers arrive after first paint. Hold the card at its last measured height meanwhile, so the
  // rows appearing do not push the card (and its heading) up on every load.
  const userId = useStore(s => s.user?.id);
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
        : summary ? <UsageConnections connections={connections} compact outdated={error} />
        : <span className="usage-card__empty" role="status">{error ? 'Usage unavailable. Click to retry.' : 'Loading usage…'}</span>}
    </>}
  </button>;
}
