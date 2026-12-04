import { useState } from 'react';
import type { ActivityEvent } from '@shared/activity/types';
import { redactText } from '@shared/activity/redact';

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

/**
 * Arguments and result for one tool call, collapsed by default. Everything shown
 * was redacted on the server; the client redacts again before rendering.
 */
export function ToolCallDetail({ event }: { event: ActivityEvent }) {
  const args = event.argsDetail ? redactText(event.argsDetail) : '';
  const result = event.result ? redactText(event.result) : '';
  const summary = event.summary && !['done', 'failed'].includes(event.summary) ? redactText(event.summary) : '';
  if (!args && !result && !summary) return null;
  return <details className="tool-detail">
    <summary>Details</summary>
    <div className="tool-detail__body">
      <p className="tool-detail__meta">{event.app}{event.source === 'composio' ? ' via Composio' : event.source === 'mcp' ? ' via MCP' : ''} · {event.action}</p>
      {args && <><h4>Arguments</h4><Truncated text={args} label="Arguments" /></>}
      {event.status === 'error' && summary && <><h4>Error</h4><p className="tool-detail__error">{summary}</p></>}
      {result ? <><h4>Result</h4><Truncated text={result} label="Result" />{event.resultTruncated && <p className="tool-detail__note">Long output was shortened when saved.</p>}</>
        : ['queued', 'running', 'awaiting-approval'].includes(event.status) ? <p className="tool-detail__note">Result appears when the step finishes.</p> : null}
    </div>
  </details>;
}
