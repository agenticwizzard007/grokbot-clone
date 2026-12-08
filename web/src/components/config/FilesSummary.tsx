import { Card, Row, Section } from '../layout';
import { Boxes, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AgentSetupView, Bot } from '@shared/types';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore } from '../../store';
import { ApiError } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { artifactApi } from '../../artifacts/api';
import { settingsRead } from '../../lib/settingsReads';
import { setupResourceText } from './setupResources';
import { SetupConnectionHelp } from './SetupConnectionHelp';

export function FilesSummary({ bot, onReports }: { bot: Bot; onReports: () => void }) {
  const userId = useStore(state => state.user?.id);
  const setupVersion = useVersion(`setup:${bot.id}`);
  const [reports, setReports] = useState('Loading artifacts...');
  const [setup, setSetup] = useState<AgentSetupView | null>();
  const [setupError, setSetupError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && useStore.getState().user?.id === userId;
    setReports('Loading artifacts...'); setSetup(undefined); setSetupError('');
    void settingsRead(signal => artifactApi.library(bot.id, 0, signal), controller.signal).then(({ total }) => {
      if (current()) setReports(total === 1 ? '1 artifact from this bot' : total ? `${total} artifacts from this bot` : 'No artifacts from this bot yet');
    }).catch(() => { if (current()) setReports('Could not load artifacts.'); });
    if (bot.kind !== 'room') void settingsRead(signal => configApi.agentSetup(bot.id, signal), controller.signal).then(value => {
      if (current()) setSetup(value);
    }).catch(error => {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 404) setSetup(null);
      else setSetupError('Could not check saved setup. Open Setup to try again.');
    });
    return () => controller.abort();
  }, [bot.id, bot.kind, bot.generation, bot.onboarding?.revision, userId, setupVersion]);
  const hasSetup = setup && Object.values(setup.files).some(text => text.trim());
  const resources = setup?.manifest.brief.shared_resources.map(setupResourceText).filter(text => /needs to be reconnected|could not connect|connection unavailable/i.test(text)) ?? [];
  return <div className="bot-artifact-summary">
    <Section title="Artifacts"><Card className="pb-entry-card"><button type="button" className="pb-entry-card__open" onClick={onReports}>
      <span className="pb-entry-card__tile"><Boxes size={18} aria-hidden /></span>
      <span className="pb-entry-card__text"><strong>Artifact library</strong><span role="status">{reports}</span></span>
      <ChevronRight size={18} className="pb-entry-card__chevron" aria-hidden />
    </button></Card></Section>
    {bot.kind !== 'room' && <Section title="Saved setup">
      <Card><Row title="Configuration"
        subtitle={<span role="status">{setupError || (setup === undefined ? 'Checking saved setup...' : hasSetup ? 'Saved setup and connections' : 'No saved setup yet.')}</span>}
        trailing={<button className="cfg-btn cfg-btn--secondary" type="button" onClick={() => useConfigUI.getState().setDetailsTab('configuration')}>View setup</button>} />
        {resources.map((text, index) => <p key={index}>{text}</p>)}<SetupConnectionHelp text={resources.join('\n')} />
      </Card>
    </Section>}
  </div>;
}
