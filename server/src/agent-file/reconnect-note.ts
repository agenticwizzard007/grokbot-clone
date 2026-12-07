import { db } from '../db.js';

/** Imported subscriptions are inert. Read their saved instructions without using reconciliation errors. */
export function importReconnectNote(routine: { id: string; bot_id: string; name: string; schedule: string; trigger_id?: string | null }): string | undefined {
  if (!routine.schedule.startsWith('event:') || routine.trigger_id) return;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_file_intents'").get()) return;
  const row = db.prepare(`SELECT i.content FROM agent_file_intents i JOIN bots b ON b.id=i.bot_id AND b.user_id=i.user_id
    WHERE i.bot_id=?`).get(routine.bot_id) as { content: string } | undefined;
  try {
    const pending = JSON.parse(row?.content ?? '{}').pending_event_routines;
    if (!Array.isArray(pending)) return;
    const entry = pending.find(event => event && event.trigger_slug === routine.schedule.slice(6)
      && (event.routine_id ? event.routine_id === routine.id : event.routine === routine.name));
    return typeof entry?.note === 'string' ? entry.note : undefined;
  } catch { return; }
}
