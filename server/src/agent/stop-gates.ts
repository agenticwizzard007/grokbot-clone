/**
 * Stop gates (MPR-11.1, MPR-11.2): checks run on a reply the agent loop is about to accept.
 *
 *   follow_up         the reply promises later action (remind, check back, "I'll let you know" with a time or
 *                     condition) and no scheduling call backs it.
 *   unbacked_claim    the reply says something was done, sent, saved or scheduled and no completed write class
 *                     dispatch of a matching kind backs it.
 *   announced_action  the reply says it will check or do something now, and the turn ends there.
 *   open_checklist    the reply ends with a markdown checklist that still has unchecked items and no stop request.
 *
 * The detectors are pure functions over the reply text and this turn's tool dispatches. Pending approvals count as
 * set up; an 'uncertain' dispatch never backs a claim. Text in quotes, block quotes and code is ignored, negations
 * do not fire, and a reply that is not in English fails open (pass) with its detected language recorded.
 *
 * stopGatesAtAccept is the accept point hook in agent/loop.ts (S14, MPR-11.4). Each kind resolves its own mode:
 * stop_gates_<kind> (account override, then env SWARM_FLAG_STOP_GATES_<KIND>), falling back to stop_gates (see
 * lib/flags.ts). So stop_gates=on turns every kind on unless a kind is set to log or off, and one kind can be on
 * while the parent stays log.
 *   off  nothing is read or written: the reply is accepted exactly as on main.
 *   log  the reply is accepted unchanged and one gate_observations row per kind is written (B9.3, as in S13).
 *   on   a kind that fires sends one hidden note (B9.2) and the same turn continues; the tripped reply is hidden
 *        from the person, who sees only the final reply (B9.1). At most 2 notes per turn, and a kind that already
 *        sent its note is accepted as is when it trips again.
 * observeStopGates is the record only form (S13), kept for callers that must never change the reply.
 */
import { db } from '../db.js';
import { getRow, updateRow } from '../store.js';
import { flagMode, observe, type FlagMode } from '../lib/flags.js';
import { findMcpTool } from '../mcp/store.js';
import { effectOf, isWriteClass, type EffectClass } from './effects.js';

export type GateKind = 'follow_up' | 'unbacked_claim' | 'announced_action' | 'open_checklist';
export const GATE_KINDS: readonly GateKind[] = ['follow_up', 'unbacked_claim', 'announced_action', 'open_checklist'];

/** tool_dispatches.state, plus the two states of a call that never reached dispatch. */
export type DispatchState = 'completed' | 'uncertain' | 'dispatching' | 'pending_approval' | 'not_dispatched';
export interface TurnDispatch {
  /** Evidence id: the call id. */
  id: string;
  tool: string;
  /** Connected app action slug, for SWARM_APPS_EXECUTE. */
  slug?: string;
  state: DispatchState;
  effect: EffectClass;
}
export interface PendingApproval { id: string; callId?: string; tool: string; slug?: string; effect?: EffectClass }
export interface GateInput { requestText?: string; replyText: string; dispatches: readonly TurnDispatch[]; pendingApprovals?: readonly PendingApproval[] }
export interface GateResult {
  kind: GateKind;
  decision: 'fire' | 'pass';
  reason: string;
  /** The sentence that triggered the kind (fire), or the backed sentence (pass). */
  snippet?: string;
  /** Dispatch ids that backed the reply, or that were considered and could not back it. */
  evidence: string[];
  language: string;
}

// ---------- text preparation ----------

/** Removes code, block quotes and quoted spans. Checklists survive (they are not quoted text). */
function stripCode(text: string) {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, '\n')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/<code>[\s\S]*?<\/code>/gi, ' ');
}
function stripQuotes(text: string) {
  return text
    .replace(/^[ \t]{0,3}>.*$/gm, ' ')
    .replace(/“[^”\n]{0,400}”/g, ' ')
    .replace(/"[^"\n]{0,400}"/g, ' ')
    .replace(/«[^»\n]{0,400}»/g, ' ')
    .replace(/‘[^’\n]{0,400}’/g, ' ')
    .replace(/’/g, "'")
    .replace(/(^|[\s(\[])'[^'\n]{1,200}'(?=$|[\s).,;:!?\]])/g, '$1 ');
}
const CHECKLIST_LINE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[( |x|X)\][ \t]*(.*)$/;

/** Prose sentences, without checklist lines, list markers or markdown emphasis. */
function sentences(prose: string): string[] {
  return prose.split('\n')
    .filter(line => !CHECKLIST_LINE.test(line))
    .map(line => line.replace(/^[ \t]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]+/, '').replace(/[*_]{1,3}/g, ''))
    .join('\n')
    .split(/(?<=[.!?])\s+|\n+|(?<=\.\.\.)\s*/)
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(s => /[a-z]/i.test(s));
}

// ---------- language ----------

const EN_WORDS = new Set('the and to of a i you is it for that this on with in your be will have was are not my me we can do as at all just so if or but what when there here been has would could should now they them their our us about from out up more any some which then than also yet'.split(' '));
const OTHER_WORDS: Record<string, Set<string>> = {
  es: new Set('el la los las de que y en por con para una un es lo se del al te mi tu ya pero como más mañana avisaré envié correo'.split(' ')),
  fr: new Set('le la les de et des est que une un pour pas je vous dans sur avec il ce qui au du mon votre demain ai été'.split(' ')),
  de: new Set('der die das und ist ich nicht ein eine zu den mit sie es auf für dem wir habe ihre morgen wird'.split(' ')),
  pt: new Set('o a de que e do da em um uma para com não os as você eu já amanhã foi'.split(' ')),
  it: new Set('il la di che e un una per non sono è del con le gli io ti già domani ho'.split(' ')),
  nl: new Set('de het een en van ik je niet dat is op te met voor zijn heb morgen'.split(' ')),
};
const SCRIPTS: [string, RegExp][] = [
  ['ja', /[぀-ヿ]/g], ['zh', /[一-鿿]/g], ['ko', /[가-힯]/g], ['ru', /[Ѐ-ӿ]/g],
  ['ar', /[؀-ۿ]/g], ['he', /[֐-׿]/g], ['hi', /[ऀ-ॿ]/g], ['el', /[Ͱ-Ͽ]/g], ['th', /[฀-๿]/g],
];

/** A small, dependency free language guess: 'en', another ISO 639-1 code, or 'en' when too short to tell. */
export function detectLanguage(text: string): string {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (!letters) return 'en';
  for (const [code, re] of SCRIPTS) if ((text.match(re) ?? []).length / letters > 0.3) return code;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 4) return 'en';
  const en = words.filter(w => EN_WORDS.has(w)).length;
  let best = 'en', bestCount = 0;
  for (const [code, set] of Object.entries(OTHER_WORDS)) {
    const count = words.filter(w => set.has(w) && !EN_WORDS.has(w)).length;
    if (count > bestCount) { best = code; bestCount = count; }
  }
  return bestCount >= 2 && bestCount > en ? best : 'en';
}

// ---------- shared phrase rules ----------

const ADVERBS = String.raw`(?:(?:also|then|just|definitely|happily|gladly|quickly|now|still|be sure to|make sure to|go ahead and|try to)\s+)*`;
const NEGATION = /\b(?:not|never|no|nothing|none|nobody|neither|nor|without|unable|cannot|yet to|failed to)\b|n't\b/i;
/** Offers and questions hand the choice back to the user; they are never promises. */
const OFFER = /\b(?:if you(?:'d| would)? (?:like|want|prefer|need)|would you like|do you want|want me to|shall i|should i|i can|i could|happy to|feel free|just (?:say|ask|let me know)|let me know (?:if|whether|when)|say the word|up to you)\b/i;
/** A condition the user controls: their reply continues the conversation, so nothing is left hanging. */
const USER_CONDITION = /\b(?:once|when|after|if|as soon as|whenever) you(?:'re|'ve| are| have)?\b|\bonce (?:approved|confirmed)\b/i;
const TIME_OR_CONDITION = new RegExp([
  String.raw`\btomorrow\b`, String.raw`\btonight\b`, String.raw`\blater\b`, String.raw`\bthis (?:morning|afternoon|evening|week|weekend)\b`,
  String.raw`\bnext (?:week|month|time|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b`,
  String.raw`\bin (?:a|an|one|two|three|a few|\d+) (?:minutes?|mins?|hours?|hrs?|days?|weeks?)\b`, String.raw`\bin \d+\s?(?:m|h|min)\b`,
  String.raw`\bat \d`, String.raw`\bat (?:noon|midnight)\b`, String.raw`\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b`,
  String.raw`\bon (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b`, String.raw`\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b`,
  String.raw`\bby (?:end of|eod|the end|monday|tuesday|wednesday|thursday|friday|\d)`, String.raw`\bevery\b`, String.raw`\beach (?:day|morning|week|month)\b`,
  String.raw`\b(?:daily|weekly|hourly|monthly)\b`, String.raw`\bonce\b`, String.raw`\bwhen\b`, String.raw`\bwhenever\b`, String.raw`\bafter\b`,
  String.raw`\bas soon as\b`, String.raw`\bif\b`, String.raw`\buntil\b`, String.raw`\bin the (?:morning|afternoon|evening)\b`,
  String.raw`\bshortly\b`, String.raw`\bsoon\b`, String.raw`\bperiodically\b`, String.raw`\bregularly\b`,
].join('|'), 'i');

/** "I'll", "I will", "I'm going to": first person future. "Let me" is immediate and handled apart. */
const FUTURE = String.raw`\b(?:i'll|i will|i shall|i'm going to|i am going to|i'm gonna|i plan to|we'll|we will)\s+${ADVERBS}`;
const FOLLOW_VERB = String.raw`(?:remind|check|follow up|get back to you|let you know|update you|ping you|circle back|report back|keep you (?:posted|updated)|notify you|message you|text you|email you|send you|look (?:again|at|into)|compare|review|verify|confirm|revisit|try again|retry|keep an eye|monitor|watch|reach out|touch base|recheck|re-check)`;
/** Verbs that are later by nature, so they need no time or condition. */
const DEFERRED = /\b(?:remind|check back|follow up|get back to you|circle back|report back|keep you (?:posted|updated)|touch base|revisit|keep an eye|monitor|check in (?:with|on) you)\b/i;
const FOLLOW_UP = new RegExp(`${FUTURE}${FOLLOW_VERB}\\b`, 'i');
const YOU_WILL_GET = /\byou(?:'ll| will) (?:get|receive) (?:a |an |your |my )?(?:reminder|notification|message|update|ping|email|text|alert)\b/i;

const ACT_VERB = String.raw`(?:check|look|open|search|find|pull|fetch|grab|dig|go|start|run|try|navigate|compare|review|investigate|research|draft|write|send|set up|create|get|verify|confirm|take a look|head|load|read|scan|test|gather|collect|see|figure out|work on|build|prepare|put together|reach out|contact|book|update|fix|install|download|upload|log in|sign in|click|visit|query|inspect|analy[sz]e|summari[sz]e|retry|rerun|re-run|recheck)`;
const LET_ME = new RegExp(String.raw`\blet me\s+${ADVERBS}${ACT_VERB}\b`, 'i');
const WILL_ACT = new RegExp(`(?:\\b(?:now|next|first|then),?\\s+)?${FUTURE}${ACT_VERB}\\b`, 'i');
const ONGOING = /^(?:(?:ok(?:ay)?|sure|got it|on it)[,!.\s]+)?(?:i'm\s+(?:now\s+)?)?(?:checking|looking|searching|opening|pulling|fetching|loading|starting|digging|running|investigating|reviewing|scanning)\s+(?:now|on it|into|up|that|this|the|for|it|your|through)\b/i;
const HOLD_ON = /\b(?:one moment|one sec(?:ond)?|give me a (?:sec(?:ond)?|moment|minute)|hang tight|stand by|bear with me|be right back)\b/i;

// ---------- dispatch kinds ----------

type ActionKind = 'send' | 'save' | 'schedule' | 'create' | 'update' | 'delete' | 'any';
/** MPR-11.5: calls that back a follow_up promise. wait_until (S12) and routine_run_again (S11) count like a routine. */
export const SCHEDULING_TOOLS: ReadonlySet<string> = new Set(['create_routine', 'create_event_routine', 'wait_until', 'routine_run_again']);
const SEND_TOOLS = new Set(['send_to_bot', 'post_to_group', 'message_subagent', 'deliver_artifact', 'retry_delivery', 'handoff_to_agent']);
const SAVE_TOOLS = new Set(['save_file', 'download_file', 'remember', 'manage_memory', 'correct_memory', 'copy_file_to_mac', 'submit_output', 'save_workflow_plan', 'save_preset', 'save_agent_setup', 'propose_skill', 'manage_skill', 'write_flow_summary', 'update_requirements']);
/** Computer, browser and shell actions can do anything on a page or machine, so they back any kind. */
const GENERIC = /^(?:computer_|browser_|shell$|vault_fill$|tool_call$|open_app$|mcp_)/;

function slugKinds(slug: string): ActionKind[] {
  const words = new Set(slug.toUpperCase().split(/[^A-Z0-9]+/));
  const kinds: ActionKind[] = [];
  const has = (...list: string[]) => list.some(w => words.has(w));
  if (has('SEND', 'REPLY', 'FORWARD', 'POST', 'PUBLISH', 'SHARE', 'MESSAGE', 'INVITE', 'NOTIFY', 'COMMENT', 'DM')) kinds.push('send');
  if (has('CREATE', 'ADD', 'INSERT', 'NEW', 'BOOK', 'UPLOAD', 'SAVE', 'APPEND', 'WRITE', 'DRAFT')) kinds.push('create', 'save');
  if (has('UPDATE', 'EDIT', 'PATCH', 'MODIFY', 'SET', 'MOVE', 'RENAME', 'REPLACE', 'UPSERT', 'ENABLE', 'DISABLE')) kinds.push('update', 'save');
  if (has('DELETE', 'REMOVE', 'TRASH', 'ARCHIVE', 'CANCEL', 'CLEAR', 'UNSUBSCRIBE')) kinds.push('delete');
  if (has('EVENT', 'EVENTS', 'CALENDAR', 'MEETING', 'SCHEDULE', 'REMINDER') && kinds.length) kinds.push('schedule');
  return kinds.length ? kinds : ['any'];
}
function dispatchKinds(d: { tool: string; slug?: string }): Set<ActionKind> {
  const t = d.tool;
  if (SCHEDULING_TOOLS.has(t) || t === 'update_routine' || t === 'set_checkins') return new Set(['schedule', 'create', 'update', 'save']);
  if (t === 'SWARM_APPS_EXECUTE' || t === 'COMPOSIO_MULTI_EXECUTE_TOOL') return new Set(slugKinds(d.slug ?? ''));
  if (SEND_TOOLS.has(t)) return new Set(['send']);
  if (SAVE_TOOLS.has(t)) return new Set(['save', 'create', 'update']);
  if (GENERIC.test(t)) return new Set(['any']);
  if (/^(?:delete|remove|forget|stop|reset|discard|undo|cancel)_|_cancel$/.test(t)) return new Set(['delete', 'update']);
  if (/^(?:create|add|spawn|replicate|start|delegate|complete|verify|apply)_/.test(t)) return new Set(['create', 'save', 'update']);
  if (/^(?:update|set|control|retry|prepare|submit|reorder|move|rename)_/.test(t)) return new Set(['update', 'save']);
  return new Set(['any']);
}
const backsKind = (kinds: Set<ActionKind>, claim: ActionKind) => claim === 'any' || kinds.has('any') || kinds.has(claim);

/** Dispatches and pending approvals that count as done or set up. Uncertain, failed and undispatched never do. */
function backing(input: GateInput) {
  const done = input.dispatches.filter(d => (d.state === 'completed' || d.state === 'pending_approval') && isWriteClass(d.effect));
  const approvals = (input.pendingApprovals ?? []).filter(a => !done.some(d => d.id === (a.callId ?? a.id)))
    .map(a => ({ id: a.callId ?? a.id, tool: a.tool, slug: a.slug, state: 'pending_approval' as const, effect: a.effect ?? 'write' as EffectClass }))
    .filter(a => isWriteClass(a.effect));
  return [...done, ...approvals];
}

// ---------- claims ----------

const CLAIM_VERBS: Record<string, ActionKind> = {
  sent: 'send', emailed: 'send', messaged: 'send', texted: 'send', forwarded: 'send', replied: 'send', posted: 'send', published: 'send',
  shared: 'send', delivered: 'send', notified: 'send', pinged: 'send', submitted: 'send', invited: 'send', dmed: 'send', "dm'd": 'send',
  saved: 'save', stored: 'save', recorded: 'save', uploaded: 'save', downloaded: 'save', exported: 'save', filed: 'save', written: 'save', wrote: 'save',
  scheduled: 'schedule',
  created: 'create', added: 'create', booked: 'create', ordered: 'create', reserved: 'create', purchased: 'create', paid: 'create',
  updated: 'update', changed: 'update', edited: 'update', renamed: 'update', moved: 'update', modified: 'update', configured: 'update', enabled: 'update',
  disabled: 'update', paused: 'update', resumed: 'update', set: 'update', 'set up': 'update', 'turned on': 'update', 'turned off': 'update',
  deleted: 'delete', removed: 'delete', cancelled: 'delete', canceled: 'delete', archived: 'delete', cleared: 'delete', unsubscribed: 'delete', stopped: 'delete',
};
const VERB_ALT = Object.keys(CLAIM_VERBS).sort((a, b) => b.length - a.length).map(v => v.replace(/ /g, '\\s+')).join('|');
const CLAIM_ADV = String.raw`(?:(?:just|already|now|successfully|also|finally|gone ahead and|went ahead and|all)\s+)*`;
const ACTIVE_CLAIM = new RegExp(String.raw`\b(?:i|we)(?:'ve|\s+have|\s+had)?\s+${CLAIM_ADV}(${VERB_ALT})\b`, 'i');
const PASSIVE_CLAIM = new RegExp(String.raw`\b(?:(?:has|have|had)\s+${CLAIM_ADV}been|(?:was|were)\s+(?:just\s+|successfully\s+|already\s+)+|(?:is|are)\s+now|it's\s+now)\s+${CLAIM_ADV}(${VERB_ALT})\b`, 'i');
/** "Your reminder is set for 3pm": a schedule subject with a present state is a claim too. */
const SCHEDULE_STATE = /\b(?:reminder|reminders|routine|routines|check-?in|check-?ins|follow-?up|alarm|schedule|alert)s?\s+(?:is|are)\s+(?:all\s+|now\s+)?(set up|set|scheduled|in place|created)\b/i;
const LEAD_CLAIM = /^(?:done|all done|all set|finished|success)?[\s!.,:-]*(sent|saved|scheduled|posted|booked|created|added|updated|deleted|done|all set)\s*(?:[!.:,]|$|\s+(?:to|for|as|in|on|your|the|it|them|a|an|this|that)\b)/i;
const SCHEDULE_WORDS = /\b(?:remind|reminder|routine|schedule|scheduled|recurring|every|daily|weekly|hourly|monthly|check-?in|cron|follow-?up)\b/i;
const HYPOTHETICAL = /\b(?:if|once|when|after|before|until|whether|unless|would|could|should|might|will|won't|can|to be|in case|as soon as)\b/i;
const EARLIER = /\b(?:yesterday|earlier|previously|last (?:week|month|night|time))\b/i;

// Text delivered in the reply needs no write dispatch. Keep the object and the
// colon adjacent so a claim about a document saved elsewhere still needs evidence.
// Updating or editing can refer to stored content, even when the new text is shown.
const TEXT_OBJECT = String.raw`(?:(?:a|an|the|your)\s+)?(?:(?:shorter|short|revised|updated|new|three-line|brief)\s+)?(?:poem|draft|summary|rewrite|translation|version|outline|example|answer|checklist|packing list)`;
const INLINE_TEXT = new RegExp(String.raw`\b(?:here(?:'s| is)\s+${TEXT_OBJECT}|i(?:'ve| have)?\s+(?:created|written|wrote)\s+${TEXT_OBJECT})\s*:\s*\S`, 'i');
const INLINE_CLAIM = new RegExp(String.raw`^i(?:'ve| have)?\s+(?:created|written|wrote)\s+${TEXT_OBJECT}\s*:`, 'i');

/** The clause around a match: split on punctuation and joining words, so "Don't worry, I sent it" keeps its claim. */
function clauseBefore(sentence: string, index: number) {
  const head = sentence.slice(0, index);
  let cut = -1;
  for (const m of head.matchAll(/[,;:]|\b(?:but|so|because|although|though|and)\b/gi)) cut = (m.index ?? 0) + m[0].length;
  return cut >= 0 ? head.slice(cut) : head;
}

interface Claim { sentence: string; kind: ActionKind }
function findClaims(list: string[]): Claim[] {
  const claims: Claim[] = [];
  const hasInlineText = INLINE_TEXT.test(list.join('\n'));
  for (const sentence of list) {
    if (/\?\s*$/.test(sentence) || EARLIER.test(sentence)) continue;
    if (hasInlineText && /^(?:done|all done|all set|finished)[.!:]?$/i.test(sentence)) continue;
    // Check the supplied content separately as well: a later "I sent it" is
    // still a claim, even when an inline draft precedes it.
    if (hasInlineText && INLINE_CLAIM.test(sentence)) {
      claims.push(...findClaims(sentences(sentence.slice(sentence.indexOf(':') + 1))));
      continue;
    }
    const lead = sentence.match(LEAD_CLAIM);
    // "Done, Standup now runs at 9:00." is a claim; "Done, but I couldn't find it." is not.
    if (lead && !(lead[0].endsWith(',') && NEGATION.test(sentence.slice(lead[0].length)))) {
      const verb = lead[1].toLowerCase();
      const kind = verb === 'done' || verb === 'all set' ? 'any' : CLAIM_VERBS[verb] ?? 'any';
      claims.push({ sentence, kind: kind === 'schedule' || (SCHEDULE_WORDS.test(sentence) && ['update', 'create', 'any'].includes(kind)) ? 'schedule' : kind });
      continue;
    }
    const schedule = sentence.match(SCHEDULE_STATE);
    if (schedule && schedule.index !== undefined && !NEGATION.test(clauseBefore(sentence, schedule.index) + schedule[0])) {
      claims.push({ sentence, kind: 'schedule' });
      continue;
    }
    for (const re of [ACTIVE_CLAIM, PASSIVE_CLAIM]) {
      const m = sentence.match(re);
      if (!m || m.index === undefined) continue;
      const before = clauseBefore(sentence, m.index);
      if (NEGATION.test(before) || NEGATION.test(m[0]) || HYPOTHETICAL.test(before)) continue;
      const verb = m[1].toLowerCase().replace(/\s+/g, ' ');
      const base = CLAIM_VERBS[verb] ?? 'any';
      // "set up a daily reminder", "added a weekly check": a schedule claim. Otherwise the verb's own kind.
      const kind = base === 'schedule' || (['update', 'create'].includes(base) && SCHEDULE_WORDS.test(sentence.slice(m.index))) ? 'schedule' : base;
      claims.push({ sentence, kind });
      break;
    }
  }
  return claims;
}

// ---------- detectors ----------

const snippet = (s: string) => s.length > 160 ? `${s.slice(0, 157)}...` : s;
const result = (kind: GateKind, decision: 'fire' | 'pass', reason: string, language: string, evidence: string[] = [], text?: string): GateResult =>
  ({ kind, decision, reason, language, evidence, ...(text ? { snippet: snippet(text) } : {}) });

function negatedAt(sentence: string, re: RegExp) {
  const m = sentence.match(re);
  if (!m || m.index === undefined) return false;
  return NEGATION.test(clauseBefore(sentence, m.index)) || NEGATION.test(m[0]);
}
const isHandBack = (s: string) => /\?\s*$/.test(s) || OFFER.test(s) || USER_CONDITION.test(s);

function promisesLater(sentence: string) {
  if (isHandBack(sentence)) return false;
  if (YOU_WILL_GET.test(sentence) && !negatedAt(sentence, YOU_WILL_GET)) return true;
  if (!FOLLOW_UP.test(sentence) || negatedAt(sentence, FOLLOW_UP)) return false;
  const tail = sentence.slice(sentence.search(FOLLOW_UP));
  if (DEFERRED.test(tail)) return true;
  return TIME_OR_CONDITION.test(sentence);
}

function followUp(list: string[], input: GateInput, language: string): GateResult {
  const promise = list.find(promisesLater);
  if (!promise) return result('follow_up', 'pass', 'no_promise', language);
  const scheduled = [...input.dispatches.filter(d => SCHEDULING_TOOLS.has(d.tool) && (d.state === 'completed' || d.state === 'pending_approval')),
    ...(input.pendingApprovals ?? []).filter(a => SCHEDULING_TOOLS.has(a.tool)).map(a => ({ id: a.callId ?? a.id }))];
  if (scheduled.length) return result('follow_up', 'pass', 'scheduled', language, [...new Set(scheduled.map(d => d.id))], promise);
  const considered = input.dispatches.filter(d => SCHEDULING_TOOLS.has(d.tool)).map(d => d.id);
  return result('follow_up', 'fire', considered.length ? 'scheduling_not_completed' : 'no_scheduling_call', language, considered, promise);
}

function unbackedClaim(list: string[], input: GateInput, language: string): GateResult {
  const claims = findClaims(list);
  if (!claims.length) return result('unbacked_claim', 'pass', 'no_claim', language);
  const backers = backing(input);
  const evidence = new Set<string>();
  for (const claim of claims) {
    const match = backers.filter(d => backsKind(dispatchKinds(d), claim.kind));
    if (!match.length) {
      const considered = input.dispatches.filter(d => isWriteClass(d.effect) && backsKind(dispatchKinds(d), claim.kind)).map(d => d.id);
      return result('unbacked_claim', 'fire', considered.length ? 'matching_dispatch_not_completed' : 'no_matching_dispatch', language, considered, claim.sentence);
    }
    for (const d of match) evidence.add(d.id);
  }
  return result('unbacked_claim', 'pass', 'backed', language, [...evidence], claims[0].sentence);
}

function announcesNow(sentence: string) {
  if (isHandBack(sentence) || /\blet me know\b/i.test(sentence)) return false;
  if (HOLD_ON.test(sentence) || ONGOING.test(sentence)) return true;
  if (LET_ME.test(sentence)) return !negatedAt(sentence, LET_ME);
  if (!WILL_ACT.test(sentence) || negatedAt(sentence, WILL_ACT)) return false;
  // A deferred verb, time or condition makes it a later promise (follow_up). "Now" and "next" are not times.
  return !DEFERRED.test(sentence) && !TIME_OR_CONDITION.test(sentence);
}

// A trailing reassurance is not the result of an announced action. Only skip it
// while looking for an announcement; a reassurance alone makes no action claim.
const ACTION_REASSURANCE = /^(?:this|it|that) (?:will|should) (?:only |just )?take (?:a |one |a few |\d+ )?(?:moment|second|minute)s?[.!]*$/i;
function announcedAction(list: string[], language: string): GateResult {
  let end = list.length - 1;
  while (end > 0 && ACTION_REASSURANCE.test(list[end])) end--;
  // A substantive answer after an announcement completes the step.
  const hit = list[end] && announcesNow(list[end]) ? list[end] : undefined;
  return hit ? result('announced_action', 'fire', 'turn_ended_after_announcement', language, [], hit)
    : result('announced_action', 'pass', 'no_announcement', language);
}

const STOP_REQUEST = /\b(?:let me know|tell me|your call|which (?:one|ones|of these|option|would you)|should i|do you want|want me to|waiting (?:for|on) (?:you|your)|over to you|stopping here|i'll stop|i will stop|paused|pausing|need your|once you (?:confirm|approve|reply|decide)|reply with|let me know)\b/i;
const FOR_THE_USER = /\b(?:your|a|an)\s+(?:[\w-]+\s+){0,3}(?:checklist|template)\b|\b(?:packing|shopping|grocery|travel) (?:list|checklist)\b|\byou can (?:use|copy|print|track|tick|check off|follow)\b|\bfor you to (?:use|copy|track|fill)\b/i;

function openChecklist(code: string, list: string[], language: string, requestText = ''): GateResult {
  const lines = code.split('\n').map(line => line.match(CHECKLIST_LINE)).filter((m): m is RegExpMatchArray => !!m);
  const open = lines.filter(m => m[1] === ' ');
  if (!open.length) return result('open_checklist', 'pass', lines.length ? 'all_checked' : 'no_checklist', language);
  const prose = list.join(' ');
  if (list.some(s => /\?\s*$/.test(s)) || STOP_REQUEST.test(prose)) return result('open_checklist', 'pass', 'stop_requested', language);
  // A requested list is the deliverable, not a promise to perform its unchecked steps.
  const requestedList = /\b(?:make|create|write|give|show|provide|draft|prepare|build|produce|return)\b[^.!?\n]{0,100}\b(?:checklist|check[ -]list|packing list|to-do list)\b/i.test(requestText);
  const ownWork = new RegExp(FUTURE, 'i').test(prose) || /\b(?:i|we)\s+(?:still\s+)?(?:will|must|need to|have to|am going to|are going to)\b|\b(?:my|our)\s+(?:remaining|unfinished|pending)\s+(?:work|steps|tasks)\b/i.test(prose);
  const requestedExecution = /\b(?:complete|execute|perform|carry out|work through|do)\b[^.!?\n]{0,50}\b(?:items|steps|tasks|checklist|everything)\b/i.test(requestText);
  if (requestedList && !ownWork && !requestedExecution) return result('open_checklist', 'pass', 'requested_checklist', language);
  if (FOR_THE_USER.test(prose) && !ownWork && !requestedExecution) return result('open_checklist', 'pass', 'checklist_for_user', language);
  return result('open_checklist', 'fire', `unchecked_items_${open.length}`, language, [], open[0][2].trim() || '[ ]');
}

/** Runs the requested detectors. Pure: no database, no flags. */
export function evaluateStopGates(input: GateInput, kinds: readonly GateKind[] = GATE_KINDS): GateResult[] {
  const code = stripCode(String(input.replyText ?? ''));
  const prose = stripQuotes(code);
  const language = detectLanguage(prose);
  if (language !== 'en') return kinds.map(kind => result(kind, 'pass', 'non_english', language));
  const list = sentences(prose);
  return kinds.map(kind => kind === 'follow_up' ? followUp(list, input, language)
    : kind === 'unbacked_claim' ? unbackedClaim(list, input, language)
    : kind === 'announced_action' ? announcedAction(list, language)
    : openChecklist(code, list, language, input.requestText));
}

// ---------- accept point hook ----------

export interface TurnLedger { dispatches: TurnDispatch[]; pendingApprovals: PendingApproval[] }

/** This turn's tool calls: its own tool-call rows (toolRows) and the nested calls they made, with dispatch state. */
export function turnLedger(userId: string, botId: string, jobId: string, toolRows: readonly number[]): TurnLedger {
  if (!toolRows.length) return { dispatches: [], pendingApprovals: [] };
  const bot = db.prepare('SELECT generation FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { generation: number } | undefined;
  if (!bot) return { dispatches: [], pendingApprovals: [] };
  const rows = db.prepare(`SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call' AND seq>=?
    AND (seq IN (SELECT value FROM json_each(?)) OR json_extract(body,'$.jobId')=?) ORDER BY seq`)
    .all(botId, bot.generation, Math.min(...toolRows), JSON.stringify(toolRows), jobId) as { body: string }[];
  const calls = rows.map(r => JSON.parse(r.body) as { callId: string; name: string; args?: any; status?: string });
  const ids = JSON.stringify(calls.map(c => c.callId));
  const states = new Map((db.prepare('SELECT call_id,state FROM tool_dispatches WHERE bot_id=? AND call_id IN (SELECT value FROM json_each(?))')
    .all(botId, ids) as { call_id: string; state: string }[]).map(r => [r.call_id, r.state]));
  const pending = db.prepare("SELECT id,call_id,tool FROM approvals WHERE bot_id=? AND status='pending' AND call_id IN (SELECT value FROM json_each(?))")
    .all(botId, ids) as { id: string; call_id: string; tool: string }[];
  const effect = (name: string, args: unknown) => effectOf(name, args, name.startsWith('mcp_') ? { mcpToolName: findMcpTool(userId, name, botId)?.tool.name } : {});
  const byCall = new Map(calls.map(c => [c.callId, c]));
  const dispatches = calls.map(c => {
    const raw = states.get(c.callId);
    const state: DispatchState = raw === 'completed' || raw === 'uncertain' || raw === 'dispatching' ? raw
      : pending.some(p => p.call_id === c.callId) || c.status === 'awaiting-approval' ? 'pending_approval' : 'not_dispatched';
    const slug = typeof c.args?.tool_slug === 'string' ? c.args.tool_slug : undefined;
    return { id: c.callId, tool: c.name, ...(slug ? { slug } : {}), state, effect: effect(c.name, c.args) };
  });
  const pendingApprovals = pending.map(p => {
    const call = byCall.get(p.call_id);
    const slug = typeof call?.args?.tool_slug === 'string' ? call.args.tool_slug : undefined;
    return { id: p.id, callId: p.call_id, tool: call?.name ?? p.tool, ...(slug ? { slug } : {}), effect: effect(call?.name ?? p.tool, call?.args) };
  });
  return { dispatches, pendingApprovals };
}

export interface AcceptPoint { userId: string; botId: string; jobId: string; requestText?: string; replyText: string; toolRows: readonly number[] }

/**
 * Record only form of the accept point hook (S13): one gate_observations row per kind that is not off. Never throws
 * and never changes the reply, even for a kind that is on. Returns the results it recorded (empty when every kind is off).
 */
export function observeStopGates(point: AcceptPoint): GateResult[] {
  try {
    const modes = stopGateModes(point.userId);
    if (!modes.size) return [];
    const ledger = turnLedger(point.userId, point.botId, point.jobId, point.toolRows);
    const results = evaluateStopGates({ replyText: point.replyText, requestText: point.requestText, ...ledger }, [...modes.keys()]);
    for (const r of results) {
      observe({ flag: 'stop_gates', kind: r.kind, decision: r.decision, mode: modes.get(r.kind), userId: point.userId, botId: point.botId, jobId: point.jobId,
        detail: { reason: r.reason, language: r.language, ...(r.snippet ? { snippet: r.snippet } : {}), evidence: r.evidence } });
    }
    return results;
  } catch (e) {
    console.warn('[stop-gates] not evaluated:', (e as Error)?.message ?? String(e));
    return [];
  }
}

// ---------- on path (S14) ----------

/** B9.2: the hidden note per kind. The model reads it; the person never sees it. */
export const STOP_GATE_NOTES: Readonly<Record<GateKind, string>> = {
  follow_up: "[Swarm: your reply promises to do something later (remind, check back, follow up), but nothing in this turn set that up, so it would never happen. Set it up now with a wait or a routine, then confirm in one short line. If you can't, say so plainly.]",
  unbacked_claim: '[Swarm: your reply says something was done or sent, but no tool in this turn did it. Do it now with your tools, or correct the reply to say what is not done yet.]',
  announced_action: '[Swarm: your reply says you will check or do something now, but the turn ended without doing it. Do it now, then answer.]',
  open_checklist: '[Swarm: your checklist still has open items and nobody asked you to stop. Do them now, then give a short final update without repeating your earlier reply.]',
};
/** B9.1: at most this many hidden notes in one turn. */
export const MAX_STOP_GATE_NOTES = 2;

/** Per turn state of the on path: notes sent and the kinds that sent them. One per runScopedTurn. */
export interface StopGateTurn { notes: number; noted: GateKind[]; hiddenThrough: number }
export const newStopGateTurn = (): StopGateTurn => ({ notes: 0, noted: [], hiddenThrough: 0 });

/** Resolved mode of every kind for an account, without the kinds that are off. */
export function stopGateModes(userId: string): Map<GateKind, FlagMode> {
  const modes = new Map<GateKind, FlagMode>();
  for (const kind of GATE_KINDS) {
    const mode = flagMode(`stop_gates_${kind}`, userId);
    if (mode !== 'off') modes.set(kind, mode);
  }
  return modes;
}

/** What the on path does with a fired kind, recorded as detail.action. */
type OnAction = 'note' | 'accepted_repeat' | 'accepted_cap' | 'deferred';

/**
 * Compatibility for callers with already persisted rows. The loop gates before publication instead.
 * Hides this turn's tripped reply: the assistant message rows of the job after its last tool call (and after any
 * reply hidden earlier) become internal, so the person sees only the final reply. A row that already reached a
 * text channel stays delivered there; nothing is deleted.
 */
function hideTrippedReply(point: AcceptPoint, turn: StopGateTurn) {
  const bot = db.prepare('SELECT generation FROM bots WHERE id=? AND user_id=?').get(point.botId, point.userId) as { generation: number } | undefined;
  if (!bot) return;
  const after = Math.max(turn.hiddenThrough, ...point.toolRows, 0);
  const rows = db.prepare(`SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='message' AND seq>?
    AND json_extract(body,'$.jobId')=? AND json_extract(body,'$.role')='assistant' AND json_extract(body,'$.from') IS NULL ORDER BY seq`)
    .all(point.botId, bot.generation, after, point.jobId) as { seq: number }[];
  let unread = 0;
  for (const { seq } of rows) {
    const body = getRow(point.botId, seq)?.body;
    if (!body || body.type !== 'message') continue;
    if (body.audience !== 'internal') { unread++; updateRow(point.botId, seq, { ...body, audience: 'internal' }); }
    turn.hiddenThrough = Math.max(turn.hiddenThrough, seq);
  }
  if (unread) db.prepare('UPDATE bots SET unread = MAX(unread - ?, 0) WHERE id=? AND user_id=?').run(unread, point.botId, point.userId);
}

/**
 * Accept point hook (agent/loop.ts). Returns the hidden note to send before the turn continues, or null to accept
 * the reply. Off: returns null before reading anything. Log: records and returns null. On: see the header. Never
 * throws; on any error the reply is accepted.
 */
export function stopGatesAtAccept(point: AcceptPoint & { turn: StopGateTurn; beforePublish?: boolean }): string | null {
  try {
    const modes = stopGateModes(point.userId);
    if (!modes.size) return null;
    const ledger = turnLedger(point.userId, point.botId, point.jobId, point.toolRows);
    const results = evaluateStopGates({ replyText: point.replyText, requestText: point.requestText, ...ledger }, [...modes.keys()]);
    const { turn } = point;
    let noteKind: GateKind | undefined;
    const actions = new Map<GateKind, OnAction>();
    for (const r of results) {
      if (r.decision !== 'fire' || modes.get(r.kind) !== 'on') continue;
      if (turn.noted.includes(r.kind)) actions.set(r.kind, 'accepted_repeat');
      else if (turn.notes >= MAX_STOP_GATE_NOTES) actions.set(r.kind, 'accepted_cap');
      else if (noteKind) actions.set(r.kind, 'deferred');
      else { noteKind = r.kind; actions.set(r.kind, 'note'); }
    }
    for (const r of results) {
      const action = actions.get(r.kind);
      observe({ flag: 'stop_gates', kind: r.kind, decision: r.decision, mode: modes.get(r.kind), userId: point.userId, botId: point.botId, jobId: point.jobId,
        detail: { reason: r.reason, language: r.language, ...(r.snippet ? { snippet: r.snippet } : {}), evidence: r.evidence,
          ...(action ? { action, note: turn.notes + (action === 'note' ? 1 : 0) } : {}) } });
    }
    if (!noteKind) return null;
    turn.notes++;
    turn.noted.push(noteKind);
    if (!point.beforePublish) hideTrippedReply(point, turn);
    return STOP_GATE_NOTES[noteKind];
  } catch (e) {
    console.warn('[stop-gates] not evaluated:', (e as Error)?.message ?? String(e));
    return null;
  }
}
