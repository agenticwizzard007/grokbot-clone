/**
 * S28 (PAR-58): devices that receive remote pushes for needs-you items, per account.
 *
 * push_devices holds one row per Apple push token, owned by exactly one account (user_id).
 * A token another account already holds is refused (MPR-33.3): a phone that signs into a second
 * account must unregister from the first one before it can register again. Tokens are device
 * addresses, not credentials, but they are still never logged or returned in full.
 *
 * push_sent records which item already had its one push on which device, so a needs-you item
 * gets exactly one push per device, and nothing after it is resolved.
 *
 * Only additive schema: CREATE TABLE IF NOT EXISTS. Every write is tenant checked.
 */
import crypto from 'node:crypto';
import { db, now } from '../db.js';
import { assertTenant } from '../deployment.js';
import { activeSessionPredicate, activeSessionBounds } from '../lib/auth.js';
import { newId } from '../lib/ids.js';

db.exec(`CREATE TABLE IF NOT EXISTS push_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  environment TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices(user_id);
CREATE TABLE IF NOT EXISTS push_sent (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(device_id, item_id)
);
CREATE INDEX IF NOT EXISTS push_sent_user ON push_sent(user_id, created_at);`);

for (const [table, column, type] of [['push_devices', 'session_hash', 'TEXT'], ['push_sent', 'attempts', 'INTEGER NOT NULL DEFAULT 0'], ['push_sent', 'retry_at', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(row => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

export type PushPlatform = 'ios';
export type PushEnvironment = 'sandbox' | 'production';
export type PushDevice = { id: string; userId: string; platform: PushPlatform; environment: PushEnvironment; token: string; createdAt: number };

/** At most this many devices per account; registering one more replaces the oldest. */
export const MAX_DEVICES_PER_ACCOUNT = 10;
/** Apple device tokens are hex. 32 bytes today; Apple says they may grow, so allow up to 100 bytes. */
const TOKEN = /^[0-9a-f]{64,200}$/;

export class PushRegistrationError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}
export const TOKEN_TAKEN = 'This device is registered to another account. Sign out of that account on this device first.';

/** Lowercased hex token, or null when it is not a well formed Apple device token. */
export function normalizeToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const token = raw.trim().toLowerCase();
  return TOKEN.test(token) ? token : null;
}

/** A short, non reversible label for a token, for observations and errors. Never the token. */
export const tokenLabel = (token: string) => crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);

/**
 * Registers a token for this account. Same account again: refreshes the row (and environment).
 * Another account's token: PushRegistrationError 409 (MPR-33.3), nothing changes.
 */
export function registerPushDevice(userId: string, input: { token: unknown; platform?: unknown; environment?: unknown; sessionHash?: string }, time = now()): { id: string; created: boolean } {
  assertTenant(userId);
  const token = normalizeToken(input.token);
  if (!token) throw new PushRegistrationError(400, 'Send the device token as hex.');
  const platform = input.platform ?? 'ios';
  if (platform !== 'ios') throw new PushRegistrationError(400, 'Only iOS devices can register for push.');
  const environment = input.environment ?? 'production';
  if (environment !== 'sandbox' && environment !== 'production') throw new PushRegistrationError(400, 'environment must be sandbox or production.');
  return db.transaction(() => {
    pruneExpiredPushDevices();
    const existing = db.prepare('SELECT id, user_id FROM push_devices WHERE token=?').get(token) as { id: string; user_id: string } | undefined;
    if (existing && existing.user_id !== userId) throw new PushRegistrationError(409, TOKEN_TAKEN);
    if (existing) {
      db.prepare('UPDATE push_devices SET environment=?, updated_at=?, session_hash=COALESCE(?,session_hash) WHERE id=? AND user_id=?').run(environment, time, input.sessionHash ?? null, existing.id, userId);
      return { id: existing.id, created: false };
    }
    const id = newId('pushdev');
    db.prepare('INSERT INTO push_devices(id,user_id,platform,environment,token,created_at,updated_at,session_hash) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, userId, platform, environment, token, time, time, input.sessionHash ?? null);
    const extra = db.prepare('SELECT id FROM push_devices WHERE user_id=? ORDER BY updated_at DESC, created_at DESC LIMIT -1 OFFSET ?')
      .all(userId, MAX_DEVICES_PER_ACCOUNT) as { id: string }[];
    for (const row of extra) removeDeviceRows(userId, row.id);
    return { id, created: true };
  })();
}

/** Removes this account's registration of a token. Another account's token answers 404, as if absent. */
export function unregisterPushDevice(userId: string, rawToken: unknown): void {
  assertTenant(userId);
  const token = normalizeToken(rawToken);
  if (!token) throw new PushRegistrationError(400, 'Send the device token as hex.');
  const row = db.prepare('SELECT id FROM push_devices WHERE token=? AND user_id=?').get(token, userId) as { id: string } | undefined;
  if (!row) throw new PushRegistrationError(404, 'This device is not registered.');
  db.transaction(() => removeDeviceRows(userId, row.id))();
}

/** Drops a device Apple reported as no longer valid. Scoped to the account that owns it. */
export function forgetPushDevice(userId: string, deviceId: string): void {
  assertTenant(userId);
  db.transaction(() => removeDeviceRows(userId, deviceId))();
}

function removeDeviceRows(userId: string, deviceId: string) {
  db.prepare('DELETE FROM push_sent WHERE user_id=? AND device_id=?').run(userId, deviceId);
  db.prepare('DELETE FROM push_devices WHERE id=? AND user_id=?').run(deviceId, userId);
}

/** This account's devices. Only ever reads one account. */
export function pushDevices(userId: string): PushDevice[] {
  assertTenant(userId);
  pruneExpiredPushDevices();
  return (db.prepare('SELECT id, user_id, platform, environment, token, created_at FROM push_devices WHERE user_id=? ORDER BY created_at').all(userId) as any[])
    .map((r) => ({ id: r.id, userId: r.user_id, platform: r.platform, environment: r.environment, token: r.token, createdAt: r.created_at }));
}

/** Accounts with at least one device (one account in a tenant process). */
export function accountsWithDevices(): string[] {
  return (db.prepare('SELECT DISTINCT user_id FROM push_devices').all() as { user_id: string }[]).map((r) => r.user_id);
}

/** Never extend session lifetime by polling for delivery. Revoked or expired registrations are removed. */
export function pruneExpiredPushDevices(): void {
  const rows = db.prepare(`SELECT id,user_id FROM push_devices d WHERE session_hash IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM auth_sessions s WHERE s.token=d.session_hash AND s.user_id=d.user_id AND ${activeSessionPredicate})`).all(...activeSessionBounds()) as { id: string; user_id: string }[];
  for (const row of rows) removeDeviceRows(row.user_id, row.id);
}
