import { useLayoutEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { ButtonGroup, Card, Row } from '../components/layout';
import type { HandoffLink, RunOutput } from './api';
import { handoffText, outputHref } from './useHandoffs';
import { outputPreview, repeatsShownText } from './presentation';
import { HandoffState } from './HandoffRow';
import { Markdown } from '../components/MarkdownRenderer';
import './handoffs.css';

export interface OutputCardProps {
  output?: RunOutput | null; loading?: boolean; error?: string; onRetry?: () => void;
  onSend: (output: RunOutput, targetId?: string) => void;
  openLabel?: string;
  /** Text the chat shows right above the card (the reply), so a summary that only repeats it is not shown twice. */
  shownText?: string;
  suggestions?: { link: HandoffLink; name: string }[];
}
export function OutputCard({ output, loading, error, onRetry, onSend, openLabel = 'Open', shownText }: OutputCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = summary.current;
    if (!element) { setOverflows(false); return; }
    const measure = () => setOverflows(element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * 2 + 1);
    measure(); const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [output, shownText]);
  const title = output?.provenance.declaredBy === 'auto' ? 'Output' : handoffText(output?.title ?? '');
  const preview = outputPreview(title, handoffText(output?.summary ?? ''));
  const content = repeatsShownText(preview, shownText) ? '' : preview;
  return <Card className="ho ho-output-card">
    {!output || error ? <HandoffState loading={loading} error={error} retry={onRetry} empty="No output yet" /> : <>
      <Row title={<div className="ho-output-title"><Markdown text={title} /></div>} leading={<FileText size={20} aria-hidden="true" />}
        subtitle={output.status === 'draft' ? 'Incomplete' : output.status === 'superseded' ? 'Earlier output' : 'Output'} />
      {content && <div ref={summary} className={`ho-summary${expanded ? ' is-expanded' : ''}`}><Markdown text={content} /></div>}
      {overflows && <button className="ho-button ho-button--quiet" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Show less' : 'Show more'}</button>}
      <div className="ho-chips" aria-label="Output parts">
        {(['file', 'link'] as const).map(kind => {
          const count = output.parts.filter(part => part.kind === kind).length;
          return count ? <span key={kind} className="ho-chip">{count} {kind}{count === 1 ? '' : 's'}</span> : null;
        })}
      </div>
      <ButtonGroup><button className="ho-button ho-button--primary" onClick={() => onSend(output)}>Send to agent</button>
        <a className="ho-button" href={outputHref(output.id)}>{openLabel}</a></ButtonGroup>
    </>}
  </Card>;
}
