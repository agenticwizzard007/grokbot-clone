import { assertLegacyWorkOpen, legacyPhoneOwner, withLegacyWork } from '../../security/legacy-work.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { env } from '../../env.js';
import { saveSetting } from '../../settings.js';
import { handleInbound, type ChannelAdapter, type Inbound } from '../bridge.js';
import { chunk, toPlainText } from '../format.js';
import { accept, registerInboxHandler } from '../inbox.js';
import { replyWithCode } from '../phone-auth.js';
import { frontDesk, type Sender } from '../signup.js';
import { digits, getLink, hostLinkByPhone, updateLink, type Channel, type Link } from '../store.js';
import { accountByPhone } from '../../accounts.js';
import { TextSigninLimiter } from '../text-signin-limiter.js';
import { directLine, lineProviderId, isPoolLine } from './lines.js';
import { now } from '../../db.js';
import * as ib from './client.js';
import { awaitingInbound } from './client.js';
import { startTunnel, tunnelEnabled, tunnelStatus, tunnelWebhookUrl } from './tunnel.js';

/**
 * Inkbox adapter: the server's iMessage/SMS/WhatsApp line. One Inkbox identity (the "front desk") serves every user; people
 * reach it by texting the shared router number "connect @<handle>" (the join page pre-fills this), and are told apart
 * by phone number. iMessage falls back to SMS for people without iMessage. With a local number on the identity,
 * plain SMS to that number works too. Dedicated WhatsApp uses the same Inkbox identity and webhook.
 */

export const IMESSAGE_MAX = 1500;
export const SMS_MAX = 1200;
export const WHATSAPP_MAX = 4000;

export const inkboxConfigured = () => !!(env.inkboxIdentityKey && env.inkboxSigningKey && env.inkboxIdentityId);
const whatsappOpen = (link: Link) => !!link.lastInboundAt && now() - link.lastInboundAt < 24 * 3600_000;
const beforeSend = (link: Link) => () => {
  assertLegacyWorkOpen(link.userId);
  const current = getLink(link.userId, link.channel);
  if (!current || current.status !== 'connected' || current.phone !== link.phone || current.chatRef !== link.chatRef || current.line !== link.line) {
    throw new ib.InkboxError(409, 'link_changed', 'The messaging destination changed.');
  }
};
const sentAsCarrierSms = (sent: Awaited<ReturnType<typeof ib.sendIMessage>>) => sent.wasDowngraded === true || String(sent.service ?? '').toLowerCase() === 'sms';

export const inkboxAdapter: ChannelAdapter = {
  transport: 'inkbox',
  supportsPinnedDelivery: true,
  ready: (link) => inkboxConfigured() && link.status === 'connected' && (!!link.chatRef || !!link.phone) && (link.channel !== 'whatsapp' || whatsappOpen(link)),
  format: (md) => toPlainText(md),
  maxChars: (link) => link.channel === 'whatsapp' ? WHATSAPP_MAX : link.channel === 'sms' ? SMS_MAX : IMESSAGE_MAX,
  async send(link: Link, msg) {
    assertLegacyWorkOpen(link.userId);
    const key = env.inkboxIdentityKey;
    if (link.channel === 'whatsapp') {
      if (!whatsappOpen(link)) throw new Error('Ask the user to text the WhatsApp line first.');
      return (await ib.sendWhatsApp(key, { conversationId: link.chatRef ?? undefined, to: link.chatRef ? undefined : `+${link.phone}`, text: msg.text, replyToMessageId: msg.quote, account: link.userId, dispatch: msg.dispatch, beforeSend: beforeSend(link) })).id;
    }
    const numberId = lineProviderId(link.line) ?? env.inkboxPhoneNumberId;
    if (link.channel === 'sms' && numberId) {
      return (await ib.sendSms(key, numberId, { conversationId: link.chatRef ?? undefined, to: link.chatRef ? undefined : `+${link.phone}`, text: msg.text, account: link.userId, dispatch: msg.dispatch, beforeSend: beforeSend(link) })).id;
    }
    const sent = await ib.sendIMessage(key, { conversationId: link.chatRef ?? undefined, to: link.chatRef ? undefined : `+${link.phone}`, text: msg.text, replyToMessageId: msg.quote, account: link.userId, dispatch: msg.dispatch, beforeSend: beforeSend(link) });
    if (link.channel === 'imessage' && sentAsCarrierSms(sent)) throw new Error('Inkbox downgraded this iMessage to carrier SMS.');
    return sent.id;
  },
  // Voice notes: iMessage only (SMS gets the text). Arrives as an audio attachment that plays in the thread.
  canSendAudio: (link) => link.channel === 'imessage' && (!!link.chatRef || !!link.phone),
  canSendAttachment: (link) => link.channel === 'imessage' && (!!link.chatRef || !!link.phone),
  async sendAttachment(link, file) {
    assertLegacyWorkOpen(link.userId);
    const key = env.inkboxIdentityKey;
    const url = await ib.uploadMedia(key, { data: file.data, filename: file.filename, contentType: file.mime });
    assertLegacyWorkOpen(link.userId);
    const sent = await ib.sendIMessage(key, { conversationId: link.chatRef ?? undefined, to: link.chatRef ? undefined : `+${link.phone}`, mediaUrls: [url], account: link.userId, beforeSend: beforeSend(link) });
    if (sentAsCarrierSms(sent)) throw new Error('Inkbox downgraded this iMessage to carrier SMS.');
    return sent.id;
  },
  async sendAudio(link: Link, audio) {
    assertLegacyWorkOpen(link.userId);
    const key = env.inkboxIdentityKey;
    const url = await ib.uploadMedia(key, { data: audio.data, filename: audio.filename, contentType: audio.mime });
    assertLegacyWorkOpen(link.userId);
    const sent = await ib.sendIMessage(key, { conversationId: link.chatRef ?? undefined, to: link.chatRef ? undefined : `+${link.phone}`, mediaUrls: [url], account: link.userId, beforeSend: beforeSend(link) });
    if (sentAsCarrierSms(sent)) throw new Error('Inkbox downgraded this iMessage to carrier SMS.');
    return sent.id;
  },
  async typing(link, inb) {
    assertLegacyWorkOpen(link.userId);
    const conv = inb.chatRef ?? link.chatRef;
    if (link.channel !== 'imessage' || !conv) return;
    await ib.markRead(env.inkboxIdentityKey, conv).catch(() => {});
    assertLegacyWorkOpen(link.userId);
    await ib.typing(env.inkboxIdentityKey, conv);
  },
};

// ---------- inbound ----------

export { parseEvent } from './events.js';
import { parseEvent, type Parsed } from './events.js';

async function acknowledgeIncoming(e: Parsed) {
  const check = () => assertLegacyWorkOpen(legacyPhoneOwner(e.phone));
  check();
  if (e.reaction) return;
  if (e.channel === 'imessage' && e.conversationId) {
    await ib.markRead(env.inkboxIdentityKey, e.conversationId).catch(() => {});
    check();
    await ib.typing(env.inkboxIdentityKey, e.conversationId).catch(() => {});
  }
  if (e.channel === 'whatsapp' && e.conversationId) await ib.markWhatsAppRead(env.inkboxIdentityKey, e.conversationId, e.messageId).catch(() => {});
  const react = e.channel === 'whatsapp' ? ib.sendWhatsAppReaction : e.channel === 'imessage' ? ib.sendIMessageReaction : null;
  if (react) {
    check();
    await react(env.inkboxIdentityKey, e.messageId, 'eyes').catch((err) => {
      console.warn(`[inkbox] could not react to inbound ${e.channel} message:`, err?.code ?? '', err?.message ?? err);
    });
  }
}

const inboundLimit = new TextSigninLimiter(now, 20_000, {
  windowMs: 60_000,
  sourceLimit: Math.max(1, Number(process.env.INKBOX_INBOUND_PHONE_LIMIT) || 60),
  recipientLimit: Math.max(1, Number(process.env.INKBOX_INBOUND_ACCOUNT_LIMIT) || 90),
});

/** Handle one saved event (called from the durable inbox). */
async function onEvent(p: any, attempts: number) {
  const e = parseEvent(p);
  if (!e) return;
  const link = hostLinkByPhone('inkbox', e.channel, e.phone);
  const owner = link?.userId ?? accountByPhone(e.phone)?.id;
  if (!attempts && !inboundLimit.allow(e.phone, owner ?? `phone:${e.phone}`)) return;
  await acknowledgeIncoming(e);
  assertLegacyWorkOpen(legacyPhoneOwner(e.phone));
  let userId = link?.userId ?? null;
  const sender: Sender = { phone: e.phone, channel: e.channel, transport: 'inkbox', chatRef: e.conversationId ?? null, name: e.name ?? null, text: e.text, line: e.line };
  if (!userId || (!e.reaction && /^link\s+[a-z0-9]{6,12}\s*$/i.test(e.text.trim()))) {
    if (e.reaction) return;
    const r = await frontDesk(sender, (text) => rawReply(e, text));
    if (!r?.continueWith) return;
    userId = r.userId;
  } else if (!e.reaction && (await replyWithCode(sender, (text) => rawReply(e, text), { linked: true }))) {
    // Someone is signing in with this (already connected) number in a browser and the line couldn't text first:
    // this text proves they hold the phone, so the code goes back to it. Keep the thread current for later sends.
    updateLink(userId, e.channel, { lastInboundAt: now(), ...(e.conversationId ? { chatRef: e.conversationId } : {}) });
    return;
  }
  if (link?.status === 'logged_out') return;
  const pinnedLine = e.channel === 'whatsapp' ? e.line : directLine(userId, e.line, e.channel)?.number ?? e.line;
  if (link && pinnedLine && !link.line) updateLink(userId, e.channel, { line: pinnedLine });
  const wrongLine = !!pinnedLine && isPoolLine(e.line) && pinnedLine !== e.line;
  const audio = e.media.find((m) => m.mime.startsWith('audio/'));
  const image = e.media.find((m) => m.mime.startsWith('image/'));
  const inb: Inbound = {
    userId, channel: e.channel, waId: e.messageId, chatRef: wrongLine ? undefined : e.conversationId, text: e.text, quotedId: wrongLine ? undefined : e.replyTo,
    reaction: e.reaction,
    audio: audio ? () => ib.download(audio.url).then((d) => ({ ...d, mime: audio.mime || d.mime })) : undefined,
    image: image ? () => ib.download(image.url, 5 * 1024 * 1024).then((d) => ({ ...d, mime: image.mime || d.mime })) : undefined,
  };
  await handleInbound(inb);
}

/** Reply to someone without an account (no link exists yet). They just wrote, so the conversation is open. */
async function rawReply(e: Parsed, text: string) {
  const max = e.channel === 'whatsapp' ? WHATSAPP_MAX : e.channel === 'sms' ? SMS_MAX : IMESSAGE_MAX;
  const phoneOwner = legacyPhoneOwner(e.phone);
  const numberId = lineProviderId(e.line) ?? env.inkboxPhoneNumberId;
  for (const [index, part] of chunk(toPlainText(text), max).entries()) {
    const control = { account: phoneOwner ?? `phone:${e.phone}`, dispatch: `inbound-${e.channel}-${e.messageId}-${index}`,
      beforeSend: () => assertLegacyWorkOpen(legacyPhoneOwner(e.phone)) };
    assertLegacyWorkOpen(legacyPhoneOwner(e.phone));
    if (e.channel === 'whatsapp') await ib.sendWhatsApp(env.inkboxIdentityKey, { conversationId: e.conversationId, to: e.conversationId ? undefined : `+${e.phone}`, text: part, ...control });
    else if (e.channel === 'sms' && numberId) await ib.sendSms(env.inkboxIdentityKey, numberId, { conversationId: e.conversationId, to: e.conversationId ? undefined : `+${e.phone}`, text: part, ...control });
    else await ib.sendIMessage(env.inkboxIdentityKey, { conversationId: e.conversationId, to: e.conversationId ? undefined : `+${e.phone}`, text: part, ...control });
  }
}

registerInboxHandler('inkbox', onEvent);

/** Public webhook: POST /api/messaging/inkbox/webhook. Verified, saved, acknowledged; handled in the background. */
export const inkboxWebhook = new Hono();
inkboxWebhook.post('/', bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
  if (!inkboxConfigured()) return c.text('not configured', 503);
  const raw = await c.req.text();
  const ok = ib.verifySignature(raw, { requestId: c.req.header('x-inkbox-request-id'), timestamp: c.req.header('x-inkbox-timestamp'), signature: c.req.header('x-inkbox-signature') }, env.inkboxSigningKey);
  if (!ok) return c.text('bad signature', 401);
  let body: any;
  try { body = JSON.parse(raw); } catch { return c.text('bad json', 400); }
  const type = String(body?.event_type ?? '');
  if (!/^(imessage\.received|imessage\.reaction_received|text\.received|whatsapp\.received|whatsapp\.reaction_received)$/.test(type)) return c.body(null, 204);
  const event = parseEvent(body);
  if (!event) return c.body(null, 204);
  accept('inkbox', `${event.channel}:${event.reaction ? 'reaction' : 'message'}:${event.messageId}`, body);
  return c.json({ received: true });
});

// ---------- owner setup ----------

export const webhookUrl = () => tunnelWebhookUrl() ?? `${env.serverUrl.replace(/\/$/, '')}/api/messaging/inkbox/webhook`;
export { tunnelStatus };

/** Open the line's tunnel (when enabled and the line is set up). Returns the webhook URL Inkbox should post to. */
export async function ensureTunnel(): Promise<string | null> {
  if (!tunnelEnabled() || !env.inkboxIdentityKey || !env.inkboxIdentityId) return null;
  await startTunnel(inkboxWebhook);
  return tunnelWebhookUrl();
}

/** Check an admin key against Inkbox (reads the router number). */
export async function verifyAdminKey(key: string) {
  try { return { ok: true as const, router: await ib.routerInfo(key) }; }
  catch (e: any) { return { ok: false as const, error: e?.status === 401 || e?.status === 403 ? 'Inkbox rejected this key.' : `Couldn't reach Inkbox: ${e?.message ?? e}` }; }
}

export interface SetupState { step: 'identity' | 'key' | 'signing' | 'webhook' | 'done'; handle: string; identityId: string | null; error?: string }

/**
 * Set up the line, resumably: each step is saved before the next, so a failure picks up where it stopped.
 * An existing signing key we don't hold is never replaced silently (that would break other receivers).
 */
export async function setupLine(userId: string, opts: { handle?: string; withPhone?: boolean; rotateSigningKey?: boolean } = {}): Promise<SetupState> {
  const admin = env.inkboxAdminKey;
  if (!admin) throw new Error('Add your Inkbox admin key first.');
  const wanted = (opts.handle || env.inkboxHandle).toLowerCase().replace(/^@/, '').replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'swarm';
  let handle = env.inkboxIdentityId ? env.inkboxHandle : wanted;
  let identityId = env.inkboxIdentityId || null;
  const state = (step: SetupState['step'], error?: string): SetupState => ({ step, handle, identityId, error });
  try {
    if (!identityId) {
      const ident = await ib.createIdentity(admin, wanted, 'Swarm', !!opts.withPhone);
      handle = ident.handle;
      identityId = ident.id;
      saveSetting('inkbox_handle', handle, userId);
      saveSetting('inkbox_identity_id', identityId, userId);
      if (ident.phoneNumberId) saveSetting('inkbox_phone_number_id', ident.phoneNumberId, userId);
    }
    if (!env.inkboxIdentityKey) saveSetting('inkbox_identity_key', await ib.mintIdentityKey(admin, identityId, `swarm-server-${handle}`), userId);
    if (!env.inkboxSigningKey || opts.rotateSigningKey) {
      if (!opts.rotateSigningKey && (await ib.signingKeyConfigured(admin, handle))) {
        return state('signing', 'This line already has a webhook signing key that this server doesn\'t have. Paste it into INKBOX_SIGNING_KEY, or choose "Replace signing key" (other receivers of this line will stop accepting its webhooks).');
      }
      saveSetting('inkbox_signing_key', await ib.createSigningKey(admin, handle), userId);
    }
    // The line's own tunnel (https://<handle>.inkboxwire.com) unless it's turned off for a public SERVER_URL.
    const tunneled = await ensureTunnel();
    if (!tunneled && /^http:\/\/(localhost|127\.)/.test(env.serverUrl)) return state('webhook', 'Inkbox can\'t reach localhost. Set SERVER_URL to this server\'s public HTTPS address, or turn the Inkbox tunnel back on (unset INKBOX_TUNNEL), then run setup again.');
    saveSetting('inkbox_subscription_id', await ib.subscribeWebhook(admin, identityId, tunneled ?? webhookUrl()), userId);
    return state('done');
  } catch (e: any) {
    const step: SetupState['step'] = !identityId ? 'identity' : !env.inkboxIdentityKey ? 'key' : !env.inkboxSigningKey ? 'signing' : 'webhook';
    return state(step, String(e?.message ?? e));
  }
}

/**
 * Is this number connected to the line yet? (Inkbox sends no event when someone texts "connect @handle".)
 * Used while someone waits for a sign-in code, so the code can go out as soon as they connect.
 */
export async function isConnectedToLine(phone: string): Promise<boolean> {
  if (!env.inkboxAdminKey || !env.inkboxIdentityId) return false;
  const list = await ib.listAssignments(env.inkboxAdminKey, env.inkboxIdentityId);
  return list.some((a) => digits(a.remoteNumber) === digits(phone) && a.status === 'active');
}

export { awaitingInbound } from './client.js';

export type FirstText = { sent: true } | { sent: false; textNumber: string | null };

/** Text a number that just connected (no conversation id yet). Not sent when Inkbox wants them to write first. */
export async function textNewlyConnected(phone: string, text: string): Promise<FirstText> {
  return withLegacyWork(legacyPhoneOwner(phone), () => textNewlyConnectedOpen(phone, text));
}
async function textNewlyConnectedOpen(phone: string, text: string): Promise<FirstText> {
  try {
    const sent = await ib.sendIMessage(env.inkboxIdentityKey, { to: `+${digits(phone)}`, text: toPlainText(text), account: legacyPhoneOwner(phone) ?? `phone:${digits(phone)}` });
    return sentAsCarrierSms(sent) ? { sent: false, textNumber: null } : { sent: true };
  } catch (e: any) {
    console.warn('[inkbox] first text to a newly connected number failed:', e?.code ?? '', e?.message ?? e);
    return { sent: false, textNumber: awaitingInbound(e).textNumber };
  }
}

let dedicated: { id: string; number: string | null; at: number } | null = null;
export async function dedicatedLineInfo(): Promise<string | null> {
  const id = env.inkboxPhoneNumberId;
  if (!inkboxConfigured() || !id || !env.inkboxAdminKey) return null;
  if (!dedicated || dedicated.id !== id || now() - dedicated.at >= 3600_000) {
    const identity = await ib.getIdentity(env.inkboxAdminKey, env.inkboxHandle).catch(() => null);
    const number = identity?.phoneNumberId === id && /^\+\d{8,15}$/.test(identity.phone ?? '') ? identity.phone : null;
    dedicated = { id, number, at: now() };
  }
  return dedicated.number;
}

let router: { info: ib.RouterInfo; at: number } | null = null;
/** The number people text and the exact connect command for this line (cached). */
export async function lineInfo(): Promise<(ib.RouterInfo & { handle: string }) | null> {
  if (!env.inkboxAdminKey || !inkboxConfigured()) return null;
  if (!router || Date.now() - router.at > 3600_000) router = { info: await ib.routerInfo(env.inkboxAdminKey), at: Date.now() };
  const handle = env.inkboxHandle;
  const connect = `connect @${handle}`;
  // "?&body=" opens Messages with the text filled in on both iOS and Android.
  const smsLink = `sms:${router.info.number}?&body=${encodeURIComponent(connect)}`;
  return { ...router.info, handle, connectCommand: connect, smsLink: router.info.smsLink && router.info.smsLink.includes(handle) ? router.info.smsLink : smsLink };
}
export const forgetLineInfo = () => { router = null; dedicated = null; };
