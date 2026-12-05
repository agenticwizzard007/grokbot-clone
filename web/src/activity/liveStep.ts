import type { Bot, LiveState } from '@shared/types';
import { isInSetup } from '../lib/botSetupState';
import { stripMcpKeys } from '../../../server/src/mcp/tool-label';

/** The current tool step reported by the run, if it belongs to the run in progress. */
export function liveStepText(live: LiveState | undefined): string | null {
  if (!live?.isRunning || !live.step) return null;
  if (live.startedAt != null && live.step.since < live.startedAt) return null;
  // Steps recorded before MCP labels existed can still carry a generated tool name.
  return stripMcpKeys(live.step.text);
}

/** What a working Bot is doing, from server run state only. */
export function workingText(bot: Pick<Bot, 'kind' | 'onboarding'>, live: LiveState | undefined): string {
  const step = liveStepText(live);
  if (step) return step;
  if (isInSetup(bot)) return 'Setting up';
  if (live?.activity?.kind === 'thinking') return live.activity.detail?.trim() || 'Thinking';
  return 'Working';
}

/** Compact relative time, for example 8s, 3m or 2h. */
export function shortElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

/** Longest sidebar label: two lines of the narrowest sidebar row (the 390 phone drawer). */
export const SIDEBAR_LABEL_MAX = 40;

/** Cut at a word boundary so a shortened label never ends mid word. */
function wordClip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s:,.;-]+$/, '')}…`;
}

/**
 * A short step label for the sidebar row. "Calling GitHub: list pull requests"
 * reads "GitHub: list pull requests" and wraps to at most two lines. A step too
 * long for two lines uses the app alone ("Using GitHub") or a plain phrase. The
 * full step stays available as the row's hover text.
 */
export function sidebarStepLabel(text: string): string {
  const step = text.trim();
  const call = /^Calling ([^:]+): (.+)$/.exec(step);
  if (call) {
    const label = `${call[1]}: ${call[2]}`;
    return label.length <= SIDEBAR_LABEL_MAX ? label : wordClip(`Using ${call[1]}`, SIDEBAR_LABEL_MAX);
  }
  if (step.length <= SIDEBAR_LABEL_MAX) return step;
  if (step.startsWith('Running: ')) return 'Running a command';
  return wordClip(step, SIDEBAR_LABEL_MAX);
}
