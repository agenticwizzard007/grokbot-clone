// S7 run outcome strip (flag routine_strip): copy for the parts the client formats. The dot
// tooltips (B2.1, B2.3) and "Next: ..." come from the server, in the routine's time zone.
import type { RunProgress } from '@shared/routines/strip-types';

/** "<ok> of <total> ran this week" (B2.1). */
export const weekText = (week: { ok: number; total: number }) => `${week.ok} of ${week.total} ran this week`;

/** "45 sec", "3 min", "2 hr". */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} sec`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr`;
}

/** B2.2: "Running for <n> min, last step <age> ago: <step label>". Without a recorded step only the age shows (and no spinner). */
export function runningText(progress: RunProgress, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((now - progress.startedAt) / 60_000));
  const age = `Running for ${minutes} min`;
  return progress.step ? `${age}, last step ${ageText(now - progress.step.at)} ago: ${progress.step.label}` : age;
}
