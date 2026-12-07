import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';
import { flagMode, isOn, observe } from './lib/flags.js';
import { appendRow, emitBot, getBotRow } from './store.js';
import { currentTrigger } from './agent/loop.js';
import { acceptMessage, SubmissionConflict } from './agent/message-receipts.js';
import { dropPendingSteers, insertSteer, liveSteers, publishSteers, steerStatus, steerTarget, stopWithRestore } from './agent/steer.js';

declare module 'hono' {
  interface ContextVariableMap {
    /** A valid steer fell through to normal admission because no eligible turn was running. */
    messageSteerStatus?: 'converted';
  }
}

/**
 * Steering a running turn (MPR-13.3, 13.4; flag turn_steer). Mounted before the main conversation
 * routes, these handlers only act when the flag is on and otherwise hand the request on unchanged:
 *   POST /bots/:id/messages  { mode: 'steer' | 'queue' } (default 'queue'). 'steer' while a chat turn
 *     runs stores a pending steer and answers { steerId, status: 'pending', row }; with no running
 *     turn, or anything other than a plain text message, the normal queue path handles it.
 *     A valid text steer with no target keeps status 'converted' in that admission receipt and row.
 *   POST /bots/:id/interrupt  Stop also drops pending steers; the response adds `restore` with the
 *     text of the dropped steers and queued messages so the composer can put it back.
 *   POST /bots/:id/fresh     A cleared conversation drops pending steers.
 *   GET  /bots               (S18) adds `composer: { turnSteer, enterSteers }` so the composer can
 *     offer Steer and Queue, and with turn_steer on fills each Bot's live `steers` after a restart.
 *     With both flags off the response is main's, byte for byte.
 * With the flag off (or in log mode, which only records) every request reaches the main handler.
 */
export const steerApi = new Hono<AuthVars>();

const FLAG = 'turn_steer' as const;
const MAX_STEER_CHARS = 32_000;
class ConversationChanged extends Error {}
class NoReceipt extends Error {}

/** The stored receipt for this submission, or undefined. A conflict is left to the main handler. */
function priorReceipt(userId: string, botId: string, submissionId: string, text: string) {
  try {
    return acceptMessage(userId, botId, submissionId, text, () => { throw new NoReceipt(); });
  } catch {
    return undefined;
  }
}

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

steerApi.post('/bots/:id/messages', async (c, next) => {
  const userId = c.get('user').id;
  const mode = flagMode(FLAG, userId);
  if (mode === 'off') return next();
  let data: Record<string, unknown>;
  try { data = await c.req.json(); } catch { return next(); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.mode === undefined || data.mode === 'queue') return next();
  if (data.mode !== 'steer') return mode === 'on' ? c.json({ error: "mode must be 'steer' or 'queue'." }, 400) : next();
  const b = ownBot(userId, c.req.param('id'));
  const { text, submissionId, expectedGeneration, attachments } = data;
  // Only a plain text message to a Bot's own chat steers. Everything else (and every invalid
  // body, so the main handler answers with its usual error) takes the normal queue path.
  if (!b || b.kind === 'room' || typeof text !== 'string' || !text.trim() || text.length > MAX_STEER_CHARS
    || (attachments !== undefined && attachments !== null && (!Array.isArray(attachments) || attachments.length))
    || (submissionId !== undefined && (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(submissionId)))
    || (expectedGeneration !== undefined && (!Number.isSafeInteger(expectedGeneration) || (expectedGeneration as number) < 1))) return next();
  if (mode === 'on' && typeof submissionId === 'string') {
    // A retried steer answers with its first receipt and the steer's current status, even after the turn ended.
    const prior = priorReceipt(userId, b.id, submissionId, text);
    if (prior?.steerId) return c.json({ ...prior, status: steerStatus(prior.steerId) ?? 'pending' });
    if (prior) return next();
  }
  const jobId = steerTarget(b.id, currentTrigger(b.id));
  if (!jobId) {
    // Keep the intent inside normal admission's row/job/receipt transaction. Replays
    // still return their first receipt, even if another turn has since started.
    if (mode === 'on') c.set('messageSteerStatus', 'converted');
    return next();
  }
  if (mode === 'log') {
    observe({ flag: FLAG, kind: 'steer', decision: 'would_steer', userId, botId: b.id, jobId, detail: { chars: text.length } });
    return next();
  }
  try {
    const receipt = acceptMessage(userId, b.id, submissionId as string | undefined, text, () => {
      if (expectedGeneration !== undefined && expectedGeneration !== getBotRow(b.id)?.generation) {
        throw new ConversationChanged('This conversation has changed. Open the current conversation to send your message.');
      }
      const steerId = insertSteer(userId, b.id, jobId, text.trim());
      const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text: text.trim(), steerId });
      return { row, jobIds: [], steerId };
    });
    observe({ flag: FLAG, kind: 'steer', decision: 'stored', userId, botId: b.id, jobId, detail: { chars: text.length } });
    publishSteers(b.id);
    emitBot(b.id);
    const steerId = receipt.steerId;
    if (!steerId) return c.json(receipt);
    return c.json({ ...receipt, steerId, status: steerStatus(steerId) ?? 'pending' });
  } catch (error) {
    if (error instanceof SubmissionConflict) return c.json({ error: error.message }, 409);
    if (error instanceof ConversationChanged) return c.json({ error: error.message, code: 'conversation_changed' }, 409);
    throw error;
  }
});

steerApi.post('/bots/:id/interrupt', async (c, next) => {
  const userId = c.get('user').id;
  const b = isOn(FLAG, userId) ? ownBot(userId, c.req.param('id')) : null;
  if (!b) return next();
  const restore = await stopWithRestore(b.id, async () => { await next(); });
  if (c.res.status !== 200) return;
  const body = await c.res.clone().json().catch(() => null);
  c.res = undefined;
  c.res = c.json({ ...(body && typeof body === 'object' ? body : { ok: true }), restore });
});

steerApi.post('/bots/:id/fresh', async (c, next) => {
  const userId = c.get('user').id;
  const b = isOn(FLAG, userId) ? ownBot(userId, c.req.param('id')) : null;
  if (b) dropPendingSteers(b.id);
  return next();
});

/** S18: the composer's flag modes, and the bubble tags' steer statuses after a restart (live state is memory only). */
steerApi.get('/bots', async (c, next) => {
  await next();
  const userId = c.get('user').id;
  const turnSteer = flagMode(FLAG, userId), enterSteers = flagMode('enter_steers', userId);
  if ((turnSteer === 'off' && enterSteers === 'off') || c.res.status !== 200) return;
  const body = await c.res.clone().json().catch(() => null) as { live?: unknown } | null;
  if (!body || typeof body !== 'object' || !Array.isArray(body.live)) return;
  const live = turnSteer !== 'on' ? body.live : body.live.map((state: { botId?: string; steers?: unknown } | null) => {
    if (!state || state.steers || typeof state.botId !== 'string') return state;
    const steers = liveSteers(state.botId);
    return steers.length ? { ...state, steers } : state;
  });
  const headers = new Headers(c.res.headers);
  headers.delete('content-length');
  c.res = undefined;
  c.res = new Response(JSON.stringify({ ...body, live, composer: { turnSteer, enterSteers } }), { status: 200, headers });
});
