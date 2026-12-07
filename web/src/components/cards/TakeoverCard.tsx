import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Check, MonitorUp, MoonStar, PlugZap } from 'lucide-react';
import type { CardBody, ComputerState, Row } from '@shared/types';
import { computersApi } from '../../lib/computersApi';
import { macApi } from '../../lib/macApi';
import { ComputerViewer } from '../ComputerViewer';
import { api, needsReauth, openPopup } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { usePageVisible } from '../../lib/usePageVisible';
import { useDisplayText } from '../../lib/useDisplayText';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { CardText } from './CardText';
import '../../styles/chat-handoff-cards.css';

type Takeover = Extract<CardBody, { card: 'takeover' }>;
type Mcp = Extract<CardBody, { card: 'mcp' }>;

const REFRESH_MS = 3000;
/** At most this much of what follows the card (the live "Needs your input" row) is kept in view with it. */
const MAX_BELOW = 180;
const MIN_SCREEN = 96;

/** Open the in-app viewer in Take control for this Bot's screen and browser (per-Bot browsers). */
export function takeOver(botId: string) {
  const state = useStore.getState();
  if (state.selectedBotId !== botId) state.selectBot(botId);
  // viewerControl is consumed by ComputerViewer, also when the viewer is already open in Watch or minimized.
  state.set({ viewerOpen: true, viewerControl: true, viewerMinimized: false });
}

/**
 * The tallest the screen thumbnail may be so the whole card, and the live row under it, fit in the chat's visible
 * height (chat fixes v2, t208u). A fixed 16:9 thumbnail at full column width made the card 380 to 416 px tall, so
 * on short viewports (phone browsers with toolbars, laptop windows) its top went under the chat header. Measured
 * from the real transcript, so it also holds in the Mac and phone app shells and with the keyboard open.
 */
function useScreenLimit(card: RefObject<HTMLElement | null>, screen: RefObject<HTMLElement | null>) {
  const [limit, setLimit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = card.current, scroller = el?.closest<HTMLElement>('.transcript');
    if (!el || !scroller) return;
    const measure = () => {
      const box = el.getBoundingClientRect(), view = scroller.getBoundingClientRect();
      const chrome = box.height - (screen.current?.getBoundingClientRect().height ?? 0);
      // What follows the card in the chat (the live row, the column's bottom padding); its own size never counts.
      const below = Math.max(0, scroller.scrollHeight - (box.bottom - view.top + scroller.scrollTop));
      const style = getComputedStyle(scroller);
      const padding = parseFloat(style.paddingTop) || 0;
      const next = Math.max(MIN_SCREEN, Math.floor(scroller.clientHeight - padding - chrome - Math.min(below, MAX_BELOW) - 8));
      setLimit(previous => previous !== null && Math.abs(previous - next) < 2 ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    return () => observer.disconnect();
  }, [card, screen]);
  return limit;
}

/**
 * The inline computer widget: a live thumbnail of one Bot's screen. The thumbnail only reads frames while the
 * computer is awake and the card is waiting (GET /api/bots/:id/screenshot peeks and never wakes a sleeping VM);
 * otherwise it shows a neutral placeholder. The whole screen is always shown: its real aspect ratio, never cropped,
 * scaled down in width when the chat is short.
 */
export function TakeoverPanel({ botId, active, actions, card, target, onTakeover }: { botId: string; active: boolean; actions?: ReactNode; card: RefObject<HTMLElement | null>; target?: 'mac' | 'cloud'; onTakeover?: () => void }) {
  const computer = useStore(s => s.computer);
  const botName = useStore(s => s.bots.find(b => b.id === botId)?.name ?? 'the agent');
  const visible = usePageVisible();
  const awake = target ? target === 'cloud' : computer?.status === 'running';
  const waking = !target && (computer?.status === 'starting' || computer?.status === 'resuming' || computer?.status === 'creating');
  const [frame, setFrame] = useState<string | null>(null);
  const [ratio, setRatio] = useState(16 / 9);
  const [noScreen, setNoScreen] = useState(false);
  const urls = useRef<string[]>([]);
  const screen = useRef<HTMLButtonElement>(null);
  const limit = useScreenLimit(card, screen);
  useEffect(() => () => { urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current = []; }, []);
  useEffect(() => {
    // A resolved card reads no frames; Take over still opens the live screen.
    if (!awake || !visible || !active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/screenshot${target === 'cloud' ? '?computer=cloud' : ''}`, { credentials: 'include', cache: 'no-store' });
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
  }, [botId, awake, visible, active, target]);
  const shown = !!frame && awake;
  const placeholder = target === 'mac' ? 'Open your Mac live screen' : waking ? 'Waking the computer' : !awake ? 'Computer asleep' : !active && !frame ? 'Open the live screen' : noScreen && !frame ? 'Screen opens when the agent uses it' : !frame ? 'Loading screen' : null;
  const size = limit === null ? undefined : { width: `min(100%, ${Math.floor(limit * ratio)}px)` };
  return (
    <div className="takeover-panel">
      <button ref={screen} type="button" className="takeover-panel__screen" style={{ aspectRatio: String(ratio), ...size }} onClick={onTakeover ?? (() => takeOver(botId))} aria-label={`Take over ${botName}'s screen`} data-live={shown && active ? 'true' : undefined}>
        {shown ? <img src={frame!} alt={`Live screen of ${botName}`} draggable={false}
          onLoad={event => { const { naturalWidth: w, naturalHeight: h } = event.currentTarget; if (w > 0 && h > 0 && Math.abs(w / h - ratio) > 0.01) setRatio(w / h); }} />
          : <span className="takeover-panel__placeholder" role="status">{!awake ? <MoonStar size={18} strokeWidth={1.75} aria-hidden /> : <MonitorUp size={18} strokeWidth={1.75} aria-hidden />}{placeholder}</span>}
      </button>
      {actions && <div className="takeover-panel__actions">{actions}</div>}
    </div>
  );
}

export function TakeoverCard({ row, body }: { row: Row; body: Takeover }) {
  const clean = useDisplayText();
  const botName = useStore(s => s.bots.find(b => b.id === body.botId)?.name ?? 'The agent');
  const live = useStore(s => s.computer?.status === 'running' && (!body.computer || s.computer.executionTarget === body.computer));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [viewer, setViewer] = useState<ComputerState | null>(null);
  const [opening, setOpening] = useState(false);
  const account = useStore(s => s.user?.id);
  const ref = useRef<HTMLDivElement>(null);
  const waiting = body.status === 'waiting' && !busy;
  // A new request for the user scrolls fully into view, even when the reader had scrolled up.
  useEffect(() => {
    if (body.status !== 'waiting') return;
    const frame = requestAnimationFrame(() => {
      const el = ref.current, scroller = el?.closest('.transcript');
      if (!el || !scroller) return;
      const box = el.getBoundingClientRect(), view = scroller.getBoundingClientRect();
      if (box.top < view.top || box.bottom > view.bottom) el.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [body.status]);
  const open = async () => {
    if (!body.computer) { takeOver(body.botId); return; }
    if (opening) return;
    setOpening(true); setError('');
    try {
      let computer: ComputerState;
      if (body.computer === 'cloud') {
        const { cloud } = await computersApi.inventory();
        if (!cloud) throw new Error('Your cloud computer is unavailable.');
        computer = { ...cloud, screens: cloud.screens.filter(s => s.status === 'running').map(s => ({ botId: s.botId, screenId: 'browser' })) };
      } else {
        const { mac, linked } = await macApi.status();
        if (!linked) throw new Error('Link this device to your Mac in Computers first.');
        if (mac.remoteControl === false) throw new Error('Remote control is off on your Mac. Turn it on in the Swarm Mac app.');
        computer = { provider: 'local', status: mac.stopped ? 'stopped' : mac.online ? 'running' : 'stopped', desktop: true, orgoId: null, error: null, screens: [] };
      }
      if (useStore.getState().user?.id === account) setViewer(computer);
    } catch (e) { if (useStore.getState().user?.id === account) setError((e as Error).message); }
    finally { setOpening(false); }
  };
  const done = async () => {
    setBusy(true); setError('');
    try { await api.takeoverDone(row.botId, row.seq, body.computer); }
    catch (e) { setBusy(false); setError((e as Error).message || 'Something went wrong'); }
  };
  const title = body.status === 'done' || busy ? `You finished on ${botName}'s screen` : body.status === 'waiting' ? `${botName} needs you on its screen` : `${botName}'s screen`;
  const finished = body.status === 'done' || busy;
  const sub = body.status === 'expired' ? 'The wait ended. Take over, then reply here to continue.' : <CardText text={body.reason} />;
  return (
    <div ref={ref} className={`card takeover-card${body.status === 'waiting' && !busy ? '' : ' is-resolved'}`} data-card="takeover" data-status={busy ? 'done' : body.status}>
      <div className="card__head">
        <span className="takeover-card__icon" aria-hidden><MonitorUp size={18} strokeWidth={1.75} /></span>
        <div className="card__titles">
          <div className="card__title">{title}</div>
          <div className="card__sub">{sub}</div>
        </div>
        {waiting && live && <span className="takeover-card__live" aria-label="Live screen">Live</span>}
      </div>
      {!finished && <TakeoverPanel card={ref} botId={body.botId} active={waiting} target={body.computer} onTakeover={() => void open()} actions={waiting ? <>
        <button type="button" className="btn btn--secondary" onClick={() => void done()}>I'm done</button>
        <button type="button" className="btn btn--primary" disabled={opening} onClick={() => void open()}>Take over</button>
      </> : <button type="button" className="btn btn--secondary" disabled={opening} onClick={() => void open()}>Take over</button>} />}
      {viewer && <ComputerViewer target={{ botId: body.botId, computer: viewer, control: true, cloud: body.computer === 'cloud', mac: body.computer === 'mac', onClose: () => setViewer(null) }} />}
      {finished && <div className="card__outcome is-allowed takeover-card__done"><Check size={12} aria-hidden /> Done. Control is back with {botName}.</div>}
      {error && <div className="card__error" role="alert">{clean(error)}</div>}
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
      {body.reason && pending && <div className="card__body"><CardText text={body.reason} /></div>}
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
