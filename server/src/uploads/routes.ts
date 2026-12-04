import fs from 'node:fs';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { db } from '../db.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { computers, ComputerError } from '../computers/index.js';
import { thumbnail } from './images.js';
import { MAX_UPLOAD_BYTES, TOO_LARGE, checkUpload, libraryFilename } from './policy.js';
import { UploadError, createUpload, deleteUpload, getUpload, readUpload, thumbnailPath } from './store.js';

/**
 * Chat attachments and Bot Library uploads. These are the only API routes that take file bodies, so the
 * 20 MB limit is mounted here and not on the JSON routes (see security/body-limits.ts).
 * Every read is scoped to the signed-in user: another account's id answers 404, the same as a missing one.
 */
export const uploadsApi = new Hono<AuthVars>();
uploadsApi.use('*', requireUser);
const uploadLimit = bodyLimit({ maxSize: MAX_UPLOAD_BYTES + 256 * 1024, onError: c => c.json({ error: TOO_LARGE }, 413) });

uploadsApi.onError((error, c) => {
  if (error instanceof UploadError) return c.json({ error: error.message }, error.status);
  if (error instanceof ComputerError) return c.json({ error: error.message.slice(0, 300) }, error.status as 400);
  console.warn('[uploads] request failed', error.name);
  return c.json({ error: 'Upload failed. Try again.' }, 500);
});

const ownsBot = (userId: string, botId: unknown): botId is string => typeof botId === 'string' && !!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(botId, userId);

async function formFile(c: Context): Promise<{ file: File; form: FormData }> {
  if (!/^multipart\/form-data/i.test(c.req.header('content-type') ?? '')) throw new UploadError('Send the file as multipart form data.', 400);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!form || !file || typeof file === 'string') throw new UploadError('Choose a file to upload.', 400);
  if (file.size > MAX_UPLOAD_BYTES) throw new UploadError(TOO_LARGE, 413);
  return { file, form };
}

const disposition = (kind: 'inline' | 'attachment', name: string) =>
  `${kind}; filename="${name.replace(/[^A-Za-z0-9._ -]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, s => `%${s.charCodeAt(0).toString(16)}`)}`;
const SAFE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const fileHeaders = (type: string, length: number, contentDisposition: string) => ({
  'Content-Type': type, 'Content-Length': String(length), 'Content-Disposition': contentDisposition,
  'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
  // Content never changes for an id; reads stay private to this browser.
  'Cache-Control': 'private, max-age=86400, immutable', 'Cross-Origin-Resource-Policy': 'same-origin',
});

uploadsApi.post('/', uploadLimit, async c => {
  const userId = c.get('user').id;
  const { file, form } = await formFile(c);
  const botId = form.get('botId');
  if (!ownsBot(userId, botId)) throw new UploadError('Not found.', 404);
  const upload = createUpload({ userId, botId, filename: file.name, data: Buffer.from(await file.arrayBuffer()) });
  return c.json({ upload }, 201);
});

uploadsApi.get('/:id', c => c.json({ upload: getUpload(c.get('user').id, c.req.param('id')) }));

/** Images may show inline with their exact sniffed type; every other file is a download. */
uploadsApi.get('/:id/content', c => {
  const { upload, data } = readUpload(c.get('user').id, c.req.param('id'));
  const inline = SAFE_IMAGE.has(upload.mimeType) && c.req.query('download') !== '1';
  return c.body(new Uint8Array(data), 200, fileHeaders(inline ? upload.mimeType : 'application/octet-stream', data.length, disposition(inline ? 'inline' : 'attachment', upload.filename)));
});

uploadsApi.get('/:id/thumbnail', async c => {
  const { upload, data } = readUpload(c.get('user').id, c.req.param('id'));
  if (upload.kind !== 'image') throw new UploadError('Not found.', 404);
  const cached = thumbnailPath(upload.id);
  let preview: { data: Buffer; mimeType: string } | null = null;
  try {
    const stored = fs.readFileSync(cached);
    preview = { data: stored, mimeType: stored[0] === 0xff ? 'image/jpeg' : 'image/png' };
  } catch {
    preview = upload.size > 256 * 1024 ? await thumbnail(data, upload.mimeType) : null;
    if (preview) try { fs.writeFileSync(cached, preview.data, { mode: 0o600, flag: 'wx' }); } catch { /* another request wrote it */ }
  }
  const body = preview ?? { data, mimeType: upload.mimeType };
  return c.body(new Uint8Array(body.data), 200, fileHeaders(body.mimeType, body.data.length, disposition('inline', upload.filename)));
});

uploadsApi.delete('/:id', c => { deleteUpload(c.get('user').id, c.req.param('id')); return c.json({ ok: true }); });

/** A Library folder path inside the Bot's files. The virtual Setup folder is read only. */
function libraryFolder(raw: unknown): string | null {
  const value = typeof raw === 'string' ? raw.trim().replace(/^\/+|\/+$/g, '') : '';
  if (!value) return '';
  if (value.length > 400 || value.split('/').some(s => !/^[A-Za-z0-9._ -]{1,120}$/.test(s) || s === '.' || s === '..') || value.split('/')[0] === 'Setup') return null;
  return value;
}

/** Upload into a Bot's Library (its computer files). The same size and type rules as chat attachments. */
uploadsApi.post('/library/:botId', uploadLimit, async c => {
  const userId = c.get('user').id, botId = c.req.param('botId');
  if (!ownsBot(userId, botId)) throw new UploadError('Not found.', 404);
  const { file, form } = await formFile(c);
  const folder = libraryFolder(form.get('path'));
  if (folder === null) throw new UploadError('Files cannot be uploaded to this folder.', 400);
  if (/\s/.test(folder) && computers.kind === 'orgo') throw new UploadError('Files cannot be uploaded to this folder.', 400);
  const data = Buffer.from(await file.arrayBuffer());
  const checked = checkUpload(file.name, data);
  if (!checked.ok) throw new UploadError(checked.error, checked.status);
  const listing = await computers.files.list(userId, botId, folder, false);
  if (listing.status === 'asleep') throw new UploadError('The computer is asleep. Wake it, then upload again.', 409);
  if (listing.status !== 'ok') throw new UploadError('Could not reach the computer. Refresh and try again.', 409);
  const taken = new Set(listing.files.map(f => f.name));
  const base = libraryFilename(file.name), dot = base.lastIndexOf('.');
  let name = base;
  for (let n = 2; taken.has(name) && n < 1000; n++) name = dot > 0 ? `${base.slice(0, dot)}-${n}${base.slice(dot)}` : `${base}-${n}`;
  const saved = await computers.files.save(userId, botId, folder ? `${folder}/${name}` : name, data);
  return c.json({ file: { name, size: data.length, path: folder ? `${folder}/${name}` : name, savedAt: saved } }, 201);
});
