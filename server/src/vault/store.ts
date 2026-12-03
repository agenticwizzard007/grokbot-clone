import crypto from 'node:crypto';
import { db, now } from '../db.js';
import { assertTenant } from '../deployment.js';
import { currentMasterKey, newDek, openField, sealField, unwrapDek, wrapDek, VaultIntegrityError, parseTotp } from './crypto.js';
import { registerVaultSecret } from './redact.js';
import { normalizeSite } from './origin.js';

db.exec(`
CREATE TABLE IF NOT EXISTS vault_keys (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER
);
CREATE TABLE IF NOT EXISTS vault_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('login','card','note')),
  label TEXT NOT NULL,
  site_origin TEXT,
  username_hint TEXT,
  last4 TEXT,
  has_password INTEGER NOT NULL DEFAULT 0,
  has_totp INTEGER NOT NULL DEFAULT 0,
  approval TEXT NOT NULL DEFAULT 'always' CHECK(approval IN ('always','session','never')),
  sealed TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS vault_items_user ON vault_items(user_id, updated_at);
CREATE TABLE IF NOT EXISTS vault_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT,
  item_label TEXT,
  action TEXT NOT NULL CHECK(action IN ('create','update','delete','reveal','fill','denied','fill_failed','fill_blocked')),
  origin TEXT,
  bot_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vault_audit_user ON vault_audit(user_id, created_at);
CREATE TABLE IF NOT EXISTS vault_session_grants (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, item_id, bot_id)
);
`);

// Databases created by the first vault release have a narrower action CHECK. SQLite cannot alter a CHECK, so the
// audit table is rebuilt once with its rows (ids and order kept) to allow fill_failed and fill_blocked.
export function migrateVaultAudit() {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='vault_audit'").get() as { sql: string } | undefined)?.sql ?? '';
  if (sql && !sql.includes('fill_blocked')) db.transaction(() => {
    db.exec(`CREATE TABLE vault_audit_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id TEXT,
      item_label TEXT,
      action TEXT NOT NULL CHECK(action IN ('create','update','delete','reveal','fill','denied','fill_failed','fill_blocked')),
      origin TEXT,
      bot_id TEXT,
      created_at INTEGER NOT NULL
    );
    INSERT INTO vault_audit_next(id,user_id,item_id,item_label,action,origin,bot_id,created_at)
      SELECT id,user_id,item_id,item_label,action,origin,bot_id,created_at FROM vault_audit;
    DROP TABLE vault_audit;
    ALTER TABLE vault_audit_next RENAME TO vault_audit;
    CREATE INDEX IF NOT EXISTS vault_audit_user ON vault_audit(user_id, created_at);`);
  })();
}
migrateVaultAudit();

export type VaultItemType = 'login' | 'card' | 'note';
export type VaultApproval = 'always' | 'session' | 'never';
/** denied: the user declined the approval card. fill_blocked: the server refused (origin or missing approval). fill_failed: approved or allowed, but the fill did not complete. */
export type AuditAction = 'create' | 'update' | 'delete' | 'reveal' | 'fill' | 'denied' | 'fill_failed' | 'fill_blocked';

/** Secret fields per type. Each one is sealed separately with its name in the AAD. */
export const SECRET_FIELDS: Record<VaultItemType, readonly string[]> = {
  login: ['username', 'password', 'totp'],
  card: ['name', 'number', 'expiry', 'cvc'],
  note: ['note'],
};
/** Fields an agent can fill by reference. Card month and year are derived from expiry. */
export const FILL_FIELDS: Record<VaultItemType, readonly string[]> = {
  login: ['username', 'password', 'totp'],
  card: ['name', 'number', 'expiry', 'exp_month', 'exp_year', 'cvc'],
  note: [],
};

export interface VaultSecrets { username?: string; password?: string; totp?: string; name?: string; number?: string; expiry?: string; cvc?: string; note?: string }
export interface VaultItemInput { type: VaultItemType; label: string; site?: string | null; approval?: VaultApproval; secrets: VaultSecrets }
export interface VaultItemPatch { label?: string; site?: string | null; approval?: VaultApproval; secrets?: VaultSecrets }

/** Metadata only: never ciphertext or secrets. */
export interface VaultItemView {
  id: string; type: VaultItemType; label: string; site: string | null; usernameHint: string | null; last4: string | null;
  hasPassword: boolean; hasTotp: boolean; approval: VaultApproval; createdAt: number; updatedAt: number; lastUsedAt: number | null;
}

interface ItemRow {
  id: string; user_id: string; type: VaultItemType; label: string; site_origin: string | null; username_hint: string | null; last4: string | null;
  has_password: number; has_totp: number; approval: VaultApproval; sealed: string; rev: number; created_at: number; updated_at: number; last_used_at: number | null;
}

export class VaultInputError extends Error { readonly status = 400; }

export const ITEM_ID = /^[a-f0-9]{24}$/;
export const newItemId = () => crypto.randomBytes(12).toString('hex');

const VIEW_COLUMNS = 'id,type,label,site_origin,username_hint,last4,has_password,has_totp,approval,created_at,updated_at,last_used_at';
const toView = (row: Omit<ItemRow, 'sealed' | 'rev' | 'user_id'>): VaultItemView => ({
  id: row.id, type: row.type, label: row.label, site: row.site_origin, usernameHint: row.username_hint, last4: row.last4,
  hasPassword: !!row.has_password, hasTotp: !!row.has_totp, approval: row.type === 'card' ? 'always' : row.approval,
  createdAt: row.created_at, updatedAt: row.updated_at, lastUsedAt: row.last_used_at,
});

/** "al…@example.com" for emails, "al…" otherwise. Short names show only the ellipsis. */
export function maskUsername(username: string | undefined | null): string | null {
  if (!username) return null;
  const at = username.lastIndexOf('@');
  const local = at > 0 ? username.slice(0, at) : username;
  const head = local.length > 3 ? local.slice(0, 2) : '';
  return `${head}…${at > 0 ? username.slice(at) : ''}`.slice(0, 120);
}

// ---------- data keys ----------

/** Run `fn` with the user's DEK, creating it on first use and rewrapping it under the current master key. */
export function withDek<T>(userId: string, fn: (dek: Buffer) => T): T {
  assertTenant(userId);
  const master = currentMasterKey();
  let dek: Buffer | undefined;
  try {
    const row = db.prepare('SELECT key_id,wrapped_dek FROM vault_keys WHERE user_id=?').get(userId) as { key_id: string; wrapped_dek: string } | undefined;
    if (!row) {
      dek = newDek();
      db.prepare('INSERT INTO vault_keys(user_id,key_id,wrapped_dek,created_at) VALUES(?,?,?,?)').run(userId, master.id, wrapDek(master, userId, dek), now());
    } else {
      dek = unwrapDek(userId, row.key_id, row.wrapped_dek);
      // Lazy rotation: a DEK still wrapped by a previous master key is rewrapped on first use.
      if (row.key_id !== master.id) db.prepare('UPDATE vault_keys SET key_id=?,wrapped_dek=?,rotated_at=? WHERE user_id=? AND key_id=?').run(master.id, wrapDek(master, userId, dek), now(), userId, row.key_id);
    }
    return fn(dek);
  } finally {
    master.key.fill(0);
    dek?.fill(0);
  }
}

/** Rewrap every DEK not wrapped by the current master key. Item ciphertext is untouched. */
export function rotateVaultKeys(): { rewrapped: number; failed: number; current: string } {
  const master = currentMasterKey();
  let rewrapped = 0, failed = 0;
  try {
    const rows = db.prepare('SELECT user_id,key_id,wrapped_dek FROM vault_keys WHERE key_id<>?').all(master.id) as { user_id: string; key_id: string; wrapped_dek: string }[];
    for (const row of rows) {
      let dek: Buffer | undefined;
      try {
        dek = unwrapDek(row.user_id, row.key_id, row.wrapped_dek);
        db.prepare('UPDATE vault_keys SET key_id=?,wrapped_dek=?,rotated_at=? WHERE user_id=? AND key_id=?').run(master.id, wrapDek(master, row.user_id, dek), now(), row.user_id, row.key_id);
        rewrapped++;
      } catch { failed++; } finally { dek?.fill(0); }
    }
    return { rewrapped, failed, current: master.id };
  } finally { master.key.fill(0); }
}

// ---------- validation ----------

const LIMITS = { label: 120, username: 320, password: 1024, totp: 512, name: 120, number: 23, expiry: 7, cvc: 4, note: 10_000 } as const;
const clean = (value: unknown) => typeof value === 'string' ? value : undefined;

function validateSecrets(type: VaultItemType, secrets: VaultSecrets, requireCore: boolean): VaultSecrets {
  const out: VaultSecrets = {};
  for (const field of SECRET_FIELDS[type]) {
    const value = clean((secrets as Record<string, unknown>)[field]);
    if (value === undefined) continue;
    const limit = LIMITS[field as keyof typeof LIMITS];
    if (value.length > limit) throw new VaultInputError(`${field} is too long (max ${limit} characters).`);
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value) && field !== 'note') throw new VaultInputError(`${field} contains control characters.`);
    (out as Record<string, string>)[field] = value;
  }
  if (type === 'card') {
    if (out.number !== undefined && out.number !== '') {
      const digits = out.number.replace(/[\s-]/g, '');
      if (!/^\d{12,19}$/.test(digits)) throw new VaultInputError('Card number must have 12 to 19 digits.');
      out.number = digits;
    }
    if (out.expiry !== undefined && out.expiry !== '' && !/^(0[1-9]|1[0-2])\/(\d{2}|\d{4})$/.test(out.expiry)) throw new VaultInputError('Expiry must look like MM/YY.');
    if (out.cvc !== undefined && out.cvc !== '' && !/^\d{3,4}$/.test(out.cvc)) throw new VaultInputError('CVC must be 3 or 4 digits.');
  }
  if (type === 'login' && out.totp) {
    try { parseTotp(out.totp).secret.fill(0); } catch { throw new VaultInputError('The authenticator key must be a base32 secret or an otpauth://totp link.'); }
  }
  if (requireCore && type === 'login' && !out.password) throw new VaultInputError('A login needs a password.');
  if (requireCore && type === 'note' && !out.note) throw new VaultInputError('A secure note needs text.');
  return out;
}

function validateLabel(label: unknown): string {
  if (typeof label !== 'string') throw new VaultInputError('A label is required.');
  const trimmed = label.trim().replace(/[\u0000-\u001F\u007F]/g, '');
  if (!trimmed) throw new VaultInputError('A label is required.');
  if (trimmed.length > LIMITS.label) throw new VaultInputError(`Label is too long (max ${LIMITS.label} characters).`);
  return trimmed;
}

function siteFor(type: VaultItemType, site: string | null | undefined): string | null {
  if (site === undefined || site === null || site.trim() === '') {
    if (type === 'login') throw new VaultInputError('A login needs a website.');
    return null;
  }
  const normalized = normalizeSite(site);
  if (!normalized) throw new VaultInputError('Enter a website like example.com or https://example.com.');
  return normalized;
}

// ---------- items ----------

function sealAll(dek: Buffer, userId: string, itemId: string, rev: number, type: VaultItemType, secrets: VaultSecrets): string {
  const sealed: Record<string, string> = {};
  for (const field of SECRET_FIELDS[type]) {
    const value = (secrets as Record<string, string | undefined>)[field];
    if (value) sealed[field] = sealField(dek, userId, itemId, field, rev, value);
  }
  return JSON.stringify(sealed);
}

function openAll(dek: Buffer, row: ItemRow): VaultSecrets {
  let sealed: Record<string, unknown>;
  try { sealed = JSON.parse(row.sealed); } catch { throw new VaultIntegrityError(); }
  const out: VaultSecrets = {};
  for (const field of SECRET_FIELDS[row.type]) {
    const value = sealed[field];
    if (typeof value === 'string') (out as Record<string, string>)[field] = openField(dek, row.user_id, row.id, field, row.rev, value);
  }
  return out;
}

function metadata(type: VaultItemType, secrets: VaultSecrets) {
  return {
    username_hint: type === 'login' ? maskUsername(secrets.username) : null,
    last4: type === 'card' && secrets.number ? secrets.number.slice(-4) : null,
    has_password: type === 'login' && secrets.password ? 1 : 0,
    has_totp: type === 'login' && secrets.totp ? 1 : 0,
  };
}

export function createItem(userId: string, input: VaultItemInput): VaultItemView {
  assertTenant(userId);
  if (!['login', 'card', 'note'].includes(input.type)) throw new VaultInputError('Choose login, card or secure note.');
  const label = validateLabel(input.label);
  const site = siteFor(input.type, input.site);
  const secrets = validateSecrets(input.type, input.secrets ?? {}, true);
  const approval: VaultApproval = input.type === 'card' ? 'always' : input.approval ?? 'always';
  const id = newItemId(), at = now();
  withDek(userId, dek => {
    const meta = metadata(input.type, secrets);
    db.prepare(`INSERT INTO vault_items(id,user_id,type,label,site_origin,username_hint,last4,has_password,has_totp,approval,sealed,rev,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(id, userId, input.type, label, site, meta.username_hint, meta.last4, meta.has_password, meta.has_totp, approval, sealAll(dek, userId, id, 1, input.type, secrets), at, at);
  });
  audit(userId, id, label, 'create');
  return getItem(userId, id)!;
}

/** Scoped by user: another user's id behaves exactly like a missing id. */
export function getItem(userId: string, id: string): VaultItemView | null {
  if (!ITEM_ID.test(id)) return null;
  const row = db.prepare(`SELECT ${VIEW_COLUMNS} FROM vault_items WHERE id=? AND user_id=?`).get(id, userId) as ItemRow | undefined;
  return row ? toView(row) : null;
}

export function listItems(userId: string): VaultItemView[] {
  assertTenant(userId);
  return (db.prepare(`SELECT ${VIEW_COLUMNS} FROM vault_items WHERE user_id=? ORDER BY label COLLATE NOCASE, created_at LIMIT 2000`).all(userId) as ItemRow[]).map(toView);
}

/** Transfer vault items within the verified account merge transaction. */
export function transferVaultItems(source: string, target: string): void {
  if (!db.inTransaction) throw new Error('Vault transfer requires a transaction.');
  const items = db.prepare('SELECT * FROM vault_items WHERE user_id=? ORDER BY created_at,id').all(source) as ItemRow[];
  if (!items.length) return;
  if (!db.prepare('SELECT 1 FROM vault_keys WHERE user_id=?').get(source)) throw new VaultIntegrityError();

  const labelExists = db.prepare('SELECT 1 FROM vault_items WHERE user_id=? AND label=? COLLATE NOCASE AND site_origin IS ? LIMIT 1');
  const update = db.prepare('UPDATE vault_items SET user_id=?,label=?,sealed=?,rev=? WHERE id=? AND user_id=? AND rev=?');
  withDek(source, sourceDek => withDek(target, targetDek => {
    for (const item of items) {
      const fields: unknown = JSON.parse(item.sealed);
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new VaultIntegrityError();
      const rev = item.rev + 1;
      const sealed: Record<string, string> = {};
      for (const [field, ciphertext] of Object.entries(fields)) {
        if (!SECRET_FIELDS[item.type].includes(field) || typeof ciphertext !== 'string') throw new VaultIntegrityError();
        const value = openField(sourceDek, source, item.id, field, item.rev, ciphertext);
        sealed[field] = sealField(targetDek, target, item.id, field, rev, value);
      }
      if ((item.type === 'login' && !sealed.password) || (item.type === 'note' && !sealed.note) ||
          (item.has_totp && !sealed.totp) || (item.last4 && !sealed.number) || (item.username_hint && !sealed.username)) {
        throw new VaultIntegrityError();
      }

      let label = item.label;
      for (let copy = 2; labelExists.get(target, label, item.site_origin); copy++) {
        const suffix = ` (${copy})`;
        label = item.label.slice(0, LIMITS.label - suffix.length).trimEnd() + suffix;
      }
      if (!update.run(target, label, JSON.stringify(sealed), rev, item.id, source, item.rev).changes) {
        throw new VaultIntegrityError();
      }
    }
  }));
}

export function updateItem(userId: string, id: string, patch: VaultItemPatch): VaultItemView | null {
  if (!ITEM_ID.test(id)) return null;
  const row = db.prepare('SELECT * FROM vault_items WHERE id=? AND user_id=?').get(id, userId) as ItemRow | undefined;
  if (!row) return null;
  const label = patch.label === undefined ? row.label : validateLabel(patch.label);
  const site = patch.site === undefined ? row.site_origin : siteFor(row.type, patch.site);
  const approval: VaultApproval = row.type === 'card' ? 'always' : patch.approval ?? row.approval;
  const changes = patch.secrets ? validateSecrets(row.type, patch.secrets, false) : {};
  withDek(userId, dek => {
    const merged = { ...openAll(dek, row) } as Record<string, string | undefined>;
    // An empty string clears an optional field; omitted fields keep their value.
    for (const [field, value] of Object.entries(changes)) merged[field] = value === '' ? undefined : value;
    if (row.type === 'login' && !merged.password) throw new VaultInputError('A login needs a password.');
    if (row.type === 'note' && !merged.note) throw new VaultInputError('A secure note needs text.');
    const rev = row.rev + 1, meta = metadata(row.type, merged as VaultSecrets);
    const result = db.prepare(`UPDATE vault_items SET label=?,site_origin=?,approval=?,username_hint=?,last4=?,has_password=?,has_totp=?,sealed=?,rev=?,updated_at=?
      WHERE id=? AND user_id=? AND rev=?`).run(label, site, approval, meta.username_hint, meta.last4, meta.has_password, meta.has_totp, sealAll(dek, userId, id, rev, row.type, merged as VaultSecrets), rev, now(), id, userId, row.rev);
    if (!result.changes) throw new VaultInputError('This item changed. Reload and try again.');
  });
  // A changed site or approval setting withdraws "once per session" grants.
  db.prepare('DELETE FROM vault_session_grants WHERE user_id=? AND item_id=?').run(userId, id);
  audit(userId, id, label, 'update');
  return getItem(userId, id);
}

export function deleteItem(userId: string, id: string): boolean {
  if (!ITEM_ID.test(id)) return false;
  const row = db.prepare('SELECT label FROM vault_items WHERE id=? AND user_id=?').get(id, userId) as { label: string } | undefined;
  if (!row) return false;
  db.prepare('DELETE FROM vault_items WHERE id=? AND user_id=?').run(id, userId);
  audit(userId, id, row.label, 'delete');
  return true;
}

/** Decrypt all secret fields for the owner. Registers each value with the redactor. */
export function revealItem(userId: string, id: string): (VaultSecrets & { id: string }) | null {
  if (!ITEM_ID.test(id)) return null;
  const row = db.prepare('SELECT * FROM vault_items WHERE id=? AND user_id=?').get(id, userId) as ItemRow | undefined;
  if (!row) return null;
  const secrets = withDek(userId, dek => openAll(dek, row));
  for (const [field, value] of Object.entries(secrets)) if (value && field !== 'note') registerVaultSecret(value, `vault_${id}_${field}`);
  audit(userId, id, row.label, 'reveal');
  return { id, ...secrets };
}

export interface FillItem { id: string; type: VaultItemType; label: string; site: string | null; approval: VaultApproval }

export function fillItem(userId: string, id: string): FillItem | null {
  if (!ITEM_ID.test(id)) return null;
  const row = db.prepare('SELECT id,type,label,site_origin,approval FROM vault_items WHERE id=? AND user_id=?').get(id, userId) as ItemRow | undefined;
  return row ? { id: row.id, type: row.type, label: row.label, site: row.site_origin, approval: row.type === 'card' ? 'always' : row.approval } : null;
}

/** Decrypt the one secret a fill needs. Never returned to the model; the caller types it and discards it. */
export function fillSecret(userId: string, id: string, field: string): string | null {
  if (!ITEM_ID.test(id)) return null;
  const row = db.prepare('SELECT * FROM vault_items WHERE id=? AND user_id=?').get(id, userId) as ItemRow | undefined;
  if (!row || !FILL_FIELDS[row.type].includes(field)) return null;
  const source = field === 'exp_month' || field === 'exp_year' ? 'expiry' : field;
  let sealed: Record<string, unknown>;
  try { sealed = JSON.parse(row.sealed); } catch { throw new VaultIntegrityError(); }
  const ciphertext = sealed[source];
  if (typeof ciphertext !== 'string') return null;
  const value = withDek(userId, dek => openField(dek, userId, id, source, row.rev, ciphertext));
  if (field === 'exp_month') return value.slice(0, 2);
  if (field === 'exp_year') { const year = value.slice(3); return year.length === 2 ? `20${year}` : year; }
  return value;
}

export function touchItem(userId: string, id: string) {
  db.prepare('UPDATE vault_items SET last_used_at=? WHERE id=? AND user_id=?').run(now(), id, userId);
}

// ---------- audit ----------

export function audit(userId: string, itemId: string | null, label: string | null, action: AuditAction, origin?: string | null, botId?: string | null) {
  db.prepare('INSERT INTO vault_audit(user_id,item_id,item_label,action,origin,bot_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(userId, itemId, label?.slice(0, 120) ?? null, action, origin?.slice(0, 300) ?? null, botId ?? null, now());
}

export function listAudit(userId: string, limit = 100) {
  assertTenant(userId);
  return (db.prepare(`SELECT a.id,a.item_id,a.item_label,a.action,a.origin,a.bot_id,b.name AS bot_name,a.created_at FROM vault_audit a
    LEFT JOIN bots b ON b.id=a.bot_id AND b.user_id=a.user_id WHERE a.user_id=? ORDER BY a.created_at DESC, a.id DESC LIMIT ?`).all(userId, Math.max(1, Math.min(500, limit))) as any[])
    .map(row => ({ id: row.id, itemId: row.item_id, label: row.item_label, action: row.action, origin: row.origin, botId: row.bot_id, botName: row.bot_name ?? null, createdAt: row.created_at }));
}

// ---------- approvals ----------

const SESSION_GRANT_MS = 8 * 3600_000;

export function hasSessionGrant(userId: string, itemId: string, botId: string, origin: string | null): boolean {
  if (!origin) return false;
  return !!db.prepare('SELECT 1 FROM vault_session_grants WHERE user_id=? AND item_id=? AND bot_id=? AND origin=? AND expires_at>?').get(userId, itemId, botId, origin, now());
}
export function grantSession(userId: string, itemId: string, botId: string, origin: string) {
  db.prepare('INSERT OR REPLACE INTO vault_session_grants(user_id,item_id,bot_id,origin,expires_at) VALUES(?,?,?,?,?)').run(userId, itemId, botId, origin, now() + SESSION_GRANT_MS);
}
