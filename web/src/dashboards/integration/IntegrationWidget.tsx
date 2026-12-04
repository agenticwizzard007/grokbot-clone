import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { integrationWidgetOptionsSchema, type IntegrationResult, type IntegrationWidgetOptions } from '@shared/ui-config/integration-widget';
import { useStore } from '../../store';
import { useCustomization } from '../../customization/store';
import type { Widget } from '../model';
import { fieldName, formatIntegrationCell as format, integrationRequest, IntegrationRequestError } from './client';
import './integration.css';

export function IntegrationResultView({ options, data }: { options: IntegrationWidgetOptions; data: IntegrationResult }) {
  if (data.mappingRequired) return <p className="integration-muted">Choose the result fields in widget settings.</p>;
  if (options.display === 'stat') {
    const label = data.valueBasis === 'provider_scalar' ? `Provider field · ${fieldName(options.valuePath ?? [])}`
      : data.valueBasis === 'returned_count' ? 'Rows returned'
      : `${options.aggregation === 'average' ? 'Average' : 'Sum'} of ${data.numericRows ?? 0} numeric sample rows`;
    return <div className="integration-stat"><strong>{data.value === null || data.value === undefined ? 'Unavailable' : format(data.value)}</strong><span>{label}</span></div>;
  }
  if (!data.rows.length) return <p className="integration-muted">{options.display === 'chart' && data.returnedRows ? 'The selected fields have no chartable values.' : 'No rows returned.'}</p>;
  if (options.display === 'table') return <div className="integration-table-scroll" tabIndex={0} role="region" aria-label="Connected app rows"><table className="integration-table">
    <thead><tr>{options.columns?.map(path => <th scope="col" key={JSON.stringify(path)}>{fieldName(path)}</th>)}</tr></thead>
    <tbody>{data.rows.map((row, i) => <tr key={i}>{row.map((value, column) => <td key={column}>{format(value)}</td>)}</tr>)}</tbody>
  </table></div>;
  const max = Math.max(1, ...data.rows.map(row => Math.abs(Number(row[1]))));
  return <ol className="integration-chart" role="list" aria-label="Returned values by label">
    {data.rows.map(([label, value], i) => <li key={i}><span>{format(label)}</span><div className="integration-chart-track" aria-hidden="true">
      <div className={Number(value) < 0 ? 'integration-chart-negative' : ''} style={{ width: `${Math.abs(Number(value)) / max * 100}%` }} />
    </div><strong>{format(value)}</strong></li>)}
  </ol>;
}

export function integrationCoverage(data: IntegrationResult): string | undefined {
  if (data.returnedRows === null) return data.pagination === 'detected' ? 'The response indicates additional pages.' : undefined;
  const returned = `${data.returnedRows} ${data.returnedRows === 1 ? 'row' : 'rows'} returned.`;
  const sampled = !['returned_count', 'provider_scalar'].includes(data.valueBasis ?? '') && data.sampledRows < data.returnedRows
    ? ` Display or calculation uses the first ${data.sampledRows}.` : '';
  const scope = data.pagination === 'detected' ? ' More pages are available.' : ' The provider did not establish that this covers all records.';
  return returned + sampled + scope;
}

type ResultState = { key: string; data?: IntegrationResult; error?: string; pending: boolean };
export function IntegrationWidget({ widget, dashboardId }: { widget: Widget; dashboardId?: string }) {
  const accountId = useStore(s => s.user?.id), revision = useCustomization(s => s.revision);
  const [state, setState] = useState<ResultState>();
  const node = useRef<HTMLDivElement>(null), refresh = useRef<() => void>();
  const parsed = integrationWidgetOptionsSchema.safeParse(widget.options);
  const options = parsed.success ? parsed.data : undefined;
  const configured = !!options?.toolSlug;
  const refreshSec = widget.refreshSec ?? 60;
  const key = JSON.stringify([accountId, dashboardId, widget.id, revision, widget.options]);

  useEffect(() => {
    if (!configured || !accountId || !dashboardId || !/^w_[a-z0-9]{8}$/.test(widget.id)) return;
    let alive = true, visible = false, controller: AbortController | undefined, timer: ReturnType<typeof setInterval> | undefined;
    const current = () => alive && useStore.getState().user?.id === accountId;
    const load = (fresh = false) => {
      if (controller || !current() || document.visibilityState === 'hidden') return;
      const request = new AbortController();
      controller = request;
      setState(previous => ({ key, pending: true, data: previous?.key === key ? previous.data : undefined }));
      void integrationRequest<IntegrationResult>('read', {
        body: { dashboardId, widgetId: widget.id, revision, fresh }, signal: request.signal,
      }).then(data => {
        if (current() && !request.signal.aborted) setState({ key, pending: false, data });
      }).catch(error => {
        if (!current() || request.signal.aborted) return;
        const lostOwnership = error instanceof IntegrationRequestError && [401, 403, 404, 409].includes(error.status);
        setState(previous => ({ key, pending: false, data: !lostOwnership && previous?.key === key ? previous.data : undefined,
          error: error instanceof IntegrationRequestError ? error.message : 'Could not read this connected app. Try again.' }));
      }).finally(() => { if (controller === request) controller = undefined; });
    };
    const activate = () => {
      clearInterval(timer);
      if (document.visibilityState === 'hidden' || !visible) return;
      load();
      if (refreshSec > 0) timer = setInterval(() => load(), refreshSec * 1000);
    };
    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting);
      activate();
    });
    if (node.current) observer.observe(node.current);
    const globalRefresh = (event: Event) => {
      if ((event as CustomEvent<{dashboardId?: string}>).detail?.dashboardId === dashboardId && visible) load(true);
    };
    refresh.current = () => load(true);
    window.addEventListener('dashboard-refresh', globalRefresh);
    document.addEventListener('visibilitychange', activate);
    return () => {
      alive = false;
      refresh.current = undefined;
      controller?.abort();
      observer.disconnect();
      clearInterval(timer);
      window.removeEventListener('dashboard-refresh', globalRefresh);
      document.removeEventListener('visibilitychange', activate);
    };
  }, [accountId, configured, dashboardId, key, refreshSec, revision, widget.id]);

  if (!configured || !options) return <p className="integration-muted">Configure widget to choose a connected account and read tool.</p>;
  if (!dashboardId || !/^w_[a-z0-9]{8}$/.test(widget.id)) return <p className="integration-muted">Saved app data loads after you create the dashboard.</p>;
  const view = state?.key === key ? state : undefined;
  return <div ref={node} className="integration-live" aria-busy={view?.pending || undefined}>
    {view?.data && <IntegrationResultView options={options} data={view.data} />}
    {view?.error && <p className="integration-error" role="status">{view.error}{view.data ? ' Showing stale data from the previous read.' : ''}</p>}
    {!view?.data && !view?.error && <p className="integration-muted" role="status">Reading connected app…</p>}
    {view?.data && <div className="integration-muted">{integrationCoverage(view.data)}</div>}
    <div className="integration-live-footer">
      {view?.data && <time dateTime={new Date(view.data.fetchedAt).toISOString()}>Fetched {new Date(view.data.fetchedAt).toLocaleString()}</time>}
      <button type="button" className="btn btn--secondary integration-refresh" onClick={() => refresh.current?.()} disabled={view?.pending} aria-label="Refresh connected app data"><RefreshCw size={14} aria-hidden="true" />Refresh</button>
    </div>
  </div>;
}
