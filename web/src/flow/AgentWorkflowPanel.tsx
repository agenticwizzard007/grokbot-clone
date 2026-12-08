import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { AgentSetupView, Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { openConversation, useVersion } from '../configStore';
import { useStore } from '../store';
import { prefillComposer } from '../components/Composer';
import { WorkflowPlans } from './WorkflowPlans';

/** onSettled: called once the first workflow answer is in (or there is no agent), so a host can hold content below until then. */
export function AgentWorkflowPanel({ bots, botId, onSettled, hideEmpty = false, headingLevel = 3 }: { bots: Bot[]; botId?: string; onSettled?: () => void; hideEmpty?: boolean; headingLevel?: 2 | 3 }) {
  const userId = useStore(state => state.user?.id);
  const agents = bots.filter(bot => bot.kind !== 'room');
  const [chosen, setChosen] = useState('');
  const [open, setOpen] = useState(true);
  const bot = botId ? agents.find(bot => bot.id === botId) : agents.find(bot => bot.id === chosen) ?? agents.find(bot => !bot.isPrimary) ?? agents[0];
  const workflowKey = JSON.stringify([userId, bot?.id, bot?.generation]);
  const [emptyKey, setEmptyKey] = useState<string>();
  const onEmpty = useCallback((empty: boolean) => setEmptyKey(empty ? workflowKey : undefined), [workflowKey]);
  const id = useId();
  const noAgent = !bot;
  useEffect(() => { if (noAgent) onSettled?.(); }, [noAgent, onSettled]);
  if (!bot) return null;
  const empty = hideEmpty && emptyKey === workflowKey;
  // Keep the selector reachable when another Bot may have a saved workflow.
  return <section className="agent-workflow" hidden={empty && (!!botId || agents.length === 1)} aria-label="Agent workflow plan">
    <div className="agent-workflow__select"><label htmlFor={id}>Workflow for</label><select id={id} value={bot.id} disabled={!!botId} onChange={event => setChosen(event.target.value)}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>{!empty && <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open} aria-controls={`${id}-map`}>{open ? 'Hide map' : 'Show map'}</button>}</div>
    <div id={`${id}-map`} hidden={!open || empty}><SavedWorkflow headingLevel={headingLevel} key={workflowKey} bot={bot} userId={userId} onSettled={onSettled} onEmpty={onEmpty} /></div>
  </section>;
}

function SavedWorkflow({ bot, userId, onSettled, onEmpty, headingLevel }: { headingLevel: 2 | 3; bot: Bot; userId?: string; onSettled?: () => void; onEmpty: (empty: boolean) => void }) {
  const version = useVersion(`setup:${bot.id}`);
  const [data, setData] = useState<AgentSetupView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  // Refreshes (window focus, setup events) keep the current map instead of collapsing it
  // to the loading line, which moved the Tasks board on every return to the tab.
  const answered = useRef(false);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    setLoading(true); setError('');
    configApi.agentSetup(bot.id, controller.signal).then(value => {
      if (current && useStore.getState().user?.id === userId) { setData(value); onEmpty(value.manifest.brief.workflows.length === 0); }
    }).catch(failure => {
      if (!current || useStore.getState().user?.id !== userId) return;
      setData(null);
      onEmpty(failure.status === 404);
      if (failure.status !== 404) setError('Couldn\'t load the saved workflow.');
    }).finally(() => { if (current && useStore.getState().user?.id === userId) { answered.current = true; setLoading(false); onSettled?.(); } });
    return () => { current = false; controller.abort(); };
  }, [bot.id, bot.onboarding?.revision, userId, version, refresh, onEmpty]);
  useEffect(() => {
    const reload = () => setRefresh(value => value + 1);
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, []);
  const request = () => {
    prefillComposer(bot.id, 'Please map and save my workflow as a visual flowchart in Tasks. Show what starts it, where you get information, each action you take, decisions and approval steps, and where you send the results. Use the agreed workflow and name the sources and destinations; ask me about anything that is still unknown.');
    openConversation(bot.id);
  };
  if (loading && !answered.current) return <p className="agent-workflow__state" role="status">Loading the agent's workflow...</p>;
  if (error) return <p className="agent-workflow__state" role="alert">{error}<button type="button" onClick={() => setRefresh(value => value + 1)}>Retry workflow</button></p>;
  return <WorkflowPlans headingLevel={headingLevel} workflows={data?.manifest.brief.workflows ?? []} onRequest={data ? request : undefined} requestLabel={`Map workflow with ${bot.name}`} />;
}
