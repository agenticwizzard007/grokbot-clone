import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';
import { configureCheckSources, routineCheckConfiguration } from './routines/check-config.js';

/** Mounted under the existing authenticated API. No independent session or authorization path. */
export const routineChecksApi = new Hono<AuthVars>();
routineChecksApi.get('/routines/:id/checks', c => {
  try { return c.json(routineCheckConfiguration(c.get('user').id, c.req.param('id'))); }
  catch { return c.json({ error: 'Not found' }, 404); }
});
routineChecksApi.put('/routines/:id/checks', async c => {
  try { routineCheckConfiguration(c.get('user').id, c.req.param('id')); }
  catch { return c.json({ error: 'Not found' }, 404); }
  try {
    const body = await c.req.json();
    return c.json(await configureCheckSources(c.get('user').id, c.req.param('id'), body.sources));
  } catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
