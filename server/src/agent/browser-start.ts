import type { ToolResult } from './tools.js';

/**
 * The cloud computer's browser failing to start (companion chromeStarter): "Chrome did not start within 45 s...",
 * "Chrome exited (code 1): ...", "Chrome could not run (...)". This is a machine problem, never a sign-in a person
 * can fix, so it must not lead to wait_for_browser_access (which waits up to 10 minutes for a human).
 */
const START_FAILED = /Chrome (?:did not start|exited|could not run)[^\n]*/i;
const RETRY_WINDOW_MS = 10 * 60_000;
const recent = new Map<string, { at: number; count: number; reason: string }>();

export class BrowserNotRunning extends Error {
  /** browser-access.ts stops waiting at once on a fatal read error instead of polling until its timeout. */
  readonly fatal = true;
  constructor(readonly reason: string) { super(`The browser on your cloud computer is not running: ${reason}`); }
}

/** The start failure in an error message, without the "Error:" prefix and trailing period; null for anything else. */
export function browserStartReason(message: unknown): string | null {
  const match = String(message ?? '').match(START_FAILED)?.[0];
  return match ? match.trim().replace(/\.$/, '').slice(0, 400) : null;
}

/** A browser start failure seen for this Bot in the last 10 minutes, if any. */
export function recentBrowserStartFailure(botId: string, at = Date.now()) {
  const last = recent.get(botId);
  return last && at - last.at < RETRY_WINDOW_MS ? last : null;
}

export function browserStarted(botId: string) { recent.delete(botId); }

/** The tool result for a browser that did not start: retry once, then stop; never wait for a human. */
export function browserStartFailed(botId: string, reason: string, at = Date.now()): ToolResult {
  const previous = recentBrowserStartFailure(botId, at);
  const count = (previous?.count ?? 0) + 1;
  recent.set(botId, { at, count, reason });
  const output = count === 1
    ? `The browser on your cloud computer did not start: ${reason}. I will retry once.\nRetry the same browser action one time now. Do not call wait_for_browser_access or ask the user to sign in: no person can fix a browser that is not running.`
    : `The browser on your cloud computer did not start again: ${reason}.\nDo not retry, do not call wait_for_browser_access and do not open any other page. Tell the user in one plain sentence that the cloud browser could not start and that you can try again in a minute. For a public page, fetch_url still works.`;
  return { output, isError: true, summary: count === 1 ? 'Browser did not start; retrying once' : 'Browser did not start again', replan: true };
}

/** For tests. */
export function resetBrowserStartFailures() { recent.clear(); }
