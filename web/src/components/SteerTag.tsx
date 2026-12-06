import type { Row } from '@shared/types';
import { useSteerTagOf, useStillQueued } from '../lib/steer';
import { useSteer } from '../lib/steerFlags';

/**
 * S18 (turn_steer): "Steered", "Queued" or "Sent as a new message" under one of the person's
 * messages. With the flag off a bubble only watches the flag, so long transcripts cost nothing extra.
 */
export function SteerTag({ row }: { row: Row }) {
  const on = useSteer(s => s.flags.turnSteer === 'on');
  return on ? <SteerTagOn row={row} /> : null;
}

function SteerTagOn({ row }: { row: Row }) {
  const tag = useSteerTagOf(row);
  if (tag === 'queued') return <QueuedTag row={row} />;
  return tag ? <Tag text={tag.text} title={tag.title} /> : null;
}

function QueuedTag({ row }: { row: Row }) {
  return useStillQueued(row) ? <Tag text="Queued" /> : null;
}

const Tag = ({ text, title }: { text: string; title?: string }) => <span className="bubble__steer-tag" title={title} data-steer-tag="">{text}</span>;
