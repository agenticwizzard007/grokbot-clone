import { useEffect, useId, useState } from 'react';
import type { DashboardGuideSourcePreferences } from '@shared/ui-config/dashboard-guide';
import type { IntegrationConnection } from '@shared/ui-config/integration-widget';
import { toolkitDisplayName } from '../components/config/settingsLogic';
import { useStore } from '../store';
import { integrationRequest } from './integration/client';
import './dashboard-sources.css';

interface Props {
  value: DashboardGuideSourcePreferences;
  change(value: DashboardGuideSourcePreferences): void;
  disabled?: boolean;
  collapsible?: boolean;
}

type Accounts = { accountId: string } & (
  { status: 'loading' }
  | { status: 'ready'; connections: IntegrationConnection[] }
  | { status: 'error' }
);

const connectionLimit = 30;

export function dashboardSourcePreferencesKey(value?: DashboardGuideSourcePreferences): string {
  return value ? JSON.stringify([value.agentData, [...new Set(value.connectionIds)].sort(), value.instructions?.trim() ?? '']) : '';
}

const countLabel = (count: number, label: string) => `${count} ${label}${count === 1 ? '' : 's'}`;
const accountLabel = (connection: IntegrationConnection) => `${toolkitDisplayName(connection.toolkit)} · ${connection.label}`;

export function DashboardSourcePicker({ value, change, disabled, collapsible = false }: Props) {
  const accountId = useStore(state => state.user?.id);
  const [accounts, setAccounts] = useState<Accounts>();
  const [attempt, setAttempt] = useState(0);
  const agentDescription = useId();
  const current = accounts?.accountId === accountId ? accounts : undefined;
  const connections = current?.status === 'ready' ? current.connections : [];
  const ownedIds = new Set(connections.map(connection => connection.id));
  const unavailable = current?.status === 'ready' ? value.connectionIds.filter(id => !ownedIds.has(id)).length : 0;
  const selected = new Set(value.connectionIds);
  const atLimit = selected.size >= connectionLimit;
  const selection = [
    ...(value.agentData ? ['Agent work'] : []),
    ...connections.filter(connection => selected.has(connection.id)).map(accountLabel),
    ...(unavailable ? [countLabel(unavailable, 'unavailable account')] : []),
    ...(current?.status !== 'ready' && selected.size ? [countLabel(selected.size, 'selected account')] : []),
  ].join(', ') || 'No data sources selected';

  useEffect(() => {
    if (!accountId) return;
    const request = new AbortController();
    setAccounts({ accountId, status: 'loading' });
    void integrationRequest<{ connections: IntegrationConnection[] }>('connections', { signal: request.signal })
      .then(({ connections }) => {
        if (!Array.isArray(connections)) throw new Error('Invalid connections response');
        if (!request.signal.aborted && useStore.getState().user?.id === accountId) setAccounts({ accountId, status: 'ready', connections });
      })
      .catch(() => {
        if (!request.signal.aborted && useStore.getState().user?.id === accountId) setAccounts({ accountId, status: 'error' });
      });
    return () => request.abort();
  }, [accountId, attempt]);

  const options = <fieldset className="dashboard-source-picker" disabled={disabled} aria-label="Dashboard data sources">
    {!collapsible && <legend>Data sources</legend>}
    <label className="dashboard-source-option">
      <input type="checkbox" checked={value.agentData} aria-label="Agent work" aria-describedby={agentDescription}
        onChange={event => change({ ...value, agentData: event.target.checked })} />
      <span><strong>Agent work</strong><small id={agentDescription}>Tasks, saved outputs, and handoffs from the selected agents</small></span>
    </label>
    <div className="dashboard-source-accounts">
      <h3>Connected accounts</h3>
      {!accountId ? <p>Sign in to see connected accounts.</p>
        : !current || current.status === 'loading' ? <p role="status">Loading connected accounts…</p>
        : current.status === 'error' ? <div>
          <p role="alert">Could not load connected accounts. Try again.</p>
          <button type="button" className="btn btn--secondary" onClick={() => setAttempt(previous => previous + 1)}>Retry connections</button>
        </div> : !connections.length ? <p>No connected accounts. Connect an app in Settings to use it here.</p> : connections.map(connection => (
          <label className="dashboard-source-option" key={connection.id}>
            <input type="checkbox" checked={selected.has(connection.id)} disabled={atLimit && !selected.has(connection.id)} onChange={event => change({
              ...value, connectionIds: event.target.checked ? [...value.connectionIds, connection.id] : value.connectionIds.filter(id => id !== connection.id),
            })} />
            <span><strong>{toolkitDisplayName(connection.toolkit)}</strong><small>{connection.label}</small></span>
          </label>
        ))}
      {atLimit && <p>You can choose up to {connectionLimit} connected accounts.</p>}
      {!!unavailable && <div>
        <p>{countLabel(unavailable, 'selected account')} unavailable.</p>
        <button type="button" className="btn btn--secondary" onClick={() => change({ ...value, connectionIds: value.connectionIds.filter(id => ownedIds.has(id)) })}>Remove unavailable accounts</button>
      </div>}
    </div>
    <label className="dashboard-field">
      <span>What to show from these sources</span>
      <textarea value={value.instructions ?? ''} maxLength={1000} rows={2}
        placeholder="For example, show banners from the spring campaign and CRM pipeline for April through June."
        onChange={event => change({ ...value, instructions: event.target.value })} />
    </label>
  </fieldset>;

  return collapsible ? <details className="dashboard-guide-sources">
    <summary>Data sources <span>{selection}{value.instructions?.trim() ? ' · Instructions added' : ''}</span></summary>
    {options}
  </details> : options;
}
