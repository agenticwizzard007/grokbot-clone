/**
 * The Bot's follow-up tools (S12, PAR-13 to PAR-15): wait_until, list_waits and cancel_wait.
 * Offered only when flag bot_waits is on for the account, and only on the owner's own chat turns: never in group
 * rooms (they use an allowlist in tools.ts), handoffs or other Bots' requests (refused at dispatch below).
 */
import { db } from '../db.js';
import { getBotRow } from '../store.js';
import { flagMode } from '../lib/flags.js';
import { accountTimezone } from '../proactive.js';
import { cancelWait, getWait } from './waits.js';
import { createFollowUp, FollowUpRefused, FOLLOW_UP_KINDS, FOLLOW_UP_LIMITS, listFollowUps, type FollowUpKind } from './follow-ups.js';
import type { ToolCtx, ToolDef } from './tools.js';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

/** Tool names, for the flag filter in functionSchemas. */
export const WAIT_TOOL_NAMES: ReadonlySet<string> = new Set(['wait_until', 'list_waits', 'cancel_wait']);
/** Offered only with bot_waits on for the Bot's account, and never to group rooms. */
export function waitToolsOffered(bot: { user_id?: string; kind?: string } | null | undefined): boolean {
  return !!bot?.user_id && bot.kind !== 'room' && flagMode('bot_waits', bot.user_id) === 'on';
}

interface TurnTrigger { type?: string; audience?: string; roomId?: string; coordinationRequestId?: string; coordinationWakeId?: string; workflowId?: string; routineId?: string; parentJobId?: string; voiceAssignment?: boolean }

/**
 * Whose turn is this? Read from the running job's trigger (and its parents for an approval resume), so it needs no
 * loop state. Owner turns: the person's own chat, a check-in, a routine, or a follow-up firing. Not: group rooms,
 * internal requests from other Bots or handoffs. prompted: the person asked in this conversation turn.
 */
export function followUpTurn(ctx: Pick<ToolCtx, 'userId' | 'botId' | 'jobId' | 'roomId'>): { ok: true; prompted: boolean; routineId: string | null } | { ok: false; reason: string } {
  const refused = { ok: false as const, reason: 'Follow-ups can only be set in your own chat with the person, not in group chats, handoffs or requests from other Bots.' };
  if (ctx.roomId || !ctx.jobId) return refused;
  const bot = getBotRow(ctx.botId);
  if (!bot || bot.user_id !== ctx.userId || bot.kind === 'room') return refused;
  let jobId: string | undefined = ctx.jobId;
  let first: TurnTrigger | undefined;
  let prompted = false;
  for (let depth = 0; jobId && depth < 6; depth++) {
    const row = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=? AND user_id=?').get(jobId, ctx.botId, ctx.userId) as { trigger: string } | undefined;
    if (!row) break;
    let t: TurnTrigger;
    try { t = JSON.parse(row.trigger); } catch { break; }
    first ??= t;
    if (t.type === 'user' && !t.voiceAssignment) { prompted = true; break; }
    if (t.type !== 'resume' && t.type !== 'system') break;
    jobId = t.parentJobId;
  }
  if (!first) return refused;
  if (first.roomId || first.audience === 'internal' || first.coordinationRequestId || first.coordinationWakeId || first.workflowId
    || first.type === 'bot' || first.type === 'native-tool' || first.type === 'learning-review') return refused;
  return { ok: true, prompted, routineId: first.type === 'routine' ? first.routineId ?? null : null };
}

/** "2026-12-08T17:00" without an offset is read in the account's time zone. */
export function parseWhen(value: string, timeZone: string): number {
  const text = value.trim();
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(text)) {
    const at = Date.parse(text);
    if (!Number.isFinite(at)) throw new Error('`at` must be an ISO 8601 date and time.');
    return at;
  }
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) throw new Error('`at` must be an ISO 8601 date and time, for example 2026-12-08T17:00.');
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  const offset = (time: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(time)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - time;
  };
  const first = wall - offset(wall);
  return wall - offset(first);
}

const refusal = (text: string) => ({ output: text, summary: 'Follow-up not set' });

export const WAIT_TOOLS: ToolDef[] = [
  {
    name: 'wait_until',
    effect: 'write_idempotent',
    description: `Set a follow-up: you get a turn later, when something becomes true, without the person asking again. Use it whenever you promise to remind, check back or follow up. Kinds: time (at a time: give \`in_minutes\` or \`at\`), url_contains (a public page shows \`text\`), url_missing (a public page no longer shows \`text\`), computer_job_done (your background computer job \`job_id\` finishes), bot_idle (the Bot \`bot_id\` has nothing running). Pages are checked every minute. A follow-up ends after \`expires_in_hours\` (default 24, at most 168) and you get a turn either way. At most ${FOLLOW_UP_LIMITS.perBot} waiting per Bot, ${FOLLOW_UP_LIMITS.perItemPerDay} per thing per day, and one per thing per day that the person did not ask for. The person sees a line saying when you will follow up; do not repeat it.`,
    parameters: obj({
      kind: { type: 'string', enum: [...FOLLOW_UP_KINDS] },
      reason: { type: 'string', description: 'What you will do when it fires, in your own words, e.g. "Remind them to stretch".' },
      in_minutes: { type: 'number', description: 'time: minutes from now.' },
      at: { type: 'string', description: 'time: ISO 8601 date and time. Without an offset it is read in the account time zone.' },
      url: { type: 'string', description: 'url_contains and url_missing: public http or https page.' },
      text: { type: 'string', description: 'url_contains and url_missing: the text to look for on the page (case does not matter).' },
      job_id: { type: 'string', description: 'computer_job_done: the job id from computer_job_start.' },
      bot_id: { type: 'string', description: 'bot_idle: the Bot to wait for.' },
      expires_in_hours: { type: 'number', description: 'Hours until the follow-up ends (default 24, at most 168).' },
    }, ['kind', 'reason']),
    activity: 'working',
    label: 'Setting a follow-up',
    impl: async (a, ctx) => {
      const turn = followUpTurn(ctx);
      if (!turn.ok) return refusal(turn.reason);
      const kind = String(a?.kind ?? '') as FollowUpKind;
      if (!FOLLOW_UP_KINDS.includes(kind)) return { output: `kind must be one of ${FOLLOW_UP_KINDS.join(', ')}.`, isError: true, summary: 'Follow-up not set' };
      let changed = false;
      try {
        let spec: unknown;
        if (kind === 'time') {
          const minutes = a.in_minutes === undefined ? undefined : Number(a.in_minutes);
          if (minutes !== undefined && (!Number.isFinite(minutes) || minutes <= 0)) throw new Error('in_minutes must be a positive number.');
          if (minutes === undefined && typeof a.at !== 'string') throw new Error('A time follow-up needs in_minutes or at.');
          spec = { at: minutes !== undefined ? Date.now() + Math.round(minutes * 60_000) : parseWhen(a.at, accountTimezone(ctx.userId)) };
        } else if (kind === 'url_contains' || kind === 'url_missing') spec = { url: a.url, text: a.text };
        else if (kind === 'computer_job_done') spec = { jobId: a.job_id };
        else spec = { botId: a.bot_id };
        const { wait, text } = createFollowUp({
          userId: ctx.userId, botId: ctx.botId, kind, spec, reason: String(a.reason ?? ''),
          expiresInHours: a.expires_in_hours === undefined ? undefined : Number(a.expires_in_hours),
          prompted: turn.prompted, originJobId: ctx.jobId ?? null, routineId: turn.routineId,
        }, () => { changed = true; });
        return { output: JSON.stringify({ ok: true, wait_id: wait.id, shown_to_person: text, expires_at: new Date(wait.expiresAt).toISOString() }), summary: text, confirmation: text };
      } catch (e) {
        if (!changed && e instanceof FollowUpRefused) return refusal(e.message);
        return { output: `Follow-up not set: ${(e as Error).message}`, isError: true, summary: 'Follow-up not set', ...(changed ? { outcomeUnknown: true } : {}) };
      }
    },
  },
  {
    name: 'list_waits',
    effect: 'read',
    description: 'List your follow-ups (from wait_until): the ones still waiting, and the ones that fired, ended or were cancelled in the last 7 days.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking follow-ups',
    impl: async (_a, ctx) => {
      const turn = followUpTurn(ctx);
      if (!turn.ok) return refusal(turn.reason);
      const waits = listFollowUps(ctx.userId, ctx.botId).map(w => ({ wait_id: w.id, kind: w.kind, status: w.status, what: w.title, when: w.detail, reason: w.reason }));
      return { output: JSON.stringify({ waits }), summary: `${waits.filter(w => w.status === 'waiting').length} waiting` };
    },
  },
  {
    name: 'cancel_wait',
    effect: 'write_idempotent',
    description: 'Cancel one of your waiting follow-ups by its wait_id (from list_waits or wait_until). Cancelling one that already fired, ended or was cancelled changes nothing.',
    parameters: obj({ wait_id: { type: 'string' } }, ['wait_id']),
    activity: 'working',
    label: 'Cancelling a follow-up',
    impl: async (a, ctx) => {
      const turn = followUpTurn(ctx);
      if (!turn.ok) return refusal(turn.reason);
      const wait = getWait(ctx.userId, String(a?.wait_id ?? ''));
      if (!wait || wait.botId !== ctx.botId || !wait.followUp) return { output: 'No follow-up with that id for this Bot.', isError: true, summary: 'Not found' };
      if (wait.status !== 'waiting') return { output: JSON.stringify({ ok: true, status: wait.status, note: 'It was not waiting, so nothing changed.' }), summary: `Already ${wait.status}` };
      const cancelled = cancelWait(ctx.userId, wait.id);
      return { output: JSON.stringify({ ok: true, status: cancelled ? 'cancelled' : getWait(ctx.userId, wait.id)?.status }), summary: 'Follow-up cancelled', ...(cancelled ? { confirmation: 'Follow-up cancelled.' } : {}) };
    },
  },
];
