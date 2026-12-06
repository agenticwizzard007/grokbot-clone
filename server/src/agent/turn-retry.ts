/**
 * In-turn retry of safe model failures (PRD PAR-01..04, flag turn_retry).
 *
 * The loop is the one retry owner (the SDK keeps maxRetries: 0). A model call is retried only when it
 * failed with a transient cause, no reply text from that call reached the person, and no tool call came
 * back from it (or ran during it): a tool call is never replayed. An empty reply is retried once at once.
 *
 * G1 (P05, P18, flag turn_retry on): a rate limit whose reset is known and short (under 15 s, read from
 * Retry-After) is retried like a transient, after at least that wait. A stream cut after reply text started
 * is retried too when that call ran no tool and left no saved message row: the live preview was already
 * withdrawn when the call failed, so the retry's reply replaces it and nothing is shown twice. A call that
 * saved its partial text as a row (setup chat) still ends as B4.4.
 *
 * Modes: off = no decision at all (main behavior); log = record what would have been retried, act as
 * today; on = retry and record each retry and each give up.
 */
import { db } from '../db.js';
import { classifyFailure } from '../lib/failure-cause.js';
import { flagMode, observe } from '../lib/flags.js';

export const RETRY_DELAYS_MS = [1000, 3000, 8000] as const;
export const retryingDetail = (n: number) => `The model service hiccupped. Trying again (${n} of ${RETRY_DELAYS_MS.length}).`;
/** A rate limit that resets within this is waited out in the turn; a longer one ends the turn with its reset named. */
export const SHORT_RATE_LIMIT_MS = 15_000;
export const rateLimitedDetail = (n: number, seconds: number) =>
  `The model service asked to slow down. Trying again in ${seconds} s (${n} of ${RETRY_DELAYS_MS.length}).`;
/** B4.2 */
export const TRANSIENT_GAVE_UP = "The model service didn't answer after 3 tries. Nothing was changed by this step. Try again in a minute.";
/** B4.3 */
export const EMPTY_TWICE = 'The model ended without a reply twice. Try again, or switch this bot to another model.';

/** A turn that ended under this slice's rules. Its message is the final user-facing notice text. */
export class TurnRetryEnd extends Error {
  constructor(message: string, readonly kind: 'transient' | 'empty' | 'overflow', readonly original?: unknown) {
    super(message, original === undefined ? undefined : { cause: original });
    this.name = 'TurnRetryEnd';
  }
}

/** What one model call left behind, seen from outside the call. */
export interface AttemptFacts {
  /** Reply text from this call reached (or started to reach) the person. */
  streamedText: boolean;
  /** A function_call item came back from this call, or a native tool ran during it. */
  toolCall: boolean;
}

export interface RetryScope {
  userId: string;
  botId: string;
  jobId?: string | null;
  provider?: string;
  billing?: 'plan' | 'api';
  signal: AbortSignal;
  /** Sets the live activity line during a wait. */
  onWait: (detail: string) => void;
  /**
   * Context overflow recovery (S19, flag overflow_recovery), asked first on every failed call. Resolves
   * true to run the call once more; false keeps the rules below. It has its own flag and its own limit.
   */
  recover?: (error: unknown, facts: AttemptFacts) => Promise<boolean>;
}

/** Waits ms, or rejects with the signal's reason the moment it aborts. */
export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = () => { signal.removeEventListener('abort', stop); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
  });
}

const record = (scope: RetryScope, kind: 'transient' | 'empty' | 'rate_limit' | 'stream_cut', decision: 'would_retry' | 'retried' | 'gave_up', detail: Record<string, unknown>) =>
  observe({ flag: 'turn_retry', kind, decision, userId: scope.userId, botId: scope.botId, jobId: scope.jobId ?? null, detail });

/**
 * Runs one model call with the turn_retry rules. `attempt` makes one call and reports what it left
 * behind; `isEmpty` says whether a returned result is an empty reply. Errors other than the ones this
 * slice handles are rethrown unchanged.
 */
export type Attempt<T> = { ok: true; result: T; facts: AttemptFacts } | { ok: false; error: unknown; facts: AttemptFacts };
export async function withTurnRetry<T>(scope: RetryScope, attempt: () => Promise<Attempt<T>>, isEmpty: (result: T) => boolean): Promise<T> {
  const mode = flagMode('turn_retry', scope.userId);
  let retries = 0, emptyRetried = false;
  while (true) {
    const mark = mode === 'on' ? nextRowSeq(scope.botId) : null;
    const outcome = await attempt();
    const { facts } = outcome;
    if (outcome.ok) {
      const value = outcome.result;
      if (mode === 'off' || facts.toolCall || !isEmpty(value)) return value;
      if (emptyRetried) {
        record(scope, 'empty', 'gave_up', { attempts: 2 });
        throw new TurnRetryEnd(EMPTY_TWICE, 'empty');
      }
      if (mode === 'log') { record(scope, 'empty', 'would_retry', { attempt: 1 }); return value; }
      emptyRetried = true;
      record(scope, 'empty', 'retried', { attempt: 1 });
      continue;
    }
    const { error } = outcome;
    if (scope.recover && !scope.signal.aborted && await scope.recover(error, facts)) continue;
    if (mode === 'off' || scope.signal.aborted) throw error;
    let failure: ReturnType<typeof classifyFailure>;
    try { failure = classifyFailure(error, { streamedText: facts.streamedText, toolDispatched: facts.toolCall, provider: scope.provider, billing: scope.billing }); }
    catch { throw error; }
    const { cause } = failure;
    // G1 (P05): a rate limit with a short known reset waits it out like a transient. An unknown or long reset is not retried.
    const rateWaitMs = cause === 'rate_limit' && failure.resetsAt !== undefined ? Math.max(0, failure.resetsAt - Date.now()) : undefined;
    const shortRate = rateWaitMs !== undefined && rateWaitMs < SHORT_RATE_LIMIT_MS;
    if ((cause !== 'transient' && !shortRate) || facts.toolCall) throw error;
    const kind = shortRate ? 'rate_limit' : 'transient';
    if (facts.streamedText) {
      // G1 (P18): a cut after text started is retried when no message row of this call was saved. Otherwise B4.4.
      if (mode !== 'on') throw error;
      if (mark === null || savedReplySince(scope.botId, mark)) throw new TurnRetryEnd(TRANSIENT_GAVE_UP, 'transient', error);
    }
    if (mode === 'log') { record(scope, kind, 'would_retry', { attempt: retries + 1, ...(shortRate ? { waitMs: rateWaitMs } : {}) }); throw error; }
    const recorded = facts.streamedText ? 'stream_cut' : kind;
    if (retries >= RETRY_DELAYS_MS.length) {
      record(scope, recorded, 'gave_up', { attempts: retries + 1 });
      throw new TurnRetryEnd(TRANSIENT_GAVE_UP, 'transient', error);
    }
    retries++;
    record(scope, recorded, 'retried', { attempt: retries, ...(shortRate ? { waitMs: rateWaitMs } : {}) });
    const delay = Math.max(RETRY_DELAYS_MS[retries - 1], shortRate ? rateWaitMs! : 0);
    scope.onWait(shortRate ? rateLimitedDetail(retries, Math.ceil(delay / 1000)) : retryingDetail(retries));
    await abortableWait(delay, scope.signal);
  }
}

/** The seq the Bot's next row gets, read before a call. */
function nextRowSeq(botId: string): number | null {
  try { return (db.prepare('SELECT next_seq FROM bots WHERE id=?').get(botId) as { next_seq: number } | undefined)?.next_seq ?? null; }
  catch { return null; }
}
/** An assistant message row was saved from mark on: that call's partial text is in the chat, so it is never retried. */
function savedReplySince(botId: string, mark: number): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM rows WHERE bot_id=? AND generation=(SELECT generation FROM bots WHERE id=?) AND seq>=? AND kind='message' AND json_extract(body,'$.role')='assistant' LIMIT 1").get(botId, botId, mark);
  } catch { return true; }
}
