import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, previewPatch, type Dashboard } from '../../server/src/ui-config/index.js';
import { tsImport } from 'tsx/esm/api';
const { dashboardAssistantPatch } = await tsImport('../../web/src/dashboards/dashboard-assistant-patch.ts', { parentURL: import.meta.url, tsconfig: 'web/tsconfig.json' });

test('assistant refinement preserves unchanged identities and literal temporary-ID text during reorder and insertion', () => {
  const dashboard: Dashboard = { id: 'd_00000001', name: 'Campaign', icon: 'layout-dashboard', description: 'Keep this description', widgets: [
    { id: 'w_00000001', type: 'note', title: 'Token example', span: 6, rows: 2, options: { text: 'Keep $new9 exactly as written.' } },
    { id: 'w_00000002', type: 'note', title: 'Priority', span: 6, rows: 2, options: { text: 'Review the launch.' } },
  ] };
  const stripId = ({ id, ...widget }: Dashboard['widgets'][number]) => widget;
  const proposal = { name: dashboard.name, widgets: [stripId(dashboard.widgets[1]), { type: 'note' as const, title: 'Checklist', span: 12, rows: 2, options: { text: 'Review captions and artwork.' } }, stripId(dashboard.widgets[0])] };
  const result = previewPatch({ ...DEFAULT_CONFIG, dashboards: [dashboard] }, [
    { op: 'test', path: '/dashboards/0/id', value: dashboard.id }, ...dashboardAssistantPatch(dashboard, 0, proposal),
  ], { ctx: {} });
  assert.ok(result.ok, JSON.stringify(result));
  if (!result.ok) return;
  const saved = result.result.dashboards[0];
  assert.equal(saved.widgets[0].id, dashboard.widgets[1].id);
  assert.deepEqual(saved.widgets[2], dashboard.widgets[0]);
  assert.match(saved.widgets[1].id, /^w_[a-z0-9]{8}$/);
  assert.equal(saved.description, dashboard.description);
});
