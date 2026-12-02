import type { DashboardGuideProposal } from '@shared/ui-config/dashboard-guide';
import type { PatchOp } from '@shared/ui-config/service';
import { equal } from '@shared/ui-config/summarize';
import type { Dashboard } from './model';

/** The caller compares the opening snapshot to the current saved dashboard immediately before PATCH. */
export function dashboardAssistantPatch(dashboard: Dashboard, index: number, proposal: DashboardGuideProposal): PatchOp[] {
  const path = `/dashboards/${index}`, remaining = [...dashboard.widgets];
  const ops: PatchOp[] = [], widgets = `${path}/widgets`;
  let nextId = 1;
  for (const [position, desired] of proposal.widgets.entries()) {
    const previous = remaining.findIndex(({ id: _id, ...fields }, candidate) => candidate >= position && equal(fields, desired));
    if (previous >= 0) {
      if (previous !== position) {
        ops.push({ op: 'move', from: `${widgets}/${previous}`, path: `${widgets}/${position}` });
        remaining.splice(position, 0, ...remaining.splice(previous, 1));
      }
    } else {
      const widget = { ...desired, id: `$new${nextId++}` };
      ops.push({ op: 'add', path: `${widgets}/${position}`, value: widget });
      remaining.splice(position, 0, widget);
    }
  }
  for (let position = remaining.length - 1; position >= proposal.widgets.length; position--) ops.push({ op: 'remove', path: `${widgets}/${position}` });
  if (proposal.name !== dashboard.name) ops.push({ op: 'replace', path: `${path}/name`, value: proposal.name });
  if (proposal.description !== undefined && proposal.description !== dashboard.description) ops.push({ op: 'add', path: `${path}/description`, value: proposal.description });
  return ops;
}
