import { randomBytes, createHash } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { transactionWithEffects } from '../lib/commit-effects.js';
import { Hono } from 'hono';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { resolveApproval } from '../agent/loop.js';
import { startCardConnect } from '../agent/connection-cards.js';
import { legacyWorkHeld } from '../security/legacy-work.js';
import { legacyWritableRows } from '../platform/legacy-database-fence.js';
import { TEXT_APPROVAL_TTL, isChannel, signUser, verifyUserSig, type Channel } from './store.js';
import type { Verdict } from './approvals.js';
import { rememberTextIdentity } from './text-hint.js';

db.exec(`CREATE TABLE IF NOT EXISTS messaging_actions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, ref TEXT NOT NULL, bot_id TEXT, seq INTEGER, channel TEXT NOT NULL, expires_at INTEGER NOT NULL
)`);

type Action = { id: string; user_id: string; kind: 'approve' | 'connect'; ref: string; bot_id: string | null; seq: number | null; channel: Channel; expires_at: number };
const hash = (ticket: string) => createHash('sha256').update(ticket).digest('hex');

export function messagingActionLink(userId: string, kind: Action['kind'], ref: string, channel: Channel, botId?: string, seq?: number) {
  const nonce = randomBytes(16).toString('base64url');
  const id = hash(nonce);
  db.prepare(`DELETE FROM messaging_actions WHERE expires_at<=? AND ${legacyWritableRows(db, 'messaging_actions')}`).run(now());
  db.prepare('INSERT INTO messaging_actions VALUES (?,?,?,?,?,?,?,?)').run(id, userId, kind, ref, botId ?? null, seq ?? null, channel, now() + TEXT_APPROVAL_TTL);
  return `${env.serverUrl.replace(/\/$/, '')}/api/messaging/action/${nonce}.${signUser(userId, `text-action:${id}`)}`;
}

function findAction(ticket: string) {
  if (!/^[\w-]{22}\.[\w-]{32}$/.test(ticket)) return;
  const [nonce, sig] = ticket.split('.');
  const id = hash(nonce);
  const row = db.prepare('SELECT * FROM messaging_actions WHERE id=? AND expires_at>?').get(id, now()) as Action | undefined;
  if (!row || !verifyUserSig(row.user_id, `text-action:${id}`, sig) || legacyWorkHeld(row.user_id)) return;
  if (row.kind === 'approve' && !pendingApproval(row.user_id, row.bot_id ?? '', row.ref)) return;
  return row;
}

function pendingApproval(userId: string, botId: string, id: string) {
  return db.prepare(`SELECT a.tool FROM approvals a JOIN bots b ON b.id=a.bot_id
    WHERE a.id=? AND a.bot_id=? AND b.user_id=? AND a.status='pending' AND a.created_at>?
    AND EXISTS (SELECT 1 FROM rows r WHERE r.bot_id=a.bot_id AND r.generation=b.generation AND r.seq=a.row_seq
      AND json_extract(r.body,'$.approvalId')=a.id)`).get(id, botId, userId, now() - TEXT_APPROVAL_TTL) as { tool: string } | undefined;
}

export function resolveTextApproval(userId: string, botId: string, id: string, verdict: Verdict) {
  return transactionWithEffects(() => {
    if (!pendingApproval(userId, botId, id)) return false;
    resolveApproval(userId, id, verdict);
    return true;
  });
}

export function textCallbackScope(q: { slug: string; bot?: string; seq?: string; channel: string; expires: string }) {
  return JSON.stringify(['apps-callback', q.slug, q.bot ?? '', q.seq ?? '', q.channel, q.expires]);
}

export const messagingActions = new Hono();
messagingActions.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
  await next();
});
messagingActions.get('/:ticket', async c => {
  const row = findAction(c.req.param('ticket'));
  if (!row) return c.text('This link has expired or already been used.', 410);
  await rememberTextIdentity(c, row.user_id);
  // Link previews can load this page without starting OAuth or making a decision.
  const tool = row.kind === 'approve' ? pendingApproval(row.user_id, row.bot_id ?? '', row.ref)?.tool : row.ref;
  const label = tool && /^[a-z0-9_:-]{1,120}$/i.test(tool) ? `<p>${tool}</p>` : '';
  const buttons = row.kind === 'approve'
    ? '<p>Only approve this request if you are expecting an action from your Bot.</p><button name="decision" value="allow">Allow once</button> <button name="decision" value="deny">Deny</button>'
    : '<button name="decision" value="connect">Continue to connect the app</button>';
  return c.html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm</title><h1>${row.kind === 'approve' ? 'Review Bot action' : 'Connect to Swarm'}</h1>${label}<form method="post">${buttons}</form>`);
});
messagingActions.post('/:ticket', bodyLimit({ maxSize: 4096 }), async c => {
  const row = findAction(c.req.param('ticket'));
  if (!row) return c.text('This link has expired or already been used.', 410);
  if (c.req.header('origin') !== new URL(env.serverUrl).origin) return c.text('Open this link from your text thread.', 403);
  const decision = (await c.req.parseBody()).decision;
  if (row.kind === 'approve') {
    if (decision !== 'allow' && decision !== 'deny') return c.text('Choose Allow once or Deny.', 400);
    const accepted = transactionWithEffects(() =>
      db.prepare('DELETE FROM messaging_actions WHERE id=? AND expires_at>?').run(row.id, now()).changes &&
      !!row.bot_id && resolveTextApproval(row.user_id, row.bot_id, row.ref, decision));
    return accepted ? c.text(decision === 'allow' ? 'Action allowed.' : 'Action denied.') : c.text('This request has expired or already been handled.', 410);
  }
  if (decision !== 'connect' || !isChannel(row.channel)) return c.text('Choose Continue to connect the app.', 400);
  if (!db.prepare('DELETE FROM messaging_actions WHERE id=? AND expires_at>?').run(row.id, now()).changes) return c.text('This link has expired or already been used.', 410);
  const cb = new URL('/api/apps/callback', env.serverUrl);
  const expires = String(row.expires_at);
  const seq = row.seq == null ? undefined : String(row.seq);
  const scope = textCallbackScope({ slug: row.ref, bot: row.bot_id ?? undefined, seq, channel: row.channel, expires });
  cb.search = new URLSearchParams({ slug: row.ref, u: row.user_id, textChannel: row.channel, expires, sig: signUser(row.user_id, scope) }).toString();
  if (row.bot_id && seq) { cb.searchParams.set('bot', row.bot_id); cb.searchParams.set('seq', seq); }
  try {
    const result = await startCardConnect(row.user_id, row.ref, cb, row.bot_id ?? undefined, row.seq ?? undefined);
    // A toolkit that needs no login resolves at once; the Bot continues without a sign-in page.
    if ('connected' in result) return c.text('The app is connected. Your Bot will continue the task.');
    return c.redirect(result.redirectUrl, 303);
  } catch {
    return c.text('Could not open the app connection. Ask your Bot for a new link or connect in Settings.', 409);
  }
});
