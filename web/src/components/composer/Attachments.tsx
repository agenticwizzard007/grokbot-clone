import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { FileText, ImageUp, RotateCw, X } from 'lucide-react';
import { useStore } from '../../store';
import { formatBytes, MAX_ATTACHMENTS, TOO_MANY, draggedFiles, discardUpload, fileProblem, isImageFile, namedFile, uploadAttachment } from '../../lib/uploads';
import './attachments.css';

/** A file on a composer draft. Kept per account and Bot, like the text draft, until it is sent or removed. */
export interface DraftAttachment {
  key: string; botId: string; file: File; name: string; size: number; image: boolean; previewUrl?: string;
  status: 'uploading' | 'ready' | 'error'; progress: number; error?: string; retryable: boolean; uploadId?: string;
}

const EMPTY: DraftAttachment[] = [];
const drafts = new Map<string, DraftAttachment[]>();
const uploads = new Map<string, AbortController>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let sequence = 0;

const write = (draftKey: string, next: DraftAttachment[]) => { if (next.length) drafts.set(draftKey, next); else drafts.delete(draftKey); emit(); };
const patch = (draftKey: string, key: string, change: Partial<DraftAttachment>) => {
  const list = drafts.get(draftKey);
  if (list?.some(a => a.key === key)) write(draftKey, list.map(a => a.key === key ? { ...a, ...change } : a));
};
const release = (attachment: DraftAttachment) => {
  uploads.get(attachment.key)?.abort(); uploads.delete(attachment.key);
  if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
};

// A different account must never see or send the previous account's files.
useStore.subscribe((state, previous) => {
  if (state.user?.id === previous.user?.id) return;
  for (const list of drafts.values()) list.forEach(release);
  drafts.clear(); emit();
});

function start(draftKey: string, attachment: DraftAttachment) {
  const controller = new AbortController();
  uploads.set(attachment.key, controller);
  patch(draftKey, attachment.key, { status: 'uploading', progress: 0, error: undefined });
  let last = 0;
  uploadAttachment(attachment.botId, attachment.file, fraction => {
    // Coalesce progress to whole percents so a fast upload does not re-render on every chunk.
    const value = Math.floor(fraction * 100);
    if (value !== last) { last = value; patch(draftKey, attachment.key, { progress: value / 100 }); }
  }, controller.signal).then(upload => {
    uploads.delete(attachment.key);
    if (!drafts.get(draftKey)?.some(a => a.key === attachment.key)) { discardUpload(upload.id); return; }
    patch(draftKey, attachment.key, { status: 'ready', progress: 1, uploadId: upload.id });
  }, (error: Error & { status?: number }) => {
    uploads.delete(attachment.key);
    if (error.name === 'AbortError') return;
    // Size and type refusals will not change on retry; network and server errors may.
    const retryable = ![413, 415, 400, 507].includes(error.status ?? 0);
    patch(draftKey, attachment.key, { status: 'error', error: error.message || 'Upload failed. Try again.', retryable });
  });
}

/** Add files to a draft. Returns a message when some were left out because the draft is full. */
export function addFiles(draftKey: string, botId: string, files: File[]): string | null {
  const current = drafts.get(draftKey) ?? [];
  const room = MAX_ATTACHMENTS - current.filter(a => a.status !== 'error' || a.retryable).length;
  const accepted = files.slice(0, Math.max(0, room)).map((raw, index) => {
    const file = namedFile(raw, files.length > 1 ? index : 0);
    const problem = fileProblem(file);
    const image = isImageFile(file);
    return { key: `a${++sequence}`, botId, file, name: file.name, size: file.size, image,
      previewUrl: image && !problem ? URL.createObjectURL(file) : undefined,
      status: problem ? 'error' : 'uploading', progress: 0, error: problem ?? undefined, retryable: false } satisfies DraftAttachment;
  });
  if (accepted.length) {
    write(draftKey, [...current, ...accepted]);
    accepted.filter(a => a.status === 'uploading').forEach(a => start(draftKey, a));
  }
  return files.length > accepted.length ? TOO_MANY : null;
}

export function removeAttachment(draftKey: string, key: string) {
  const list = drafts.get(draftKey) ?? [];
  const attachment = list.find(a => a.key === key);
  if (!attachment) return;
  release(attachment);
  if (attachment.uploadId) discardUpload(attachment.uploadId);
  write(draftKey, list.filter(a => a.key !== key));
}

export function retryAttachment(draftKey: string, key: string) {
  const attachment = drafts.get(draftKey)?.find(a => a.key === key);
  if (attachment?.status === 'error' && attachment.retryable) start(draftKey, attachment);
}

/** After a send is accepted, the uploads belong to the message: drop them from the draft without deleting them. */
export function clearSentAttachments(draftKey: string, uploadIds: string[]) {
  const list = drafts.get(draftKey) ?? [];
  const sent = new Set(uploadIds);
  list.filter(a => a.uploadId && sent.has(a.uploadId)).forEach(release);
  write(draftKey, list.filter(a => !a.uploadId || !sent.has(a.uploadId)));
}

export const getDraftAttachments = (draftKey: string) => drafts.get(draftKey) ?? EMPTY;

/** Recreate ready chips after reload using the existing uploads, without uploading another copy. */
export function restoreDraftAttachments(draftKey: string, botId: string, ids: string[], names: string[], sizes: number[] = []) {
  const current = getDraftAttachments(draftKey);
  const missing = ids.flatMap((uploadId, index) => {
    if (current.some(file => file.uploadId === uploadId)) return [];
    const name = names[index] ?? 'Attachment';
    const file = new File([], name);
    const image = isImageFile(file);
    return [{ key: `a${++sequence}`, botId, file, name, size: sizes[index] ?? 0, image,
      previewUrl: image ? `/api/uploads/${encodeURIComponent(uploadId)}/content` : undefined,
      status: 'ready' as const, progress: 1, retryable: false, uploadId }];
  });
  if (missing.length) write(draftKey, [...current, ...missing]);
}

export function useDraftAttachments(draftKey: string) {
  const items = useSyncExternalStore(subscribe, () => getDraftAttachments(draftKey));
  const ready = items.filter(a => a.status === 'ready' && a.uploadId);
  return {
    items,
    readyIds: ready.map(a => a.uploadId!),
    uploading: items.some(a => a.status === 'uploading'),
    failed: items.some(a => a.status === 'error'),
  };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Long names keep their extension visible: the stem truncates, the extension does not. */
export function FileName({ name, className = 'attach-chip__name' }: { name: string; className?: string }) {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : '';
  return <span className={className} title={name}><span className="file-name__stem">{extension ? name.slice(0, dot) : name}</span>{extension && <span className="file-name__ext">{extension}</span>}</span>;
}

/** Chips above the composer: thumbnails for images, file chips otherwise, each removable. One fixed-height row. */
export function AttachmentTray({ draftKey, items }: { draftKey: string; items: DraftAttachment[] }) {
  if (!items.length) return null;
  return (
    <ul className="attach-tray" aria-label="Attached files">
      {items.map(a => (
        <li key={a.key} className={`attach-chip${a.image && a.previewUrl ? ' is-image' : ' is-file'} is-${a.status}`} title={a.error ? `${a.name}: ${a.error}` : a.name}>
          <span className="attach-chip__thumb" aria-hidden>
            {a.image && a.previewUrl ? <img src={a.previewUrl} alt="" draggable={false} /> : <FileText size={18} />}
          </span>
          <span className="attach-chip__text">
            <FileName name={a.name} />
            <span className="attach-chip__meta" role={a.status === 'error' ? 'alert' : undefined}>
              {a.status === 'uploading' ? `Uploading ${percent(a.progress)}` : a.status === 'error' ? a.error : formatBytes(a.size)}
            </span>
          </span>
          {a.status === 'uploading' && <span className="attach-chip__progress" role="progressbar" aria-label={`Uploading ${a.name}`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(a.progress * 100)}><span style={{ transform: `scaleX(${a.progress})` }} /></span>}
          {a.status === 'error' && a.retryable && <button type="button" className="attach-chip__action" aria-label={`Retry uploading ${a.name}`} title="Retry" onClick={() => retryAttachment(draftKey, a.key)}><RotateCw size={14} aria-hidden /></button>}
          <button type="button" className="attach-chip__action" aria-label={`Remove ${a.name}`} title="Remove" onClick={() => removeAttachment(draftKey, a.key)}><X size={14} aria-hidden /></button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Drag files anywhere over the chat to attach them. Listens on the chat pane that holds the composer
 * and shows a fixed overlay over that pane while files are dragged; text drags are ignored.
 */
export function useFileDrop(anchor: RefObject<HTMLElement | null>, onFiles: (files: File[]) => void, enabled = true) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const callback = useRef(onFiles);
  callback.current = onFiles;
  useEffect(() => {
    const target = anchor.current?.closest<HTMLElement>('main.chat') ?? anchor.current;
    if (!target || !enabled) return;
    let depth = 0;
    const enter = (event: DragEvent) => {
      if (!draggedFiles(event)) return;
      event.preventDefault();
      if (depth++ === 0) setRect(target.getBoundingClientRect());
    };
    const over = (event: DragEvent) => {
      if (!draggedFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const leave = (event: DragEvent) => { if (draggedFiles(event) && --depth <= 0) { depth = 0; setRect(null); } };
    const drop = (event: DragEvent) => {
      if (!draggedFiles(event)) return;
      event.preventDefault();
      depth = 0; setRect(null);
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length) callback.current(files);
    };
    target.addEventListener('dragenter', enter);
    target.addEventListener('dragover', over);
    target.addEventListener('dragleave', leave);
    target.addEventListener('drop', drop);
    return () => {
      target.removeEventListener('dragenter', enter); target.removeEventListener('dragover', over);
      target.removeEventListener('dragleave', leave); target.removeEventListener('drop', drop);
      setRect(null);
    };
  }, [anchor, enabled]);
  const cancel = useCallback(() => setRect(null), []);
  return { dropRect: rect, cancelDrop: cancel };
}

export function DropOverlay({ rect, label }: { rect: DOMRect | null; label: string }) {
  if (!rect) return null;
  return createPortal(
    <div className="attach-drop" style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }} aria-hidden>
      <div className="attach-drop__panel"><ImageUp size={28} aria-hidden /><strong>Drop files to attach</strong><span>{label}</span></div>
    </div>,
    document.body,
  );
}
