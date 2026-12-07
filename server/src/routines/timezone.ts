import { db } from '../db.js';
import { assertTenant } from '../deployment.js';
import { isHumanUserMessage } from '../knowledge/sessions.js';
import { observe } from '../lib/flags.js';
import { accountTimezone } from '../proactive.js';

/** Do not equate zones just because their offsets happen to match today. */
function canonicalZone(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 100) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).resolvedOptions().timeZone; }
  catch { return null; }
}
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’‘]/g, "'");
const normalize = (text: string) => fold(text).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const aliases = new Map<string, Set<string>>();
function alias(name: string, zone: string) {
  const canonical = canonicalZone(zone);
  if (!canonical) return;
  const key = normalize(name), zones = aliases.get(key) ?? new Set<string>();
  zones.add(canonical); aliases.set(key, zones);
}
// IANA's location names, not a geocoder or a model inference. Ambiguous city names fail closed.
for (const zone of Intl.supportedValuesOf('timeZone')) alias(zone.split('/').at(-1)!, zone);
// Explicit aliases only. Multi-zone countries (US, Canada, Australia, etc.) and ambiguous
// abbreviations (CST, IST, etc.) deliberately do not select a zone.
for (const [zone, names] of Object.entries({
  'Europe/London': ['United Kingdom', 'UK', 'Britain', 'England'],
  'Asia/Dubai': ['United Arab Emirates', 'UAE', 'Abu Dhabi'],
  'Asia/Kolkata': ['India', 'Kolkata', 'Calcutta', 'Mumbai', 'Delhi', 'New Delhi'],
  'Asia/Kathmandu': ['Nepal', 'Kathmandu', 'Katmandu'],
  'Asia/Tokyo': ['Japan'], 'Asia/Seoul': ['South Korea'],
  'Europe/Berlin': ['Germany'], 'Europe/Rome': ['Italy'],
  'Asia/Riyadh': ['Saudi Arabia'], 'UTC': ['UTC', 'GMT'],
  'Europe/Kyiv': ['Kyiv'], 'Asia/Ho_Chi_Minh': ['Ho Chi Minh', 'Ho Chi Minh City'],
  'America/Sao_Paulo': ['São Paulo'], 'America/Los_Angeles': ['San Francisco'],
})) for (const name of names) alias(name, zone);

/** A name needs a neighboring zone cue or a self-location statement, never just a destination. */
function zoneChoice(text: string, timezone: string): boolean | null {
  const wanted = canonicalZone(timezone);
  if (!wanted) return null;
  const plain = fold(text).replace(/```[\s\S]*?```/g, ' ').replace(/^\s*>.*$/gm, ' ');
  for (const raw of plain.split(/[.!?;,\n]+|\bbut\b/).reverse()) {
    const clause = normalize(raw);
    if (/\bexample\b/.test(clause)) continue;
    const names = new Set<string>();
    for (const match of raw.matchAll(/\b[a-z][a-z_+-]*(?:\/[a-z0-9_+-]+)+/g)) {
      if (canonicalZone(match[0]) === wanted) names.add(normalize(match[0]));
    }
    for (const [name, zones] of aliases) {
      if (zones.size === 1 && zones.has(wanted)) names.add(name);
    }
    const mentions: { index: number; value: boolean }[] = [];
    for (const name of names) {
      const pattern = new RegExp(`(?<![\\p{L}\\p{N}/])${escape(name)}(?![\\p{L}\\p{N}/])`, 'gu');
      for (const match of clause.matchAll(pattern)) {
        const before = clause.slice(0, match.index), after = clause.slice(match.index + match[0].length);
        // Only negation immediately governing this name counts. Unrelated instructions such
        // as "don't forget attachments" and "no matter what" cannot revoke the chosen zone.
        const negative = /\b(?:not|don't|do not|never|instead of)\s+(?:use\s+)?(?:the\s+)?$/.test(before);
        const cueAfter = /^\s+(?:time(?:\s*zone)?|tz)\b/.test(after);
        const cueBefore = /\bmy\s+(?:time\s*zone|tz)\s*(?:is|:|=)\s*(?:the\s+)?$/.test(before)
          || /\bi(?:\s+live|\s+am\s+based|'m\s+based)\s+in\s+(?:the\s+)?$/.test(before);
        // Exact IANA/UTC identifiers are unambiguous when explicitly selected with "use".
        const identifier = name.includes('/') || name === 'utc' || name === 'gmt';
        const selectedIdentifier = identifier && /\buse\s+(?:the\s+)?$/.test(before);
        if (negative || cueAfter || cueBefore || selectedIdentifier) mentions.push({ index: match.index, value: !negative });
      }
    }
    if (mentions.length) return mentions.sort((a, b) => b.index - a.index)[0].value;
  }
  return null;
}
export const namesTimezone = (text: string, timezone: string): boolean => zoneChoice(text, timezone) === true;

const RECENT_MESSAGES = 5;
const RECENT_MS = 60 * 60_000;
type ZoneInput = { userId: string; botId: string; jobId?: string; roomId?: string; operation: 'create_routine' | 'update_routine'; supplied?: unknown; current?: string };

/** At most five recent human messages, no older than one hour, in this conversation/room. */
function userNamedZone(input: ZoneInput, zone: string): boolean {
  const { userId, botId, roomId } = input;
  const sources = [botId];
  if (roomId) {
    const room = db.prepare("SELECT members FROM bots WHERE id=? AND user_id=? AND kind='room'").get(roomId, userId) as { members: string } | undefined;
    try { if (room && JSON.parse(room.members).includes(botId)) sources.push(roomId); } catch { /* Invalid membership is not evidence. */ }
  }
  const rows = db.prepare(`SELECT r.body FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE b.id IN (${sources.map(() => '?').join(',')}) AND b.user_id=? AND r.created_at>=? AND r.kind='message' AND json_valid(r.body)
      AND json_extract(r.body,'$.role')='user' AND COALESCE(json_extract(r.body,'$.audience'),'user')!='internal'
      AND COALESCE(json_extract(r.body,'$.streaming'),0)=0
      AND COALESCE(json_extract(r.body,'$.from.kind'),'') IN ('','human','user','voice','imessage','sms','whatsapp')
    ORDER BY r.created_at DESC, (r.bot_id=?) DESC, r.seq DESC LIMIT ?`)
    .iterate(...sources, userId, Date.now() - RECENT_MS, roomId ?? botId, RECENT_MESSAGES) as Iterable<{ body: string }>;
  for (const row of rows) {
    const body = JSON.parse(row.body);
    if (!isHumanUserMessage(body) || body.streaming || typeof body.text !== 'string') continue;
    const choice = zoneChoice(body.text, zone);
    if (choice !== null) return choice; // A newer rejection revokes an older choice of this zone.
  }
  return false;
}

/** An omitted update preserves its zone; an unsupported model guess cannot select a zone. */
export function routineTimezone(input: ZoneInput): string {
  assertTenant(input.userId);
  if (!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(input.botId, input.userId)) throw new Error('Bot not found.');
  const fallback = accountTimezone(input.userId);
  if (input.supplied === undefined || input.supplied === null || input.supplied === '') return input.current || fallback;
  const supplied = canonicalZone(input.supplied);
  // A repeated zone is not a new selection. Preserve paused/imported routines and the exact
  // stored spelling even when the same IANA zone is supplied under an equivalent alias.
  if (input.current && supplied && supplied === canonicalZone(input.current)) return input.current;
  if (supplied && userNamedZone(input, supplied)) return String(input.supplied).trim();
  // Preserve a different routine zone explicitly chosen in this conversation. The account
  // preference itself is never written here. Ungrounded legacy guesses are not grandfathered.
  const effective = input.current && userNamedZone(input, input.current) ? input.current : fallback;
  if (!supplied || supplied !== canonicalZone(effective)) observe({ flag: 'routine_occurrences', kind: 'routine_timezone', decision: 'ignored_unstated_zone',
    userId: input.userId, botId: input.botId, jobId: input.jobId,
    detail: { operation: input.operation, suppliedZone: supplied, effectiveZone: effective } });
  return effective;
}
