import { useEffect, useState } from 'react';
import {
  DEFAULT_INTEGRATION_WIDGET_OPTIONS, integrationArgumentsSchema, integrationWidgetOptionsSchema,
  type IntegrationArgumentField, type IntegrationConnection, type IntegrationField, type IntegrationPath,
  type IntegrationResult, type IntegrationTool, type IntegrationWidgetOptions,
} from '@shared/ui-config/integration-widget';
import { useStore } from '../../store';
import { IntegrationResultView, integrationCoverage } from './IntegrationWidget';
import { fieldName, integrationRequest } from './client';
import './integration.css';

type JsonObject = Record<string, unknown>;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Could not read the connected app.';
const pathKey = (path: IntegrationPath | undefined) => path === undefined ? '' : JSON.stringify(path);
const readPath = (key: string): IntegrationPath | undefined => key ? JSON.parse(key) as IntegrationPath : undefined;
const toolName = (slug: string) => slug.split('_').slice(1).join(' ').toLowerCase() || slug;
const configuredKey = (userId: string | undefined, options: IntegrationWidgetOptions) =>
  JSON.stringify([userId, options.connectionId, options.connectionRevision, options.toolSlug, options.arguments]);

function ArgumentField({ schema, label, required, value, change }: {
  schema: IntegrationArgumentField; label: string; required?: boolean; value: unknown; change(value: unknown): void;
}) {
  const hint = schema.description && <small>{schema.description}</small>;
  const name = label + (required ? ' (required)' : '');
  if (schema.properties) {
    const data = value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
    return <fieldset className="integration-arguments"><legend>{name}</legend>{hint}
      {Object.entries(schema.properties).map(([key, child]) => <ArgumentField
        key={key} schema={child} label={fieldName([key])} required={schema.required?.includes(key)} value={data[key]}
        change={next => {
          const values = { ...data };
          if (next === undefined) delete values[key]; else values[key] = next;
          change(Object.keys(values).length ? values : undefined);
        }}
      />)}
    </fieldset>;
  }
  if (schema.enum || schema.type === 'boolean') {
    const choices = schema.enum ?? [true, false];
    const selected = choices.findIndex(choice => Object.is(value, choice));
    return <label className="dashboard-field">{name}<select value={selected < 0 ? '' : String(selected)} onChange={event => change(event.target.value === '' ? undefined : choices[Number(event.target.value)])}>
      <option value="">Choose…</option>{choices.map((choice, i) => <option key={i} value={i}>{choice === null ? 'Null' : typeof choice === 'boolean' ? choice ? 'Yes' : 'No' : String(choice)}</option>)}
    </select>{hint}</label>;
  }
  if (schema.type === 'string' || schema.type === 'number' || schema.type === 'integer') {
    const type = schema.type === 'string' ? 'text' : 'number';
    return <label className="dashboard-field">{name}<input type={type} step={schema.type === 'integer' ? 1 : 'any'}
      value={typeof value === 'string' || typeof value === 'number' ? value : ''} onChange={event => {
        const next = type === 'text' ? event.target.value : event.target.valueAsNumber;
        change(event.target.value === '' || typeof next === 'number' && !Number.isFinite(next) ? undefined : next);
      }} />{hint}</label>;
  }
  if (schema.type === 'array' && schema.items && ['string', 'number', 'integer'].includes(schema.items.type ?? '') && !schema.items.enum) {
    const values = Array.isArray(value) ? value : [];
    const type = schema.items.type;
    return <label className="dashboard-field">{name}<input value={values.join(',')} placeholder="Comma-separated values"
      onChange={event => {
        const items = event.target.value.split(',');
        change(type === 'string' ? items : items.map(item => item.trim() === '' ? '' : Number.isFinite(Number(item)) ? Number(item) : item));
      }} />{hint}</label>;
  }
  return <p className="integration-muted">{name} uses the advanced JSON editor.</p>;
}

function PathSelect({ label, paths, value, onChange }: {
  label: string;
  paths: { path: IntegrationPath; label?: string }[];
  value?: IntegrationPath;
  onChange(path: IntegrationPath | undefined): void;
}) {
  const key = pathKey(value);
  const missing = key !== '' && !paths.some(item => pathKey(item.path) === key);
  return <label className="dashboard-field">{label}<select value={key} onChange={event => onChange(readPath(event.target.value))}>
    <option value="">Choose a field…</option>
    {missing && value && <option value={key}>{fieldName(value)}</option>}
    {paths.map(item => <option key={pathKey(item.path)} value={pathKey(item.path)}>{item.label ?? fieldName(item.path)}</option>)}
  </select></label>;
}

const fieldOptions = (fields: IntegrationField[]) => fields.map(field => ({
  path: field.path, label: `${fieldName(field.path)} · ${String(field.example).slice(0, 45)}`,
}));

export function IntegrationFields({ options: raw, change }: { options: Record<string, unknown>; change(options: IntegrationWidgetOptions): void }) {
  const accountId = useStore(s => s.user?.id);
  const options = { ...DEFAULT_INTEGRATION_WIDGET_OPTIONS, ...raw } as IntegrationWidgetOptions;
  const { connectionId, connectionRevision, toolSlug } = options;
  const [accounts, setAccounts] = useState<{ accountId: string; connections: IntegrationConnection[] }>();
  const [tools, setTools] = useState<IntegrationTool[]>([]), [currentTool, setCurrentTool] = useState<IntegrationTool>();
  const [query, setQuery] = useState(''), [retry, setRetry] = useState(0);
  const [loadingAccounts, setLoadingAccounts] = useState(true), [loadingTools, setLoadingTools] = useState(false);
  const [accountError, setAccountError] = useState(''), [toolError, setToolError] = useState(''), [previewError, setPreviewError] = useState('');
  const [jsonDraft, setJsonDraft] = useState<string>(), [previewRequest, setPreviewRequest] = useState<AbortController>();
  const [preview, setPreview] = useState<{ key: string; options: IntegrationWidgetOptions; result: IntegrationResult }>();
  const sourceKey = configuredKey(accountId, options);
  const connections = accounts?.accountId === accountId ? accounts?.connections ?? [] : [];
  const matchingPreview = preview?.key === sourceKey ? preview : undefined;
  const mapping = matchingPreview?.result.mapping;
  const collection = mapping?.collections.find(item => pathKey(item.path) === pathKey(options.rowsPath));
  const fields = collection?.fields ?? [];
  const numericFields = fields.filter(field => field.kind === 'number' || field.kind === 'numeric-string');
  const connection = connections.find(item => item.id === connectionId);
  const stale = !!connection && connection.revision !== connectionRevision;
  const selectedTool = tools.find(tool => tool.slug === toolSlug) ?? (currentTool?.slug === toolSlug ? currentTool : undefined);
  const busy = !!previewRequest;

  useEffect(() => {
    const request = new AbortController();
    setAccounts(undefined); setLoadingAccounts(true); setAccountError('');
    if (!accountId) { setLoadingAccounts(false); return; }
    void integrationRequest<{ connections: IntegrationConnection[] }>('connections', { signal: request.signal })
      .then(value => { if (!request.signal.aborted && useStore.getState().user?.id === accountId) setAccounts({ accountId, connections: value.connections }); })
      .catch(reason => { if (!request.signal.aborted) setAccountError(errorMessage(reason)); })
      .finally(() => { if (!request.signal.aborted) setLoadingAccounts(false); });
    return () => request.abort();
  }, [accountId, retry]);

  useEffect(() => {
    if (!connectionId || !accountId) { setTools([]); setLoadingTools(false); setToolError(''); return; }
    const request = new AbortController();
    setTools([]); setLoadingTools(true); setToolError('');
    const delay = setTimeout(() => {
      const params = new URLSearchParams({ connectionId, query: query.trim() || toolSlug || '' });
      void integrationRequest<{ connection: IntegrationConnection; tools: IntegrationTool[] }>(`tools?${params}`, { signal: request.signal })
        .then(value => {
          if (request.signal.aborted || useStore.getState().user?.id !== accountId) return;
          setTools(value.tools);
          const exact = value.tools.find(tool => tool.slug === toolSlug);
          if (exact) setCurrentTool(exact);
        }).catch(reason => { if (!request.signal.aborted) setToolError(errorMessage(reason)); })
        .finally(() => { if (!request.signal.aborted) setLoadingTools(false); });
    }, query ? 250 : 0);
    return () => { clearTimeout(delay); request.abort(); };
  }, [accountId, connectionId, query, retry, toolSlug]);

  useEffect(() => () => previewRequest?.abort(), [previewRequest, accountId]);
  const update = (patch: Partial<IntegrationWidgetOptions>) => change({ ...options, ...patch });
  const selectConnection = (id: string) => {
    const selected = connections.find(item => item.id === id);
    setQuery(''); setToolError(''); setPreviewError(''); setCurrentTool(undefined); setPreview(undefined); setJsonDraft(undefined);
    change({ ...DEFAULT_INTEGRATION_WIDGET_OPTIONS, display: options.display, aggregation: options.aggregation,
      ...(selected ? { connectionId: selected.id, connectionRevision: selected.revision } : {}) });
  };
  const selectTool = (slug: string) => {
    const tool = tools.find(item => item.slug === slug);
    setCurrentTool(tool); setPreview(undefined); setPreviewError(''); setJsonDraft(undefined);
    update({ toolSlug: slug || undefined, arguments: {}, rowsPath: undefined, valuePath: undefined, labelPath: undefined, columns: undefined });
  };
  const updateArguments = (args: JsonObject) => {
    setPreviewError(''); setJsonDraft(undefined); update({ arguments: args });
  };
  const applyJson = () => {
    try {
      const parsed = integrationArgumentsSchema.parse(JSON.parse(jsonDraft ?? JSON.stringify(options.arguments)));
      updateArguments(parsed);
    } catch { setPreviewError('Use a JSON object with supported arguments. URLs, credentials, and execution options are unavailable.'); }
  };
  const previewRead = async () => {
    if (!toolSlug || !accountId || busy) return;
    const parsed = integrationWidgetOptionsSchema.safeParse(options);
    if (!parsed.success) { setPreviewError(parsed.error.issues[0].message); return; }
    if (jsonDraft !== undefined) { setPreviewError('Apply your JSON arguments before testing.'); return; }
    const request = new AbortController();
    setPreviewRequest(request); setPreviewError('');
    try {
      const result = await integrationRequest<IntegrationResult>('preview', { body: parsed.data, signal: request.signal });
      if (!request.signal.aborted && useStore.getState().user?.id === accountId) setPreview({ key: sourceKey, options, result });
    } catch (reason) { if (!request.signal.aborted) setPreviewError(errorMessage(reason)); }
    finally { setPreviewRequest(undefined); }
  };
  const usesRows = options.display !== 'stat' || options.aggregation !== 'value';
  const mapped = matchingPreview && JSON.stringify(matchingPreview.options) === JSON.stringify(options);

  return <div className="integration-fields">
    <fieldset className="integration-section" disabled={busy}>
      <legend>Connected account and tool</legend>
      <label className="dashboard-field">Connected account<select value={connectionId ?? ''} disabled={loadingAccounts} onChange={event => selectConnection(event.target.value)}>
        <option value="">{loadingAccounts ? 'Loading accounts…' : 'Choose a connected account'}</option>
        {connectionId && !connection && <option value={connectionId}>Account unavailable</option>}
        {connections.map(item => <option key={item.id} value={item.id}>{item.toolkit} · {item.label}</option>)}
      </select></label>
      {accountError && <p className="integration-error" role="alert">{accountError} <button type="button" className="btn btn--secondary" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
      {!loadingAccounts && !accountError && !connections.length && <p className="integration-muted">No active accounts. <a href="#settings/apps">Manage connections</a></p>}
      {stale && <p className="integration-error" role="status">This connection changed. <button type="button" className="btn btn--secondary" onClick={() => selectConnection(connection.id)}>Use current connection</button></p>}
      {connectionId && <>
        <label className="dashboard-field">Search read tools<input type="search" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} placeholder="Search, for example list records" /></label>
        <label className="dashboard-field">Read tool<select value={toolSlug ?? ''} disabled={loadingTools || stale} onChange={event => selectTool(event.target.value)}>
          <option value="">{loadingTools ? 'Finding verified tools…' : 'Choose a read tool'}</option>
          {toolSlug && !tools.some(tool => tool.slug === toolSlug) && <option value={toolSlug}>{toolName(toolSlug)}</option>}
          {tools.map(tool => <option key={tool.slug} value={tool.slug}>{toolName(tool.slug)}</option>)}
        </select></label>
        {selectedTool?.description && <small>{selectedTool.description}</small>}
        {toolError && <p className="integration-error" role="alert">{toolError} <button type="button" className="btn btn--secondary" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
        {!loadingTools && !toolError && !tools.length && <p className="integration-muted">No supported read tools in these results. Try a different search.</p>}
      </>}
    </fieldset>
    {toolSlug && <fieldset className="integration-section" disabled={busy || stale}>
      <legend>Tool arguments</legend>
      {selectedTool && Object.entries(selectedTool.parameters.properties ?? {}).map(([key, schema]) => <ArgumentField
        key={key} schema={schema} label={fieldName([key])} required={selectedTool.parameters.required?.includes(key)} value={options.arguments[key]}
        change={value => { const args = { ...options.arguments }; if (value === undefined) delete args[key]; else args[key] = value; updateArguments(args); }}
      />)}
      {selectedTool && !Object.keys(selectedTool.parameters.properties ?? {}).length && !selectedTool.advanced && <p className="integration-muted">This tool has no listed arguments.</p>}
      <details className="integration-advanced"><summary>Advanced JSON arguments</summary>
        <label className="dashboard-field">Arguments JSON<textarea rows={5} maxLength={8192} value={jsonDraft ?? JSON.stringify(options.arguments, null, 2)}
          onChange={event => setJsonDraft(event.target.value)} spellCheck={false} /></label>
        <button type="button" className="btn btn--secondary" disabled={jsonDraft === undefined} onClick={applyJson}>Apply JSON</button>
      </details>
    </fieldset>}
    {toolSlug && <fieldset className="integration-section" disabled={busy || stale}>
      <legend>Display and result mapping</legend>
      <div className="integration-fields-pair">
        <label className="dashboard-field">Display<select value={options.display} onChange={event => update({ display: event.target.value as IntegrationWidgetOptions['display'] })}>
          <option value="stat">Statistic</option><option value="table">Table</option><option value="chart">Chart</option>
        </select></label>
        {options.display === 'stat' && <label className="dashboard-field">Aggregation<select value={options.aggregation}
          onChange={event => update({ aggregation: event.target.value as IntegrationWidgetOptions['aggregation'], valuePath: undefined })}>
          <option value="value">Provider field value</option><option value="count">Count returned rows</option>
          <option value="sum">Sum numeric sample</option><option value="average">Average numeric sample</option>
        </select></label>}
      </div>
      <button type="button" className="btn btn--secondary" onClick={() => void previewRead()}>{busy ? 'Reading…' : 'Test and preview'}</button>
      {!mapping && <p className="integration-muted">Run a read preview to choose fields from an actual response.</p>}
      {mapping && usesRows && <PathSelect label="Rows collection" value={options.rowsPath} paths={mapping.collections.map(item => ({
        path: item.path, label: `${fieldName(item.path, 'Root collection')} · ${item.returnedRows} returned`,
      }))} onChange={rowsPath => update({ rowsPath, columns: undefined, labelPath: undefined, valuePath: undefined })} />}
      {mapping && !usesRows && <PathSelect label="Provider value field" paths={fieldOptions(mapping.scalars)} value={options.valuePath}
        onChange={valuePath => update({ valuePath })} />}
      {collection && options.display === 'table' && <fieldset className="integration-columns"><legend>Table columns</legend>{fields.map(field => {
        const checked = options.columns?.some(path => pathKey(path) === pathKey(field.path)) ?? false;
        return <label key={pathKey(field.path)}><input type="checkbox" checked={checked} disabled={!checked && (options.columns?.length ?? 0) >= 6}
          onChange={event => update({ columns: event.target.checked ? [...(options.columns ?? []), field.path] : (options.columns ?? []).filter(path => pathKey(path) !== pathKey(field.path)) })} />
          {fieldName(field.path)}</label>;
      })}</fieldset>}
      {collection && options.display === 'chart' && <PathSelect label="Chart labels" paths={fieldOptions(fields)} value={options.labelPath}
        onChange={labelPath => update({ labelPath })} />}
      {collection && (options.display === 'chart' || options.display === 'stat' && ['sum', 'average'].includes(options.aggregation)) &&
        <PathSelect label="Numeric field" paths={fieldOptions(numericFields)} value={options.valuePath} onChange={valuePath => update({ valuePath })} />}
      {mapping && usesRows && !mapping.collections.length && <p className="integration-muted">This response contains no supported row collection. Try a provider field value or a different tool.</p>}
      {mapping && !usesRows && !mapping.scalars.length && <p className="integration-muted">This response contains no selectable scalar fields.</p>}
      {matchingPreview && <div className="integration-preview" aria-label="Last read preview">
        {mapped ? <IntegrationResultView options={options} data={matchingPreview.result} /> : <p className="integration-muted">Run another preview to see the new mapping.</p>}
        <p className="integration-muted">{integrationCoverage(matchingPreview.result) ?? 'A read completed.'} Fetched {new Date(matchingPreview.result.fetchedAt).toLocaleTimeString()}.</p>
      </div>}
    </fieldset>}
    {busy && <p role="status">Reading the connected app… <button type="button" className="btn btn--secondary" onClick={() => previewRequest.abort()}>Cancel read</button></p>}
    {previewError && <p role="alert" className="integration-error">{previewError}</p>}
  </div>;
}
