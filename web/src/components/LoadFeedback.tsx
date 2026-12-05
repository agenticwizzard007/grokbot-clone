import { useEffect, useState, useSyncExternalStore } from 'react';
import { RefreshCw, WifiOff } from 'lucide-react';
import { Page, Card, Row, ButtonGroup } from './layout';
import { ProviderMark } from './ProviderMark';
import { getCachedCliStatus, subscribeCliStatus } from '../lib/cliApi';
import { useConfigUI } from '../configStore';
import { useStore } from '../store';
import '../styles/load-feedback.css';

export function LoadFeedback({ label, error, loading, stale, onRetry }: {
  label: string; error?: string | null; loading: boolean; stale: boolean; onRetry(): void;
}) {
  return <Card className="load-feedback" aria-busy={loading}>
    <div role={error ? 'alert' : 'status'}>
      {error || `Loading ${label}...`}
      {stale && <p>Showing the last update.</p>}
      {error && loading && <p role="status">Retrying...</p>}
    </div>
    {error && <button type="button" className="btn btn--secondary" disabled={loading} onClick={onRetry}>Retry {label}</button>}
  </Card>;
}

export function RosterFeedback() {
  const loaded = useStore(s => s.botsLoaded);
  const loading = useStore(s => s.botsLoading);
  const error = useStore(s => s.botsError);
  const hasBots = useStore(s => s.bots.length > 0);
  // A refresh of a roster already on screen (a roster event, a reconnect resync) stays quiet unless it is
  // slow, so a fast refresh never flashes a banner (FIX-E).
  const refreshing = loaded && loading && !error;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!refreshing) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), 800);
    return () => clearTimeout(timer);
  }, [refreshing]);
  if (loaded && !error && !(refreshing && slow)) return null;
  return <LoadFeedback label="Bots" error={error} loading={loading || (!loaded && !error)} stale={loaded || hasBots} onRetry={() => { void useStore.getState().loadBots().catch(() => {}); }} />;
}

/** True once live updates have been down for 5 seconds; brief reconnects stay quiet. */
export function useConnectionLost() {
  const connected = useStore(s => s.sseConnected);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (connected) { setLost(false); return; }
    const timer = setTimeout(() => setLost(true), 5000);
    return () => clearTimeout(timer);
  }, [connected]);
  return lost;
}

/** Pinned under the chat header, over the top of the thread (never in its flow, see .chat__notices). */
export function ConnectionFeedback() {
  const lost = useConnectionLost();
  if (!lost) return null;
  return <Page type="chat" className="connection-page"><Card className="connection-feedback" role="status">
    <div className="connection-feedback__text">
      <WifiOff size={18} aria-hidden />
      <div><strong>Connection lost</strong><p>Sends when you reconnect.</p></div>
    </div>
    <button type="button" className="btn btn--secondary" onClick={() => window.dispatchEvent(new Event('swarm:resume'))}><RefreshCw size={16} aria-hidden />Try again</button>
  </Card></Page>;
}

export function PlanFeedback() {
  const status = useSyncExternalStore(subscribeCliStatus, getCachedCliStatus, getCachedCliStatus);
  if (!status?.selected || status.statusChecking || status.statusUnavailable || status.providers[status.selected].authenticated) return null;
  const provider = status.selected;
  const name = provider === 'claude' ? 'Claude' : 'ChatGPT';
  return <Card className="plan-feedback">
    <Row leading={<ProviderMark provider={provider} />} title={`${name} signed out`} />
    <ButtonGroup stack><button type="button" className="btn btn--primary" onClick={() => { useConfigUI.getState().openAppSettings('subscriptions'); useConfigUI.setState({ subscriptionProvider: provider }); }}>Reconnect {name}</button></ButtonGroup>
  </Card>;
}
