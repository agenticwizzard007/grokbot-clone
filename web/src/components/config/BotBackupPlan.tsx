import { useEffect, useId, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import '../../styles/bot-runs-on.css';

/**
 * Bot settings, Model section: "If this plan hits its limit" (S21, flag backup_plan; MPR-03.7). Wait for reset is the
 * default; "Use my other plan" lets this Bot answer on the account's other plan while its own plan is at its limit.
 * Plan to plan only, never an API key. The server writes every sentence. With the flag off or log the server answers
 * { enabled: false } and nothing renders. A Bot without a plan has no choice to show.
 */
type Choice = 'wait' | 'other_plan';
type View = { enabled: false } | {
  enabled: true; choice: Choice; plan: 'claude' | 'codex' | null; other: 'claude' | 'codex' | null;
  options: { value: Choice; label: string }[]; detail: string | null; otherConnected: boolean;
};

async function call(method: 'GET' | 'PUT', botId: string, body?: unknown): Promise<View> {
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/backup-plan`, { method, credentials: 'include',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const value = await res.json().catch(() => null) as (View & { error?: string }) | null;
  if (!res.ok || !value) throw new Error(value?.error || 'Something went wrong. Try again.');
  return value;
}

export function BotBackupPlan({ bot }: { bot: Bot }) {
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelId = useId();
  const options = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    let current = true;
    call('GET', bot.id).then(v => { if (current) setView(v); }).catch(() => {});
    return () => { current = false; };
  }, [bot.id, bot.model]);
  if (!view?.enabled || !view.plan) return null;

  const choose = async (choice: Choice) => {
    if (busy || choice === view.choice) return;
    setBusy(true); setError(null);
    try { setView(await call('PUT', bot.id, { choice })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const index = Math.max(0, view.options.findIndex(o => o.value === view.choice));
  const move = (event: React.KeyboardEvent, i: number) => {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (i + step + view.options.length) % view.options.length;
    options.current[next]?.focus();
    void choose(view.options[next].value);
  };

  return <div className="cfg-field bot-runs-on bot-backup-plan" data-testid="bot-backup-plan">
    <span className="cfg-field__label" id={labelId}>If this plan hits its limit</span>
    <div className="bot-runs-on__options" role="radiogroup" aria-labelledby={labelId} aria-busy={busy || undefined}>
      {view.options.map((o, i) => {
        const checked = o.value === view.choice;
        return <button key={o.value} ref={el => { options.current[i] = el; }} type="button" role="radio" aria-checked={checked}
          tabIndex={i === index ? 0 : -1} className={`bot-runs-on__option${checked ? ' is-selected' : ''}`} disabled={busy && !checked}
          onClick={() => void choose(o.value)} onKeyDown={e => move(e, i)} data-value={o.value}>
          <span className="bot-runs-on__dot" aria-hidden />
          <span className="bot-runs-on__label">{o.label}</span>
        </button>;
      })}
    </div>
    {view.detail && <p className="bot-runs-on__detail" data-testid="bot-backup-plan-detail">{view.detail}</p>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
  </div>;
}
