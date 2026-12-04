import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCircle2, Circle, MessageSquare, ShieldCheck, Target, X } from 'lucide-react';
import type { AgentSetupView, Bot, CoworkerSetupView } from '@shared/types';
import { useUntilNextTurn } from '../activity/untilNextTurn';
import { DEFAULT_AVATAR_SHAPE } from '@shared/avatar-shapes';
import { BotAvatar } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { configApi } from '../lib/configApi';
import { useVersion } from '../configStore';
import { useStore } from '../store';
import { stripInternalIds } from '../lib/stripInternalIds';
import { ComputerStatusLine } from './config/computerStatus';
import { setupResourceText } from './config/setupResources';
import { setupChecklist, setupItems, setupText } from '../lib/setupPresentation';
import { refocusComposer } from '../lib/composerFocus';
import { acknowledgeSetupCorrection, outstandingSetupCorrections, prepareSetupCorrection, readSetupCorrections, saveSetupCorrections, setupCorrectionKey } from '../lib/setupCorrections';
import { Modal } from './modals/Modal';
import './coworker-setup.css';
import { WorkflowPlans } from '../flow/WorkflowPlans';

/** Human review stays in the coordinator conversation; activation pins the visible revision. */
export function CoworkerSetupCards({ coordinator }: { coordinator: Bot }) {
  const userId = useStore(state => state.user?.id);
  return <ScopedCoworkerSetups key={JSON.stringify([userId, coordinator.id, coordinator.generation])} coordinator={coordinator} userId={userId} />;
}

function ScopedCoworkerSetups({ coordinator, userId }: { coordinator: Bot; userId?: string }) {
  const version = useVersion(`setup:${coordinator.id}`);
  // Roster refreshes can reveal a newer setup even when its setup event was missed.
  const rosterSetups = useStore(state => JSON.stringify(state.bots.map(bot => [bot.id, bot.generation, bot.onboarding?.revision, bot.onboarding?.status])));
  const [setups, setSetups] = useState<CoworkerSetupView[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // One-off: hidden once the user sends the next message, so it never reads as a later reply.
  const [confirmation, setConfirmation] = useUntilNextTurn(coordinator.id);
  // The first answer decides whether setup cards sit under the empty chat (see chat.css).
  const [settled, setSettled] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const isCurrent = () => {
    const state = useStore.getState();
    return mounted.current && state.user?.id === userId && state.selectedBotId === coordinator.id && state.bots.find(bot => bot.id === coordinator.id)?.generation === coordinator.generation;
  };
  useEffect(() => {
    let current = true;
    configApi.coworkerSetups(coordinator.id).then(data => { if (current && isCurrent()) { setSetups(data.setups); setError(null); } }).catch(e => { if (current && isCurrent()) setError(e.message); })
      .finally(() => { if (current) setSettled(true); });
    return () => { current = false; };
  }, [coordinator.id, coordinator.generation, userId, version, rosterSetups, refresh]);
  useEffect(() => {
    const update = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.type === 'setup' || detail.type === 'roster') setRefresh(v => v + 1);
    };
    window.addEventListener('swarm:event', update);
    return () => window.removeEventListener('swarm:event', update);
  }, []);
  // A slow answer must not hold the empty state back for long.
  useEffect(() => { const timer = setTimeout(() => setSettled(true), 3000); return () => clearTimeout(timer); }, []);
  if (!settled) return <span hidden data-setup-pending />;
  if (!setups.length && !error && !confirmation) return null;
  return <section className="coworker-setups" aria-label="Coworker setup reviews">
    {confirmation && <p role="status">{confirmation}</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setRefresh(v => v + 1)}>Retry coworker setups</button></p>}
    {setups.map(setup => <AgentSetupReviewCard key={setup.botId} coordinator={coordinator} setup={setup} isCurrent={isCurrent} onRefresh={() => setRefresh(v => v + 1)} onActivated={() => { setConfirmation(`${setup.manifest.bot.name} activated.`); setRefresh(v => v + 1); }} />)}
  </section>;
}

const steps = ['Goal', 'How it works', 'Review & activate'];

function BriefList({ title, items, empty }: { title: string; items: string[]; empty?: string }) {
  if (!items.length && !empty) return null;
  return <section className="setup-review__section"><h3>{title}</h3>{items.length ? <ul className="setup-review__list">{items.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p className="setup-review__muted">{empty}</p>}</section>;
}

export function AgentSetupReviewCard({ coordinator, setup, isCurrent, onRefresh, onActivated }: { coordinator: Bot; setup: CoworkerSetupView; isCurrent: () => boolean; onRefresh: () => void; onActivated: (result?: AgentSetupView) => void }) {
  const direct = coordinator.id === setup.botId;
  const userId = useStore(state => state.user?.id);
  const correctionKey = setupCorrectionKey(userId, coordinator.id, coordinator.generation, setup.botId);
  const [corrections, setCorrections] = useState(() => readSetupCorrections(correctionKey));
  const [review, setReview] = useState<CoworkerSetupView | null>(null);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activated, setActivated] = useState(false);
  const [activatedStatus, showActivated] = useUntilNextTurn(coordinator.id);
  const [editing, setEditing] = useState(false);
  const [changes, setChanges] = useState(() => readSetupCorrections(correctionKey).find(item => !item.receipt)?.answer ?? '');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const latestSetup = useRef(setup);
  latestSetup.current = setup;
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const scroll = useRef<HTMLDivElement>(null);
  const changeInput = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const displayed = review ?? setup;
  const { brief, bot, source } = displayed.manifest;
  const stale = !!review && review.onboarding.revision !== setup.onboarding.revision;
  const outstanding = outstandingSetupCorrections(corrections, setup, coordinator.id);
  const sent = outstanding.length > 0;
  const unconfirmed = outstanding.some(item => !item.receipt);
  const checklist = setupChecklist(brief);
  const complete = checklist.filter(item => item.complete).length;
  const ready = displayed.onboarding.status === 'review' && !displayed.onboarding.missing.length && complete === checklist.length;
  const nextStep = (next: number, focus = false) => {
    setStep(next);
    scroll.current?.scrollTo({ top: 0 });
    if (focus) tabs.current[next]?.focus();
  };
  const close = () => { if (!pending.current) { setReview(null); setError(null); setEditing(false); } };
  const open = () => { setReview(setup); setStep(0); setError(null); setEditing(direct && !ready); };
  const openEditor = () => { setEditing(true); requestAnimationFrame(() => changeInput.current?.focus()); };
  const requestWorkflowMap = () => {
    setChanges('Please map the workflow visually: show its trigger, information sources, each agent action, decisions and output destinations. Save the connected graph with this setup so I can review it before activating.');
    openEditor();
  };
  useEffect(() => {
    // An in-flight response can finish while this card is unmounted.
    const sync = () => setCorrections(readSetupCorrections(correctionKey));
    window.addEventListener('swarm:setup-correction', sync);
    return () => window.removeEventListener('swarm:setup-correction', sync);
  }, [correctionKey]);
  const activate = async () => {
    if (!review || !ready || stale || sent || editing || pending.current || !isCurrent()) return;
    pending.current = true; setBusy(true); setError(null);
    try {
      const result = await configApi.activateSetup(setup.botId, review.onboarding.revision, direct ? undefined : coordinator.id);
      if (!isCurrent()) return;
      if (hasNewerRevision(result.onboarding.revision)) { onRefresh(); return; }
      setActivated(true); showActivated(`${bot.name} activated.`); onActivated(result); refocusComposer();
    } catch (failure) {
      if (isCurrent()) { setError((failure as Error).message); onRefresh(); }
    } finally { pending.current = false; if (isCurrent()) setBusy(false); }
  };
  // R2F-002: free-text brief fields never show account, request or Bot ids; sources name the Bot.
  const bots = useStore(state => state.bots);
  const agent = bots.find(item => item.id === setup.botId);
  const avatar = <BotAvatar shape={agent?.avatarShape ?? DEFAULT_AVATAR_SHAPE} color={agent?.avatarColor ?? 'blue'} size={30} />;
  const computer = useStore(state => state.computer);
  const botName = (id: string) => bots.find(item => item.id === id)?.name;
  const clean = (text: string) => stripInternalIds(text, { botName });
  const items = (values: string[]) => setupItems(values.map(clean));
  const purpose = setupText(clean(brief.purpose));
  const responsibilities = items(brief.responsibilities);
  const results = items(brief.success_criteria);
  const questions = items([
    ...checklist.filter(item => !item.complete).map(item => item.question),
    ...brief.open_questions,
    // These two server fields have clearer, actionable questions in the checklist.
    ...displayed.onboarding.missing.filter(item => !['A concrete workflow with its trigger, steps and output', 'Autonomous actions and decisions reserved for the user'].includes(item)),
  ]);
  const sourceRefs = (source?.sourceRefs ?? []).filter(ref => clean(ref.text).trim());
  const messages = (source?.messages ?? []).filter(message => clean(message.text).trim());
  const interviewMessages = (source?.interviewMessages ?? []).filter(message => clean(message.text).trim() && !sourceRefs.some(ref =>
    ref.botId === setup.botId && ref.generation === message.generation && ref.seq === message.seq && ref.text === message.text));
  const sendChanges = async (answer = changes) => {
    if (!answer.trim() || pending.current || !review || !isCurrent()) return;
    pending.current = true; setBusy(true); setError(null);
    try {
      const submission = prepareSetupCorrection(correctionKey, answer.trim(), bot.name);
      setCorrections(readSetupCorrections(correctionKey));
      const response = await api.send(coordinator.id, submission.text, submission.id, coordinator.generation);
      const saved = acknowledgeSetupCorrection(correctionKey, submission.id, response.row);
      window.dispatchEvent(new Event('swarm:setup-correction'));
      if (!isCurrent()) return;
      setCorrections(saved);
      if (response.row.generation !== coordinator.generation) throw new Error('This conversation changed. Reopen it before reviewing the setup.');
      useStore.getState().upsertRows(coordinator.id, response.row.generation, [response.row]);
      setChanges(''); setEditing(false); setReview(null);
      setNotice(`Sent to ${coordinator.name}. Review the updated setup before activating.`);
      onRefresh();
    } catch (failure) { if (isCurrent()) setError((failure as Error).message); }
    finally { pending.current = false; if (isCurrent()) setBusy(false); }
  };
  const keepCurrentSetup = () => {
    if (pending.current || !isCurrent()) return;
    try {
      saveSetupCorrections(correctionKey, []);
      setCorrections([]); setChanges(''); setNotice(''); setError(null);
    } catch (failure) { setError((failure as Error).message); }
  };
  const hasNewerRevision = (revision: number) => Math.max(
    latestSetup.current.onboarding.revision,
    useStore.getState().bots.find(item => item.id === setup.botId)?.onboarding?.revision ?? 0,
  ) > revision;
  const skip = async () => {
    if (!direct || pending.current || !isCurrent()) return;
    pending.current = true; setBusy(true); setError(null);
    try {
      const result = await api.skipSetup(setup.botId);
      if (!isCurrent()) return;
      if (hasNewerRevision(result.bot.onboarding?.revision ?? 0)) { onRefresh(); return; }
      useStore.setState(state => ({ bots: state.bots.map(existing => existing.id === result.bot.id &&
        (existing.onboarding?.revision ?? 0) <= (result.bot.onboarding?.revision ?? 0) ? { ...existing, onboarding: result.bot.onboarding } : existing) }));
      setActivated(true); showActivated(`${bot.name} activated.`); onActivated(); refocusComposer();
    } catch (failure) { if (isCurrent()) setError((failure as Error).message); }
    finally { pending.current = false; if (isCurrent()) setBusy(false); }
  };
  if (activated) return activatedStatus ? <p role="status">{activatedStatus}</p> : null;
  return <>
    <article className="coworker-setup" aria-label={`${bot.name} setup`}>
      <div className="coworker-setup__heading"><span className="coworker-setup__icon" aria-hidden="true">{avatar}</span><div><span className="setup-review__eyebrow">Building your agent</span><h3>{bot.name}</h3></div><span className={`coworker-setup__badge${ready && !sent ? ' is-ready' : ''}`}>{sent ? unconfirmed ? 'Check delivery' : direct ? 'Answers sent' : 'Changes requested' : ready ? 'Ready for review' : 'In progress'}</span></div>
      <p className="coworker-setup__goal">{purpose || 'Give your agent a clear goal. We’ll work out the details together.'}</p>
      <div className="coworker-setup__checklist" aria-label="Setup progress">{checklist.map(item => <span key={item.label} className={item.complete ? 'is-complete' : ''}>{item.complete ? <CheckCircle2 size={14} aria-hidden="true" /> : <Circle size={14} aria-hidden="true" />}<span className="sr-only">{item.complete ? 'Defined: ' : 'Still needed: '}</span>{item.label}</span>)}</div>
      {direct && !ready && !sent && questions[0] && <p className="coworker-setup__next"><strong>Next:</strong> {questions[0]}</p>}
      <div className="coworker-setup__bottom"><span>{sent ? 'Waiting for your updated setup.' : ready ? 'Your review is the final step.' : direct && purpose && complete === 0 ? 'Your goal is saved. Let’s shape the details.' : `${complete} of ${checklist.length} essentials defined`}</span><button type="button" className="setup-review__primary" onClick={open} aria-label={`${ready ? 'Review agent' : 'Continue setup'}: ${bot.name}`}>{ready ? 'Review agent' : 'Continue setup'}<ArrowRight size={16} aria-hidden="true" /></button></div>
      {sent && <p className="coworker-setup__notice" role="status">{unconfirmed ? 'Your last changes need a delivery check. Reopen setup to retry.' : notice || `Sent to ${coordinator.name}. Review the updated setup before activating.`}</p>}
    </article>
    {review && <Modal onClose={close} label={`Set up ${bot.name}`} className="setup-review">
      <header className="setup-review__header"><span className="coworker-setup__icon" aria-hidden="true">{avatar}</span><div><span className="setup-review__eyebrow">Agent setup</span><h2>{bot.name}{bot.label && <span> · {clean(bot.label)}</span>}</h2></div><button type="button" className="setup-review__close" aria-label="Close review" onClick={close} disabled={busy}><X size={20} aria-hidden="true" /></button></header>
      <div className="setup-review__tabs" role="tablist" aria-label="Agent setup steps">{steps.map((label, i) => <button key={label} type="button" role="tab" id={`${id}-tab-${i}`} aria-controls={`${id}-panel-${i}`} aria-selected={step === i} tabIndex={step === i ? 0 : -1} ref={el => { tabs.current[i] = el; }} onClick={() => nextStep(i)} onKeyDown={event => {
        const next = event.key === 'ArrowRight' ? (i + 1) % steps.length : event.key === 'ArrowLeft' ? (i + steps.length - 1) % steps.length : event.key === 'Home' ? 0 : event.key === 'End' ? steps.length - 1 : -1;
        if (next >= 0) { event.preventDefault(); nextStep(next, true); }
      }}><span className="setup-review__step-number" aria-hidden="true">{i + 1}</span>{label}</button>)}</div>
      <div className="setup-review__body" ref={scroll}>
        {stale && <div className="setup-review__alert" role="status"><p>The configuration changed. Review the latest revision before activating.</p><button type="button" onClick={() => { setReview(setup); setError(null); setEditing(false); nextStep(0, true); }} disabled={busy}>Review latest revision<ArrowRight size={16} aria-hidden="true" /></button></div>}
        {sent && <div className="setup-review__alert" role="status"><p>{unconfirmed ? 'We couldn’t confirm delivery of your changes. Retry to check without sending a duplicate.' : `Changes requested. Wait for ${coordinator.name} to include your answer in this setup before activating.`}</p>{unconfirmed && <button type="button" disabled={busy} onClick={() => { setChanges(outstanding.find(item => !item.receipt)!.answer); openEditor(); }}>Retry sending changes</button>}<details className="setup-review__details"><summary>Prefer the current plan?</summary><p>You can review and activate this plan instead. This doesn’t cancel a message already sent.</p><button type="button" disabled={busy} onClick={keepCurrentSetup}>Use current setup anyway</button></details></div>}
        {steps.map((_, index) => <div key={index} role="tabpanel" id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={step !== index} tabIndex={0}>
          {index === 0 && <>
            <section className="setup-review__goal"><span className="setup-review__eyebrow">The goal</span><h3>{purpose || 'What should your agent achieve?'}</h3><p>{purpose ? 'This is the outcome your agent will work toward.' : 'Describe a specific outcome, who it’s for, and what a good result looks like.'}</p></section>
            <div className="setup-review__columns"><BriefList title="What it will do" items={responsibilities} empty="The work this agent will own still needs to be defined." /><BriefList title="What success looks like" items={results} empty="Add a concrete deliverable so you can tell when the job is done." /></div>
            {setupText(clean(brief.context_summary)) && clean(brief.context_summary) !== purpose && <details className="setup-review__details"><summary>Background & context</summary><p>{clean(brief.context_summary)}</p></details>}
          </>}
          {index === 1 && <>
            <div className="setup-review__intro"><h3>How {bot.name} will work</h3><p>A clear starting point, a repeatable process, and limits you agree with.</p></div>
            <WorkflowPlans workflows={brief.workflows} onRequest={requestWorkflowMap} requestLabel={`Map workflow with ${coordinator.name}`} />
            <section className="setup-review__limits"><ShieldCheck size={20} aria-hidden="true" /><div><h3>Actions & approval</h3><p>{clean(brief.action_boundaries) || 'Decide which actions the agent can take and which need your approval.'}</p><BriefList title="Out of scope" items={items(brief.out_of_scope)} /></div></section>
            <BriefList title="Where results go" items={items(brief.handoff_notes)} />
            {!!brief.shared_resources.length && <section className="setup-review__section"><h3>Resources</h3><p>{brief.shared_resources.map(resource => setupResourceText(clean(resource))).filter(Boolean).join('; ')}</p></section>}
            {(bot.instructions || brief.communication_style || brief.working_principles.length > 0) && <details className="setup-review__details"><summary>Instructions & working style</summary>{bot.instructions && <p>{clean(bot.instructions)}</p>}{brief.communication_style && <p>{clean(brief.communication_style)}</p>}<BriefList title="Working principles" items={items(brief.working_principles)} /></details>}
          </>}
          {index === 2 && <>
            <WorkflowPlans workflows={brief.workflows} onRequest={requestWorkflowMap} requestLabel={`Map workflow with ${coordinator.name}`} />
            <div className={`setup-review__verdict${ready && !sent && !stale ? ' is-ready' : ''}`}>{ready && !sent && !stale ? <CheckCircle2 size={28} aria-hidden="true" /> : <Target size={28} aria-hidden="true" />}<div><h3>{stale ? 'Review the updated setup' : sent ? unconfirmed ? 'Confirm your changes were sent' : 'Your changes are with ' + coordinator.name : ready ? 'Ready to join your team' : 'Let’s fill in the details'}</h3><p>{stale ? 'Open the latest revision to check what changed.' : sent ? 'Your agent stays in setup until you review an updated plan.' : ready ? 'Review the workflow and action limits. You decide when your agent becomes active.' : 'A little more clarity will give your agent a better starting point.'}</p></div></div>
            <dl className="setup-review__summary"><div><dt>Goal</dt><dd>{purpose || 'Still to define'}</dd></div><div><dt>Success</dt><dd>{results.join(' · ') || 'Still to define'}</dd></div><div><dt>Action limits</dt><dd>{clean(brief.action_boundaries) || 'Still to define'}</dd></div>{items(brief.handoff_notes).length > 0 && <div><dt>Reports to</dt><dd>{items(brief.handoff_notes).join(' · ')}</dd></div>}</dl>
            <div className="setup-review__readiness"><h3>Before work begins</h3><p className="coworker-setup__readiness"><ComputerStatusLine />{setup.computer.status === 'pending' ? '. Computer preparation is pending.' : computer?.status === 'running' ? '. Ready for computer tasks.' : '. Computer tasks need a connection.'}</p><p>After activation, you can start with a task in chat. Computer actions need a ready connection, and connected apps keep their own approval rules.</p></div>
            <details className="setup-review__details"><summary>{sourceRefs.length ? 'Original user answers' : 'Saved setup context'}</summary>{sourceRefs.map(ref => <blockquote key={`${ref.botId}:${ref.generation}:${ref.seq}`}><p>{clean(ref.text)}</p><small>{clean((ref as { botName?: string }).botName || botName(ref.botId) || 'A Bot')} · Conversation {ref.generation}, message {ref.seq}</small></blockquote>)}{!sourceRefs.length && (messages.length > 0 || interviewMessages.length > 0) && <p>These notes are saved with the setup; they aren’t linked to verified chat messages.</p>}{!sourceRefs.length && messages.map(message => <blockquote key={message.seq}><p>{clean(message.text)}</p><small>Message {message.seq}</small></blockquote>)}{interviewMessages.length > 0 && <section><h3>Saved interview notes</h3><p>These notes are saved context, without a verified chat link.</p>{interviewMessages.map(message => <blockquote key={`${message.generation}:${message.seq}:${message.text}`}><p>{clean(message.text)}</p><small>Setup conversation {message.generation}, message {message.seq}</small></blockquote>)}</section>}{!sourceRefs.length && !messages.length && !interviewMessages.length && <p>No source answers were saved for this setup.</p>}</details>
            <p className="setup-review__revision">Reviewing revision {displayed.onboarding.revision}</p>
          </>}
        </div>)}
        {!!questions.length && <section className="setup-review__questions"><h3>{questions.length === 1 ? 'One decision to make' : `${questions.length} decisions to make`}</h3><ul>{questions.map((question, i) => <li key={i}>{question}</li>)}</ul><button type="button" onClick={openEditor} disabled={busy}><MessageSquare size={16} aria-hidden="true" />Answer with {coordinator.name}</button></section>}
        {editing ? <form className="setup-review__edit" onSubmit={event => { event.preventDefault(); void sendChanges(); }}><label htmlFor={`${id}-changes`}>What would you like {coordinator.name} to {questions.length ? 'know' : 'change'}?</label><p>Your answer stays in this conversation and helps shape the next version.</p><textarea id={`${id}-changes`} ref={changeInput} rows={3} value={changes} maxLength={28000} onChange={event => setChanges(event.target.value)} placeholder="For example: send me a weekly summary and ask before contacting anyone." disabled={busy} /><div><button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel</button><button type="submit" className="setup-review__primary" disabled={busy || !changes.trim()}>{busy ? 'Sending…' : `Send to ${coordinator.name}`}<ArrowRight size={16} aria-hidden="true" /></button></div></form> : !questions.length && <button type="button" className="setup-review__refine" onClick={openEditor} disabled={busy}><MessageSquare size={16} aria-hidden="true" />{questions.length ? 'Add your answers or context' : 'Request changes'}</button>}
        {direct && <details className="setup-review__details setup-review__basic"><summary>Start with a basic setup instead</summary><p>Keep your saved goal and workflows. If no workflow is saved, start by handling requests in this chat. You can refine the setup later.</p><p><strong>{brief.action_boundaries.trim() ? 'Your saved action limits: ' : 'Default action limits: '}</strong>{brief.action_boundaries.trim() ? clean(brief.action_boundaries) : 'Ask before sending messages, changing connected apps, spending money, or taking actions that cannot be undone. App approval rules still apply.'}</p><button type="button" onClick={skip} disabled={busy || sent || stale}>{busy ? 'Please wait…' : 'Skip setup'}</button></details>}
        {error && <p className="setup-review__alert" role="alert">{clean(error)}</p>}
      </div>
      <footer className="setup-review__footer"><div><span className="setup-review__footer-note"><ShieldCheck size={15} aria-hidden="true" />{step === 2 ? 'You’re in control.' : 'Nothing runs until you activate.'}</span><span className="setup-review__step-label">Step {step + 1} of {steps.length}</span></div><div className="setup-review__actions">{step > 0 && <button type="button" onClick={() => nextStep(step - 1, true)} disabled={busy}><ArrowLeft size={16} aria-hidden="true" />Back</button>}{step < 2 ? <button type="button" className="setup-review__primary" onClick={() => nextStep(step + 1, true)} disabled={busy}>{step === 0 ? 'How it works' : 'Review agent'}<ArrowRight size={16} aria-hidden="true" /></button> : ready ? <button type="button" className="setup-review__primary" aria-label={`Activate ${bot.name} · revision ${displayed.onboarding.revision}`} disabled={busy || stale || sent || editing} onClick={activate}>{busy ? 'Activating…' : `Activate ${bot.name}`}<Check size={16} aria-hidden="true" /></button> : <button type="button" className="setup-review__primary" onClick={() => direct && !questions.length ? void sendChanges('The saved goal, workflow and action limits look right. Please prepare this setup for my review.') : openEditor()} disabled={busy || stale || sent}>{questions.length ? 'Finish with' : 'Prepare review with'} {coordinator.name}<ArrowRight size={16} aria-hidden="true" /></button>}</div></footer>
    </Modal>}
  </>;
}
