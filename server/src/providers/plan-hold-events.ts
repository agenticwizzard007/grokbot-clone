import type { CliProvider } from '../cli/store.js';

type HoldCleared = (userId: string, provider: CliProvider) => void;
const listeners = new Set<HoldCleared>();

/** Register cache invalidation without importing catalog consumers into hold initialization. */
export function onHoldCleared(listener: HoldCleared) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyHoldCleared(userId: string, provider: CliProvider) {
  for (const listener of listeners) listener(userId, provider);
}
