import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from './lib/auth.js';
import { readJson } from './lib/json.js';
import { accountPreferences, saveAccountPreferences } from './settings.js';
import { notificationSettingsAvailable } from './notification-preferences.js';

/** /api/account/preferences: per-account choices such as asking before Bots use their computer. */
export const preferencesApi = new Hono<AuthVars>();
preferencesApi.use('*', requireUser);

const patchSchema = z.object({ showFullToolDetails: z.boolean().optional(), askBeforeComputer: z.boolean().optional(), apiApprovalLevel: z.enum(['standard', 'every_action']).optional(), uiAgentApply: z.enum(['ask', 'auto']).optional(), needsYouNotifications: z.boolean().optional() }).strict().refine(p => Object.keys(p).length > 0);

preferencesApi.get('/preferences', (c) => c.json(accountPreferences(c.get('user').id)));

preferencesApi.patch('/preferences', async (c) => {
  const body = await readJson(c, patchSchema);
  if (!body.ok) return body.response;
  if (body.data.needsYouNotifications !== undefined && !notificationSettingsAvailable(c.get('user').id)) return c.json({ error: 'Notification settings are not enabled.' }, 400);
  return c.json(saveAccountPreferences(c.get('user').id, body.data));
});
