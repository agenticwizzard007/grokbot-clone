import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { db } from '../db.js';
import { env } from '../env.js';
import { userFromCookieHeader, sessionFromCookie, sessionHash } from '../lib/auth.js';
import { onSessionRevoked } from '../security/session-lifecycle.js';
import { allowedBrowserOrigin } from '../security/request.js';
import { attachCompanionSocket, localProvider, nativeLocal, setComputerStateSource } from './local.js';
import { cloudvmProvider } from './cloudvm.js';
import { orgoProvider } from './orgo.js';
import { ComputerError, type BotScreen, type ComputerProvider } from './types.js';
import { currentUserId, currentComputerRevision } from '../usage-context.js';
import { localAccess } from './local-access.js';
import { vmAllowed } from './vm-access.js';
import { macPreferences } from '../mac-control/store.js';
import { runSignal } from '../agent/run-scope.js';

export { ComputerError } from './types.js';
export type { BotScreen, ComputerProvider, Shot } from './types.js';

const serverProvider = env.computerProvider === 'local' ? localProvider : env.computerProvider === 'cloudvm' ? cloudvmProvider : orgoProvider;
/**
 * With actions = true (the default), an offline Mac whose owner chose "Use the cloud computer while my Mac
 * is offline" hands actions to the account's default computer. Status (state) always shows the Mac.
 */
const providerFor = (userId: string | null = currentUserId(), actions = true) => {
  const revision = currentComputerRevision();
  if (userId && revision !== undefined && userId === currentUserId()) unchanged(userId, revision);
  if (userId && localAccess(userId).enabled) {
    if (!actions || nativeLocal.companionConnected(userId) || macPreferences(userId).offlinePolicy !== 'cloud') return nativeLocal.localProvider;
    return serverProvider.kind === 'cloudvm' && !vmAllowed(userId) ? localProvider : serverProvider;
  }
  // Cost guard: cloud VMs only for accounts on VM_ALLOWED_USERS; everyone else keeps the PC companion.
  if (serverProvider.kind === 'cloudvm' && userId && !vmAllowed(userId)) return localProvider;
  return serverProvider;
};
/** The kind of computer this account uses ('cloudvm', 'local' for a PC or Mac, or 'orgo'). */
export const computerKindFor = (userId: string) => providerFor(userId).kind;
/** The computer this account would use without its Mac: what "Use the cloud computer" switches back to. */
export const defaultComputerKindFor = (userId: string): ComputerProvider['kind'] =>
  serverProvider.kind === 'cloudvm' && !vmAllowed(userId) ? 'local' : serverProvider.kind;
/** Is this account's selected computer the user's own Mac (the Swarm Mac app)? */
export const usesMacFor = (userId: string) => localAccess(userId).enabled;
/** Explicit cloud viewers are independent of the account's agent target and never wake a VM. */
export const cloudComputerFor = (userId: string) => serverProvider.kind === 'cloudvm' && vmAllowed(userId) ? cloudvmProvider : null;
export const executionComputerFor = (userId: string): 'mac' | 'cloud' => providerFor(userId) === nativeLocal.localProvider ? 'mac' : 'cloud';

/** How long an action waits for an offline Mac (policy "wait") before failing with the offline message. */
const MAC_WAIT_MS = Number(process.env.MAC_OFFLINE_WAIT_MS ?? 30_000);
async function waitForMac(userId: string) {
  if (!localAccess(userId).enabled || nativeLocal.companionConnected(userId) || macPreferences(userId).offlinePolicy !== 'wait' || MAC_WAIT_MS <= 0) return;
  const signal = runSignal();
  await Promise.race([
    nativeLocal.waitForCompanion(userId, MAC_WAIT_MS),
    ...(signal ? [new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))] : []),
  ]);
  signal?.throwIfAborted();
}

function unchanged(userId: string, revision: number) {
  if (localAccess(userId).revision !== revision) throw new ComputerError('Your selected computer changed. Start a new action on the selected computer.', 409);
}

/** User identity comes from explicit ownership for actions and AsyncLocalStorage for tool metadata. */
export const computers: ComputerProvider = {
  get kind() { return providerFor().kind; },
  get capabilities() { return providerFor().capabilities; },
  get promptLine() { return providerFor().promptLine; },
  get toolDescriptions() { return providerFor().toolDescriptions; },
  promptFor: (userId) => { const p = providerFor(userId); return p.promptFor?.(userId) ?? p.promptLine; },
  state: (userId) => ({ ...providerFor(userId, false).state(userId), executionTarget: providerFor(userId) === nativeLocal.localProvider ? 'mac' : providerFor(userId).kind === 'local' ? undefined : 'cloud' }),
  refresh: async (userId) => ({ ...await providerFor(userId).refresh(userId), executionTarget: providerFor(userId) === nativeLocal.localProvider ? 'mac' : providerFor(userId).kind === 'local' ? undefined : 'cloud' }),
  ensure: async (userId) => {
    await waitForMac(userId);
    const revision = localAccess(userId).revision;
    await providerFor(userId).ensure(userId);
    unchanged(userId, revision);
  },
  suspend: (userId) => providerFor(userId).suspend(userId),
  async screen(userId, botId) {
    await waitForMac(userId);
    const revision = localAccess(userId).revision;
    const screen = await providerFor(userId).screen(userId, botId);
    unchanged(userId, revision);
    // A cached screen must never cross a consent/provider change, including away-and-back.
    return new Proxy(screen, {
      get(target, key: keyof BotScreen) {
        const fn = target[key];
        if (typeof fn !== 'function') return fn;
        return (...args: unknown[]) => { unchanged(userId, revision); return Reflect.apply(fn, target, args); };
      },
    });
  },
  peek: (userId, botId) => providerFor(userId).peek(userId, botId),
  resetScreen: (userId, botId) => providerFor(userId).resetScreen(userId, botId),
  screens: (userId) => providerFor(userId).screens(userId),
  files: {
    save: (userId, ...args) => providerFor(userId).files.save(userId, ...args),
    list: (userId, ...args) => providerFor(userId).files.list(userId, ...args),
    download: (userId, ...args) => providerFor(userId).files.download(userId, ...args),
    read: async (userId, ...args) => {
      const files = providerFor(userId).files;
      if (!files.read) throw new ComputerError('Library files cannot be read on this computer.', 400);
      return files.read(userId, ...args);
    },
  },
  async viewer(client, userId, botId, mode) {
    let clients = viewers.get(userId);
    if (!clients) viewers.set(userId, clients = new Set());
    clients.add(client);
    client.once('close', () => { clients.delete(client); if (!clients.size) viewers.delete(userId); });
    return providerFor(userId).viewer(client, userId, botId, mode);
  },
  start: () => serverProvider.start?.(),
};

const viewers = new Map<string, Set<import('ws').WebSocket>>();
type DesktopViewerHandler = (req: IncomingMessage, socket: Duplex, head: Buffer, userId: string, mode: 'watch' | 'control', wss: WebSocketServer) => void;
let desktopViewerHandler: DesktopViewerHandler | null = null;
/** server/src/mac-control registers the full-desktop viewer (/api/bots/__desktop/screen). */
export function setDesktopViewerHandler(handler: DesktopViewerHandler) { desktopViewerHandler = handler; }
export function closeComputerViewers(userId: string) {
  for (const client of viewers.get(userId) ?? []) client.close(1012, 'Selected computer changed');
  viewers.delete(userId);
}

// A background VM connection must not overwrite the selected Mac's status in the UI.
setComputerStateSource((userId) => computers.state(userId));
nativeLocal.setComputerStateSource((userId) => computers.state(userId));

export const computerState = (userId: string) => computers.state(userId);

/** WebSocket endpoints: the live viewer (/api/bots/:id/screen) and, for local computers, the companion (/api/companion). */
export function attachComputerSockets(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false) });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/api\/bots\/([^/]+)\/screen$/);
    if (!m) return; // not ours
    if ((req.headers.origin && !allowedBrowserOrigin(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') { socket.destroy(); return; }
    const user = userFromCookieHeader(req.headers.cookie);
    if (m[1] === nativeLocal.MAC_DESKTOP) {
      // The whole Mac screen, for a linked phone or browser of this account (server/src/mac-control).
      if (!user || !desktopViewerHandler) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      desktopViewerHandler(req, socket, head, user.id, url.searchParams.get('mode') === 'control' ? 'control' : 'watch', wss);
      return;
    }
    const bot = user ? (db.prepare('SELECT * FROM bots WHERE id=? AND user_id=?').get(m[1], user.id) as any) : null;
    if (!user || !bot) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const mode = url.searchParams.get('mode') === 'control' ? 'control' : 'watch';
    const explicitCloud = url.searchParams.get('computer') === 'cloud';
    if (explicitCloud && !cloudComputerFor(user.id)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (client) => {
      const close = () => client.close(4401, 'Session expired or revoked');
      const unsubscribe = onSessionRevoked(sessionHash(sessionFromCookie(req.headers.cookie) ?? ''), close);
      const timer = setInterval(() => { if (!userFromCookieHeader(req.headers.cookie)) close(); }, 15_000).unref();
      client.once('close', () => { clearInterval(timer); unsubscribe(); });
      void (explicitCloud ? cloudComputerFor(user.id)! : computers).viewer(client, user.id, bot.id, mode, { selectionIndependent: explicitCloud });
    });
  });
  if (serverProvider.kind === 'local' || serverProvider.kind === 'cloudvm') attachCompanionSocket(server);
  nativeLocal.attachCompanionSocket(server);
}
