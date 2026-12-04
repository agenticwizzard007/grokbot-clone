import { memo, useState } from 'react';
import { Download, FileText, X } from 'lucide-react';
import type { AttachmentRef } from '@shared/types';
import { Modal } from './modals/Modal';
import { formatBytes } from '../lib/uploads';
import { FileName } from './composer/Attachments';
import './composer/attachments-history.css';

/** Full-size image viewer with Download and Close, shared by message attachments and agent image outputs. */
export function ImageViewer({ name, src, download, onClose }: { name: string; src: string; download: string; onClose: () => void }) {
  return <Modal label={`Image ${name}`} className="attach-viewer" onClose={onClose}>
    <div className="attach-viewer__bar">
      <span className="attach-viewer__name" title={name}>{name}</span>
      <a className="attach-viewer__action" href={download} download={name}><Download size={16} aria-hidden /><span>Download</span></a>
      <button type="button" className="attach-viewer__action" aria-label="Close image" onClick={onClose}><X size={18} aria-hidden /></button>
    </div>
    <div className="attach-viewer__stage"><img src={src} alt={name} /></div>
  </Modal>;
}

const contentUrl = (a: AttachmentRef, download = false) => `/api/uploads/${encodeURIComponent(a.id)}/content${download ? '?download=1' : ''}`;
const thumbnailUrl = (a: AttachmentRef) => `/api/uploads/${encodeURIComponent(a.id)}/thumbnail`;

/** Files on a sent message: fixed-size image tiles (no layout shift while they load) and file chips that download. */
export const MessageAttachments = memo(function MessageAttachments({ attachments }: { attachments: AttachmentRef[] }) {
  const [open, setOpen] = useState<AttachmentRef | null>(null);
  const images = attachments.filter(a => a.kind === 'image'), others = attachments.filter(a => a.kind !== 'image');
  return (
    <div className="msg-attachments">
      {images.length > 0 && <div className={`msg-attachments__images${images.length === 1 ? ' is-single' : ''}`}>
        {images.map(a => (
          <button key={a.id} type="button" className="msg-attachments__image" aria-label={`Open image ${a.name}`} title={a.name} onClick={() => setOpen(a)}>
            <img src={thumbnailUrl(a)} alt={a.name} loading="lazy" decoding="async" draggable={false} />
          </button>
        ))}
      </div>}
      {others.map(a => (
        <a key={a.id} className="msg-attachments__file" href={contentUrl(a, true)} download={a.name} aria-label={`Download ${a.name}, ${formatBytes(a.size)}`}>
          <span className="msg-attachments__icon" aria-hidden><FileText size={18} /></span>
          <span className="msg-attachments__text"><FileName name={a.name} className="msg-attachments__name" /><span className="msg-attachments__meta">{formatBytes(a.size)}</span></span>
          <Download size={16} aria-hidden className="msg-attachments__download" />
        </a>
      ))}
      {open && <ImageViewer name={open.name} src={contentUrl(open)} download={contentUrl(open, true)} onClose={() => setOpen(null)} />}
    </div>
  );
});
