import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { FlowModel } from '@shared/flow/model-types';
import { useStore } from '../store';
import { useVersion } from '../configStore';
import { announcedFlowVersion, flowApi } from './api';
import { flowEventBot } from './events';

// One shared event subscription for all mounted flow surfaces; closed when none are mounted.
const listeners = new Set<(botId: string) => void>();
let source: EventSource | undefined;
function subscribe(listener: (botId: string) => void) {
  listeners.add(listener);
  if (!source) {
    source = new EventSource('/api/events', { withCredentials: true });
    source.onmessage = message => { try {
      const botId = flowEventBot(JSON.parse(message.data));
      if (botId) for (const fn of listeners) fn(botId);
    } catch { /* The server may close an incomplete event. */ } };
  }
  return () => { listeners.delete(listener); if (!listeners.size) { source?.close(); source = undefined; } };
}

interface FlowState { model?: FlowModel; error?: string; disabled?: boolean; loaded: boolean }
/** One entry per account and bot, shared by every mounted component (tab, compact view, connections). */
interface Entry { key: string; account: string; botId: string; state: FlowState; subscribers: Set<() => void>; timer?: ReturnType<typeof setTimeout>;
  version: number; inflight: boolean; need: number; demands: number; fetchedAt: number; stop?: () => void }
const entries = new Map<string, Entry>();
const EMPTY: FlowState = { loaded: false };
/** Focus and polling skip the fetch when the model is this fresh. Mounts and change events always count. */
const FRESH_MS = 5000;

function load(entry: Entry) {
  // This request answers every demand made before it; only later ones can require another.
  entry.inflight = true; entry.need = 0; clearTimeout(entry.timer);
  const demands = entry.demands;
  const publish = (state: FlowState) => { if (useStore.getState().user?.id !== entry.account) return; entry.state = state; entry.subscribers.forEach(fn => fn()); };
  flowApi.get(entry.botId).then(model => publish({ model, loaded: true }))
    .catch(error => publish({ model: entry.state.model, error: error.message, disabled: error.code === 'disabled', loaded: true }))
    .finally(() => {
      entry.inflight = false; entry.fetchedAt = Date.now();
      // A change announced while this request was in flight may be newer than its answer.
      if (entry.demands !== demands && entry.need > (entry.state.model?.version ?? -1) && entry.stop) load(entry);
      else entry.need = 0;
    });
}
/** Ask for a model at least this new. Without a version, any change counts. One request serves every caller. */
function demand(entry: Entry, version = Infinity) {
  entry.need = Math.max(entry.need, version); entry.demands++;
  if (entry.inflight) return;
  if (entry.state.model && entry.state.model.version >= entry.need) { entry.need = 0; return; }
  load(entry);
}
const refreshIfStale = (entry: Entry) => { if (!entry.state.loaded || Date.now() - entry.fetchedAt >= FRESH_MS) demand(entry); };
/** Events arrive in bursts while a bot runs; one trailing fetch covers the burst. */
const schedule = (entry: Entry) => { clearTimeout(entry.timer); entry.timer = setTimeout(() => demand(entry), 300); };

function start(entry: Entry) {
  const stopEvents = subscribe(botId => { if (botId === entry.botId) schedule(entry); });
  const poll = setInterval(() => { if (document.visibilityState === 'visible') refreshIfStale(entry); }, 30000);
  const focus = () => { if (document.visibilityState === 'visible') refreshIfStale(entry); };
  window.addEventListener('focus', focus); document.addEventListener('visibilitychange', focus);
  entry.stop = () => { stopEvents(); clearInterval(poll); clearTimeout(entry.timer); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', focus); };
  // Show the cached model at once and revalidate. Components that mount together share one request.
  if (!entry.inflight) demand(entry);
}
function entryFor(account: string, botId: string, version: number) {
  const key = `${account}:${botId}`;
  let entry = entries.get(key);
  if (!entry) { entry = { key, account, botId, state: EMPTY, subscribers: new Set(), version, inflight: false, need: 0, demands: 0, fetchedAt: 0 }; entries.set(key, entry); }
  return entry;
}
function attach(entry: Entry, fn: () => void) {
  entry.subscribers.add(fn);
  if (entry.subscribers.size === 1) start(entry);
  return () => {
    entry.subscribers.delete(fn);
    // Entries stay cached per account and bot, so a remount (or React's double effect) reuses the same fetch.
    if (!entry.subscribers.size) { entry.stop?.(); entry.stop = undefined; }
  };
}

export function useFlow(botId: string) {
  const account = useStore(s => s.user?.id) ?? '', version = useVersion(`flow:${botId}`);
  const entry = account ? entryFor(account, botId, version) : undefined;
  const state = useSyncExternalStore(
    useCallback(fn => entry ? attach(entry, fn) : () => {}, [entry]),
    () => entry?.state ?? EMPTY,
  );
  // A flow event or local invalidation (notifyFlow) is handled once for all mounted components.
  useEffect(() => { if (entry && version > entry.version) { entry.version = version; demand(entry, announcedFlowVersion(botId)); } }, [entry, version, botId]);
  const reload = useCallback(() => { if (entry) demand(entry); }, [entry]);
  return { model: state.model, error: state.error, disabled: state.disabled, loading: !state.loaded, reload };
}
