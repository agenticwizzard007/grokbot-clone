import { dashboardGuideDraftSchema, DASHBOARD_GUIDE_LIMITS, type DashboardGuideProposal } from '@shared/ui-config/dashboard-guide';
import { SOURCES } from '@shared/ui-config/registry-sources';
import { containsWidgetSecret } from '@shared/ui-config/registry-widgets';

/** Manual edits remain saveable even when they exceed the planning harness's scope. */
export function guideDraftIssue(draft: DashboardGuideProposal, botIds: string[]): string {
  if (!draft.widgets.length) return 'Select at least one widget to discuss with your agent.';
  if (draft.widgets.length > DASHBOARD_GUIDE_LIMITS.widgets) return 'Your agent can discuss up to 12 widgets at a time. Select fewer widgets, or create this dashboard with all of your edits.';
  for (const widget of draft.widgets) {
    if (widget.type === 'agent' || widget.type === 'shortcuts') return 'Agent answer and shortcut widgets are edited manually. You can create this dashboard as it is, or deselect those widgets before discussing the draft.';
    const scope = widget.type === 'gallery' ? widget.options : widget.source?.params;
    const ids = scope?.botIds ?? (scope?.botId ? [scope.botId] : botIds);
    if (Array.isArray(ids) && ids.some(id => !botIds.includes(String(id)))) return 'Some widgets include agents outside this team. Include those agents in the team, or adjust the widget filters before discussing the draft.';
    if (widget.source) {
      const { botId: _botId, botIds: _botIds, ...params } = widget.source.params;
      if (!SOURCES.find(source => source.id === widget.source!.id)?.paramsSchema.safeParse({ ...params, botIds }).success) return 'Account-wide sources are edited manually. You can create this dashboard as it is, or deselect those widgets before discussing the draft.';
    }
  }
  if (containsWidgetSecret(JSON.stringify(draft))) return 'Remove credentials from the draft before discussing it with your agent.';
  if (!dashboardGuideDraftSchema.safeParse(draft).success) return 'Check the dashboard name and widget settings before discussing this draft.';
  return '';
}

export const savedDashboardGoal = (goal: string) => goal.replace(/[\u2013\u2014]/g, '-').replace(/[<>\x00-\x1F\x7F-\x9F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);
