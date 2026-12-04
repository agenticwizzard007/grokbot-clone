import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import type { AgentSetupView, Bot } from '@shared/types';
import { useVersion } from '../configStore';
import { useStore } from '../store';
import { configApi } from '../lib/configApi';
import { isInSetup } from '../lib/botSetupState';
import { refocusComposer } from '../lib/composerFocus';
import { stripInternalIds } from '../lib/stripInternalIds';
import { prefillComposer } from './Composer';
import { AgentSetupReviewCard } from './CoworkerSetupCards';
import { useUntilNextTurn } from '../activity/untilNextTurn';

/** Manual creation and imported setups use the same review as Quinn-created agents. */
export function AgentSetupCard({ bot }: { bot: Bot }) {
  const userId = useStore(state => state.user?.id);
  return <OwnSetup key={JSON.stringify([userId, bot.id, bot.generation])} bot={bot} userId={userId} />;
}

function OwnSetup({ bot, userId }: { bot: Bot; userId?: string }) {
  const version = useVersion(`setup:${bot.id}`);
  const [data, setData] = useState<AgentSetupView | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  // The first load holds the empty chat back (chat.css) for at most 3 s.
  const [patient, setPatient] = useState(true);
  useEffect(() => { const timer = setTimeout(() => setPatient(false), 3000); return () => clearTimeout(timer); }, []);
  const beganInSetup = useRef(isInSetup(bot));
  const mounted = useRef(false);
  if (isInSetup(bot)) beganInSetup.current = true;
  const needed = beganInSetup.current;
  const isCurrent = () => {
    const state = useStore.getState();
    return mounted.current && state.user?.id === userId && state.selectedBotId === bot.id &&
      state.bots.find(item => item.id === bot.id)?.generation === bot.generation;
  };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!needed) return;
    let current = true;
    const controller = new AbortController();
    setError('');
    configApi.agentSetup(bot.id, controller.signal).then(value => {
      if (!current || !isCurrent()) return;
      setData(value); setError('');
      useStore.setState(state => ({ bots: state.bots.map(existing => existing.id === bot.id &&
        (existing.onboarding?.revision ?? 0) < value.onboarding.revision
        ? { ...existing, onboarding: { status: value.onboarding.status, revision: value.onboarding.revision } } : existing) }));
    }).catch(failure => { if (current && isCurrent()) setError(failure.message); });
    return () => { current = false; controller.abort(); };
  }, [bot.id, bot.generation, bot.onboarding?.revision, needed, userId, version, refresh]);

  if (!needed || bot.kind === 'room') return null;
  if (error) return <section className="coworker-setup" aria-label={`${bot.name} setup unavailable`}><p role="alert">Couldn’t load your setup. {error}</p><button type="button" onClick={() => setRefresh(value => value + 1)}>Retry setup</button></section>;
  if (!data || (data.onboarding.status === 'active' && (bot.onboarding?.revision ?? 0) > data.onboarding.revision)) return <section className="coworker-setup" data-setup-pending={!data && patient ? '' : undefined} aria-label={`${bot.name} setup loading`}><p role="status">Loading your agent’s setup…</p></section>;
  if (data.onboarding.status === 'active') return <SetupComplete bot={bot} setup={data} />;
  return <div className="coworker-setups"><AgentSetupReviewCard coordinator={bot} setup={{ ...data, botId: bot.id }} isCurrent={isCurrent}
    onRefresh={() => setRefresh(value => value + 1)} onActivated={result => {
      if (result) {
        setData(current => current && current.onboarding.revision > result.onboarding.revision ? current : result);
        useStore.setState(state => ({ bots: state.bots.map(existing => existing.id === bot.id &&
          (existing.onboarding?.revision ?? 0) <= result.onboarding.revision
          ? { ...existing, onboarding: { status: result.onboarding.status, revision: result.onboarding.revision } } : existing) }));
      }
      setRefresh(value => value + 1);
    }} /></div>;
}

function SetupComplete({ bot, setup }: { bot: Bot; setup: AgentSetupView }) {
  const [dismissed, setDismissed] = useState(false);
  // The ready card belongs to the activation moment; the next message replaces it with a real reply.
  const [ready, showReady] = useUntilNextTurn(bot.id);
  useEffect(() => { showReady(`${bot.name} is ready`); }, [showReady, bot.name]);
  if (dismissed || !ready) return null;
  const workflow = setup.manifest.brief.workflows[0];
  const start = () => {
    prefillComposer(bot.id, workflow ? `Let’s try the ${stripInternalIds(workflow.name)} workflow.\n\nHere is the input:\n` : 'Here is the first task I’d like your help with:\n');
    setDismissed(true);
    refocusComposer();
  };
  return <section className="coworker-setup setup-complete" aria-label={`${bot.name} ready`}>
    <div className="setup-complete__heading"><CheckCircle2 size={25} aria-hidden="true" /><h3 role="status">{bot.name} is ready</h3></div>
    <p>Try one real example to see how your setup works. You can refine the instructions as you go.</p>
    {workflow?.output && <p className="setup-complete__outcome"><strong>Your first result:</strong> {stripInternalIds(workflow.output)}</p>}
    <div className="setup-complete__actions"><button type="button" className="setup-review__primary" onClick={start}>Try your first task<ArrowRight size={16} aria-hidden="true" /></button><button type="button" onClick={() => setDismissed(true)}>Keep chatting</button></div>
  </section>;
}
