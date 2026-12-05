// Node 22+, no packages, no I/O. Reads when a subscription CLI's plan or rate limit resets.
// companion/cli-bridge.mjs is downloaded and run as one standalone file, so it carries a verbatim copy of
// the block between the markers below. tests/failure-cause.test.mts requires both copies to stay identical.
// @limit-reset-begin
const LR_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LR_UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const LR_DAY_MS = 86_400_000;

function lrZone(zone) {
  if (typeof zone !== 'string' || !zone.trim()) return undefined;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() }).resolvedOptions().timeZone; } catch { return undefined; }
}
function lrWall(ms, zone) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(ms)) parts[part.type] = Number(part.value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour % 24, mi: parts.minute, s: parts.second };
}
function lrOffset(ms, zone) {
  const whole = ms - (((ms % 1000) + 1000) % 1000);
  const w = lrWall(whole, zone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - whole;
}
/** A wall clock time in an IANA zone as UTC ms. Day overflow (d + 1) rolls into the next month. */
function lrFromWall(y, mo, d, h, mi, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - lrOffset(guess, zone);
  return guess - lrOffset(first, zone);
}
/** Epoch seconds or ms (number or digit string), or an ISO date string, as UTC ms. */
export function limitEpoch(value) {
  if (typeof value === 'string' && /^\d{9,13}$/.test(value.trim())) value = Number(value);
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value < 1e11 ? value * 1000 : value) : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}
/** The plan window a limit message or limit type names: five_hour, "5-hour limit", weekly, per-day. */
export function limitWindow(text) {
  const t = typeof text === 'string' ? text : '';
  if (/five[_ -]?hour|\b5[_ -]?hour\b(?!s)|\b5h (?:limit|window)|\bsession limit/i.test(t)) return '5h';
  if (/seven[_ -]?day|\bweekly\b|\bper[_ -]week\b|\b7[_ -]?day (?:limit|window)/i.test(t)) return 'weekly';
  if (/\bdaily\b|per[_ -]day\b/i.test(t)) return 'daily';
  return 'unknown';
}
/** A Codex window length in minutes as a plan window. */
export function limitWindowMinutes(minutes) {
  return minutes === 300 ? '5h' : minutes === 10080 ? 'weekly' : minutes === 1440 ? 'daily' : 'unknown';
}
/** Whether limit wording describes a plan quota (usage) or a short-term request rate (rate). */
export function limitKind(text) {
  const t = typeof text === 'string' ? text : '';
  if (/usage limit|hit your limit|limit resets|limit reached\s*[|·∙•]|(?:five|5)[- ]hour limit|weekly limit|session limit|plan limit|per[_ -]day|\bquota\b/i.test(t)) return 'usage';
  if (/rate[_ -]?limit|too many requests|\b429\b/i.test(t)) return 'rate';
  return undefined;
}

const LR_MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const LR_RELATIVE = /\b(?:try again|retry|resets?|available again)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i;
const LR_CLOCK = new RegExp(String.raw`\b(?:resets?|try again|available again)\s+(?:at\s+|on\s+)?(?:${LR_MONTH}\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?(?:\s*([ap])\.?\s?m\b\.?)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?`, 'i');

/**
 * When a CLI limit resets, from its own message. Handles "resets 3pm", "resets 3:30pm (Europe/Paris)",
 * "limit resets Dec 6, 9am", "Try again at 4:10 PM", "Try again at Dec 6th, 2026 4:10 PM",
 * "try again in 2 hours 13 minutes", "resets in 3h" and "limit reached|<epoch seconds>".
 * A wall time without a zone name is in the CLI host's zone (hostTimeZone). Without one it is read as
 * UTC and marked approx. A clock time earlier than now is the next day.
 * Returns { resetsAt (UTC ms), window, approx } with only the parts it could read.
 */
export function parseCliReset(text, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const t = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ');
  const window = limitWindow(t);
  const result = (resetsAt, approx) => resetsAt === undefined
    ? (window === 'unknown' ? {} : { window })
    : { resetsAt, window, ...(approx ? { approx: true } : {}) };
  const epoch = t.match(/\|\s*(\d{10}|\d{13})\b/) ?? t.match(/"?resets?_?at"?\s*[:=]\s*(\d{10}|\d{13})\b/i);
  if (epoch) return result(limitEpoch(epoch[1]));
  const relative = t.match(LR_RELATIVE);
  if (relative) {
    let total = 0;
    for (const [, amount, unit] of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) total += Number(amount) * LR_UNIT_MS[unit[0].toLowerCase()];
    if (total > 0) return result(Math.round(now + total));
  }
  const clock = t.match(LR_CLOCK);
  if (clock) {
    const [, monthName, dayText, yearText, hourText, minuteText, meridiem, zoneName] = clock;
    let hour = Number(hourText);
    const minute = minuteText === undefined ? 0 : Number(minuteText);
    const pm = meridiem?.toLowerCase() === 'p';
    const valid = (meridiem || minuteText !== undefined) && minute <= 59 && (meridiem ? hour >= 1 && hour <= 12 : hour <= 23);
    if (valid) {
      if (meridiem) hour = (hour % 12) + (pm ? 12 : 0);
      const named = lrZone(zoneName);
      const host = named ?? lrZone(options.hostTimeZone);
      const zone = host ?? 'UTC';
      const today = lrWall(now, zone);
      let at;
      if (monthName) {
        const month = LR_MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
        const day = Number(dayText);
        const year = yearText ? Number(yearText) : today.y;
        at = lrFromWall(year, month, day, hour, minute, zone);
        if (!yearText && at < now - LR_DAY_MS) at = lrFromWall(year + 1, month, day, hour, minute, zone);
      } else {
        at = lrFromWall(today.y, today.mo, today.d, hour, minute, zone);
        if (at < now) at = lrFromWall(today.y, today.mo, today.d + 1, hour, minute, zone);
      }
      return result(at, !host);
    }
  }
  return result(undefined);
}

function lrExhausted(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return undefined;
  let best;
  for (const slot of ['primary', 'secondary']) {
    const w = snapshot[slot];
    if (!w || typeof w !== 'object') continue;
    const used = w.usedPercent ?? w.used_percent;
    const resetsAt = limitEpoch(w.resetsAt ?? w.resets_at);
    if (typeof used !== 'number' || used < 100 || resetsAt === undefined) continue;
    // With every window spent, the limit lifts when the last of them resets.
    if (!best || resetsAt > best.resetsAt) best = { resetsAt, window: limitWindowMinutes(w.windowDurationMins ?? w.window_minutes) };
  }
  return best;
}
/**
 * A reset from one structured CLI value: a Claude `rate_limit_event` (or its rate_limit_info) with status
 * "rejected" (resetsAt in epoch seconds), a Codex rate limit snapshot whose window is spent, or a usage limit
 * error body with resets_at / resets_in_seconds. Returns {} when the value says nothing about a reset.
 */
export function structuredLimitReset(value, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const info = value.type === 'rate_limit_event' ? value.rate_limit_info : value;
  if (info && typeof info === 'object' && typeof info.status === 'string' && (info.rateLimitType !== undefined || info.resetsAt !== undefined)) {
    if (info.status !== 'rejected') return {};
    const resetsAt = limitEpoch(info.resetsAt);
    const window = limitWindow(typeof info.rateLimitType === 'string' ? info.rateLimitType : '');
    return resetsAt === undefined ? { window } : { resetsAt, window };
  }
  const byId = value.rateLimitsByLimitId && typeof value.rateLimitsByLimitId === 'object' ? value.rateLimitsByLimitId : {};
  const spent = lrExhausted(byId.codex ?? value.rateLimits ?? value.rate_limits ?? value);
  if (spent) return spent;
  const body = value.error && typeof value.error === 'object' && !Array.isArray(value.error) ? value.error : value;
  const at = limitEpoch(body.resets_at ?? body.resetsAt);
  const inSeconds = body.resets_in_seconds ?? body.resetsInSeconds;
  const resetsAt = at ?? (typeof inSeconds === 'number' && Number.isFinite(inSeconds) && inSeconds >= 0 ? Math.round(now + inSeconds * 1000) : undefined);
  if (resetsAt === undefined) return {};
  const minutes = body.window_minutes ?? body.windowDurationMins;
  const window = minutes !== undefined ? limitWindowMinutes(minutes) : limitWindow(`${body.type ?? ''} ${body.message ?? ''}`);
  return { resetsAt, window };
}

function lrMessages(event, out, depth = 0) {
  if (!event || typeof event !== 'object' || depth > 3) return;
  for (const key of ['result', 'message', 'error', 'item']) {
    const value = event[key];
    if (typeof value === 'string') out.push(value);
    else if (key !== 'message' && value && typeof value === 'object') lrMessages(value, out, depth + 1);
  }
}
/**
 * The reset of a failed CLI run, from its raw stdout/stderr. Structured events (Claude rate_limit_event,
 * Codex limit bodies and snapshots) win over text; text is read only from plain lines and from the
 * result/error messages of JSON events, never from model output. The latest structured reset wins.
 */
export function cliLimitReset(provider, output, options = {}) {
  const lines = (typeof output === 'string' ? output : '').split(/\r?\n/);
  const texts = [];
  let structured = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('{')) { texts.push(trimmed); continue; }
    let event; try { event = JSON.parse(trimmed); } catch { texts.push(trimmed); continue; }
    const found = structuredLimitReset(event, options);
    if (found.resetsAt !== undefined || (found.window && structured.resetsAt === undefined)) structured = found;
    lrMessages(event, texts);
  }
  if (structured.resetsAt !== undefined) return structured;
  const parsed = parseCliReset(texts.join('\n'), { ...options, provider });
  if ((!parsed.window || parsed.window === 'unknown') && structured.window && structured.window !== 'unknown') return { ...parsed, window: structured.window };
  return parsed;
}
// @limit-reset-end
