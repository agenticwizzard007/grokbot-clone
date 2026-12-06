import { useState } from 'react';
import type { Routine } from '@shared/types';
import type { RoutineStripFields } from '@shared/routines/strip-types';
import { weekText } from '../../lib/runStrip';
import './runStrip.css';

/**
 * S7 (routine_strip on): up to 7 outcome dots, oldest first, with "<ok> of <total> ran this week"
 * and "Next: <day> <time>" beside them (B2.1). Pointer devices get a hover tooltip; a tap (or
 * click) reveals the same text under the dots, which is the only way at phone widths. Renders
 * nothing when the server sent no strip, so with the flag off the row equals main.
 */
export function RunStrip({ routine }: { routine: Routine }) {
  const r = routine as Routine & Partial<RoutineStripFields>;
  const [open, setOpen] = useState<number>();
  if (!r.strip || !r.week) return null;
  const shown = open !== undefined ? r.strip[open] : undefined;
  return <div className="run-strip" data-run-strip={r.id}>
    {r.strip.length > 0 && <ol className="run-strip__dots" aria-label={`Last ${r.strip.length} outcomes for ${r.name}, oldest first`}>
      {r.strip.map((o, i) => <li key={`${o.at}:${o.runId ?? i}`}>
        <button type="button" className={`run-strip__dot run-strip__dot--${o.kind}`} data-tip={o.label} aria-label={o.label}
          aria-pressed={open === i} onClick={() => setOpen(open === i ? undefined : i)} />
      </li>)}
    </ol>}
    <span className="run-strip__text">
      <span className="run-strip__week">{weekText(r.week)}</span>
      {r.nextLabel && <span className="run-strip__next">{r.nextLabel}</span>}
    </span>
    {shown && <p className="run-strip__tip" role="status">{shown.label}</p>}
  </div>;
}
