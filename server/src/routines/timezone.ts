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

const namesByZone = new Map<string, string[]>();
for (const [name, zones] of aliases) if (zones.size === 1) {
  const [zone] = zones, names = namesByZone.get(zone) ?? [];
  names.push(name); namesByZone.set(zone, names);
}

/** Compile this zone's vocabulary once for the entire evidence evaluation. */
function zoneMatcher(timezone: string): (text: string) => boolean | null {
  const wanted = canonicalZone(timezone);
  if (!wanted) return () => null;
  const patterns = new Map<string, RegExp>();
  const add = (name: string) => {
    if (!patterns.has(name)) patterns.set(name, new RegExp(`(?<![\\p{L}\\p{N}/])${escape(name)}(?![\\p{L}\\p{N}/])`, 'gu'));
  };
  for (const name of namesByZone.get(wanted) ?? []) add(name);
  const checkedIana = new Set<string>();
  // IANA aliases not present in supportedValuesOf are canonicalized at most once per call.
  return (text: string) => {
    const plain = fold(text).replace(/```[\s\S]*?```/g, ' ').replace(/^\s*>.*$/gm, ' ');
    for (const match of plain.matchAll(/\b[a-z][a-z_+-]*(?:\/[a-z0-9_+-]+)+/g)) {
      if (checkedIana.has(match[0])) continue;
      checkedIana.add(match[0]);
      if (canonicalZone(match[0]) === wanted) add(normalize(match[0]));
    }
    for (const raw of plain.split(/[.!?;,\n]+|\bbut\b/).reverse()) {
      const clause = normalize(raw);
      if (/\bexample\b/.test(clause)) continue;
      // Asking what a city's clock reads is not selecting it for a schedule.
      if (!/^(?:how|what)\s+about\b/.test(clause)
        && /^(?:(?:please\s+)?(?:tell|show)\s+me\s+)?(?:what|when|where|why|how)\b/.test(clause)) continue;
      const mentions: { index: number; value: boolean }[] = [];
      for (const [name, pattern] of patterns) {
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
  };
}
export const namesTimezone = (text: string, timezone: string): boolean => zoneMatcher(timezone)(text) === true;

const RECENT_MESSAGES = 5;
const RECENT_MS = 60 * 60_000;
const REPLAY_MESSAGES = 200;
const REPLAY_MS = 24 * RECENT_MS;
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
function jobEvidence(input: ZoneInput, sources: string[], oldestLinkedAt: number): { text: string; createdAt: number }[] {
  const evidence: { text: string; createdAt: number }[] = [];
  const seen = new Set<string>();
  const readJob = db.prepare('SELECT trigger,created_at FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=?');
  let id = input.jobId;
  // The current request may itself be old after a hold or restart. Ordinary parent links
  // can instead come from an unrelated unanswered question, so they do not inherit this exemption.
  let sameRequest = true;
  while (id && !seen.has(id) && seen.size < 1000) {
    seen.add(id);
    const job = readJob.get(id, input.userId, input.botId) as { trigger: string; created_at: number } | undefined;
    if (!job) break;
    let trigger: any;
    try { trigger = JSON.parse(job.trigger); } catch { break; }
    if (!trigger || trigger.audience === 'internal' || (trigger.roomId && !sources.includes(trigger.roomId))) break;
    if (trigger.type === 'user' && typeof trigger.text === 'string' && (sameRequest || job.created_at >= oldestLinkedAt)) {
      evidence.push({ text: humanJobText(input.botId, id, trigger.text), createdAt: job.created_at });
    }
    let parent: unknown;
    let replaysRequest = false;
    if (trigger.type === 'wait' && typeof trigger.waitId === 'string') {
      const wait = db.prepare("SELECT origin_job_id FROM bot_waits WHERE id=? AND user_id=? AND bot_id=? AND kind='limit_reset' AND fired_job_id=?")
        .get(trigger.waitId, input.userId, input.botId, id) as { origin_job_id: string | null } | undefined;
      parent = wait?.origin_job_id;
      replaysRequest = !!parent;
    } else if (['user', 'resume', 'system'].includes(trigger.type)) {
      parent = trigger.restartOfJobId ?? trigger.parentJobId;
      replaysRequest = typeof trigger.restartOfJobId === 'string' || trigger.type === 'resume';
      // User retries already carry their original human text in the current trigger. A
      // parentJobId alone cannot prove a replay: admission may link it to a pending card.
    }
    // A later restart/resume must not resurrect an old context ancestor across a question link.
    sameRequest = sameRequest && replaysRequest;
    id = typeof parent === 'string' ? parent : undefined;
  }
  return evidence;
}

/** Replay hints are bounded by age and row count; the durable job inputs remain separate. */
function userNamedZone(input: ZoneInput, zone: string): boolean {
  const { userId, botId, roomId } = input;
  const sources = [botId];
  if (roomId) {
    const room = db.prepare("SELECT members FROM bots WHERE id=? AND user_id=? AND kind='room'").get(roomId, userId) as { members: string } | undefined;
    try { if (room && JSON.parse(room.members).includes(botId)) sources.push(roomId); } catch { /* Invalid membership is not evidence. */ }
  }
  const time = Date.now();
  const evidence = jobEvidence(input, sources, time - REPLAY_MS);
  const oldest = Math.max(time - REPLAY_MS, evidence.reduce((at, item) => Math.min(at, item.createdAt), time - RECENT_MS));
  const limit = evidence.length ? REPLAY_MESSAGES : RECENT_MESSAGES;
  const rows = db.prepare(`SELECT r.body,r.created_at FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE b.id IN (${sources.map(() => '?').join(',')}) AND b.user_id=? AND r.created_at>=? AND r.kind='message' AND json_valid(r.body)
      AND json_extract(r.body,'$.role')='user' AND json_type(r.body,'$.text')='text' AND COALESCE(json_extract(r.body,'$.audience'),'user')!='internal'
      AND COALESCE(json_extract(r.body,'$.streaming'),0)=0
      AND COALESCE(json_extract(r.body,'$.from.kind'),'') IN ('','human','user','voice','imessage','sms','whatsapp')
    ORDER BY r.created_at DESC, (r.bot_id=?) DESC, r.seq DESC LIMIT ?`)
    .iterate(...sources, userId, oldest, roomId ?? botId, evidence.length ? limit + 1 : limit) as Iterable<{ body: string; created_at: number }>;
  const recent: { text: string; createdAt: number }[] = [];
  let unscannedAt: number | undefined;
  let read = 0;
  for (const row of rows) {
    if (read++ === limit) { unscannedAt = row.created_at; break; }
    const body = JSON.parse(row.body);
    if (!isHumanUserMessage(body) || body.streaming || typeof body.text !== 'string') continue;
    recent.push({ text: body.text, createdAt: row.created_at });
  }
  // At an equal millisecond the newest transcript seq is later evidence than job admission.
  const choose = zoneMatcher(zone);
  for (const item of [...recent, ...evidence].sort((a, b) => b.createdAt - a.createdAt)) {
    const choice = choose(item.text);
    // An older job choice is not enough when a newer correction might be in the truncated gap.
    if (choice === true && unscannedAt !== undefined && evidence.includes(item) && item.createdAt <= unscannedAt) return false;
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
