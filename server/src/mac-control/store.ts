import crypto from 'node:crypto';
import { db, now } from '../db.js';
import { newId, sha256, token as randomToken } from '../lib/ids.js';

/**
 * Phone (and web) control of the user's Mac, relayed through this server.
 *
 * control_devices: each controlling device of an account. Its credential is a random
 *   secret kept in an httpOnly cookie on that device; only its hash is stored.
 * mac_link_codes: short-lived, single-use link tokens shown on the Mac (QR, short code, link).
 *   Only hashes are stored, and each is bound to the user and the Mac pairing that created it.
 * mac_control_audit: who did what, when, with what result. Never keystroke text or screen images.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS control_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('phone','web')),
  name TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  session_hash TEXT,
  mac_token_hash TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS control_devices_user ON control_devices(user_id, revoked_at);
CREATE TABLE IF NOT EXISTS mac_link_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL UNIQUE,
  mac_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  device_id TEXT
);
CREATE INDEX IF NOT EXISTS mac_link_codes_user ON mac_link_codes(user_id, expires_at);
CREATE TABLE IF NOT EXISTS mac_control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT,
  device_name TEXT,
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mac_control_audit_user ON mac_control_audit(user_id, created_at);
CREATE TABLE IF NOT EXISTS mac_control_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cli_on_mac INTEGER NOT NULL DEFAULT 0,
  offline_policy TEXT NOT NULL DEFAULT 'wait' CHECK (offline_policy IN ('wait','cloud')),
  updated_at INTEGER NOT NULL
);
`);

export const LINK_TTL_MS = 5 * 60_000;
export const DEVICE_COOKIE = 'swarm_device';
/** Readable alphabet: no 0/O, 1/I/L. 31^8 is about 8.5e11 codes, each valid for 5 minutes. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;

export type DeviceKind = 'phone' | 'web';
export interface ControlDevice { id: string; userId: string; kind: DeviceKind; name: string; createdAt: number; lastSeenAt: number; revokedAt: number | null; sessionHash: string | null; macTokenHash: string | null }

const rowToDevice = (r: any): ControlDevice => ({ id: r.id, userId: r.user_id, kind: r.kind, name: r.name, createdAt: r.created_at, lastSeenAt: r.last_seen_at, revokedAt: r.revoked_at ?? null, sessionHash: r.session_hash ?? null, macTokenHash: r.mac_token_hash ?? null });

/** Device names are user-visible labels: one line, bounded, no control characters. */
export function deviceName(raw: unknown, kind: DeviceKind): string {
  const text = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return text || (kind === 'phone' ? 'iPhone' : 'Web browser');
}

export function randomCode(): string {
  let code = '';
  while (code.length < CODE_LENGTH) {
    const byte = crypto.randomBytes(1)[0];
    // Rejection sampling keeps every character equally likely.
    if (byte < 248) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

/** Accepts "abcd-efgh", "ABCD EFGH" and similar; returns null for anything that cannot be a code. */
export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 32) return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, '');
  if (code.length !== CODE_LENGTH || [...code].some(ch => !CODE_ALPHABET.includes(ch))) return null;
  return code;
}

export const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

export function createLink(userId: string, macTokenHash: string, at = now()) {
  // A new code replaces any unused one for this account.
  db.prepare('DELETE FROM mac_link_codes WHERE expires_at<?').run(at - 24 * 3600_000);
  db.prepare('DELETE FROM mac_link_codes WHERE user_id=? AND used_at IS NULL').run(userId);
  const tokenValue = `sml_${randomToken()}`;
  for (let attempt = 0; ; attempt++) {
    const code = randomCode();
    try {
      const id = newId('mlc');
      db.prepare('INSERT INTO mac_link_codes(id,user_id,token_hash,code_hash,mac_token_hash,created_at,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, userId, sha256(tokenValue), sha256(code), macTokenHash, at, at + LINK_TTL_MS);
      return { id, token: tokenValue, code, expiresAt: at + LINK_TTL_MS };
    } catch (error) {
      if (attempt > 5) throw error;
    }
  }
}

export type LinkLookup =
  | { ok: true; id: string; userId: string; macTokenHash: string }
  | { ok: false; reason: 'unknown' | 'expired' | 'used'; userId?: string };

/** Find a link by token or code. Does not consume it. */
export function findLink(input: { token?: unknown; code?: unknown }, at = now()): LinkLookup {
  let row: any;
  if (typeof input.token === 'string' && /^sml_[A-Za-z0-9_-]{20,100}$/.test(input.token)) {
    row = db.prepare('SELECT * FROM mac_link_codes WHERE token_hash=?').get(sha256(input.token));
  } else {
    const code = normalizeCode(input.code);
    if (code) row = db.prepare('SELECT * FROM mac_link_codes WHERE code_hash=?').get(sha256(code));
  }
  if (!row) return { ok: false, reason: 'unknown' };
  if (row.used_at) return { ok: false, reason: 'used', userId: row.user_id };
  if (row.expires_at <= at) return { ok: false, reason: 'expired', userId: row.user_id };
  return { ok: true, id: row.id, userId: row.user_id, macTokenHash: row.mac_token_hash };
}

/** Single use: only the first caller wins, even when two requests race. */
export function consumeLink(id: string, at = now()): boolean {
  return db.prepare('UPDATE mac_link_codes SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>?').run(at, id, at).changes === 1;
}

export function attachLinkDevice(id: string, deviceId: string) {
  db.prepare('UPDATE mac_link_codes SET device_id=? WHERE id=?').run(deviceId, id);
}

export function activeLink(userId: string, at = now()) {
  const r = db.prepare('SELECT id, expires_at FROM mac_link_codes WHERE user_id=? AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1').get(userId, at) as { id: string; expires_at: number } | undefined;
  return r ? { id: r.id, expiresAt: r.expires_at } : null;
}

export function cancelLinks(userId: string) {
  db.prepare('DELETE FROM mac_link_codes WHERE user_id=? AND used_at IS NULL').run(userId);
}

/** Register a device (or refresh the caller's existing one). Returns the new credential, shown once. */
export function registerDevice(userId: string, kind: DeviceKind, name: string, options: { sessionHash?: string | null; macTokenHash?: string | null; replaceId?: string | null } = {}) {
  const credential = `swd_${randomToken()}`;
  const at = now();
  const existing = options.replaceId ? db.prepare('SELECT id FROM control_devices WHERE id=? AND user_id=? AND revoked_at IS NULL').get(options.replaceId, userId) as { id: string } | undefined : undefined;
  if (existing) {
    db.prepare('UPDATE control_devices SET kind=?, name=?, credential_hash=?, session_hash=COALESCE(?, session_hash), mac_token_hash=COALESCE(?, mac_token_hash), last_seen_at=? WHERE id=?')
      .run(kind, name, sha256(credential), options.sessionHash ?? null, options.macTokenHash ?? null, at, existing.id);
    return { device: getDevice(existing.id)!, credential };
  }
  const id = newId('dev');
  db.prepare('INSERT INTO control_devices(id,user_id,kind,name,credential_hash,session_hash,mac_token_hash,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, userId, kind, name, sha256(credential), options.sessionHash ?? null, options.macTokenHash ?? null, at, at);
  return { device: getDevice(id)!, credential };
}

export function getDevice(id: string): ControlDevice | null {
  const r = db.prepare('SELECT * FROM control_devices WHERE id=?').get(id);
  return r ? rowToDevice(r) : null;
}

/** The device a credential belongs to, whatever its account or state (callers decide). */
export function deviceByCredential(credential: string | undefined | null): ControlDevice | null {
  if (!credential || credential.length > 200 || !credential.startsWith('swd_')) return null;
  const r = db.prepare('SELECT * FROM control_devices WHERE credential_hash=?').get(sha256(credential));
  return r ? rowToDevice(r) : null;
}

export function touchDevice(id: string, at = now()) {
  db.prepare('UPDATE control_devices SET last_seen_at=? WHERE id=? AND last_seen_at<?').run(at, id, at - 30_000);
}

export function listDevices(userId: string): ControlDevice[] {
  return (db.prepare('SELECT * FROM control_devices WHERE user_id=? AND revoked_at IS NULL ORDER BY last_seen_at DESC').all(userId) as any[]).map(rowToDevice);
}

export function revokeDevice(userId: string, id: string, at = now()): ControlDevice | null {
  const changed = db.prepare('UPDATE control_devices SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(at, id, userId).changes;
  return changed ? getDevice(id) : null;
}

/** All of an account's devices, e.g. when its Mac is disconnected for good. */
export function revokeAllDevices(userId: string, at = now()): ControlDevice[] {
  const rows = listDevices(userId);
  db.prepare('UPDATE control_devices SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(at, userId);
  return rows;
}

// ---------- audit ----------

export type AuditAction =
  | 'link_create' | 'link_exchange' | 'device_pair' | 'device_revoke' | 'cross_account'
  | 'session_start' | 'input' | 'open_app' | 'open_url' | 'list_apps' | 'run_start' | 'run_stop'
  | 'computer_select' | 'cloud_wake' | 'remote_control' | 'takeover_done'
  | 'stop' | 'local_stop' | 'mac_resume' | 'cli_connect' | 'cli_disconnect' | 'cli_login' | 'offline_policy';
export type AuditResult = 'ok' | 'denied' | 'failed' | 'limited';

/**
 * Details are short, fixed descriptions chosen by the server (an app name, a host, a key name).
 * Typed text, URLs with paths or queries, codes, tokens and screen images are never recorded.
 */
export function audit(userId: string, action: AuditAction, result: AuditResult, device: { id: string; name: string } | null = null, detail: string | null = null, at = now()) {
  const safe = detail === null ? null : detail.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120);
  db.prepare('INSERT INTO mac_control_audit(user_id,device_id,device_name,action,result,detail,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(userId, device?.id ?? null, device?.name ?? null, action, result, safe, at);
  // Keep a bounded history per account.
  if (Math.random() < 0.02) db.prepare('DELETE FROM mac_control_audit WHERE user_id=? AND id NOT IN (SELECT id FROM mac_control_audit WHERE user_id=? ORDER BY id DESC LIMIT 2000)').run(userId, userId);
}

export function recentAudit(userId: string, limit = 20) {
  return (db.prepare('SELECT action, result, device_name, detail, created_at FROM mac_control_audit WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, Math.min(Math.max(limit, 1), 100)) as any[])
    .map(r => ({ action: r.action as AuditAction, result: r.result as AuditResult, device: r.device_name as string | null, detail: r.detail as string | null, at: r.created_at as number }));
}

// ---------- preferences ----------

export type OfflinePolicy = 'wait' | 'cloud';
export function macPreferences(userId: string): { cliOnMac: boolean; offlinePolicy: OfflinePolicy } {
  const r = db.prepare('SELECT cli_on_mac, offline_policy FROM mac_control_preferences WHERE user_id=?').get(userId) as { cli_on_mac: number; offline_policy: OfflinePolicy } | undefined;
  return { cliOnMac: r?.cli_on_mac === 1, offlinePolicy: r?.offline_policy ?? 'wait' };
}
export function setMacPreferences(userId: string, change: { cliOnMac?: boolean; offlinePolicy?: OfflinePolicy }) {
  const current = macPreferences(userId);
  const next = { ...current, ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as typeof current;
  db.prepare(`INSERT INTO mac_control_preferences(user_id,cli_on_mac,offline_policy,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET cli_on_mac=excluded.cli_on_mac, offline_policy=excluded.offline_policy, updated_at=excluded.updated_at`)
    .run(userId, Number(next.cliOnMac), next.offlinePolicy, now());
  return next;
}
