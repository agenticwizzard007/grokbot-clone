/**
 * MF-011: the server pings every 10 s. If nothing (not even a ping) arrives for 25 s (two missed
 * pings) the stream is stuck behind a proxy or a dropped subscriber; force a reconnect and resync.
 * A server that died behind a proxy can leave the stream open but silent, so after 12 s of silence
 * (one missed ping) the client probes the server and reconnects at once if it does not answer.
 */
export const SSE_STALE_MS = 25_000;
export const SSE_SUSPECT_MS = 12_000;
export const ROWS_FALLBACK_MS = 10_000;

export interface WatchdogClock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}
const realClock: WatchdogClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

export function createSseWatchdog(onStale: () => void, opts: { staleMs?: number; suspectMs?: number; onSuspect?: () => void; checkMs?: number; clock?: WatchdogClock } = {}) {
  const staleMs = opts.staleMs ?? SSE_STALE_MS;
  const suspectMs = opts.suspectMs ?? SSE_SUSPECT_MS;
  const clock = opts.clock ?? realClock;
  let last = clock.now();
  let suspected = false;
  let handle: unknown;
  const check = () => {
    const silent = clock.now() - last;
    if (silent >= staleMs) {
      last = clock.now(); suspected = false; // one reconnect per stale window
      onStale();
    } else if (silent >= suspectMs && !suspected) {
      suspected = true; // one probe per silence
      opts.onSuspect?.();
    }
  };
  return {
    /** Call on open and on every message, including pings. */
    beat() { last = clock.now(); suspected = false; },
    start() { if (handle === undefined) { last = clock.now(); suspected = false; handle = clock.setInterval(check, opts.checkMs ?? 2_500); } },
    stop() { if (handle !== undefined) { clock.clearInterval(handle); handle = undefined; } },
    check,
  };
}

/** Last time a `rows` event arrived per Bot, so a send can fall back to one reload if the stream is silent. */
const lastRowsAt = new Map<string, number>();
export function noteRowsEvent(botId: string, at = Date.now()) { lastRowsAt.set(botId, at); }
export function rowsSince(botId: string, since: number) { return (lastRowsAt.get(botId) ?? -Infinity) >= since; }

/** After a send: if no `rows` event for that Bot arrives within 10 s, reload its rows once. */
export function expectRowsAfterSend(botId: string, reload: () => void, opts: { since?: number; timeoutMs?: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown } = {}) {
  const now = opts.now ?? Date.now;
  const sentAt = opts.since ?? now();
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  return setTimer(() => { if (!rowsSince(botId, sentAt)) reload(); }, opts.timeoutMs ?? ROWS_FALLBACK_MS);
}
