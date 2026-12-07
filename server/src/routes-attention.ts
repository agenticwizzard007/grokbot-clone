import { approvalDisplayBot } from './agent/approval-display.js';
import { Hono } from 'hono';
import { db } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { flagMode } from './lib/flags.js';
import { waitingCount } from './needs-you-count.js';
import { needsYouNotificationsEnabled } from './notification-preferences.js';

/** One thing waiting for the user (MF-012). `seq` points at the card row in the bot's current conversation. */
export interface NeedsYouItem {
  id: string;
  type: 'setup_review' | 'approval' | 'question' | 'connect' | 'takeover';
  botId: string;
  botName: string;
  title: string;
  createdAt: number;
  seq: number | null;
}

const short = (text: unknown, max = 140) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
};

/**
 * Setups to review, pending approvals, unanswered questions, app connections the user was asked for, and takeover
 * cards still waiting for the user on a Bot's screen. One shared feed for every client (web, iOS, Mac, push).
 */
export function needsYou(userId: string): NeedsYouItem[] {
  const cards = db.prepare(`
    SELECT r.bot_id, r.seq, r.body, r.created_at, b.name AS bot_name
    FROM bots b JOIN rows r ON r.bot_id=b.id AND r.generation=b.generation
    WHERE b.user_id=? AND COALESCE(b.kind,'agent')<>'room' AND r.kind='card'
      AND ((json_extract(r.body,'$.status')='pending' AND json_extract(r.body,'$.card') IN ('approval','question','connect'))
        OR (json_extract(r.body,'$.status')='waiting' AND json_extract(r.body,'$.card')='takeover'))
    ORDER BY r.created_at ASC`).all(userId) as { bot_id: string; seq: number; body: string; created_at: number; bot_name: string }[];
  const setups = db.prepare(`
    SELECT s.bot_id, s.onboarding_status, s.updated_at, b.name AS bot_name
    FROM bot_setups s JOIN bots b ON b.id=s.bot_id
    WHERE b.user_id=? AND COALESCE(b.kind,'agent')<>'room' AND s.onboarding_status IN ('review','interviewing')`).all(userId) as { bot_id: string; onboarding_status: string; updated_at: number; bot_name: string }[];
  const mirrored = new Set(cards.flatMap(row => { try { const body = JSON.parse(row.body); return body.approvalSourceBotId ? [body.approvalId] : []; } catch { return []; } }));
  const pendingApproval = db.prepare("SELECT 1 FROM approvals WHERE id=? AND bot_id=? AND status='pending'");
  const interviewing = new Map(setups.filter((s) => s.onboarding_status === 'interviewing').map((s) => [s.bot_id, s]));
  const interviewQuestion = new Map<string, { seq: number; question: string; createdAt: number }>();
  // One takeover per Bot: a newer waiting card supersedes older ones (finishing a takeover settles them all).
  const newestTakeover = new Map<string, number>();
  for (const row of cards) {
    if (!row.body.includes('"takeover"')) continue;
    try { if (JSON.parse(row.body).card === 'takeover') newestTakeover.set(row.bot_id, Math.max(newestTakeover.get(row.bot_id) ?? -1, row.seq)); } catch { /* skipped below */ }
  }
  const items: NeedsYouItem[] = [];
  for (const row of cards) {
    let body: any;
    try { body = JSON.parse(row.body); } catch { continue; }
    const base = { botId: row.bot_id, botName: row.bot_name, createdAt: row.created_at, seq: row.seq };
    if (body.card === 'approval') {
      const source = body.approvalSourceBotId ?? row.bot_id;
      if (body.approvalSourceBotId && approvalDisplayBot(source) !== row.bot_id) continue;
      if (!body.approvalSourceBotId && mirrored.has(body.approvalId)) continue;
      if (!pendingApproval.get(body.approvalId, source)) continue;
      items.push({ ...base, id: `approval:${body.approvalId}`, type: 'approval', title: short(body.title || `Allow ${body.tool ?? 'an action'}?`) });
    } else if (body.card === 'question') {
      // A setup interview question is the setup review item for that bot, not a separate question.
      if (interviewing.has(row.bot_id)) { interviewQuestion.set(row.bot_id, { seq: row.seq, question: body.question, createdAt: row.created_at }); continue; }
      items.push({ ...base, id: `question:${row.bot_id}:${row.seq}`, type: 'question', title: short(body.question || 'Answer a question') });
    } else if (body.card === 'connect') {
      items.push({ ...base, id: `connect:${row.bot_id}:${row.seq}`, type: 'connect', title: short(`Connect ${body.toolkitName || body.toolkit || 'an app'}`) });
    } else if (body.card === 'takeover') {
      // A Bot is waiting for the user on its screen (sign in, MFA, a human check). seq opens the card in its chat.
      if (newestTakeover.get(row.bot_id) !== row.seq) continue;
      items.push({ ...base, id: `takeover:${row.bot_id}:${row.seq}`, type: 'takeover', title: short(body.reason || 'Take over the screen') });
    }
  }
  for (const s of setups) {
    if (s.onboarding_status === 'review') {
      items.push({ id: `setup:${s.bot_id}`, type: 'setup_review', botId: s.bot_id, botName: s.bot_name, title: short(`Review and activate ${s.bot_name}`), createdAt: s.updated_at, seq: null });
      continue;
    }
    const q = interviewQuestion.get(s.bot_id);
    if (q) items.push({ id: `setup:${s.bot_id}`, type: 'setup_review', botId: s.bot_id, botName: s.bot_name, title: short(`Set up ${s.bot_name}: ${q.question}`), createdAt: q.createdAt, seq: q.seq });
  }
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export const attentionApi = new Hono<AuthVars>();
/**
 * Items plus the Tasks badge count, read in one pass so the badge never combines two
 * snapshots taken at different moments (which briefly showed one approval as two).
 */
export function needsYouSummary(userId: string): { items: NeedsYouItem[]; count: number } {
  const items = needsYou(userId);
  // Same task scope as GET /api/tasks, so the badge equals the board's waiting cards.
  const tasks = db.prepare(`SELECT t.id, t.bot_id AS botId, t.state FROM tasks t JOIN bots b ON b.id=t.bot_id
    WHERE b.user_id=? AND t.state='needs_input'`).all(userId) as { id: string; botId: string; state: string }[];
  return { items, count: waitingCount(items, tasks) };
}

/**
 * PAR-57: the iOS and Mac apps poll this route for local notifications. With native_notifications
 * off the body is unchanged; otherwise it adds `nativeNotifications` so the apps know whether
 * to post ('on'), only record ('log'), or honor the account's disabled alerts ('off').
 */
export function needsYouBody(userId: string): { items: NeedsYouItem[]; count: number; nativeNotifications?: 'off' | 'log' | 'on' } {
  const summary = needsYouSummary(userId);
  const mode = flagMode('native_notifications', userId);
  return mode === 'off' ? summary : { ...summary, nativeNotifications: needsYouNotificationsEnabled(userId) ? mode : 'off' };
}

attentionApi.get('/needs-you', requireUser, (c) => { c.header('Cache-Control', 'no-store'); return c.json(needsYouBody(c.get('user').id)); });
