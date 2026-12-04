import type { Bot, LiveState } from '@shared/types';
import { isInSetup } from '../lib/botSetupState';

/** The current tool step reported by the run, if it belongs to the run in progress. */
export function liveStepText(live: LiveState | undefined): string | null {
  if (!live?.isRunning || !live.step) return null;
  if (live.startedAt != null && live.step.since < live.startedAt) return null;
  return live.step.text;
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
