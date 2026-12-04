import { useCallback, useRef, useState } from 'react';
import { useStore } from '../store';

/** Seq of the newest message the user sent in a conversation, or 0. */
export function latestUserSeq(rows: Record<number, { seq: number; body: { type: string; role?: string; from?: { kind?: string } } }> | undefined): number {
  let latest = 0;
  for (const row of Object.values(rows ?? {})) {
    if (row.seq > latest && row.body.type === 'message' && row.body.role === 'user'
      && row.body.from?.kind !== 'bot' && row.body.from?.kind !== 'routine') latest = row.seq;
  }
  return latest;
}

/**
 * A one-off status (for example "QA Test Bot activated.") that belongs to the
 * moment it happened. It disappears as soon as the user sends the next message,
 * so it can never read as the reply to a later turn.
 */
export function useUntilNextTurn(botId: string): [string | null, (text: string | null) => void] {
  const latest = useStore(state => latestUserSeq(state.transcripts[botId]?.bySeq as never));
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const [status, setStatus] = useState<{ text: string; afterSeq: number } | null>(null);
  const show = useCallback((text: string | null) => setStatus(text === null ? null : { text, afterSeq: latestRef.current }), []);
  return [status && latest <= status.afterSeq ? status.text : null, show];
}
