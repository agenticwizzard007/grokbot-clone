import { useEffect, useState } from 'react';
import { configApi } from '../../lib/configApi';
import { ModelPicker, refreshModels } from './ModelPicker';
import { useStore } from '../../store';
import { modelDisplayName } from '../../lib/modelDisplay';

/** Per-Bot model: a model id, or null for the server default. */
type Props = { botId?: string; value: string | null; onChange: (v: string | null) => void; detail?: string };
export function BotModelField(props: Props) {
  const accountId = useStore(s => s.user?.id);
  return <AccountBotModelField key={`${accountId}:${props.botId}`} {...props} />;
}

function AccountBotModelField({ botId, value, onChange, detail }: Props) {
  const [loaded, setLoaded] = useState<{ draft: string | null; model: Awaited<ReturnType<typeof configApi.modelDefault>> } | null>(null);
  const resolved = loaded?.draft === value ? loaded.model : null;
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    configApi.modelDefault(botId, controller.signal, value).then((model) => {
      if (controller.signal.aborted) return;
      refreshModels();
      setLoaded({ draft: value, model });
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not check the selected provider.');
    });
    return () => controller.abort();
  }, [botId, value, attempt]);

  const selected = resolved?.provider === 'codex-cli' ? 'codex' : resolved?.provider === 'claude-cli' ? 'claude' : null;
  const defaultLabel = resolved ? modelDisplayName(resolved.id, resolved.name) : undefined;
  const explicit = value && (selected ? value.startsWith(`${selected}/`) && value !== `${selected}/default`
    : !/^(claude|codex)\//.test(value) && (resolved?.provider === 'openrouter') === value.includes('/'));
  return (
    <>
      {resolved ? <ModelPicker key={selected ?? 'api'} label="Bot model" value={explicit ? value : null} onChange={onChange} defaultLabel={defaultLabel} detail={detail} />
        : <button type="button" className="model-picker__button text-input" aria-label={`Bot model: ${error ? 'Provider status unavailable' : 'Checking provider...'}`} disabled>{error ? 'Provider status unavailable' : 'Checking provider...'}</button>}
      {error && <div className="cfg-error" role="alert">{error} <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setAttempt((current) => current + 1)}>Retry provider status</button></div>}
    </>
  );
}
