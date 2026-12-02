import '../handoffs/db.js';
import { db } from '../db.js';
import { assertTenant } from '../deployment.js';
import { redactOutputText } from '../handoffs/output.js';
import type { GalleryItem, GalleryPage, OutputGalleryRequest } from '../ui-config/gallery.js';
import { decodeEntities, documentReferences, type ImageReference } from './output-gallery-documents.js';
import {
  embeddedGalleryImage, galleryFileLimit, galleryId, imageExtension, ownedImagePath, rasterMime,
  readGalleryFile, readOwnedGalleryImage, safeGalleryImageUrl, sha256, validFilename, type GalleryFile,
} from './output-gallery-images.js';

export class GalleryError extends Error {
  constructor(message: string, readonly status: 400 | 404) { super(message); }
}

const allowedSources = new Set(['run', 'task', 'message', 'routine', 'loop_step']);
const imageMimes = "('image/png','image/jpeg','image/webp','image/gif','image/avif')";
const suffix = "lower(a.filename)";
const imageSql = `(LOWER(a.mime_type) IN ${imageMimes}
  OR ${suffix} GLOB '*.png' OR ${suffix} GLOB '*.jpg' OR ${suffix} GLOB '*.jpeg'
  OR ${suffix} GLOB '*.webp' OR ${suffix} GLOB '*.gif' OR ${suffix} GLOB '*.avif')`;
const reportSql = `(${suffix} GLOB '*.html' OR ${suffix} GLOB '*.htm' OR ${suffix} GLOB '*.md'
  OR ${suffix} GLOB '*.markdown' OR ${suffix} GLOB '*.txt')`;
const activeOutput = "NOT (o.status='superseded' AND o.summary='Deleted' AND o.manifest='[]')";
const sourceRunTitle = 'COALESCE(r.routine_name, rt.name)';
const outputColumns = `o.id AS outputId, o.title AS outputTitle, o.summary, o.source,
  t.title AS taskTitle, t.note AS taskNote, ${sourceRunTitle} AS routineName`;
const artifactColumns = `a.id, a.bot_id AS botId, b.name AS botName, a.filename, a.size, a.sha256,
  a.created_at AS createdAt, ${outputColumns}`;
const artifactsFrom = `FROM output_artifacts a JOIN bots b ON b.id=a.bot_id AND b.user_id=a.user_id
  LEFT JOIN run_outputs o ON o.job_id=a.job_id AND o.user_id=a.user_id AND o.bot_id=a.bot_id AND ${activeOutput}
  LEFT JOIN routine_executions r ON r.user_id=a.user_id AND r.bot_id=a.bot_id
    AND (r.id=a.run_id OR (a.run_id IS NULL AND r.job_id=a.job_id))
  LEFT JOIN agent_jobs j ON j.id=a.job_id AND j.user_id=a.user_id AND j.bot_id=a.bot_id
  LEFT JOIN routines rt ON rt.bot_id=a.bot_id AND rt.id=json_extract(CASE WHEN json_valid(j.trigger) THEN j.trigger END, '$.routineId')
  LEFT JOIN tasks t ON t.id=o.task_id AND t.bot_id=a.bot_id`;
const outputsFrom = `FROM run_outputs o JOIN bots b ON b.id=o.bot_id AND b.user_id=o.user_id
  LEFT JOIN agent_jobs j ON j.id=o.job_id AND j.user_id=o.user_id AND j.bot_id=o.bot_id
  LEFT JOIN routine_executions r ON r.job_id=o.job_id AND r.user_id=o.user_id AND r.bot_id=o.bot_id
  LEFT JOIN routines rt ON rt.bot_id=o.bot_id AND rt.id=json_extract(CASE WHEN json_valid(j.trigger) THEN j.trigger END, '$.routineId')
  LEFT JOIN tasks t ON t.id=o.task_id AND t.bot_id=o.bot_id`;
const agent = "COALESCE(b.kind,'agent')='agent'";

type SourceKind = 'a' | 'r' | 'o';
interface SourceKey { key: string; createdAt: number }
interface Cursor extends SourceKey { offset: number }
interface Context {
  id: string;
  botId: string;
  botName: string;
  createdAt: number;
  outputId: string | null;
  outputTitle: string | null;
  summary: string | null;
  source: GalleryItem['source'] | null;
  taskTitle: string | null;
  taskNote: string | null;
  routineName: string | null;
}
type Artifact = GalleryFile & Context;
type Output = Context & { manifest: string };
type Image =
  | { kind: 'artifact'; file: Artifact }
  | { kind: 'remote'; url: string; name: string }
  | { kind: 'embedded'; content: Buffer; mime: string; name: string }
  | { kind: 'owned'; path: string[]; name: string };

function keyParts(key: string): { kind: SourceKind; id: string } | undefined {
  const [kind, id] = key.split('.');
  if ((kind === 'a' || kind === 'r' || kind === 'o') && key === `${kind}.${id}` && galleryId.test(id))
    return { kind, id };
}
function decodeCursor(raw: string): Cursor {
  try {
    const [createdAt, key, offset] = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown[];
    if (typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt >= 0
      && typeof key === 'string' && keyParts(key) && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0)
      return { createdAt, key, offset };
  } catch { /* Reject a cursor with an invalid payload. */ }
  throw new GalleryError('Invalid gallery page.', 400);
}
function encodeCursor(cursor: Cursor) {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.key, cursor.offset])).toString('base64url');
}

function pageSources(userId: string, botIds: string[], since: number, after?: Cursor) {
  const selection = botIds.length ? ` AND b.id IN (${botIds.map(() => '?').join(',')})` : '';
  const scope = (alias: 'a' | 'o') => `${alias}.user_id=? AND ${agent}${selection} AND ${alias}.created_at>=?`;
  const bounds = [userId, ...botIds, since];
  // Fetch metadata for a bounded window. Files and manifests are opened only as this window is consumed.
  return db.prepare(`SELECT key,createdAt FROM (
    SELECT (CASE WHEN ${imageSql} THEN 'a.' ELSE 'r.' END)||a.id AS key, a.created_at AS createdAt
    FROM output_artifacts a JOIN bots b ON b.id=a.bot_id AND b.user_id=a.user_id
    WHERE ${scope('a')} AND a.size BETWEEN 1 AND ${galleryFileLimit} AND (${imageSql} OR ${reportSql})
    UNION ALL
    SELECT 'o.'||o.id AS key, o.created_at AS createdAt
    FROM run_outputs o JOIN bots b ON b.id=o.bot_id AND b.user_id=o.user_id
    WHERE ${scope('o')} AND ${activeOutput}
      AND (instr(o.manifest, '"link"') > 0 OR EXISTS (
        SELECT 1 FROM run_output_parts p WHERE p.output_id=o.id
          AND (instr(lower(p.body), '<img') > 0 OR instr(p.body, '![') > 0 OR instr(p.body, '/files/raw?') > 0
            OR (p.kind='data' AND (
              instr(lower(p.body), 'https://') > 0 OR instr(p.body, 'data:image/') > 0
              OR instr(p.body, '/api/deliverables/artifacts/') > 0)))))
  ) WHERE (createdAt,key)<=(?,?) ORDER BY createdAt DESC,key DESC LIMIT ?`).all(
    ...bounds, ...bounds, after?.createdAt ?? Number.MAX_SAFE_INTEGER, after?.key ?? '~', SOURCE_BATCH + 1,
  ) as SourceKey[];
}
const SOURCE_BATCH = 80;
const SCAN_BYTES = 24 * 1024 * 1024;

function safeParse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const hint = (value: unknown) => typeof value === 'string' ? value : undefined;

function manifestReferences(raw: string): ImageReference[] {
  const parts = safeParse(raw);
  if (!Array.isArray(parts)) return [];
  return parts.flatMap(part => record(part) && part.kind === 'link' && typeof part.url === 'string'
    ? [{ raw: part.url, title: hint(part.title), explicit: false }] : []);
}

function uniqueReferences(refs: ImageReference[]) {
  const urls = new Map<string, Set<string>>();
  return refs.filter(ref => {
    const context = JSON.stringify([ref.title, ref.context]);
    const labels = urls.get(ref.raw);
    if (labels?.has(context)) return false;
    if (labels) labels.add(context);
    else urls.set(ref.raw, new Set([context]));
    return true;
  });
}

const artifactReference = /^\/api\/deliverables\/artifacts\/([\w-]{1,120})\/download$/;

function structuredReferences(value: unknown, original: unknown, depth = 0): ImageReference[] {
  if (depth >= 12) return [];
  if (Array.isArray(value)) return value.flatMap((entry, index) => structuredReferences(entry, Array.isArray(original) ? original[index] : undefined, depth + 1));
  if (!record(value)) return [];
  return Object.entries(value).flatMap(([key, field]) => {
    const originalField = record(original) && Object.hasOwn(original, key) ? original[key] : undefined;
    if (typeof field === 'string' && /^(image|banner|thumbnail)[_-]?url$/i.test(key)) {
      // Display redaction can replace the artifact ID inside an otherwise valid relative URL.
      const raw = typeof originalField === 'string' && artifactReference.test(originalField) ? originalField : field;
      return [{ raw, title: hint(value.title) ?? hint(value.alt), explicit: true }];
    }
    return structuredReferences(field, originalField, depth + 1);
  });
}

function findArtifact(userId: string, id: string) {
  return db.prepare(`SELECT ${artifactColumns} ${artifactsFrom}
    WHERE a.user_id=? AND a.id=? AND ${agent}`).get(userId, id) as Artifact | undefined;
}

function readOutputParts(id: string, recoverArtifactReferences = false) {
  return db.prepare(`SELECT p.kind, p.body, h.body AS original
    FROM run_output_parts p
    LEFT JOIN handoff_original_parts h ON h.output_id=p.output_id AND h.part_id=p.part_id
      AND ?=1 AND p.kind='data' AND p.redacted=1 AND instr(p.body, '/api/deliverables/artifacts/') > 0
    WHERE p.output_id=? ORDER BY p.part_id`)
    .all(Number(recoverArtifactReferences), id) as { kind: 'text' | 'data'; body: string; original: string | null }[];
}

async function loadSource(userId: string, kind: SourceKind, id: string) {
  if (kind === 'o') {
    const row = db.prepare(`SELECT o.id, o.bot_id AS botId, b.name AS botName, o.created_at AS createdAt,
      o.manifest, ${outputColumns} ${outputsFrom}
      WHERE o.user_id=? AND o.id=? AND ${agent} AND ${activeOutput}`).get(userId, id) as Output | undefined;
    if (!row) return;
    const parts = readOutputParts(id, true);
    return {
      row, bytes: Buffer.byteLength(row.manifest) + parts.reduce((sum, part) => sum + Buffer.byteLength(part.body) + Buffer.byteLength(part.original ?? ''), 0),
      searchable: parts.map(part => part.body),
      refs: uniqueReferences([...parts.flatMap(part => part.kind === 'data'
        ? structuredReferences(safeParse(part.body), part.original ? safeParse(part.original) : undefined)
        : documentReferences(part.body, false)), ...manifestReferences(row.manifest)]),
    };
  }
  const row = findArtifact(userId, id);
  if (!row || !validFilename(row.filename)) return;
  if (kind === 'a') {
    return { row, bytes: 0, searchable: [], refs: [] };
  }
  if (!/\.(?:html?|md|markdown|txt)$/i.test(row.filename)) return;
  const content = await readGalleryFile(row);
  if (!content) return;
  const body = content.toString('utf8'), html = /\.html?$/i.test(row.filename);
  const reportTitle = html ? decodeEntities(body.match(/<title\b[^>]*>([^<]*)<\/title\s*>/i)?.[1] ?? '') : undefined;
  return {
    row, bytes: content.length, reportTitle,
    searchable: [],
    refs: uniqueReferences(documentReferences(body, html)),
  };
}

async function referenceImage(userId: string, botId: string, reference: ImageReference): Promise<Image | undefined> {
  const { raw, explicit } = reference;
  if (raw.startsWith('data:')) {
    const image = explicit && embeddedGalleryImage(raw);
    if (image) return { kind: 'embedded', ...image, name: `image.${image.mime.slice(6)}` };
    return;
  }
  const artifact = artifactReference.exec(raw);
  if (artifact) {
    const file = findArtifact(userId, artifact[1]);
    if (file && file.botId === botId && (imageExtension.test(file.filename) || rasterMime(await readGalleryFile(file, true) ?? Buffer.alloc(0))))
      return { kind: 'artifact', file };
    return;
  }
  const path = ownedImagePath(raw, botId);
  if (path) return { kind: 'owned', path, name: path.at(-1)! };
  const remote = safeGalleryImageUrl(raw, explicit);
  if (remote) return { kind: 'remote', ...remote };
}

function safeLabel(text: string | null | undefined, limit = 140) {
  if (!text) return '';
  return redactOutputText(text)
    .replace(/\b(?:https?:\/\/|file:\/\/)[^\s)<>"']+|(?:^|(?<=\s))(?:\/|[A-Za-z]:\\)[^\s)<>"']+/gi, '')
    .replace(/[<>\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
const imageName = (filename: string) => safeLabel(filename.replace(imageExtension, '').replace(/[_-]+/g, ' '));
const refKey = (ref: ImageReference) => sha256(ref.raw).slice(0, 32);

function itemView(source: SourceKind, origin: Context, image: Image, id: string, ref: ImageReference, reportTitle?: string): GalleryItem {
  const filename = image.kind === 'artifact' ? image.file.filename : image.name;
  const sourceTitle = safeLabel(reportTitle) || (source === 'r' && 'filename' in origin ? safeLabel(String(origin.filename)) : '')
    || safeLabel(origin.outputTitle);
  const sourceLabel = source === 'r' ? 'report' : origin.source && allowedSources.has(origin.source) ? origin.source : 'file';
  const url = image.kind === 'remote' ? image.url : `/api/ui/gallery/assets/${encodeURIComponent(id)}`;
  const outputHref = origin.outputId && galleryId.test(origin.outputId) ? `#output/${origin.outputId}` : undefined;
  return {
    id, title: safeLabel(ref.title) || imageName(filename) || sourceTitle || 'Image',
    botName: safeLabel(origin.botName) || 'Agent', source: sourceLabel, sourceTitle,
    context: safeLabel(ref.context, 240) || [safeLabel(origin.taskTitle), safeLabel(origin.routineName)].filter(Boolean).join(' · ') || undefined,
    sourceHref: source === 'r' ? `/api/deliverables/artifacts/${origin.id}/download` : outputHref,
    createdAt: origin.createdAt, imageUrl: url,
    ...(image.kind === 'remote' ? { external: true } : { downloadUrl: `${url}?download=1` }),
  };
}

async function imageAvailable(image: Image) {
  if (image.kind === 'artifact') {
    const header = await readGalleryFile(image.file, true);
    return header && rasterMime(header);
  }
  return true;
}

export async function listOutputGallery(userId: string, opts: OutputGalleryRequest, clock = Date.now): Promise<GalleryPage> {
  assertTenant(userId);
  const botIds = opts.botIds ?? (opts.botId ? [opts.botId] : []);
  if (botIds.length) {
    const owned = db.prepare(`SELECT COUNT(*) AS total FROM bots b WHERE b.user_id=? AND ${agent}
      AND b.id IN (${botIds.map(() => '?').join(',')})`).get(userId, ...botIds) as { total: number };
    if (owned.total !== botIds.length) throw new GalleryError('Agent not found.', 404);
  }
  const after = opts.after ? decodeCursor(opts.after) : undefined;
  const limit = opts.limit ?? 12;
  const since = opts.range && opts.range !== 'all' ? clock() - parseInt(opts.range, 10) * 86_400_000 : 0;
  const words = normalize(opts.query?.trim() ?? '').split(' ').filter(Boolean);
  const sources = pageSources(userId, botIds, since, after);
  const items: GalleryItem[] = [];
  const seen = new Set<string>();
  let cursor: Cursor | undefined = after;
  let bytes = 0;

  for (const [index, source] of sources.entries()) {
    if (index >= SOURCE_BATCH || bytes >= SCAN_BYTES) return { items, next: cursor ? encodeCursor(cursor) : null };
    const offset = source.key === after?.key && source.createdAt === after.createdAt ? after.offset : 0;
    const key = keyParts(source.key);
    cursor = { ...source, offset: Number.MAX_SAFE_INTEGER };
    if (!key || offset === Number.MAX_SAFE_INTEGER) continue;
    const found = await loadSource(userId, key.kind, key.id);
    if (!found) continue;
    const { row, reportTitle, searchable } = found;
    bytes += found.bytes;
    const common = words.length && key.kind !== 'r' ? normalize([
      row.botName, row.outputTitle, row.summary, row.taskTitle, row.taskNote, row.routineName,
      ...searchable, ...(key.kind === 'a' && row.outputId ? readOutputParts(row.outputId).map(part => part.body) : []),
    ].filter(Boolean).join('\n')) : '';
    const refs = key.kind === 'a' ? [{ raw: '', explicit: true }] : found.refs;
    for (let i = offset; i < refs.length; i++) {
      const ref = refs[i];
      const image: Image | undefined = key.kind === 'a' ? { kind: 'artifact', file: row as Artifact } : await referenceImage(userId, row.botId, ref);
      if (!image) continue;
      const filename = image.kind === 'artifact' ? image.file.filename : image.name;
      const extra = normalize([ref.title, ref.context, filename].filter(Boolean).join(' '));
      if (!words.every(word => common.includes(word) || extra.includes(word))) continue;
      const id = image.kind === 'artifact' ? `a.${image.file.id}` : `${source.key}.${refKey(ref)}`;
      if (seen.has(id)) continue;
      if (image.kind === 'owned') {
        const header = await readOwnedGalleryImage(row.botId, image.path, true);
        if (!header || !rasterMime(header)) continue;
      } else if (!await imageAvailable(image)) continue;
      if (items.length >= limit) return { items, next: encodeCursor({ ...source, offset: i }) };
      seen.add(id);
      items.push(itemView(key.kind, row, image, id, ref, reportTitle));
    }
  }
  return { items, next: null };
}

export async function readOutputGalleryAsset(userId: string, key: string) {
  assertTenant(userId);
  const parts = /^(a|o|r)\.([A-Za-z0-9_-]{1,120})(?:\.([a-f0-9]{32}))?$/.exec(key);
  if (!parts) return;
  const [, kind, id, hash] = parts;
  if (kind === 'a' && !hash) {
    const file = findArtifact(userId, id);
    if (!file) return;
    const content = await readGalleryFile(file);
    const mime = content && rasterMime(content);
    if (mime) return { content: content!, mime, filename: file.filename };
    return;
  }
  if (!hash || (kind !== 'o' && kind !== 'r')) return;
  const source = await loadSource(userId, kind, id);
  const ref = source?.refs.find(candidate => candidate.explicit && refKey(candidate) === hash)
    ?? source?.refs.find(candidate => refKey(candidate) === hash);
  if (!source || !ref) return;
  const image = await referenceImage(userId, source.row.botId, ref);
  if (image?.kind === 'embedded') return { content: image.content, mime: image.mime, filename: image.name };
  if (image?.kind !== 'owned') return;
  const content = await readOwnedGalleryImage(source.row.botId, image.path);
  const mime = content && rasterMime(content);
  if (mime) return { content: content!, mime, filename: image.name };
}
