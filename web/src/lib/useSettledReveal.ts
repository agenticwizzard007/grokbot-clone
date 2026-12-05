import { useEffect, useState, type CSSProperties } from 'react';

/**
 * Pages that assemble from several requests (Settings > Usage, Settings > Agents) used to paint a
 * "Loading" line and then grow section by section, moving everything below it (CLS up to 0.23).
 * Keep the page laid out but not painted (visibility: hidden) until its first data is in, then show
 * it in one step after the next frame. Never holds the page back for longer than maxMs.
 */
export function useSettledReveal(ready: boolean, maxMs = 1500) {
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (revealed) return;
    const cap = setTimeout(() => setRevealed(true), maxMs);
    let frame = 0;
    // Two frames: children commit their own layout effects and measurements first.
    if (ready) frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setRevealed(true)); });
    return () => { clearTimeout(cap); cancelAnimationFrame(frame); };
  }, [ready, revealed, maxMs]);
  const style: CSSProperties | undefined = revealed ? undefined : { visibility: 'hidden' };
  return { revealed, style, busy: revealed ? undefined : true };
}
