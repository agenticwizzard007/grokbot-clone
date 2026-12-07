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

import { db, now } from '../db.js';
import { needsYou } from '../routes-attention.js';
import { activePushSender } from './sender.js';
import { needsYouNotificationsEnabled } from '../notification-preferences.js';

export const pushApi = new Hono<AuthVars>();

const MAX_BODY_BYTES = 160_000;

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
  return c.json({ remotePush: mode, senderReady: activePushSender()?.name === 'apns', blocker: activePushSender()?.name === 'apns' ? null : activePushSender() ? 'non_production_sender' : 'no_sender', notificationsEnabled: needsYouNotificationsEnabled(c.get('user').id), environments: ['sandbox', 'production'] });
});

pushApi.post('/push/devices', async (c, next) => {
  const userId = c.get('user').id;
  if (flagMode('remote_push', userId) === 'off') return next();
  const input = await body(c);
  if (!input) return c.json({ error: 'Send JSON: { "token": "<hex>", "platform": "ios", "environment": "production" }.' }, 400);
  try {
    if (input.notified !== undefined && (!Array.isArray(input.notified) || input.notified.length > 500 || input.notified.some(id => typeof id !== 'string' || id.length > 300))) {
      return c.json({ error: 'Invalid notification receipt list.' }, 400);
    }
    const { created } = db.transaction(() => {
      const registration = registerPushDevice(userId, { token: input.token, platform: input.platform, environment: input.environment, sessionHash: sessionHash(sessionFromCookie(c.req.header('cookie'))!) });
      // Carry local receipts through token refresh and off/on transitions before dispatch can run.
      const seen = new Set((input.notified ?? []) as string[]);
      for (const item of needsYou(userId)) if (seen.has(item.id)) claimLocal(userId, registration.id, item.id);
      return registration;
    })();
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

/** A local poller reserves the same ledger entry as remote dispatch before displaying an alert. */
function claimLocal(userId: string, deviceId: string, itemId: string): boolean {
  const result = db.prepare(`INSERT INTO push_sent(user_id,device_id,item_id,status,created_at) VALUES (?,?,?,'local',?)
    ON CONFLICT(device_id,item_id) DO UPDATE SET status='local' WHERE push_sent.status IN ('retry','logged','rejected')`)
    .run(userId, deviceId, itemId, now());
  return result.changes > 0;
}
pushApi.post('/push/claim', async (c, next) => {
  const userId = c.get('user').id;
  const devices = pushDevices(userId);
  // Existing devices may still acknowledge local alerts while remote delivery is disabled.
  if (!devices.length && flagMode('remote_push', userId) === 'off') return next();
  const input = await body(c);
  if (!input || typeof input.itemId !== 'string') return c.json({ error: 'Invalid notification receipt.' }, 400);
  const device = devices.find(device => device.token === input.token);
  if (!device) return c.json({ error: 'Device not registered.' }, 404);
  if (input.release === true) {
    const result = db.prepare("DELETE FROM push_sent WHERE user_id=? AND device_id=? AND item_id=? AND status='local'").run(userId, device.id, input.itemId);
    return c.json({ released: result.changes > 0 });
  }
  if (!needsYouNotificationsEnabled(userId) || !needsYou(userId).some(item => item.id === input.itemId)) return c.json({ claimed: false });
  return c.json({ claimed: claimLocal(userId, device.id, input.itemId) });
});
