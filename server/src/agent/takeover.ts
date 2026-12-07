import { executionComputerFor } from '../computers/index.js';
import { db } from '../db.js';
import { appendRow, getBotRow, getRow, updateRow } from '../store.js';
import type { CardBody } from '../types.js';
import type { ToolCtx, ToolDef } from './tools.js';

/**
 * The takeover card (chat fixes t205u): when only the user can act on a Bot's screen (sign in, MFA, a human
 * check), the chat shows an inline computer widget with that Bot's live screen and a Take over button that opens
 * the in-app viewer in control mode for that Bot's browser. It replaces markdown links to the screen in
 * agent-written messages. Old messages with a /?screen=<botId> link keep working in the web app.
 */
type TakeoverCard = Extract<CardBody, { card: 'takeover' }>;

const clip = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Post a takeover card for this Bot's own screen. Returns the card's row seq. */
export function postTakeover(botId: string, input: { reason: string; checkpoint?: string; jobId?: string }): number {
  const reason = clip(input.reason, 500) || 'I need you to take over my screen for a moment.';
  const checkpoint = clip(input.checkpoint, 2000);
  return appendRow(botId, 'card', { type: 'card', card: 'takeover', botId, computer: executionComputerFor(getBotRow(botId)!.user_id), ...(input.jobId ? { jobId: input.jobId } : {}), reason, ...(checkpoint ? { checkpoint } : {}), status: 'waiting' }).seq;
}

export function settleTakeover(botId: string, seq: number, status: TakeoverCard['status']) {
  const row = getRow(botId, seq);
  if (row?.body.type === 'card' && row.body.card === 'takeover' && row.body.status === 'waiting') updateRow(botId, seq, { ...row.body, status });
}

/**
 * Live waits behind a takeover card (wait_for_browser_access, a CAPTCHA handoff) register here while they poll, so
 * the user's "I'm done" ends the wait at once and the agent continues in the same turn. In-memory by design: a wait
 * only exists inside a running turn on this server; after a restart the card falls back to the reply path below.
 */
const waiters = new Map<string, () => void>();
const waiterKey = (botId: string, seq: number) => `${botId}:${seq}`;
export function registerTakeoverWaiter(botId: string, seq: number, resolve: () => void) { waiters.set(waiterKey(botId, seq), resolve); }
export function releaseTakeoverWaiter(botId: string, seq: number) { waiters.delete(waiterKey(botId, seq)); }

export const TAKEOVER_DONE_TEXT = "I'm done";

/**
 * The user's "I'm done" on a takeover card or in the viewer (POST /api/bots/:id/takeover/done). Idempotent: only a
 * card still waiting is claimed (an atomic status change), so double clicks and a second device change nothing.
 * A live wait resumes the agent in the same turn. Otherwise (request_takeover ended its turn, or a follow-up card
 * after an expired wait) the agent continues exactly as if the user had replied "I'm done" in the chat.
 */
export async function finishTakeover(botId: string, seq?: number, computer?: 'mac' | 'cloud'): Promise<{ resolved: number[]; continued: 'wait' | 'reply' | 'none' }> {
  const bot = getBotRow(botId);
  if (!bot) return { resolved: [], continued: 'none' };
  const rows = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='takeover' AND json_extract(body,'$.status')='waiting'" + (seq === undefined ? '' : ' AND seq=?') + (computer ? " AND COALESCE(json_extract(body,'$.computer'),?)=?" : ''))
    .all(...[botId, bot.generation, ...(seq === undefined ? [] : [seq]), ...(computer ? [executionComputerFor(bot.user_id), computer] : [])]) as { seq: number }[];
  const resolved: number[] = [];
  let live = false;
  for (const row of rows) {
    const claimed = db.prepare("UPDATE rows SET body=json_set(body,'$.status','done') WHERE bot_id=? AND generation=? AND seq=? AND json_extract(body,'$.status')='waiting'").run(botId, bot.generation, row.seq);
    if (!claimed.changes) continue;
    const current = getRow(botId, row.seq);
    if (current?.body.type === 'card' && current.body.card === 'takeover') updateRow(botId, row.seq, { ...current.body, status: 'done' });
    resolved.push(row.seq);
    const waiter = waiters.get(waiterKey(botId, row.seq));
    if (waiter) { live = true; releaseTakeoverWaiter(botId, row.seq); waiter(); }
  }
  if (!resolved.length) return { resolved, continued: 'none' };
  if (live) return { resolved, continued: 'wait' };
  // Exactly what the user sees in the chat: the agent already has its checkpoint (the tool call and its result), and a
  // failed continuation marks this same bubble with Retry instead of showing internal text.
  appendRow(botId, 'message', { type: 'message', role: 'user', text: TAKEOVER_DONE_TEXT });
  const { enqueue } = await import('./loop.js');
  enqueue(botId, { type: 'user', text: TAKEOVER_DONE_TEXT });
  return { resolved, continued: 'reply' };
}

/** The user wrote back: any takeover still waiting in this chat is finished. */
export function settleWaitingTakeovers(botId: string) {
  const bot = getBotRow(botId);
  if (!bot) return;
  const rows = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='takeover' AND json_extract(body,'$.status')='waiting'").all(botId, bot.generation) as { seq: number }[];
  for (const { seq } of rows) settleTakeover(botId, seq, 'done');
}

/**
 * ask_user questions that ask the user to sign in or take over on the agent's screen get the takeover widget.
 * The agent sets takeover: true explicitly. Without it, detection is deliberately conservative: the question
 * (or an option) must both name an action only a person does on a screen (sign in, log in, take over or control,
 * complete a CAPTCHA, MFA or verification) and refer to the agent's screen, browser, computer or window. A question
 * that only mentions signing in ("Should I sign in with Google or email?") is not enough, so ordinary decisions
 * never grow a screen widget.
 */
const ACTION = /\b(sign(?:ed|ing)?[ -]?in(?:to)?|log(?:ged|ging)?[ -]?in(?:to)?|take (?:over|control)|captcha|human check|two[- ]factor|2fa|mfa|verification code|verify (?:it'?s|you are) (?:you|human))\b/i;
const PLACE = /\b(my|the|your|this) (screen|browser|computer|window|desktop)\b|\bon (?:my|the) (?:screen|computer|browser)\b/i;
export function asksForTakeover(question: string, options: string[] = []) {
  return [question, ...options].some(text => ACTION.test(text)) && [question, ...options].some(text => PLACE.test(text));
}

export const TAKEOVER_TOOLS: ToolDef[] = [{
  name: 'request_takeover',
  description: 'Ask the user to take over your screen in this chat when only a person can do the next step on your computer (sign in, MFA, a human check, a choice in a page). Shows a card with your live screen and a Take over button that opens your browser in control mode. Never paste screen links. Never ask for passwords or codes in chat. Preserve progress in checkpoint. Ends your turn; the user replies here when done, then inspect a fresh snapshot or screenshot. For a recognized login page in your browser, wait_for_browser_access also shows this card and watches for access to return.',
  parameters: { type: 'object', additionalProperties: false, required: ['reason'], properties: {
    reason: { type: 'string', description: 'What the user should do on your screen, in one plain sentence. No secrets.' },
    checkpoint: { type: 'string', description: 'Task, completed work and the exact next step after the user is done. No secrets.' },
  } },
  activity: 'waiting_for_you',
  label: 'Asking you to take over',
  impl: async (a: any, ctx: ToolCtx) => {
    if (ctx.roomId) return { output: 'Takeover is not available in a group chat. Ask in your own chat.', isError: true };
    const reason = clip(a?.reason, 500);
    if (!reason) return { output: 'Provide the reason: what the user should do on your screen.', replan: true };
    postTakeover(ctx.botId, { reason, checkpoint: a?.checkpoint, jobId: ctx.jobId });
    return { output: 'A takeover card with your live screen and a Take over button is shown in the chat. Stop here and wait for the user to reply when they are done.', endTurn: true, summary: 'Asked you to take over' };
  },
}];
