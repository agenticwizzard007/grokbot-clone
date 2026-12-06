// S18 steer composer (MPR-13.5, PAR-52; flags turn_steer and enter_steers): key mapping, bubble tags
// and the client side record of queued messages. With both flags off nothing here changes the composer.
import { useSyncExternalStore } from 'react';
import type { LiveState, Row } from '@shared/types';
import { useStore } from '../store';
import { FLAGS_OFF, useSteer, type SteerState, type SteerStatus } from './steerFlags';
import { STEER_TAGS } from './steerKeys';

export { enterIntent, requestMode, type SendIntent } from './steerKeys';

/** Notes steer statuses as live states arrive, so a tag keeps its last status after a newer turn is steered. */
function mergeStatuses(live: Record<string, LiveState>) {
  const statuses = useSteer.getState().statuses;
  let next: SteerState['statuses'] | undefined;
  for (const state of Object.values(live)) {
    for (const steer of state.steers ?? []) {
      const known = statuses[steer.id];
      const note = steer.note ?? known?.note;
      if (known?.status === steer.status && known.note === note) continue;
      next ??= { ...statuses };
      next[steer.id] = note ? { status: steer.status, note } : { status: steer.status };
    }
  }
  if (next) useSteer.setState({ statuses: next });
}
mergeStatuses(useStore.getState().live);
useStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id) useSteer.setState({ flags: FLAGS_OFF, statuses: {}, queued: {} });
  else if (state.live !== previous.live) mergeStatuses(state.live);
});

export function noteSteer(id: string, status: SteerStatus) {
  if (!useSteer.getState().statuses[id]) useSteer.setState(s => ({ statuses: { ...s.statuses, [id]: { status } } }));
}
export function noteQueued(botId: string, seq: number, startedAt: number | null) {
  useSteer.setState(s => ({ queued: { ...s.queued, [`${botId}:${seq}`]: startedAt } }));
}
/** Stop cancels every queued message of the Bot. */
export function clearQueued(botId: string) {
  const queued = useSteer.getState().queued;
  const keep = Object.fromEntries(Object.entries(queued).filter(([key]) => !key.startsWith(`${botId}:`)));
  if (Object.keys(keep).length !== Object.keys(queued).length) useSteer.setState({ queued: keep });
}

/** The steer behind one of the person's messages, with its tag text, or null. */
export function useSteerTagOf(row: Row): { text: string; title?: string } | null | 'queued' {
  const steerId = row.body.type === 'message' ? row.body.steerId : undefined;
  const steer = useSteer(s => (steerId ? s.statuses[steerId] : undefined));
  const queued = useSteer(s => s.queued[`${row.botId}:${row.seq}`] !== undefined);
  const status = (row.body.type === 'message' ? row.body.steerStatus : undefined) ?? steer?.status;
  if (status) {
    const text = STEER_TAGS[status];
    return text ? { text, ...(steer?.note ? { title: steer.note } : {}) } : null;
  }
  return queued ? 'queued' : null;
}

/** True while a message queued behind a turn still waits for that turn to end. */
export function useStillQueued(row: Row): boolean {
  const queuedAt = useSteer(s => s.queued[`${row.botId}:${row.seq}`]);
  return useStore(s => {
    const live = s.live[row.botId];
    return queuedAt !== undefined && !!live?.isRunning && (live.startedAt ?? null) === queuedAt;
  });
}

export const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const coarseQuery = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(pointer: coarse)') : null);
function subscribeCoarse(listener: () => void) {
  const query = coarseQuery();
  query?.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
}
/** True when the primary pointer is touch. */
export const useCoarsePointer = () => useSyncExternalStore(subscribeCoarse, () => !!coarseQuery()?.matches, () => false);
