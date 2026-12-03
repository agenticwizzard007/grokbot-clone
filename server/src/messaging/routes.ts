import { messagingActions } from './actions.js';
import { consumeGoogleChoice, finishGoogleChoice, googlePhoneChoice } from '../auth/google.js';
import { recentMergeResult } from './account-merge.js';
import { rememberTextIdentity } from './text-hint.js';
import { configuredLine, directLine } from './inkbox/lines.js';
import { Hono } from 'hono';
import QRCode from 'qrcode';
import { z } from 'zod';
import { createSession, requireUser, recentlyAuthenticated, sessionHash, sessionFromCookie, type AuthVars } from '../lib/auth.js';
import { readJson } from '../lib/json.js';
import { publicAuthBodyLimit } from '../security/body-limits.js';
import { clientIp } from '../security/client-ip.js';
import { TextSigninLimiter } from './text-signin-limiter.js';
import { canManageServer, clearSetting, saveSetting, SETTINGS, type SettingName } from '../settings.js';
import { env } from '../env.js';
import { deploymentRole, isTenant } from '../deployment.js';
import { messagingRequest } from '../runtime/messaging.js';
import { getBotRow, getBot } from '../store.js';
import { accountByPhone, consumeLoginToken, createLoginLink, getAccount, isPlaceholderEmail } from '../accounts.js';
import { deliver, hasTextLink } from './bridge.js';
import { inboxStats } from './inbox.js';
import { startPhoneLogin, verifyPhoneLogin } from './phone-auth.js';
import * as ib from './inkbox/client.js';
import { speechStatus, TTS_VOICES } from '../lib/speech.js';
import { dedicatedLineInfo, forgetLineInfo, inkboxConfigured, lineInfo, setupLine, tunnelStatus, verifyAdminKey, webhookUrl } from './inkbox/adapter.js';
import {
  approveWaitlist, claimInvite, createInvite, declineWaitlist, inviteInfo, listInvites, listWaitlist, memberInvite, revokeInvite, signupConfig,
} from './signup.js';
import { CHANNEL_NAMES, deleteLink, digits, getPrefs, isChannel, listUserLinks, newLinkCode, setPrefs, updateLink, VOICE_REPLIES, type VoiceReplies } from './store.js';

// ---------- public: join page and sign-in by text ----------

export const messagingPublic = new Hono();
messagingPublic.route('/messaging/action', messagingActions);

const publicPhoneBody = z.object({ phone: z.string().min(1).max(64), google: z.boolean().optional() });
const publicVerifyBody = z.object({
  id: z.string().min(1).max(128),
  code: z.string().min(1).max(32),
  inviteCode: z.string().max(128).optional(),
  google: z.boolean().optional(),
});

async function publicWhatsApp() {
  if (!inkboxConfigured()) return null;
  const onboarding = await ib.getWhatsAppOnboarding(env.inkboxIdentityKey, env.inkboxIdentityId).catch(() => null);
  if (!onboarding?.ready || !onboarding.messageLink) return null;
  return {
    number: onboarding.number,
    messageText: onboarding.messageText,
    messageLink: onboarding.messageLink,
    qr: onboarding.messageQrPngDataUrl ?? await QRCode.toDataURL(onboarding.messageLink, { margin: 1, width: 220 }),
  };
}

async function memberLine(userId: string) {
  if (isTenant) return publicLine();
  const number = inkboxConfigured()
    ? directLine(userId)?.number ?? configuredLine() ?? await dedicatedLineInfo()
    : undefined;
  if (!number) return publicLine();
  return { number, direct: true, connectCommand: 'hi', smsLink: smsLink(number, 'hi'), whatsapp: await publicWhatsApp() };
}

const smsLink = (number: string, text: string) => `sms:${number}?&body=${encodeURIComponent(text)}`;

async function publicLine() {
  if (isTenant) return messagingRequest('status').then(r=>r.line).catch(()=>null);
  const number = configuredLine() ?? await dedicatedLineInfo();
  if (number && inkboxConfigured()) return { number, direct: true, connectCommand: 'hi', smsLink: smsLink(number, 'hi'), whatsapp: await publicWhatsApp() };
  const line = await lineInfo().catch(() => null);
  if (!line) return null;
  return { number: line.number, connectCommand: line.connectCommand, smsLink: line.smsLink, whatsapp: await publicWhatsApp() };
}

messagingPublic.get('/join/:code', async (c) => {
  const info = inviteInfo(c.req.param('code'));
  const line = info.valid ? await publicLine() : null;
  return c.json({
    valid: info.valid && !!line,
    inviter: info.inviter,
    line: line && { ...line, qr: await QRCode.toDataURL(line.smsLink, { margin: 1, width: 220 }) },
    reason: !info.valid ? 'This invite has expired or has been used up.' : !line ? "Texting isn't set up on this server yet." : null,
  });
});

messagingPublic.post('/join/:code/claim', publicAuthBodyLimit, async (c) => {
  const body = await readJson(c, publicPhoneBody);
  if (!body.ok) return body.response;
  const r = claimInvite(c.req.param('code'), body.data.phone, clientIp(c));
  if (!r.ok) return c.json({ error: r.error }, r.status as 400);
  return c.json({ ok: true });
});

const signinLimiter = new TextSigninLimiter();
/** Text a one-time sign-in link to a number. The same answer whether or not the number has an account. */
messagingPublic.post('/auth/text/request', publicAuthBodyLimit, async (c) => {
  const body = await readJson(c, publicPhoneBody);
  if (!body.ok) return body.response;
  const p = digits(body.data.phone);
  if (p.length < 8 || p.length > 15) return c.json({ error: 'Enter your full number with country code.' }, 400);
  if (!signinLimiter.allow(clientIp(c), p)) return c.json({ error: 'Too many tries. Wait a few minutes.' }, 429);
  const acct = accountByPhone(p);
  if (acct && hasTextLink(acct.id)) {
    await deliver(acct.id, { text: `🔑 Sign in to Swarm (works once, for 10 minutes):\n${createLoginLink(acct.id)}\n\nDidn't ask for this? Ignore it.` }, { kind: 'system' });
  }
  return c.json({ ok: true });
});

/**
 * Continue with your phone number: start → a code reaches the phone (texted, or in reply to their first text);
 * verify → signed in, account created if new, number connected.
 */
messagingPublic.post('/auth/phone/start', publicAuthBodyLimit, async (c) => {
  const body = await readJson(c, publicPhoneBody);
  if (!body.ok) return body.response;
  const choice = body.data.google ? googlePhoneChoice(c) : undefined;
  if (body.data.google && !choice) return c.json({ error: 'Google authorization expired. Start again.' }, 410);
  const r = await startPhoneLogin(body.data.phone, { ip: clientIp(c), purpose: choice?.id, line: publicLine });
  if (!r.ok) return c.json({ error: r.error }, r.status as 400);
  const { ok, ...response } = r;
  return c.json(response);
});

messagingPublic.post('/auth/phone/verify', publicAuthBodyLimit, async (c) => {
  const body = await readJson(c, publicVerifyBody);
  if (!body.ok) return body.response;
  const { id, code, inviteCode } = body.data;
  const choice = body.data.google ? googlePhoneChoice(c) : undefined;
  if (body.data.google && !choice) return c.json({ error: 'Google authorization expired. Start again.' }, 410);
  const r = await verifyPhoneLogin(id, code, {
    inviteCode, purpose: choice?.id,
    bindExisting: choice ? userId => { consumeGoogleChoice(choice, userId); } : undefined,
  }).catch(error => {
    if (!(error instanceof Error) || !['google_expired', 'google_already_linked', 'google_session', 'google_link_required'].includes(error.message)) throw error;
    return { ok: false as const, status: 409, needInvite: false, error: 'Could not connect Google to this account. Begin again or connect Google from Settings.' };
  });
  if (!r.ok) return c.json({ error: r.error, needInvite: r.needInvite ?? false }, r.status as 400);
  createSession(c, r.userId);
  await rememberTextIdentity(c, r.userId);
  return c.json({ ok: true, created: r.created, ...(choice ? { redirect: finishGoogleChoice(c, choice, r.userId) ?? '/' } : {}) });
});

messagingPublic.get('/auth/text', async (c) => {
  const userId = consumeLoginToken(c.req.query('t') ?? '');
  if (!userId) return c.redirect(`${env.appUrl}/?login=expired`);
  createSession(c, userId);
  await rememberTextIdentity(c, userId);
  return c.redirect(`${env.appUrl}/`);
});

// ---------- signed-in: Settings → Messaging ----------

export const messagingApi = new Hono<AuthVars>();
messagingApi.use('/*', requireUser);

async function status(userId: string, owner: boolean) {
  const prefs = getPrefs(userId);
  const active = prefs.activeBotId ? getBot(prefs.activeBotId) : null;
  const acct = getAccount(userId);
  const platform = isTenant ? await messagingRequest('status').catch(()=>null) : null;
  const line = isTenant ? platform?.line ?? null : await memberLine(userId);
  const cfg = signupConfig();
  const merge = recentMergeResult(userId);
  const whatsapp = owner && env.inkboxAdminKey && env.inkboxHandle ? await ib.getWhatsAppStatus(env.inkboxAdminKey, env.inkboxHandle).catch(() => null) : null;
  return {
    account: { phone: acct?.phone ?? null, email: acct && !isPlaceholderEmail(acct.email) ? acct.email : null, signupSource: acct?.signupSource ?? 'web' },
    links: listUserLinks(userId).map((l) => ({ channel: l.channel, channelName: CHANNEL_NAMES[l.channel], status: l.status, phone: l.phone, lastInboundAt: l.lastInboundAt, error: l.error })),
    prefs: { forward: prefs.forward, activeBot: active ? { id: active.id, name: active.name } : null, voiceReplies: prefs.voiceReplies, ttsVoice: prefs.ttsVoice },
    speech: { ...speechStatus(), voices: TTS_VOICES },
    line,
    mergeAvailable: deploymentRole === 'standalone',
    reconnectAfterMerge: merge.reconnect,
    mergeNotices: merge.notices,
    invites: { allowance: isTenant ? platform?.memberInvites ?? 0 : cfg.memberInvites },
    ...(owner ? {
      owner: {
        inkbox: {
          adminKeySet: !!env.inkboxAdminKey, configured: inkboxConfigured(), handle: env.inkboxHandle, identityId: env.inkboxIdentityId || null,
          sms: !!env.inkboxPhoneNumberId, whatsapp, webhookUrl: webhookUrl(), tunnel: tunnelStatus(), inbox: inboxStats(),
        },
        signup: cfg,
      },
    } : {}),
  };
}

messagingApi.get('/', async (c) => c.json(await status(c.get('user').id, canManageServer(c.get('user')))));

messagingApi.patch('/prefs', async (c) => {
  const userId = c.get('user').id;
  const p = await c.req.json<{ forward?: string; activeBotId?: string | null; voiceReplies?: string; ttsVoice?: string | null }>();
  if (p.forward !== undefined && p.forward !== 'all' && p.forward !== 'engaged') return c.json({ error: 'bad forward mode' }, 400);
  if (p.voiceReplies !== undefined && !VOICE_REPLIES.includes(p.voiceReplies as VoiceReplies)) return c.json({ error: 'voiceReplies is voice-in, always or off' }, 400);
  if (p.ttsVoice !== undefined && p.ttsVoice !== null && p.ttsVoice !== '' && !TTS_VOICES.includes(p.ttsVoice)) return c.json({ error: `voice is one of ${TTS_VOICES.join(', ')}` }, 400);
  if (p.activeBotId) {
    const b = getBotRow(p.activeBotId);
    if (!b || b.user_id !== userId || b.hidden) return c.json({ error: 'not found' }, 404);
  }
  setPrefs(userId, {
    ...(p.forward ? { forward: p.forward as 'all' | 'engaged' } : {}),
    ...(p.activeBotId !== undefined ? { activeBotId: p.activeBotId } : {}),
    ...(p.voiceReplies ? { voiceReplies: p.voiceReplies as VoiceReplies } : {}),
    ...(p.ttsVoice !== undefined ? { ttsVoice: p.ttsVoice || null } : {}),
  });
  return c.json(await status(userId, canManageServer(c.get('user'))));
});

/** A one-time code to connect this account from a phone: text the connect command, then "LINK <code>". */
messagingApi.post('/code', async (c) => {
  const line = await memberLine(c.get('user').id);
  if (!line) return c.json({ error: "Texting isn't set up on this server yet." }, 400);
  const { code, expiresAt } = newLinkCode(c.get('user').id);
  const text = `LINK ${code}`;
  const direct = 'direct' in line && line.direct;
  const link = direct ? smsLink(line.number, text) : line.smsLink;
  const whatsapp = line.whatsapp?.number ? { ...line.whatsapp, messageLink: `https://wa.me/${digits(line.whatsapp.number)}?text=${encodeURIComponent(text)}` } : null;
  return c.json({ code, expiresAt, ...line, smsLink: link, whatsapp, qr: await QRCode.toDataURL(link, { margin: 1, width: 200 }) });
});

/** Connect your phone (signed in): the same code flow, attaching the number to this account. */
messagingApi.post('/phone/start', async (c) => {
  const b = await c.req.json<{ phone?: string; merge?: boolean }>().catch(() => ({} as { phone?: string; merge?: boolean }));
  if (b.merge && (deploymentRole !== 'standalone' || !recentlyAuthenticated(c))) return c.json({ error: 'Sign in again before merging accounts.' }, 401);
  const userId = c.get('user').id;
  const mergeSession = b.merge ? sessionHash(sessionFromCookie(c.req.header('cookie'))!) : undefined;
  const r = await startPhoneLogin(String(b.phone ?? ''), { ip: clientIp(c), attachTo: userId, mergeSession, line: () => memberLine(userId) });
  if (!r.ok) return c.json({ error: r.error }, r.status as 400);
  const { ok, ...response } = r;
  return c.json(response);
});

messagingApi.post('/phone/verify', async (c) => {
  const b = await c.req.json<{ id?: string; code?: string; merge?: boolean }>().catch((): { id?: string; code?: string; merge?: boolean } => ({}));
  if (b.merge && (deploymentRole !== 'standalone' || !recentlyAuthenticated(c))) return c.json({ error: 'Sign in again before merging accounts.' }, 401);
  const mergeSession = b.merge ? sessionHash(sessionFromCookie(c.req.header('cookie'))!) : undefined;
  const r = await verifyPhoneLogin(String(b.id ?? ''), String(b.code ?? ''), { attachTo: c.get('user').id, mergeSession });
  if (!r.ok) return c.json({ error: r.error }, r.status as 400);
  await rememberTextIdentity(c, r.userId);
  return c.json(await status(c.get('user').id, canManageServer(c.get('user'))));
});

messagingApi.delete('/links/:channel', async (c) => {
  const ch = c.req.param('channel');
  if (!isChannel(ch)) return c.json({ error: 'unknown channel' }, 404);
  if (isTenant) {
    await messagingRequest('disconnect', { channel: ch });
    deleteLink(c.get('user').id, ch);
  } else updateLink(c.get('user').id, ch, { status: 'logged_out', chatRef: null, lastPrompted: null });
  return c.json(await status(c.get('user').id, canManageServer(c.get('user'))));
});

messagingApi.post('/test', async (c) => {
  const userId = c.get('user').id;
  if (!hasTextLink(userId)) return c.json({ error: 'No phone is connected yet.' }, 400);
  await deliver(userId, { text: '👋 Test from Swarm: texting works. Send /help to see what you can do here.' }, { kind: 'system' });
  return c.json({ ok: true });
});

// Older clients must not report that saving an unverified address enables sign-in.
messagingApi.put('/email', (c) => c.json({
  error: 'Saving an email does not connect Google sign-in. Reload, then choose Connect Google in Settings > Messaging while signed in to this account.',
  code: 'google_link_required',
}, 410));

/** Your own invite link (members). */
messagingApi.post('/my-invite', (c) => {
  const r = memberInvite(c.get('user').id);
  return 'error' in r ? c.json({ error: r.error }, 400) : c.json(r);
});

// ---------- owner: the line, sign-up, invites, waitlist ----------

const ownerOnly = (c: any) => (canManageServer(c.get('user')) ? null : c.json({ error: 'Only the owner of this server can change this.' }, 403));

messagingApi.put('/inkbox', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const { adminKey } = await c.req.json<{ adminKey?: string }>().catch(() => ({} as any));
  const key = String(adminKey ?? '').trim();
  if (!key || key.length > 400 || /\s/.test(key)) return c.json({ error: "That doesn't look like an Inkbox key." }, 400);
  const r = await verifyAdminKey(key);
  if (!r.ok) return c.json({ error: r.error }, 400);
  saveSetting('inkbox_admin_key', key, c.get('user').id);
  forgetLineInfo();
  return c.json(await status(c.get('user').id, true));
});

messagingApi.post('/inkbox/setup', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const b = await c.req.json<{ handle?: string; withPhone?: boolean; rotateSigningKey?: boolean }>().catch(() => ({} as any));
  const setup = await setupLine(c.get('user').id, b);
  forgetLineInfo();
  return c.json({ setup, ...(await status(c.get('user').id, true)) }, setup.step === 'done' ? 200 : 400);
});

messagingApi.delete('/inkbox', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  for (const k of Object.keys(SETTINGS).filter((k) => k.startsWith('inkbox_')) as SettingName[]) clearSetting(k);
  forgetLineInfo();
  return c.json(await status(c.get('user').id, true));
});

messagingApi.get('/inkbox/whatsapp', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  if (!inkboxConfigured()) return c.json({ error: 'Set up the line first.' }, 400);
  const status = await ib.getWhatsAppStatus(env.inkboxAdminKey, env.inkboxHandle).catch(() => null);
  const onboarding = await ib.getWhatsAppOnboarding(env.inkboxIdentityKey, env.inkboxIdentityId).catch((e) => {
    if (status?.enabled === false || !status) return null;
    throw e;
  });
  const qr = onboarding?.messageLink && !onboarding.messageQrPngDataUrl ? await QRCode.toDataURL(onboarding.messageLink, { margin: 1, width: 220 }) : null;
  return c.json({ status, onboarding: onboarding ? { ...onboarding, messageQrPngDataUrl: onboarding.messageQrPngDataUrl ?? qr } : null });
});

// ---------- owner: the line's contact card (name, description, photo) ----------

messagingApi.get('/inkbox/profile', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  if (!inkboxConfigured()) return c.json({ error: 'Set up the line first.' }, 400);
  try { return c.json(await ib.getProfile(env.inkboxAdminKey, env.inkboxHandle)); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 502); }
});

messagingApi.put('/inkbox/profile', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  if (!inkboxConfigured()) return c.json({ error: 'Set up the line first.' }, 400);
  const b = await c.req.json<{ displayName?: string; description?: string }>().catch(() => ({} as any));
  const name = b.displayName === undefined ? undefined : String(b.displayName).trim().slice(0, 60);
  if (name !== undefined && !name) return c.json({ error: 'Enter a name.' }, 400);
  const description = b.description === undefined ? undefined : String(b.description).trim().slice(0, 300) || null;
  try {
    await ib.updateProfile(env.inkboxAdminKey, env.inkboxHandle, { displayName: name, description });
    return c.json(await ib.getProfile(env.inkboxAdminKey, env.inkboxHandle));
  } catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 502); }
});

/** The photo, for the settings page preview (proxied: the admin key never reaches the browser). */
messagingApi.get('/inkbox/avatar', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const img = inkboxConfigured() ? await ib.getAvatar(env.inkboxAdminKey, env.inkboxHandle).catch(() => null) : null;
  return img ? c.body(img, 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }) : c.body(null, 404);
});

messagingApi.put('/inkbox/avatar', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  if (!inkboxConfigured()) return c.json({ error: 'Set up the line first.' }, 400);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || typeof file === 'string') return c.json({ error: 'Choose an image.' }, 400);
  if (file.size > 10 * 1024 * 1024) return c.json({ error: 'The image is larger than 10 MB.' }, 413);
  try {
    await ib.uploadAvatar(env.inkboxAdminKey, env.inkboxHandle, { data: Buffer.from(await file.arrayBuffer()), filename: file.name || 'avatar.png', contentType: file.type || 'application/octet-stream' });
    return c.json(await ib.getProfile(env.inkboxAdminKey, env.inkboxHandle));
  } catch (e: any) { return c.json({ error: String(e?.message ?? e) }, e?.status === 415 || e?.status === 413 ? e.status : 502); }
});

messagingApi.delete('/inkbox/avatar', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  if (!inkboxConfigured()) return c.json({ error: 'Set up the line first.' }, 400);
  try { await ib.deleteAvatar(env.inkboxAdminKey, env.inkboxHandle); return c.json(await ib.getProfile(env.inkboxAdminKey, env.inkboxHandle)); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 502); }
});

messagingApi.put('/signup', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const b = await c.req.json<{ mode?: string; signupsPerDay?: number; dailyTurns?: number; memberInvites?: number }>().catch(() => ({} as any));
  const user = c.get('user').id;
  if (b.mode !== undefined) {
    if (!['invite', 'open', 'closed'].includes(b.mode)) return c.json({ error: 'Mode is invite, open or closed.' }, 400);
    saveSetting('messaging_signup_mode', b.mode, user);
  }
  const num = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
  if (b.signupsPerDay !== undefined) { if (!num(b.signupsPerDay, 100_000)) return c.json({ error: 'bad signupsPerDay' }, 400); saveSetting('messaging_signups_per_day', String(b.signupsPerDay), user); }
  if (b.dailyTurns !== undefined) { if (!num(b.dailyTurns, 100_000)) return c.json({ error: 'bad dailyTurns' }, 400); saveSetting('messaging_daily_messages', String(b.dailyTurns), user); }
  if (b.memberInvites !== undefined) { if (!num(b.memberInvites, 1000)) return c.json({ error: 'bad memberInvites' }, 400); saveSetting('messaging_member_invites', String(b.memberInvites), user); }
  return c.json(await status(user, true));
});

messagingApi.get('/invites', (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  return c.json({ invites: listInvites().map((i) => ({ ...i, createdByName: i.createdBy ? getAccount(i.createdBy)?.name ?? null : null })) });
});

messagingApi.post('/invites', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const b = await c.req.json<{ maxUses?: number; expiresInDays?: number | null; note?: string }>().catch(() => ({} as any));
  const inv = createInvite(c.get('user').id, { maxUses: b.maxUses, expiresInDays: b.expiresInDays, note: b.note });
  return c.json({ invite: { ...inv, qr: await QRCode.toDataURL(inv.url, { margin: 1, width: 200 }) } });
});

messagingApi.delete('/invites/:code', (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  return revokeInvite(c.req.param('code')) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

messagingApi.get('/waitlist', (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  return c.json({ waitlist: listWaitlist() });
});

messagingApi.post('/waitlist/:phone/approve', async (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  const r = await approveWaitlist(c.req.param('phone'), c.get('user').id);
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, 404);
});

messagingApi.post('/waitlist/:phone/decline', (c) => {
  const deny = ownerOnly(c); if (deny) return deny;
  return declineWaitlist(c.req.param('phone')) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});
