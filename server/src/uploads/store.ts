import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import type { AttachmentRef } from '../types.js';
import { MAX_ATTACHMENTS, MAX_USER_UPLOAD_BYTES, PENDING_UPLOAD_TTL_MS, QUOTA_FULL, checkUpload, sanitizeFilename, extensionOf, type UploadKind } from './policy.js';

db.exec(`CREATE TABLE IF NOT EXISTS chat_uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  message_seq INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS chat_uploads_user ON chat_uploads(user_id, status);
CREATE INDEX IF NOT EXISTS chat_uploads_expiry ON chat_uploads(status, expires_at);`);

export class UploadError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 | 415 | 507 = 400) { super(message); this.name = 'UploadError'; }
}

interface UploadRow { id: string; user_id: string; bot_id: string; filename: string; mime_type: string; kind: UploadKind; size: number; sha256: string;
  status: 'pending' | 'sent'; message_seq: number | null; created_at: number; expires_at: number | null; sent_at: number | null }

export interface Upload { id: string; botId: string; filename: string; mimeType: string; kind: UploadKind; size: number; sha256: string;
  status: 'pending' | 'sent'; createdAt: number; expiresAt: number | null; contentUrl: string; thumbnailUrl: string | null }

const view = (u: UploadRow): Upload => ({ id: u.id, botId: u.bot_id, filename: u.filename, mimeType: u.mime_type, kind: u.kind, size: u.size, sha256: u.sha256,
  status: u.status, createdAt: u.created_at, expiresAt: u.expires_at, contentUrl: `/api/uploads/${u.id}/content`,
  thumbnailUrl: u.kind === 'image' ? `/api/uploads/${u.id}/thumbnail` : null });
export const attachmentRef = (u: Upload): AttachmentRef => ({ id: u.id, name: u.filename, mimeType: u.mimeType, size: u.size, kind: u.kind === 'image' ? 'image' : 'file' });

const ID = /^upl_[A-Za-z0-9_-]{8,40}$/;
export const isUploadId = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Uploads live beside Bot files on the same volume, in a folder no Bot id can name. */
export const uploadsDir = () => path.join(env.filesDir, '.uploads');
function directory(create: boolean): number {
  if (create) fs.mkdirSync(uploadsDir(), { recursive: true, mode: 0o700 });
  return fs.openSync(uploadsDir(), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
}
function writeBlob(name: string, data: Buffer) {
  const dir = directory(true);
  try {
    const fd = fs.openSync(`/proc/self/fd/${dir}/${name}`, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } finally { fs.closeSync(dir); }
}
function removeBlob(name: string) {
  try { fs.rmSync(path.join(uploadsDir(), name), { force: true }); } catch { /* already gone */ }
}

function row(userId: string, id: string): UploadRow {
  const u = isUploadId(id) ? db.prepare('SELECT * FROM chat_uploads WHERE id=? AND user_id=?').get(id, userId) as UploadRow | undefined : undefined;
  // Another account's upload, an expired one and a made-up id all look the same.
  if (!u || (u.status === 'pending' && u.expires_at !== null && u.expires_at <= now())) throw new UploadError('Not found.', 404);
  return u;
}
const ownsBot = (userId: string, botId: string) => !!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(botId, userId);

export function usedBytes(userId: string) {
  return (db.prepare('SELECT COALESCE(SUM(size),0) AS n FROM chat_uploads WHERE user_id=?').get(userId) as { n: number }).n;
}

/** Store an upload for a Bot the user owns. It stays unsent (and expires) until a message claims it. */
export function createUpload(input: { userId: string; botId: string; filename: string; data: Buffer }): Upload {
  if (!ownsBot(input.userId, input.botId)) throw new UploadError('Not found.', 404);
  const checked = checkUpload(input.filename, input.data);
  if (!checked.ok) throw new UploadError(checked.error, checked.status);
  sweepExpiredUploads();
  if (usedBytes(input.userId) + input.data.length > MAX_USER_UPLOAD_BYTES) throw new UploadError(QUOTA_FULL, 507);
  let filename = sanitizeFilename(input.filename, checked.type.mimeType.split('/')[1]);
  if (checked.type.kind === 'image' && !extensionOf(filename)) filename = `${filename}.${checked.type.mimeType === 'image/jpeg' ? 'jpg' : checked.type.mimeType.split('/')[1]}`;
  const id = newId('upl'), created = now();
  writeBlob(id, input.data);
  try {
    db.prepare('INSERT INTO chat_uploads(id,user_id,bot_id,filename,mime_type,kind,size,sha256,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, input.userId, input.botId, filename, checked.type.mimeType, checked.type.kind, input.data.length, hash(input.data), 'pending', created, created + PENDING_UPLOAD_TTL_MS);
  } catch (error) { removeBlob(id); throw error; }
  return getUpload(input.userId, id);
}

export const getUpload = (userId: string, id: string): Upload => view(row(userId, id));

export function readUpload(userId: string, id: string): { upload: Upload; data: Buffer } {
  const u = row(userId, id);
  const data = readBlob(u);
  if (!data) throw new UploadError('This file is no longer available.', 404);
  return { upload: view(u), data };
}
function readBlob(u: UploadRow): Buffer | null {
  let dir: number | undefined, fd: number | undefined;
  try {
    dir = directory(false);
    fd = fs.openSync(`/proc/self/fd/${dir}/${u.id}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== u.size) return null;
    const data = fs.readFileSync(fd);
    return hash(data) === u.sha256 ? data : null;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); if (dir !== undefined) fs.closeSync(dir); }
}

/** Only an unsent upload can be deleted; a sent one belongs to the conversation history. */
export function deleteUpload(userId: string, id: string) {
  const u = row(userId, id);
  if (u.status !== 'pending') throw new UploadError('This file was already sent and stays with its message.', 409);
  db.prepare("DELETE FROM chat_uploads WHERE id=? AND user_id=? AND status='pending'").run(id, userId);
  removeBlob(id); removeBlob(`${id}.thumb`);
}

/** The attachments a user may put on a message to this Bot, in order. Must run inside the message transaction. */
export function claimUploads(userId: string, botId: string, ids: string[], messageSeq: () => number): AttachmentRef[] {
  if (ids.length > MAX_ATTACHMENTS) throw new UploadError('You can attach up to 10 files to one message.');
  if (new Set(ids).size !== ids.length) throw new UploadError('The same file is attached twice.');
  const uploads = ids.map(id => {
    let u: UploadRow;
    try { u = row(userId, id); } catch { throw new UploadError('An attachment is no longer available. Remove it and attach the file again.', 404); }
    if (u.bot_id !== botId) throw new UploadError('An attachment is no longer available. Remove it and attach the file again.', 404);
    if (u.status !== 'pending') throw new UploadError('An attachment was already sent. Attach the file again.', 409);
    return u;
  });
  const seq = messageSeq(), sent = now();
  const update = db.prepare("UPDATE chat_uploads SET status='sent', message_seq=?, sent_at=?, expires_at=NULL WHERE id=? AND user_id=? AND status='pending'");
  for (const u of uploads) if (update.run(seq, sent, u.id, userId).changes !== 1) throw new UploadError('An attachment changed while sending. Try again.', 409);
  return uploads.map(u => attachmentRef(view({ ...u, status: 'sent' })));
}

/** Uploads a turn may read: the Bot owner's own, sent ones. Missing ids come back as null. */
export function uploadsForTurn(userId: string, ids: string[]): ({ upload: Upload; data: Buffer } | { id: string; missing: true })[] {
  return ids.slice(0, MAX_ATTACHMENTS).map(id => {
    const u = isUploadId(id) ? db.prepare("SELECT * FROM chat_uploads WHERE id=? AND user_id=? AND status='sent'").get(id, userId) as UploadRow | undefined : undefined;
    const data = u && readBlob(u);
    return u && data ? { upload: view(u), data } : { id, missing: true as const };
  });
}

export function thumbnailPath(id: string) { return path.join(uploadsDir(), `${id}.thumb`); }

let lastSweep = 0;
/** Remove expired unsent uploads, and blobs whose row is gone (a deleted Bot or account). */
export function sweepExpiredUploads(force = false) {
  const t = now();
  if (!force && t - lastSweep < 60_000) return 0;
  lastSweep = t;
  const expired = db.prepare("SELECT id FROM chat_uploads WHERE status='pending' AND expires_at IS NOT NULL AND expires_at <= ?").all(t) as { id: string }[];
  const remove = db.prepare("DELETE FROM chat_uploads WHERE id=? AND status='pending'");
  for (const { id } of expired) { remove.run(id); removeBlob(id); removeBlob(`${id}.thumb`); }
  try {
    const known = db.prepare('SELECT 1 FROM chat_uploads WHERE id=?');
    for (const entry of fs.readdirSync(uploadsDir(), { withFileTypes: true })) {
      const id = entry.name.replace(/\.thumb$/, '');
      if (!entry.isFile() || !isUploadId(id) || known.get(id)) continue;
      const stat = fs.statSync(path.join(uploadsDir(), entry.name));
      if (t - stat.mtimeMs > 60 * 60 * 1000) removeBlob(entry.name);
    }
  } catch { /* no uploads yet */ }
  return expired.length;
}

let sweeper: NodeJS.Timeout | undefined;
export function startUploadSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => { try { sweepExpiredUploads(true); } catch (error) { console.warn('[uploads] sweep failed', (error as Error).name); } }, 30 * 60 * 1000);
  sweeper.unref();
}
