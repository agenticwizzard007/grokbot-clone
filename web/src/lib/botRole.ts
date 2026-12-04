import type { Bot } from '@shared/types';

/** The short role shown under a Bot name on cards and in the page header. */
export function botRole(bot: Pick<Bot, 'label' | 'mode' | 'kind'>): string {
  if (bot.label) return bot.label;
  if (bot.kind === 'room') return 'Room';
  return bot.mode === 'personal' ? 'Personal assistant' : 'Teammate';
}
