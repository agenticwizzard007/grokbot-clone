import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Upload } from 'lucide-react';
import { useStore } from '../../store';
import { ACCEPT, draggedFiles, fileProblem, uploadLibraryFile } from '../../lib/uploads';
import '../composer/attachments.css';

interface Progress { name: string; fraction: number; index: number; total: number }

/** Upload files into the Bot's Library folder being viewed, one at a time, with progress and plain errors. */
export function useLibraryUpload(botId: string, path: string, userId: string | undefined, onUploaded: () => void) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const run = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => { run.current += 1; controller.current?.abort(); }, [botId, path]);
  // Clear status when the folder changes.
  useEffect(() => { setMessage(null); setProgress(null); }, [botId, path]);

  const uploadFiles = async (files: File[]) => {
    if (!files.length || progress) return;
    const request = ++run.current;
    const current = () => request === run.current && useStore.getState().user?.id === userId;
    setMessage(null);
    const saved: string[] = [], failed: string[] = [];
    for (const [index, file] of files.entries()) {
      const problem = fileProblem(file);
      if (problem) { failed.push(`${file.name}: ${problem}`); continue; }
      controller.current = new AbortController();
      setProgress({ name: file.name, fraction: 0, index, total: files.length });
      try {
        const result = await uploadLibraryFile(botId, path, file, fraction => { if (current()) setProgress({ name: file.name, fraction, index, total: files.length }); }, controller.current.signal);
        saved.push(result.name);
      } catch (error) {
        if ((error as Error).name === 'AbortError' || !current()) return;
        failed.push(`${file.name}: ${(error as Error).message}`);
      }
      if (!current()) return;
    }
    if (!current()) return;
    setProgress(null);
    if (saved.length) onUploaded();
    setMessage(failed.length
      ? { tone: 'error', text: `${saved.length ? `Uploaded ${saved.join(', ')}. ` : ''}Could not upload ${failed.join('; ')}` }
      : { tone: 'ok', text: `Uploaded ${saved.join(', ')}` });
  };

  const dropProps = (enabled: boolean) => enabled ? {
    'data-dropping': dragging ? 'true' : undefined,
    onDragEnter: (e: DragEvent) => { if (!draggedFiles(e)) return; e.preventDefault(); if (depth.current++ === 0) setDragging(true); },
    onDragOver: (e: DragEvent) => { if (!draggedFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; },
    onDragLeave: (e: DragEvent) => { if (draggedFiles(e) && --depth.current <= 0) { depth.current = 0; setDragging(false); } },
    onDrop: (e: DragEvent) => { if (!draggedFiles(e)) return; e.preventDefault(); depth.current = 0; setDragging(false); void uploadFiles([...e.dataTransfer.files]); },
  } : {};

  const status: ReactNode = <>
    {dragging && <p className="library-upload__drop" role="status">Drop files to upload to {path || 'Files'}</p>}
    {progress && <div className="library-upload__progress" role="status">
      <span>Uploading {progress.name}{progress.total > 1 ? ` (${progress.index + 1} of ${progress.total})` : ''} {Math.round(progress.fraction * 100)}%</span>
      <span className="attach-chip__progress" role="progressbar" aria-label={`Uploading ${progress.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.fraction * 100)}><span style={{ transform: `scaleX(${progress.fraction})` }} /></span>
    </div>}
    {message && <p className={message.tone === 'error' ? 'cfg-error' : 'library-upload__done'} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </>;
  return { input, uploadFiles, busy: !!progress, dropProps, status };
}

export function LibraryUpload({ upload, disabled }: { upload: ReturnType<typeof useLibraryUpload>; disabled: boolean }) {
  return <>
    <input ref={upload.input} type="file" multiple accept={ACCEPT} hidden tabIndex={-1} aria-hidden
      onChange={e => { const files = [...(e.target.files ?? [])]; e.target.value = ''; void upload.uploadFiles(files); }} />
    <button type="button" className="cfg-btn cfg-btn--secondary library-upload__button" disabled={disabled || upload.busy} onClick={() => upload.input.current?.click()}>
      <Upload size={14} aria-hidden />{upload.busy ? 'Uploading...' : 'Upload'}
    </button>
  </>;
}
