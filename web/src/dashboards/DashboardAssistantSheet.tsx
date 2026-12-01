import { useEffect, useRef, useState } from 'react';
import type { DashboardGuideProposal, DashboardGuideTurnResponse } from '@shared/ui-config/dashboard-guide';
import { WIDGETS } from '@shared/ui-config/registry-widgets';
import { ButtonGroup, Card } from '../components/layout';
import { useStore } from '../store';
import { DashboardGuidePanel, type GuideConversation } from './DashboardGuidePanel';
import { DashboardDialog } from './Dialog';
import { dashboardAssistantPatch } from './dashboard-assistant-patch';
import { guideDraftIssue } from './guide-draft';
import { widgetLabel, type Dashboard } from './model';
import './dashboard-builder.css';

export interface DashboardAssistantSheetProps {
  dashboard: Dashboard;
  leadBotId: string;
  botIds: string[];
  close(): void;
  apply(proposal: DashboardGuideProposal): Promise<boolean>;
  error?: string;
}

export function DashboardAssistantSheet({ dashboard, leadBotId, botIds, close, apply, error }: DashboardAssistantSheetProps) {
  const leadName = useStore(state => state.bots.find(bot => bot.id === leadBotId)?.name) ?? 'your agent';
  const [draft] = useState<DashboardGuideProposal>(() => ({
    name: dashboard.name,
    ...(dashboard.description !== undefined ? { description: dashboard.description } : {}),
    widgets: dashboard.widgets.map(({ id: _id, ...widget }) => widget),
  }));
  const [conversation, setConversation] = useState<GuideConversation>(() => ({
    messages: [],
    ...(draft.widgets.length ? { proposal: draft } : {}),
  }));
  const [review, setReview] = useState<{ proposal: DashboardGuideProposal; response?: DashboardGuideTurnResponse }>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const pending = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const issue = draft.widgets.length ? guideDraftIssue(draft, botIds) : '';
  const goal = dashboard.context?.goal || `Suggest improvements to the “${draft.name}” dashboard.`;
  const proposed = review?.response?.status === 'proposal';
  const description = review?.proposal.description ?? draft.description;
  const removals = review && proposed ? dashboardAssistantPatch(dashboard, 0, review.proposal).filter(operation => operation.op === 'remove').length : 0;

  useEffect(() => { if (review) reviewHeading.current?.focus(); }, [review]);

  const dismiss = () => { if (!pending.current) close(); };
  const confirm = async () => {
    if (!review || !proposed || pending.current) return;
    pending.current = true;
    setSaveError('');
    setSaving(true);
    try {
      if (await apply({ ...review.proposal, ...(description !== undefined ? { description } : {}) })) close();
      else setSaveError('Could not apply the changes. Try again.');
    } catch {
      setSaveError('Could not apply the changes. Try again.');
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return <DashboardDialog title="Customize dashboard" fullScreen close={dismiss}>
    <div className="dashboard-builder">
      <p>Editing {draft.name}</p>
      {issue ? <>
        <div className="builder-notice" role="alert">
          <p>{issue.split('. ')[0].replace(/\.?$/, '.')}</p>
          <p>Use Edit layout to make changes manually or adjust the layout before planning with your agent.</p>
        </div>
        <ButtonGroup><button type="button" className="btn btn--secondary" onClick={dismiss}>Close assistant</button></ButtonGroup>
      </> : review ? <section className="builder-section" aria-labelledby="dashboard-assistant-review">
        <h2 id="dashboard-assistant-review" ref={reviewHeading} tabIndex={-1}>{proposed ? 'Review changes' : 'Current layout'}</h2>
        {review.response?.message && <p>{review.response.message}</p>}
        {proposed && <>
          <dl>
            <dt>Dashboard name</dt><dd>{review.proposal.name}</dd>
            <dt>Description</dt><dd>{description || 'No description'}</dd>
          </dl>
          <p>{removals === 1 ? '1 current widget will be removed or replaced.' : `${removals} current widgets will be removed or replaced.`}</p>
        </>}
        <ol aria-label={proposed ? 'Proposed widgets' : 'Current widgets'} className="builder-section">
          {review.proposal.widgets.map((widget, index) => {
            const reason = review.proposal.widgetReasons?.find(item => item.index === index)?.reason;
            return <li key={index}>
              <Card>
                <strong>{widgetLabel({ ...widget, id: 'w_00000000' })}</strong>
                <p>{WIDGETS.find(item => item.id === widget.type)?.label} · {widget.span} {widget.span === 1 ? 'column' : 'columns'} × {widget.rows} {widget.rows === 1 ? 'row' : 'rows'}</p>
                {reason && <p>{reason}</p>}
              </Card>
            </li>;
          })}
        </ol>
        {!!review.response?.limitations.length && <div className="builder-notice">
          <ul>{review.response.limitations.map(limitation => <li key={limitation}>{limitation}</li>)}</ul>
        </div>}
        {!saving && (error || saveError) && <p role="alert" className="builder-error">{error || saveError}</p>}
        <ButtonGroup>
          <button type="button" className="btn btn--secondary" disabled={saving} onClick={() => { setReview(undefined); setSaveError(''); }}>Back to conversation</button>
          <button type="button" className="btn btn--secondary" disabled={saving} onClick={dismiss}>Cancel</button>
          {proposed && <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void confirm()}>{saving ? 'Applying changes…' : 'Apply changes'}</button>}
        </ButtonGroup>
      </section> : <>
        <DashboardGuidePanel leadBotId={leadBotId} botIds={botIds} leadName={leadName} goal={goal}
          value={conversation} change={setConversation} review={(proposal, response) => setReview({ proposal, response })}
          busyChange={() => {}} />
        <ButtonGroup><button type="button" className="btn btn--secondary" onClick={dismiss}>Cancel</button></ButtonGroup>
      </>}
    </div>
  </DashboardDialog>;
}
