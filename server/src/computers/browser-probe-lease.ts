import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

/** A short-lived, host-local lease made only by the explicit test-account probe.
 * It prevents the normal idle sweeper from suspending a VM halfway through a no-model benchmark.
 * No HTTP route creates these files and no production database rows are changed.
 * Only a well-formed lease counts: a known mode, a UUID run, a private regular file owned by this process,
 * an expiry at most PROBE_LEASE_MS ahead (the probe renews it every minute), and a fixed start time, so
 * renewals can keep a VM awake for at most PROBE_MAX_MS in total.
 */
export const PROBE_LEASE_MS = 20 * 60_000;
export const PROBE_MAX_MS = 60 * 60_000;
const SKEW_MS = 60_000;
export type ProbeLeaseMode = 'live' | 'isolated';
export interface ProbeLease { runId: string; mode: ProbeLeaseMode; startedAt: number; expiresAt: number }

export function probeLease(databasePath: string, userId: string, at = Date.now()): ProbeLease | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) return null;
  try {
    const file = path.join(path.dirname(databasePath), 'browser-latency-probes', `${userId}.json`);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) return null;
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof lease?.runId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lease.runId)) return null;
    if (lease.mode !== 'live' && lease.mode !== 'isolated') return null;
    if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= at || lease.expiresAt > at + PROBE_LEASE_MS + SKEW_MS) return null;
    if (!Number.isFinite(lease.startedAt) || lease.startedAt > at + SKEW_MS || at - lease.startedAt > PROBE_MAX_MS) return null;
    return { runId: lease.runId, mode: lease.mode, startedAt: lease.startedAt, expiresAt: lease.expiresAt };
  } catch { return null; }
}

export function browserProbeActive(databasePath: string, userId: string, at = Date.now(), mode?: ProbeLeaseMode): boolean {
  const lease = probeLease(databasePath, userId, at);
  return !!lease && (!mode || lease.mode === mode);
}

// A host-local control channel to the process that owns the production companion WebSocket.
// It is deliberately not an HTTP route on the app listener. A command-scoped allowlist in the
// probe creates a mode-0600 lease capability; no account, Bot, token or dispatch rows are written.
export type ProbeAction = 'ready' | 'navigate' | 'snapshot' | 'browser_screenshot' | 'computer_screenshot' | 'close';
type Dispatch = (userId: string, botId: string, action: ProbeAction) => Promise<unknown>;
const actions = new Set<ProbeAction>(['ready','navigate','snapshot','browser_screenshot','computer_screenshot','close']);

async function liveDispatch(userId: string, botId: string, action: ProbeAction) {
  const [{localProvider,companionConnected}, {withUsage}, {isDraining}] = await Promise.all([
    import('./local.js'), import('../usage-context.js'), import('../lifecycle/shutdown.js'),
  ]);
  return withUsage({userId,botId}, async () => {
    if (!localProvider.capabilities.jobs) throw new Error('A cloud multi-browser companion is required.');
    if (action === 'ready') return {connected:companionConnected(userId)};
    if (action === 'close') return localProvider.resetScreen(userId,botId);
    if (isDraining()) throw new Error('The app is draining. Retry the probe after restart.');
    const screen = await localProvider.screen(userId,botId);
    // Fixed read-only page. No arbitrary URLs, script evaluation, clicks, forms or existing Bot IDs.
    const result = action === 'computer_screenshot' ? await screen.screenshot()
      : await screen.browser!(action === 'navigate' ? 'browser_navigate' : action === 'snapshot' ? 'browser_snapshot' : 'browser_take_screenshot',
        action === 'navigate' ? {url:'https://example.com/'} : action === 'browser_screenshot' ? {type:'jpeg'} : {});
    if ('isError' in result && result.isError) throw new Error('The companion returned a browser error; this sample was not recorded.');
    return {bytes:Buffer.byteLength(JSON.stringify(result)),timing:'timing' in result ? result.timing : null};
  });
}

export async function startBrowserProbeBridge(databasePath: string, dispatch: Dispatch = liveDispatch) {
  const dir = path.join(path.dirname(databasePath),'browser-latency-probes');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const socketPath = path.join(dir,`bridge-${process.pid}-${randomUUID().slice(0,8)}.sock`);
  const busy = new Set<string>();
  const opened = new Map<string,{userId:string;botId:string;runId:string}>();
  const server = http.createServer(async (req,res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status,{'content-type':'application/json'}); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== 'POST' || req.url !== '/') return reply(404,{error:'Unknown probe request.'});
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 2048) return reply(413,{error:'Probe request too large.'}); }
      const {userId,runId,action,slot='warm',...extra} = JSON.parse(body);
      if (Object.keys(extra).length || typeof userId !== 'string' || typeof runId !== 'string' || typeof slot !== 'string' || typeof action !== 'string'
          || !/^[A-Za-z0-9_-]{1,128}$/.test(userId) || !/^[a-f0-9-]{36}$/.test(runId ?? '')
          || !actions.has(action as ProbeAction) || !/^(warm|cold-\d{1,2})$/.test(slot)) return reply(400,{error:'Unsupported probe action.'});
      const lease = probeLease(databasePath,userId);
      if (!lease) return reply(403,{error:'A live test-account probe lease is required.'});
      if (lease.runId !== runId || lease.mode !== 'live') return reply(403,{error:'Invalid live probe capability.'});
      const key = `${userId}/${runId}`;
      if (busy.has(key)) return reply(409,{error:'A probe action is already in flight.'});
      const botId = `probe_${runId}_${slot}`;
      busy.add(key);
      try {
        // Track before dispatch so failed navigation still closes its fresh screen.
        if (action === 'navigate') opened.set(botId,{userId,botId,runId});
        else if (!['ready','close'].includes(action) && !opened.has(botId)) return reply(409,{error:'Navigate the probe screen first.'});
        const result = await dispatch(userId,botId,action as ProbeAction);
        if (action === 'close') opened.delete(botId);
        reply(200,result);
      } finally { busy.delete(key); }
    } catch { reply(502,{error:'Live probe dispatch failed. Check that this app machine owns the connected cloud companion.'}); }
  });
  server.requestTimeout = 180_000;
  await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(socketPath,() => { fs.chmodSync(socketPath,0o600); resolve(); }); });
  server.unref();
  const unlink = () => { try {fs.unlinkSync(socketPath);} catch {} };
  process.once('exit',unlink);
  // A crashed client cannot hold browsers indefinitely. Idle-close is also retained on the VM.
  const sweep = setInterval(() => {
    for (const [id,entry] of opened) {
      const current = probeLease(databasePath,entry.userId)?.runId === entry.runId;
      if (!current && !busy.has(`${entry.userId}/${entry.runId}`)) {
        opened.delete(id); void dispatch(entry.userId,entry.botId,'close').catch(() => {});
      }
    }
  },30_000).unref();
  return {socketPath,close:async () => {
    clearInterval(sweep);
    for (const entry of opened.values()) await dispatch(entry.userId,entry.botId,'close').catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    process.removeListener('exit',unlink); unlink();
  }};
}

// cloudvm imports this module in the app process. The separate CLI must never start a second bridge.
if (process.env.FLY_APP_NAME && process.env.COMPUTER_PROVIDER === 'cloudvm' && process.env.DB_PATH
    && process.env.SWARM_BROWSER_PROBE_PROCESS !== '1') {
  void startBrowserProbeBridge(process.env.DB_PATH).catch(() => console.warn('[browser-probe] local bridge unavailable'));
}
