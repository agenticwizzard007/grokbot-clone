import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, MessageSquare, Pencil, RefreshCw } from 'lucide-react';
import type { PatchOp } from '@shared/ui-config/service';
import type { DashboardGuideProposal } from '@shared/ui-config/dashboard-guide';
import { equal } from '@shared/ui-config/summarize';
import { Page, Section, Card, ButtonGroup } from '../components/layout';
import { useEffectiveConfig, useUiPatch, useUiConfig } from '../customization';
import { DashboardAssistantSheet } from './DashboardAssistantSheet';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { useStore } from '../store';
import { useCustomization } from '../customization/store';
import { dashboardAssistantPatch } from './dashboard-assistant-patch';
import './dashboard-builder.css';
import { DashboardGrid } from './DashboardGrid';
import { DashboardEditor } from './DashboardEditor';
import { AddWidgetSheet } from './AddWidgetSheet';
import { WidgetSettings } from './WidgetSettings';
import { findDashboard, type Widget, type Dashboard } from './model';
import { useWidgetData } from './useWidgetData';
import './dashboard-ui.css';

export default function DashboardView({ dashboardId, id, slug }: { dashboardId?: string; id?: string; slug?: string }) {
  const config = useEffectiveConfig(), { status } = useUiConfig(), accountId = useStore(state => state.user?.id);
  const reference = dashboardId ?? id ?? slug ?? decodeURIComponent(window.location.hash.replace(/^#dash\//, ''));
  const dashboard = findDashboard(config.dashboards, reference);
  if (status === 'loading' && !dashboard) return <Page type="wide" title="Dashboard"><Section><Card><p role="status">Loading dashboard...</p></Card></Section></Page>;
  if (!dashboard) return <Page type="wide" title="Dashboard"><Section><Card><p>This dashboard is unavailable.</p><a className="btn btn--secondary" href="#bots">Open Bots</a></Card></Section></Page>;
  return <DashboardScreen key={`${accountId}:${dashboard.id}`} dashboard={dashboard} index={config.dashboards.findIndex(item => item.id === dashboard.id)} />;
}
function DashboardScreen({ dashboard, index }: { dashboard: Dashboard; index: number }) {
  const bots = useStore(state => state.bots), accountId = useStore(state => state.user?.id);
  const [editing, setEditing] = useState(false), [add, setAdd] = useState(false), [settings, setSettings] = useState<Widget>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [assistant, setAssistant] = useState<Dashboard>(), [confirmed, setConfirmed] = useState(false);
  const saving = useRef(false);
  const apply = useUiPatch(), data = useWidgetData(dashboard.widgets);
  const patch = async (ops: PatchOp[], targetIndex = index) => {
    if (!ops.length || saving.current) return false;
    saving.current = true;
    setBusy(true); setError(''); setConfirmed(false);
    try {
      const result = await apply([{ op: 'test', path: `/dashboards/${targetIndex}/id`, value: dashboard.id }, ...ops], 'Edit dashboard');
      if (!result.ok) { setError(result.errors.map(error => error.message).join(' ')); return false; }
      return true;
    } catch { setError('Could not save this change. Try again.'); return false; }
    finally { saving.current = false; setBusy(false); }
  };
  const lead = dashboard.context ? bots.find(bot => bot.id === dashboard.context?.leadBotId) : bots.find(bot => bot.isPrimary) ?? bots.find(bot => bot.kind !== 'room');
  const collaborators = dashboard.context?.botIds.filter(id => id !== lead?.id) ?? [];
  const teamIds = dashboard.context?.botIds ?? (lead ? [...new Set([lead.id, ...dashboard.widgets.flatMap(widget => {
    const scope = widget.type === 'gallery' ? widget.options : widget.source?.params;
    return Array.isArray(scope?.botIds) ? scope.botIds.filter((id): id is string => typeof id === 'string' && bots.some(bot => bot.id === id && bot.kind !== 'room')) : typeof scope?.botId === 'string' && bots.some(bot => bot.id === scope.botId && bot.kind !== 'room') ? [scope.botId] : [];
  })])].slice(0, 12) : []);
  const ask = () => { setError(''); setAssistant(structuredClone(dashboard)); };
  const applyAssistant = async (proposal: DashboardGuideProposal) => {
    if (!assistant || !lead) return false;
    const current = useCustomization.getState(), targetIndex = current.saved.dashboards.findIndex(item => item.id === assistant.id);
    if (current.userId !== accountId || !equal(current.saved.dashboards[targetIndex], assistant)) { setError('This dashboard changed while you were planning. Close the agent and reopen it to use the latest layout.'); return false; }
    const ops = dashboardAssistantPatch(assistant, targetIndex, proposal);
    if (!assistant.context) ops.push({ op: 'add', path: `/dashboards/${targetIndex}/context`, value: { leadBotId: lead.id, botIds: teamIds, goal: '' } });
    const ok = !ops.length || await patch(ops, targetIndex);
    if (ok) setEditing(true);
    return ok;
  };
  const header = document.getElementById('dashboard-header-actions');
  const Actions = editing ? ButtonGroup : 'div';
  return <Page type="wide" className="dashboard-page" aria-label={dashboard.name}>
    <div className="dashboard-agent-bar" aria-label="Dashboard agent">
      {lead ? <><div className="dashboard-agent-identity"><BotAvatarFor bot={lead} size={32} /><div><strong>{lead.name}</strong><span>{dashboard.context ? 'Lead agent' : 'Dashboard assistant'}</span></div></div><button type="button" className="btn btn--secondary" disabled={busy} aria-label={`Ask agent ${lead.name} about this dashboard`} onClick={ask}><MessageSquare size={18} aria-hidden />Ask agent</button></>
        : <p className="dashboard-caption">{dashboard.context ? 'The dashboard agent is unavailable.' : 'Create an agent to help customize this dashboard.'} <a href="#bots">Open agents</a></p>}
      {!!collaborators.length && <div className="dashboard-team-summary" aria-label="Dashboard team"><small>Working with</small>{collaborators.map(id => <span key={id}>{bots.find(bot => bot.id === id)?.name ?? 'Unavailable agent'}</span>)}</div>}
    </div>
    {dashboard.description && <header className="dashboard-heading"><p>{dashboard.description}</p></header>}
    {header && createPortal(<Actions className={`dashboard-header-actions${editing ? ' dashboard-header-actions--editing' : ''}`}>{editing ? <>
      <button type="button" className="btn btn--secondary" data-dashboard-add disabled={busy || dashboard.widgets.length >= 24} onClick={() => { setError(''); setAdd(true); }}>Add widget</button>
      <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { setError(''); setEditing(false); setConfirmed(true); }}><Check size={18} aria-hidden />Confirm layout</button>
    </> : <>
      <button type="button" className="btn btn--secondary dashboard-refresh" aria-label="Refresh dashboard" title="Refresh dashboard" onClick={() => { data.refresh(); window.dispatchEvent(new CustomEvent('dashboard-refresh', { detail: { dashboardId: dashboard.id } })); }} disabled={!dashboard.widgets.some(widget => widget.source || ['gallery', 'integration'].includes(widget.type))}><RefreshCw size={20} aria-hidden /></button>
      <button type="button" className="btn btn--text dashboard-edit-layout" aria-label="Edit layout" title="Edit layout" onClick={() => { setError(''); setConfirmed(false); setEditing(true); }}><Pencil size={18} aria-hidden />Edit layout</button>
    </>}</Actions>, header)}
    {error && !add && !settings && !assistant && <p className="dashboard-error" role="alert">{error}</p>}
    {confirmed && <p className="dashboard-layout-status" role="status"><Check size={16} aria-hidden />Layout confirmed. Your changes are saved.</p>}
    {editing && <div className="dashboard-edit-banner"><p className="dashboard-edit-help">Drag the grip to arrange widgets. Open Settings to resize or change data and filters.<span className="dashboard-sr-only"> Arrow keys on the grip also move a widget.</span></p><span className="dashboard-layout-status" role="status">{busy ? 'Saving changes...' : error ? 'That change was not saved. Try it again.' : 'Changes saved automatically. Confirm when ready.'}</span></div>}
    {!dashboard.widgets.length ? <Section><Card className="dashboard-empty"><p>Your dashboard is empty.</p><ButtonGroup>{!editing && <button className="btn btn--primary" type="button" data-dashboard-add onClick={() => { setEditing(true); setAdd(true); }}>Add widget</button>}{lead && <button className="btn btn--secondary" type="button" onClick={ask}>Plan with your agent</button>}</ButtonGroup></Card></Section>
      : <DashboardGrid dashboardId={dashboard.id} move={editing ? (from, to) => { const source = dashboard.widgets.findIndex(w => w.id === from), target = dashboard.widgets.findIndex(w => w.id === to); if (source >= 0 && target >= 0 && source !== target) void patch([{ op: 'test', path: `/dashboards/${index}/widgets/${source}/id`, value: from }, { op: 'test', path: `/dashboards/${index}/widgets/${target}/id`, value: to }, { op: 'move', from: `/dashboards/${index}/widgets/${source}`, path: `/dashboards/${index}/widgets/${target}` }]); } : undefined} widgets={dashboard.widgets} states={data.states} observe={data.observe} refresh={data.refresh}
        toolbar={editing ? widget => <DashboardEditor dashboard={dashboard} dashboardIndex={index} widget={widget} busy={busy} patch={patch} settings={widget => { setError(''); setSettings(widget); }} /> : undefined} />}
    {assistant && lead && <DashboardAssistantSheet dashboard={assistant} leadBotId={lead.id} botIds={teamIds} error={error} close={() => { setAssistant(undefined); setError(''); }} apply={applyAssistant} />}
    {add && <AddWidgetSheet close={() => setAdd(false)} botIds={dashboard.context?.botIds} error={error} add={widget => patch([{ op: 'add', path: `/dashboards/${index}/widgets/-`, value: widget }])} />}
    {settings && <WidgetSettings widget={settings} error={error} close={() => setSettings(undefined)} save={widget => {
      const position = dashboard.widgets.findIndex(item => item.id === settings.id);
      if (position < 0) { setError('This widget was removed.'); return Promise.resolve(false); }
      if (JSON.stringify(dashboard.widgets[position]) !== JSON.stringify(settings)) { setError('This widget changed while settings were open. Close settings and reopen them to keep the latest changes.'); return Promise.resolve(false); }
      return patch([{ op: 'test', path: `/dashboards/${index}/widgets/${position}`, value: settings }, { op: 'replace', path: `/dashboards/${index}/widgets/${position}`, value: widget }]);
    }} />}
  </Page>;
}
