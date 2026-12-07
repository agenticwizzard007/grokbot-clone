import { redactValue } from '@shared/activity/redact';
import { create } from 'zustand';
import type { ActivityEvent, RunHeartbeat } from '@shared/activity/types';

/**
 * Live tool activity on the client. Snapshots arrive over the app's single SSE
 * stream (`activity` events) and are merged by call key, keeping the largest
 * id, so a replayed or repeated snapshot never duplicates or rolls back a call.
 * After a reconnect, missed snapshots are replayed from the server by cursor.
 */
interface ActivityState {
  byKey: Record<string, ActivityEvent>;
  /** Largest snapshot id seen; the replay cursor. */
  cursor: number;
  bots: Record<string, 'loading' | 'loaded' | 'error'>;
  /** Latest watchdog heartbeat per Bot (not durable; one arrives every few seconds while a run works). */
  heartbeats: Record<string, RunHeartbeat & { receivedAt: number }>;
  receive: (events: ActivityEvent[]) => void;
}

export const useActivity = create<ActivityState>((set) => ({
  byKey: {},
  cursor: 0,
  bots: {},
  heartbeats: {},
  receive(events) {
    if (!events.length) return;
    set(state => {
      let byKey = state.byKey, cursor = state.cursor, changed = false;
      for (const event of events) {
        cursor = Math.max(cursor, event.id);
        const known = byKey[event.key];
        if (known && known.id >= event.id) continue;
        if (!changed) { byKey = { ...byKey }; changed = true; }
        byKey[event.key] = redactValue(event) as ActivityEvent;
      }
      return changed || cursor !== state.cursor ? { byKey, cursor } : {};
    });
  },
}));

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, { credentials: 'include', signal });
  if (!response.ok) throw new Error(response.status === 404 ? 'Activity unavailable' : 'Could not load activity');
  return response.json() as Promise<T>;
}

let replaying: Promise<void> | null = null;

/** Replays every snapshot after the cursor. Safe to call repeatedly; merges are idempotent. */
export function replayActivity(): Promise<void> {
  replaying ??= (async () => {
    try {
      for (let page = 0; page < 20; page++) {
        const { cursor } = useActivity.getState();
        const result = await getJson<{ events: ActivityEvent[]; cursor: number; hasMore: boolean }>(`/activity?after=${cursor}`);
        useActivity.getState().receive(result.events);
        useActivity.setState(state => ({ cursor: Math.max(state.cursor, result.cursor) }));
        if (!result.hasMore) break;
      }
    } catch { /* The next reconnect or history load retries. */ }
    finally { replaying = null; }
  })();
  return replaying;
}

/** Loads a Bot's recent calls (history after reload, Activity tab). */
export async function loadBotActivity(botId: string, force = false): Promise<void> {
  const status = useActivity.getState().bots[botId];
  if (!force && (status === 'loading' || status === 'loaded')) return;
  useActivity.setState(state => ({ bots: { ...state.bots, [botId]: 'loading' } }));
  try {
    const { events, latest } = await getJson<{ events: ActivityEvent[]; latest: number }>(`/bots/${encodeURIComponent(botId)}/activity?limit=200`);
    const state = useActivity.getState();
    state.receive(events);
    // The first load also sets the cursor, so a reconnect replays only what is new.
    if (state.cursor === 0) useActivity.setState({ cursor: latest });
    useActivity.setState(current => ({ bots: { ...current.bots, [botId]: 'loaded' } }));
  } catch {
    useActivity.setState(current => ({ bots: { ...current.bots, [botId]: 'error' } }));
  }
}

/** Called by the SSE client for each `activity` event. */
export function receiveActivityEvent(event: ActivityEvent) {
  useActivity.getState().receive([event]);
}

/** Called by the SSE client for each watchdog `heartbeat` event. */
export function receiveHeartbeat(heartbeat: RunHeartbeat) {
  useActivity.setState(state => ({ heartbeats: { ...state.heartbeats, [heartbeat.botId]: { ...heartbeat, receivedAt: Date.now() } } }));
}

/** Reconnects replay missed snapshots. The SSE client announces them as `swarm:event` reconnect. */
if (typeof window !== 'undefined') {
  window.addEventListener('swarm:event', (event: Event) => {
    if ((event as CustomEvent).detail?.type === 'reconnect' && useActivity.getState().cursor > 0) void replayActivity();
  });
}

export const activityKey = (botId: string, generation: number, seq: number) => `${botId}:${generation}:${seq}`;

/** A Bot's calls, newest first. */
export function botEvents(byKey: Record<string, ActivityEvent>, botId: string): ActivityEvent[] {
  return Object.values(byKey).filter(event => event.botId === botId && event.audience !== 'internal')
    .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq);
}
