import { useEffect, useState } from 'react';
import { configApi } from '../../lib/configApi';
import { openrouterApi, type OpenRouterStatus } from '../../lib/openrouterApi';
import { ModelPicker, refreshModels } from './ModelPicker';
import { useStore } from '../../store';
import { useModels } from '../../lib/models';
import { modelDisplayName } from '../../lib/modelDisplay';

/** Per-Bot model: a model id, or null for the server default. */
type Props = { botId?: string; value: string | null; onChange: (v: string | null) => void; detail?: string };
export function BotModelField(props: Props) {
  const accountId = useStore(s => s.user?.id);
  return <AccountBotModelField key={`${accountId}:${props.botId}`} {...props} />;
}

function AccountBotModelField({ botId, value, onChange, detail }: Props) {
  const catalog = useModels();
  const [billing, setBilling] = useState<'plan_claude' | 'plan_codex' | 'api' | null>(null);
  const [api, setApi] = useState<OpenRouterStatus | null>(null);
  const [loaded, setLoaded] = useState<{ draft: string | null; model: Awaited<ReturnType<typeof configApi.modelDefault>> } | null>(null);
  const [settled, setSettled] = useState<{ draft: string | null; attempt: number; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void catalog.load();
    // These local reads do not wait for a CLI catalog probe. Explicit Bot billing wins.
    if (botId) configApi.modelBilling(botId, controller.signal).then(view => {
      if (!controller.signal.aborted) setBilling(view.enabled ? view.billing : null);
    }).catch(() => {});
    openrouterApi.status(controller.signal).then(status => {
      if (!controller.signal.aborted) setApi(status);
    }).catch(() => {});
    return () => controller.abort();
  }, [botId, catalog.load]);
  useEffect(() => {
    const controller = new AbortController();
    configApi.modelDefault(botId, controller.signal, value).then((model) => {
      if (controller.signal.aborted) return;
      refreshModels();
      setLoaded({ draft: value, model });
      setSettled({ draft: value, attempt, error: null });
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setSettled({ draft: value, attempt, error: err instanceof Error ? err.message : 'Could not check the selected provider.' });
    });
    return () => controller.abort();
  }, [botId, value, attempt]);

  // Match agentCli/accountAgentCli: billing override, otherwise the account plan or
  // the draft's other connected plan. Clearing the draft returns to the account default.
  const accountPlan = catalog.provider === 'codex-cli' ? 'codex' : catalog.provider === 'claude-cli' ? 'claude' : null;
  const otherPlan = accountPlan ? catalog.plans.find(plan => value?.startsWith(`${plan.provider}/`)) : undefined;
  const plan = billing === 'plan_codex' ? 'codex' : billing === 'plan_claude' ? 'claude' : billing === 'api' ? null : otherPlan?.provider ?? accountPlan;
  // A personal API connection can be selected while a plan is the account default.
  // In that case `active` is false, but a Bot pinned to API still uses that connection.
  const personalApi = api?.selected || api?.active;
  const knownApi = loaded && !/^(claude|codex)-cli$/.test(loaded.model.provider) ? loaded.model : null;
  const apiProvider = personalApi ? 'openrouter' : knownApi?.provider ?? (!accountPlan ? catalog.provider : null)
    ?? (api?.provider === 'direct' || api?.provider === 'openrouter' ? api.provider : 'api');
  const provider = plan ? `${plan}-cli` : apiProvider;
  const defaultId = plan ? (plan === accountPlan ? catalog.defaultModel : catalog.plans.find(p => p.provider === plan)?.defaultModel) ?? `${plan}/default`
    : personalApi ? api.model : knownApi?.id ?? (catalog.billing === 'api' ? catalog.defaultModel : apiProvider === 'api' ? null : api?.defaultModel);
  const known = catalog.byId.get(defaultId ?? '');
  const fallback = loaded?.model.provider === provider ? loaded.model : { provider, id: defaultId ?? '', name: known?.name ?? (defaultId === 'codex/default' ? 'Codex CLI default' : defaultId === 'claude/default' ? 'Claude Code default' : defaultId || 'Account model') };
  const pending = settled?.draft !== value || settled.attempt !== attempt;
  const error = pending ? null : settled.error;
  // Keep both the DOM node and its confirmed label while the latest answer is pending.
  const resolved = loaded && (pending || !error) ? loaded.model : fallback;
  const shownValue = pending && loaded ? loaded.draft : value;
  const selected = resolved.provider === 'codex-cli' ? 'codex' : resolved.provider === 'claude-cli' ? 'claude' : null;
  const defaultLabel = modelDisplayName(resolved.id, resolved.name);
  const explicit = shownValue && (selected ? shownValue.startsWith(`${selected}/`) && shownValue !== `${selected}/default`
    : !/^(claude|codex)\//.test(shownValue) && (resolved.provider === 'api' || (resolved.provider === 'openrouter') === shownValue.includes('/')));
  return (
    <>
      <ModelPicker label="Bot model" value={explicit ? shownValue : null} onChange={onChange} defaultLabel={defaultLabel} detail={detail} />
      {pending && <div className="cfg-hint" role="status">Checking provider...</div>}
      {error && <div className="cfg-error" role="status">{error} <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setAttempt((current) => current + 1)}>Retry provider status</button></div>}
    </>
  );
}
