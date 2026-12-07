/**
 * S9 quiet routine runs (PAR-07, B7.1, B7.2), flag routine_quiet.
 *
 * A routine prompt asks the model to end its reply with a last line that is exactly NOTHING NEW when it
 * found nothing worth telling. A reply whose last non-empty line is exactly that token (case-sensitive,
 * trailing spaces ignored) is quiet when what stands above it contains only bounded check receipts or
 * explicit no-finding sentences: no row is written, so nothing reaches chat, phone or any channel, the run gets
 * report_state='quiet' and its history row reads "Ran at 9:00 AM. Nothing new." in the account zone.
 * Real content above the token is delivered without the token.
 *
 * Modes: off is main (no instruction, no parsing). log parses the reply as it is today, records what it
 * would have done (gate_observations) and delivers as today; it does not change the prompt, so nothing
 * the person sees changes. on adds the instruction, holds the live draft of routine replies, and acts.
 */
import { db, now } from '../db.js';
import { assertTenant } from '../deployment.js';
import { flagMode, observe, type FlagMode } from '../lib/flags.js';

const FLAG = 'routine_quiet';
export const QUIET_TOKEN = 'NOTHING NEW';
/** Narration above the token: at most this many non-empty lines and characters, plain sentences only. */
export const NARRATION_MAX_LINES = 2;
export const NARRATION_MAX_CHARS = 200;

const CHECK_KINDS = ['email', 'message', 'item', 'page', 'feed', 'task', 'event', 'invoice'];
export const QUIET_INSTRUCTION = `When you have checked and found nothing new or worth telling, end your reply with a last line that is exactly ${QUIET_TOKEN}. To stay quiet, use that line alone, or precede it with at most ${NARRATION_MAX_LINES} short lines totaling ${NARRATION_MAX_CHARS} characters. Use only these note sentences, each ending with a period: "Checked.", "Checked N <kind>.", "Checked your inbox.", "Checked the inbox.", "No new <kind>.", or "Nothing new." N is a whole-number count of items checked; <kind> is ${CHECK_KINDS.join(', ')} (singular or plural). You may add "since the last check" or "since yesterday" before the period in a no-finding sentence. For example: "Checked your inbox. No new invoices." or "Nothing new since the last check." Do not include lists, links, findings, or counts of new items in a quiet note. Other prose is delivered. When you found something worth telling, write it and do not add the ${QUIET_TOKEN} line.`;

export interface QuietParse {
  /** The last non-empty line is exactly the token. */
  token: boolean;
  /** Token present and nothing above it but narration: nothing is delivered. */
  quiet: boolean;
  /** The text to deliver: the reply without the token line (the whole reply when there is no token). */
  content: string;
}

// Match whole sentences from the prompt's vocabulary, never just a reassuring
// prefix: a short note may also contain a finding that must reach the person.
const KINDS = `(?:${CHECK_KINDS.join('|')})s?`;
const CHECK_RECEIPT = new RegExp(`^Checked(?: \\d+ ${KINDS}| (?:your|the) inbox)?\\.$`, 'i');
const NO_FINDING = new RegExp(`^(?:Nothing new|No new ${KINDS})(?: since (?:the last check|yesterday))?\\.$`, 'i');

/** True only for bounded receipts and explicit no-finding sentences from the prompt. */
export function isNarration(text: string): boolean {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return true;
  if (lines.length > NARRATION_MAX_LINES || lines.join(' ').length > NARRATION_MAX_CHARS) return false;
  return lines.every(l => l.split(/(?<=\.)\s+/).every(sentence => CHECK_RECEIPT.test(sentence) || NO_FINDING.test(sentence)));
}

/** B7.1 and B7.2. Pure. */
export function parseQuietReply(text: string): QuietParse {
  const lines = String(text ?? '').split('\n');
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  // Case-sensitive; trailing spaces (and a trailing CR) are ignored, leading ones are not.
  if (last < 0 || lines[last].replace(/\s+$/, '') !== QUIET_TOKEN) return { token: false, quiet: false, content: text };
  const content = lines.slice(0, last).join('\n').replace(/\s+$/, '');
  return { token: true, quiet: isNarration(content), content };
}

const ownerOfBot = (botId: string) => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined)?.user_id;
const modeFor = (userId: string | undefined): FlagMode => userId ? flagMode(FLAG, userId) : 'off';
const runForJob = (jobId: string | undefined | null) => jobId
  ? db.prepare(`SELECT e.id,e.user_id,e.bot_id,e.started_at,e.created_at,e.report_state,e.history_note FROM routine_execution_jobs j
      JOIN routine_executions e ON e.id=j.run_id WHERE j.job_id=?`).get(jobId) as RunRow | undefined
  : undefined;
interface RunRow { id: string; user_id: string; bot_id: string; started_at: number | null; created_at: number; report_state: string | null; history_note: string | null }

/** The instruction appended to a routine turn's prompt, or '' unless the flag is on for the routine's account. */
export function routineQuietInstruction(routineId: string): string {
  const r = db.prepare('SELECT bot_id FROM routines WHERE id=?').get(routineId) as { bot_id: string } | undefined;
  return r && modeFor(ownerOfBot(r.bot_id)) === 'on' ? `\n\n${QUIET_INSTRUCTION}` : '';
}

/** On mode: a routine reply is only known to be worth showing once it is complete, so its live draft is held. */
export function holdsRoutineDraft(userId: string, jobId: string | undefined | null): boolean {
  return modeFor(userId) === 'on' && !!runForJob(jobId);
}

// ---------- history copy (B7.1) ----------

const clock = (time: number, tz: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(time)).replace(/[  ]/g, ' ');

/** The account's IANA zone (users.timezone), or UTC. */
export function accountZone(userId: string): string {
  const tz = (db.prepare('SELECT timezone FROM users WHERE id=?').get(userId) as { timezone?: string | null } | undefined)?.timezone;
  if (tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { /* fall through */ } }
  return 'UTC';
}

export const QUIET_SUFFIX = 'Nothing new.';
/** "Ran at 9:00 AM. Nothing new." A run that already carries a catch-up note keeps it: "<note> Nothing new." */
export function quietHistoryNote(ranAt: number, tz: string, priorNote?: string | null): string {
  return priorNote ? `${priorNote} ${QUIET_SUFFIX}` : `Ran at ${clock(ranAt, tz)}. ${QUIET_SUFFIX}`;
}

function markQuiet(run: RunRow) {
  if (run.report_state === 'quiet') return;
  const note = quietHistoryNote(run.started_at ?? run.created_at, accountZone(run.user_id), run.history_note);
  db.prepare("UPDATE routine_executions SET report_state='quiet',history_note=? WHERE id=? AND user_id=?").run(note, run.id, run.user_id);
}

/** A later reply of the same run was delivered after all: the run is no longer quiet. */
function unmarkQuiet(run: RunRow) {
  if (run.report_state !== 'quiet') return;
  const note = run.history_note ?? '';
  const own = quietHistoryNote(run.started_at ?? run.created_at, accountZone(run.user_id));
  const prior = note !== own && note.endsWith(` ${QUIET_SUFFIX}`) ? note.slice(0, -QUIET_SUFFIX.length - 1) : null;
  db.prepare('UPDATE routine_executions SET report_state=NULL,history_note=? WHERE id=? AND user_id=?').run(prior, run.id, run.user_id);
}

/** Whether any assistant message of this run's jobs already reached the transcript. */
function runAlreadyReplied(run: RunRow): boolean {
  return !!db.prepare(`SELECT 1 FROM rows WHERE bot_id=? AND kind='message' AND json_extract(body,'$.role')='assistant'
    AND json_extract(body,'$.jobId') IN (SELECT job_id FROM routine_execution_jobs WHERE run_id=?) LIMIT 1`).get(run.bot_id, run.id);
}

/**
 * The reply gate for one model response of a turn. Returns the text to write for each message item:
 * the item's own text (off, log, or not a routine turn), the text without the token, or '' (write nothing).
 * When the response is final (no tool calls) and quiet, the run is marked quiet; on mode only.
 */
export function routineReplyFilter(input: { userId: string; botId: string; jobId?: string | null; output: any[]; text: (item: any) => string }): (item: any) => string {
  const { userId, botId, jobId, output, text } = input;
  const mode = modeFor(userId);
  if (mode === 'off') return text;
  const run = runForJob(jobId);
  if (!run || run.user_id !== userId || run.bot_id !== botId) return text;
  assertTenant(userId);
  const messages = output.filter(item => item?.type === 'message' && text(item));
  if (!messages.length) return text;
  const last = messages[messages.length - 1];
  const parsed = parseQuietReply(text(last));
  const above = messages.slice(0, -1).map(text).join('\n');
  const quiet = parsed.token && isNarration([above, parsed.content].filter(Boolean).join('\n'));
  const final = !output.some(item => item?.type === 'function_call');
  const decision = !parsed.token ? 'deliver' : quiet ? 'quiet' : 'strip';
  // The reply text itself is never recorded, only the decision and its size.
  if (final) observe({ flag: FLAG, kind: 'routine_reply', decision, userId, botId, jobId, detail: { runId: run.id, chars: text(last).length } });
  if (mode === 'log') return text;
  if (quiet) {
    if (final && !runAlreadyReplied(run)) markQuiet(run);
    return () => '';
  }
  // Something will be delivered: a run marked quiet by an earlier response of the same turn is not quiet.
  unmarkQuiet(run);
  if (!parsed.token) return text;
  return item => item === last ? parsed.content : text(item);
}

// ---------- deliveries (deliverables/delivery.ts) ----------

export const QUIET_DELIVERY_ERROR = 'Delivery was not sent because the routine run found nothing new. Retry to send it.';

/**
 * A pending phone delivery of a file made by a quiet routine run, requested while that run was going,
 * is not sent (on mode): it is marked failed (never invoked, so an explicit retry is safe). Log mode records it.
 * Returns true when the caller must not send.
 */
export function holdQuietDelivery(userId: string, deliveryId: string): boolean {
  const mode = modeFor(userId);
  if (mode === 'off') return false;
  const d = db.prepare(`SELECT d.id,d.channel,d.status,e.id AS run_id FROM artifact_deliveries d
      JOIN output_artifacts a ON a.id=d.artifact_id JOIN routine_executions e ON e.id=a.run_id
      WHERE d.id=? AND d.user_id=? AND e.user_id=d.user_id AND e.report_state='quiet' AND d.status='pending' AND d.channel<>'library'
        AND d.created_at>=e.created_at AND d.created_at<=COALESCE(e.finished_at,?)`).get(deliveryId, userId, now()) as { id: string; run_id: string } | undefined;
  if (!d) return false;
  assertTenant(userId);
  if (mode === 'log') {
    observe({ flag: FLAG, kind: 'quiet_delivery', decision: 'would_hold', userId, detail: { runId: d.run_id, deliveryId } });
    return false;
  }
  return db.prepare("UPDATE artifact_deliveries SET status='failed',error=?,updated_at=? WHERE id=? AND status='pending'").run(QUIET_DELIVERY_ERROR, now(), deliveryId).changes > 0;
}
