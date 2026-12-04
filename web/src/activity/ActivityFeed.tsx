import './live-activity.css';
import { useEffect, useMemo } from 'react';
import { Check, CircleAlert, CircleX, Clock, LoaderCircle, type LucideIcon } from 'lucide-react';
import type { ActivityEvent, ActivityStatus } from '@shared/activity/types';
import { fmtElapsed } from '../components/BrailleSpinner';
import { feedTime } from '../lib/time';
import { botEvents, loadBotActivity, useActivity } from './store';
import { ActivityIcon } from './ActivityIcon';
import { ToolCallDetail } from './ToolCallDetail';
import { HeartbeatLine } from './HeartbeatLine';
import { useStore } from '../store';
import { userFacingLive } from '../lib/audience';

const STATUS: Record<ActivityStatus, [LucideIcon, string, string]> = {
  queued: [Clock, 'Queued', 'muted'], running: [LoaderCircle, 'Running', 'warn'], 'awaiting-approval': [Clock, 'Waiting for approval', 'warn'],
  done: [Check, 'Done', 'success'], error: [CircleX, 'Failed', 'danger'], denied: [CircleX, 'Not allowed', 'danger'],
  interrupted: [CircleAlert, 'Interrupted', 'warn'], uncertain: [CircleAlert, 'Result unknown', 'warn'],
};

export function statusText(event: ActivityEvent) {
  const [, label] = STATUS[event.status] ?? STATUS.done;
  return event.durationMs !== null && !['queued', 'running', 'awaiting-approval'].includes(event.status) ? `${label} · ${fmtElapsed(event.durationMs)}` : label;
}

function EventRow({ event }: { event: ActivityEvent }) {
  const [Icon, , tone] = STATUS[event.status] ?? STATUS.done;
  return <li className={`activity-event is-${event.status}`} data-activity-id={event.id}>
    <div className="activity-event__line">
      <ActivityIcon event={event} />
      <span className="activity-event__label"><strong>{event.app}</strong> {event.action}</span>
      <span className={`activity-event__status is-${tone}`}><Icon size={14} aria-hidden />{statusText(event)}</span>
    </div>
    <ToolCallDetail event={event} />
  </li>;
}

interface Run { id: string; events: ActivityEvent[] }

/** Groups consecutive calls of one run, newest run first, calls in the order they ran. */
function runs(events: ActivityEvent[]): Run[] {
  const groups: Run[] = [];
  for (const event of events) {
    const id = event.runId ?? `call:${event.key}`;
    const last = groups[groups.length - 1];
    if (last && last.id === id) last.events.push(event);
    else groups.push({ id, events: [event] });
  }
  for (const group of groups) group.events.reverse();
  return groups;
}

/**
 * Tool calls for the Activity tab, from the same persisted events that drive the
 * chat stream. Each run is a collapsed group with a count; the newest run is open.
 */
export function ActivityFeed({ botId }: { botId: string }) {
  const byKey = useActivity(state => state.byKey);
  const status = useActivity(state => state.bots[botId]);
  useEffect(() => { void loadBotActivity(botId, true); }, [botId]);
  const groups = useMemo(() => runs(botEvents(byKey, botId)), [byKey, botId]);
  const live = useStore(state => userFacingLive(state.live[botId]));
  return <section className="activity-feed" aria-label="Tool activity">
    <h3 className="activity-feed__title">Tool activity</h3>
    <HeartbeatLine botId={botId} live={live} />
    {status === 'error' && <p role="alert">Could not load tool activity. <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void loadBotActivity(botId, true)}>Retry</button></p>}
    {status === 'loading' && !groups.length && <p role="status">Loading tool activity...</p>}
    {status === 'loaded' && !groups.length && <p className="activity-feed__empty">No tool calls yet.</p>}
    {groups.map((group, index) => {
      const active = group.events.some(event => ['queued', 'running', 'awaiting-approval'].includes(event.status));
      const failed = group.events.filter(event => event.status === 'error').length;
      const n = group.events.length;
      return <details key={group.id} className="activity-run" open={index === 0 || active}>
        <summary>
          <span className="activity-run__count">{n} {n === 1 ? 'step' : 'steps'}</span>
          {active ? <span className="activity-run__state is-warn">Running</span> : failed ? <span className="activity-run__state is-danger">{failed} failed</span> : null}
          <span className="activity-run__time">{feedTime(group.events[0].createdAt)}</span>
        </summary>
        <ol className="activity-run__list">{group.events.map(event => <EventRow key={event.key} event={event} />)}</ol>
      </details>;
    })}
  </section>;
}
