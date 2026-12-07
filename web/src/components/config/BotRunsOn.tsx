import { useEffect, useId, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { useModels } from '../../lib/models';
import { useConfigUI } from '../../configStore';
import '../../styles/bot-runs-on.css';

/**
 * Bot settings, Model section: "Runs on" (S16, flag per_bot_binding; B11.1 and B11.2). The server writes every
 * sentence; this shows the four choices, the Bot's model and effort, and the blocked state when its plan is signed out.
 * With the flag off the server answers { enabled: false } and nothing renders. A change applies to new runs only.
 */
type Billing = 'plan_claude' | 'plan_codex' | 'api' | null;
type View = { enabled: false } | {
  enabled: true; billing: Billing; options: { value: Billing; label: string }[];
  runsOn: { billing: 'plan' | 'api'; plan: 'claude' | 'codex' | null }; detail: string;
  blocked: { plan: 'claude' | 'codex'; text: string } | null;
};

async function call(method: 'GET' | 'PUT', botId: string, body?: unknown): Promise<View> {
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/binding`, { method, credentials: 'include',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const value = await res.json().catch(() => null) as (View & { error?: string }) | null;
  if (!res.ok || !value) throw new Error(value?.error || 'Something went wrong. Try again.');
  return value;
}

export function BotRunsOn({ bot, onChange }: { bot: Bot; onChange?: () => void }) {
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelId = useId();
  const options = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    let current = true;
    call('GET', bot.id).then(v => { if (current) setView(v); }).catch(() => {});
    return () => { current = false; };
  }, [bot.id, bot.model, bot.effort]);
  if (!view?.enabled) return null;

  const choose = async (billing: Billing) => {
    if (busy || billing === view.billing) return;
    setBusy(true); setError(null);
    try { setView(await call('PUT', bot.id, { billing })); onChange?.(); void useModels.getState().load(true); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const index = Math.max(0, view.options.findIndex(o => o.value === view.billing));
  const move = (event: React.KeyboardEvent, i: number) => {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (i + step + view.options.length) % view.options.length;
    options.current[next]?.focus();
    void choose(view.options[next].value);
  };
  // "Switch AI": move to the choices, on the first one that is not the signed out plan.
  const switchAi = () => {
    const blockedPlan = view.blocked ? `plan_${view.blocked.plan}` : null;
    const target = view.options.findIndex(o => o.value !== view.billing && o.value !== blockedPlan && o.value !== null);
    options.current[target < 0 ? 0 : target]?.focus();
  };

  return <div className="cfg-field bot-runs-on" data-testid="bot-runs-on">
    <span className="cfg-field__label" id={labelId}>Runs on</span>
    <div className="bot-runs-on__options" role="radiogroup" aria-labelledby={labelId} aria-busy={busy || undefined}>
      {view.options.map((o, i) => {
        const checked = o.value === view.billing;
        return <button key={o.value ?? 'default'} ref={el => { options.current[i] = el; }} type="button" role="radio" aria-checked={checked}
          tabIndex={i === index ? 0 : -1} className={`bot-runs-on__option${checked ? ' is-selected' : ''}`} disabled={busy && !checked}
          onClick={() => void choose(o.value)} onKeyDown={e => move(e, i)} data-value={o.value ?? 'default'}>
          <span className="bot-runs-on__dot" aria-hidden />
          <span className="bot-runs-on__label">{o.label}</span>
        </button>;
      })}
    </div>
    <p className="bot-runs-on__detail" data-testid="bot-runs-on-detail">{view.detail}</p>
    {view.blocked && <div className="bot-runs-on__blocked" role="alert" data-testid="bot-runs-on-blocked">
      <p className="bot-runs-on__blocked-text">{view.blocked.text}</p>
      <div className="bot-runs-on__actions">
        <button type="button" className="btn btn--primary" onClick={() => useConfigUI.getState().openAppSettings('subscriptions', view.blocked!.plan)}>Sign in</button>
        <button type="button" className="btn btn--secondary" onClick={switchAi}>Switch AI</button>
      </div>
    </div>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
  </div>;
}
