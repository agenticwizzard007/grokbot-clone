import type { DragEvent as ReactDragEvent } from 'react';
import { ApiError } from './api';
import { requireActiveSession } from './session';

/** The same limits the server enforces (server/src/uploads/policy.ts); checked here for instant feedback. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const TOO_LARGE = 'This file is larger than 20 MB.';
export const UNSUPPORTED = 'This file type is not supported.';
export const EMPTY_FILE = 'This file is empty.';
export const TOO_MANY = 'You can attach up to 10 files to one message.';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
const TEXT_EXTENSIONS = ['txt', 'text', 'log', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'sql',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs',
  'php', 'scala', 'css', 'scss', 'less', 'vue', 'svelte', 'lua', 'r', 'dart', 'graphql', 'gql', 'proto', 'tf', 'diff', 'patch'];
const EXTENSIONS = new Set([...IMAGE_EXTENSIONS, 'pdf', 'docx', 'xlsx', ...TEXT_EXTENSIONS]);

/** For file pickers. Image MIME types let phones offer the photo library and camera. */
export const ACCEPT = [...IMAGE_TYPES, 'application/pdf', ...[...EXTENSIONS].map(e => `.${e}`)].join(',');

/** Same format as the Library list (config/ui formatBytes), kept here so the composer does not load settings code. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const extensionOf = (name: string) => /\.([A-Za-z0-9]{1,12})$/.exec(name)?.[1]?.toLowerCase() ?? '';
export const isImageFile = (file: { name: string; type: string }) => IMAGE_TYPES.includes(file.type) || IMAGE_EXTENSIONS.includes(extensionOf(file.name));

/** A plain reason the file cannot be attached, or null. The server checks the bytes again. */
export function fileProblem(file: File): string | null {
  if (file.size > MAX_UPLOAD_BYTES) return TOO_LARGE;
  if (!file.size) return EMPTY_FILE;
  const extension = extensionOf(file.name);
  if (extension ? !EXTENSIONS.has(extension) : !IMAGE_TYPES.includes(file.type)) return UNSUPPORTED;
  return null;
}

/** Clipboard images often have a generic name; give them a readable one with the right extension. */
export function namedFile(file: File, index = 0): File {
  if (extensionOf(file.name) && !/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file;
  const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1] || extensionOf(file.name) || 'png';
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
  return new File([file], `Pasted image ${stamp}${index ? ` ${index + 1}` : ''}.${extension}`, { type: file.type, lastModified: file.lastModified });
}

export interface UploadedFile { id: string; botId: string; filename: string; mimeType: string; kind: string; size: number; contentUrl: string; thumbnailUrl: string | null }

/** Multipart upload with progress (fetch has no upload progress). Resolves with the JSON body. */
export function postFile<T>(url: string, fields: Record<string, string>, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<T> {
  requireActiveSession();
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('file', file, file.name);
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.responseType = 'json';
    xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress(Math.min(0.99, event.loaded / event.total)); };
    xhr.onload = () => {
      const body = xhr.response as { error?: string; code?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300) { onProgress(1); resolve(body as T); }
      else reject(new ApiError(xhr.status, xhr.status === 413 ? TOO_LARGE : body?.error || 'Upload failed. Try again.', body?.code));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed. Check your connection and try again.'));
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}

export const uploadAttachment = (botId: string, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal) =>
  postFile<{ upload: UploadedFile }>('/api/uploads', { botId }, file, onProgress, signal).then(r => r.upload);

export function discardUpload(id: string) {
  void fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' }).catch(() => {});
}

export const uploadLibraryFile = (botId: string, path: string, file: File, onProgress: (fraction: number) => void, signal?: AbortSignal) =>
  postFile<{ file: { name: string; size: number; path: string } }>(`/api/uploads/library/${encodeURIComponent(botId)}`, path ? { path } : {}, file, onProgress, signal).then(r => r.file);

/** True when a drag carries files (not text or links). */
export const draggedFiles = (event: DragEvent | ReactDragEvent) => [...(event.dataTransfer?.types ?? [])].includes('Files');
