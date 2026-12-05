import type { Row, SavedFile, ToolCallBody } from '@shared/types';
import { linkedWork } from './userRoutes';

export function savedFileResult(body: Row['body']): ToolCallBody['savedFile'] {
  if (body.type !== 'tool-call' || body.name !== 'save_file' || body.status !== 'done' || !body.savedFile) return;
  const route = linkedWork(body.savedFile.href);
  if (route?.tab === 'Reports' && route.botSlug) return body.savedFile;
}

/** Image types shown inline in the chat. Matches the server's preview route allowlist. */
export const INLINE_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']);
const ARTIFACT_ID = /^[A-Za-z0-9_-]{1,120}$/;

/** A saved file the chat shows as an inline image: it has an artifact id and an inline image type. */
export function isInlineImage(saved: SavedFile | undefined): saved is SavedFile & { artifactId: string; mimeType: string } {
  return !!saved?.artifactId && ARTIFACT_ID.test(saved.artifactId) && !!saved.mimeType && INLINE_IMAGE_MIME.has(saved.mimeType);
}

/** The "Saved X to Artifacts" line, for files that are not already shown inline as an image. */
export function savedFileLine(body: Row['body']): ToolCallBody['savedFile'] {
  const saved = savedFileResult(body);
  return saved && !isInlineImage(saved) ? saved : undefined;
}

export interface OutputImage { seq: number; artifactId: string; filename: string; mimeType: string; width?: number; height?: number }

/**
 * Tools whose saved images show inline: saves, downloads, show_image and attach_file, and explicit screenshots
 * (fix 1205-b). Wrapped calls (tool_call) record the resolved tool's own row, which carries the image.
 */
export const INLINE_IMAGE_TOOLS: ReadonlySet<string> = new Set(['save_file', 'download_file', 'show_image', 'attach_file', 'computer_screenshot', 'browser_take_screenshot']);

/** Images the agent saved or showed in these run rows, once per artifact, in run order. */
export function outputImages(rows: Row[]): OutputImage[] {
  const seen = new Set<string>(), images: OutputImage[] = [];
  for (const row of rows) {
    const body = row.body;
    if (body.type !== 'tool-call' || !INLINE_IMAGE_TOOLS.has(body.name) || body.status !== 'done') continue;
    const saved = body.savedFile;
    if (!isInlineImage(saved) || seen.has(saved.artifactId)) continue;
    seen.add(saved.artifactId);
    const sized = Number.isFinite(saved.width) && Number.isFinite(saved.height) && saved.width! > 0 && saved.height! > 0;
    images.push({ seq: row.seq, artifactId: saved.artifactId, filename: saved.filename, mimeType: saved.mimeType, ...(sized ? { width: saved.width, height: saved.height } : {}) });
  }
  return images;
}

export const artifactPreviewUrl = (id: string) => `/api/deliverables/artifacts/${encodeURIComponent(id)}/preview`;
export const artifactDownloadUrl = (id: string) => `/api/deliverables/artifacts/${encodeURIComponent(id)}/download`;

/** Only suppress repeated links when the corresponding result line is loaded in this turn (inline images show no line). */
export function savedFileLinksByMessage(rows: Row[]): Map<number, string[]> {
  const links = new Map<string, Set<string>>();
  const messages = new Map<number, string>();
  let turn = 0;
  for (const row of rows) {
    const body = row.body;
    if (body.type === 'message' && body.role === 'user') turn = row.seq;
    const key = `${row.botId}:${row.generation}:${body.jobId ?? `turn-${turn}`}`;
    const saved = savedFileLine(body);
    if (saved) {
      if (!links.has(key)) links.set(key, new Set());
      links.get(key)!.add(saved.href);
    }
    if (body.type === 'message' && body.role === 'assistant') messages.set(row.seq, key);
  }
  return new Map([...messages].flatMap(([seq, key]) => links.has(key) ? [[seq, [...links.get(key)!]]] : []));
}

/** Match only navigation in this document, including older absolute app links. */
export function inAppHash(href: string | undefined): string | undefined {
  if (href?.startsWith('#')) return href;
  if (href && typeof window !== 'undefined') {
    try {
      const url = new URL(href, window.location.href);
      if (url.origin === window.location.origin && url.pathname === window.location.pathname
        && url.search === window.location.search && url.hash) return url.hash;
    } catch { /* Invalid links retain the external-link behavior. */ }
  }
}
