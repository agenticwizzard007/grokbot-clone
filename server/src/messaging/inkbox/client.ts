import crypto from 'node:crypto';
import { env } from '../../env.js';

/**
 * Inkbox REST client (inkbox.ai): plain fetch with `X-API-Key`. Paths follow @inkbox/sdk 0.7.
 * Two kinds of key: the org admin key (create identities, keys, signing keys, webhooks) and
 * an identity-scoped key (send and receive on that one identity). The server sends with the scoped key.
 */

export class InkboxError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string, readonly body?: unknown, readonly retryAfterMs?: number) {
    super(message);
  }
}

/**
 * Inkbox refuses to text a number that connected on the shared line but hasn't written to it yet (409
 * imessage_awaiting_inbound). Its message names the line number that person must text (not the router).
 */
export function awaitingInbound(e: unknown): { awaiting: boolean; textNumber: string | null } {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  const code = e instanceof InkboxError ? e.code : undefined;
  const awaiting = code === 'imessage_awaiting_inbound' || /hasn't sent a message or reaction yet/i.test(msg);
  return { awaiting, textNumber: awaiting ? msg.match(/must text (\+\d{8,15})/)?.[1] ?? null : null };
}


const api = (path: string) => `${env.inkboxBaseUrl}/api/v1${path}`;

async function request<T = any>(key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  if (!key) throw new InkboxError(0, 'no_key', 'Inkbox is not set up on this server.');
  const r = await fetch(api(path), {
    method,
    headers: { 'X-API-Key': key, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!r.ok) {
    const detail = json?.detail ?? json?.error ?? json;
    const code = typeof detail === 'object' ? detail?.error ?? detail?.code : typeof json?.error === 'string' ? json.error : undefined;
    const msg = typeof detail === 'string' ? detail : detail?.message ?? json?.message ?? `Inkbox answered ${r.status}`;
    const retryAfter = r.headers.get('Retry-After');
    const retryMs = retryAfter == null ? undefined : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    throw new InkboxError(r.status, code, String(msg).slice(0, 300), json, retryMs);
  }
  return json as T;
}

type SendControl = { account?: string; dispatch?: string; beforeSend?: () => void };
let nextSend = 0;
let providerBlockedUntil = 0;
let sendTail: Promise<unknown> = Promise.resolve();
const nextAccountSend = new Map<string, number>();
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const interval = (name: string, fallback: number) => Math.max(0, Number(process.env[name] || fallback));

function queueSend<T>(account: string | undefined, job: () => Promise<T>) {
  const dispatch = sendTail.then(async () => {
    const time = Date.now();
    for (const [key, until] of nextAccountSend) if (until <= time) nextAccountSend.delete(key);
    const delay = Math.max(nextSend, providerBlockedUntil, account ? nextAccountSend.get(account) ?? 0 : 0) - time;
    if (delay > 0) await wait(delay);
    nextSend = Date.now() + interval('INKBOX_SEND_INTERVAL_MS', 100);
    if (account) nextAccountSend.set(account, Date.now() + interval('INKBOX_ACCOUNT_SEND_INTERVAL_MS', 250));
    try { return await job(); }
    catch (error) {
      if (error instanceof InkboxError && error.status === 429) {
        providerBlockedUntil = Date.now() + Math.max(500, Number.isFinite(error.retryAfterMs) ? error.retryAfterMs! : 0);
      }
      throw error;
    }
  });
  sendTail = dispatch.catch(() => {});
  return dispatch;
}

/** Reuse one Idempotency-Key on every attempt, including provider throttling. */
async function send<T = any>(key: string, path: string, body: unknown, control: SendControl = {}): Promise<T> {
  const idem = control.dispatch ? crypto.createHash('sha256').update(control.dispatch).digest('hex') : crypto.randomUUID();
  for (let attempt = 0; ; attempt++) {
    try {
      return await queueSend(control.account, () => {
        control.beforeSend?.();
        return request<T>(key, 'POST', path, body, { 'Idempotency-Key': idem, Prefer: 'idempotency-replay' });
      });
    } catch (e) {
      const retry = e instanceof InkboxError ? [429, 502, 503, 504].includes(e.status) || e.code === 'idempotency_in_progress' : e instanceof TypeError || (e instanceof Error && e.name === 'TimeoutError');
      if (!retry || attempt >= (e instanceof InkboxError && e.status === 429 ? 7 : 2)) throw e;
      await wait(Math.min(30_000, 500 * 2 ** attempt));
    }
  }
}

// ---------- admin (org key) ----------

export interface RouterInfo { number: string; connectCommand: string; smsLink: string; qr: string }

/** The shared iMessage router: the number people text and the exact connect command for an identity. */
export async function routerInfo(adminKey: string): Promise<RouterInfo> {
  const r = await request(adminKey, 'GET', '/imessage/triage-number');
  return { number: String(r?.number ?? ''), connectCommand: String(r?.connect_command ?? ''), smsLink: String(r?.sms_link ?? ''), qr: String(r?.connect_qr_png_data_url ?? r?.qr_png_data_url ?? '') };
}

export interface Identity { id: string; handle: string; email: string; phoneNumberId: string | null; phone: string | null; imessage: boolean }
const toIdentity = (r: any): Identity => ({
  id: String(r?.id ?? ''), handle: String(r?.agent_handle ?? ''), email: String(r?.email_address ?? r?.mailbox?.email_address ?? ''),
  phoneNumberId: r?.phone_number?.id ?? null, phone: r?.phone_number?.number ?? null, imessage: r?.imessage_enabled === true,
});

export interface WhatsAppStatus { enabled: boolean; number: string | null; status: string }
export interface WhatsAppOnboarding { agentIdentityId: string; number: string | null; messageText: string; messageLink: string | null; messageQrPngDataUrl: string | null; ready: boolean }

export async function getWhatsAppStatus(adminKey: string, handle: string): Promise<WhatsAppStatus | null> {
  const r = await request(adminKey, 'GET', `/identities/${encodeURIComponent(handle)}/channel-status`);
  const w = r?.whatsapp;
  return w ? { enabled: w.enabled === true, number: w.number ?? null, status: String(w.status ?? '') } : null;
}

export async function getWhatsAppOnboarding(key: string, identityId: string): Promise<WhatsAppOnboarding> {
  const r = await request(key, 'GET', `/whatsapp/onboarding?agent_identity_id=${encodeURIComponent(identityId)}`);
  return {
    agentIdentityId: String(r?.agent_identity_id ?? ''),
    number: r?.number ?? null,
    messageText: String(r?.message_text ?? ''),
    messageLink: r?.message_link ?? null,
    messageQrPngDataUrl: r?.message_qr_png_data_url ?? null,
    ready: r?.ready === true,
  };
}

/** The name, description and photo people see on the line's contact card (sent when they connect). */
export interface Profile { displayName: string | null; description: string | null; hasAvatar: boolean }

export async function getProfile(adminKey: string, handle: string): Promise<Profile> {
  const r = await request(adminKey, 'GET', `/identities/${encodeURIComponent(handle)}`);
  return { displayName: r?.display_name ?? null, description: r?.description ?? null, hasAvatar: r?.has_avatar === true };
}

export async function updateProfile(adminKey: string, handle: string, p: { displayName?: string | null; description?: string | null }): Promise<void> {
  const body: Record<string, unknown> = {};
  if (p.displayName !== undefined) body.display_name = p.displayName;
  if (p.description !== undefined) body.description = p.description;
  // Dedicated lines share the name and photo only when contact sharing is on; harmless on the shared router.
  body.contact_sharing_enabled = true;
  await request(adminKey, 'PATCH', `/identities/${encodeURIComponent(handle)}`, body);
}

/** Upload (or replace) the contact-card photo. Inkbox trims borders and normalizes it to a 600×600 JPEG. */
export async function uploadAvatar(adminKey: string, handle: string, f: { data: Buffer; filename: string; contentType: string }): Promise<void> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(f.data)], { type: f.contentType }), f.filename);
  const r = await fetch(api(`/identities/${encodeURIComponent(handle)}/avatar`), { method: 'PUT', headers: { 'X-API-Key': adminKey }, body: form, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) {
    const j: any = await r.json().catch(() => null);
    throw new InkboxError(r.status, undefined, r.status === 415 ? "That file isn't an image Inkbox can read." : r.status === 413 ? 'The image is larger than 10 MB.' : `Photo upload failed (${r.status}): ${JSON.stringify(j?.detail ?? j).slice(0, 160)}`);
  }
}

export async function getAvatar(adminKey: string, handle: string): Promise<Buffer | null> {
  const r = await fetch(api(`/identities/${encodeURIComponent(handle)}/avatar`), { headers: { 'X-API-Key': adminKey }, signal: AbortSignal.timeout(20_000) });
  return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
}

export async function deleteAvatar(adminKey: string, handle: string): Promise<void> {
  const r = await fetch(api(`/identities/${encodeURIComponent(handle)}/avatar`), { method: 'DELETE', headers: { 'X-API-Key': adminKey }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok && r.status !== 204) throw new InkboxError(r.status, undefined, `Couldn't remove the photo (${r.status}).`);
}

export async function getIdentity(adminKey: string, handle: string): Promise<Identity | null> {
  try { return toIdentity(await request(adminKey, 'GET', `/identities/${encodeURIComponent(handle)}`)); }
  catch (e) { if (e instanceof InkboxError && e.status === 404) return null; throw e; }
}

/** Create an iMessage-enabled identity; a taken handle gets -2, -3 … Optionally with a local number for SMS. */
export async function createIdentity(adminKey: string, handle: string, displayName: string, withPhone = false): Promise<Identity> {
  for (let i = 1; i <= 5; i++) {
    const h = i === 1 ? handle : `${handle}-${i}`;
    try {
      return toIdentity(await request(adminKey, 'POST', '/identities/', {
        agent_handle: h, display_name: displayName, imessage_enabled: true,
        ...(withPhone ? { phone_number: { type: 'local', incoming_call_action: 'auto_reject' } } : {}),
      }));
    } catch (e) {
      if (e instanceof InkboxError && e.status === 409) continue;
      if (e instanceof InkboxError && e.status === 402) throw new InkboxError(402, 'plan_limit', 'Your Inkbox plan has no room for another identity. Upgrade in the Inkbox console.');
      throw e;
    }
  }
  throw new Error(`Couldn't find a free Inkbox handle for "${handle}".`);
}

/** An API key scoped to one identity (shown once). */
export async function mintIdentityKey(adminKey: string, identityId: string, label: string): Promise<string> {
  const r = await request(adminKey, 'POST', '/api-keys', { label, scoped_identity_id: identityId });
  const key = r?.api_key ?? r?.key;
  if (!key) throw new Error('Inkbox did not return an API key.');
  return String(key);
}

export async function signingKeyConfigured(adminKey: string, handle: string): Promise<boolean> {
  const r = await request(adminKey, 'GET', `/identities/${encodeURIComponent(handle)}/signing-key`).catch(() => null);
  return r?.configured === true;
}

/** Create (or rotate) the identity's webhook signing key. Shown once. */
export async function createSigningKey(adminKey: string, handle: string): Promise<string> {
  const r = await request(adminKey, 'POST', `/identities/${encodeURIComponent(handle)}/signing-key`, {});
  const key = r?.signing_key ?? r?.signingKey;
  if (!key) throw new Error('Inkbox did not return a signing key.');
  return String(key);
}

export const WEBHOOK_EVENTS = ['imessage.received', 'imessage.reaction_received', 'text.received', 'whatsapp.received', 'whatsapp.reaction_received'];

export async function subscribeWebhook(adminKey: string, identityId: string, url: string): Promise<string> {
  // The list's identity filter doesn't return identity-owned subscriptions, so list all and match here.
  const list = await request(adminKey, 'GET', '/webhooks/subscriptions').catch(() => null);
  const items: any[] = Array.isArray(list) ? list : list?.items ?? list?.subscriptions ?? [];
  const mine = items.filter((s) => s?.agent_identity_id === identityId || s?.owner_identity_id === identityId);
  // A moved server (sandbox tunnel → public URL): drop this line's subscriptions to other URLs so texts arrive once.
  for (const old of mine.filter((s) => s?.url !== url && s?.id)) {
    // Subscriptions covering several event families need scope=identity to change or delete.
    await request(adminKey, 'DELETE', `/webhooks/subscriptions/${old.id}?scope=identity`).catch((e) => console.warn('[inkbox] could not remove old webhook', old.url, e?.message));
  }
  const same = mine.find((s) => s?.url === url);
  if (same) {
    const have: string[] = same.event_types ?? [];
    const missing = WEBHOOK_EVENTS.filter((e) => !have.includes(e));
    if (missing.length) await request(adminKey, 'PATCH', `/webhooks/subscriptions/${same.id}?scope=identity`, { event_types: [...have, ...missing] });
    return String(same.id);
  }
  const r = await request(adminKey, 'POST', '/webhooks/subscriptions', { url, event_types: WEBHOOK_EVENTS, agent_identity_id: identityId });
  return String(r?.id ?? r?.subscription?.id ?? '');
}

// ---------- sending (identity key) ----------

/** Send an iMessage into a conversation (or to a number). Inkbox may report if it downgraded to SMS. */
export async function sendIMessage(key: string, p: SendControl & { conversationId?: string; to?: string; text?: string; replyToMessageId?: string; mediaUrls?: string[] }): Promise<{ id: string | null; service: string | null; wasDowngraded: boolean | null }> {
  const body: Record<string, unknown> = {};
  if (p.text) body.text = p.text;
  if (p.mediaUrls?.length) body.media_urls = p.mediaUrls.slice(0, 1);
  if (p.conversationId) body.conversation_id = p.conversationId;
  else if (p.to) body.to = p.to;
  if (p.replyToMessageId && p.conversationId) { body.reply_to_message_id = p.replyToMessageId; body.plain_reply_fallback = true; }
  const r = await send(key, '/imessage/messages', body, p);
  const m = r?.message ?? r;
  return { id: m?.id ?? null, service: m?.service ?? null, wasDowngraded: m?.was_downgraded ?? null };
}

export async function sendSms(key: string, phoneNumberId: string, p: SendControl & { conversationId?: string; to?: string; text: string }): Promise<{ id: string | null }> {
  const body: Record<string, unknown> = { text: p.text };
  if (p.conversationId) body.conversation_id = p.conversationId;
  else if (p.to) body.to = p.to;
  const r = await send(key, `/phone/numbers/${encodeURIComponent(phoneNumberId)}/texts`, body, p);
  return { id: r?.id ?? r?.text_message?.id ?? null };
}

export async function sendWhatsApp(key: string, p: SendControl & { conversationId?: string; to?: string; text?: string; replyToMessageId?: string }): Promise<{ id: string | null }> {
  const body: Record<string, unknown> = {};
  if (p.text) body.text = p.text;
  if (p.conversationId) body.conversation_id = p.conversationId;
  else if (p.to) body.to = p.to;
  if (p.replyToMessageId && p.conversationId) body.reply_to_message_id = p.replyToMessageId;
  const r = await send(key, '/whatsapp/messages', body, p);
  const m = r?.message ?? r;
  return { id: m?.id ?? null };
}

export async function sendIMessageReaction(key: string, messageId: string, reaction: 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'eyes' = 'eyes'): Promise<{ id: string | null }> {
  const r = await send(key, '/imessage/reactions', { message_id: messageId, reaction, part_index: 0 });
  return { id: r?.id ?? r?.reaction?.id ?? null };
}

export async function sendWhatsAppReaction(key: string, messageId: string, reaction: 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'eyes' = 'eyes'): Promise<{ id: string | null }> {
  const r = await send(key, '/whatsapp/reactions', { message_id: messageId, reaction });
  return { id: r?.id ?? r?.reaction?.id ?? null };
}

/** Upload a file (max 10 MiB) and get a URL usable in `media_urls`. */
export async function uploadMedia(key: string, f: { data: Buffer; filename: string; contentType: string }): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(f.data)], { type: f.contentType }), f.filename);
  const r = await fetch(api('/imessage/media'), { method: 'POST', headers: { 'X-API-Key': key, Accept: 'application/json' }, body: form, signal: AbortSignal.timeout(60_000) });
  const j: any = await r.json().catch(() => null);
  if (!r.ok || !j?.media_url) throw new InkboxError(r.status, j?.detail?.error, `media upload failed (${r.status}): ${JSON.stringify(j?.detail ?? j).slice(0, 200)}`, j);
  return String(j.media_url);
}

/** Numbers currently connected to an identity on the shared router (admin key). */
export async function listAssignments(adminKey: string, identityId: string): Promise<{ remoteNumber: string; status: string }[]> {
  const r = await request(adminKey, 'GET', `/imessage/assignments?agent_identity_id=${encodeURIComponent(identityId)}`);
  const items: any[] = Array.isArray(r) ? r : r?.items ?? r?.assignments ?? [];
  return items.map((a) => ({ remoteNumber: String(a?.remote_number ?? ''), status: String(a?.status ?? '') }));
}

export const typing = (key: string, conversationId: string) => request(key, 'POST', '/imessage/typing', { conversation_id: conversationId });
export const markRead = (key: string, conversationId: string) => request(key, 'POST', '/imessage/mark-read', { conversation_id: conversationId });
export const markWhatsAppRead = (key: string, conversationId: string, throughMessageId: string) => request(key, 'POST', '/whatsapp/mark-read', { conversation_id: conversationId, through_message_id: throughMessageId });

/** Download inbound media. Signed URLs need no credentials, so the API key is never sent to them. */
export async function download(url: string, maxBytes = 10 * 1024 * 1024): Promise<{ data: Buffer; mime: string }> {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`download failed (${r.status})`);
  const len = Number(r.headers.get('content-length') ?? 0);
  if (len > maxBytes) throw new Error('attachment too large');
  const data = Buffer.from(await r.arrayBuffer());
  if (data.length > maxBytes) throw new Error('attachment too large');
  return { data, mime: r.headers.get('content-type') ?? 'application/octet-stream' };
}

// ---------- webhook signatures ----------

/** HMAC-SHA256 over `{request_id}.{timestamp}.{raw body}`; key with or without `whsec_`; 5-minute window. */
export function verifySignature(raw: string, headers: { requestId?: string; timestamp?: string; signature?: string }, signingKey: string, nowMs = Date.now()): boolean {
  if (!signingKey || !headers.requestId || !headers.signature?.startsWith('sha256=')) return false;
  const ts = headers.timestamp ?? '';
  const n = /^\d+(\.\d+)?$/.test(ts) ? Number(ts) : Date.parse(ts) / 1000;
  if (!Number.isFinite(n)) return false;
  const tsMs = n > 1e11 ? n : n * 1000;
  if (Math.abs(nowMs - tsMs) > 300_000) return false;
  const key = signingKey.startsWith('whsec_') ? signingKey.slice(6) : signingKey;
  const want = Buffer.from(`sha256=${crypto.createHmac('sha256', key).update(`${headers.requestId ?? ''}.${ts}.`).update(raw).digest('hex')}`);
  const got = Buffer.from(headers.signature);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
