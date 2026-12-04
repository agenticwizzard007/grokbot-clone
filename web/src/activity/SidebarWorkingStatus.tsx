import { useEffect, useState } from 'react';
import type { Bot, LiveState } from '@shared/types';
import { WorkingGlyph } from './WorkingGlyph';
import { shortElapsed, workingText } from './liveStep';

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time className="sidebar-working__time" dateTime={new Date(since).toISOString()} aria-hidden="true">{shortElapsed(now - since)}</time>;
}

/**
 * Sidebar status for a Bot. While the server reports a run in progress it shows
 * the animated glyph, the current step and the run's elapsed time; otherwise it
 * renders the existing static label unchanged.
 */
export function SidebarWorkingStatus({ bot, live, working, fallback }: { bot: Bot; live: LiveState | undefined; working: boolean; fallback: string }) {
  if (!working) return <span className="bot-row__preview sidebar-status">{fallback}</span>;
  const text = workingText(bot, live);
  const since = live?.startedAt ?? live?.activity?.since ?? null;
  return <span className="bot-row__preview sidebar-status sidebar-working" data-working="true">
    <WorkingGlyph />
    <span className="sidebar-working__text" key={text}>{text}</span>
    {since !== null && <Elapsed since={since} />}
  </span>;
}
