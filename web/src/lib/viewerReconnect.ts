/** Shared by the web viewer and the iOS/macOS WKWebView shells. */
export const VIEWER_RETRY_BUTTON_MS = 60_000;
export const VIEWER_STATUS_POLL_MS = 5_000;
/** A connection must stay up this long before a later drop starts again from the shortest retry delay. */
export const VIEWER_STABLE_MS = 10_000;
/** 4401 signed out, 4403 Mac remote control off, 4404 computer asleep, 4410 this Bot's browser closed. */
export type ViewerTerminal = 4401 | 4403 | 4404 | 4410;
export function viewerTerminal(code: number): ViewerTerminal | null {
  return code === 4401 || code === 4403 || code === 4404 || code === 4410 ? code : null;
}
export function viewerRetryDelay(attempt: number, random = Math.random()): number {
  return Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.8 + 0.2 * random);
}
export function viewerTerminalMessage(code: ViewerTerminal, botName?: string): string {
  if (code === 4401) return 'Sign in again to see the screen.';
  if (code === 4403) return 'Remote control is off. Connect this Mac to see the screen.';
  if (code === 4410) return botName
    ? `${botName}'s browser is closed to save memory. It opens again when ${botName} uses it.`
    : "This Bot's browser is closed to save memory. It opens again when the Bot uses it.";
  return botName ? `The computer is asleep. It wakes when ${botName} uses it.` : 'The computer is asleep. It wakes when an agent uses it.';
}
