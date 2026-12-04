import { useEffect, useRef, useState } from 'react';
import { MonitorUp, MoonStar, PlugZap } from 'lucide-react';
import type { CardBody, Row } from '@shared/types';
import { api, needsReauth, openPopup } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { usePageVisible } from '../../lib/usePageVisible';
import { useDisplayText } from '../../lib/useDisplayText';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import '../../styles/chat-handoff-cards.css';

type Takeover = Extract<CardBody, { card: 'takeover' }>;
type Mcp = Extract<CardBody, { card: 'mcp' }>;

const REFRESH_MS = 3000;

/** Open the in-app viewer in Take control for this Bot's screen and browser (per-Bot browsers). */
export function takeOver(botId: string) {
  const state = useStore.getState();
  if (state.selectedBotId !== botId) state.selectBot(botId);
  // viewerControl is consumed by ComputerViewer, also when the viewer is already open in Watch.
  state.set({ viewerOpen: true, viewerControl: true });
}

/**
 * The inline computer widget: a live thumbnail of one Bot's screen and a Take over button. The thumbnail only
 * reads frames while the computer is awake (GET /api/bots/:id/screenshot peeks and never wakes a sleeping VM);
 * otherwise it shows a neutral "asleep" placeholder. Refreshes every few seconds while the card is active.
 */
export function TakeoverPanel({ botId, active, reason }: { botId: string; active: boolean; reason?: string }) {
  const computer = useStore(s => s.computer);
  const botName = useStore(s => s.bots.find(b => b.id === botId)?.name ?? 'the agent');
  const visible = usePageVisible();
  const awake = computer?.status === 'running';
  const [frame, setFrame] = useState<string | null>(null);
  const [noScreen, setNoScreen] = useState(false);
  const urls = useRef<string[]>([]);
  useEffect(() => () => { urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current = []; }, []);
  useEffect(() => {
    // A resolved card reads no frames; Take over still opens the live screen.
    if (!awake || !visible || !active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/screenshot`, { credentials: 'include', cache: 'no-store' });
        if (!alive) return;
        if (response.status === 200) {
          const url = URL.createObjectURL(await response.blob());
          if (!alive) { URL.revokeObjectURL(url); return; }
          urls.current.push(url);
          // Keep the previous frame until the new one is shown, then release older ones.
          while (urls.current.length > 2) URL.revokeObjectURL(urls.current.shift()!);
          setFrame(url); setNoScreen(false);
        } else if (response.status === 204) setNoScreen(true);
      } catch { /* keep the last frame */ }
      if (alive && active) timer = setTimeout(load, REFRESH_MS);
    };
    void load();
    return () => { alive = false; clearTimeout(timer); };
  }, [botId, awake, visible, active]);
  const placeholder = !awake ? 'Computer asleep' : !active && !frame ? 'Open the live screen' : noScreen && !frame ? 'Screen opens when the agent uses it' : !frame ? 'Loading screen' : null;
  return (
    <div className="takeover-panel">
      <button type="button" className="takeover-panel__screen" onClick={() => takeOver(botId)} aria-label={`Take over ${botName}'s screen`}>
        {frame && awake ? <img src={frame} alt={`Live screen of ${botName}`} draggable={false} />
          : <span className="takeover-panel__placeholder" role="status">{!awake ? <MoonStar size={18} strokeWidth={1.75} aria-hidden /> : <MonitorUp size={18} strokeWidth={1.75} aria-hidden />}{placeholder}</span>}
        {frame && awake && active && <span className="takeover-panel__live" aria-hidden>Live</span>}
      </button>
      <div className="takeover-panel__foot">
        {reason && <span className="takeover-panel__reason">{reason}</span>}
        <button type="button" className="btn btn--primary takeover-panel__button" onClick={() => takeOver(botId)}>Take over</button>
      </div>
    </div>
  );
}

export function TakeoverCard({ body }: { row: Row; body: Takeover }) {
  const clean = useDisplayText();
  const botName = useStore(s => s.bots.find(b => b.id === body.botId)?.name ?? 'The agent');
  const waiting = body.status === 'waiting';
  return (
    <div className={`card takeover-card${waiting ? '' : ' is-resolved'}`} data-card="takeover">
      <div className="card__head">
        <span className="takeover-card__icon" aria-hidden><MonitorUp size={18} strokeWidth={1.75} /></span>
        <div className="card__titles">
          <div className="card__title">{waiting ? `${botName} needs you on its screen` : `${botName}'s screen`}</div>
          <div className="card__sub">{waiting ? 'Take over to do this step yourself. Your input goes only to this agent’s browser.' : body.status === 'done' ? 'Done. The agent continues from here.' : 'The wait ended. Take over, then reply here to continue.'}</div>
        </div>
      </div>
      <TakeoverPanel botId={body.botId} active={waiting} reason={clean(body.reason)} />
    </div>
  );
}

// ---------------- MCP server from chat ----------------

export function McpCard({ row, body }: { row: Row; body: Mcp }) {
  const clean = useDisplayText();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  useEffect(() => { setWaiting(false); }, [body.status]);
  const run = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key); setError('');
    try { await work(); } catch (e) { setError(needsReauth(e) ? 'For your security, sign in again in this app, then select Connect on this card.' : (e as Error).message || 'Something went wrong'); } finally { setBusy(null); }
  };
  const decide = (decision: 'allow' | 'deny' | 'retry') => run(decision, () => api.decideMcp(row.botId, row.seq, body.requestId, decision));
  const connect = () => run('connect', async () => {
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await configApi.authorizeMcpServer(body.serverId!);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setWaiting(true);
    } catch (e) { popup?.close(); throw e; }
  });
  let host = body.url;
  try { host = new URL(body.url).host; } catch { /* keep */ }
  const pending = body.status === 'pending';
  return (
    <div className={`card mcp-card${pending || body.status === 'needs_auth' ? '' : ' is-resolved'}`} data-card="mcp">
      <div className="card__head">
        <span className="takeover-card__icon" aria-hidden><PlugZap size={18} strokeWidth={1.75} /></span>
        <div className="card__titles">
          <div className="card__title">{body.status === 'connected' ? `${clean(body.name)} connected` : `Add MCP server ${clean(body.name)}`}</div>
          <div className="card__sub">{host} · {body.transport === 'sse' ? 'SSE' : 'HTTP'} · {body.assign === 'all' ? 'all agents' : 'this agent only'}</div>
        </div>
        {pending && <span className="approval-card__chip">Needs approval</span>}
      </div>
      {body.reason && pending && <div className="card__body">{clean(body.reason)}</div>}
      {pending && <>
        <div className="card__body mcp-card__note">Nothing is saved until you allow it. Its tools ask before acting.</div>
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => void decide('deny')}>Don't allow</button>
          <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => void decide('allow')}>{busy === 'allow' ? 'Adding…' : 'Allow'}</button>
        </div>
      </>}
      {body.status === 'testing' && <div className="card__body" role="status">Testing the connection…</div>}
      {body.status === 'needs_auth' && <>
        <div className="card__body">This server needs you to sign in to it. Connect opens its sign-in in a new tab; the agent continues when it is connected.</div>
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => void decide('retry')}>Check again</button>
          <button type="button" className="btn btn--primary" disabled={!!busy || !body.serverId} onClick={() => void connect()}>{waiting ? 'Waiting for sign-in…' : 'Connect'}</button>
        </div>
      </>}
      {body.status === 'failed' && <>
        <div className="card__error" role="alert">{clean(body.error ?? 'The connection test failed.')}</div>
        {body.serverId && <div className="card__actions"><button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => void decide('retry')}>{busy === 'retry' ? 'Testing…' : 'Try again'}</button></div>}
      </>}
      {(body.status === 'connected' || body.status === 'denied') && (
        <div className={`card__outcome is-${body.status === 'connected' ? 'allowed' : 'denied'}`}>
          <Icon name={body.status === 'connected' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'connected' ? `Connected with ${body.toolCount ?? 0} ${body.toolCount === 1 ? 'tool' : 'tools'}` : 'Not added. Nothing was saved.'}
        </div>
      )}
      {error && <div className="card__error" role="alert">{clean(error)}</div>}
    </div>
  );
}
