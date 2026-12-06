// S18 (MPR-13.5, PAR-52): the composer's key mapping, request modes and bubble tag copy. Pure, so
// tests/composer-steer.test.mts runs it without a browser.
import type { ComposerFlags, SteerStatus } from './steerFlags';

export type SendIntent = 'send' | 'steer' | 'queue';

/** B12.2 bubble tags. */
export const STEER_TAGS: Record<SteerStatus, string | null> = {
  pending: 'Queued',
  applied: 'Steered',
  converted: 'Sent as a new message',
  dropped: null,
};

/**
 * The D6 key mapping. Returns what Enter does, or null to keep the field's default (a newline).
 * Flags not on: main's behavior (Enter without Shift sends). On: a hardware keyboard steers with
 * Enter and queues with Cmd or Ctrl+Enter (enter_steers on; swapped when off). A coarse pointer
 * keeps Return as a newline; the buttons send, steer and queue.
 */
export function enterIntent(
  key: { key: string; shift: boolean; mod: boolean; composing: boolean },
  state: { flags: ComposerFlags; coarse: boolean; running: boolean },
): SendIntent | null {
  if (key.key !== 'Enter' || key.shift || key.composing) return null;
  if (state.flags.turnSteer !== 'on') return 'send';
  if (state.coarse && !key.mod) return null;
  if (!state.running) return 'send';
  const enterSteers = state.flags.enterSteers === 'on';
  return key.mod === enterSteers ? 'queue' : 'steer';
}

/** The request mode for an intent: idle sends omit it, as on main. Log mode records would-steer on the server. */
export function requestMode(intent: SendIntent, flags: ComposerFlags, running: boolean): 'steer' | 'queue' | undefined {
  if (!running || flags.turnSteer === 'off') return undefined;
  if (flags.turnSteer === 'log') return intent === 'queue' ? undefined : 'steer';
  return intent === 'steer' ? 'steer' : 'queue';
}

