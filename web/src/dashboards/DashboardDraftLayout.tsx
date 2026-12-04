import { useEffect, useId, useState, type CSSProperties } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Settings2 } from 'lucide-react';
import type { DashboardWidgetSuggestion } from '@shared/ui-config/dashboard-builder';
import type { IntegrationConnection } from '@shared/ui-config/integration-widget';
import { SOURCES } from '@shared/ui-config/registry-sources';
import { WIDGETS } from '@shared/ui-config/registry-widgets';
import { fieldName, integrationRequest } from './integration/client';
import { useDashboardDrag } from './useDashboardDrag';

type Props = {
  name: string;
  items: DashboardWidgetSuggestion[];
  agents: { id: string; name: string }[];
  disabled: boolean;
  move(from: string, to: string): void;
  edit(id: string): void;
};

function sourceDescription(item: DashboardWidgetSuggestion, agents: Props['agents'], connections: IntegrationConnection[]) {
  const { widget } = item;
  if (widget.type === 'note') return { from: 'Your note', show: 'Text you can edit' };
  if (widget.type === 'integration') {
    const connection = connections.find(connection => connection.id === widget.options.connectionId);
    const fields = Array.isArray(widget.options.valuePath) ? fieldName(widget.options.valuePath as string[]) : '';
    const columns = Array.isArray(widget.options.columns) ? (widget.options.columns as string[][]).map(path => fieldName(path)).join(', ') : '';
    const aggregation = ({ count: 'Count of returned records', sum: 'Sum of returned values', average: 'Average of returned values', value: 'Provider value' } as Record<string, string>)[String(widget.options.aggregation)];
    return {
      from: connection ? `${connection.toolkit} · ${connection.label}` : widget.options.connectionId ? 'Connected account · view in Edit' : 'Choose a connected account in Edit',
      show: widget.options.display === 'table' ? columns || 'Selected records' : [aggregation, fields].filter(Boolean).join(' · '),
    };
  }
  const params = widget.type === 'gallery' ? widget.options : widget.source?.params;
  const ids = Array.isArray(params?.botIds) ? params.botIds : typeof params?.botId === 'string' ? [params.botId] : [];
  const names = ids.map(id => agents.find(agent => agent.id === id)?.name ?? 'Selected agent');
  const sourceDefinition = SOURCES.find(source => source.id === widget.source?.id);
  const source = widget.type === 'gallery' ? 'Saved images' : sourceDefinition?.label;
  const agentScoped = widget.type === 'gallery' || sourceDefinition?.paramsSchema.safeParse({ ...params, botId: undefined, botIds: ['agent'] }).success;
  const range = ({ all: 'All time', today: 'Today', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', month: 'This month' } as Record<string, string>)[String(params?.range)];
  const selectedFields = widget.options.fields ?? widget.options.columns;
  const field = typeof widget.options.field === 'string' ? fieldName([widget.options.field])
    : Array.isArray(selectedFields) ? selectedFields.filter((value): value is string => typeof value === 'string').map(value => fieldName([value])).join(', ') : '';
  const filter = [field, params?.query, typeof params?.state === 'string' ? fieldName([params.state]) : '', range].filter(Boolean).join(' · ');
  return { from: [source || WIDGETS.find(type => type.id === widget.type)?.label || 'Widget', names.length ? names.join(', ') : source ? agentScoped ? 'All agents' : 'Account data' : ''].filter(Boolean).join(' · '), show: filter || (widget.type === 'gallery' ? 'All saved images' : 'Configured data and filters') };
}

/** The draft and the saved dashboard share the same ordering and drag behavior. */
export function DashboardDraftLayout({ name, items, agents, disabled, move, edit }: Props) {
  const hintId = useId();
  const [connections, setConnections] = useState<IntegrationConnection[]>([]);
  const [keyboardAnnouncement, announce] = useState('');
  const needsConnections = items.some(item => item.widget.type === 'integration');
  const drag = useDashboardDrag(disabled ? undefined : move);
  useEffect(() => {
    if (!needsConnections) return;
    const controller = new AbortController();
    void integrationRequest<{ connections: IntegrationConnection[] }>('connections', { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setConnections(result.connections); }).catch(() => {});
    return () => controller.abort();
  }, [needsConnections]);
  const shift = (index: number, offset: number) => {
    const target = items[index + offset];
    if (disabled || !target) return;
    move(items[index].id, target.id);
    announce(`${items[index].title} moved to position ${index + offset + 1} of ${items.length}.`);
  };
  return <section className="builder-draft-layout" aria-label="Dashboard layout preview">
    <div className="builder-draft-heading"><div><span className="builder-eyebrow">Layout preview</span><h2>{name || 'Your dashboard'}</h2></div><span>{items.length} cards</span></div>
    <p id={hintId}>Drag a handle to arrange cards. You can also use its arrow keys or the move buttons. Edit a card to change its data, filters, or size.</p>
    <span role="status" className="dashboard-sr-only">{drag.announcement} {keyboardAnnouncement}</span>
    <div className="builder-draft-grid" {...drag.handlers} onDragEnd={drag.clear} onKeyDown={event => { if (event.key === 'Escape') drag.clear(); }}>
      {items.map((item, index) => {
        const source = sourceDescription(item, agents, connections);
        return <article key={item.id} data-dashboard-slot={item.id} aria-label={item.title}
          className={`builder-draft-card${drag.dragging === item.id ? ' is-dragging' : ''}${drag.target === item.id && drag.dragging !== item.id ? ' is-drop-target' : ''}`}
          style={{ '--draft-span': item.widget.span, '--draft-rows': item.widget.rows } as CSSProperties}
          onDragOver={event => { if (!disabled && event.dataTransfer.types.includes('application/swarm-dashboard-draft')) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; drag.nativeOver(item.id); } }}
          onDrop={event => { event.preventDefault(); const from = event.dataTransfer.getData('application/swarm-dashboard-draft'); if (!disabled && items.some(item => item.id === from)) drag.nativeDrop(from, item.id); }}>
          <div className="builder-draft-card-heading"><button type="button" className="btn btn--text dashboard-drag" disabled={disabled} draggable={!disabled} aria-label={`Drag ${item.title}`} aria-describedby={hintId}
            onDragStart={event => { event.dataTransfer.setData('application/swarm-dashboard-draft', item.id); event.dataTransfer.effectAllowed = 'move'; drag.nativeStart(item.id); }}
            onKeyDown={event => { if (['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key)) { event.preventDefault(); shift(index, event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1); } }}><GripVertical size={18} aria-hidden /></button><strong>{item.title}</strong></div>
          <dl className="builder-draft-source"><div><dt>From</dt><dd>{source.from}</dd></div><div><dt>Show</dt><dd>{source.show}</dd></div></dl>
          <small>{item.widget.span} of 12 columns · {item.widget.rows} {item.widget.rows === 1 ? 'row' : 'rows'} high</small>
          <div className="builder-draft-actions"><button type="button" className="btn btn--text" disabled={disabled} aria-label={`Edit ${item.title}`} onClick={() => edit(item.id)}><Settings2 size={15} aria-hidden />Edit</button><button type="button" className="btn btn--text" disabled={disabled || index === 0} aria-label={`Earlier ${item.title}`} onClick={() => shift(index, -1)}><ArrowUp size={16} aria-hidden /></button><button type="button" className="btn btn--text" disabled={disabled || index === items.length - 1} aria-label={`Later ${item.title}`} onClick={() => shift(index, 1)}><ArrowDown size={16} aria-hidden /></button></div>
        </article>;
      })}
    </div>
    {!items.length && <p role="status">Choose at least one widget below to create your dashboard.</p>}
    <p className="builder-preview-caption">Live data loads after creation. You can keep changing the layout and sources using Edit layout or your dashboard agent.</p>
  </section>;
}
