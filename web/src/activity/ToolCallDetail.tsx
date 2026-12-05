import { useState } from 'react';
import type { ActivityEvent } from '@shared/activity/types';
import { redactText } from '@shared/activity/redact';
import { ImageViewer } from '../components/MessageAttachments';
import { artifactDownloadUrl, artifactPreviewUrl } from '../lib/savedFiles';

const PREVIEW = 600;

/** Long text starts truncated; "Show more" reveals the rest that was stored. */
function Truncated({ text, label }: { text: string; label: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > PREVIEW;
  return <>
    <pre className="tool-detail__pre" aria-label={label}>{all || !long ? text : `${text.slice(0, PREVIEW)}…`}</pre>
    {long && <button type="button" className="tool-detail__more" aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? 'Show less' : 'Show more'}</button>}
  </>;
}

const ARTIFACT_ID = /^[A-Za-z0-9_-]{1,120}$/;

/**
 * The image a step saved (a screenshot, show_image), as a thumbnail in its details (fix 1205-b). Its frame has its
 * final size before the image loads; a click opens the full size viewer with download.
 */
function StepImage({ image }: { image: NonNullable<ActivityEvent['image']> }) {
  const [open, setOpen] = useState(false);
  if (!ARTIFACT_ID.test(image.artifactId)) return null;
  const ratio = image.width && image.height ? `${image.width} / ${image.height}` : '16 / 9';
  return <>
    <button type="button" className="tool-detail__image" style={{ aspectRatio: ratio }} aria-label={`Open image ${image.filename}`} title={image.filename} onClick={() => setOpen(true)}>
      <img src={artifactPreviewUrl(image.artifactId)} alt={image.filename} loading="lazy" decoding="async" draggable={false} />
    </button>
    {open && <ImageViewer name={image.filename} src={artifactPreviewUrl(image.artifactId)} download={artifactDownloadUrl(image.artifactId)} onClose={() => setOpen(false)} />}
  </>;
}

/**
 * Arguments and result for one tool call, collapsed by default. Everything shown
 * was redacted on the server; the client redacts again before rendering.
 */
export function ToolCallDetail({ event }: { event: ActivityEvent }) {
  const args = event.argsDetail ? redactText(event.argsDetail) : '';
  const result = event.result ? redactText(event.result) : '';
  const summary = event.summary && !['done', 'failed'].includes(event.summary) ? redactText(event.summary) : '';
  if (!args && !result && !summary && !event.image) return null;
  return <details className="tool-detail">
    <summary>Details</summary>
    <div className="tool-detail__body">
      <p className="tool-detail__meta">{event.app}{event.source === 'composio' ? ' via Composio' : event.source === 'mcp' ? ' via MCP' : ''} · {event.action}</p>
      {args && <><h4>Arguments</h4><Truncated text={args} label="Arguments" /></>}
      {event.status === 'error' && summary && <><h4>Error</h4><p className="tool-detail__error">{summary}</p></>}
      {event.image && <><h4>Image</h4><StepImage image={event.image} /></>}
      {result ? <><h4>Result</h4><Truncated text={result} label="Result" />{event.resultTruncated && <p className="tool-detail__note">Long output was shortened when saved.</p>}</>
        : ['queued', 'running', 'awaiting-approval'].includes(event.status) ? <p className="tool-detail__note">Result appears when the step finishes.</p> : null}
    </div>
  </details>;
}
