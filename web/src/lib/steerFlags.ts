// S18 steer composer flags (turn_steer, enter_steers). The server adds the flag modes to GET /api/bots
// only when one is not off; a response without them means both are off. No store import here, so
// lib/api.ts can read the modes without an import cycle.
import { create } from 'zustand';
import type { LiveState } from '@shared/types';

export type FlagMode = 'off' | 'log' | 'on';
export type SteerStatus = NonNullable<LiveState['steers']>[number]['status'];
export interface ComposerFlags { turnSteer: FlagMode; enterSteers: FlagMode }

export const FLAGS_OFF: ComposerFlags = { turnSteer: 'off', enterSteers: 'off' };
const mode = (value: unknown): FlagMode => (value === 'on' || value === 'log' ? value : 'off');

export interface SteerState {
  flags: ComposerFlags;
  /** Last known status of each steer this session (live state only lists the latest steered turn). */
  statuses: Record<string, { status: SteerStatus; note?: string }>;
  /** Messages queued behind a running turn: `${botId}:${seq}` to that turn's startedAt. */
  queued: Record<string, number | null>;
}
export const useSteer = create<SteerState>(() => ({ flags: FLAGS_OFF, statuses: {}, queued: {} }));

/** Reads `composer` from a GET /api/bots response. */
export function takeComposerFlags<T extends { composer?: Partial<ComposerFlags> }>(response: T): T {
  const next = { turnSteer: mode(response?.composer?.turnSteer), enterSteers: mode(response?.composer?.enterSteers) };
  const current = useSteer.getState().flags;
  if (current.turnSteer !== next.turnSteer || current.enterSteers !== next.enterSteers) useSteer.setState({ flags: next });
  return response;
}
