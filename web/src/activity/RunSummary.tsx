import { useEffect, useState } from 'react';
import type { ActivityEvent } from '@shared/activity/types';
import { summarizeRun } from '@shared/activity/details';
import { fmtElapsed } from '../components/BrailleSpinner';
import { redactText } from '@shared/activity/redact';

export function RunSummary({ events, reply, complete }: { events: ActivityEvent[]; reply: string; complete: boolean }) {
  const summary = summarizeRun(events, reply, complete);
  const botId = events[0]?.botId, runId = events[0]?.runId;
  const [usage, setUsage] = useState<{ tokens: number | null; costUsd: number | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setUsage(null);
    if (botId && runId) void fetch(`/api/bots/${encodeURIComponent(botId)}/activity/usage?run=${encodeURIComponent(runId)}`, { credentials: 'include', signal: controller.signal })
      .then(r => r.ok ? r.json() : null).then(value => { if (!controller.signal.aborted) setUsage(value); }).catch(() => {});
    return () => controller.abort();
  }, [botId, runId, complete]);
  const names = (items: ActivityEvent[]) => items.map(e => `${e.app}: ${e.action}`).join('; ');
  return <div className="run-summary" aria-label="Run summary">
    <p><strong>{summary.count} {summary.count === 1 ? 'tool call' : 'tool calls'}</strong></p>
    {Object.keys(summary.durations).length > 0 && <p>Total tool time: {Object.entries(summary.durations).map(([app, duration]) => `${redactText(app)} ${fmtElapsed(duration)}`).join(' · ')}</p>}
    {summary.failed.length > 0 && <p>Failed or stopped ({summary.failed.length}): {redactText(names(summary.failed))}</p>}
    {summary.possiblyUnused.length > 0 && <p>Possibly unused ({summary.possiblyUnused.length}): {redactText(names(summary.possiblyUnused))}. Repeated calls with no detected reference to their earlier output.</p>}
    {usage && (usage.tokens != null || usage.costUsd != null) && <p>Run usage: {[usage.tokens != null ? `${usage.tokens.toLocaleString()} tokens` : '', usage.costUsd != null ? `$${usage.costUsd.toFixed(4)}` : ''].filter(Boolean).join(' · ')}</p>}
  </div>;
}
