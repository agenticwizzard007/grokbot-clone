import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Check, LayoutDashboard, Plus, Settings2, Sparkles, Users } from 'lucide-react';
import type { Dashboard, PatchOp, UiConfig } from '@shared/ui-config';
import type { DashboardAgent, DashboardBuilderContext, DashboardRecommendation } from '@shared/ui-config/dashboard-builder';
import type { DashboardGuideProposal, DashboardGuideSourcePreferences, DashboardGuideTurnResponse } from '@shared/ui-config/dashboard-guide';
import { uniqueDashboardName } from '@shared/ui-config/presentation';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { useStore } from '../store';
import { appearanceRequest } from '../components/config/appearance/api';
import { DashboardDialog } from './Dialog';
import { createDashboard, DASHBOARD_LIMIT } from './manager/model';
import { DashboardDraftLayout } from './DashboardDraftLayout';
import { DashboardSourcePicker, dashboardSourcePreferencesKey } from './DashboardSourcePicker';
import { DashboardGuidePanel, type GuideConversation } from './DashboardGuidePanel';
import { WidgetSettings } from './WidgetSettings';
import { AddWidgetSheet } from './AddWidgetSheet';
import { widgetLabel } from './model';
import { guideDraftIssue, savedDashboardGoal } from './guide-draft';
import './dashboard-builder.css';

type Props = { doc: UiConfig; busy: boolean; error: string; patch(ops: PatchOp[], openNew?: boolean): Promise<boolean>; close(): void };
const errorText = (error: unknown) => error instanceof Error && error.name !== 'TimeoutError' ? error.message : 'This is taking longer than expected. Try again.';

export function DashboardBuilder({ doc, busy: saving, error: saveError, patch, close }: Props) {
  const accountId = useStore(state => state.user?.id), bots = useStore(state => state.bots);
  const [context, setContext] = useState<DashboardBuilderContext>();
  const [loading, setLoading] = useState(true), [loadError, setLoadError] = useState(''), [attempt, setAttempt] = useState(0);
  const [leadId, setLeadId] = useState(''), [collaborators, setCollaborators] = useState<string[]>([]), [query, setQuery] = useState('');
  const [goal, setGoal] = useState(''), [name, setName] = useState('');
  const [sourcePreferences, setSourcePreferences] = useState<DashboardGuideSourcePreferences>({ agentData: true, connectionIds: [] });
  const [step, setStep] = useState<'team' | 'guide' | 'review' | 'blank'>('team');
  const [conversation, setConversation] = useState<GuideConversation>({ messages: [] }), [guideBusy, setGuideBusy] = useState(false);
  const guideSelection = useRef(''), draftSelection = useRef(''), draftContext = useRef('');
  const teamOrigin = useRef<string>(), discussionDraft = useRef<DashboardGuideProposal>();
  const draftSources = useRef<DashboardGuideSourcePreferences>(sourcePreferences);
  const [editingWidget, setEditingWidget] = useState<string>(), [addingWidget, setAddingWidget] = useState(false);
  const [suggestion, setSuggestion] = useState<DashboardRecommendation>(), [included, setIncluded] = useState<string[]>([]);
  const [suggesting, setSuggesting] = useState(false), [error, setError] = useState('');
  const request = useRef<AbortController>(), lock = useRef(false), goalEdited = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const agents = context?.agents ?? [], lead = agents.find(agent => agent.id === leadId);
  const team = lead ? [lead, ...agents.filter(agent => collaborators.includes(agent.id) && agent.id !== lead.id)] : [];
  const busy = saving || suggesting || guideBusy, full = doc.dashboards.length >= DASHBOARD_LIMIT;
  const visibleAgents = agents.filter(agent => `${agent.name} ${agent.label} ${agent.mission}`.toLowerCase().includes(query.toLowerCase()));
  const selected = suggestion?.suggestions.filter(widget => included.includes(widget.id)) ?? [];
  const existingNames = doc.dashboards.map(dashboard => dashboard.name);
  const guideContext = JSON.stringify([leadId, team.map(agent => agent.id), goal]);
  const selection = JSON.stringify([guideContext, dashboardSourcePreferencesKey(sourcePreferences)]);
  const needsGuide = !sourcePreferences.agentData || !!sourcePreferences.connectionIds.length || !!sourcePreferences.instructions?.trim();
  const sourcesOutsidePlan = selected.some(({ widget }) => (!sourcePreferences.agentData && (widget.source || widget.type === 'gallery'))
    || (widget.type === 'integration' && typeof widget.options.connectionId === 'string' && !sourcePreferences.connectionIds.includes(widget.options.connectionId)));
  const currentDraft: DashboardGuideProposal = { name, description: suggestion?.description, widgets: selected.map(item => item.widget), widgetReasons: selected.length <= 12 ? selected.map((item, index) => ({ index, reason: item.reason })) : undefined };
  const discussionIssue = suggestion ? guideDraftIssue(currentDraft, team.map(agent => agent.id)) : '';

  useEffect(() => {
    const controller = new AbortController(); let alive = true;
    setLoading(true); setLoadError(''); setContext(undefined); setSuggestion(undefined); setStep('team');
    setSuggesting(false); setError(''); setIncluded([]); setConversation({ messages: [] }); guideSelection.current = ''; draftSelection.current = ''; draftContext.current = ''; discussionDraft.current = undefined; teamOrigin.current = undefined; lock.current = false;
    void appearanceRequest<DashboardBuilderContext>('/ui/dashboard-builder', 'GET', undefined, undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]))
      .then(result => {
        if (!alive) return;
        setContext(result);
        const selectedId = useStore.getState().selectedBotId, primaryId = useStore.getState().bots.find(bot => bot.isPrimary)?.id;
        const initial = result.agents.find(agent => agent.id === selectedId) ?? result.agents.find(agent => agent.id === primaryId) ?? result.agents[0];
        setLeadId(initial?.id ?? ''); setCollaborators([]); setSourcePreferences({ agentData: true, connectionIds: [] }); goalEdited.current = false;
        setGoal(initial?.successCriteria[0]?.slice(0, 600) ?? '');
      }).catch(reason => { if (alive) setLoadError(errorText(reason)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; controller.abort(); request.current?.abort(); lock.current = false; };
  }, [accountId, attempt]);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [step]);
  useEffect(() => {
    if (step === 'review' && suggestion) { draftSelection.current = selection; draftContext.current = guideContext; draftSources.current = sourcePreferences; }
  }, [step, selection, suggestion, guideContext, sourcePreferences]);

  const pickLead = (agent: DashboardAgent) => {
    setLeadId(agent.id); setCollaborators(ids => ids.filter(id => id !== agent.id)); setError('');
    if (!goalEdited.current) setGoal(agent.successCriteria[0]?.slice(0, 600) ?? '');
  };
  const connectionReason = (agent: DashboardAgent) => {
    const count = context?.relationships.filter(link => link.fromBotId === leadId && link.toBotId === agent.id || link.toBotId === leadId && link.fromBotId === agent.id).reduce((sum, link) => sum + link.count, 0) ?? 0;
    return count ? `${count} recorded ${count === 1 ? 'handoff' : 'handoffs'} with ${lead?.name}` : '';
  };
  const generate = async () => {
    if (lock.current || !lead || full || needsGuide) return;
    lock.current = true; setSuggesting(true); setError('');
    const controller = new AbortController(); request.current?.abort(); request.current = controller;
    try {
      const result = await appearanceRequest<DashboardRecommendation>('/ui/dashboard-builder/recommend', 'POST', { leadBotId: lead.id, botIds: team.map(agent => agent.id), goal: goal.trim() }, undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
      if (controller.signal.aborted || useStore.getState().user?.id !== accountId) return;
      setSuggestion(result); setIncluded(result.suggestions.filter(widget => widget.recommended).map(widget => widget.id));
      draftSelection.current = selection;
      setName(uniqueDashboardName(result.name, existingNames)); setStep('review');
    } catch (reason) { if (!controller.signal.aborted) setError(errorText(reason)); }
    finally { if (!controller.signal.aborted) { lock.current = false; setSuggesting(false); } }
  };
  const beginGuide = () => {
    if (busy || full || loading || !lead) return;
    if (suggestion && guideContext === draftContext.current && (teamOrigin.current !== 'guide' || guideContext !== guideSelection.current)) {
      if (discussionIssue) { setError(discussionIssue); return; }
      discussionDraft.current = currentDraft;
      setConversation(current => ({ ...(guideContext === guideSelection.current ? current : { messages: [] }), proposal: currentDraft, proposalSourcePreferences: draftSources.current }));
    } else if (guideContext !== guideSelection.current) setConversation({ messages: [] });
    guideSelection.current = guideContext;
    setStep('guide'); setError('');
  };
  const reviewProposal = (proposal: DashboardGuideProposal, response?: DashboardGuideTurnResponse) => {
    if (suggestion && proposal === discussionDraft.current) { setStep('review'); return; }
    discussionDraft.current = undefined;
    const suggestions = proposal.widgets.map((widget, index) => ({ id: `guide-${index}`, title: widget.title || widgetLabel({ ...widget, id: 'w_00000000' }), reason: proposal.widgetReasons?.find(item => item.index === index)?.reason ?? 'Included in your agent’s proposed dashboard.', evidence: [] as string[], recommended: true, widget }));
    draftSelection.current = selection;
    guideSelection.current = guideContext;
    setSuggestion({ name: proposal.name, description: proposal.description ?? '', summary: response?.message ?? 'Customize the dashboard your agent prepared.', goal: savedDashboardGoal(goal), suggestions, collaborators: [], limitations: response?.limitations ?? [] });
    setIncluded(suggestions.map(item => item.id)); setName(uniqueDashboardName(proposal.name, existingNames)); setStep('review');
  };
  const discuss = () => {
    if (discussionIssue) { setError(discussionIssue); return; }
    discussionDraft.current = currentDraft;
    setConversation(current => ({ ...(guideContext === guideSelection.current ? current : { messages: [] }), proposal: currentDraft, proposalSourcePreferences: sourcePreferences }));
    guideSelection.current = guideContext; setError(''); setStep('guide');
  };
  const moveDraftWidget = (from: string, to: string) => setSuggestion(current => {
    if (!current || busy || from === to) return current;
    const suggestions = [...current.suggestions];
    const fromIndex = suggestions.findIndex(item => item.id === from), toIndex = suggestions.findIndex(item => item.id === to);
    if (fromIndex < 0 || toIndex < 0) return current;
    const [item] = suggestions.splice(fromIndex, 1); suggestions.splice(toIndex, 0, item);
    return { ...current, suggestions };
  });
  const moveSuggestion = (index: number, direction: number) => setSuggestion(current => {
    if (!current || index + direction < 0 || index + direction >= current.suggestions.length) return current;
    const suggestions = [...current.suggestions]; const [item] = suggestions.splice(index, 1); suggestions.splice(index + direction, 0, item); return { ...current, suggestions };
  });
  const save = async () => {
    if (lock.current || busy || !name.trim() || full || step === 'review' && (!lead || !selected.length || !suggestion)) return;
    lock.current = true;
    try {
      const dashboard: Dashboard | undefined = step === 'review' && suggestion && lead ? {
        id: '$new1', name: name.trim(), icon: team.length > 1 ? 'briefcase' : 'layout-dashboard', description: suggestion.description,
        context: { leadBotId: lead.id, botIds: team.map(agent => agent.id), goal: savedDashboardGoal(suggestion.goal) },
        widgets: selected.map((item, index) => ({ ...item.widget, id: `$new${index + 2}` })),
      } : undefined;
      if (await patch(dashboard ? [{ op: 'add', path: '/dashboards/-', value: dashboard }] : createDashboard(name), true)) close();
    } finally { lock.current = false; }
  };
  const startBlank = () => { setName(uniqueDashboardName('My dashboard', existingNames)); setStep('blank'); setError(''); };
  const avatar = (agent: DashboardAgent) => {
    const bot = bots.find(bot => bot.id === agent.id);
    return bot ? <BotAvatarFor bot={bot} size={32} /> : <span className="builder-initial" aria-hidden>{agent.name.slice(0, 1)}</span>;
  };

  return <DashboardDialog title="Create dashboard" fullScreen close={() => { if (!busy && !lock.current) close(); }}>
    <div className="dashboard-builder">
      <div className="builder-intro"><span className="builder-eyebrow"><LayoutDashboard size={16} aria-hidden /> A workspace for your agents</span><p>Choose your agents and data. Plan together, then arrange your dashboard.</p></div>
      {step !== 'blank' && <ol className="builder-steps" aria-label="Dashboard creation progress"><li aria-current={step === 'team' ? 'step' : undefined}><span>{step !== 'team' ? <Check size={14} aria-hidden /> : '1'}</span>Choose your team</li><li aria-current={step === 'guide' ? 'step' : undefined}><span>2</span>Plan with your agent</li><li aria-current={step === 'review' ? 'step' : undefined}><span>3</span>Review and customize</li></ol>}
      <form onSubmit={event => { event.preventDefault(); if (step === 'team') beginGuide(); else if (step !== 'guide') void save(); }}>
        {step === 'guide' && lead ? <DashboardGuidePanel leadBotId={lead.id} botIds={team.map(agent => agent.id)} leadName={lead.name} goal={goal} sourcePreferences={sourcePreferences} sourcePreferencesChange={setSourcePreferences} value={conversation} change={setConversation} review={reviewProposal} busyChange={setGuideBusy} /> :
        step === 'blank' ? <section className="builder-section"><h2 ref={heading} tabIndex={-1}>Start with a blank dashboard</h2><p>Add widgets yourself after creating it.</p><label className="dashboard-field">Name<input autoFocus required maxLength={40} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label></section> : step === 'team' ? <>
          {loading ? <p role="status" className="builder-loading">Reading your agents’ roles and workflows...</p> : loadError ? <div role="alert" className="builder-notice"><p>{loadError}</p><button className="btn btn--secondary" type="button" onClick={() => setAttempt(value => value + 1)}>Retry loading agents</button></div> : !agents.length ? <div className="builder-empty"><Users size={32} aria-hidden /><h2>No agents yet</h2><p>Create an agent to get suggestions based on its work, or start with a blank dashboard.</p><a className="btn btn--secondary" href="#bots" onClick={close}>Open agents</a></div> : <div className="builder-columns">
            <div className="builder-main"><section className="builder-section"><div><h2 ref={heading} tabIndex={-1}>Which agent is this for?</h2><p>Choose the lead agent. We’ll use its saved role and workflows.</p></div>
              {agents.length > 5 && <label className="dashboard-field"><span className="dashboard-sr-only">Find an agent</span><input type="search" placeholder="Find an agent..." value={query} onChange={event => setQuery(event.target.value)} disabled={busy} /></label>}
              <fieldset className="builder-agent-list"><legend className="dashboard-sr-only">Lead agent</legend>{visibleAgents.map(agent => <label key={agent.id} className={`builder-agent${agent.id === leadId ? ' is-selected' : ''}`}>
                <input type="radio" name="dashboard-lead" value={agent.id} checked={agent.id === leadId} disabled={busy} onChange={() => pickLead(agent)} aria-label={agent.name} />
                {avatar(agent)}<span><strong>{agent.name}</strong><small>{agent.label || agent.mission || 'Role not specified yet'}</small></span>
              </label>)}{!visibleAgents.length && <p>No agents match your search.</p>}</fieldset>{lead?.mission && <p className="builder-mobile-mission">{lead.mission}</p>}
            </section>
            {lead && <section className="builder-section"><div><h2>What should this dashboard help achieve?</h2><p>Start with the agent’s success criteria, or describe a shared outcome.</p></div><label className="dashboard-field"><span className="dashboard-sr-only">Dashboard goal</span><textarea aria-label="Dashboard goal" rows={3} maxLength={600} value={goal} disabled={busy} onChange={event => { goalEdited.current = true; setGoal(event.target.value); }} placeholder="Track work from first draft to review and delivery..." /></label></section>}
            {lead && agents.length > 1 && <section className="builder-section"><div><h2>Bring in collaborators <span className="builder-optional">Optional</span></h2><p>Include agents whose work contributes to this outcome.</p></div><fieldset className="builder-collaborators"><legend className="dashboard-sr-only">Collaborating agents</legend>{agents.filter(agent => agent.id !== leadId).sort((a, b) => Number(!!connectionReason(b)) - Number(!!connectionReason(a))).map(agent => <label key={agent.id} className={`builder-agent${collaborators.includes(agent.id) ? ' is-selected' : ''}`}>
              <input type="checkbox" checked={collaborators.includes(agent.id)} disabled={busy || !collaborators.includes(agent.id) && team.length >= 12} onChange={event => setCollaborators(ids => event.target.checked ? [...ids, agent.id] : ids.filter(id => id !== agent.id))} aria-label={`Include ${agent.name}`} />{avatar(agent)}<span><strong>{agent.name}</strong><small>{connectionReason(agent) || agent.label || agent.mission || 'Role not specified yet'}</small></span>
            </label>)}</fieldset>{team.length >= 12 && <p role="status">A dashboard can include up to 12 agents.</p>}</section>}
            {lead && <section className="builder-section"><DashboardSourcePicker value={sourcePreferences} change={setSourcePreferences} disabled={busy} /></section>}
            </div>
            {lead && <aside className="builder-context" aria-label="Agent understanding"><span className="builder-eyebrow">Based on this agent’s setup</span><div className="builder-context-title">{avatar(lead)}<h2>{lead.name}</h2></div><p>{lead.mission || 'This agent has no saved mission yet. Suggestions will use its existing work.'}</p>
              {lead.status !== 'active' && <p className="builder-notice">This agent’s setup is still in progress. You can create its dashboard now; work will appear as the agent becomes active.</p>}
              {!!lead.responsibilities.length && <div><h3>Responsibilities</h3><ul tabIndex={0} aria-label="Agent responsibilities">{lead.responsibilities.slice(0, 4).map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
              {!!lead.workflows.length && <div><h3>Expected outputs</h3><ul tabIndex={0} aria-label="Agent expected outputs">{lead.workflows.slice(0, 3).map((workflow, index) => <li key={index}><strong>{workflow.name}</strong><span>{workflow.output}</span></li>)}</ul></div>}
              <div className="builder-evidence"><span><strong>{lead.evidence.tasks}</strong> {lead.evidence.tasks === 1 ? 'task' : 'tasks'}</span><span><strong>{lead.evidence.outputs}</strong> {lead.evidence.outputs === 1 ? 'output' : 'outputs'}</span><span><strong>{lead.evidence.routines}</strong> {lead.evidence.routines === 1 ? 'routine' : 'routines'}</span></div>
              <div className="builder-team"><Users size={16} aria-hidden /><span>{team.length === 1 ? 'One agent in this dashboard' : `${team.length} agents working toward one outcome`}</span></div>
            </aside>}
          </div>}
        </> : suggestion && <div className="builder-columns builder-columns--review"><div className="builder-main">
          <section className="builder-section"><div><h2 ref={heading} tabIndex={-1}>A useful view of your team’s work</h2><p>{suggestion.summary}</p></div><label className="dashboard-field">Name<input required maxLength={40} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label><div className="builder-team-chips" aria-label="Included agents">{team.map(agent => <span key={agent.id}>{avatar(agent)}{agent.name}{agent.id === leadId && <small>Lead</small>}</span>)}</div></section>
          <DashboardDraftLayout name={name} items={selected} agents={agents} disabled={busy} move={moveDraftWidget} edit={setEditingWidget} />
          {sourcesOutsidePlan && <p className="builder-notice">Some cards use sources you added manually. To include those sources when planning with your agent, select them under Data sources in the conversation.</p>}
          <section className="builder-section"><div><h2>Choose what to showcase</h2><p>Keep what helps you decide or act. Configure data, filters, and size for each widget.</p></div><div className="builder-suggestions">{suggestion.suggestions.map((item, index) => <div className="builder-suggestion-wrap" key={item.id}><label className={`builder-suggestion${included.includes(item.id) ? ' is-selected' : ''}`}>
            <input type="checkbox" checked={included.includes(item.id)} disabled={busy} onChange={event => setIncluded(ids => event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} aria-label={`Show ${item.title}`} /><span><span className="builder-suggestion-heading"><strong>{item.title}</strong>{item.recommended && <small>Recommended</small>}</span><span>{item.reason}</span>{!!item.evidence.length && <small className="builder-grounding">{item.evidence.join(' · ')}</small>}</span>
          </label><div className="builder-widget-actions"><button className="btn btn--text" type="button" disabled={busy} aria-label={`Configure ${item.title}`} onClick={() => setEditingWidget(item.id)}><Settings2 size={15} aria-hidden />Configure</button><button className="btn btn--text" type="button" disabled={busy || index === 0} aria-label={`Move up ${item.title}`} onClick={() => moveSuggestion(index, -1)}><ArrowUp size={16} aria-hidden /></button><button className="btn btn--text" type="button" disabled={busy || index === suggestion.suggestions.length - 1} aria-label={`Move down ${item.title}`} onClick={() => moveSuggestion(index, 1)}><ArrowDown size={16} aria-hidden /></button></div></div>)}</div><button type="button" className="btn btn--secondary" disabled={busy || suggestion.suggestions.length >= 24} onClick={() => setAddingWidget(true)}><Plus size={16} aria-hidden />Add a widget</button></section>
          {!!suggestion.collaborators.filter(item => !team.some(agent => agent.id === item.botId)).length && <section className="builder-section"><h2>Consider adding</h2>{suggestion.collaborators.filter(item => !team.some(agent => agent.id === item.botId)).map(item => { const agent = agents.find(agent => agent.id === item.botId); return agent && <div className="builder-candidate" key={item.botId}><div><strong>{agent.name}</strong><p>{item.reason}</p></div><button type="button" className="btn btn--secondary" disabled={busy || team.length >= 12} onClick={() => { setCollaborators(ids => [...ids, item.botId]); setStep('team'); }}><Plus size={16} aria-hidden />Include</button></div>; })}</section>}
          {!!suggestion.limitations.length && <div className="builder-notice"><h3>Data to keep in mind</h3><ul>{suggestion.limitations.map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
        </div></div>}
        {step === 'review' && discussionIssue && <p className="builder-notice" role="status">{discussionIssue}</p>}
        {(error || saveError) && <p className="builder-error" role="alert">{error || saveError}</p>}
        {full && <p role="status">You have {DASHBOARD_LIMIT} dashboards. Delete one before creating another.</p>}
        <footer className="builder-footer"><div>{step === 'team' ? <button type="button" className="btn btn--secondary" disabled={busy || full} onClick={startBlank}>Start blank</button> : <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { teamOrigin.current = step; setStep('team'); setError(''); }}><ArrowLeft size={16} aria-hidden />Edit team and goal</button>}</div><div className="builder-footer-primary">{suggesting && <span role="status">Matching widgets to roles and work...</span>}{step === 'team' && suggestion && guideContext === draftContext.current && <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => { setError(''); setStep('review'); }}>{selection === draftSelection.current ? 'Continue reviewing' : 'Review existing draft'}</button>}{step === 'review' && <button type="button" className="btn btn--secondary" disabled={busy || !!discussionIssue} onClick={discuss}>Discuss with agent</button>}{step === 'team' && !needsGuide && <button type="button" className="btn btn--secondary" disabled={busy || full || loading || !lead} title="Get an instant starting layout from agent work." onClick={() => void generate()}>Suggest dashboard</button>}{step !== 'guide' && <button type="submit" className="btn btn--primary" disabled={busy || full || (step === 'team' ? loading || !lead : !name.trim() || step === 'review' && !selected.length)}>{step === 'team' ? <><Sparkles size={16} aria-hidden />Plan with agent<ArrowRight size={16} aria-hidden /></> : saving ? 'Creating...' : 'Create dashboard'}</button>}</div></footer>
      </form>
      {editingWidget && suggestion?.suggestions.find(item => item.id === editingWidget) && <WidgetSettings widget={{ ...suggestion.suggestions.find(item => item.id === editingWidget)!.widget, id: 'w_00000000' }} close={() => setEditingWidget(undefined)} save={async widget => {
        const { id: _id, ...options } = widget;
        setSuggestion(current => current && ({ ...current, suggestions: current.suggestions.map(item => item.id === editingWidget ? { ...item, widget: options, title: widgetLabel(widget) } : item) })); return true;
      }} />}
      {addingWidget && <AddWidgetSheet close={() => setAddingWidget(false)} botIds={team.map(agent => agent.id)} add={async widget => {
        const { id: _id, ...options } = widget; const id = crypto.randomUUID();
        setSuggestion(current => current && ({ ...current, suggestions: [...current.suggestions, { id, title: widgetLabel(widget), reason: 'Added by you.', evidence: [], recommended: false, widget: options }] }));
        setIncluded(current => [...current, id]); return true;
      }} />}
    </div>
  </DashboardDialog>;
}
