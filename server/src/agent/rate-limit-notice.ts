/**
 * The notice for a request rate limit that does not clear soon (G1, P19, flag plan_limit_hold).
 *
 * A provider that answers HTTP 429 with a long Retry-After (classifyFailure reads it into resetsAt) used to end
 * the turn with "Something went wrong: 429 ...", which does not say when to try again. With plan_limit_hold on,
 * the turn's error notice names the reset in the account zone, in the same forms as the plan limit notice
 * (resetWhen, B5.1): "Try again at 9:30 AM", "Try again tomorrow 9:00 AM".
 *
 * This is for an API request rate limit only. It opens no plan_limit_holds row, saves no wait and starts no timer:
 * a Claude or Codex plan limit keeps its own hold and notice. A short reset (under SHORT_RATE_LIMIT_MS) is a blip
 * turn_retry waits out, so it keeps today's copy. Off: nothing here acts. Log: records what it would have said.
 */
import { flagMode, observe } from '../lib/flags.js';
import type { FailureClass } from '../lib/failure-cause.js';
import { accountTimeZone, resetWhen } from './limit-notice.js';
import { SHORT_RATE_LIMIT_MS } from './turn-retry.js';

/** "The model service is limiting requests right now. Try again at 9:30 AM." */
export function rateLimitText(resetsAt: number, timeZone: string, time: number): string {
  return `The model service is limiting requests right now. Try again ${resetWhen(resetsAt, timeZone, time).at}.`;
}

/**
 * The notice text for a failed turn's rate limit with a known reset that is not a short blip, or null to keep
 * today's notice. Never throws into the failure path.
 */
export function rateLimitNotice(input: { userId: string; botId?: string; jobId?: string | null; failure?: Partial<FailureClass>; time?: number }): string | null {
  try {
    const { failure } = input;
    if (failure?.cause !== 'rate_limit' || typeof failure.resetsAt !== 'number') return null;
    const time = input.time ?? Date.now();
    if (failure.resetsAt - time < SHORT_RATE_LIMIT_MS) return null;
    const mode = flagMode('plan_limit_hold', input.userId);
    if (mode === 'off') return null;
    observe({ flag: 'plan_limit_hold', kind: 'rate_limit', decision: mode === 'on' ? 'named_reset' : 'would_name_reset', userId: input.userId,
      botId: input.botId ?? null, jobId: input.jobId ?? null, detail: { resetsAt: failure.resetsAt, provider: failure.provider ?? null, httpStatus: failure.httpStatus ?? null } });
    return mode === 'on' ? rateLimitText(failure.resetsAt, accountTimeZone(input.userId), time) : null;
  } catch (e) {
    console.warn('[rate-limit-notice] not named:', (e as Error)?.message ?? String(e));
    return null;
  }
}
