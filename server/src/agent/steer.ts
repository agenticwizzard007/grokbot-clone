/**
 * Steer a running turn (MPR-13.3, 13.4; flag turn_steer, default off).
 *
 * A message sent with mode 'steer' while a chat turn runs is stored here as a pending steer
 * instead of a queued turn. At the safe point after each recorded tool result (agent/loop.ts
 * processCalls) pending steers are stored, in created order, as human input beside the tool
 * batch checkpoint and marked applied in the same transaction. The next model call sees
 * each steer exactly once, after the batch's paired tool results.
 *
 * Steers that never reached a safe point are never lost: when the turn ends they become one
 * queued user turn (the normal queue path), and after a restart recovery does the same. Stop
 * drops them together with queued messages and hands their text back to the composer.
 * Nothing here dispatches a tool or decides an approval card.
 */
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { assertTenant } from '../deployment.js';
import { isOn, observe } from '../lib/flags.js';
import { describeTool } from '../activity/describe.js';
import { legacyWritableRows } from '../platform/legacy-database-fence.js';
import { appendHistory, emitBot, getBotRow, getLive, getRow, setLive, updateRow } from '../store.js';

db.exec(`CREATE TABLE IF NOT EXISTS turn_steers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','applied','converted','dropped')),
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_after TEXT);
CREATE INDEX IF NOT EXISTS turn_steers_job ON turn_steers(job_id,status);
CREATE INDEX IF NOT EXISTS turn_steers_bot ON turn_steers(bot_id,created_at);
CREATE INDEX IF NOT EXISTS turn_steers_pending ON turn_steers(status) WHERE status='pending';`);

export type SteerStatus = 'pending' | 'applied' | 'converted' | 'dropped';
export interface LiveSteer { id: string; status: SteerStatus; note?: string }
type Trigger = { type: string; audience?: string; roomId?: string; workflowId?: string; proactiveSlotKey?: string; voiceAssignment?: boolean };
/** Admits one queued user turn: loop.ts enqueue at turn end, jobs.ts acceptJob during recovery. */
export type AdmitTurn = (botId: string, trigger: { type: 'user'; text: string }) => unknown;

const FLAG = 'turn_steer' as const;
const ORDER = 'ORDER BY created_at, rowid';
const steerLine = (text: string) => `[The person added while you worked: ${text}]`;
/** B12.3 */
export const appliedNote = (stepLabel: string) => `Added your message after ${stepLabel}.`;

/**
 * The job a steer may join: the running turn of a chat the person is watching. Background,
 * internal, group and scheduled work is never steered; those messages queue as today.
 */
export function steerTarget(botId: string, running: Trigger | undefined): string | null {
  if (!running || running.audience === 'internal' || running.roomId || running.workflowId || running.proactiveSlotKey) return null;
  if (!['user', 'resume', 'system'].includes(running.type) || running.voiceAssignment) return null;
  const job = db.prepare("SELECT id FROM agent_jobs WHERE bot_id=? AND state='running' ORDER BY started_at DESC LIMIT 1").get(botId) as { id: string } | undefined;
  return job?.id ?? null;
}

/** Stores a pending steer for a running job. Call inside the message receipt transaction. */
export function insertSteer(userId: string, botId: string, jobId: string, text: string): string {
  assertTenant(userId);
  const id = newId('stz');
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES (?,?,?,?,?,'pending',?)").run(id, userId, botId, jobId, text, now());
  return id;
}

export function steerStatus(id: string): SteerStatus | undefined {
  return (db.prepare('SELECT status FROM turn_steers WHERE id=?').get(id) as { status: SteerStatus } | undefined)?.status;
}

/** A short noun phrase for the step that just finished, for example "the web search". */
export function stepLabel(name: string, args: unknown, label: string, userId?: string): string {
  try {
    const d = describeTool(name, args, label, userId);
    if (d.source === 'web') return /search/i.test(name) ? 'the web search' : 'reading the web page';
    if (d.source === 'shell') return 'the command';
    if (d.source === 'computer') return 'the computer step';
    if (d.source === 'composio' || d.source === 'mcp') return d.app ? `the ${d.app} step` : 'the app step';
    const phrase = (label || d.action || '').trim().replace(/[.…]+$/, '');
    return phrase ? phrase.charAt(0).toLowerCase() + phrase.slice(1) : 'the last step';
  } catch {
    return 'the last step';
  }
}

export type SteerInput = { role: 'user'; content: string };
type SteerBatch = { outputs: any[]; steerInputs?: SteerInput[]; calls: { call_id: string }[] };

/** Keep human input outside truncatable tool payloads and after all paired tool results. */
export function toolBatchHistory(state: SteerBatch, interrupted = false): any[] {
  return [...state.outputs.map(({ __endTurn, ...output }: any) => output),
    ...(interrupted ? state.calls.map(call => ({ type: 'function_call_output', call_id: call.call_id,
      output: 'Interrupted by a restart. This action may not have run or its result may be unknown. Check its durable activity before taking any further action. Do not repeat it automatically.' })) : []),
    ...(state.steerInputs ?? [])];
}

/** recoverJobs owns the transaction that restores this checkpoint and removes pending_turns. */
export function restoreSteerCheckpoint(botId: string, state: SteerBatch & { steerCheckpoint?: boolean }): void {
  if (state.steerCheckpoint) appendHistory(botId, toolBatchHistory(state, true));
}

/** A checkpoint can predate dispatch. Only the durable ledger can say a remaining call was skipped. */
export function settleStoppedCalls(botId: string, calls: { call_id: string; rowSeq: number }[], skipped: string, skippedSummary = 'Skipped') {
  return calls.map(call => {
    const dispatch = db.prepare('SELECT state FROM tool_dispatches WHERE bot_id=? AND call_id=?').get(botId, call.call_id) as { state: string } | undefined;
    const completed = dispatch?.state === 'completed';
    const output = !dispatch ? skipped : completed
      ? 'This action completed before the stop. Review its recorded result before taking another action. Do not repeat it automatically.'
      : 'This action was dispatched before the stop. Its external outcome is uncertain. Review the activity and check the affected app before taking another action. Do not repeat it automatically.';
    if (dispatch?.state === 'dispatching') db.prepare("UPDATE tool_dispatches SET state='uncertain',finished_at=? WHERE bot_id=? AND call_id=? AND state='dispatching'").run(now(), botId, call.call_id);
    const row = getRow(botId, call.rowSeq);
    if (row?.body.type === 'tool-call') updateRow(botId, row.seq, { ...row.body,
      status: !dispatch ? 'denied' : completed ? 'done' : 'uncertain',
      summary: !dispatch ? skippedSummary : completed ? 'Completed before Stop; review the result' : 'Dispatched before Stop; outcome unknown',
      ...(dispatch ? { completedAt: now() } : {}),
    });
    return { type: 'function_call_output', call_id: call.call_id, output };
  });
}

/** An aborted active turn must deliver its consumed steers and release its checkpoint together. */
export function settleStoppedSteerCheckpoint(botId: string, jobId: string, parentJobId?: string): void {
  db.transaction(() => {
    const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as { state: string } | undefined;
    const state = pending && JSON.parse(pending.state);
    if (!state?.steerCheckpoint || ![jobId, parentJobId].includes(state.jobId)) return;
    state.outputs.push(...settleStoppedCalls(botId, state.calls, 'Skipped: the user stopped this work. Do not retry unless they ask.'));
    appendHistory(botId, toolBatchHistory(state));
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  })();
}

/**
 * The safe point. Persist the caller's tool result/checkpoint and human inputs in the same
 * transaction as consumption. No applied status is published before durable delivery exists.
 * Returns the activity line, or undefined when nothing was applied. With the flag off it does
 * nothing and reads nothing.
 */
export function applySteers(input: { userId: string; botId: string; jobId?: string; callId: string; checkpoint: (instructions: SteerInput[]) => void; step: () => { name?: string; args?: unknown; label?: string } | undefined }): string | undefined {
  const { userId, botId, jobId, callId } = input;
  if (!jobId || !isOn(FLAG, userId)) return undefined;
  const at = now();
  const applied = db.transaction(() => {
    const pending = db.prepare(`SELECT id,text FROM turn_steers WHERE job_id=? AND bot_id=? AND status='pending' ${ORDER}`).all(jobId, botId) as { id: string; text: string }[];
    const mark = db.prepare("UPDATE turn_steers SET status='applied',decided_at=?,applied_after=? WHERE id=? AND status='pending'");
    const consumed = pending.filter(s => mark.run(at, callId, s.id).changes === 1);
    if (consumed.length) input.checkpoint(consumed.map(s => ({ role: 'user', content: steerLine(s.text) })));
    return consumed;
  })();
  if (!applied.length) return undefined;
  const step = input.step();
  const note = appliedNote(stepLabel(step?.name ?? '', step?.args, step?.label ?? '', userId));
  publishSteers(botId, Object.fromEntries(applied.map(s => [s.id, note])));
  observe({ flag: FLAG, kind: 'apply', decision: 'applied', userId, botId, jobId, detail: { steers: applied.length, after: step?.name ?? null } });
  return note;
}

/** Turns pending steers into one queued user turn and marks them converted. Returns the converted ids. */
function convert(botId: string, steers: { id: string; text: string }[], admit: AdmitTurn): string[] {
  if (!steers.length) return [];
  const at = now();
  const mark = db.prepare("UPDATE turn_steers SET status='converted',decided_at=? WHERE id=? AND status='pending'");
  const won = steers.filter(s => mark.run(at, s.id).changes === 1);
  if (won.length) admit(botId, { type: 'user', text: won.map(s => s.text).join('\n\n') });
  return won.map(s => s.id);
}

/** Turn end: steers this job never applied become one queued turn (the existing queue path). */
export function convertSteersAtTurnEnd(jobId: string, botId: string, admit: AdmitTurn): void {
  try {
    const converted = db.transaction(() => {
      const pending = db.prepare(`SELECT id,text,user_id FROM turn_steers WHERE job_id=? AND bot_id=? AND status='pending' ${ORDER}`).all(jobId, botId) as { id: string; text: string; user_id: string }[];
      if (!pending.length) return [];
      assertTenant(pending[0].user_id);
      return convert(botId, pending, admit);
    })();
    if (converted.length) {
      publishSteers(botId);
      emitBot(botId);
    }
  } catch (error) {
    // Left pending, the next restart's recovery converts them.
    console.error('[steer] turn end conversion deferred', (error as Error)?.message ?? String(error));
  }
}

/**
 * Recovery converts only orphaned steers. Checkpoint continuations retain their original
 * job and consume its pending steers before the next model generation, even without another tool.
 */
export function convertSteersOnRecovery(admit: AdmitTurn): void {
  const fence = legacyWritableRows(db, 'turn_steers');
  const pending = db.prepare(`SELECT id,bot_id,text FROM turn_steers WHERE status='pending' AND (${fence})
    AND NOT EXISTS (SELECT 1 FROM agent_jobs j WHERE j.id=turn_steers.job_id
      AND j.bot_id=turn_steers.bot_id AND j.user_id=turn_steers.user_id
      AND j.state IN ('queued','running') AND j.resume_mode IS NOT NULL) ${ORDER}`).all() as { id: string; bot_id: string; text: string }[];
  const byBot = new Map<string, { id: string; text: string }[]>();
  for (const s of pending) byBot.set(s.bot_id, [...(byBot.get(s.bot_id) ?? []), s]);
  for (const [botId, steers] of byBot) {
    if (!getBotRow(botId)) continue;
    convert(botId, steers, admit);
  }
}

/** The same queued messages loop.ts interrupt() cancels on a chat Stop. */
const QUEUED_USER_MESSAGES = `SELECT id,trigger,created_at FROM agent_jobs WHERE bot_id=? AND state='queued'
  AND json_extract(trigger,'$.type')='user' AND COALESCE(json_extract(trigger,'$.voiceAssignment'),0)=0
  AND json_extract(trigger,'$.workflowId') IS NULL AND json_extract(trigger,'$.coordinationRequestId') IS NULL
  AND json_extract(trigger,'$.goalId') IS NULL AND json_extract(trigger,'$.taskId') IS NULL`;

export interface StopRestore { text: string; steers: string[]; messages: string[] }

/**
 * Stop (B12.4): drops pending steers before the turn is aborted (so the ending turn cannot
 * convert them), runs `stop`, then returns the text of the dropped steers and of the queued
 * messages Stop actually cancelled, oldest first, for the composer.
 */
export async function stopWithRestore(botId: string, stop: () => Promise<void>): Promise<StopRestore> {
  const at = now();
  const dropped = db.transaction(() => {
    const rows = db.prepare(`SELECT id,text,created_at FROM turn_steers WHERE bot_id=? AND status='pending' ${ORDER}`).all(botId) as { id: string; text: string; created_at: number }[];
    const mark = db.prepare("UPDATE turn_steers SET status='dropped',decided_at=? WHERE id=? AND status='pending'");
    return rows.filter(s => mark.run(at, s.id).changes === 1);
  })();
  const queued = (db.prepare(QUEUED_USER_MESSAGES).all(botId) as { id: string; trigger: string; created_at: number }[])
    .map(j => ({ id: j.id, created_at: j.created_at, text: String(JSON.parse(j.trigger).text ?? '') }));
  await stop();
  const cancelled = queued.filter(j => (db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(j.id) as { state: string } | undefined)?.state === 'cancelled');
  if (dropped.length) publishSteers(botId);
  const items = [...dropped.map(s => ({ ...s, kind: 'steer' as const })), ...cancelled.map(j => ({ ...j, kind: 'message' as const }))]
    .sort((a, b) => a.created_at - b.created_at);
  return {
    text: items.map(i => i.text.trim()).filter(Boolean).join('\n\n'),
    steers: dropped.map(s => s.id),
    messages: cancelled.map(j => j.id),
  };
}

/** A cleared conversation keeps no steer: drop them before the turn ends so none convert. */
export function dropPendingSteers(botId: string): void {
  if (db.prepare("UPDATE turn_steers SET status='dropped',decided_at=? WHERE bot_id=? AND status='pending'").run(now(), botId).changes) publishSteers(botId);
}

/** Steers of the Bot's most recently steered job, for the live state the client polls and streams. */
export function liveSteers(botId: string, notes: Record<string, string> = {}): LiveSteer[] {
  const rows = db.prepare(`SELECT id,status FROM turn_steers WHERE bot_id=? AND job_id=(SELECT job_id FROM turn_steers WHERE bot_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1) ${ORDER}`).all(botId, botId) as { id: string; status: SteerStatus }[];
  return rows.map(r => (notes[r.id] ? { ...r, note: notes[r.id] } : r));
}

/** Publishes steers: [{id,status}] on the Bot's live state (SSE 'live' event and GET /api/bots). */
export function publishSteers(botId: string, notes?: Record<string, string>): void {
  const previous = new Map((getLive(botId).steers ?? []).map(s => [s.id, s.note]));
  const steers = liveSteers(botId).map(s => {
    const note = notes?.[s.id] ?? (s.status === 'applied' ? previous.get(s.id) : undefined);
    return note ? { ...s, note } : s;
  });
  setLive(botId, { steers });
}
