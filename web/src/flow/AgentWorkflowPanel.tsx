import { useEffect, useId, useState } from 'react';
import type { AgentSetupView, Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { openConversation, useVersion } from '../configStore';
import { useStore } from '../store';
import { prefillComposer } from '../components/Composer';
import { WorkflowPlans } from './WorkflowPlans';

export function AgentWorkflowPanel({ bots, botId }: { bots: Bot[]; botId?: string }) {
  const userId = useStore(state => state.user?.id);
  const agents = bots.filter(bot => bot.kind !== 'room');
  const [chosen, setChosen] = useState('');
  const [open, setOpen] = useState(true);
  const bot = botId ? agents.find(bot => bot.id === botId) : agents.find(bot => bot.id === chosen) ?? agents.find(bot => !bot.isPrimary) ?? agents[0];
  const id = useId();
  if (!bot) return null;
  return <section className="agent-workflow" aria-label="Agent workflow plan">
    <div className="agent-workflow__select"><label htmlFor={id}>Workflow for</label><select id={id} value={bot.id} disabled={!!botId} onChange={event => setChosen(event.target.value)}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open} aria-controls={`${id}-map`}>{open ? 'Hide map' : 'Show map'}</button></div>
    <div id={`${id}-map`} hidden={!open}><SavedWorkflow key={JSON.stringify([userId, bot.id, bot.generation])} bot={bot} userId={userId} /></div>
  </section>;
}

function SavedWorkflow({ bot, userId }: { bot: Bot; userId?: string }) {
  const version = useVersion(`setup:${bot.id}`);
  const [data, setData] = useState<AgentSetupView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    setLoading(true); setError('');
    configApi.agentSetup(bot.id, controller.signal).then(value => {
      if (current && useStore.getState().user?.id === userId) setData(value);
    }).catch(failure => {
      if (!current || useStore.getState().user?.id !== userId) return;
      setData(null);
      if (failure.status !== 404) setError('Couldn’t load the saved workflow.');
    }).finally(() => { if (current && useStore.getState().user?.id === userId) setLoading(false); });
    return () => { current = false; controller.abort(); };
  }, [bot.id, bot.onboarding?.revision, userId, version, refresh]);
  useEffect(() => {
    const reload = () => setRefresh(value => value + 1);
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, []);
  const request = () => {
    prefillComposer(bot.id, 'Please map and save my workflow as a visual flowchart in Tasks. Show what starts it, where you get information, each action you take, decisions and approval steps, and where you send the results. Use the agreed workflow and name the sources and destinations; ask me about anything that is still unknown.');
    openConversation(bot.id);
  };
  if (loading) return <p className="agent-workflow__state" role="status">Loading the agent’s workflow…</p>;
  if (error) return <p className="agent-workflow__state" role="alert">{error}<button type="button" onClick={() => setRefresh(value => value + 1)}>Retry workflow</button></p>;
  return <WorkflowPlans workflows={data?.manifest.brief.workflows ?? []} onRequest={data ? request : undefined} requestLabel={`Map workflow with ${bot.name}`} />;
}
