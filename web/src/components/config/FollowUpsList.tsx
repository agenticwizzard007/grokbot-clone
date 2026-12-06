import { useCallback, useEffect, useState } from 'react';
import { Card } from '../layout';
import { Icon } from '../Icon';
import { toast } from '../../lib/toast';
import { waitsApi, type FollowUp } from '../../lib/waitsApi';
import '../../styles/follow-ups.css';

/**
 * B8.7: the Bot's follow-ups (wait_until) with Cancel on each waiting one. Renders nothing while flag bot_waits is
 * off or when the Bot has none, so Bot settings stay as they were.
 */
export function FollowUpsList({ botId }: { botId: string }) {
  const [waits, setWaits] = useState<FollowUp[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback((signal?: AbortSignal) => waitsApi.list(botId, signal)
    .then(r => setWaits(r.enabled ? r.waits : []))
    .catch(() => { if (!signal?.aborted) setWaits([]); }), [botId]);
  useEffect(() => { const c = new AbortController(); void load(c.signal); return () => c.abort(); }, [load]);
  if (!waits?.length) return null;
  const cancel = async (w: FollowUp) => {
    if (busy) return;
    setBusy(w.id);
    try { await waitsApi.cancel(w.id); toast('Follow-up cancelled'); }
    catch (e) { toast((e as Error).message || 'Could not cancel the follow-up.', { tone: 'error' }); }
    finally { setBusy(null); void load(); }
  };
  return (
    <section className="follow-ups" aria-labelledby={`follow-ups-${botId}`}>
      <h3 className="follow-ups__title" id={`follow-ups-${botId}`}>Follow-ups</h3>
      <div className="cfg-list">
        {waits.map(w => (
          <Card key={w.id} className="cfg-item follow-ups__item" data-wait-status={w.status}>
            <span className="cfg-item__icon"><Icon name="clock" size={14} /></span>
            <div className="cfg-item__text">
              <div className="cfg-item__title follow-ups__text">{w.title}</div>
              <div className="cfg-item__sub follow-ups__text">{w.detail}</div>
              {w.reason && <div className="cfg-item__sub follow-ups__text">{w.reason}</div>}
            </div>
            {w.status === 'waiting' && <div className="cfg-item__actions">
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy === w.id} aria-label={`Cancel follow-up: ${w.title}`} onClick={() => void cancel(w)}>Cancel</button>
            </div>}
          </Card>
        ))}
      </div>
    </section>
  );
}
