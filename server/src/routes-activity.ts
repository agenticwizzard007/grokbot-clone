import { observedTurnUsage } from './agent/goals.js';
import { botRuns, decodeRunCursor } from './activity/bot-runs.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from './lib/auth.js';
import { getBotRow } from './store.js';
import { activityAfter, botActivity, latestActivityId } from './activity/events.js';

/**
 * Live activity history and replay. Snapshots are user scoped and already redacted.
 * GET /api/activity?after=<id>  replays every snapshot newer than a cursor (reconnect).
 * GET /api/bots/:id/activity    lists a Bot's latest calls for the Activity tab.
 */
export const activityApi = new Hono<AuthVars>();
const replay = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(500) });
const history = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().min(0).optional() });

activityApi.get('/activity', c => {
  const parsed = replay.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'Invalid activity cursor.' }, 400);
  const userId = c.get('user').id;
  const events = activityAfter(userId, parsed.data.after, parsed.data.limit);
  c.header('Cache-Control', 'no-store');
  return c.json({ events, cursor: events.at(-1)?.id ?? Math.max(parsed.data.after, 0), latest: latestActivityId(userId), hasMore: events.length === parsed.data.limit });
});

activityApi.get('/bots/:id/activity', c => {
  const userId = c.get('user').id;
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== userId) return c.json({ error: 'Not found' }, 404);
  const parsed = history.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'Invalid activity query.' }, 400);
  c.header('Cache-Control', 'no-store');
  return c.json({ events: botActivity(userId, bot.id, parsed.data.limit, parsed.data.before), latest: latestActivityId(userId) });
});

/** Usage is scoped to the run, never allocated to individual tools. */
activityApi.get('/bots/:id/activity/usage', c => {
  const userId = c.get('user').id;
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== userId) return c.json({ error: 'Not found' }, 404);
  const runId = c.req.query('run');
  if (!runId || runId.length > 200) return c.json({ error: 'Invalid run.' }, 400);
  c.header('Cache-Control', 'no-store');
  return c.json(observedTurnUsage(userId, bot.id, 0, runId));
});

const runsQuery = z.object({ limit:z.coerce.number().int().min(1).max(100).default(30), cursor:z.string().max(500).optional(), eventBefore:z.coerce.number().int().min(1).optional() });
activityApi.get('/bots/:id/runs', requireUser, c => {
  const userId=c.get('user').id, bot=getBotRow(c.req.param('id'));
  if(!bot || bot.user_id!==userId) return c.json({error:'Not found'},404);
  const q=runsQuery.safeParse(c.req.query());
  if(!q.success) return c.json({error:'Invalid run query.'},400);
  try { decodeRunCursor(q.data.cursor); } catch { return c.json({error:'Invalid run cursor.'},400); }
  c.header('Cache-Control','private, no-store');
  return c.json(botRuns(userId,bot.id,q.data.limit,q.data.cursor,q.data.eventBefore));
});
