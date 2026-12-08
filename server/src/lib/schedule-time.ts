/**
 * One DST rule for routines and check-ins (MPR-04.7, adopted D5), behind flag dst_unified.
 *
 * Every slot is a wall clock time in the schedule's IANA zone; its key is the UTC instant it maps to.
 *   - Spring gap: a wall time that does not exist on that night runs at the first valid minute after
 *     the gap (02:30 in Europe/Prague on the spring night runs at 03:00).
 *   - Autumn fold: a wall time that occurs twice runs once, at its first instance. Nothing is due at
 *     the second instance.
 * Schedules whose hour field is "*" (every hour or more often) are elapsed time schedules: they are not
 * tied to a wall clock hour, so they keep every real instant (croner's own behavior).
 *
 * Pure functions. Croner is used only as a calculator in a UTC frame (no callback, never started).
 */
import { Cron } from 'croner';
import { displayTime } from './display-time.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Largest known DST shift is 2 hours; the wall window is widened by this so folds are fully covered. */
const MAX_SHIFT = 2 * HOUR;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall clock reading at an instant, as milliseconds in a UTC frame (Date.UTC of the local fields). */
export function wallOf(instant: number, tz: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(instant))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second) + (instant % 1000 + 1000) % 1000;
}
/** Offset of the zone from UTC at an instant, in milliseconds. */
export const offsetAt = (instant: number, tz: string) => wallOf(instant, tz) - instant;

/**
 * The instant a wall clock time maps to under D5. fold: the first instance. gap: the first valid minute
 * after the gap (the transition instant). gap is true when the wall time did not exist.
 */
export function wallToInstant(wall: number, tz: string): { instant: number; gap: boolean } {
  const before = offsetAt(wall - DAY, tz), after = offsetAt(wall + DAY, tz);
  const candidates = [...new Set([before, after, offsetAt(wall, tz)])].map(o => wall - o).filter(t => wallOf(t, tz) === wall);
  if (candidates.length) return { instant: Math.min(...candidates), gap: false };
  // A gap: the clock jumped from `before` to a larger offset. Find the transition instant by bisection.
  let lo = wall - Math.max(before, after), hi = wall - Math.min(before, after);
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (offsetAt(mid, tz) === before) lo = mid; else hi = mid;
  }
  // Minute precision: zones change on a whole minute.
  return { instant: Math.ceil(hi / MINUTE) * MINUTE, gap: true };
}

/** Local "YYYY-MM-DD HH:MM" from a UTC frame wall value. */
const localKey = (wall: number) => new Date(wall).toISOString().slice(0, 16).replace('T', ' ');
/** UTC frame wall value of a local "YYYY-MM-DD HH:MM". */
const wallFromKey = (key: string) => Date.parse(`${key.slice(0, 10)}T${key.slice(11, 16)}:00Z`);

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};
export function normalizeSchedule(schedule: string): string {
  const value = schedule.trim();
  if (value.startsWith('@')) {
    const cron = MACROS[value.toLowerCase()];
    if (!cron) throw new Error('Unsupported schedule macro. Use hourly, daily, weekly, monthly or yearly.');
    return cron;
  }
  if (/^\d{4}-/.test(value)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value) || !Number.isFinite(Date.parse(/[Zz]|[+-]\d{2}:\d{2}$/.test(value) ? value : value + 'Z')))
      throw new Error('Use an ISO date and time, with an optional UTC offset.');
    return value;
  }
  const fields = value.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) throw new Error('Use a five or six field cron schedule.');
  return value;
}
export function validateRoutineSchedule(schedule: string, timezone: string) {
  new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  const value = normalizeSchedule(schedule);
  new Cron(value, { paused: true, timezone });
}

export const isOneTimeSchedule = (schedule: string) => /^\d{4}-\d{2}-\d{2}T/.test(schedule.trim());
/** Hour field "*": the schedule fires at least every hour and follows elapsed time. */
export function isElapsedSchedule(schedule: string) {
  const fields = normalizeSchedule(schedule).split(/\s+/);
  if (fields.length < 5 || fields[0].startsWith('@')) return false;
  const hour = fields.length >= 6 ? fields[2] : fields[1];
  return hour === '*';
}

export type SlotSummary = { count: number; first: number; last: number; prev: number };
const MAX_SLOTS = 100_000;

function summarize(instants: Iterable<number>, from: number, to: number): SlotSummary | null {
  let count = 0, first = 0, last = 0, prev = 0, seen = -Infinity;
  for (const t of instants) {
    if (t <= from || t > to || t <= seen) continue; // instants arrive ascending; equal instants are one slot
    seen = t; count++; prev = last; last = t; if (count === 1) first = t;
  }
  return count ? { count, first, last, prev } : null;
}

/** Ascending D5 instants of a wall clock schedule whose wall time lies in (wallFrom, wallTo]. */
function* wallSlots(schedule: string, tz: string, wallFrom: number, wallTo: number) {
  const cron = new Cron(schedule, { timezone: 'Etc/UTC', paused: true });
  let n = 0;
  for (let d = cron.nextRun(new Date(wallFrom)); d && d.getTime() <= wallTo && n < MAX_SLOTS * 2; d = cron.nextRun(d), n++) {
    yield wallToInstant(d.getTime(), tz).instant;
  }
}

/**
 * Slots of a routine schedule in (from, to] under D5. Same shape as the S5 calculator so the scan can use
 * either. One-time and elapsed time schedules are computed by croner in the zone (already D5 compatible).
 */
export function scheduleSlotsBetween(schedule: string, tz: string, from: number, to: number): SlotSummary | null {
  schedule = normalizeSchedule(schedule);
  if (isOneTimeSchedule(schedule)) {
    const explicit = /(?:Z|[+-]\d{2}:\d{2})$/.test(schedule);
    const instant = explicit ? Date.parse(schedule) : wallToInstant(Date.parse(schedule + 'Z'), tz).instant;
    return summarize([instant], from, to);
  }
  if (isElapsedSchedule(schedule)) {
    const cron = new Cron(schedule, { timezone: tz, paused: true });
    const zoned = function* () {
      let n = 0;
      for (let d = cron.nextRun(new Date(from)); d && d.getTime() <= to && n < MAX_SLOTS; d = cron.nextRun(d), n++) yield d.getTime();
    };
    return summarize(zoned(), from, to);
  }
  return summarize(wallSlots(schedule, tz, wallOf(from, tz) - MAX_SHIFT, wallOf(to, tz) + MAX_SHIFT), from, to);
}

/**
 * B3.3: when a routine slot at `instant` stands in for a wall time that did not exist (spring gap),
 * the missing wall time (UTC frame). Otherwise null.
 */
export function gapWallFor(schedule: string, tz: string, instant: number): number | null {
  schedule = normalizeSchedule(schedule);
  if (isOneTimeSchedule(schedule)) {
    if (/(?:Z|[+-]\d{2}:\d{2})$/.test(schedule)) return null;
    const wall = Date.parse(schedule + 'Z'), mapped = wallToInstant(wall, tz);
    return mapped.gap && mapped.instant === instant ? wall : null;
  }
  if (isElapsedSchedule(schedule)) return null;
  const wallAt = wallOf(instant, tz), wallBefore = wallOf(instant - MINUTE, tz);
  if (wallAt - wallBefore <= MINUTE) return null; // no clock jump right before this instant
  try {
    const d = new Cron(schedule, { timezone: 'Etc/UTC', paused: true }).nextRun(new Date(wallBefore));
    return d && d.getTime() < wallAt ? d.getTime() : null;
  } catch { return null; }
}

/** "9:00 AM" for an instant in a zone (the S5 history copy format). */
export const clockAt = displayTime;
/** "2:30 AM" for a UTC frame wall value. */
export const clockOfWall = (wall: number) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'Etc/UTC', hour: 'numeric', minute: '2-digit' }).format(new Date(wall)).replace(/[\u202f\u00a0]/g, ' ');

/** B3.3 exact copy for a run admitted at the first valid minute after a spring gap. */
export function gapRunNote(schedule: string, tz: string, instant: number): string | undefined {
  const wall = gapWallFor(schedule, tz, instant);
  return wall === null ? undefined : `Ran at ${clockAt(instant, tz)}: ${clockOfWall(wall)} did not exist on this night because of the clock change.`;
}

/**
 * Check-ins (proactive.ts discover) under D5: daily "HH:MM" slots whose instant lies after the baseline
 * (a local "YYYY-MM-DD HH:MM", mapped with D5) and at or before `time`. Returns the same local slot keys
 * the check-in tables use. O(number of times): instants of one wall time grow with the date, so only the
 * first and last day need a lookup.
 */
export function dailySlotsBetween(tz: string, times: string[], baseline: string, time: number) {
  const baseInstant = wallToInstant(wallFromKey(baseline), tz).instant;
  const nowLocal = localKey(wallOf(time, tz));
  const startDay = Date.parse(`${baseline.slice(0, 10)}T00:00:00Z`) / DAY, endDay = Date.parse(`${nowLocal.slice(0, 10)}T00:00:00Z`) / DAY;
  const at = (day: number, hm: string) => wallToInstant(day * DAY + Number(hm.slice(0, 2)) * HOUR + Number(hm.slice(3, 5)) * MINUTE, tz).instant;
  let count = 0, first: string | undefined, last: string | undefined;
  for (const slot of times) {
    const firstDay = startDay + (at(startDay, slot) <= baseInstant ? 1 : 0), lastDay = endDay - (at(endDay, slot) > time ? 1 : 0);
    if (firstDay > lastDay) continue;
    count += lastDay - firstDay + 1;
    const f = `${new Date(firstDay * DAY).toISOString().slice(0, 10)} ${slot}`, l = `${new Date(lastDay * DAY).toISOString().slice(0, 10)} ${slot}`;
    if (!first || f < first) first = f;
    if (!last || l > last) last = l;
  }
  return { count, first, last };
}
