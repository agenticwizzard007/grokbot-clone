import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpRight, ImageOff } from 'lucide-react';
import type { GalleryItem, GalleryOptions, GalleryPage, OutputGalleryRequest } from '@shared/ui-config/gallery';
import { appearanceRequest } from '../../components/config/appearance/api';
import { useStore } from '../../store';
import type { Widget } from '../model';
import './gallery.css';

const sources: Record<GalleryItem['source'], string> = {
  file: 'Saved file', report: 'Report', run: 'Run output', task: 'Task output',
  message: 'Message output', routine: 'Routine output', loop_step: 'Loop output',
};

function GalleryCard({ item }: { item: GalleryItem }) {
  const [broken, setBroken] = useState(false);
  const date = new Date(item.createdAt);
  return <figure className="dashboard-gallery-card">
    <a className="dashboard-gallery-card__image" href={item.imageUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open ${item.title}`}>
      {broken ? <span className="dashboard-gallery-card__missing"><ImageOff size={20} aria-hidden />Preview unavailable</span>
        : <img src={item.imageUrl} alt={item.title} loading="lazy" decoding="async" referrerPolicy="no-referrer"
          crossOrigin={item.external ? 'anonymous' : undefined} onError={() => setBroken(true)} />}
    </a>
    <figcaption className="dashboard-gallery-card__details">
      <strong>{item.title}</strong>
      <p>{item.botName} · <time dateTime={date.toISOString()}>{date.toLocaleDateString(undefined, { dateStyle: 'medium' })}</time></p>
      <p>
        {item.sourceHref ? <a href={item.sourceHref} aria-label={`Source for ${item.title}`}>{item.sourceTitle || sources[item.source]}</a> : item.sourceTitle || sources[item.source]}
        {item.context && item.context !== item.sourceTitle ? ` · ${item.context}` : ''}
      </p>
      <div className="dashboard-gallery-card__actions">
        <a href={item.imageUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open image ${item.title}`}><ArrowUpRight size={15} aria-hidden />Open</a>
        {item.downloadUrl && <a href={item.downloadUrl} download aria-label={`Download ${item.title}`}><ArrowDownToLine size={15} aria-hidden />Download</a>}
      </div>
    </figcaption>
  </figure>;
}

interface GalleryResultsProps {
  dashboardId?: string;
  filterKey: string;
  fit: NonNullable<GalleryOptions['fit']>;
  columns: NonNullable<GalleryOptions['columns']>;
  refreshSec: number;
}

type GalleryView = GalleryPage & { loadedMore?: boolean; reset?: boolean };

function GalleryResults({ dashboardId, filterKey, fit, columns, refreshSec }: GalleryResultsProps) {
  const [page, setPage] = useState<GalleryView>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{ message: string; after?: string }>();
  const active = useRef<AbortController>();
  const results = useRef<HTMLDivElement>(null);
  const [viewRevision, setViewRevision] = useState(0);
  const load = useCallback(async (after?: string) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const filters = JSON.parse(filterKey) as OutputGalleryRequest;
      const result = await appearanceRequest<GalleryPage>('/ui/gallery', 'POST', { ...filters, after }, undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (!after) {
        setViewRevision(current => current + 1);
        if (results.current) results.current.scrollTop = 0;
      }
      setPage(current => {
        if (!after || !current) return { ...result, reset: current?.loadedMore };
        const previous = new Set(current.items.map(item => item.id));
        return { items: [...current.items, ...result.items.filter(item => !previous.has(item.id))], next: result.next, loadedMore: true };
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (!after) setPage(undefined);
        setError({ message: err instanceof Error ? err.message : 'Could not load images.', after });
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }, [filterKey]);

  useEffect(() => {
    void load();
    return () => active.current?.abort();
  }, [load]);
  useEffect(() => {
    if (!dashboardId) return;
    const refresh = (event: Event) => {
      if ((event as CustomEvent<{ dashboardId?: string }>).detail?.dashboardId === dashboardId) void load();
    };
    window.addEventListener('dashboard-refresh', refresh);
    return () => window.removeEventListener('dashboard-refresh', refresh);
  }, [dashboardId, load]);
  useEffect(() => {
    if (refreshSec <= 0) return;
    const timer = window.setInterval(() => {
      if (!active.current && document.visibilityState === 'visible') void load();
    }, refreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [load, refreshSec]);

  const filters = JSON.parse(filterKey) as OutputGalleryRequest;
  const filtered = Boolean(filters.query?.trim() || filters.range && filters.range !== 'all');
  return <div className="dashboard-gallery" data-fit={fit} data-columns={columns} aria-busy={busy || undefined}>
    {page?.items.length ? <div ref={results} className="dashboard-gallery__results" role="region" aria-label="Gallery images" tabIndex={0}>
      <div className="dashboard-gallery__grid">{page.items.map(item => <GalleryCard key={`${viewRevision}:${item.id}`} item={item} />)}</div>
    </div> : null}
    {!page && busy && <div className="dashboard-skeleton" role="status" aria-label="Loading images"><i /><i /></div>}
    {error && <div className="dashboard-widget-error">
      <p role="status">{error.message}</p><button type="button" className="btn btn--secondary" onClick={() => void load(error.after)}>Retry</button>
    </div>}
    {page && !page.items.length && !page.next && !error && !busy && <p className="dashboard-gallery__empty" role="status">
      {filtered ? 'No saved images match these filters.' : 'No saved images from these agents yet.'}
    </p>}
    {page?.reset && <p className="dashboard-gallery__refresh" role="status">
      {page.next ? 'Gallery refreshed and returned to the first page.' : 'Gallery refreshed.'}
    </p>}
    {page?.next && !error && <div className="dashboard-gallery__footer">
      <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void load(page.next ?? undefined)}>
        {busy ? 'Loading images…' : page.items.length ? 'Load more' : 'Keep searching'}
      </button>
    </div>}
  </div>;
}

export function Gallery({ widget, dashboardId }: { widget: Widget; dashboardId?: string }) {
  const userId = useStore(state => state.user?.id);
  const { botId, botIds, query, range, fit = 'contain', columns = 3 } = widget.options as GalleryOptions;
  const filterKey = JSON.stringify({ botId, botIds, query, range });
  return <GalleryResults key={JSON.stringify([userId, dashboardId, filterKey])}
    dashboardId={dashboardId} filterKey={filterKey} fit={fit} columns={columns} refreshSec={widget.refreshSec ?? 60} />;
}
