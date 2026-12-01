import { DashboardBuilder } from './DashboardBuilder';
import { DashboardDialog } from './Dialog';
import { useDashboardManager } from './manager/useDashboardManager';

/** All agent entry points use the same role-aware creation flow. */
export function AgentDashboardSheet({ close }: { close(): void }) {
  const manager = useDashboardManager();
  if (manager.status !== 'ready') return <DashboardDialog title="Create dashboard" close={close}><p role="status">{manager.status === 'loading' ? 'Loading dashboards...' : 'Dashboards are unavailable. Open Dashboards and retry.'}</p></DashboardDialog>;
  return <DashboardBuilder {...manager} close={close} />;
}
