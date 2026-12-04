import { useEffect } from 'react';
import { Zap } from 'lucide-react';
import type { Bot } from '@shared/types';
import { effortLabel, fallbackShort, modelSelection, useModels } from '../lib/models';
import { lastModelLabel } from '../lib/modelMemory';
import { providerBrand } from '../lib/providerBrand';
import { useStore } from '../store';
import { ProviderMark } from './ProviderMark';
import '../styles/bot-model-label.css';

/** The chosen model and effort for one agent, from the same resolution the composer chip and server use. */
export function useBotModelSummary(bot: Pick<Bot, 'id' | 'model' | 'effort' | 'fast'>) {
  const catalog = useModels();
  const accountId = useStore(s => s.user?.id);
  useEffect(() => { void catalog.load(); }, [accountId, catalog.load]);
  const known = catalog.status === 'ready' && !!catalog.provider;
  if (known) {
    const { current, effort, fellBack } = modelSelection(bot, catalog);
    if (current) {
      const fast = !!bot.fast && (current.billing === 'plan' ? !!current.fast : catalog.canFast);
      return { name: fallbackShort(current.id, current.short), effort: effort ? effortLabel(effort, current) : '', provider: providerBrand(current.author) ?? current.id, fallbackProvider: catalog.provider, fast, fellBack };
    }
  }
  // Before the catalog loads (or without one), the remembered label keeps the row stable.
  const remembered = bot.model ? lastModelLabel(accountId, { id: bot.id, model: bot.model }) : '';
  return remembered && remembered !== 'Loading model' ? { name: remembered, effort: '', provider: providerBrand(remembered) ?? bot.model, fallbackProvider: null, fast: false, fellBack: false } : null;
}

export function BotModelLabel({ bot, className = '' }: { bot: Pick<Bot, 'id' | 'model' | 'effort' | 'fast'>; className?: string }) {
  const summary = useBotModelSummary(bot);
  if (!summary) return null;
  const text = `${summary.name}${summary.effort ? ` ${summary.effort}` : ''}${summary.fast ? ', Fast' : ''}`;
  return <span className={`bot-model-label ${className}`} data-bot-model={summary.name} aria-label={`Model: ${text}${summary.fellBack ? ', plan default' : ''}`} title={summary.fellBack ? 'The saved model is not offered by this plan, so the plan default runs.' : undefined}>
    <span className="bot-model-label__mark" aria-hidden><ProviderMark provider={summary.provider} fallbackProvider={summary.fallbackProvider} /></span>
    <span className="bot-model-label__name">{summary.name}</span>
    {summary.effort && <span className="bot-model-label__effort">{summary.effort}</span>}
    {summary.fast && <Zap size={12} className="bot-model-label__fast" aria-hidden />}
  </span>;
}
