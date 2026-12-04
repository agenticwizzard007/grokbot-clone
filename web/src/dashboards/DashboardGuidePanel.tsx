import { useEffect, useRef, useState } from 'react';
import { Send, Sparkles, Square } from 'lucide-react';
import { DASHBOARD_GUIDE_LIMITS, type DashboardGuideProposal, type DashboardGuideSourcePreferences, type DashboardGuideTurnInput, type DashboardGuideTurnResponse } from '@shared/ui-config/dashboard-guide';
import { DashboardSourcePicker, dashboardSourcePreferencesKey } from './DashboardSourcePicker';
import { requestDashboardGuide } from './guide-api';
import './dashboard-guide.css';

export type GuideConversation = {
  messages: DashboardGuideTurnInput['messages'];
  response?: DashboardGuideTurnResponse;
  proposal?: DashboardGuideProposal;
  proposalResponse?: DashboardGuideTurnResponse;
  proposalSourcePreferences?: DashboardGuideSourcePreferences;
  sentSourcePreferences?: DashboardGuideSourcePreferences;
  retryError?: string;
  composerDraft?: string;
};
type Props = {
  leadBotId: string; botIds: string[]; leadName: string; goal: string; value: GuideConversation;
  change(value: GuideConversation): void; review(proposal: DashboardGuideProposal, response?: DashboardGuideTurnResponse): void;
  busyChange(busy: boolean): void;
  sourcePreferences?: DashboardGuideSourcePreferences;
  sourcePreferencesChange?(value: DashboardGuideSourcePreferences): void;
};

export function DashboardGuidePanel({ leadBotId, botIds, leadName, goal, value, change, review, busyChange, sourcePreferences, sourcePreferencesChange }: Props) {
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0), [answers, setAnswers] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<string[]>([]);
  const [initialSourcesKey] = useState(() => dashboardSourcePreferencesKey(value.sentSourcePreferences ?? value.proposalSourcePreferences ?? sourcePreferences));
  const sentSourcesKey = value.sentSourcePreferences ? dashboardSourcePreferencesKey(value.sentSourcePreferences) : initialSourcesKey;
  const sourcesKey = dashboardSourcePreferencesKey(sourcePreferences);
  const sourcesChanged = !!sourcePreferences && sourcesKey !== sentSourcesKey;
  const staleProposal = !!sourcePreferences && sourcesKey !== dashboardSourcePreferencesKey(value.proposalSourcePreferences);
  const controller = useRef<AbortController>(), started = useRef(false), latest = useRef(value), end = useRef<HTMLDivElement>(null);
  const message = value.composerDraft ?? '';
  latest.current = value;
  const updateConversation = (next: GuideConversation) => { latest.current = next; change(next); };
  useEffect(() => () => { controller.current?.abort(); busyChange(false); }, []);
  useEffect(() => { if (!busy) return; const start = Date.now(); setElapsed(0); const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000); return () => clearInterval(timer); }, [busy]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [value.messages.length, busy]);
  const send = async (entries: string[] = [], fromComposer = false) => {
    if (controller.current) return;
    const current = latest.current;
    const outgoing = entries.map(entry => entry.trim().slice(0, DASHBOARD_GUIDE_LIMITS.message)).filter(Boolean)
      .map(content => ({ role: 'user' as const, content }));
    if (entries.length && !outgoing.length) return;
    const messages = [...current.messages, ...outgoing].slice(-DASHBOARD_GUIDE_LIMITS.history);
    if (!messages.length) return;
    const turnSources = sourcePreferences && { ...sourcePreferences, connectionIds: [...sourcePreferences.connectionIds] };
    const abort = new AbortController(); controller.current = abort;
    updateConversation({ ...current, messages, retryError: undefined, ...(fromComposer ? { composerDraft: '' } : {}) });
    setProgress([]); setBusy(true); busyChange(true);
    try {
      const response = await requestDashboardGuide({
        leadBotId, botIds, goal, messages,
        ...(current.proposal ? { proposal: current.proposal } : {}),
        ...(turnSources ? { sourcePreferences: turnSources } : {}),
      }, AbortSignal.any([abort.signal, AbortSignal.timeout(135000)]), message => { if (!abort.signal.aborted) setProgress(current => current.at(-1) === message ? current : [...current, message].slice(-8)); });
      if (abort.signal.aborted) return;
      updateConversation({
        ...latest.current,
        messages: [...messages, { role: 'assistant' as const, content: response.message }].slice(-DASHBOARD_GUIDE_LIMITS.history),
        response,
        sentSourcePreferences: turnSources,
        retryError: undefined,
        ...(response.status === 'proposal' ? { proposal: response.proposal, proposalResponse: response, proposalSourcePreferences: turnSources } : {}),
      });
      setAnswers({});
    } catch (reason) {
      if (!abort.signal.aborted) {
        const retryError = reason instanceof Error && !['TypeError', 'SyntaxError', 'TimeoutError'].includes(reason.name)
          ? reason.message : 'The dashboard agent could not respond. Retry your message.';
        updateConversation({ ...latest.current, retryError });
      }
    } finally {
      if (controller.current === abort) { controller.current = undefined; setBusy(false); busyChange(false); }
    }
  };
  useEffect(() => {
    const timer = setTimeout(() => {
      if (started.current) return; started.current = true;
      if (!latest.current.messages.length) void send([goal.trim() || 'Help me design a useful dashboard for this team. Ask me what you need to know.']);
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  const questions = value.response?.questions ?? [];
  const stop = () => {
    controller.current?.abort(); controller.current = undefined;
    setBusy(false); busyChange(false);
    updateConversation({ ...latest.current, retryError: 'Planning stopped. Your conversation and draft are still here.' });
  };
  return <section className="dashboard-guide" aria-label="Dashboard planning conversation">
    <header className="guide-heading"><Sparkles size={22} aria-hidden /><div><h2>Plan with {leadName}</h2><p>Describe what matters. Your agent can ask questions, inspect available data, and prepare a dashboard you can customize.</p></div></header>
    <div className="guide-messages" role="log" tabIndex={0} aria-label="Planning messages" aria-live="polite">{value.messages.map((item, index) => <article key={index} className={`guide-message guide-message--${item.role}`}><strong>{item.role === 'user' ? 'You' : leadName}</strong><p>{item.content}</p></article>)}<div ref={end} /></div>
    {sourcePreferences && sourcePreferencesChange && <div className="guide-source-controls">
      <DashboardSourcePicker value={sourcePreferences} change={sourcePreferencesChange} disabled={busy} collapsible />
      {!busy && sourcesChanged && <div className="guide-source-update"><p>New source choices are ready to send.</p><button type="button" className="btn btn--secondary" onClick={() => void send(['Update the plan using the selected data sources and instructions.'])}>Update sources</button></div>}
    </div>}
    {!busy && !!questions.length && <div className="guide-questions">{questions.map(question => <fieldset key={question.id}><legend>{question.prompt}</legend>{question.options && <div className="guide-answer-options">{question.options.map(option => <button type="button" key={option} className={`btn btn--secondary${answers[question.id] === option ? ' is-selected' : ''}`} aria-pressed={answers[question.id] === option} onClick={() => setAnswers(current => ({ ...current, [question.id]: option }))}>{option}</button>)}</div>}<label className="dashboard-field"><span className="dashboard-sr-only">Answer: {question.prompt}</span><input aria-label={`Answer: ${question.prompt}`} maxLength={400} value={answers[question.id] ?? ''} placeholder="Your answer" onChange={event => setAnswers(current => ({ ...current, [question.id]: event.target.value }))} /></label></fieldset>)}<button type="button" className="btn btn--primary" disabled={!questions.every(question => answers[question.id]?.trim())} onClick={() => void send(questions.map(question => `${question.prompt}\n${answers[question.id].trim()}`))}>Send answers</button></div>}
    {!!value.response?.limitations.length && <div className="builder-notice"><ul>{value.response.limitations.map((limitation, index) => <li key={index}>{limitation}</li>)}</ul></div>}
    {!!progress.length && <details className="guide-activity"><summary>Planning activity</summary><ol>{progress.map((item, index) => <li key={index}>{item}</li>)}</ol></details>}
    {busy && <div className="guide-progress">
      <span role="status">{progress.at(-1) ?? 'Planning your dashboard…'}</span>
      <div className="guide-progress-actions"><small><span className="dashboard-sr-only">Elapsed time </span>{elapsed}s</small><button type="button" className="btn btn--secondary" onClick={stop}><Square size={14} aria-hidden />Stop</button></div>
    </div>}
    {value.retryError && <div className="builder-notice" role="alert"><p>{value.retryError}</p><button type="button" className="btn btn--secondary" onClick={() => void send()}>Retry last message</button></div>}
    <div className="guide-composer"><label className="dashboard-field"><span className="dashboard-sr-only">Message dashboard agent</span><textarea aria-label="Message dashboard agent" rows={3} maxLength={DASHBOARD_GUIDE_LIMITS.message} value={message} placeholder="For example: show every banner for our spring campaign, and open CRM pipeline value this quarter." onChange={event => updateConversation({ ...latest.current, composerDraft: event.target.value })} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (!busy) void send([message], true); } }} /></label><button type="button" className="btn btn--primary" disabled={busy || !message.trim()} onClick={() => void send([message], true)}><Send size={16} aria-hidden />Send</button></div>
    {value.proposal && <div className="guide-ready"><div><strong>{value.proposal.name}</strong><p>{staleProposal ? 'Review will be available when the proposal uses your current sources.' : <>{value.proposal.widgets.length} widgets ready to review. You can edit every widget before saving.</>}</p></div><button type="button" className="btn btn--primary" disabled={busy || staleProposal} onClick={() => review(value.proposal!, value.proposalResponse)}>Review dashboard</button></div>}
  </section>;
}
