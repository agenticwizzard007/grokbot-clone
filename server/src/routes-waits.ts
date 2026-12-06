import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';
import { getBotRow } from './store.js';
import { flagMode } from './lib/flags.js';
import { cancelWait, getWait } from './agent/waits.js';
import { listFollowUps } from './agent/follow-ups.js';

/**
 * Follow-ups (S12, PAR-17), session user scoped (mounted after requireUser):
 * GET    /api/bots/:id/waits  the Bot's follow-ups for the Follow-ups list in Bot settings.
 * DELETE /api/waits/:id       cancels a waiting follow-up.
 * Another account's Bot or wait is always 404. With flag bot_waits off the list reports enabled false and no rows.
 */
export const waitsApi = new Hono<AuthVars>();

waitsApi.get('/bots/:id/waits', c => {
  const userId = c.get('user').id;
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== userId) return c.json({ error: 'Not found' }, 404);
  c.header('Cache-Control', 'private, no-store');
  if (flagMode('bot_waits', userId) === 'off') return c.json({ enabled: false, waits: [] });
  return c.json({ enabled: true, waits: listFollowUps(userId, bot.id) });
});

waitsApi.delete('/waits/:id', c => {
  const userId = c.get('user').id;
  const wait = getWait(userId, c.req.param('id'));
  if (!wait || !wait.followUp) return c.json({ error: 'Not found' }, 404);
  c.header('Cache-Control', 'private, no-store');
  if (wait.status !== 'waiting') return c.json({ error: 'This follow-up is no longer waiting.', status: wait.status }, 409);
  if (!cancelWait(userId, wait.id)) return c.json({ error: 'This follow-up is no longer waiting.', status: getWait(userId, wait.id)?.status ?? 'cancelled' }, 409);
  return c.json({ ok: true, status: 'cancelled' });
});
