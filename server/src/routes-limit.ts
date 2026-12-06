/**
 * Plan limit notice actions (B5.1 to B5.5): "Continue when it resets", "Not now", and the composer's paused state
 * with "Send anyway". Every route is the session account's own Bot only. The work is in agent/limit-notice.ts.
 */
import { Hono } from 'hono';
import { db } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { transactionWithEffects } from './lib/commit-effects.js';
import { emitBot } from './store.js';
import { enqueue } from './agent/loop.js';
import { continueAfterReset, dismissLimitNotice, LimitActionError, limitNoticeState, limitWaitsOn, pausedState, releaseHeld } from './agent/limit-notice.js';

export const limitApi = new Hono<AuthVars>();

const ownAgent = (userId: string, botId: string) =>
  !!db.prepare("SELECT 1 FROM bots WHERE id=? AND user_id=? AND COALESCE(kind,'agent')<>'room'").get(botId, userId);
const seqOf = (value: string) => { const seq = Number(value); return Number.isSafeInteger(seq) && seq >= 0 ? seq : null; };
const failed = (error: unknown) => error instanceof LimitActionError ? { body: { error: error.message, code: 'limit_action_unavailable' }, status: error.status } : null;

/** B5.5: whether this Bot's plan is paused now, the composer text, and how many messages wait for the reset. */
limitApi.get('/bots/:id/limit', requireUser, c => {
  const userId = c.get('user').id, botId = c.req.param('id');
  if (!ownAgent(userId, botId)) return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'private, no-store');
  return c.json(pausedState(userId, botId));
});

/** Current meaning of a historical notice. Account/profile details stay scoped to the owner. */
limitApi.get('/bots/:id/limit/:seq', requireUser, c => {
  const userId = c.get('user').id, botId = c.req.param('id'), seq = seqOf(c.req.param('seq'));
  if (!ownAgent(userId, botId) || seq === null) return c.json({ error: 'not found' }, 404);
  try {
    c.header('Cache-Control', 'private, no-store');
    return c.json(limitNoticeState(userId, botId, seq));
  } catch (error) {
    const f = failed(error); if (f) return c.json(f.body, f.status);
    throw error;
  }
});

/** "Continue when it resets": one wait per notice; a replay returns the same wait. */
limitApi.post('/bots/:id/limit/:seq/continue', requireUser, c => {
  const userId = c.get('user').id, botId = c.req.param('id'), seq = seqOf(c.req.param('seq'));
  if (!ownAgent(userId, botId) || seq === null) return c.json({ error: 'not found' }, 404);
  try {
    const result = transactionWithEffects(() => continueAfterReset(userId, botId, seq));
    emitBot(botId);
    return c.json(result);
  } catch (error) {
    const f = failed(error); if (f) return c.json(f.body, f.status);
    throw error;
  }
});

/** "Not now": the buttons go away; nothing is saved or sent. */
limitApi.post('/bots/:id/limit/:seq/not-now', requireUser, c => {
  const userId = c.get('user').id, botId = c.req.param('id'), seq = seqOf(c.req.param('seq'));
  if (!ownAgent(userId, botId) || seq === null) return c.json({ error: 'not found' }, 404);
  try {
    transactionWithEffects(() => dismissLimitNotice(botId, seq));
    emitBot(botId);
    return c.json({ ok: true });
  } catch (error) {
    const f = failed(error); if (f) return c.json(f.body, f.status);
    throw error;
  }
});

/** "Send anyway": every held message runs now, once (its wait is cancelled in the same transaction). */
limitApi.post('/bots/:id/limit/send-anyway', requireUser, c => {
  const userId = c.get('user').id, botId = c.req.param('id');
  if (!ownAgent(userId, botId)) return c.json({ error: 'not found' }, 404);
  if (!limitWaitsOn(userId)) return c.json({ error: 'Nothing is waiting for the reset.', code: 'limit_action_unavailable' }, 409);
  const jobIds = transactionWithEffects(() => releaseHeld(userId, botId).map(({ request }) => enqueue(botId, { type: 'user', ...request, bypassHold: true })));
  emitBot(botId);
  return c.json({ jobIds });
});
