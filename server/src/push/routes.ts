/**
 * S28 (PAR-58): device registration for remote pushes. Mounted once on the session API (routes.ts),
 * after every other mount, so requireUser and requestBoundary already ran.
 *
 *   GET    /api/push/config    { remotePush: 'log' | 'on', environments } tells the iOS app to register.
 *   POST   /api/push/devices   { token, platform: 'ios', environment } registers this device for this
 *                              account. 409 when another account holds the token (MPR-33.3).
 *   DELETE /api/push/devices   { token } removes this account's registration (404 for any other token).
 *
 * With remote_push off for the account every route calls next(), so the request ends exactly where
 * it ended before this file existed (the API's not found answer) and nothing is written. The one
 * exception: DELETE still removes a device the account registered while the flag was on.
 * Tokens are never logged or echoed back.
 */
import { Hono, type Context } from 'hono';
import { sessionFromCookie, sessionHash, type AuthVars } from '../lib/auth.js';
import { flagMode } from '../lib/flags.js';
import { PushRegistrationError, pushDevices, registerPushDevice, unregisterPushDevice } from './devices.js';

import { activePushSender } from './sender.js';
import { needsYouNotificationsEnabled } from '../notification-preferences.js';

export const pushApi = new Hono<AuthVars>();

const MAX_BODY_BYTES = 4096;

async function body(c: Context<AuthVars>): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const failure = (c: Context<AuthVars>, e: unknown) => {
  if (e instanceof PushRegistrationError) return c.json({ error: e.message }, e.status);
  throw e;
};

pushApi.get('/push/config', (c, next) => {
  const mode = flagMode('remote_push', c.get('user').id);
  if (mode === 'off') return next();
  return c.json({ remotePush: mode, senderReady: activePushSender() !== null, blocker: activePushSender() ? null : 'no_sender', notificationsEnabled: needsYouNotificationsEnabled(c.get('user').id), environments: ['sandbox', 'production'] });
});

pushApi.post('/push/devices', async (c, next) => {
  const userId = c.get('user').id;
  if (flagMode('remote_push', userId) === 'off') return next();
  const input = await body(c);
  if (!input) return c.json({ error: 'Send JSON: { "token": "<hex>", "platform": "ios", "environment": "production" }.' }, 400);
  try {
    const { created } = registerPushDevice(userId, { token: input.token, platform: input.platform, environment: input.environment, sessionHash: sessionHash(sessionFromCookie(c.req.header('cookie'))!) });
    return c.json({ ok: true, created }, created ? 201 : 200);
  } catch (e) { return failure(c, e); }
});

pushApi.delete('/push/devices', async (c, next) => {
  const userId = c.get('user').id;
  // Off still lets an account remove a device it registered while the flag was on.
  if (flagMode('remote_push', userId) === 'off' && !pushDevices(userId).length) return next();
  const input = await body(c);
  if (!input) return c.json({ error: 'Send JSON: { "token": "<hex>" }.' }, 400);
  try {
    unregisterPushDevice(userId, input.token);
    return c.json({ ok: true });
  } catch (e) { return failure(c, e); }
});
