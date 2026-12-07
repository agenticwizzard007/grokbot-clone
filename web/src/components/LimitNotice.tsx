import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import type { Row, RowBody } from '@shared/types';
import { useStore } from '../store';
import { useDisplayText } from '../lib/useDisplayText';
import '../styles/limit-notice.css';

/**
 * Plan limit notices (B5.1 to B5.5). The server writes every sentence in the account's time zone; these components
 * only show it and send the person's choice: "Continue when it resets", "Not now", and "Send anyway".
 */
export const isLimitNotice = (b: RowBody) => b.type === 'notice' && !!b.limit;

async function call<T>(method: 'GET' | 'POST', path: string): Promise<T> {
  const res = await fetch(`/api${path}`, { method, credentials: 'include' });
  const body = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(body?.error || res.statusText || 'Something went wrong. Try again.');
  return body as T;
}

/** In the transcript where the request stopped: the limit, when it resets, and what to do. */
export function LimitNotice({ row }: { row: Row }) {
  const clean = useDisplayText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<{ active: boolean | null; text: string; resetsAt: number | null } | null>(null);
  const [recheck, setRecheck] = useState(0);
  const rowCount = useStore(s => Object.keys(s.transcripts[row.botId]?.bySeq ?? {}).length);
  const running = useStore(s => !!s.live[row.botId]?.isRunning);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const value = await call<NonNullable<typeof state>>('GET', `/bots/${encodeURIComponent(row.botId)}/limit/${row.seq}`);
        if (!current) return;
        setState(value);
        if (value.active !== true) return;
        const delay = value.resetsAt === null ? 30_000 : Math.min(30_000, Math.max(0, value.resetsAt - Date.now()) + 1500);
        timer = setTimeout(() => void read(), delay);
      } catch { if (current) timer = setTimeout(() => void read(), 30_000); }
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [row.botId, row.seq, row.updatedSeq, rowCount, running, recheck]);
  const b = row.body;
  if (b.type !== 'notice' || !b.limit) return null;
  const open = b.limit.actions && !b.limit.status && state?.active !== false;
  const act = async (action: 'continue' | 'not-now') => {
    setBusy(true); setError(null);
    try {
      await call('POST', `/bots/${encodeURIComponent(row.botId)}/limit/${row.seq}/${action}`);
      await useStore.getState().loadRows(row.botId, { resync: true });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); setRecheck(n => n + 1); }
  };
  return <div className="limit-notice" role="status" data-row-seq={row.seq} data-testid="limit-notice">
    <Clock size={18} aria-hidden className="limit-notice__icon" />
    <div className="limit-notice__body">
      <p className="limit-notice__text">{clean(state?.text ?? b.text)}</p>
      {open && <div className="limit-notice__actions">
        <button type="button" className="btn btn--primary" disabled={busy || !state} onClick={() => void act('continue')} data-testid="limit-continue">Continue when it resets</button>
        <button type="button" className="btn btn--secondary" disabled={busy || !state} onClick={() => void act('not-now')} data-testid="limit-not-now">Not now</button>
      </div>}
      {error && <div className="limit-notice__error" role="alert">{error}</div>}
    </div>
  </div>;
}

type Paused = { paused: false; enabled?: boolean } | { paused: true; text: string; resetsAt: number | null; held: number };

/**
 * Above the composer during an active plan hold (B5.5): shown while the person types, and while a message they sent
 * waits for the reset. "Send anyway" sends the waiting messages now, once.
 */
export function LimitPausedNotice({ botId, draft }: { botId: string; draft: string }) {
  const rowCount = useStore(s => Object.keys(s.transcripts[botId]?.bySeq ?? {}).length);
  const running = useStore(s => !!s.live[botId]?.isRunning);
  const [state, setState] = useState<Paused | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [recheck, setRecheck] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDisabled(false); setState(null); }, [botId]);
  useEffect(() => {
    if (disabled) return;
    let current = true;
    call<Paused>('GET', `/bots/${encodeURIComponent(botId)}/limit`)
      .then(value => { if (!current) return; setState(value); if (!value.paused && value.enabled === false) setDisabled(true); })
      .catch(() => {});
    return () => { current = false; };
  }, [botId, rowCount, running, recheck, disabled]);
  // Another Bot can clear this shared hold early, including one with no known reset.
  useEffect(() => {
    if (!state?.paused) return;
    const delay = state.resetsAt === null ? 30_000 : Math.min(30_000, Math.max(state.resetsAt - Date.now(), 0) + 1500);
    const timer = setTimeout(() => setRecheck(n => n + 1), delay);
    return () => clearTimeout(timer);
  }, [state]);
  if (!state?.paused || (!draft.trim() && !state.held)) return null;
  const sendAnyway = async () => {
    setSending(true); setError(null);
    try {
      await call('POST', `/bots/${encodeURIComponent(botId)}/limit/send-anyway`);
      setState({ ...state, held: 0 });
      await useStore.getState().loadRows(botId, { resync: true });
    } catch (e) { setError((e as Error).message); }
    finally { setSending(false); setRecheck(n => n + 1); }
  };
  return <div className="limit-paused" role="status" data-testid="limit-paused">
    <Clock size={16} aria-hidden className="limit-paused__icon" />
    <p className="limit-paused__text">{error ?? state.text}</p>
    {state.held > 0 && <button type="button" className="btn btn--secondary" disabled={sending} onClick={() => void sendAnyway()} data-testid="limit-send-anyway">Send anyway</button>}
  </div>;
}
