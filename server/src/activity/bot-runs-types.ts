import type { ActivityEvent } from './types.js';

export interface BotRun {
  id: string; source: 'job' | 'routine'; trigger: string; name: string; status: string;
  error: string | null; createdAt: number; startedAt: number | null; finishedAt: number | null; durationMs: number | null;
}
export interface BotRunsPage { runs: BotRun[]; next: string | null; total: number; runsThisWeek: number; events: ActivityEvent[]; nextEvent: number | null }
