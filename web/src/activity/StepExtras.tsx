import type { Row } from '@shared/types';
import type { ActivityEvent } from '@shared/activity/types';
import { stepRecord } from './stepRecord';
import './live-activity.css';
import { useEffect } from 'react';
import { activityKey, loadBotActivity, useActivity } from './store';
import { ActivityIcon } from './ActivityIcon';
import { ToolCallDetail } from './ToolCallDetail';

/** Loads persisted activity for a transcript, so steps keep their details after reload. */
export function useBotActivityHistory(botId: string) {
  useEffect(() => { void loadBotActivity(botId); }, [botId]);
}

/** App icon for a transcript step. Connected app and MCP labels already start with the app or server name. */
export function StepApp({ botId, generation, seq }: { botId: string; generation: number; seq: number }) {
  const event = useActivity(state => state.byKey[activityKey(botId, generation, seq)]);
  if (!event) return null;
  return <span className="step__app" title={event.app}>
    <ActivityIcon event={event} size={16} />
    {event.source !== 'composio' && event.source !== 'mcp' && <span className="step__app-name">{event.app}</span>}
  </span>;
}

/** Expandable arguments and result for a transcript step. */
export function StepDetail({ row, event, defaultOpen = false }: { row: Row; event?: ActivityEvent; defaultOpen?: boolean }) {
  useBotActivityHistory(row.botId);
  const stored = useActivity(state => state.byKey[activityKey(row.botId, row.generation, row.seq)]);
  return <ToolCallDetail event={event ?? stepRecord(row, stored)} defaultOpen={defaultOpen} />;
}
