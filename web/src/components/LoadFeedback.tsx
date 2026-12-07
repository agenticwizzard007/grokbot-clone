import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  // While the live connection is down the chat says Reconnecting... instead: a roster already on
  // screen stays as it is, and the resync on reconnect refreshes it quietly.
  const reconnecting = useStore(s => !s.sseConnected);
  // A refresh of a roster already on screen (a roster event, a reconnect resync) stays quiet unless it is
  // slow, so a fast refresh never flashes a banner (FIX-E).
  const refreshing = loaded && loading && !error;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!refreshing) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), 800);
    return () => clearTimeout(timer);
  }, [refreshing]);
  if (loaded && (reconnecting || (!error && !(refreshing && slow)))) return null;
  return <LoadFeedback label="Bots" error={error} loading={loading || (!loaded && !error)} stale={loaded || hasBots} onRetry={() => { void useStore.getState().loadBots().catch(() => {}); }} />;
}

/** Keep the notice layer at zero height, reserving its content in the thread's top border. */
export function ChatNotices() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const content = ref.current;
    const chat = content?.closest<HTMLElement>('.chat');
    if (!content || !chat) return;
    const measure = () => {
      const height = Math.ceil(content.getBoundingClientRect().height);
      const previous = parseFloat(chat.style.getPropertyValue('--chat-notices-height')) || 0;
      if (height === previous) return;
      const transcript = chat.querySelector<HTMLElement>('.transcript');
      const top = transcript?.scrollTop ?? 0;
      const atBottom = transcript && transcript.scrollHeight - top - transcript.clientHeight < 40;
      chat.style.setProperty('--chat-notices-height', `${height}px`);
      // Absorb the border change before paint, keeping the visible messages in place.
      if (transcript) transcript.scrollTop = atBottom ? transcript.scrollHeight : top + height - previous;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => { observer.disconnect(); chat.style.removeProperty('--chat-notices-height'); };
  }, []);
  return <div className="chat__notices"><div ref={ref} className="chat__notice-content"><RosterFeedback /><ConnectionFeedback /></div></div>;
}

/** A drop shows after this long, so an instant reconnect stays silent. The first connect gets longer. */
export const RECONNECTING_NOTICE_MS = 1500;
export const FIRST_CONNECT_NOTICE_MS = 5000;
/** Reconnecting retries on its own; a manual Try again appears only after this long. */
export const RECONNECT_TRY_AGAIN_MS = 30_000;
let connectedOnce = false;
/** True once live updates have been down briefly; reconnects that complete quickly stay quiet. */
export function useConnectionLost() {
  const connected = useStore(s => s.sseConnected);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (connected) { connectedOnce = true; setLost(false); return; }
    const timer = setTimeout(() => setLost(true), connectedOnce ? RECONNECTING_NOTICE_MS : FIRST_CONNECT_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [connected]);
  return lost;
}

/**
 * Under the chat header, with its height reserved before the thread (see .chat__notices). The
 * messages stay as they are; the stream retries with backoff and the notice clears on reconnect.
 */
export function ConnectionFeedback() {
  const lost = useConnectionLost();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!lost) return;
    const timer = setTimeout(() => setSlow(true), RECONNECT_TRY_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [lost]);
  if (!lost) return null;
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;
  return <Page type="chat" className="connection-page"><Card className="connection-feedback" role="status">
    <div className="connection-feedback__text">
      {offline ? <WifiOff size={18} aria-hidden /> : <RefreshCw size={18} className="connection-feedback__spin" aria-hidden />}
      <div><strong>{offline ? 'You are offline' : 'Reconnecting...'}</strong><p>Messages send when the connection is back.</p></div>
    </div>
    {slow && <button type="button" className="btn btn--secondary" onClick={() => window.dispatchEvent(new Event('swarm:resume'))}><RefreshCw size={16} aria-hidden />Try again</button>}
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
