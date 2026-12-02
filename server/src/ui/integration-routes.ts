import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { integrationConnectionIdSchema, integrationWidgetOptionsSchema } from '../ui-config/integration-widget.js';
import { IntegrationError, integrationData, type IntegrationData } from './integration-data.js';
import type { SqliteUiConfigService } from './service.js';

const discovery = z.object({ connectionId: integrationConnectionIdSchema, query: z.string().max(200).optional() }).strict();
const savedRead = z.object({
  dashboardId: z.string().regex(/^d_[a-z0-9]{8}$/),
  widgetId: z.string().regex(/^w_[a-z0-9]{8}$/),
  revision: z.number().int().nonnegative(),
  fresh: z.boolean().optional(),
}).strict();

type Options = { config: Pick<SqliteUiConfigService, 'get' | 'enabled'>; data?: IntegrationData };
const stale = () => new IntegrationError(409, 'stale_revision', 'Dashboard updated. Refresh the dashboard and try again.');
const notFound = () => new IntegrationError(404, 'not_found', 'Connected app widget not found.');

async function body(c: Context<AuthVars>): Promise<unknown> {
  const maxBytes = 16 * 1024;
  if (Number(c.req.header('content-length')) > maxBytes) return undefined;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); return undefined; }
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return undefined; }
  finally { reader.releaseLock(); }
}

/** Mount below /api/ui/integrations. */
export function createIntegrationApi({ config, data = integrationData }: Options) {
  const api = new Hono<AuthVars>();
  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    if (c.get('user')) return next();
    return requireUser(c, next);
  });
  api.use('*', async (c, next) => {
    if (!config.enabled(c.get('user').id)) return c.json({ code: 'disabled', message: 'Dashboard customization is disabled.' }, 404);
    if (c.req.method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
      return c.json({ code: 'invalid_value', message: 'Send a JSON request.' }, 415);
    }
    return next();
  });
  api.onError((error, c) => {
    if (error instanceof IntegrationError) return Response.json({ code: error.code, message: error.message }, {
      status: error.status, headers: { 'Cache-Control': 'private, no-store' },
    });
    return c.json({ code: 'unavailable', message: 'Connected app data is unavailable.' }, 502);
  });
  api.get('/connections', async c => c.json({ connections: await data.listConnections(c.get('user').id, c.req.raw.signal) }));
  api.get('/tools', async c => {
    const input = discovery.safeParse(c.req.query());
    if (!input.success) throw new IntegrationError(422, 'invalid_value', 'Choose a connected account to search tools.');
    return c.json(await data.discover(c.get('user').id, input.data, c.req.raw.signal));
  });
  api.post('/preview', async c => {
    const input = integrationWidgetOptionsSchema.safeParse(await body(c));
    if (!input.success) throw new IntegrationError(422, 'invalid_value', 'Check the connected app widget settings.');
    return c.json(await data.preview(c.get('user').id, input.data, c.req.raw.signal));
  });
  api.post('/read', async c => {
    const input = savedRead.safeParse(await body(c));
    if (!input.success) throw new IntegrationError(422, 'invalid_value', 'Select a saved dashboard widget and revision.');
    const { dashboardId, widgetId, revision, fresh } = input.data, userId = c.get('user').id;
    const current = config.get(userId);
    if (current.revision !== revision) throw stale();
    const widget = current.doc.dashboards.find(item => item.id === dashboardId)?.widgets.find(item => item.id === widgetId);
    if (!widget || String(widget.type) !== 'integration' || widget.source) throw notFound();
    const result = await data.read(userId, widget.options, { signal: c.req.raw.signal, fresh });
    if (!config.enabled(userId)) throw notFound();
    if (config.get(userId).revision !== revision) throw stale();
    return c.json(result);
  });
  return api;
}
