import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserResult } from '../computers/types.js';
import { browserBlocker, browserObservation } from './browser-recovery.js';

type AccessStatus = 'cleared' | 'timeout' | 'unrecognized' | 'aborted' | 'user_done';
export interface AccessWaitResult { status: AccessStatus; page?: BrowserResult }
const accessBlocker = (page: BrowserResult) => ['login', 'verification', 'captcha'].includes(browserBlocker(page) ?? '');
const readable = (page: BrowserResult) => {
  const { snapshot, url, modal } = browserObservation(page);
  return !page.isError && !modal && /^https?:\/\//.test(url) && !!snapshot.trim()
    && !/\b(?:chrome-error|chromewebdata)\b/.test(url);
};

/** Read-only polling. An aborted/expired wait must not wait for an unresponsive browser RPC. */
async function readWithSignal(read: () => Promise<BrowserResult>, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([read(), cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

/** A missing/failed observation never counts as successful login. No model calls while waiting. */
export async function waitForBrowserAccess(options: {
  read: () => Promise<BrowserResult>;
  onWaiting: () => void;
  signal?: AbortSignal;
  timeoutMs: number;
  pollMs?: number;
  resumeWhen?: string;
  /** Aborted when the user taps "I'm done" on the takeover card: stop waiting and hand back a fresh page. */
  userDone?: AbortSignal;
}): Promise<AccessWaitResult> {
  const timeout = AbortSignal.timeout(Math.max(1, Math.floor(options.timeoutMs)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let page: BrowserResult | undefined;
  try {
    page = await readWithSignal(options.read, signal);
    const marker = options.resumeWhen?.trim();
    // An unfamiliar login needs an explicit observable completion condition.
    if (!accessBlocker(page) && (!marker || !readable(page) || browserObservation(page).snapshot.includes(marker))) return { status: 'unrecognized', page };
    signal.throwIfAborted();
    options.onWaiting();
    let clearReadings = 0;
    const done = options.userDone;
    const pause = done ? AbortSignal.any([signal, done]) : signal;
    while (!signal.aborted) {
      if (!done?.aborted) await delay(options.pollMs ?? 2_000, undefined, { signal: pause }).catch(error => { if (!done?.aborted || signal.aborted) throw error; });
      if (done?.aborted) {
        try { page = await readWithSignal(options.read, signal); }
        catch (error) { if (signal.aborted || (error as { fatal?: boolean })?.fatal) throw error; }
        return { status: 'user_done', page };
      }
      try { page = await readWithSignal(options.read, signal); }
      catch (error) {
        // A browser that is not running cannot be fixed by waiting for the user (browser-start.ts).
        if (signal.aborted || (error as { fatal?: boolean })?.fatal) throw error;
        clearReadings = 0;
        continue;
      }
      const snapshot = browserObservation(page).snapshot;
      const clear = readable(page) && !browserBlocker(page) && (!marker || snapshot.includes(marker));
      clearReadings = clear ? clearReadings + 1 : 0;
      if (clearReadings >= 2) return { status: 'cleared', page };
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return { status: options.signal?.aborted ? 'aborted' : 'timeout', page };
}
