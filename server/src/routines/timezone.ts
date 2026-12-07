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
    // Asking what a city's clock reads is not selecting it for a schedule.
    if (!/^(?:how|what)\s+about\b/.test(clause)
      && /^(?:(?:please\s+)?(?:tell|show)\s+me\s+)?(?:what|when|where|why|how)\b/.test(clause)) continue;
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
        const negative = /\b(?:(?:not|don't|do not|never|instead of)\s+(?:(?:use|want(?:\s+to\s+use)?|in)\s+)?|never\s+mind\s+|stop\s+using\s+|forget\s+)(?:the\s+)?$/.test(before);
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

/** Answer jobs include the bot's question for model context. Only the answer is human input. */
function humanJobText(botId: string, jobId: string, text: string): string {
  if (!text.startsWith('[Answer to "')) return text;
  const card = db.prepare(`SELECT json_extract(body,'$.answer') answer FROM rows
    WHERE bot_id=? AND kind='card' AND json_valid(body) AND json_extract(body,'$.card')='question'
      AND json_extract(body,'$.answerJobId')=? ORDER BY seq DESC LIMIT 1`).get(botId, jobId) as { answer: unknown } | undefined;
  const answer = typeof card?.answer === 'string' ? card.answer : text;
  if (!answer.startsWith('[Answer to "')) return answer;
  // Older answer jobs may lack a linked card. Greedy removal also handles quoted/multiline
  // questions without leaving any of the bot's question behind as a human selection.
  const end = answer.lastIndexOf('"]');
  return end < 0 ? '' : answer.slice(end + 2).trimStart();
}

/** Durable human input survives plan holds, approval continuations and restart recovery.
 * Follow only owned job links; generated wait/system prompts never become human evidence. */
function jobEvidence(input: ZoneInput, sources: string[]): { text: string; createdAt: number }[] {
  const evidence: { text: string; createdAt: number }[] = [];
  const seen = new Set<string>();
  const readJob = db.prepare('SELECT trigger,created_at FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=?');
  let id = input.jobId;
  while (id && !seen.has(id) && seen.size < 1000) {
    seen.add(id);
    const job = readJob.get(id, input.userId, input.botId) as { trigger: string; created_at: number } | undefined;
    if (!job) break;
    let trigger: any;
    try { trigger = JSON.parse(job.trigger); } catch { break; }
    if (!trigger || trigger.audience === 'internal' || (trigger.roomId && !sources.includes(trigger.roomId))) break;
    if (trigger.type === 'user' && typeof trigger.text === 'string') evidence.push({ text: humanJobText(input.botId, id, trigger.text), createdAt: job.created_at });
    let parent: unknown;
    if (trigger.type === 'wait' && typeof trigger.waitId === 'string') {
      const wait = db.prepare("SELECT origin_job_id FROM bot_waits WHERE id=? AND user_id=? AND bot_id=? AND kind='limit_reset' AND fired_job_id=?")
        .get(trigger.waitId, input.userId, input.botId, id) as { origin_job_id: string | null } | undefined;
      parent = wait?.origin_job_id;
    } else if (['user', 'resume', 'system'].includes(trigger.type)) parent = trigger.restartOfJobId ?? trigger.parentJobId;
    id = typeof parent === 'string' ? parent : undefined;
  }
  return evidence;
}

/** A replay considers every human row since its original input, including later corrections. */
function userNamedZone(input: ZoneInput, zone: string): boolean {
  const { userId, botId, roomId } = input;
  const sources = [botId];
  if (roomId) {
    const room = db.prepare("SELECT members FROM bots WHERE id=? AND user_id=? AND kind='room'").get(roomId, userId) as { members: string } | undefined;
    try { if (room && JSON.parse(room.members).includes(botId)) sources.push(roomId); } catch { /* Invalid membership is not evidence. */ }
  }
  const evidence = jobEvidence(input, sources);
  const oldest = evidence.reduce((at, item) => Math.min(at, item.createdAt), Date.now() - RECENT_MS);
  const rows = db.prepare(`SELECT r.body,r.created_at FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE b.id IN (${sources.map(() => '?').join(',')}) AND b.user_id=? AND r.created_at>=? AND r.kind='message' AND json_valid(r.body)
      AND json_extract(r.body,'$.role')='user' AND COALESCE(json_extract(r.body,'$.audience'),'user')!='internal'
      AND COALESCE(json_extract(r.body,'$.streaming'),0)=0
      AND COALESCE(json_extract(r.body,'$.from.kind'),'') IN ('','human','user','voice','imessage','sms','whatsapp')
    ORDER BY r.created_at DESC, (r.bot_id=?) DESC, r.seq DESC LIMIT ?`)
    .iterate(...sources, userId, oldest, roomId ?? botId, evidence.length ? -1 : RECENT_MESSAGES) as Iterable<{ body: string; created_at: number }>;
  const recent: { text: string; createdAt: number }[] = [];
  for (const row of rows) {
    const body = JSON.parse(row.body);
    if (!isHumanUserMessage(body) || body.streaming || typeof body.text !== 'string') continue;
    recent.push({ text: body.text, createdAt: row.created_at });
  }
  // At an equal millisecond the newest transcript seq is later evidence than job admission.
  for (const item of [...recent, ...evidence].sort((a, b) => b.createdAt - a.createdAt)) {
    const choice = zoneChoice(item.text, zone);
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
  // An ungrounded update is an omitted zone, not permission to re-time an existing routine.
  // Only creation falls back to the account zone. The account preference is never written.
  const effective = input.current || fallback;
  if (!supplied || supplied !== canonicalZone(effective)) observe({ flag: 'routine_occurrences', kind: 'routine_timezone', decision: 'ignored_unstated_zone',
    userId: input.userId, botId: input.botId, jobId: input.jobId,
    detail: { operation: input.operation, suppliedZone: supplied, effectiveZone: effective } });
  return effective;
}
