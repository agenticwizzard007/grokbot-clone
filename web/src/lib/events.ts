import type { ServerEvent } from '@shared/types';
import { useStore } from '../store';
import { handleUiEvent, refreshUiConfig } from '../customization/store.js';
import { parseScreen } from './navigation';
import { routeBot } from './userRoutes';
import { createSseWatchdog } from './sseWatchdog';
import { revalidateSession, sessionExpired } from './session';
import { receiveActivityEvent, receiveHeartbeat } from '../activity/store';

/** Same ceiling as the live screen viewer (viewerReconnect.ts). */
export const EVENTS_RETRY_MAX_MS = 10_000;

/** Whether the server answers at all. A restart refuses connections or answers 502 to 504. */
async function serverAnswers(): Promise<boolean> {
  try {
    const response = await fetch('/api/health', { cache: 'no-store', credentials: 'include', signal: AbortSignal.timeout(4000) });
    return response.ok;
  } catch { return false; }
}

/**
 * One EventSource for the whole app. Check the session before retrying a failed stream,
 * then reconnect with backoff and resync on reconnect.
 *
 * A restarted server does not always end the stream: behind a proxy it can stay open and silent.
 * One missed ping, a failed API request, or the window regaining focus checks the server; if it
 * does not answer, the stream is treated as lost at once instead of after the stale timeout.
 * While waiting to retry (at most 10 s), focus or a failed request reconnects at once if the server
 * answers. There is no periodic probe: in the platform role the gateway answers health while the
 * runtime restarts, so probing alone would defeat the backoff.
 */
export function startEvents(): () => void {
  let es: EventSource | null = null;
  let stopped = false;
  let retry = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let needsResync = false;
  let dropping: EventSource | null = null;
  let probing = false, lastProbe = -Infinity;
  let resyncEpoch = 0;
  const rowRetries = new Set<ReturnType<typeof setTimeout>>();
  const cancelRowRetries = () => {
    resyncEpoch++;
    for (const timer of rowRetries) clearTimeout(timer);
    rowRetries.clear();
  };

  const resync = () => {
    cancelRowRetries();
    const st = useStore.getState();
    const epoch = resyncEpoch, accountId = st.user?.id;
    // A deploy can accept SSE before the snapshot/revision reads succeed. Retry only those
    // reads, with bounded backoff, without tearing down a healthy stream or advancing its cursor.
    const syncRows = async (id: string, delay = 1000) => {
      const current = () => !stopped && !sessionExpired() && epoch === resyncEpoch
        && accountId === useStore.getState().user?.id && useStore.getState().bots.some(bot => bot.id === id);
      if (!current()) return;
      try { await useStore.getState().loadRows(id, { resync: true, throwOnError: true }); }
      catch {
        if (!current()) return;
        const timer = setTimeout(() => { rowRetries.delete(timer); void syncRows(id, Math.min(delay * 2, EVENTS_RETRY_MAX_MS)); }, delay);
        rowRetries.add(timer);
      }
    };
    window.dispatchEvent(new CustomEvent('swarm:event', { detail: { type: 'reconnect' } }));
    void refreshUiConfig();
    // The run state comes back with the roster. A preview from a run that ended during the gap
    // has no closing event left to clear it.
    st.loadBots({ silent: true }).then(() => {
      const { drafts, live } = useStore.getState();
      const kept = Object.fromEntries(Object.entries(drafts).filter(([id, draft]) => live[id]?.isRunning && (!draft.runId || !live[id].runId || draft.runId === live[id].runId)));
      if (Object.keys(kept).length !== Object.keys(drafts).length) useStore.setState({ drafts: kept });
    }).catch(() => {});
    st.loadComputer().catch(() => {});
    const cached = new Set([...Object.keys(st.transcripts), ...Object.keys(st.routines)]);
    if (st.selectedBotId) cached.add(st.selectedBotId);
    for (const id of cached) {
      void syncRows(id);
      st.loadRoutines(id).catch(() => {});
    }
    // Refresh subscribers to invalidations that may have arrived during the gap.
    st.handleEvent({ type: 'connections' });
    st.handleEvent({ type: 'messaging' });
    st.handleEvent({ type: 'synopses' });
    st.handleEvent({ type: 'native', cursor: 0 });
    for (const bot of st.bots) {
      for (const type of ['tasks', 'memories', 'setup'] as const) st.handleEvent({ type, botId: bot.id });
    }
  };

  const open = () => {
    if (stopped || sessionExpired()) return;
    const source = new EventSource('/api/events', { withCredentials: true });
    let openedAt = Date.now();
    es = source;
    source.onopen = () => {
      if (stopped || sessionExpired() || es !== source) return;
      watchdog.beat();
      openedAt = Date.now();
      useStore.getState().set({ sseConnected: true });
      if (needsResync) resync();
      needsResync = true;
    };
    source.onmessage = (m) => {
      if (stopped || sessionExpired() || es !== source) return;
      watchdog.beat();
      try {
        const event = JSON.parse(m.data) as ServerEvent;
        // A proxy can accept headers/hello, then immediately reset the stream.
        // Keep backoff until a heartbeat interval of actual delivery has survived.
        if (Date.now() - openedAt >= 10_000) retry = 1000;
        if (event.type === 'ui_config' || event.type === 'ui_preview') {
          const state = useStore.getState(), screen = parseScreen(window.location.hash);
          void handleUiEvent(event, screen?.kind === 'chat' ? routeBot(screen.bot, state.bots)?.id ?? null : null);
        }
        if (event.type === 'handoff' || event.type === 'output' || event.type === 'loop' || event.type === 'flow') {
          window.dispatchEvent(new CustomEvent('swarm:event', { detail: event }));
        }
        // Live tool activity has its own store, merged by snapshot id (see activity/store.ts).
        if (event.type === 'activity') { receiveActivityEvent(event.event); return; }
        if (event.type === 'heartbeat') { receiveHeartbeat(event.heartbeat); return; }
        useStore.getState().handleEvent(event);
      } catch (e) { console.warn('bad event', e); }
    };
    source.onerror = () => drop(source);
  };
  /** The stream is gone: close it, then retry with backoff once the session is confirmed. */
  async function drop(source: EventSource) {
    if (stopped || sessionExpired() || es !== source || dropping === source) return;
    dropping = source;
    cancelRowRetries();
    needsResync = true;
    useStore.getState().set({ sseConnected: false });
    source.close();
    if (!await revalidateSession()) { stop(); return; }
    if (stopped || es !== source) return;
    es = null;
    clearTimeout(timer);
    timer = setTimeout(open, retry);
    retry = Math.min(retry * 2, EVENTS_RETRY_MAX_MS);
  }
  /** Ask the server whether it is there: drop a stream it no longer serves, or end a wait early. */
  async function check() {
    if (stopped || sessionExpired() || probing || Date.now() - lastProbe < 3000) return;
    probing = true; lastProbe = Date.now();
    const source = es;
    const up = await serverAnswers().finally(() => { probing = false; });
    if (stopped || sessionExpired()) return;
    if (source && es === source) { if (!up) void drop(source); return; }
    if (!es && up && document.visibilityState !== 'hidden') { clearTimeout(timer); open(); }
  }
  /** The user is back or the network changed: reconnect now and resync on open. */
  const resume = () => {
    if (stopped || sessionExpired() || document.visibilityState === 'hidden') return;
    clearTimeout(timer);
    cancelRowRetries();
    es?.close(); es = null;
    needsResync = true;
    open();
  };
  const focus = () => { if (!useStore.getState().sseConnected) void check(); };
  const unreachable = () => { void check(); };
  // No event (pings included) for 25 s: the stream is stuck, so reconnect and resync even if hidden.
  const watchdog = createSseWatchdog(() => {
    if (stopped || sessionExpired()) return;
    needsResync = true;
    clearTimeout(timer);
    cancelRowRetries();
    es?.close(); es = null;
    useStore.getState().set({ sseConnected: false });
    open(); // onopen resyncs rows, Bots and the computer
  }, { onSuspect: () => { void check(); } });
  watchdog.start();
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('focus', focus);
  window.addEventListener('swarm:unreachable', unreachable);
  window.addEventListener('swarm:resume', resume);
  open();
  function stop() {
    stopped = true; clearTimeout(timer); es?.close(); watchdog.stop();
    cancelRowRetries();
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('focus', focus);
    window.removeEventListener('swarm:unreachable', unreachable);
    window.removeEventListener('swarm:resume', resume);
  }
  return stop;
}
