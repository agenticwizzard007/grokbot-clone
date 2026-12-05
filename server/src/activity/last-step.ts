import type { ActivityEvent } from './types.js';

/**
 * The step the status line names: the call running now (the latest started one when calls run in
 * parallel), otherwise the call that finished or changed last. Calls recorded without a run id
 * during this run (for example dispatched from a callback outside the run's context) count too,
 * so the line never sticks on an earlier step while newer ones arrive.
 */
export function pickLastStep<E extends Pick<ActivityEvent, 'id' | 'runId' | 'createdAt' | 'startedAt' | 'status' | 'seq'>>(events: E[], runId: string, startedAt: number): E | null {
  const mine = events.filter(event => event.runId === runId || (event.runId === null && event.createdAt >= startedAt));
  const running = mine.filter(event => event.status === 'running');
  if (running.length) return running.reduce((a, b) => ((b.startedAt ?? b.createdAt) > (a.startedAt ?? a.createdAt) || ((b.startedAt ?? b.createdAt) === (a.startedAt ?? a.createdAt) && b.seq > a.seq) ? b : a));
  return mine.reduce<E | null>((a, b) => (!a || b.id > a.id ? b : a), null);
}
