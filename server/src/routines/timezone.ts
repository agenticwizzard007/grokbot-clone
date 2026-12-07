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
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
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
  'Asia/Kolkata': ['India', 'Kolkata', 'Calcutta'],
  'Asia/Kathmandu': ['Nepal', 'Kathmandu', 'Katmandu'],
  'Asia/Tokyo': ['Japan'], 'Asia/Seoul': ['South Korea'],
  'Europe/Berlin': ['Germany'], 'Europe/Rome': ['Italy'],
  'Asia/Riyadh': ['Saudi Arabia'], 'UTC': ['UTC', 'GMT'],
})) for (const name of names) alias(name, zone);

/** Small deterministic vocabulary. Code, blockquotes and negated/example clauses are not choices. */
function zoneChoice(text: string, timezone: string): boolean | null {
  const wanted = canonicalZone(timezone);
  if (!wanted) return null;
  const plain = text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/```[\s\S]*?```/g, ' ').replace(/^\s*>.*$/gm, ' ');
  for (const clause of plain.split(/[.!?;\n]+/).reverse()) {
    if (/\bexample\b/.test(clause)) continue;
    const named = clause.match(/\b[a-z][a-z_+-]*(?:\/[a-z0-9_+-]+)+/g) ?? [];
    // Read IANA names separately from location labels; an unrelated region's city cannot
    // authorize a supplied zone through a shared offset or a partial word match.
    let matches = named.some(name => canonicalZone(name) === wanted);
    for (const [name, zones] of aliases) {
      if (zones.size !== 1 || !zones.has(wanted)) continue;
      if (new RegExp(`(?:^|[^\\p{L}\\p{N}/])${escape(name)}(?=$|[^\\p{L}\\p{N}/])`, 'u').test(normalize(clause))) matches = true;
    }
    if (matches) return !/\b(?:no|not|never|don't|do not|isn't|is not|avoid|except|without|instead of|rather than)\b/.test(clause);
  }
  return null;
}
export const namesTimezone = (text: string, timezone: string): boolean => zoneChoice(text, timezone) === true;

/** Only this owned Bot's current, durable human conversation is evidence. No model assertion. */
function userNamedZone(userId: string, botId: string, zone: string): boolean {
  const rows = db.prepare(`SELECT r.body FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE b.id=? AND b.user_id=? AND r.kind='message' AND json_valid(r.body)
      AND json_extract(r.body,'$.role')='user' ORDER BY r.seq DESC`).iterate(botId, userId) as Iterable<{ body: string }>;
  for (const row of rows) {
    const body = JSON.parse(row.body);
    if (!isHumanUserMessage(body) || body.streaming || typeof body.text !== 'string') continue;
    const choice = zoneChoice(body.text, zone);
    if (choice !== null) return choice; // A newer rejection revokes an older choice of this zone.
  }
  return false;
}

/** An omitted update preserves its zone; an unsupported model guess cannot select a zone. */
export function routineTimezone(input: { userId: string; botId: string; jobId?: string; operation: 'create_routine' | 'update_routine'; supplied?: unknown; current?: string }): string {
  assertTenant(input.userId);
  if (!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(input.botId, input.userId)) throw new Error('Bot not found.');
  const fallback = accountTimezone(input.userId);
  if (input.supplied === undefined || input.supplied === null || input.supplied === '') return input.current || fallback;
  const supplied = canonicalZone(input.supplied);
  if (supplied && userNamedZone(input.userId, input.botId, supplied)) return String(input.supplied).trim();
  // Preserve a different routine zone explicitly chosen in this conversation. The account
  // preference itself is never written here. Ungrounded legacy guesses are not grandfathered.
  const effective = input.current && userNamedZone(input.userId, input.botId, input.current) ? input.current : fallback;
  observe({ flag: 'routine_occurrences', kind: 'routine_timezone', decision: 'ignored_unstated_zone',
    userId: input.userId, botId: input.botId, jobId: input.jobId,
    detail: { operation: input.operation, suppliedZone: supplied, effectiveZone: effective } });
  return effective;
}
