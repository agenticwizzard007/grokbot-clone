import type { ActivityEvent, RunHeartbeat } from '@shared/activity/types';
import { pickLastStep } from '@shared/activity/last-step';

/**
 * The heartbeat with its last step taken from the live activity stream when that is newer: steps
 * arrive as activity events the moment they start or finish, heartbeats only every few seconds.
 */
export function withLiveStep<B extends RunHeartbeat>(beat: B, events: Pick<ActivityEvent, 'id' | 'botId' | 'runId' | 'audience' | 'createdAt' | 'startedAt' | 'status' | 'seq' | 'app' | 'action' | 'summary'>[]): B {
  const step = pickLastStep(events.filter(event => event.botId === beat.botId && event.audience !== 'internal'), beat.runId, beat.startedAt);
  if (!step) return beat;
  return { ...beat, lastStep: { label: `${step.app}: ${step.action}`, status: step.status, summary: step.summary, timeoutSeconds: beat.lastStep?.timeoutSeconds ?? null } };
}
