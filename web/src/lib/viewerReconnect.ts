/** Shared by the web viewer and the iOS/macOS WKWebView shells. */
export const VIEWER_RETRY_BUTTON_MS = 60_000;
export const VIEWER_STATUS_POLL_MS = 5_000;
export type ViewerTerminal = 4401 | 4403 | 4404;
export function viewerTerminal(code: number): ViewerTerminal | null {
  return code === 4401 || code === 4403 || code === 4404 ? code : null;
}
export function viewerRetryDelay(attempt: number, random = Math.random()): number {
  return Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.8 + 0.2 * random);
}
export function viewerTerminalMessage(code: ViewerTerminal): string {
  if (code === 4401) return 'Sign in again to see the screen.';
  if (code === 4403) return 'Remote control is off. Connect this Mac to see the screen.';
  return 'The computer is asleep. It wakes when an agent uses it.';
}
