import * as React from 'react';
import { PreviewBody } from './PreviewBody';
import { toolPreviews, type ToolPreview } from './actionPreview';
import { approvalDetails, type DetailLine } from './approvalDetails';

export function PreviewContent({ preview }: { preview: ToolPreview }) {
  return <div className={`tool-preview is-${preview.kind}`} role="group" aria-label={`${preview.kind === 'generic' ? 'Action' : preview.kind[0].toUpperCase() + preview.kind.slice(1)} preview`}>
    {!!preview.fields.length && <dl className="tool-preview__fields">{preview.fields.map((field, i) => <div key={i}>
      <dt>{field.label}</dt><dd>{field.value.length > 700 ? <PreviewBody text={field.value} /> : field.value}</dd>
    </div>)}</dl>}
    {preview.body && <PreviewBody text={preview.body} slack={preview.kind === 'slack'} />}
    {preview.notes.map((note, i) => <p className="tool-preview__note" key={i}>{note}</p>)}
  </div>;
}

function DetailRow({ line }: { line: DetailLine }) {
  const [expanded, setExpanded] = React.useState(false);
  return <li className="approval-details__line">
    <span className="approval-details__label">{line.label}:</span> <span className="approval-details__value">{line.short && !expanded ? line.short : line.value}</span>
    {line.short && <button type="button" className="approval-details__more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show more'}</button>}
  </li>;
}

/** Plain words first; the exact arguments stay one more click away under Raw. */
export function ApprovalDetails({ args }: { args: unknown }) {
  const groups = approvalDetails(args);
  const titled = groups.length > 1;
  return <details className="tool-preview__details"><summary>Details</summary>
    <div className="approval-details">
      {groups.map((group, i) => <div className="approval-details__group" key={i}>
        {titled && group.title && <p className="approval-details__title">{group.title}</p>}
        {group.lines.length
          ? <ul className="approval-details__list" aria-label={titled && group.title ? group.title : 'Details'}>{group.lines.map((line, j) => <DetailRow line={line} key={j} />)}</ul>
          : <p className="approval-details__empty">No details</p>}
      </div>)}
      <details className="approval-details__raw"><summary>Raw</summary><pre>{JSON.stringify(args, null, 2)}</pre></details>
    </div>
  </details>;
}

export function ActionPreview({ tool, args }: { tool: string; args: unknown }) {
  return <React.Fragment>{toolPreviews(tool, args).map((preview, i) => <PreviewContent preview={preview} key={i} />)}
    {args !== undefined && <ApprovalDetails args={args} />}
  </React.Fragment>;
}
