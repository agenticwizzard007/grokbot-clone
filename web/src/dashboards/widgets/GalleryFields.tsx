import { galleryBotLimit, type GalleryOptions } from '@shared/ui-config/gallery';
import { useStore } from '../../store';
import './gallery.css';

const ranges = { all: 'All time', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days' } as const;

export function GalleryFields({ options, change }: { options: GalleryOptions; change(options: GalleryOptions): void }) {
  const agents = useStore(state => state.bots).filter(bot => bot.kind !== 'room');
  const selected = options.botIds ?? (options.botId ? [options.botId] : []);
  function select(ids: string[]) {
    const next = { ...options };
    delete next.botId;
    delete next.botIds;
    if (ids.length) next.botIds = ids;
    change(next);
  }

  return <>
    <fieldset className="dashboard-gallery-fields dashboard-gallery-fields__agents">
      <legend>Agents</legend>
      {selected.length ? <button type="button" className="btn btn--secondary dashboard-gallery-fields__all" onClick={() => select([])}>Show all agents</button>
        : <p className="dashboard-caption">All agents are included.</p>}
      {agents.map(agent => {
        const active = selected.includes(agent.id);
        return <label key={agent.id}>
          <input type="checkbox" checked={active} disabled={!active && selected.length >= galleryBotLimit} onChange={() => select(active ? selected.filter(id => id !== agent.id) : [...selected, agent.id])} />
          <span>{agent.name}</span>
        </label>;
      })}
      {selected.length >= galleryBotLimit && <p className="dashboard-caption">You can select up to {galleryBotLimit} agents.</p>}
    </fieldset>
    <label className="dashboard-field">
      Strategy or keyword
      <input type="search" value={options.query ?? ''} placeholder="e.g. Product launch" maxLength={160} onChange={event => change({ ...options, query: event.target.value })} />
    </label>
    <label className="dashboard-field">
      Date range
      <select value={options.range ?? 'all'} onChange={event => change({ ...options, range: event.target.value as GalleryOptions['range'] })}>
        {Object.entries(ranges).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <div className="dashboard-gallery-fields__display">
      <label className="dashboard-field">Image fit
        <select value={options.fit ?? 'contain'} onChange={event => change({ ...options, fit: event.target.value as GalleryOptions['fit'] })}>
          <option value="contain">Show full image</option>
          <option value="cover">Fill thumbnail</option>
        </select>
      </label>
      <label className="dashboard-field">Columns
        <select value={options.columns ?? 3} onChange={event => change({ ...options, columns: Number(event.target.value) as GalleryOptions['columns'] })}>
          {[1, 2, 3, 4].map(count => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>
    </div>
  </>;
}
