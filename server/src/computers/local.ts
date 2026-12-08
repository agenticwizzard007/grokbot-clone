import { keepViewerAlive } from './viewer-keepalive.js';
import { runSignal } from '../agent/run-scope.js';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { isTenant, tenantId } from '../deployment.js';
import { hub } from '../lib/hub.js';
import { getLive } from '../store.js';

// Loaded lazily: idle.ts imports the agent loop, which imports the provider index (keeps the static import graph acyclic).
const idle = () => import('../idle.js');
import { sha256, token as randomToken } from '../lib/ids.js';
import type { ComputerState, LibraryFile } from '../types.js';
import { ByteQueue, browserHandshake, jpegSize, jpegUpdate, msgLength, RFB_DESKTOP_SIZE, RFB_TIGHT, serverInit } from './rfb.js';
import { ComputerError, ComputerNotReady, type BotScreen, type BrowserResult, type ComputerProvider, type Shot } from './types.js';
import { BROWSER_TOOLS } from './browser-tools.js';
import { decodeCompanionFrame } from './frames.js';
import { localAccess, localGrant, confirmLocalConnection } from './local-access.js';
import { vmAllowed } from './vm-access.js';
import { currentUserId, withUsage } from '../usage-context.js';
import { assertLegacyWorkOpen, legacyWorkHeld } from '../security/legacy-work.js';

/**
 * Local computers: a Chrome browser on the user's own PC, driven through the companion
 * program (companion/swarm-companion.mjs). The companion connects *out* to this server
 * over a WebSocket and authenticates with a pairing token, so the PC needs no open ports.
 * Each Bot gets its own Chrome profile on the PC. There is no desktop and no shell.
 *
 * Full-desktop mode (COMPUTER_PROVIDER=desktop, companion started with --desktop): Bots instead use
 * the PC's real screen, mouse and keyboard, its default browser, and a shell. There is one desktop,
 * so one Bot at a time acts on it (see takeDesktop); the others wait their turn.
 *
 * Wire protocol (JSON text frames):
 *   companion -> server  {type:'hello', token, name, platform, version, headless, width, height}
 *   server -> companion  {type:'welcome'}                               (or close 4401 bad token)
 *   server -> companion  {id, method, params}                           request (params.botId)
 *   companion -> server  {id, result} | {id, error}                     response
 *   server -> companion  {method:'input', params}                       viewer input, no reply
 *   companion -> server  {event:'frame', botId, data}                   screencast JPEG (base64)
 *   companion -> server  {event:'browsers', bots:[botId...]}            which Bots have a browser open
 *   server -> companion  {event:'agent-activity', botId, name, active}  native Mac only: a Bot started or
 *                                                                       finished acting on the Mac (indicator)
 */

// Existing VM/browser tokens remain in the default scope. Native Macs use a separate channel.
for (const sql of [
  'ALTER TABLE companion_tokens ADD COLUMN vm_id TEXT',
  "ALTER TABLE companion_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'default'",
  'ALTER TABLE companion_tokens ADD COLUMN expires_at INTEGER',
]) { try { db.exec(sql); } catch { /* migrated */ } }

export interface MacHalt { by: 'mac' | 'phone'; name: string; at: number }
export interface DeviceHooks {
  hello?: (userId: string, info: { resume: boolean; halt: boolean; cli: boolean }) => void;
  event?: (userId: string, msg: Record<string, unknown>) => void;
  closed?: (userId: string) => void;
}
export interface ViewerOptions {
  selectionIndependent?: boolean;
  /** Checked on every input event; false drops the event (and the caller may close the socket). */
  allowInput?: () => boolean;
}


function createLocalBackend(DEVICE: boolean) {
const SCOPE = DEVICE ? 'native-local' : 'default';
/** Bots use the PC's full desktop and a shell (COMPUTER_PROVIDER=desktop). */
const DESKTOP = DEVICE || env.localDesktop;
/** Isolated tenants run one virtual screen per Bot. */
const TENANT_MULTI = !DEVICE && isTenant && env.computerProvider === 'local';
/** Cloud VMs (one screen per Bot) for accounts on VM_ALLOWED_USERS; everyone else keeps the PC companion. */
const VM_MODE = !DEVICE && env.computerProvider === 'cloudvm';
/** Does this account's companion run one screen per Bot (a cloud VM or an isolated tenant)? */
const multiFor = (userId: string | null | undefined) => {
  if (TENANT_MULTI) return true;
  if (!VM_MODE || !userId) return false;
  const c = companions.get(userId);
  return c ? c.multi : vmAllowed(userId);
};
const offline = (userId: string) => DEVICE
  ? "Your Mac is offline. Open the Swarm desktop app and start Mac Control. Actions will wait for your Mac; they will not move to a cloud computer."
  : multiFor(userId)
  ? "Your Bots' computer isn't running yet. It starts on its own; try again in a moment."
  : "Your PC isn't connected. Open Settings → Computer, then run the connect command on your PC.";

const PROTOCOL_VERSION = 1;

interface Frame { data: Buffer; width: number; height: number }

interface Companion {
  ws: WebSocket;
  userId: string;
  tokenHash: string;
  welcomeSent: boolean;
  welcomeAcknowledged: boolean;
  /** One screen per Bot (the cloud VM companion, --multi). */
  multi: boolean;
  device: { name: string; platform: string; version: string; headless: boolean; desktop: boolean; browser: boolean };
  remoteControl: boolean;
  width: number;
  height: number;
  nextId: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  /** botId -> last used (ms) for Bots with an open browser. */
  browsers: Map<string, number>;
  /** Cloud VM: botId -> last used, for Bots whose browser was closed while idle (logins kept; reopens on use). */
  closed: Map<string, number>;
  /** botId -> frame listeners (live viewers). */
  viewers: Map<string, Map<(f: Frame) => void, 'watch' | 'control'>>;
  onClose: Set<() => void>;
}

const companions = new Map<string, Companion>();
const companionWaiters = new Map<string, Set<() => void>>();
/** Why each companion connection ended (the last few per user), for logs and test diagnostics. */
interface CompanionClose { at: number; code: number; reason: string; by: string }
const companionCloses = new Map<string, CompanionClose[]>();
/** Who is ending a socket on this side, set just before the server closes or drops it. */
const closeCauses = new WeakMap<WebSocket, string>();

const safeBotId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);
/** The whole Mac screen for a phone controller; not a Bot, so never listed as a Bot's screen. */
const MAC_DESKTOP = '__desktop';
const botScreen = (id: string) => id !== MAC_DESKTOP;

// ---------- Stop latch (native Mac): a Stop from the Mac or a linked phone halts control ----------

db.exec(`CREATE TABLE IF NOT EXISTS mac_control_halts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL
)`);
const halts = {
  get: (userId: string): MacHalt | undefined => {
    if (!DEVICE) return undefined;
    const row = db.prepare('SELECT body FROM mac_control_halts WHERE user_id=?').get(userId) as { body: string } | undefined;
    return row ? JSON.parse(row.body) as MacHalt : undefined;
  },
  has: (userId: string) => DEVICE && !!db.prepare('SELECT 1 FROM mac_control_halts WHERE user_id=?').get(userId),
  set: (userId: string, value: MacHalt) => { if (DEVICE) db.prepare('INSERT OR REPLACE INTO mac_control_halts(user_id,body) VALUES (?,?)').run(userId, JSON.stringify(value)); },
  delete: (userId: string) => { if (DEVICE) db.prepare('DELETE FROM mac_control_halts WHERE user_id=?').run(userId); },
};
const HALTED = 'Control of your Mac was stopped. Choose Connect this Mac in the Swarm Mac app to continue.';
let hooks: DeviceHooks = {};

function state(userId: string): ComputerState {
  const c = companions.get(userId);
  return {
    status: c ? 'running' : 'absent',
    orgoId: null,
    error: null,
    screens: c ? [...c.browsers.keys()].filter(botScreen).map((botId) => ({ botId, screenId: 'browser' })) : [],
    provider: 'local',
    device: c ? { name: c.device.name, platform: c.device.platform } : null,
    desktop: DESKTOP,
  };
}

/** The computer state the UI sees; cloudvm.ts replaces it with the VM's own state. */
let stateOf: (userId: string) => ComputerState = state;
function setComputerStateSource(fn: (userId: string) => ComputerState) { stateOf = fn; }
const emitState = (userId: string) => {
  if (legacyWorkHeld(userId)) return;
  // Status emissions are background observations, not commands in a possibly revoked turn.
  withUsage({ userId, botId: null }, () => hub.emit(userId, { type: 'computer', state: stateOf(userId) }));
};

/** Is this user's companion (PC or cloud VM) connected right now? */
const companionConnected = (userId: string) => companions.has(userId);

/** Live host readiness, bound to this boot's default-scope token and the actual welcome exchange. */
function tenantCompanionReady(expectedTokenHash: string): boolean {
  if (!isTenant || DEVICE || !TENANT_MULTI) return false;
  const c = companions.get(tenantId);
  if (!c || c.ws.readyState !== WebSocket.OPEN || !c.welcomeAcknowledged || c.tokenHash !== expectedTokenHash || legacyWorkHeld(tenantId)) return false;
  return !!db.prepare('SELECT 1 FROM companion_tokens WHERE token_hash=? AND user_id=? AND scope=? AND (expires_at IS NULL OR expires_at>?)')
    .get(expectedTokenHash, tenantId, SCOPE, now());
}

/** Wait until the user's companion connects (a cloud VM finishing boot or resume). */
async function waitForCompanion(userId: string, timeoutMs: number): Promise<boolean> {
  if (companions.has(userId)) return true;
  return new Promise((resolve) => {
    let waiters = companionWaiters.get(userId);
    if (!waiters) companionWaiters.set(userId, (waiters = new Set()));
    const finish = () => {
      clearTimeout(timer);
      waiters.delete(finish);
      if (!waiters.size) companionWaiters.delete(userId);
      resolve(companions.has(userId));
    };
    const timer = setTimeout(finish, timeoutMs);
    waiters.add(finish);
  });
}

/** Disconnect a user's companion now (its VM was frozen or deleted, so it can't answer a close handshake). */
function dropCompanion(userId: string, reason = 'computer stopped') {
  const c = companions.get(userId);
  if (c) {
    console.log(`[local] dropping companion user=${userId}: ${reason}`);
    closeCauses.set(c.ws, `server dropped it (${reason})`);
    forget(c);
    c.ws.terminate();
  }
  for (const finish of [...companionWaiters.get(userId) ?? []]) finish();
  emitState(userId);
}

// Invalidate immediately, before the asynchronous WebSocket close handshake completes.
function forget(c: Companion) {
  if (companions.get(c.userId) === c) { companions.delete(c.userId); clearActivity(c.userId); }
  for (const p of c.pending.values()) { clearTimeout(p.timer); p.reject(new ComputerError('Your computer disconnected or access was revoked.', 503)); }
  c.pending.clear();
  for (const fn of [...c.onClose]) fn();
  c.onClose.clear();
}

function need(userId: string, ErrorType = ComputerError): Companion {
  assertLegacyWorkOpen(userId);
  const c = companions.get(userId);
  if ((DEVICE && !localGrant(userId).granted) || !c || c.ws.readyState !== WebSocket.OPEN) throw new ErrorType(offline(userId), 409);
  if (DEVICE && halts.has(userId)) throw new ErrorType(HALTED, 409);
  return c;
}

function call<T = any>(userId: string, method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
  let c: Companion;
  try { c = need(userId); } catch (e) { return Promise.reject(e); }
  const signal = runSignal();
  signal?.throwIfAborted();
  const id = ++c.nextId;
  const dispatched = performance.now();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      c.pending.delete(id);
      clean();
      reject(new ComputerError(`Your PC didn't respond in time (${method}).`, 504));
    }, timeoutMs);
    const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const abort = () => {
      if (!c.pending.delete(id)) return;
      clean();
      try { c.ws.send(JSON.stringify({ method: 'cancel', params: { id } })); } catch { /* disconnected */ }
      reject(signal!.reason);
    };
    c.pending.set(id, { resolve: value => {
      clean();
      if (!DEVICE && c.multi && (method === 'browser' || method === 'screenshot') && value && typeof value === 'object') {
        const phases = Object.fromEntries(Object.entries(value.timing ?? {}).filter(([key, value]) => /^[A-Za-z]+Ms$/.test(key) && typeof value === 'number' && Number.isFinite(value)));
        const timing = { ...phases, serverRoundTripMs: performance.now() - dispatched, responseBytes: Buffer.byteLength(JSON.stringify(value)) };
        value.timing = timing;
        // Metrics only: never URLs, arguments, page text, credentials or account identifiers.
        if (process.env.SWARM_BROWSER_TIMING === '1') console.log('[browser-timing]', JSON.stringify({ method, tool: BROWSER_TOOLS.find(t => t.name === params.tool)?.name, timing }));
      }
      resolve(value);
    }, reject: error => { clean(); reject(error); }, timer });
    signal?.addEventListener('abort', abort, { once: true });
    c.ws.send(JSON.stringify({ id, method, params }));
  });
}

function notify(userId: string, method: string, params: Record<string, unknown>) {
  try { need(userId).ws.send(JSON.stringify({ method, params })); } catch { /* revoked or offline */ }
}

function touch(userId: string, botId: string) {
  const c = companions.get(userId);
  if (!c || !botScreen(botId)) return;
  const had = c.browsers.has(botId);
  c.browsers.set(botId, now());
  c.closed.delete(botId);
  if (!had) emitState(userId);
}

// ---------- pairing ----------

/** Create a pairing token for the user's PC. Only its hash is stored. */
function createPairing(userId: string, vmId: string | null = null): string {
  const t = `swc_${randomToken()}`;
  db.prepare('INSERT INTO companion_tokens(token_hash,user_id,created_at,vm_id,scope,expires_at) VALUES (?,?,?,?,?,?)')
    .run(sha256(t), userId, now(), vmId, SCOPE, DEVICE ? now() + 10 * 60_000 : null);
  return t;
}

/** Revoke a cloud VM's tokens (the VM is being destroyed or replaced). */
function revokeVmTokens(vmId: string) {
  db.prepare('DELETE FROM companion_tokens WHERE vm_id=? AND scope=?').run(vmId, SCOPE);
}

/** Revoke every pairing token for the user and disconnect their PC. */
function revokePairings(userId: string): number {
  const n = db.prepare('DELETE FROM companion_tokens WHERE user_id=? AND scope=?').run(userId, SCOPE).changes;
  const c = companions.get(userId);
  if (c) { forget(c); c.ws.close(4401, 'pairing revoked'); }
  holders.delete(userId);
  clearActivity(userId);
  emitState(userId);
  return n;
}

function pairingInfo(userId: string) {
  const r = db.prepare('SELECT COUNT(*) n, MAX(last_seen_at) seen FROM companion_tokens WHERE user_id=? AND scope=? AND (expires_at IS NULL OR expires_at>?)').get(userId, SCOPE, now()) as any;
  return { paired: r.n > 0, lastSeenAt: r.seen ?? null };
}

// ---------- companion connections ----------

function attachCompanionSocket(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== (DEVICE ? '/api/companion/local' : '/api/companion')) return;
    wss.handleUpgrade(req, socket, head, (ws) => onCompanion(ws));
  });
}

function onCompanion(ws: WebSocket) {
  let comp: Companion | null = null;
  let alive = true;
  const helloTimer = setTimeout(() => ws.close(4400, 'expected hello'), 10_000);
  const ping = setInterval(() => {
    if (!alive) { closeCauses.set(ws, 'server ended it: no pong or message for 25 s'); return ws.terminate(); }
    alive = false;
    try { ws.ping(); } catch { /* closing */ }
  }, 25_000);
  ws.on('pong', () => { alive = true; });

  const frame = (botId: string, data: Buffer) => {
    const subs = comp?.viewers.get(botId);
    if (!comp || !subs?.size) return;
    const size = jpegSize(data) ?? { width: comp.width, height: comp.height };
    for (const fn of subs.keys()) fn({ data, ...size });
  };
  ws.on('message', (raw, isBinary) => {
    alive = true;
    if (isBinary) {
      if (!comp) return ws.close(4400, 'expected hello');
      const decoded = decodeCompanionFrame(Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw));
      if (decoded) frame(decoded.botId, decoded.jpeg);
      return;
    }
    let msg: any;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!comp) {
      if (msg?.type !== 'hello' || typeof msg.token !== 'string') return ws.close(4400, 'expected hello');
      const hash = sha256(msg.token);
      const row = db.prepare('SELECT user_id, vm_id FROM companion_tokens WHERE token_hash=? AND scope=? AND (expires_at IS NULL OR expires_at>?)').get(hash, SCOPE, now()) as any;
      if (isTenant && row?.user_id !== tenantId) return ws.close(4401, 'invalid token');
      if (!row || legacyWorkHeld(row.user_id) || (DEVICE && !localGrant(row.user_id).granted)) return ws.close(4401, 'invalid token');
      if (DEVICE && (msg.mode !== 'desktop' || msg.desktop !== true || !String(msg.platform).startsWith('darwin'))) return ws.close(4403, 'This pairing requires the Swarm Mac desktop companion.');
      clearTimeout(helloTimer);
      // A VM's own token (or an account on the VM allowlist) needs the VM companion; other accounts connect a PC.
      const multi = TENANT_MULTI || (VM_MODE && (!!row.vm_id || vmAllowed(row.user_id)));
      if (multi && msg.mode !== 'multi') return ws.close(4403, 'This Swarm runs Bots on cloud VMs; only the VM companion (--multi) can connect.');
      if (!multi && msg.mode === 'multi') return ws.close(4403, 'This Swarm does not use cloud VMs; start the companion without --multi.');
      if (DESKTOP && msg.desktop !== true) return ws.close(4403, 'This Swarm gives Bots your full desktop. Update the companion and start it with --desktop.');
      db.prepare('UPDATE companion_tokens SET last_seen_at=?, expires_at=NULL WHERE token_hash=?').run(now(), hash);
      // One PC per user: a new connection replaces the old one.
      const old = companions.get(row.user_id);
      if (old) { closeCauses.set(old.ws, 'server replaced it with a newer connection'); forget(old); old.ws.close(4409, 'replaced by a newer connection'); }
      comp = {
        ws,
        userId: row.user_id,
        tokenHash: hash,
        welcomeSent: false,
        welcomeAcknowledged: false,
        multi,
        device: {
          name: String(msg.name ?? 'My PC').slice(0, 80),
          platform: String(msg.platform ?? '').slice(0, 40),
          version: String(msg.version ?? '').slice(0, 20),
          headless: msg.headless !== false,
          desktop: msg.desktop === true,
          browser: msg.capabilities?.browser === true,
        },
        remoteControl: msg.remoteControl !== false,
        width: Number(msg.width) || 1280,
        height: Number(msg.height) || 800,
        nextId: 0,
        pending: new Map(),
        browsers: new Map(),
        closed: new Map(),
        viewers: new Map(),
        onClose: new Set(),
      };
      companions.set(row.user_id, comp);
      for (const finish of companionWaiters.get(row.user_id) ?? []) finish();
      const registered = comp;
      ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, binaryFrames: true, mode: comp.multi ? 'multi' : DESKTOP ? 'desktop' : 'browser' }), error => {
        if (error) { forget(registered); ws.terminate(); return; }
        registered.welcomeSent = true;
      });
      console.log(`[local] PC connected user=${row.user_id} name="${comp.device.name}" platform=${comp.device.platform} headless=${comp.device.headless}`);
      if (DEVICE) {
        confirmLocalConnection(row.user_id, comp.device.name);
        // An automatic relaunch (resume:false) never lifts a Stop; the user's own Connect on the Mac does.
        const resume = msg.resume !== false;
        if (resume) halts.delete(row.user_id);
        hooks.hello?.(row.user_id, { resume, halt: msg.capabilities?.halt === true, cli: msg.capabilities?.cli === true });
      }
      emitState(row.user_id);
      return;
    }
    if (companions.get(comp.userId) !== comp) return;
    // A companion that just woke from a pause (or saw its timers run late) asks whether this connection still works.
    if (msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong', id: typeof msg.id === 'number' ? msg.id : null })); } catch { /* closing */ }
      return;
    }
    if (DEVICE && msg.type === 'remote-control' && typeof msg.allowed === 'boolean') {
      comp.remoteControl = msg.allowed;
      hooks.event?.(comp.userId, { event: 'remote-control', allowed: msg.allowed });
      emitState(comp.userId);
    } else if (typeof msg.id === 'number') {
      const p = comp.pending.get(msg.id);
      if (!p) return;
      comp.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new ComputerError(String(msg.error).slice(0, 500), 502));
      else p.resolve(msg.result ?? {});
    } else if (msg.event === 'frame' && typeof msg.botId === 'string' && typeof msg.data === 'string') {
      frame(msg.botId, Buffer.from(msg.data, 'base64'));
    } else if (DEVICE && msg.event === 'stopped') {
      // The user pressed Stop on the Mac (indicator button or Control+Option+Command+Esc).
      halts.set(comp.userId, { by: 'mac', name: comp.device.name, at: now() });
      hooks.event?.(comp.userId, { event: 'stopped', reason: String(msg.reason ?? 'local').slice(0, 20) });
    } else if (msg.event === 'browsers' && Array.isArray(msg.bots)) {
      // The real companion sends its browser inventory only after accepting welcome.
      // No persistent readiness file can survive disconnect, replacement or token revocation.
      if (comp.welcomeSent && msg.bots.every((id: unknown) => typeof id === 'string' && safeBotId(id))) comp.welcomeAcknowledged = true;
      const open = new Set(msg.bots.filter((b: unknown) => typeof b === 'string'));
      for (const b of [...comp.browsers.keys()]) if (!open.has(b)) comp.browsers.delete(b);
      for (const b of open as Set<string>) if (!comp.browsers.has(b)) comp.browsers.set(b, now());
      // Companions 1.6.2+: Bots whose browser closed while idle, with when they last used it.
      comp.closed = new Map((Array.isArray(msg.closed) ? msg.closed : [])
        .filter((c: any) => c && typeof c.botId === 'string' && safeBotId(c.botId) && !open.has(c.botId) && Number.isFinite(c.lastUsedAt))
        .map((c: any) => [c.botId, Number(c.lastUsedAt)] as [string, number]));
      emitState(comp.userId);
    }
  });

  ws.on('close', (code, reasonBuffer) => {
    clearTimeout(helloTimer);
    clearInterval(ping);
    if (!comp) return;
    const reason = String(reasonBuffer ?? '').slice(0, 120);
    const by = closeCauses.get(ws) ?? (code >= 4000 ? 'the server closed it' : code === 1006 ? 'connection lost without a close frame (the companion process ended or the network dropped)' : 'the companion closed it');
    const closes = companionCloses.get(comp.userId) ?? [];
    closes.push({ at: Date.now(), code, reason, by });
    companionCloses.set(comp.userId, closes.slice(-10));
    console.log(`[local] companion disconnected user=${comp.userId} code=${code}${reason ? ` reason="${reason}"` : ''}: ${by}`);
    const wasCurrent = companions.get(comp.userId) === comp;
    forget(comp);
    if (wasCurrent) { emitState(comp.userId); if (DEVICE) hooks.closed?.(comp.userId); }
  });
  ws.on('error', () => { /* close follows */ });
}

// ---------- live viewer: an RFB server fed by the browser's screencast ----------

async function viewer(client: WebSocket, userId: string, botId: string, mode: 'watch' | 'control', options: ViewerOptions = {}) {
  keepViewerAlive(client);
  let comp: Companion;
  try { comp = need(userId); } catch { client.close(1011, 'Your computer is offline'); return; }
  if (DEVICE && !comp.remoteControl) { client.close(4403, 'Remote control is off on your Mac'); return; }
  const revision = localAccess(userId).revision;
  const fromClient = new ByteQueue();
  let ready = false;
  let pending = Buffer.alloc(0);
  let fbW = comp.width;
  let fbH = comp.height;
  let tight = false;
  let resizable = false;
  let wantUpdate = false;
  let fresh = false;
  let latest: Frame | null = null;
  let closed = false;
  let prevMask = 0;
  let lastPress = { t: 0, x: -99, y: -99, count: 0 };
  let lastMove = 0;

  const send = (b: Buffer) => { if (client.readyState === WebSocket.OPEN) client.send(b); };
  const input = (params: Record<string, unknown>) => {
    if (closed || client.readyState !== WebSocket.OPEN || companions.get(userId) !== comp || (!options.selectionIndependent && botId !== MAC_DESKTOP && localAccess(userId).revision !== revision)) return;
    if (DEVICE && halts.has(userId)) return;
    if (options.allowInput && !options.allowInput()) return;
    touch(userId, botId);
    notify(userId, 'input', { botId, ...params, width: fbW, height: fbH });
  };

  let sendingFrame = false;
  const flush = () => {
    if (!wantUpdate || !fresh || !latest || !tight || sendingFrame || client.readyState !== WebSocket.OPEN) return;
    const f = latest;
    const resize = (f.width !== fbW || f.height !== fbH) && resizable;
    if (resize) { fbW = f.width; fbH = f.height; }
    wantUpdate = false;
    fresh = false;
    sendingFrame = true;
    client.send(jpegUpdate(f.data, f.width, f.height, resize), () => { sendingFrame = false; flush(); });
  };
  const onFrame = (f: Frame) => { latest = f; fresh = true; flush(); };

  let counted = false;
  const viewerMode = (subs: Map<(f: Frame) => void, 'watch' | 'control'>) => [...subs.values()].includes('control') ? 'control' : 'watch';
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (counted) void idle().then((m) => m.viewerClosed(userId));
    fromClient.close(new Error('closed'));
    const subs = comp.viewers.get(botId);
    const previousMode = subs && viewerMode(subs);
    subs?.delete(onFrame);
    if (subs && !subs.size) {
      comp.viewers.delete(botId);
      if (companions.get(userId) === comp) call(userId, 'screencast.stop', { botId }, 10_000).catch(() => {});
    } else if (subs && viewerMode(subs) !== previousMode && companions.get(userId) === comp) {
      call(userId, 'screencast.start', { botId, mode: viewerMode(subs) }, 10_000).catch(() => {});
    }
    comp.onClose.delete(onCompanionGone);
  };
  const onCompanionGone = () => { try { client.close(1011, 'Your PC disconnected'); } catch { /* */ } cleanup(); };
  comp.onClose.add(onCompanionGone);

  const pointer = (mask: number, x: number, y: number) => {
    const buttons = (mask & 1 ? 1 : 0) | (mask & 4 ? 2 : 0) | (mask & 2 ? 4 : 0);
    if (mask & 8 && !(prevMask & 8)) input({ kind: 'wheel', x, y, deltaY: -120 });
    if (mask & 16 && !(prevMask & 16)) input({ kind: 'wheel', x, y, deltaY: 120 });
    const changed = (mask ^ prevMask) & 7;
    for (const [bit, button] of [[1, 'left'], [2, 'middle'], [4, 'right']] as const) {
      if (!(changed & bit)) continue;
      const down = !!(mask & bit);
      if (down) {
        const t = Date.now();
        const again = t - lastPress.t < 400 && Math.abs(x - lastPress.x) < 6 && Math.abs(y - lastPress.y) < 6;
        lastPress = { t, x, y, count: again ? Math.min(lastPress.count + 1, 3) : 1 };
      }
      input({ kind: 'mouse', type: down ? 'mousePressed' : 'mouseReleased', x, y, button, buttons, clickCount: lastPress.count });
    }
    if (!changed && !(mask & 24)) {
      const t = Date.now();
      if (buttons || t - lastMove > 30) { lastMove = t; input({ kind: 'mouse', type: 'mouseMoved', x, y, button: 'none', buttons }); }
    }
    prevMask = mask;
  };

  const handle = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (!pending.length) return;
      const len = msgLength(pending);
      if (len === -1) { client.close(1003, 'unsupported message'); return; }
      if (len === 0 || pending.length < len) return;
      const m = pending.subarray(0, len);
      pending = pending.subarray(len);
      switch (m[0]) {
        case 2: { // SetEncodings
          const encs: number[] = [];
          for (let i = 0; i < m.readUInt16BE(2); i++) encs.push(m.readInt32BE(4 + 4 * i));
          tight = encs.includes(RFB_TIGHT);
          resizable = encs.includes(RFB_DESKTOP_SIZE);
          if (!tight) client.close(1003, 'viewer must support Tight encoding');
          break;
        }
        case 3: // FramebufferUpdateRequest
          wantUpdate = true;
          if (m[1] === 0) fresh = true; // non-incremental: resend the current frame
          flush();
          break;
        case 4: // KeyEvent
          if (mode === 'control') input({ kind: 'key', down: m[1] === 1, keysym: m.readUInt32BE(4) });
          break;
        case 5: // PointerEvent
          if (mode === 'control') pointer(m[1], m.readUInt16BE(2), m.readUInt16BE(4));
          break;
        default: // SetPixelFormat, ClientCutText, fences...: not needed for JPEG frames
          break;
      }
    }
  };

  client.on('message', (data: Buffer) => { if (!ready) fromClient.push(Buffer.from(data)); else handle(Buffer.from(data)); });
  client.on('close', cleanup);

  try {
    // Watching never opens a Bot's browser (closed while idle, or never opened): only the Bot's own use does.
    // A replacement companion has not reported its open browsers yet. Do not call that sleep.
    if (comp.multi && !comp.welcomeAcknowledged) {
      client.close(1013, 'Reconnecting to the computer.');
      cleanup();
      return;
    }
    if (comp.multi && !comp.browsers.has(botId)) {
      // 4410, not 4404: the computer is awake, only this Bot's browser is closed.
      try { client.close(4410, "This Bot's browser is closed. It opens again when the Bot uses it."); } catch { /* */ }
      cleanup();
      return;
    }
    // A connected VM can still have a cold desktop. Attach Playwright to its visible Chrome
    // before exposing the screen; listing tabs preserves the user's current page and form state.
    if (comp.multi) {
      const browser = await call<BrowserResult>(userId, 'browser', { botId, tool: 'browser_tabs', args: { action: 'list' }, viewer: true }, 90_000);
      if (browser.isError) throw new ComputerError('Chrome could not get ready. Reconnect to try again.');
    }
    if (closed) return;
    // Open (or reuse) the Bot's browser and grab a first frame before the client asks for one.
    const first = await call<{ data: string }>(userId, 'screenshot', { botId, viewer: true }, 45_000);
    if (closed) return;
    touch(userId, botId);
    const data = Buffer.from(first.data, 'base64');
    const size = jpegSize(data) ?? { width: comp.width, height: comp.height };
    latest = { data, ...size };
    fresh = true;
    fbW = size.width;
    fbH = size.height;
    await browserHandshake(fromClient, send, serverInit(fbW, fbH, comp.multi ? 'Bot screen' : botId === MAC_DESKTOP ? comp.device.name : `${comp.device.name} ${DESKTOP ? 'desktop' : 'browser'}`));
    ready = true;
    void idle().then((m) => m.viewerOpened(userId));
    counted = true;
    handle(fromClient.takeAll());
    let subs = comp.viewers.get(botId);
    if (!subs) { subs = new Map(); comp.viewers.set(botId, subs); }
    const firstViewer = subs.size === 0;
    const previousMode = viewerMode(subs);
    subs.set(onFrame, mode);
    if (firstViewer || viewerMode(subs) !== previousMode) await call(userId, 'screencast.start', { botId, mode: viewerMode(subs) }, 20_000);
  } catch (e: any) {
    if (!closed) {
      console.warn('[local] viewer failed', e?.message ?? e);
      try { client.close(1011, String(e?.message ?? e).slice(0, 120)); } catch { /* */ }
    }
    cleanup();
  }
}

// ---------- the provider ----------

const filesRoot = (botId: string) => {
  if (!safeBotId(botId)) throw new ComputerError('bad bot id', 400);
  return path.join(env.filesDir, botId);
};

function inside(root: string, rel: string) {
  const p = path.resolve(root, rel);
  if (p !== root && !p.startsWith(root + path.sep)) throw new ComputerError('bad path', 400);
  return p;
}

/** Library files copied to the Mac travel inside one WebSocket message (base64), so keep them modest. */
const MAX_COPY_BYTES = 10 * 1024 * 1024;

const toShot = (r: { data: string; width?: number; height?: number }): Shot => {
  const data = Buffer.from(r.data, 'base64');
  const size = jpegSize(data);
  return { image: r.data, mime: 'image/jpeg', width: size?.width ?? r.width ?? 1280, height: size?.height ?? r.height ?? 800 };
};

// ---------- full desktop: one screen for every Bot, so one Bot at a time ----------

/** How long a Bot keeps the desktop after its last action while its turn is still running. */
const HOLD_MS = 60_000;
const WAIT_MS = 120_000;
const holders = new Map<string, { botId: string; until: number }>();

const botName = (botId: string) => (db.prepare('SELECT name FROM bots WHERE id=?').get(botId) as { name: string } | undefined)?.name ?? 'Another Bot';

/** Wait until no other Bot is using the desktop, then hold it. */
async function takeDesktop(userId: string, botId: string) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    runSignal()?.throwIfAborted();
    need(userId);
    const h = holders.get(userId);
    if (!h || h.botId === botId || h.until < Date.now() || !getLive(h.botId).isRunning) {
      holders.set(userId, { botId, until: Date.now() + HOLD_MS });
      return;
    }
    if (Date.now() > deadline) throw new ComputerError(`${botName(h.botId)} is using the desktop right now. Try again in a minute; the shell still works meanwhile.`, 409);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ---------- native Mac: tell the companion when a Bot is acting, for the on-screen indicator ----------

/** A Bot counts as acting while an action runs, and for a short while after it while its turn continues. */
const ACTIVITY_IDLE_MS = 3_000;
interface Activity { inflight: number; last: number; name: string }
const activity = new Map<string, Map<string, Activity>>();
const activitySweeps = new Map<string, NodeJS.Timeout>();

function sendActivity(userId: string, botId: string, name: string, active: boolean) {
  const c = companions.get(userId);
  if (!c || c.ws.readyState !== WebSocket.OPEN) return;
  try { c.ws.send(JSON.stringify({ event: 'agent-activity', botId, name, active })); } catch { /* closing */ }
}

function clearActivity(userId: string) {
  activity.delete(userId);
  const t = activitySweeps.get(userId);
  if (t) { clearInterval(t); activitySweeps.delete(userId); }
}

/** End activity for Bots that are idle: their turn ended, or they have not acted for HOLD_MS. */
function sweepActivity(userId: string, at = Date.now()) {
  const bots = activity.get(userId);
  if (bots) for (const [botId, a] of bots) {
    if (a.inflight > 0) continue;
    const idle = at - a.last;
    if (idle >= HOLD_MS || (idle >= ACTIVITY_IDLE_MS && !getLive(botId).isRunning)) {
      bots.delete(botId);
      sendActivity(userId, botId, a.name, false);
    }
  }
  if (!bots?.size) clearActivity(userId);
}

/** Mark the start of one agent action on the Mac; returns the function that marks its end. */
function beginActivity(userId: string, botId: string): () => void {
  if (!DEVICE) return () => {};
  let bots = activity.get(userId);
  if (!bots) activity.set(userId, bots = new Map());
  let a = bots.get(botId);
  if (!a) bots.set(botId, a = { inflight: 0, last: Date.now(), name: botName(botId).slice(0, 80) });
  a.inflight++;
  a.last = Date.now();
  // Sent on every action: a reconnected companion learns it again, and its own expiry is refreshed.
  sendActivity(userId, botId, a.name, true);
  if (!activitySweeps.has(userId)) activitySweeps.set(userId, setInterval(() => sweepActivity(userId), 1_000).unref());
  const entry = a;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    entry.inflight = Math.max(0, entry.inflight - 1);
    entry.last = Date.now();
  };
}

const osName = (platform: string) => (platform.startsWith('darwin') ? 'macOS' : platform.startsWith('linux') ? 'Linux' : platform.startsWith('win') ? 'Windows' : 'unknown');

const DESKTOP_PROMPT =
  "You can use the user's own computer: its full desktop (every app, with the user's own logins), mouse, keyboard, and a shell running as the user. Other Bots share this desktop, so you may briefly wait for your turn. For public information, use built-in web search or search_web/research_web and fetch_url without opening the computer. For sign-in, forms, bookings, purchases, posts, interactive or unreadable JS-only pages, or when the user asks to watch, use browser_* tools in Swarm's managed Chrome with its own persistent profile (or an explicitly attached browser). To use the user's existing browser session, open_browser opens their default browser and computer_* controls it on the real desktop. These can be different browsers; do not assume their tabs or logins are shared. Use the shell for files, scripts and command-line work, and the computer_* tools for apps. Save finished deliverables with save_file so they appear in the user's Library. Always take a screenshot before clicking, and check the screenshot after each action. This is the user's real computer: don't close their windows or unsaved work, don't delete or overwrite their files, and don't send messages, buy things or change settings unless they asked you to.";

const DESKTOP_TOOLS: Partial<Record<string, string>> = {
  computer_screenshot: "Take a screenshot of the user's desktop. Use this before acting on the screen.",
  computer_click: 'Click at pixel coordinates in the latest screenshot of the desktop. Returns a fresh screenshot.',
  computer_type: 'Type text into whatever has keyboard focus on the desktop. A newline presses Enter. Returns a fresh screenshot.',
  computer_key:
    'Press a key or key combination on the desktop, using X11 keysym names joined by "+", e.g. "Return", "Tab", "Escape", "BackSpace", "Page_Down", "ctrl+c". Use "cmd" for the Command key on macOS (e.g. "cmd+space" opens Spotlight, "cmd+tab" switches apps, "cmd+l" focuses the browser address bar).',
  computer_scroll: 'Scroll the mouse wheel at a position on the desktop.',
  computer_drag: 'Drag with the left mouse button from one point to another on the desktop.',
  open_browser: "Open a web page (http/https) in the user's default browser, which comes to the front. Use computer_* for this browser; browser_* may use a separate managed Chrome. Returns a screenshot.",
  shell: "Run a shell command on the user's computer as the user (their login shell, starting in their home folder). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.",
  save_file: 'Save a deliverable (report, notes, CSV, code, markdown) to your Library so the user can open and download it.',
};

/** The native Mac (Swarm Mac app): the same desktop tools, plus apps by name and files from Swarm. */
const MAC_PROMPT = `${DESKTOP_PROMPT} This computer is the user's Mac. To open or switch to an app, use open_app with its name (list_apps shows installed and running apps); this is more reliable than Spotlight or the Dock. Files the user attached and files in your Library are stored in Swarm, not on this Mac: use copy_file_to_mac to put one in ~/Downloads/Swarm before you open it in a Mac app. While you act, a small Swarm panel with a Stop button shows on the Mac so the user knows; never click it.`;

const MAC_TOOLS: Partial<Record<string, string>> = {
  ...DESKTOP_TOOLS,
  computer_screenshot: "Take a screenshot of the user's Mac screen. Use this before acting on the screen.",
  computer_key:
    'Press a key or key combination on the Mac, using X11 keysym names joined by "+", e.g. "Return", "Tab", "Escape", "BackSpace", "Page_Down". Use "cmd" for the Command key (e.g. "cmd+l" focuses the browser address bar, "cmd+w" closes a window). To open or switch apps, prefer open_app.',
  open_browser: "Open a web page (http/https) in the user's default browser on their Mac, which comes to the front. Use computer_* for this browser; browser_* may use a separate managed Chrome. Returns a screenshot.",
  shell: "Run a shell command on the user's Mac as the user (their login shell, starting in their home folder). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.",
};

const localProvider: ComputerProvider = {
  kind: 'local',
  get capabilities() {
    const id = currentUserId();
    const MULTI = multiFor(id);
    return { shell: DESKTOP || MULTI, jobs: VM_MODE && MULTI, browser: MULTI ? true : DESKTOP ? (id && companions.has(id) ? companions.get(id)!.device.browser : DEVICE) : undefined,
      ...(DEVICE ? { apps: true, files: true, mac: true } : {}) };
  },
  promptFor: (userId) => {
    if (!DESKTOP) return localProvider.promptLine;
    if (DEVICE) return MAC_PROMPT;
    const c = companions.get(userId);
    return c ? `${DESKTOP_PROMPT} The computer runs ${osName(c.device.platform)}.` : DESKTOP_PROMPT;
  },
  promptLine: DEVICE ? MAC_PROMPT : DESKTOP
    ? DESKTOP_PROMPT
    : "You have your own web browser: a Chrome browser on the user's own PC that only you use, with its own profile, so logins persist. You have no desktop apps and no shell. For public information, use built-in web search or search_web/research_web and fetch_url without opening the computer. Only for sign-in, forms, bookings, purchases, posts, interactive or unreadable JS-only pages, or when the user asks to watch, use open_browser to go to a URL (there is no address bar), and the computer_* tools to see and use the page. Save finished deliverables (reports, notes, data) with save_file so they appear in the user's Library. Always take a screenshot before clicking, and check the screenshot after each action. Don't sign in to accounts or enter personal details unless the user asked you to.",
  toolDescriptions: DEVICE ? MAC_TOOLS : DESKTOP ? DESKTOP_TOOLS : {
    computer_screenshot: 'Take a screenshot of your browser (the current tab). Use this before acting on the page.',
    computer_click: 'Click at pixel coordinates in your browser tab. Returns a fresh screenshot.',
    computer_type: 'Type text into the focused element in your browser tab. A newline presses Enter. Returns a fresh screenshot.',
    computer_key:
      'Press a key or key combination in your browser tab, using X11 keysym names joined by "+", e.g. "Return", "Tab", "ctrl+a", "BackSpace", "Escape", "Page_Down". Browser shortcuts: "alt+Left" goes back, "alt+Right" forward, "F5" reloads, "ctrl+t" opens a new tab, "ctrl+w" closes the tab.',
    computer_scroll: 'Scroll the mouse wheel at a position in your browser tab.',
    computer_drag: 'Drag with the left mouse button from one point to another in your browser tab.',
    open_browser: 'Go to a URL in your browser (the current tab). This is the only way to navigate; there is no address bar. Only http(s) URLs. Returns a screenshot.',
    save_file: "Save a deliverable (report, notes, CSV, code, markdown) to your Library so the user can open and download it.",
  },

  state,
  refresh: async (userId) => state(userId),
  ensure: async (userId) => { need(userId); },
  suspend: async () => { /* a PC isn't suspended by us */ },

  async screen(userId, botId) {
    // No command has reached the computer yet. Later connection failures must remain
    // uncertain: a compound tool may already have acted before its next RPC fails.
    const connection = need(userId, ComputerNotReady);
    const guard = () => { if (need(userId) !== connection) throw new ComputerError('Computer connection changed. Start a new action.', 409); };
    const rpc = async (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) => {
      guard();
      if (DESKTOP && method !== 'shell') await takeDesktop(userId, botId);
      guard();
      const done = beginActivity(userId, botId);
      try {
        const r = await call(userId, method, { botId, ...params }, timeoutMs);
        touch(userId, botId);
        return r;
      } finally { done(); }
    };
    const screen: BotScreen = {
      screenshot: async () => toShot(await rpc('screenshot', {}, 45_000)),
      click: async (a) => { await rpc('click', a); },
      drag: async (a) => { await rpc('drag', a); },
      type: async (text) => { await rpc('type', { text }); },
      key: async (keys) => (await rpc('key', { keys }))?.note,
      scroll: async (a) => { await rpc('scroll', a); },
      openUrl: async (url) => { await rpc('open', { url }, 60_000); },
    };
    const MULTI = connection.multi;
    if (MULTI || (DESKTOP && connection.device.browser)) screen.browser = async (tool, args) => rpc('browser', { tool, args }, 160_000);
    if (MULTI || (DESKTOP && connection.device.browser)) screen.captcha = async () => ((await rpc('captcha', {}, 30_000)) as any)?.captcha ?? null;
    if (DESKTOP || MULTI) screen.shell = async (command, timeoutSec) => rpc('shell', { command, timeout: timeoutSec }, (timeoutSec + 15) * 1000);
    if (DEVICE) {
      screen.openApp = async (app) => (await rpc('open_app', { app }, 30_000)) as { app: string };
      screen.listApps = async () => (await rpc('list_apps', {}, 20_000)) as { running: { name: string; active: boolean }[]; installed: string[] };
      screen.saveFile = async (name, data) => {
        if (data.length > MAX_COPY_BYTES) throw new ComputerError(`That file is too large to copy to your Mac (limit ${MAX_COPY_BYTES / 1024 / 1024} MB).`, 413);
        return (await rpc('file.put', { name, data: data.toString('base64') }, 60_000)) as { path: string };
      };
    }
    // Background jobs (computer_job_*): detached processes on the VM; no screen is started for them.
    if (VM_MODE && MULTI) screen.job = async (method, params, timeoutMs = 30_000) => { guard(); return call(userId, `job.${method}`, { botId, ...params }, timeoutMs); };
    return screen;
  },

  async peek(userId, botId) {
    const c = companions.get(userId);
    if (!c?.browsers.has(botId)) return null;
    return toShot(await call(userId, 'screenshot', { botId, peek: true }, 15_000));
  },

  async resetScreen(userId, botId) {
    const c = need(userId);
    if (DESKTOP) {
      // The desktop is the user's own: never close their windows. Just forget this Bot's turn.
      if (holders.get(userId)?.botId === botId) holders.delete(userId);
      if (c.browsers.has(botId)) { await call(userId, 'close', { botId }, 20_000).catch(() => {}); c.browsers.delete(botId); emitState(userId); }
      return { ok: true, note: 'This is your own desktop, so nothing was closed.' };
    }
    if (!c.browsers.has(botId)) return { ok: true, note: 'no browser open' };
    await call(userId, 'close', { botId }, 20_000);
    c.browsers.delete(botId);
    emitState(userId);
    return { ok: true, screenId: 'browser' };
  },

  screens: (userId) => {
    const c = companions.get(userId);
    if (!c) return [];
    const open = [...c.browsers].filter(([botId]) => botScreen(botId)).map(([botId, t]) => ({ botId, screenId: 'browser', lastUsedAt: t }));
    // Closed while idle: still listed (logins kept), so the user sees every Bot that has a browser on this computer.
    const closed = [...c.closed].filter(([botId]) => !c.browsers.has(botId)).map(([botId, t]) => ({ botId, screenId: 'browser', lastUsedAt: t, closed: true }));
    return [...open, ...closed].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  },

  files: {
    async save(_userId, botId, name, content) {
      const root = filesRoot(botId);
      const target = inside(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      return `Library/${name}`;
    },
    async list(_userId, botId, rel) {
      const root = filesRoot(botId);
      const dir = inside(root, rel);
      if (!fs.existsSync(dir)) return { status: 'ok', path: rel, files: [] };
      const files: LibraryFile[] = fs.readdirSync(dir, { withFileTypes: true }).map((d) => {
        const st = fs.statSync(path.join(dir, d.name));
        return { name: d.name, size: st.size, modifiedAt: Math.round(st.mtimeMs), isDir: st.isDirectory() };
      });
      files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.modifiedAt - a.modifiedAt);
      return { status: 'ok', path: rel, files };
    },
    async read(_userId, botId, rel) {
      const p = inside(filesRoot(botId), rel);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new ComputerError('file not found', 404);
      if (fs.statSync(p).size > MAX_COPY_BYTES) throw new ComputerError(`That file is too large to copy to your Mac (limit ${MAX_COPY_BYTES / 1024 / 1024} MB).`, 413);
      return fs.readFileSync(p);
    },
    async download(_userId, botId, rel) {
      const p = inside(filesRoot(botId), rel);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new ComputerError('file not found', 404);
      return `/api/bots/${botId}/files/raw?path=${encodeURIComponent(rel)}`;
    },
  },

  viewer,
};

/** Absolute path of a local Library file (for the raw download route). */
function localFilePath(botId: string, rel: string): string {
  return inside(filesRoot(botId), rel);
}

return { keepCloudBrowsersWarm: (userId: string, botIds: string[]) => {
    const c = companions.get(userId);
    if (!DEVICE && c?.multi) notify(userId, 'browser.keepalive', { botIds });
  }, localProvider, setComputerStateSource, companionConnected, tenantCompanionReady, waitForCompanion, dropCompanion,
  /** How this user's last companion connections ended (code, reason, who), oldest first. */
  companionCloses: (userId: string) => [...(companionCloses.get(userId) ?? [])],
  createPairing, revokeVmTokens, revokePairings, pairingInfo, attachCompanionSocket, localFilePath,
  browserAvailable: (userId: string) => companions.get(userId)?.device.browser ?? false,
  // ---- phone control of the native Mac (server/src/mac-control) ----
  MAC_DESKTOP,
  desktopViewer: (client: WebSocket, userId: string, mode: 'watch' | 'control', options: ViewerOptions) => viewer(client, userId, MAC_DESKTOP, mode, options),
  setDeviceHooks: (next: DeviceHooks) => { hooks = next; },
  /** A request to the Mac companion on behalf of a linked device (never while halted). */
  deviceCall: <T = any>(userId: string, method: string, params: Record<string, unknown>, timeoutMs = 30_000) => call<T>(userId, method, params, timeoutMs),
  /** A one-way event to the Mac companion (indicator, CLI bridge). Works while halted. */
  deviceEvent: (userId: string, event: Record<string, unknown>) => {
    const c = companions.get(userId);
    if (!c || c.ws.readyState !== WebSocket.OPEN) return false;
    try { c.ws.send(JSON.stringify(event)); return true; } catch { return false; }
  },
  /** The hash of the pairing the connected Mac uses (binds link codes to that Mac). */
  pairingHashOf: (userId: string) => companions.get(userId)?.tokenHash ?? null,
  pairingValid: (userId: string, hash: string) => !!db.prepare('SELECT 1 FROM companion_tokens WHERE token_hash=? AND user_id=? AND scope=?').get(hash, userId, SCOPE),
  remoteControlAllowed: (userId: string) => companions.get(userId)?.remoteControl !== false,
  deviceInfo: (userId: string) => { const c = companions.get(userId); return c ? { name: c.device.name, version: c.device.version, width: c.width, height: c.height } : null; },
  halt: (userId: string, h: MacHalt) => {
    halts.set(userId, h);
    holders.delete(userId);
  },
  haltState: (userId: string) => halts.get(userId) ?? null,
  clearHalt: (userId: string) => { halts.delete(userId); },
  agentActivity: (userId: string) => [...(activity.get(userId)?.entries() ?? [])].map(([botId, a]) => ({ botId, name: a.name })) };
}

const defaultBackend = createLocalBackend(false);
const deviceBackend = createLocalBackend(true);
export const { keepCloudBrowsersWarm, localProvider, setComputerStateSource, companionConnected, tenantCompanionReady, waitForCompanion, dropCompanion,
  companionCloses, createPairing, revokeVmTokens, revokePairings, pairingInfo, attachCompanionSocket, localFilePath } = defaultBackend;
export const nativeLocal = deviceBackend;
