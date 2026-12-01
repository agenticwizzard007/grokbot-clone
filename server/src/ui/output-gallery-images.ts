import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { env } from '../env.js';
import { galleryImageOrigins } from '../ui-config/gallery.js';

export const galleryFileLimit = 10 * 1024 * 1024;
export const galleryId = /^[A-Za-z0-9_-]{1,120}$/;
export const imageExtension = /\.(png|jpe?g|webp|gif|avif)$/i;
const allowedOrigins = new Set<string>(galleryImageOrigins);

export interface GalleryFile {
  id: string;
  botId: string;
  filename: string;
  size: number;
  sha256: string;
}

export const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

export function safeGalleryImageUrl(raw: string, explicitImage: boolean) {
  if (raw.length > 2048 || !raw.startsWith('https://') || /[\x00-\x20\x7f\\]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!allowedOrigins.has(url.origin) || url.username || url.password) return;
    const name = decodeURIComponent(url.pathname).split('/').at(-1) ?? '';
    const linkedinImage = url.hostname === 'media.licdn.com' && url.pathname.startsWith('/dms/image/');
    if (!name || /\.svgz?$/i.test(name) || !(linkedinImage || imageExtension.test(name) || explicitImage && !name.includes('.'))) return;
    url.hash = '';
    return { url: url.href, name: validFilename(name) ? name : '' };
  } catch { /* Invalid URL or escape sequence. */ }
}

export function validFilename(name: string) {
  return Boolean(name) && Buffer.byteLength(name) <= 255 && !/[\x00-\x1f\x7f/\\]/.test(name)
    && name !== '.' && name !== '..' && !/^[A-Za-z]:/.test(name);
}

/** Open only descendants of the Bot directory. O_NONBLOCK keeps a substituted FIFO from hanging a request. */
async function readOwnedPath(botId: string, segments: string[], headerOnly = false, expectedSize?: number) {
  if (!galleryId.test(botId) || !segments.length || !segments.every(validFilename)) return;
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory;
  try {
    directory = await open(env.filesDir, directoryFlags);
    for (const segment of [botId, ...segments.slice(0, -1)]) {
      const child = await open(`/proc/self/fd/${directory.fd}/${segment}`, directoryFlags);
      await directory.close();
      directory = child;
    }
    const file = await open(`/proc/self/fd/${directory.fd}/${segments.at(-1)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > galleryFileLimit || (expectedSize !== undefined && expectedSize !== stat.size)) return;
      const content = Buffer.allocUnsafe(headerOnly ? Math.min(40, stat.size) : stat.size);
      let offset = 0;
      while (offset < content.length) {
        const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      return content;
    } finally { await file.close(); }
  } catch { /* Missing, unreadable or replaced files are ineligible. */ }
  finally { await directory?.close(); }
}

export async function readGalleryFile(file: GalleryFile, headerOnly = false) {
  if (!galleryId.test(file.id)) return;
  const content = await readOwnedPath(file.botId, ['Deliverables', file.id, file.filename], headerOnly, file.size);
  if (content && (headerOnly || sha256(content) === file.sha256)) return content;
}

/** Only explicitly stored URLs of the existing owned-file route can name a mutable desktop image. */
export function ownedImagePath(raw: string, botId: string) {
  if (!raw.startsWith(`/api/bots/${botId}/files/raw?`) || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw)) return;
  const url = new URL(raw, 'https://gallery.invalid');
  const location = url.searchParams.get('path');
  if (!location || url.hash || url.searchParams.size !== 1 || !imageExtension.test(location)) return;
  const segments = location.split('/');
  if (segments.length <= 16 && segments.every(validFilename) && segments[0] !== 'Deliverables') return segments;
}

export function readOwnedGalleryImage(botId: string, path: string[], headerOnly = false) {
  return readOwnedPath(botId, path, headerOnly);
}

/** Only raster media is served. The file extension and caller-provided MIME type are advisory. */
export function rasterMime(content: Buffer) {
  const ascii = (from: number, to: number) => content.toString('ascii', from, to);
  if (content.length >= 24 && content.subarray(0, 8).equals(PNG_SIGNATURE) && ascii(12, 16) === 'IHDR') return 'image/png';
  if (content.length >= 4 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return 'image/jpeg';
  if (content.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' && /^(VP8 |VP8L|VP8X)$/.test(ascii(12, 16))) return 'image/webp';
  if (content.length >= 13 && /^(GIF87a|GIF89a)$/.test(ascii(0, 6))) return 'image/gif';
  if (content.length >= 16 && ascii(4, 8) === 'ftyp' && /^(avif|avis)$/.test(ascii(8, 12))) return 'image/avif';
}
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function embeddedGalleryImage(raw: string) {
  const match = /^data:(image\/(?:png|jpeg|webp|gif|avif));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(raw);
  if (!match || match[2].length % 4 || match[2].length > Math.ceil(galleryFileLimit / 3) * 4) return;
  const content = Buffer.from(match[2], 'base64');
  const mime = rasterMime(content);
  if (content.length <= galleryFileLimit && mime === match[1].toLowerCase()) return { content, mime };
}
