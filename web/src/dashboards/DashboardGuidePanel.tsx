import { useEffect, useRef, useState } from 'react';
import { Send, Sparkles, Square } from 'lucide-react';
import { DASHBOARD_GUIDE_LIMITS, type DashboardGuideProposal, type DashboardGuideTurnInput, type DashboardGuideTurnResponse } from '@shared/ui-config/dashboard-guide';
import { requestDashboardGuide } from './guide-api';

export type GuideConversation = {
  messages: DashboardGuideTurnInput['messages'];
  response?: DashboardGuideTurnResponse;
  proposal?: DashboardGuideProposal;
  proposalResponse?: DashboardGuideTurnResponse;
};
type Props = { leadBotId: string; botIds: string[]; leadName: string; goal: string; value: GuideConversation; change(value: GuideConversation): void; review(proposal: DashboardGuideProposal, response?: DashboardGuideTurnResponse): void; busyChange(busy: boolean): void };

export function DashboardGuidePanel({ leadBotId, botIds, leadName, goal, value, change, review, busyChange }: Props) {
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0), [answers, setAnswers] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<string[]>([]);
  const controller = useRef<AbortController>(), started = useRef(false), latest = useRef(value), end = useRef<HTMLDivElement>(null);
  latest.current = value;
  useEffect(() => () => { controller.current?.abort(); busyChange(false); }, []);
  useEffect(() => { if (!busy) return; const start = Date.now(); setElapsed(0); const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000); return () => clearInterval(timer); }, [busy]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [value.messages.length, busy]);
  const send = async (entries: string[] = []) => {
    if (controller.current) return;
    const current = latest.current;
    const outgoing = entries.map(entry => entry.trim().slice(0, DASHBOARD_GUIDE_LIMITS.message)).filter(Boolean)
      .map(content => ({ role: 'user' as const, content }));
    if (entries.length && !outgoing.length) return;
    const messages = [...current.messages, ...outgoing].slice(-DASHBOARD_GUIDE_LIMITS.history);
    if (!messages.length) return;
    const abort = new AbortController(); controller.current = abort;
    change({ ...current, messages }); setMessage(''); setError(''); setProgress([]); setBusy(true); busyChange(true);
    try {
      const response = await requestDashboardGuide({ leadBotId, botIds, goal, messages, ...(current.proposal ? { proposal: current.proposal } : {}) }, AbortSignal.any([abort.signal, AbortSignal.timeout(135000)]), message => { if (!abort.signal.aborted) setProgress(current => current.at(-1) === message ? current : [...current, message].slice(-8)); });
      if (abort.signal.aborted) return;
      change({
        ...current,
        messages: [...messages, { role: 'assistant' as const, content: response.message }].slice(-DASHBOARD_GUIDE_LIMITS.history),
        response,
        ...(response.status === 'proposal' ? { proposal: response.proposal, proposalResponse: response } : {}),
      });
      setAnswers({});
    } catch (reason) {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'The dashboard agent could not respond. Retry your message.');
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
  const stop = () => { controller.current?.abort(); controller.current = undefined; setBusy(false); busyChange(false); setError('Planning stopped. Your conversation and draft are still here.'); };
  return <section className="dashboard-guide" aria-label="Dashboard planning conversation">
    <header className="guide-heading"><Sparkles size={22} aria-hidden /><div><h2>Plan with {leadName}</h2><p>Describe what matters. Your agent can ask questions, inspect available data, and prepare a dashboard you can customize.</p></div></header>
    <div className="guide-messages" role="log" tabIndex={0} aria-label="Planning messages" aria-live="polite">{value.messages.map((item, index) => <article key={index} className={`guide-message guide-message--${item.role}`}><strong>{item.role === 'user' ? 'You' : leadName}</strong><p>{item.content}</p></article>)}<div ref={end} /></div>
    {!busy && !!questions.length && <div className="guide-questions">{questions.map(question => <fieldset key={question.id}><legend>{question.prompt}</legend>{question.options && <div className="guide-answer-options">{question.options.map(option => <button type="button" key={option} className={`btn btn--secondary${answers[question.id] === option ? ' is-selected' : ''}`} aria-pressed={answers[question.id] === option} onClick={() => setAnswers(current => ({ ...current, [question.id]: option }))}>{option}</button>)}</div>}<label className="dashboard-field"><span className="dashboard-sr-only">Answer: {question.prompt}</span><input aria-label={`Answer: ${question.prompt}`} maxLength={400} value={answers[question.id] ?? ''} placeholder="Your answer" onChange={event => setAnswers(current => ({ ...current, [question.id]: event.target.value }))} /></label></fieldset>)}<button type="button" className="btn btn--primary" disabled={!questions.every(question => answers[question.id]?.trim())} onClick={() => void send(questions.map(question => `${question.prompt}\n${answers[question.id].trim()}`))}>Send answers</button></div>}
    {!!value.response?.limitations.length && <div className="builder-notice"><ul>{value.response.limitations.map((limitation, index) => <li key={index}>{limitation}</li>)}</ul></div>}
    {!!progress.length && <details className="guide-activity" open={busy}><summary>Planning activity</summary><ol>{progress.map((item, index) => <li key={index}>{item}</li>)}</ol></details>}
    {busy && <div className="guide-progress" role="status"><span>{progress.at(-1) ?? (elapsed < 15 ? 'Your agent is reviewing the goal and available data...' : 'Your agent is still working. You can stop and retry without losing this draft.')} <small>{elapsed}s</small></span><button type="button" className="btn btn--secondary" onClick={stop}><Square size={14} aria-hidden />Stop</button></div>}
    {error && <div className="builder-notice" role="alert"><p>{error}</p><button type="button" className="btn btn--secondary" onClick={() => void send()}>Retry last message</button></div>}
    <div className="guide-composer"><label className="dashboard-field"><span className="dashboard-sr-only">Message dashboard agent</span><textarea aria-label="Message dashboard agent" rows={3} maxLength={DASHBOARD_GUIDE_LIMITS.message} value={message} disabled={busy} placeholder="For example: show every banner for our spring campaign, and open CRM pipeline value this quarter." onChange={event => setMessage(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send([message]); } }} /></label><button type="button" className="btn btn--primary" disabled={busy || !message.trim()} onClick={() => void send([message])}><Send size={16} aria-hidden />Send</button></div>
    {value.proposal && <div className="guide-ready"><div><strong>{value.proposal.name}</strong><p>{value.proposal.widgets.length} widgets ready to review. You can edit every widget before saving.</p></div><button type="button" className="btn btn--primary" disabled={busy} onClick={() => review(value.proposal!, value.proposalResponse)}>Review dashboard</button></div>}
  </section>;
}
