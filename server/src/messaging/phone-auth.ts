import crypto from 'node:crypto';
import { AccountMergeError, mergeReconnectList, mergeVerifiedAccount, requireMergeSession } from './account-merge.js';
import { transactionWithEffects } from '../lib/commit-effects.js';
import { db, now } from '../db.js';
import { accountByPhone, getAccount, mayCreateAccount } from '../accounts.js';
import { adminPhones } from '../settings.js';
import { deliver } from './bridge.js';
import { signupConfig, startAccount, takeInvite } from './signup.js';
import { digits, getLink, isLive, upsertLink, type Channel, type Transport } from './store.js';
import { awaitingInbound, inkboxConfigured, isConnectedToLine, textNewlyConnected } from './inkbox/adapter.js';
import { PHONE_START_UNAVAILABLE, phoneStartResponse, type PhoneStart } from './phone-start.js';

/**
 * "Continue with your phone number" in the browser, and "Connect your phone" for signed-in users.
 *
 * The line can only text people who have texted it first (Inkbox), so a code reaches the phone one of two ways:
 * - the number is already connected over iMessage: Swarm texts the code right away;
 * - it isn't: the person connects or messages the iMessage line and the line replies with the code.
 * Inkbox's shared line can't text a number that connected but never wrote to it (a reconnect resets this), so a
 * "connected" number may still have to text first; start says which, and names the line number to text when known.
 * Typing the code back in the same browser proves the person holds the phone. It signs them in (creating the account
 * if needed, under the server's sign-up rules) or attaches the number to the signed-in account, and connects it.
 */

db.exec(`CREATE TABLE IF NOT EXISTS phone_logins (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attach_user_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  channel TEXT,
  transport TEXT,
  chat_ref TEXT,
  name TEXT,
  code_sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
)`);

const loginColumns = () => (db.prepare('PRAGMA table_info(phone_logins)').all() as { name: string }[]).map((c) => c.name);
if (!loginColumns().includes('code_sent')) db.exec('ALTER TABLE phone_logins ADD COLUMN code_sent INTEGER NOT NULL DEFAULT 0');
if (!loginColumns().includes('text_number')) db.exec('ALTER TABLE phone_logins ADD COLUMN text_number TEXT');
if (!loginColumns().includes('purpose')) db.exec('ALTER TABLE phone_logins ADD COLUMN purpose TEXT');
if (!loginColumns().includes('merged_user_id')) db.exec('ALTER TABLE phone_logins ADD COLUMN merged_user_id TEXT');
if (!loginColumns().includes('line_number')) db.exec('ALTER TABLE phone_logins ADD COLUMN line_number TEXT');

const TTL = 10 * 60_000;
const MAX_ATTEMPTS = 5;
export const EXISTING_ACCOUNT = 'An account with this number already exists. Sign out, then continue with this phone number to use that account.';
const hash = (id: string, code: string) => crypto.createHash('sha256').update(`${id}:${code}`).digest('hex');
const hits = new Map<string, number[]>();

function limited(key: string, max: number, windowMs: number) {
  const t = now();
  const list = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
  if (list.length >= max) return true;
  hits.set(key, [...list, t]);
  return false;
}

/** The pending login for this phone, if any (newest first). */
const pendingFor = (phone: string) =>
  db.prepare('SELECT * FROM phone_logins WHERE phone=? AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1').get(phone, now()) as any;

export type StartResult =
  | ({ ok: true } & PhoneStart)
  | { ok: false; status: number; error: string };

/**
 * Start: make a code for this number. If the number already reaches Swarm, text it now.
 * Delivery state tells the browser whether to wait for the code or make first contact.
 */
export async function startPhoneLogin(phone: string, opts: { ip: string; attachTo?: string; mergeSession?: string; purpose?: string; line: () => Promise<unknown> }): Promise<StartResult> {
  const p = digits(phone);
  if (p.length < 8 || p.length > 15) return { ok: false, status: 400, error: 'Enter your full number with country code, like +1 415 555 0100.' };
  if (limited(`ip:${opts.ip}`, 10, 10 * 60_000) || limited(`phone:${p}`, 5, 10 * 60_000)) return { ok: false, status: 429, error: 'Too many tries. Wait a few minutes and try again.' };
  // Connecting a number to a signed-in account: a number that belongs to another account is refused up front, before
  // any code is texted (verify checks again). Only signed-in, rate-limited callers learn this; sign-in never does.
  if (opts.attachTo && !opts.mergeSession) {
    const holder = accountByPhone(p);
    if (holder && holder.id !== opts.attachTo) return { ok: false, status: 409, error: EXISTING_ACCOUNT };
    const current = getAccount(opts.attachTo);
    if (current?.phone && current.phone !== p) return { ok: false, status: 409, error: 'This account already has a different phone number.' };
  }
  const unavailable = { ok: false, status: 503, error: PHONE_START_UNAVAILABLE } as const;
  if (!inkboxConfigured()) return unavailable;
  const id = crypto.randomBytes(16).toString('base64url');
  // A plain 6-digit code (people type it from a text).
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  db.transaction(() => {
    db.prepare('UPDATE phone_logins SET used_at=? WHERE phone=? AND used_at IS NULL').run(now(), p);
    db.prepare('INSERT INTO phone_logins(id,phone,code_hash,attach_user_id,created_at,expires_at,purpose) VALUES (?,?,?,?,?,?,?)')
      .run(id, p, hash(id, code), opts.attachTo ?? null, now(), now() + TTL, opts.mergeSession ?? opts.purpose ?? null);
  }).immediate();
  pendingCodes.set(id, code);
  setTimeout(() => pendingCodes.delete(id), TTL).unref();
  const fail = () => {
    db.prepare('DELETE FROM phone_logins WHERE id=?').run(id);
    pendingCodes.delete(id);
    return unavailable;
  };
  const acct = accountByPhone(p);
  const channels = (opts.attachTo || opts.purpose) ? ['imessage', 'whatsapp', 'sms'] as const : ['imessage', 'whatsapp'] as const;
  const channel = acct && channels.find(ch => {
    const link = getLink(acct.id, ch);
    return isLive(link) && (ch !== 'whatsapp' || !!link.lastInboundAt && now() - link.lastInboundAt < 24 * 3600_000);
  });
  if (acct && channel) {
    const r = await textCode(acct.id, channel, codeText(code, !!opts.attachTo));
    if (r.sent) { db.prepare('UPDATE phone_logins SET code_sent=1 WHERE id=?').run(id); return { ok: true, id, delivery: 'sent', textNumber: null, line: null }; }
    if (!r.awaiting) return fail();
    const response = await phoneStartResponse(id, 'text-first', r.textNumber, opts.line);
    if (!response) return fail();
    db.prepare('UPDATE phone_logins SET text_number=? WHERE id=?').run(r.textNumber, id);
    return { ok: true, ...response };
  }
  const response = await phoneStartResponse(id, 'text-first', null, opts.line);
  if (!response) return fail();
  watchForConnect(id, p, code, !!opts.attachTo);
  return { ok: true, ...response };
}

/**
 * Text the code to a connected number and say whether it went out. Inkbox won't text a number that (re)connected
 * on the shared line without writing to it; then the code waits for their text (replyWithCode), and the person is
 * told which number to text when Inkbox names it.
 */
async function textCode(userId: string, channel: Channel, text: string): Promise<{ sent: true } | { sent: false; awaiting: boolean; textNumber: string | null }> {
  const result: { outcome: 'sent' | 'queued' | 'failed' | 'dropped'; error?: unknown } = { outcome: 'dropped' };
  await deliver(userId, { text }, { kind: 'system', channel, onOutcome: (outcome, error) => Object.assign(result, { outcome, error }) });
  if (result.outcome === 'sent') return { sent: true };
  const hint = awaitingInbound(result.error);
  if (hint.awaiting) console.log(`[phone-auth] code waits for the phone to text the line first${hint.textNumber ? ` (${hint.textNumber})` : ''}`);
  return { sent: false, ...hint };
}

/**
 * A number that isn't connected yet: the page opens Messages with "connect @handle". Inkbox sends no event for that,
 * so poll its list of connected numbers and text the code as soon as this one shows up. If Inkbox won't allow a first
 * iMessage, the code still goes out when they send anything over iMessage (replyWithCode).
 */
function watchForConnect(id: string, phone: string, code: string, attach: boolean) {
  if (!inkboxConfigured()) return;
  const started = now();
  const tick = async () => {
    const row = db.prepare('SELECT used_at, expires_at, chat_ref, code_sent FROM phone_logins WHERE id=?').get(id) as any;
    if (!row || row.used_at || row.expires_at < now() || row.chat_ref || row.code_sent) return;
    try {
      if (await isConnectedToLine(phone)) {
        const r = await textNewlyConnected(phone, codeText(code, attach));
        if (r.sent) db.prepare('UPDATE phone_logins SET code_sent=1 WHERE id=?').run(id);
        else db.prepare('UPDATE phone_logins SET text_number=? WHERE id=?').run(r.textNumber, id);
        return; // sent, or Inkbox wants them to write first: either way stop polling
      }
    } catch (e) { console.warn('[phone-auth] connect check failed:', (e as Error).message); }
    if (now() - started < TTL) setTimeout(() => void tick(), 4000).unref();
  };
  setTimeout(() => void tick(), 3000).unref();
}

/** Codes are kept in memory only until texted (the database has just the hash). */
const pendingCodes = new Map<string, string>();

const codeText = (code: string, attach: boolean) =>
  `🔑 Your Swarm ${attach ? 'code to connect this number' : 'sign-in code'} is ${code}. It expires in 10 minutes. Didn't ask for it? Ignore this.`;

/**
 * A text from a number with a pending phone login: reply with its code (and remember where they wrote, to connect
 * the number on success). The front desk calls this for numbers with no link yet, and answers every text until the
 * code is used. For a number that is already linked (`linked`), only a code the line couldn't text at start is
 * answered, and once: after that the person's texts reach their Bots as usual.
 */
export async function replyWithCode(s: { phone: string; channel: Channel; transport: Transport; chatRef?: string | null; name?: string | null; line?: string }, reply: (text: string) => Promise<void>, opts: { linked?: boolean } = {}): Promise<boolean> {
  const row = pendingFor(digits(s.phone));
  if (!row) return false;
  if (s.channel === 'sms' && !row.attach_user_id && !row.purpose) return !opts.linked;
  if (opts.linked && row.code_sent) return false;
  const code = pendingCodes.get(row.id);
  if (!code) return !opts.linked; // Do not sign up an unknown phone while an unexpired challenge exists.
  db.prepare('UPDATE phone_logins SET channel=?, transport=?, chat_ref=?, name=?, line_number=? WHERE id=?').run(s.channel, s.transport, s.chatRef ?? null, s.name ?? null, s.line ?? null, row.id);
  await reply(codeText(code, !!row.attach_user_id));
  db.prepare('UPDATE phone_logins SET code_sent=1 WHERE id=?').run(row.id);
  return true;
}

export type VerifyResult =
  | { ok: true; userId: string; created: boolean }
  | { ok: false; status: number; error: string; needInvite?: boolean };

/** Check the code. Signs in / creates the account, or attaches the number to `attachTo`, and connects the number. */
export async function verifyPhoneLogin(id: string, code: string, opts: { inviteCode?: string; attachTo?: string; mergeSession?: string; purpose?: string; bindExisting?: (userId: string) => void } = {}): Promise<VerifyResult> {
  const row = db.prepare('SELECT * FROM phone_logins WHERE id=?').get(String(id ?? '')) as any;
  if (!row || (row.used_at && !row.merged_user_id) || row.expires_at < now()) return { ok: false, status: 410, error: 'This code has expired. Start again to get a new one.' };
  if ((row.attach_user_id ?? undefined) !== opts.attachTo || (row.purpose ?? undefined) !== (opts.mergeSession ?? opts.purpose)) return { ok: false, status: 400, error: 'Start again.' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, status: 429, error: 'Too many wrong codes. Start again to get a new one.' };
  const want = Buffer.from(row.code_hash);
  const got = Buffer.from(hash(row.id, String(code ?? '').replace(/\D/g, '')));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
    db.prepare('UPDATE phone_logins SET attempts=attempts+1 WHERE id=?').run(row.id);
    return { ok: false, status: 400, error: "That code isn't right." };
  }

  if (row.merged_user_id && opts.mergeSession && opts.attachTo === row.merged_user_id) {
    try { requireMergeSession(row.merged_user_id, opts.mergeSession); }
    catch { return { ok: false, status: 401, error: 'Sign in again before merging accounts.' }; }
    return { ok: true, userId: row.merged_user_id, created: false };
  }
  const phone: string = row.phone;
  const existing = accountByPhone(phone);
  const connect = (userId: string) => {
    if (row.chat_ref && row.channel && row.transport) {
      upsertLink(userId, row.channel, row.transport, { status: 'connected', phone, chatRef: row.chat_ref, name: row.name ?? null, error: null, lastInboundAt: now(), line: row.line_number ?? undefined });
    }
  };
  const done = (userId: string, created: boolean): VerifyResult => {
    db.prepare('UPDATE phone_logins SET used_at=? WHERE id=?').run(now(), row.id);
    pendingCodes.delete(row.id);
    return { ok: true, userId, created };
  };

  if (opts.attachTo && opts.mergeSession) {
    if (!existing || existing.id === opts.attachTo) return { ok: false, status: 409, error: 'That number does not have a separate account to merge.' };
    try {
      const target = opts.attachTo;
      const sessionHash = opts.mergeSession;
      requireMergeSession(target, sessionHash);
      const reconnect = await mergeReconnectList(target, existing.id, sessionHash);
      return transactionWithEffects(() => {
        const claim = db.prepare('UPDATE phone_logins SET used_at=?,merged_user_id=? WHERE id=? AND used_at IS NULL AND expires_at>? AND attempts<?')
          .run(now(), target, row.id, now(), MAX_ATTEMPTS);
        if (!claim.changes) throw new AccountMergeError('This verification expired. Start again.');
        mergeVerifiedAccount(target, existing.id, { kind: 'phone', subject: phone, sessionHash }, reconnect);
        return done(target, false);
      });
    } catch (error) {
      if (!(error instanceof AccountMergeError)) throw error;
      return { ok: false, status: 409, error: error.message };
    }
  }

  if (opts.attachTo) {
    if (existing && existing.id !== opts.attachTo) return { ok: false, status: 409, error: EXISTING_ACCOUNT };
    const me = getAccount(opts.attachTo);
    if (!me) return { ok: false, status: 404, error: 'Account not found.' };
    if (me.phone && me.phone !== phone) return { ok: false, status: 409, error: 'This account already has a different phone number.' };
    const target = opts.attachTo;
    db.transaction(() => {
      if (!me.phone) db.prepare('UPDATE users SET phone=? WHERE id=?').run(phone, target);
      connect(target);
      done(target, false);
    }).immediate();
    if (row.chat_ref) void deliver(opts.attachTo, { text: '✅ **Connected.** This number now reaches your Bots. Type a message to talk to your primary Bot, or send /help.' }, { kind: 'system', channel: row.channel });
    return { ok: true, userId: target, created: false };
  }

  if (existing) return db.transaction(() => {
    opts.bindExisting?.(existing.id);
    connect(existing.id);
    return done(existing.id, false);
  }).immediate();
  if (opts.bindExisting) return { ok: false, status: 409, error: 'This number has no Swarm account. Use your existing number or choose to create a separate account.' };

  // A new account: the server's sign-up rules apply, as for sign-up by text. The owner's number always gets in.
  if (!mayCreateAccount(phone)) return { ok: false, status: 403, error: "This Swarm server isn't set up yet." };
  const cfg = signupConfig();
  let invitedBy: string | null = null;
  if (adminPhones().includes(phone)) { /* owner: no invite needed */ }
  else if (cfg.mode === 'closed') return { ok: false, status: 403, error: "Swarm isn't taking new members right now." };
  else if (cfg.mode === 'invite') {
    const inv = opts.inviteCode ? takeInvite(opts.inviteCode) : null;
    if (!inv) return { ok: false, status: 403, needInvite: true, error: opts.inviteCode ? "That invite code isn't valid." : 'Swarm is invite-only. Enter your invite code.' };
    invitedBy = inv.createdBy;
  }
  if (!row.chat_ref) return { ok: false, status: 400, error: 'Text the line first, then try again.' };
  db.prepare('UPDATE phone_logins SET used_at=? WHERE id=?').run(now(), row.id);
  const userId = await startAccount({ phone, channel: row.channel, transport: row.transport, chatRef: row.chat_ref, name: row.name, text: '', line: row.line_number ?? undefined }, invitedBy);
  return done(userId, true);
}
