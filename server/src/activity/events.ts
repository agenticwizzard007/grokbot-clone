import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import type { Row, SavedFile, ToolCallBody } from '../types.js';
import { getLive, setLive } from '../store.js';
import { describeTool, resultText } from './describe.js';
import { redactText, redactValue } from './redact.js';
import type { ActivityEvent } from './types.js';
import { computerActions, detailText, toolReason } from './details.js';
import { nudgeHeartbeat } from './watchdog.js';

db.exec(`
CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS activity_events_call ON activity_events(bot_id, generation, seq);
CREATE INDEX IF NOT EXISTS activity_events_user ON activity_events(user_id, id);
CREATE INDEX IF NOT EXISTS activity_events_bot ON activity_events(bot_id, created_at);
`);

/** Older calls beyond this many per Bot are pruned. */
const KEEP_PER_BOT = 1000;
const ACTIVE = new Set(['queued', 'running', 'awaiting-approval']);

const readPrior = db.prepare('SELECT data FROM activity_events WHERE bot_id=? AND generation=? AND seq=?');
const remove = db.prepare('DELETE FROM activity_events WHERE bot_id=? AND generation=? AND seq=?');
const insert = db.prepare('INSERT INTO activity_events(user_id,bot_id,generation,seq,data,created_at) VALUES (?,?,?,?,?,?)');
const setData = db.prepare('UPDATE activity_events SET data=? WHERE id=?');
const prune = db.prepare('DELETE FROM activity_events WHERE bot_id=? AND id <= (SELECT id FROM activity_events WHERE bot_id=? ORDER BY id DESC LIMIT 1 OFFSET ?)');

/** Writes a new snapshot for one call. The old snapshot is replaced so `id` always advances. */
function save(userId: string, event: Omit<ActivityEvent, 'id'>): ActivityEvent {
  const write = db.transaction(() => {
    remove.run(event.botId, event.generation, event.seq);
    const id = Number(insert.run(userId, event.botId, event.generation, event.seq, '{}', event.createdAt).lastInsertRowid);
    const saved = { ...redactValue(event) as ActivityEvent, id };
    setData.run(JSON.stringify(saved), id);
    if (id % 50 === 0) prune.run(event.botId, event.botId, KEEP_PER_BOT);
    return saved;
  });
  return write();
}

function prior(botId: string, generation: number, seq: number): ActivityEvent | null {
  const row = readPrior.get(botId, generation, seq) as { data: string } | undefined;
  return row ? redactValue(JSON.parse(row.data)) as ActivityEvent : null;
}

/**
 * Records a tool-call row the agent loop just wrote (append or update). Called
 * from the store for every tool-call row, so all run paths share one source.
 * Never throws: activity must not break a run.
 */
export function recordToolRow(userId: string, row: Row) {
  try {
    if (row.body.type !== 'tool-call') return;
    const body = row.body as ToolCallBody & { jobId?: string; audience?: 'user' | 'internal' };
    const before = prior(row.botId, row.generation, row.seq);
    const input = detailText(body.args);
    const described = describeTool(body.name, body.args, body.label, userId);
    const startedAt = body.startedAt ?? before?.startedAt ?? null;
    const completedAt = ACTIVE.has(body.status) ? null : body.completedAt ?? before?.completedAt ?? (startedAt !== null ? now() : null);
    const errors = [...(before?.errors ?? [])];
    if (body.status === 'error' && body.summary && body.summary !== 'failed') {
      const error = redactText(body.summary);
      if (before?.status === 'error' && errors.length) errors[errors.length - 1] = error;
      else errors.push(error);
    }
    const event = save(userId, {
      key: `${row.botId}:${row.generation}:${row.seq}`,
      botId: row.botId, generation: row.generation, seq: row.seq, callId: body.callId,
      runId: body.jobId ?? before?.runId ?? null,
      audience: (body.audience ?? row.audience) === 'internal' ? 'internal' : 'user',
      tool: body.name, ...described,
      argsDetail: input?.slice(0, 64000) ?? described.argsDetail,
      argsTruncated: (input?.length ?? 0) > 64000,
      reason: toolReason(body) ?? before?.reason,
      actions: before?.actions ?? computerActions(body.name, body.args, before?.result),
      attempts: (before?.attempts ?? 1) + (before && ['error', 'interrupted'].includes(before.status) && body.status === 'running' ? 1 : 0),
      errors,
      ...(before?.image ? { image: before.image } : {}),
      status: body.status,
      startedAt, completedAt,
      durationMs: startedAt !== null && completedAt !== null ? Math.max(0, completedAt - startedAt) : null,
      summary: body.summary ? redactText(body.summary) : null,
      // A later approval or label update keeps the recorded output.
      result: before?.result ?? null, resultTruncated: before?.resultTruncated ?? false,
      createdAt: before?.createdAt ?? row.createdAt, updatedAt: now(),
    });
    hub.emit(userId, { type: 'activity', event });
    // The current step drives the sidebar status and the chat step line.
    const live = getLive(row.botId);
    if (body.status === 'running') setLive(row.botId, { step: { callId: body.callId, app: event.app, text: event.stepText, since: startedAt ?? now() } });
    else if (live.step?.callId === body.callId) setLive(row.botId, { step: null });
    nudgeHeartbeat(row.botId);
  } catch (error) {
    console.warn('[activity] could not record a tool call', (error as Error).message);
  }
}

/** Attaches the tool output once the loop has it (already scrubbed of vault values). */
export function recordToolResult(userId: string, botId: string, generation: number, seq: number, output: unknown, saved?: SavedFile, outputTruncated = false) {
  try {
    const before = prior(botId, generation, seq);
    if (!before) return;
    // A screenshot or image the step saved shows as a thumbnail in the step's details, not as a placeholder.
    const image = saved?.artifactId && saved.mimeType?.startsWith('image/')
      ? { artifactId: saved.artifactId, filename: saved.filename, mimeType: saved.mimeType, ...(saved.width && saved.height ? { width: saved.width, height: saved.height } : {}) } : null;
    const { text, truncated } = resultText(output, undefined, image ? '[Screenshot: shown above]' : undefined);
    const resultTruncated = truncated || outputTruncated;
    if (text === before.result && resultTruncated === before.resultTruncated && (before.image?.artifactId ?? null) === (image?.artifactId ?? null)) return;
    const event = save(userId, { ...before, actions: computerActions(before.tool, before.argsDetail, output), result: text, resultTruncated, ...(image ? { image } : {}), updatedAt: now() });
    hub.emit(userId, { type: 'activity', event });
  } catch (error) {
    console.warn('[activity] could not record a tool result', (error as Error).message);
  }
}

/** Replay: every snapshot after a cursor, oldest first. */
export function activityAfter(userId: string, after: number, limit = 500): ActivityEvent[] {
  return (db.prepare('SELECT data FROM activity_events WHERE user_id=? AND id>? ORDER BY id ASC LIMIT ?').all(userId, after, limit) as { data: string }[])
    .map(row => redactValue(JSON.parse(row.data)) as ActivityEvent);
}

/** History for one Bot, newest call first. */
export function botActivity(userId: string, botId: string, limit = 50, before?: number): ActivityEvent[] {
  const rows = before
    ? db.prepare('SELECT data FROM activity_events WHERE user_id=? AND bot_id=? AND created_at<? ORDER BY created_at DESC, seq DESC LIMIT ?').all(userId, botId, before, limit)
    : db.prepare('SELECT data FROM activity_events WHERE user_id=? AND bot_id=? ORDER BY created_at DESC, seq DESC LIMIT ?').all(userId, botId, limit);
  return (rows as { data: string }[]).map(row => redactValue(JSON.parse(row.data)) as ActivityEvent);
}

export function latestActivityId(userId: string): number {
  return (db.prepare('SELECT MAX(id) AS id FROM activity_events WHERE user_id=?').get(userId) as { id: number | null }).id ?? 0;
}
