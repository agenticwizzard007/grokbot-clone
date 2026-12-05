import './live-activity.css';
import { useEffect, useMemo, useState } from 'react';
import { Activity } from 'lucide-react';
import type { LiveState } from '@shared/types';
import type { RunHeartbeat } from '@shared/activity/types';
import { useActivity } from './store';
import { shortElapsed } from './liveStep';
import { withLiveStep } from './heartbeatStep';

const STEP_STATE: Partial<Record<string, string>> = { error: 'failed', denied: 'not allowed', running: 'running', uncertain: 'result unknown', interrupted: 'interrupted', 'awaiting-approval': 'waiting for approval' };

/** "Still working, 2m. Last step: Computer: Browsing a site (failed)." from the server heartbeat. */
export function heartbeatText(beat: RunHeartbeat, now = beat.at): string {
  const elapsed = shortElapsed(beat.elapsedMs + Math.max(0, now - beat.at));
  const step = beat.lastStep ? ` Last step: ${beat.lastStep.label}${STEP_STATE[beat.lastStep.status] ? ` (${STEP_STATE[beat.lastStep.status]})` : ''}.` : '';
  return `Still working, ${elapsed}.${step}`;
}

/**
 * Visible watchdog heartbeat while a run works, so a long run is never just a
 * spinner. Shown only for the current run and only while heartbeats keep
 * arriving; a missing heartbeat is not papered over. `inline` is the secondary
 * line under the chat's working indicator: no icon of its own, the indicator's
 * flock mark already stands for the run.
 */
export function HeartbeatLine({ botId, live, inline = false }: { botId: string; live: LiveState | undefined; inline?: boolean }) {
  const raw = useActivity(state => state.heartbeats[botId]);
  const byKey = useActivity(state => state.byKey);
  const beat = useMemo(() => raw && withLiveStep(raw, Object.values(byKey)), [raw, byKey]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!beat || !live?.isRunning || beat.stalled) return null;
  if (live.runId && beat.runId !== live.runId) return null;
  // Three missed 15 s heartbeats: the server stopped reporting. Say so instead of counting on.
  const quiet = now - beat.receivedAt > 45_000;
  return <p className={`heartbeat-line${inline ? ' is-inline' : ''}${quiet ? ' is-quiet' : ''}`} role="status" aria-live="off" data-heartbeat-at={beat.at}>
    {!inline && <Activity size={14} aria-hidden />}
    <span>{quiet ? `No update from the run for ${shortElapsed(now - beat.receivedAt)}.` : heartbeatText(beat, now)}</span>
    {beat.idleMs >= 60_000 && !quiet && <span className="heartbeat-line__idle">No new step for {shortElapsed(beat.idleMs)}, ends after {shortElapsed(beat.stallAfterMs)} without progress.</span>}
  </p>;
}
