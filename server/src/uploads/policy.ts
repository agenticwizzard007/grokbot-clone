/**
 * What a chat or Library upload may contain. The client checks the same limits for fast feedback,
 * but the server decides from the bytes: the type is sniffed from the content and the extension,
 * never taken from the browser's Content-Type.
 */

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
/** Everything one account keeps in chat uploads, sent and unsent. */
export const MAX_USER_UPLOAD_BYTES = 500 * 1024 * 1024;
/** Unsent uploads are removed after this long so abandoned drafts do not fill the volume. */
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export const TOO_LARGE = 'This file is larger than 20 MB.';
export const UNSUPPORTED = 'This file type is not supported.';
export const EMPTY_FILE = 'This file is empty.';
export const TOO_MANY = 'You can attach up to 10 files to one message.';
export const QUOTA_FULL = 'Your upload storage is full (500 MB). Delete older conversations or files and try again.';

export type UploadKind = 'image' | 'pdf' | 'text' | 'docx' | 'xlsx';
export interface SniffedType { kind: UploadKind; mimeType: string }

const IMAGE_EXTENSIONS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
/** Plain text, data and common source files. Markup that a browser could run (html, svg, xml) is not here. */
export const TEXT_EXTENSIONS: Record<string, string> = {
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/json', ndjson: 'application/json',
  yaml: 'text/plain', yml: 'text/plain', toml: 'text/plain', ini: 'text/plain', sql: 'text/plain',
  js: 'text/plain', mjs: 'text/plain', cjs: 'text/plain', jsx: 'text/plain', ts: 'text/plain', tsx: 'text/plain', mts: 'text/plain', cts: 'text/plain',
  py: 'text/plain', rb: 'text/plain', go: 'text/plain', rs: 'text/plain', java: 'text/plain', kt: 'text/plain', kts: 'text/plain', swift: 'text/plain',
  c: 'text/plain', h: 'text/plain', cc: 'text/plain', cpp: 'text/plain', hpp: 'text/plain', cs: 'text/plain', php: 'text/plain', scala: 'text/plain',
  css: 'text/plain', scss: 'text/plain', less: 'text/plain', vue: 'text/plain', svelte: 'text/plain', lua: 'text/plain', r: 'text/plain', dart: 'text/plain',
  graphql: 'text/plain', gql: 'text/plain', proto: 'text/plain', tf: 'text/plain', diff: 'text/plain', patch: 'text/plain',
};
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The `accept` list for file pickers, derived from the same table the server enforces. */
export const ACCEPTED_EXTENSIONS = [...Object.keys(IMAGE_EXTENSIONS), 'pdf', 'docx', 'xlsx', ...Object.keys(TEXT_EXTENSIONS)];

export const extensionOf = (name: string) => /\.([A-Za-z0-9]{1,12})$/.exec(name)?.[1]?.toLowerCase() ?? '';

/** A display name without directories, control characters or characters that are unsafe in a download header. */
export function sanitizeFilename(raw: string, fallbackExtension = ''): string {
  let name = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  name = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '');
  if (!name) name = fallbackExtension ? `file.${fallbackExtension}` : 'file';
  if (Buffer.byteLength(name) > 120) {
    const extension = extensionOf(name);
    let stem = extension ? name.slice(0, -(extension.length + 1)) : name;
    while (Buffer.byteLength(stem) > 120 - extension.length - 1) stem = stem.slice(0, -1);
    name = extension ? `${stem}.${extension}` : stem;
  }
  return name;
}

/** Library names are written through the computer's shell on some providers, so they keep to safe characters. */
export function libraryFilename(raw: string): string {
  const name = sanitizeFilename(raw).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^[._]+/, '');
  return name.slice(-120) || 'file';
}

const startsWith = (data: Buffer, bytes: number[], offset = 0) => data.length >= offset + bytes.length && bytes.every((b, i) => data[offset + i] === b);
function imageType(data: Buffer): string | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
function executable(data: Buffer) {
  return startsWith(data, [0x4d, 0x5a]) // Windows PE
    || startsWith(data, [0x7f, 0x45, 0x4c, 0x46]) // ELF
    || [[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]].some(m => startsWith(data, m));
}
/** Valid UTF-8 (a BOM is fine) with no NUL bytes. */
export function isText(data: Buffer) {
  if (data.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(data); return true; } catch { return false; }
}
function zipHas(data: Buffer, entry: string) {
  return startsWith(data, [0x50, 0x4b, 0x03, 0x04]) && data.includes(Buffer.from(entry, 'latin1'));
}

/** The real type of an upload, or null when it is not allowed. */
export function sniffUpload(name: string, data: Buffer): SniffedType | null {
  if (!data.length || executable(data)) return null;
  const extension = extensionOf(name);
  const image = imageType(data);
  if (image) return IMAGE_EXTENSIONS[extension] || !extension || extension === 'jfif' ? { kind: 'image', mimeType: image } : null;
  if (IMAGE_EXTENSIONS[extension]) return null;
  if (startsWith(data, [0x25, 0x50, 0x44, 0x46, 0x2d])) return extension === 'pdf' ? { kind: 'pdf', mimeType: 'application/pdf' } : null;
  if (extension === 'docx') return zipHas(data, 'word/document.xml') ? { kind: 'docx', mimeType: DOCX } : null;
  if (extension === 'xlsx') return zipHas(data, 'xl/workbook.xml') ? { kind: 'xlsx', mimeType: XLSX } : null;
  if (TEXT_EXTENSIONS[extension] && isText(data)) return { kind: 'text', mimeType: TEXT_EXTENSIONS[extension] };
  return null;
}

/** Plain size and type checks shared by chat and Library uploads. Returns an error message or the sniffed type. */
export function checkUpload(name: string, data: Buffer): { ok: true; type: SniffedType } | { ok: false; error: string; status: 400 | 413 | 415 } {
  if (data.length > MAX_UPLOAD_BYTES) return { ok: false, error: TOO_LARGE, status: 413 };
  if (!data.length) return { ok: false, error: EMPTY_FILE, status: 400 };
  const type = sniffUpload(name, data);
  return type ? { ok: true, type } : { ok: false, error: UNSUPPORTED, status: 415 };
}
