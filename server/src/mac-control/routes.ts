import type { Context } from 'hono';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { WebSocket } from 'ws';
import QRCode from 'qrcode';
import { createSession, requireUser, revokeSession, sessionFromCookie, sessionHash, sessionToken, userFromToken, type AuthVars } from '../lib/auth.js';
import { requestBoundary } from '../security/request.js';
import { clientIp } from '../security/client-ip.js';
import { env } from '../env.js';
import { db } from '../db.js';
import { appendRow, emitBot, getLive } from '../store.js';
import { enqueue, interrupt } from '../agent/loop.js';
import { acceptMessage, SubmissionConflict } from '../agent/message-receipts.js';
import { JobCapacityError } from '../agent/jobs.js';
import { nativeLocal } from '../computers/local.js';
import { closeComputerViewers, setDesktopViewerHandler } from '../computers/index.js';
import { onSessionRevoked } from '../security/session-lifecycle.js';
import { userFromCookieHeader } from '../lib/auth.js';
import { localAccess, localGrant } from '../computers/local-access.js';
import { createCliPairing, revokeCliPairing } from '../cli/store.js';
import { cliStatus, disconnectCli } from '../cli/bridge.js';
import { registerCompanion } from '../runtime/companion-registration.js';
import {
  DEVICE_COOKIE, activeLink, attachLinkDevice, audit, cancelLinks, consumeLink, createLink, deviceByCredential, deviceName, findLink, formatCode,
  listDevices, macPreferences, recentAudit, registerDevice, revokeDevice, setMacPreferences, touchDevice, type ControlDevice, type DeviceKind, type OfflinePolicy,
} from './store.js';
import { codeFailed, codeLockout, macRateLimit, type MacLimitKind } from './rate-limit.js';

type Vars = AuthVars & { Variables: { device: ControlDevice } };
export const macControlApi = new Hono<Vars>();

const secureCookies = () => new URL(env.serverUrl).protocol === 'https:';
const setDeviceCookie = (c: Context, credential: string) =>
  setCookie(c, DEVICE_COOKIE, credential, { httpOnly: true, secure: secureCookies(), sameSite: 'Lax', path: '/', maxAge: 365 * 24 * 3600 });
const deviceRef = (d: ControlDevice) => ({ id: d.id, name: d.name });
const publicDevice = (d: ControlDevice, currentId?: string | null) => ({ id: d.id, kind: d.kind, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, current: d.id === currentId });
const tooMany = (c: Context, seconds: number, what: string) => {
  c.header('Retry-After', String(seconds));
  return c.json({ error: `Too many ${what}. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`, code: 'rate_limited', retryAfter: seconds }, 429);
};

// ---------- live control sessions (in memory) ----------

/** userId -> deviceId -> open control sockets and when the device last sent input. */
const controllers = new Map<string, Map<string, { name: string; sockets: Set<WebSocket>; lastInput: number }>>();
/** userId -> every open full-desktop viewer socket (watch or control). */
const desktopSockets = new Map<string, Map<WebSocket, string>>();
const CONTROL_IDLE_MS = 30_000;

function controllerName(userId: string, at = Date.now()): string | null {
  let best: { name: string; t: number } | null = null;
  for (const c of controllers.get(userId)?.values() ?? []) {
    const t = c.sockets.size ? at : c.lastInput;
    if ((c.sockets.size || at - c.lastInput < CONTROL_IDLE_MS) && (!best || t > best.t)) best = { name: c.name, t };
  }
  return best?.name ?? null;
}

const announced = new Map<string, string | null>();
function announceController(userId: string) {
  const name = controllerName(userId);
  if ((announced.get(userId) ?? null) === name) return;
  announced.set(userId, name);
  nativeLocal.deviceEvent(userId, { event: 'controller', active: !!name, name: name ?? '' });
}
setInterval(() => { for (const userId of [...controllers.keys()]) { announceController(userId); if (!controllerName(userId)) controllers.delete(userId); } }, 5_000).unref();

function noteInput(userId: string, device: ControlDevice) {
  let devices = controllers.get(userId);
  if (!devices) controllers.set(userId, devices = new Map());
  let entry = devices.get(device.id);
  if (!entry) devices.set(device.id, entry = { name: device.name, sockets: new Set(), lastInput: 0 });
  // One audit row per device per minute of remote input (never the keys or text).
  if (Date.now() - entry.lastInput > 60_000) audit(userId, 'input', 'ok', deviceRef(device), 'remote input');
  entry.lastInput = Date.now();
  announceController(userId);
}

/** End every live control path for a device (revoked) or, with no device, for the whole account (Stop). */
export function endControl(userId: string, deviceId: string | null, reason: string) {
  for (const [ws, owner] of desktopSockets.get(userId) ?? []) if (!deviceId || owner === deviceId) { try { ws.close(4403, reason); } catch { /* closing */ } }
  const devices = controllers.get(userId);
  if (devices) { if (deviceId) devices.delete(deviceId); else devices.clear(); }
  announceController(userId);
}

/** The account's agent Bots (not rooms, not hidden helpers). Columns added by optional modules may be absent. */
function agentBots(userId: string, id?: string): { id: string; name: string }[] {
  const rows = (id ? db.prepare('SELECT * FROM bots WHERE user_id=? AND id=?').all(userId, id) : db.prepare('SELECT * FROM bots WHERE user_id=? ORDER BY name').all(userId)) as { id: string; name: string; kind?: string | null; hidden?: number | null }[];
  return rows.filter(r => r.kind !== 'room' && !r.hidden).map(r => ({ id: r.id, name: r.name }));
}

function interruptAll(userId: string) {
  const bots = agentBots(userId);
  let stopped = 0;
  for (const b of bots) if (getLive(b.id).isRunning) { interrupt(b.id, undefined, 'user'); stopped++; }
  return stopped;
}

// ---------- the Mac companion's side ----------

async function connectMacBridge(userId: string) {
  disconnectCli(userId);
  const secret = createCliPairing(userId);
  await registerCompanion('cli', secret);
  // Sent only over the Mac's own authenticated connection. The Mac runs the official CLIs; Swarm never sees plan credentials.
  if (!nativeLocal.deviceEvent(userId, { event: 'cli-bridge', token: secret, server: env.serverUrl.replace(/\/+$/, '') })) {
    revokeCliPairing(userId);
    await registerCompanion('cli');
    return false;
  }
  return true;
}

nativeLocal.setDeviceHooks({
  hello(userId, info) {
    if (!nativeLocal.remoteControlAllowed(userId)) endControl(userId, null, 'Remote control is off on your Mac');
    if (info.resume) audit(userId, 'mac_resume', 'ok', null, nativeLocal.deviceInfo(userId)?.name ?? 'Mac');
    if (info.cli && macPreferences(userId).cliOnMac) void connectMacBridge(userId).catch(() => {});
    announced.delete(userId);
    announceController(userId);
  },
  event(userId, msg) {
    if (msg.event === 'remote-control') {
      if (msg.allowed === false) { endControl(userId, null, 'Remote control is off on your Mac'); if (localAccess(userId).enabled) closeComputerViewers(userId); }
      audit(userId, 'remote_control', 'ok', null, msg.allowed ? 'on' : 'off');
    }
    if (msg.event === 'stopped') {
      // Local Stop always wins: end every phone session now and refuse input until the user reconnects on the Mac.
      endControl(userId, null, 'Stopped on the Mac');
      interruptAll(userId);
      audit(userId, 'local_stop', 'ok', null, 'Stopped on the Mac');
    }
  },
  closed(userId) {
    endControl(userId, null, 'Your Mac disconnected');
  },
});

// ---------- authorization ----------

/** The requesting device, checked against the signed-in account on every request. */
function currentDevice(c: Context<Vars>): { device: ControlDevice } | { error: Response } {
  const user = c.get('user');
  const device = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  if (!device) return { error: c.json({ error: 'Link this device to your Mac first.', code: 'device_required' }, 403) };
  if (device.userId !== user.id) {
    // A device credential from another account: refuse and record it for both accounts.
    audit(user.id, 'cross_account', 'denied', null, 'device from another account');
    audit(device.userId, 'cross_account', 'denied', deviceRef(device), 'used while signed in to another account');
    return { error: c.json({ error: 'This device is linked to a different Swarm account.', code: 'wrong_account' }, 403) };
  }
  if (device.revokedAt) {
    audit(user.id, 'session_start', 'denied', deviceRef(device), 'device revoked');
    return { error: c.json({ error: 'This device was unlinked. Link it again to control your Mac.', code: 'device_revoked' }, 403) };
  }
  touchDevice(device.id);
  return { device };
}

const requireDevice = async (c: Context<Vars>, next: () => Promise<void>) => {
  const found = currentDevice(c);
  if ('error' in found) return found.error;
  c.set('device', found.device);
  await next();
};

function limited(c: Context<Vars>, kind: MacLimitKind, what: string, action?: Parameters<typeof audit>[1]) {
  const user = c.get('user'), device = c.get('device') as ControlDevice | undefined;
  const wait = macRateLimit(kind, user.id, device?.id ?? null);
  if (!wait) return null;
  if (action) audit(user.id, action, 'limited', device ? deviceRef(device) : null);
  return tooMany(c, wait, what);
}

/** Every relay action needs Mac consent, a connection and remote control enabled. */
function macReady(c: Context<Vars>) {
  const userId = c.get('user').id;
  if (!nativeLocal.remoteControlAllowed(userId)) return c.json({ error: 'remote_off', code: 'remote_off' }, 409);
  if (!localGrant(userId).granted || !nativeLocal.companionConnected(userId)) return c.json({ error: 'Your Mac is offline. Open the Swarm Mac app and choose Connect this Mac.', code: 'mac_offline' }, 409);
  const halt = nativeLocal.haltState(userId);
  if (halt) return c.json({ error: halt.by === 'mac' ? 'Control was stopped on your Mac. Choose Connect this Mac in the Swarm Mac app to continue.' : 'Control was stopped. Choose Connect this Mac in the Swarm Mac app to continue.', code: 'mac_stopped' }, 409);
  return null;
}

function failure(c: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: number })?.status;
  return c.json({ error: message.slice(0, 300) }, (status && status >= 400 && status < 600 ? status : 502) as 409);
}

// ---------- input mapping ----------

export type MacInput =
  | { kind: 'tap'; x: number; y: number; button?: 'left' | 'right'; double?: boolean }
  | { kind: 'drag'; from: { x: number; y: number }; to: { x: number; y: number } }
  | { kind: 'scroll'; x: number; y: number; dy: number }
  | { kind: 'key'; keys: string }
  | { kind: 'text'; text: string };

const unit = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
/** Named keys and modifier combinations the phone keyboard sends (no free text here). */
const KEY = /^(?:(?:cmd|ctrl|alt|option|shift|super)\+){0,3}(?:[A-Za-z0-9]|F[1-9]|F1[0-2]|Return|Tab|Escape|BackSpace|Delete|space|Up|Down|Left|Right|Home|End|Page_Up|Page_Down)$/;

/**
 * Map a phone gesture (coordinates normalized 0..1 over the Mac picture, already letterboxed by the
 * client) to a companion request in picture pixels. Returns null for anything malformed.
 */
export function mapInput(body: unknown, size: { width: number; height: number }): { method: string; params: Record<string, unknown> } | null {
  const b = body as Record<string, any> | null;
  if (!b || typeof b !== 'object') return null;
  const px = (x: number) => Math.round(x * (size.width - 1));
  const py = (y: number) => Math.round(y * (size.height - 1));
  switch (b.kind) {
    case 'tap':
      if (!unit(b.x) || !unit(b.y)) return null;
      return { method: 'click', params: { x: px(b.x), y: py(b.y), button: b.button === 'right' ? 'right' : 'left', double: b.double === true } };
    case 'drag':
      if (!unit(b.from?.x) || !unit(b.from?.y) || !unit(b.to?.x) || !unit(b.to?.y)) return null;
      return { method: 'drag', params: { start_x: px(b.from.x), start_y: py(b.from.y), end_x: px(b.to.x), end_y: py(b.to.y) } };
    case 'scroll': {
      if (!unit(b.x) || !unit(b.y) || typeof b.dy !== 'number' || !Number.isFinite(b.dy) || b.dy === 0) return null;
      return { method: 'scroll', params: { x: px(b.x), y: py(b.y), direction: b.dy < 0 ? 'up' : 'down', amount: Math.max(1, Math.min(10, Math.round(Math.abs(b.dy)))) } };
    }
    case 'key':
      if (typeof b.keys !== 'string' || !KEY.test(b.keys)) return null;
      return { method: 'key', params: { keys: b.keys.replace(/option\+/g, 'alt+') } };
    case 'text':
      if (typeof b.text !== 'string' || !b.text.length || b.text.length > 2000) return null;
      return { method: 'type', params: { text: b.text } };
    default:
      return null;
  }
}

/** Only http(s) pages; recorded as the host alone. */
export function safeUrl(raw: unknown): { href: string; host: string } | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null;
  return { href: u.href, host: u.hostname };
}
const safeAppName = (raw: unknown) => typeof raw === 'string' && /^[\p{L}\p{N} .&'()+_-]{1,80}$/u.test(raw.trim()) ? raw.trim() : null;

// ---------- link (QR, short code, link) ----------

macControlApi.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); c.header('Referrer-Policy', 'no-referrer'); await next(); });

/**
 * Exchange a link token or short code for a device credential bound to this account and Mac.
 * A phone that is not signed in is signed in to the account that created the code: a session
 * issued for that device only, ended when the device is revoked.
 */
macControlApi.post('/link/exchange', requestBoundary, async (c) => {
  const body = await c.req.json().catch(() => null) as { token?: unknown; code?: unknown; name?: unknown; kind?: unknown } | null;
  if (!body) return c.json({ error: 'Invalid request.' }, 400);
  const ip = clientIp(c);
  const raw = sessionToken(c);
  const signedIn = raw ? userFromToken(raw) : null;
  const usingCode = body.token === undefined;
  const sources = [`ip:${ip}`, ...(signedIn ? [`user:${signedIn.id}`] : [])];
  if (usingCode) {
    const wait = codeLockout(sources);
    if (wait) return tooMany(c, wait, 'code attempts');
  }
  const found = findLink({ token: body.token, code: body.code });
  if (!found.ok) {
    if (usingCode) codeFailed(sources);
    if (found.userId) audit(found.userId, 'link_exchange', 'denied', null, found.reason === 'used' ? 'code already used' : 'code expired');
    return c.json({ error: found.reason === 'unknown' ? 'That code is not valid. Check it on your Mac and try again.' : 'That code has expired or was already used. Choose New code on your Mac.', code: `link_${found.reason}` }, 400);
  }
  if (signedIn && signedIn.id !== found.userId) {
    // Consumed anyway: a code is never left usable after it reached the wrong account.
    consumeLink(found.id);
    audit(found.userId, 'cross_account', 'denied', null, 'link used while signed in to another account');
    audit(signedIn.id, 'cross_account', 'denied', null, 'link from another account');
    return c.json({ error: 'This phone is signed in to a different Swarm account. Sign out, then link again.', code: 'wrong_account' }, 403);
  }
  if (!nativeLocal.pairingValid(found.userId, found.macTokenHash)) {
    consumeLink(found.id);
    audit(found.userId, 'link_exchange', 'denied', null, 'Mac no longer connected');
    return c.json({ error: 'The Mac that made this code was disconnected. Connect it again, then choose New code.', code: 'mac_unpaired' }, 409);
  }
  if (!consumeLink(found.id)) return c.json({ error: 'That code has expired or was already used. Choose New code on your Mac.', code: 'link_used' }, 400);
  const kind: DeviceKind = body.kind === 'web' ? 'web' : 'phone';
  const name = deviceName(body.name, kind);
  let issued: string | null = null;
  if (!signedIn) issued = createSession(c, found.userId);
  const previous = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  const { device, credential } = registerDevice(found.userId, kind, name, {
    sessionHash: issued, macTokenHash: found.macTokenHash, replaceId: previous?.userId === found.userId ? previous.id : null,
  });
  attachLinkDevice(found.id, device.id);
  setDeviceCookie(c, credential);
  audit(found.userId, 'link_exchange', 'ok', deviceRef(device), issued ? 'signed in by link' : 'linked');
  return c.json({ ok: true, device: publicDevice(device, device.id), signedIn: !!issued });
});

macControlApi.use('*', requireUser);

/** A new QR, short code and link for this account's connected Mac (replaces any unused one). */
macControlApi.post('/link', async (c) => {
  const userId = c.get('user').id;
  const hit = limited(c, 'link', 'new codes');
  if (hit) return hit;
  const pairing = nativeLocal.pairingHashOf(userId);
  if (!localAccess(userId).enabled || !pairing) return c.json({ error: 'Connect this Mac first: open Settings, Computer, and choose Connect this Mac.', code: 'mac_offline' }, 409);
  const link = createLink(userId, pairing);
  const origin = new URL(env.appUrl || env.serverUrl).origin;
  const url = `${origin}/link#t=${link.token}`;
  const qrSvg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
  audit(userId, 'link_create', 'ok', null, nativeLocal.deviceInfo(userId)?.name ?? 'Mac');
  return c.json({ code: formatCode(link.code), link: url, appLink: `so.swarms.app://link?t=${link.token}`, qrSvg, expiresAt: link.expiresAt });
});

macControlApi.delete('/link', (c) => { cancelLinks(c.get('user').id); return c.json({ ok: true }); });

// ---------- devices and audit ----------

macControlApi.get('/devices', (c) => {
  const current = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  const userId = c.get('user').id;
  return c.json({ devices: listDevices(userId).map(d => publicDevice(d, current?.userId === userId ? current.id : null)), pendingLink: activeLink(userId) });
});

/** Pair this signed-in device directly, after an explicit confirmation in the UI. */
macControlApi.post('/devices', async (c) => {
  const userId = c.get('user').id;
  const body = await c.req.json().catch(() => null) as { name?: unknown; kind?: unknown; confirm?: unknown } | null;
  if (body?.confirm !== true) return c.json({ error: 'Confirm that this device may control your Mac.' }, 400);
  const hit = limited(c, 'link', 'pairing attempts');
  if (hit) return hit;
  const kind: DeviceKind = body.kind === 'phone' ? 'phone' : 'web';
  const previous = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  const { device, credential } = registerDevice(userId, kind, deviceName(body.name, kind), { replaceId: previous?.userId === userId ? previous.id : null });
  setDeviceCookie(c, credential);
  audit(userId, 'device_pair', 'ok', deviceRef(device), 'confirmed on this device');
  return c.json({ device: publicDevice(device, device.id) });
});

/** Unlink a device from any signed-in device of the account (phone, Mac or web). Cuts its live control now. */
macControlApi.delete('/devices/:id', (c) => {
  const userId = c.get('user').id;
  const device = revokeDevice(userId, c.req.param('id'));
  if (!device) return c.json({ error: 'not found' }, 404);
  endControl(userId, device.id, 'This device was unlinked');
  if (device.sessionHash) revokeSession(device.sessionHash);
  const current = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  if (current?.id === device.id) deleteCookie(c, DEVICE_COOKIE, { path: '/' });
  audit(userId, 'device_revoke', 'ok', deviceRef(device));
  return c.json({ ok: true });
});

macControlApi.get('/audit', (c) => c.json({ entries: recentAudit(c.get('user').id, Number(c.req.query('limit')) || 20) }));

macControlApi.put('/preferences', async (c) => {
  const userId = c.get('user').id;
  const body = await c.req.json().catch(() => null) as { offlinePolicy?: unknown } | null;
  if (body?.offlinePolicy !== 'wait' && body?.offlinePolicy !== 'cloud') return c.json({ error: 'Choose wait or cloud.' }, 400);
  const prefs = setMacPreferences(userId, { offlinePolicy: body.offlinePolicy as OfflinePolicy });
  audit(userId, 'offline_policy', 'ok', null, body.offlinePolicy as string);
  return c.json(prefs);
});

// ---------- status ----------

macControlApi.get('/status', (c) => {
  const userId = c.get('user').id;
  const current = deviceByCredential(getCookie(c, DEVICE_COOKIE));
  const device = current && current.userId === userId && !current.revokedAt ? current : null;
  const info = nativeLocal.deviceInfo(userId);
  const enabled = localAccess(userId).enabled;
  const granted = localGrant(userId).granted && nativeLocal.pairingInfo(userId).paired;
  const halt = nativeLocal.haltState(userId);
  const prefs = macPreferences(userId);
  const bridge = cliStatus(userId) as { runtime: string; connected?: boolean; device?: string | null };
  return c.json({
    granted, enabled: granted, selected: enabled ? 'mac' : 'cloud',
    remoteControl: nativeLocal.remoteControlAllowed(userId),
    linked: !!device,
    device: device ? publicDevice(device, device.id) : null,
    mac: {
      granted, enabled: granted,
      selected: enabled,
      paired: nativeLocal.pairingInfo(userId).paired,
      online: !!info,
      remoteControl: nativeLocal.remoteControlAllowed(userId),
      name: info?.name ?? localGrant(userId).name,
      width: info?.width ?? null,
      height: info?.height ?? null,
      stopped: halt ? { by: halt.by, at: halt.at } : null,
      controller: controllerName(userId),
      activity: nativeLocal.agentActivity(userId),
    },
    cli: { onMac: prefs.cliOnMac, connected: bridge.runtime === 'bridge' && !!bridge.connected, device: bridge.device ?? null },
    offlinePolicy: prefs.offlinePolicy,
  });
});

// ---------- relay (linked devices only) ----------

const relay = new Hono<Vars>();
relay.use('*', requireDevice);

relay.post('/takeover/done', async (c) => {
  const userId = c.get('user').id;
  const blocked = macReady(c); if (blocked) return blocked;
  const { finishTakeover } = await import('../agent/takeover.js');
  const resumed: { id: string; name: string }[] = [];
  for (const bot of agentBots(userId)) {
    const result = await finishTakeover(bot.id, undefined, 'mac');
    if (result.resolved.length) resumed.push(bot);
  }
  audit(userId, 'takeover_done', 'ok', deviceRef(c.get('device')), `${resumed.length} bots resumed`);
  return c.json({ resumed });
});

relay.get('/apps', async (c) => {
  const userId = c.get('user').id;
  const blocked = macReady(c); if (blocked) return blocked;
  try {
    const result = await nativeLocal.deviceCall<{ running?: string[]; installed?: string[] }>(userId, 'list_apps', { botId: nativeLocal.MAC_DESKTOP }, 20_000);
    audit(userId, 'list_apps', 'ok', deviceRef(c.get('device')));
    return c.json({ running: (result.running ?? []).slice(0, 200), installed: (result.installed ?? []).slice(0, 500) });
  } catch (e) { return failure(c, e); }
});

relay.post('/open-app', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const blocked = macReady(c); if (blocked) return blocked;
  const hit = limited(c, 'open', 'apps or pages opened', 'open_app'); if (hit) return hit;
  const app = safeAppName((await c.req.json().catch(() => null))?.app);
  if (!app) return c.json({ error: 'Choose an app from the list.' }, 400);
  try {
    await nativeLocal.deviceCall(userId, 'open_app', { botId: nativeLocal.MAC_DESKTOP, app }, 20_000);
    audit(userId, 'open_app', 'ok', deviceRef(device), app);
    noteInput(userId, device);
    return c.json({ ok: true });
  } catch (e) { audit(userId, 'open_app', 'failed', deviceRef(device), app); return failure(c, e); }
});

relay.post('/open-url', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const blocked = macReady(c); if (blocked) return blocked;
  const hit = limited(c, 'open', 'apps or pages opened', 'open_url'); if (hit) return hit;
  const url = safeUrl((await c.req.json().catch(() => null))?.url);
  if (!url) return c.json({ error: 'Enter a web address that starts with http or https.' }, 400);
  try {
    await nativeLocal.deviceCall(userId, 'open', { botId: nativeLocal.MAC_DESKTOP, url: url.href }, 30_000);
    audit(userId, 'open_url', 'ok', deviceRef(device), url.host);
    noteInput(userId, device);
    return c.json({ ok: true });
  } catch (e) { audit(userId, 'open_url', 'failed', deviceRef(device), url.host); return failure(c, e); }
});

relay.post('/input', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const blocked = macReady(c); if (blocked) return blocked;
  const hit = limited(c, 'input', 'input events'); if (hit) return hit;
  const info = nativeLocal.deviceInfo(userId);
  const mapped = mapInput(await c.req.json().catch(() => null), { width: info?.width || 1280, height: info?.height || 800 });
  if (!mapped) return c.json({ error: 'Unsupported input.' }, 400);
  try {
    await nativeLocal.deviceCall(userId, mapped.method, { botId: nativeLocal.MAC_DESKTOP, ...mapped.params }, 20_000);
    noteInput(userId, device);
    return c.json({ ok: true });
  } catch (e) { return failure(c, e); }
});

relay.get('/runs', (c) => {
  const userId = c.get('user').id;
  const active = new Set(nativeLocal.agentActivity(userId).map(a => a.botId));
  const bots = agentBots(userId);
  return c.json({ bots: bots.map(b => ({ id: b.id, name: b.name, running: getLive(b.id).isRunning, onMac: active.has(b.id) })) });
});

/** Ask a Bot to do something; with the Mac selected, its computer is this Mac. */
relay.post('/runs', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  if (!nativeLocal.remoteControlAllowed(userId)) return c.json({ error: 'remote_off', code: 'remote_off' }, 409);
  if (nativeLocal.haltState(userId)) return c.json({ error: 'Control was stopped on your Mac.', code: 'mac_stopped' }, 409);
  if (!localAccess(userId).enabled) return c.json({ error: 'Select your Mac for agent runs first.', code: 'computer_changed' }, 409);
  const hit = limited(c, 'run', 'tasks started', 'run_start'); if (hit) return hit;
  const body = await c.req.json().catch(() => null) as { botId?: unknown; text?: unknown; submissionId?: unknown } | null;
  // One key per Start tap (reused on retry), like the main message route: a retried request never enqueues twice.
  const submissionId = body?.submissionId;
  if (typeof submissionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(submissionId)) return c.json({ error: 'Invalid submission ID.', code: 'invalid_submission' }, 400);
  const bot = typeof body?.botId === 'string' ? agentBots(userId, body.botId)[0] : undefined;
  if (!bot) return c.json({ error: 'not found' }, 404);
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > 32_000) return c.json({ error: 'Write what the Bot should do.' }, 400);
  let created = false;
  try {
    const receipt = acceptMessage(userId, bot.id, submissionId, text, () => {
      created = true;
      const row = appendRow(bot.id, 'message', { type: 'message', role: 'user', text });
      return { row, jobIds: [enqueue(bot.id, { type: 'user', text })] };
    });
    if (created) {
      emitBot(bot.id);
      audit(userId, 'run_start', 'ok', deviceRef(device), bot.name.slice(0, 80));
    }
    return c.json({ ok: true, jobIds: receipt.jobIds, replayed: !created });
  } catch (error) {
    if (error instanceof SubmissionConflict) return c.json({ error: error.message, code: 'submission_conflict' }, 409);
    if (error instanceof JobCapacityError) {
      c.header('Retry-After', '5');
      return c.json({ error: error.message, code: 'chat_capacity', retryable: true }, 429);
    }
    throw error;
  }
});

relay.post('/runs/:botId/stop', (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const bot = db.prepare('SELECT id, name FROM bots WHERE id=? AND user_id=?').get(c.req.param('botId'), userId) as { id: string; name: string } | undefined;
  if (!bot) return c.json({ error: 'not found' }, 404);
  interrupt(bot.id, undefined, 'user');
  audit(userId, 'run_stop', 'ok', deviceRef(device), bot.name.slice(0, 80));
  return c.json({ ok: true });
});

/**
 * Stop: the same effect as Control+Option+Command+Esc on the Mac. Every running task stops, every
 * live control session ends, and the Mac refuses input until the user reconnects on the Mac.
 * Always allowed (never rate limited), and works even when the Mac is offline.
 */
relay.post('/stop', (c) => {
  const userId = c.get('user').id, device = c.get('device');
  nativeLocal.halt(userId, { by: 'phone', name: device.name, at: Date.now() });
  nativeLocal.deviceEvent(userId, { event: 'halt', by: 'phone', name: device.name });
  endControl(userId, null, 'Stopped from your phone');
  const stopped = interruptAll(userId);
  audit(userId, 'stop', 'ok', deviceRef(device), `${stopped} task${stopped === 1 ? '' : 's'} stopped`);
  return c.json({ ok: true, stopped });
});

// ---------- the Mac's own Claude and Codex plans ----------

relay.get('/cli', async (c) => {
  const userId = c.get('user').id;
  const prefs = macPreferences(userId);
  const bridge = cliStatus(userId) as Record<string, unknown>;
  let mac: unknown = null, error: string | null = null;
  if (localGrant(userId).granted && nativeLocal.companionConnected(userId) && !nativeLocal.haltState(userId)) {
    try { mac = await nativeLocal.deviceCall(userId, 'cli.status', { botId: nativeLocal.MAC_DESKTOP }, 25_000); }
    catch (e) { error = e instanceof Error ? e.message.slice(0, 200) : 'Could not read CLI status.'; }
  } else error = 'Your Mac is offline.';
  return c.json({ onMac: prefs.cliOnMac, bridge: { runtime: bridge.runtime, connected: bridge.connected ?? false, device: bridge.device ?? null, providers: bridge.providers ?? null, selected: bridge.selected ?? null }, mac, error });
});

relay.post('/cli', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== 'boolean') return c.json({ error: 'Invalid request.' }, 400);
  setMacPreferences(userId, { cliOnMac: body.enabled });
  if (body.enabled) {
    const blocked = macReady(c); if (blocked) return blocked;
    const ok = await connectMacBridge(userId);
    audit(userId, 'cli_connect', ok ? 'ok' : 'failed', deviceRef(device));
    if (!ok) return c.json({ error: 'Your Mac app needs an update to run Claude Code or Codex for Swarm.' }, 409);
  } else {
    nativeLocal.deviceEvent(userId, { event: 'cli-bridge', stop: true });
    revokeCliPairing(userId);
    disconnectCli(userId);
    await registerCompanion('cli');
    audit(userId, 'cli_disconnect', 'ok', deviceRef(device));
  }
  return c.json({ ok: true, onMac: body.enabled });
});

/** Opens the CLI's own official sign-in on the Mac (Terminal). Swarm never sees the plan's credentials. */
relay.post('/cli/login', async (c) => {
  const userId = c.get('user').id, device = c.get('device');
  const blocked = macReady(c); if (blocked) return blocked;
  const hit = limited(c, 'open', 'sign-in attempts', 'cli_login'); if (hit) return hit;
  const provider = (await c.req.json().catch(() => null))?.provider;
  if (provider !== 'claude' && provider !== 'codex') return c.json({ error: 'Choose Claude Code or Codex.' }, 400);
  try {
    await nativeLocal.deviceCall(userId, 'cli.login', { botId: nativeLocal.MAC_DESKTOP, provider }, 20_000);
    audit(userId, 'cli_login', 'ok', deviceRef(device), provider);
    return c.json({ ok: true });
  } catch (e) { audit(userId, 'cli_login', 'failed', deviceRef(device), provider); return failure(c, e); }
});

macControlApi.route('/', relay);

// ---------- full desktop viewer (/api/bots/__desktop/screen) ----------

/**
 * Authorize a full-desktop viewer socket for the signed-in account's own, unrevoked device.
 * Returns the device, or a refusal reason. Origin and sec-fetch-site are checked by the caller.
 */
export function authorizeDesktopViewer(userId: string, cookieHeader: string | undefined, mode: 'watch' | 'control'): { device: ControlDevice } | { refuse: string } {
  const credential = cookieHeader?.split(/;\s*/).find(p => p.startsWith(`${DEVICE_COOKIE}=`))?.slice(DEVICE_COOKIE.length + 1);
  const device = deviceByCredential(credential ? decodeURIComponent(credential) : null);
  if (!device) return { refuse: 'device_required' };
  if (device.userId !== userId) {
    audit(userId, 'cross_account', 'denied', null, 'device from another account');
    audit(device.userId, 'cross_account', 'denied', deviceRef(device), 'used while signed in to another account');
    return { refuse: 'wrong_account' };
  }
  if (device.revokedAt) return { refuse: 'device_revoked' };
  if (!nativeLocal.remoteControlAllowed(userId)) return { refuse: 'remote_off' };
  if (!localGrant(userId).granted || !nativeLocal.companionConnected(userId)) return { refuse: 'mac_offline' };
  if (nativeLocal.haltState(userId)) return { refuse: 'mac_stopped' };
  if (macRateLimit('session', userId, device.id)) { audit(userId, 'session_start', 'limited', deviceRef(device)); return { refuse: 'rate_limited' }; }
  audit(userId, 'session_start', 'ok', deviceRef(device), mode === 'control' ? 'take over' : 'watch');
  return { device };
}

/** Track a desktop viewer socket; returns the per-input check (device still valid, within limits). */
export function trackDesktopViewer(ws: WebSocket, userId: string, device: ControlDevice, mode: 'watch' | 'control'): () => boolean {
  let sockets = desktopSockets.get(userId);
  if (!sockets) desktopSockets.set(userId, sockets = new Map());
  sockets.set(ws, device.id);
  if (mode === 'control') {
    let devices = controllers.get(userId);
    if (!devices) controllers.set(userId, devices = new Map());
    let entry = devices.get(device.id);
    if (!entry) devices.set(device.id, entry = { name: device.name, sockets: new Set(), lastInput: Date.now() });
    entry.sockets.add(ws);
    announceController(userId);
  }
  ws.once('close', () => {
    sockets!.delete(ws);
    if (!sockets!.size) desktopSockets.delete(userId);
    controllers.get(userId)?.get(device.id)?.sockets.delete(ws);
    announceController(userId);
  });
  return () => {
    // Re-checked on every input event, not only at connect.
    const row = db.prepare('SELECT user_id, revoked_at FROM control_devices WHERE id=?').get(device.id) as { user_id: string; revoked_at: number | null } | undefined;
    if (!row || row.user_id !== userId || row.revoked_at) { try { ws.close(4403, 'This device was unlinked'); } catch { /* */ } return false; }
    if (!nativeLocal.remoteControlAllowed(userId)) { ws.close(4403, 'Remote control is off on your Mac'); return false; }
    if (macRateLimit('input', userId, device.id)) return false;
    noteInput(userId, device);
    return true;
  };
}

setDesktopViewerHandler((req, socket, head, userId, mode, wss) => {
  const granted = authorizeDesktopViewer(userId, req.headers.cookie, mode);
  if ('refuse' in granted) {
    if (granted.refuse === 'remote_off') { wss.handleUpgrade(req, socket, head, client => client.close(4403, 'Remote control is off on your Mac')); return; }
    socket.write(`HTTP/1.1 403 Forbidden\r\nX-Swarm-Refused: ${granted.refuse}\r\n\r\n`);
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    const close = () => client.close(4401, 'Session expired or revoked');
    const unsubscribe = onSessionRevoked(sessionHash(sessionFromCookie(req.headers.cookie) ?? ''), close);
    const timer = setInterval(() => { if (!userFromCookieHeader(req.headers.cookie)) close(); }, 15_000).unref();
    client.once('close', () => { clearInterval(timer); unsubscribe(); });
    const allowInput = trackDesktopViewer(client, userId, granted.device, mode);
    void nativeLocal.desktopViewer(client, userId, mode, { allowInput });
  });
});
