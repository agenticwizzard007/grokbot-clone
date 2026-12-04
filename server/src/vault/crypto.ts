import crypto from 'node:crypto';
import { isTenant, tenantId } from '../deployment.js';
import { tenantDataKey } from '../security/secrets.js';

/**
 * Vault envelope encryption.
 *
 * - Each user has a random 32-byte data key (DEK). It is stored only wrapped (AES-256-GCM) by a master key,
 *   together with the master key id, so the master key can rotate without touching item ciphertext.
 * - Every secret item field is sealed separately with the DEK. Its AAD binds the user id, the item id, the field
 *   name and the item revision, so moving ciphertext to another user, item, field or an older revision fails.
 * - The master key comes from VAULT_MASTER_KEY (base64, 32 bytes) with id VAULT_MASTER_KEY_ID (default "v1").
 *   Older keys stay readable through VAULT_MASTER_KEYS_PREVIOUS ({"id":"base64",...}). In tenant mode without
 *   VAULT_MASTER_KEY the master key is derived from the tenant data key file with HKDF and a vault info string.
 * - With no key at all the vault is unavailable (VaultUnavailable, HTTP 503). There is no plaintext fallback.
 */

export class VaultUnavailable extends Error {
  readonly status = 503;
  constructor() { super('Vault is not configured'); this.name = 'VaultUnavailable'; }
}
/** Ciphertext failed authentication: tampered, swapped between users/items/fields, or the wrong key. */
export class VaultIntegrityError extends Error {
  constructor() { super('Vault data failed an integrity check.'); this.name = 'VaultIntegrityError'; }
}

export const VAULT_FORMAT = 1;
const FIELD_PREFIX = 'vault1:';
const KEY_ID = /^[A-Za-z0-9._-]{1,32}$/;
const TENANT_KEY_ID = 'tenant-v1';
const TENANT_INFO = 'swarm-vault-master-key-v1';

export interface MasterKey { id: string; key: Buffer }

function decodeKey(value: string, name: string): Buffer {
  const key = Buffer.from(value.trim(), 'base64');
  if (key.length !== 32) {
    key.fill(0);
    // Never echo the configured value.
    console.error(`[vault] ${name} must be base64 for exactly 32 bytes; the vault is disabled.`);
    throw new VaultUnavailable();
  }
  return key;
}

function keyId(value: string | undefined, fallback: string): string {
  const id = value?.trim() || fallback;
  if (!KEY_ID.test(id)) { console.error('[vault] VAULT_MASTER_KEY_ID must match [A-Za-z0-9._-]{1,32}; the vault is disabled.'); throw new VaultUnavailable(); }
  return id;
}

/** The current master key. The caller must zero `key` after use. */
export function currentMasterKey(): MasterKey {
  const configured = process.env.VAULT_MASTER_KEY;
  if (configured && configured.trim()) return { id: keyId(process.env.VAULT_MASTER_KEY_ID, 'v1'), key: decodeKey(configured, 'VAULT_MASTER_KEY') };
  if (isTenant && process.env.TENANT_DATA_KEY_FILE) {
    let base: Buffer;
    try { base = tenantDataKey(); } catch { throw new VaultUnavailable(); }
    try { return { id: TENANT_KEY_ID, key: Buffer.from(crypto.hkdfSync('sha256', base, Buffer.from(tenantId), TENANT_INFO, 32)) }; }
    finally { base.fill(0); }
  }
  throw new VaultUnavailable();
}

/** A master key by id: the current key, a previous key, or the tenant-derived key. The caller must zero it. */
export function masterKeyById(id: string): Buffer {
  const current = currentMasterKey();
  if (current.id === id) return current.key;
  current.key.fill(0);
  if (id === TENANT_KEY_ID && isTenant && process.env.TENANT_DATA_KEY_FILE) {
    // A tenant that later configures VAULT_MASTER_KEY can still unwrap and rewrap its tenant-derived DEKs.
    const base = tenantDataKey();
    try { return Buffer.from(crypto.hkdfSync('sha256', base, Buffer.from(tenantId), TENANT_INFO, 32)); } finally { base.fill(0); }
  }
  const previous = previousKeys();
  const value = previous[id];
  if (!value) throw new VaultIntegrityError();
  return decodeKey(value, `VAULT_MASTER_KEYS_PREVIOUS.${id}`);
}

function previousKeys(): Record<string, string> {
  const raw = process.env.VAULT_MASTER_KEYS_PREVIOUS;
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    return Object.fromEntries(Object.entries(parsed).filter(([id, value]) => KEY_ID.test(id) && typeof value === 'string')) as Record<string, string>;
  } catch {
    console.error('[vault] VAULT_MASTER_KEYS_PREVIOUS must be a JSON object of key id to base64 key; previous keys are ignored.');
    return {};
  }
}

/** True when a master key is available. Never throws. */
export function vaultConfigured(): boolean {
  try { currentMasterKey().key.fill(0); return true; } catch { return false; }
}

function seal(key: Buffer, aad: Buffer, clear: Buffer): string {
  if (key.length !== 32) throw new VaultIntegrityError();
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(clear), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function open(key: Buffer, aad: Buffer, sealed: string): Buffer {
  try {
    const bytes = Buffer.from(sealed, 'base64url');
    if (key.length !== 32 || bytes.length < 28) throw new Error('short');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    decipher.setAAD(aad);
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  } catch { throw new VaultIntegrityError(); }
}

const dekAad = (userId: string, keyId: string) => Buffer.from(JSON.stringify(['swarm-vault-dek', userId, keyId, VAULT_FORMAT]));
export const fieldAad = (userId: string, itemId: string, field: string, revision: number) =>
  Buffer.from(JSON.stringify(['swarm-vault-item', userId, itemId, field, revision, VAULT_FORMAT]));

/** Wrap a DEK with a master key. */
export function wrapDek(master: MasterKey, userId: string, dek: Buffer): string {
  return seal(master.key, dekAad(userId, master.id), dek);
}

/** Unwrap a DEK that was wrapped with master key `keyId`. The caller must zero the result. */
export function unwrapDek(userId: string, keyId: string, wrapped: string): Buffer {
  const master = masterKeyById(keyId);
  try {
    const dek = open(master, dekAad(userId, keyId), wrapped);
    if (dek.length !== 32) { dek.fill(0); throw new VaultIntegrityError(); }
    return dek;
  } finally { master.fill(0); }
}

export function newDek(): Buffer { return crypto.randomBytes(32); }

/** Seal one secret field value. */
export function sealField(dek: Buffer, userId: string, itemId: string, field: string, revision: number, value: string): string {
  const clear = Buffer.from(value, 'utf8');
  try { return FIELD_PREFIX + seal(dek, fieldAad(userId, itemId, field, revision), clear); }
  finally { clear.fill(0); }
}

/** Open one secret field value. Throws VaultIntegrityError on any mismatch. */
export function openField(dek: Buffer, userId: string, itemId: string, field: string, revision: number, sealed: string): string {
  if (typeof sealed !== 'string' || !sealed.startsWith(FIELD_PREFIX)) throw new VaultIntegrityError();
  const clear = open(dek, fieldAad(userId, itemId, field, revision), sealed.slice(FIELD_PREFIX.length));
  try { return clear.toString('utf8'); } finally { clear.fill(0); }
}

// ---------- password generator and TOTP ----------

const LOWER = 'abcdefghijkmnopqrstuvwxyz', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ', DIGITS = '23456789', SYMBOLS = '!@#$%^&*-_=+?';

/** A uniformly random password from crypto.randomInt, with at least one character of each enabled class. */
export function generatePassword(length = 20, symbols = true): string {
  const size = Math.max(12, Math.min(128, Math.floor(length)));
  const classes = [LOWER, UPPER, DIGITS, ...(symbols ? [SYMBOLS] : [])];
  const all = classes.join('');
  for (;;) {
    const chars = Array.from({ length: size }, () => all[crypto.randomInt(all.length)]);
    if (classes.every(set => chars.some(ch => set.includes(ch)))) return chars.join('');
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export interface TotpConfig { secret: Buffer; digits: number; period: number; algorithm: 'sha1' | 'sha256' | 'sha512' }

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) throw new Error('Invalid TOTP secret.');
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/** Parse a base32 secret or an otpauth://totp/ URI. Throws a generic error that never includes the value. */
export function parseTotp(input: string): TotpConfig {
  const text = input.trim();
  if (/^otpauth:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error('Invalid TOTP secret.'); }
    if (url.hostname.toLowerCase() !== 'totp') throw new Error('Only time based (TOTP) codes are supported.');
    const digits = Number(url.searchParams.get('digits') ?? 6), period = Number(url.searchParams.get('period') ?? 30);
    const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    if (![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 10 || period > 300 || !['sha1', 'sha256', 'sha512'].includes(algorithm)) throw new Error('Unsupported TOTP settings.');
    return { secret: base32Decode(url.searchParams.get('secret') ?? ''), digits, period, algorithm: algorithm as TotpConfig['algorithm'] };
  }
  return { secret: base32Decode(text), digits: 6, period: 30, algorithm: 'sha1' };
}

/** RFC 6238 code for `at` (ms). */
export function totpCode(input: string, at = Date.now()): string {
  const config = parseTotp(input);
  try {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / config.period)));
    const mac = crypto.createHmac(config.algorithm, config.secret).update(counter).digest();
    const offset = mac[mac.length - 1] & 0x0f;
    const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
    mac.fill(0);
    return String(binary % 10 ** config.digits).padStart(config.digits, '0');
  } finally { config.secret.fill(0); }
}
