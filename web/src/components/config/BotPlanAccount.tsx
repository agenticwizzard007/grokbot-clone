import { useEffect, useId, useState } from 'react';
import type { Bot } from '@shared/types';
import { cliApi, type BotPlanAccountView } from '../../lib/cliApi';
import { useConfigUI } from '../../configStore';
import '../../styles/plan-accounts.css';

/**
 * Bot settings, Model: which plan account the Bot runs on (S22, flag multi_plan_accounts; PAR-44, PAR-59). Shown only
 * when the Bot's provider has more than one account (or the Bot already names one). Flag off: { enabled: false }, no
 * picker. A native select, so it works at 390 wide and inside both apps. A change applies to new runs only.
 */
export function BotPlanAccount({ bot }: { bot: Bot }) {
  const [view, setView] = useState<BotPlanAccountView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  useEffect(() => {
    const controller = new AbortController();
    cliApi.botAccount(bot.id, controller.signal).then(setView).catch(() => {});
    return () => controller.abort();
  }, [bot.id, bot.model]);
  if (!view?.enabled || !view.show) return null;

  const choose = async (value: string) => {
    setBusy(true); setError(null);
    try { setView(await cliApi.setBotAccount(bot.id, value || null)); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <div className="cfg-field bot-plan-account" data-testid="bot-plan-account">
    <label className="cfg-field__label" htmlFor={id}>Plan account</label>
    <select id={id} className="text-input bot-plan-account__select" value={view.value ?? ''} disabled={busy} onChange={e => void choose(e.target.value)}>
      {view.options.map(o => <option key={o.value ?? 'default'} value={o.value ?? ''}>{o.label}</option>)}
    </select>
    {view.blocked && <div className="bot-plan-account__blocked" role="alert" data-testid="bot-plan-account-blocked">
      <p>{view.blocked}</p>
      <button type="button" className="btn btn--secondary" onClick={() => useConfigUI.getState().openAppSettings('subscriptions', view.provider ?? undefined)}>Plan accounts</button>
    </div>}
    {error && <p className="cfg-error" role="alert">{error}</p>}
  </div>;
}
