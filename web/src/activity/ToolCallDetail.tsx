import { linkedText } from '../lib/externalLinks';
import { useEffect, useState } from 'react';
import type { ActivityEvent } from '@shared/activity/types';
import { redactValue } from '@shared/activity/redact';
import { detailText } from '@shared/activity/details';
import { useStore } from '../store';
import { fmtElapsed } from '../components/BrailleSpinner';
import { ImageViewer } from '../components/MessageAttachments';
import { artifactDownloadUrl, artifactPreviewUrl } from '../lib/savedFiles';

/** The exact redacted text shown here is also the only clipboard payload. */
function TextBlock({ text, label, links = false }: { text: string; label: string; links?: boolean }) {
  const safe = detailText(text) ?? '';
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => { setCopied(false); setError(false); }, [safe]);
  return <>
    <div className="tool-detail__heading"><h4>{label}</h4><button type="button" className="tool-detail__copy" aria-label={`Copy ${label.toLowerCase()}`} onClick={async () => {
      try { await navigator.clipboard.writeText(safe); setCopied(true); setError(false); }
      catch { setError(true); }
    }}>{copied ? 'Copied' : 'Copy'}</button></div>
    <pre className="tool-detail__pre" aria-label={label} tabIndex={0}>{links ? linkedText(safe).map((part, index) => part.href ? <a key={index} href={part.href} target="_blank" rel="noreferrer noopener">{part.text}</a> : part.text) : safe}</pre>
    {error && <p className="tool-detail__note" role="status">Could not copy. Select the text to copy it.</p>}
  </>;
}

const SOURCES = { composio: 'Composio', mcp: 'MCP', computer: 'Computer', web: 'Web', swarm: 'Swarm', shell: 'Shell' };
function timestamp(value: number, timeZone?: string | null) {
  const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' };
  try { return new Date(value).toLocaleString(undefined, { ...options, ...(timeZone ? { timeZone } : {}) }); }
  catch { return new Date(value).toLocaleString(undefined, options); }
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
export function ToolCallDetail({ event: raw, defaultOpen = false }: { event: ActivityEvent; defaultOpen?: boolean }) {
  const event = redactValue(raw) as ActivityEvent;
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => { setOpen(defaultOpen); }, [defaultOpen]);
  const timeZone = useStore(s => (s.user as { timezone?: string | null } | null)?.timezone);
  const args = detailText(event.argsDetail ?? event.args);
  const result = detailText(event.result);
  const errors = event.errors?.length ? event.errors : event.status === 'error' && event.summary && !['done', 'failed'].includes(event.summary) ? [event.summary] : [];
  return <details className="tool-detail" open={open}>
    <summary onClick={e => { e.preventDefault(); setOpen(value => !value); }}>{open ? 'Hide details' : 'Show details'}</summary>
    {open && <div className="tool-detail__body">
      <p className="tool-detail__meta">{event.app} via {SOURCES[event.source]} · {event.action}</p>
      {event.tool !== event.action && <p className="tool-detail__meta">Tool: {event.tool}</p>}
      <dl className="tool-detail__timing">
        {event.startedAt != null && <><dt>Started</dt><dd>{timestamp(event.startedAt, timeZone)}</dd></>}
        {event.completedAt != null && <><dt>Ended</dt><dd>{timestamp(event.completedAt, timeZone)}</dd></>}
        {event.durationMs != null && <><dt>Duration</dt><dd>{fmtElapsed(event.durationMs)}</dd></>}
        {event.attempts != null && event.attempts > 1 && <><dt>Attempts</dt><dd>{event.attempts}</dd></>}
      </dl>
      {event.status !== 'error' && event.summary && !['done', 'failed'].includes(event.summary) && <><h4>Outcome</h4><p className="tool-detail__note">{event.summary}</p></>}
      {event.reason && <><h4>Reason</h4><p className="tool-detail__note">{event.reason}</p></>}
      {args && <><TextBlock text={args} label="Arguments" />{event.argsTruncated !== false && <p className="tool-detail__note">{event.argsTruncated ? 'Long input was shortened when saved.' : 'Older steps may have shortened arguments. All stored input is shown.'}</p>}</>}
      {errors.map((error, index) => <div key={index}><h4>{errors.length > 1 ? `Error ${index + 1}` : 'Error'}</h4><p className="tool-detail__error">{error}</p></div>)}
      {event.actions && event.actions.length > 0 && <><h4>Actions and URLs</h4><ul className="tool-detail__actions">{event.actions.map((action, index) => <li key={index}>{action.action}{action.url && <>: {action.url}</>}</li>)}</ul></>}
      {event.image && <><h4>Image</h4><StepImage image={event.image} /></>}
      {result ? <><TextBlock text={result} label="Result" links={event.tool === 'web_search'} />{event.resultTruncated && <p className="tool-detail__note">Long output was shortened when saved.</p>}</>
        : ['queued', 'running', 'awaiting-approval'].includes(event.status) ? <p className="tool-detail__note">Result appears when the step finishes.</p> : null}
    </div>}
  </details>;
}
