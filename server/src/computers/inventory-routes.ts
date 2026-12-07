import { Hono } from 'hono';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { db } from '../db.js';
import { hub } from '../lib/hub.js';
import { getRow } from '../store.js';
import { needsYou } from '../routes-attention.js';
import { cloudComputerFor, closeComputerViewers, computers, executionComputerFor } from './index.js';
import { localAccess, localGrant, selectLocalComputer } from './local-access.js';
import { nativeLocal } from './local.js';
import { ensureVm } from './cloudvm.js';
import { noteAgentComputerUse } from './agent-use.js';
import { audit } from '../mac-control/store.js';
import { macRateLimit } from '../mac-control/rate-limit.js';

export const computersApi = new Hono<AuthVars>();
computersApi.use('*', requireUser);
computersApi.use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });

/** One account inventory for desktop web and both native shells. Reads never wake computers. */
computersApi.get('/', c => {
  const userId = c.get('user').id;
  const access = localAccess(userId), grant = localGrant(userId), cloud = cloudComputerFor(userId);
  const bots = db.prepare("SELECT id, name FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0 ORDER BY name").all(userId) as { id: string; name: string }[];
  const screens = cloud?.screens(userId) ?? [];
  const cloudState = cloud?.state(userId);
  const pending = needsYou(userId).filter(item => item.type === 'approval' && item.seq !== null);
  return c.json({ revision: access.revision, selected: access.enabled ? 'mac' : 'cloud',
    mac: { available: grant.granted && grant.connected && nativeLocal.pairingInfo(userId).paired, stopped: !!nativeLocal.haltState(userId) },
    cloud: cloudState ? { ...cloudState, screens: bots.map(bot => ({ botId: bot.id, name: bot.name,
      status: cloudState.status !== 'running' ? (cloudState.status === 'suspended' ? 'asleep' : cloudState.status) : screens.some(s => s.botId === bot.id && !s.closed) ? 'running' : 'closed' })) } : null,
    approvals: pending.map(row => {
      const value = getRow(row.botId, row.seq!)!;
      return { row: value, computer: value.body.type === 'card' && value.body.card === 'approval' ? value.body.computer ?? executionComputerFor(userId) : executionComputerFor(userId),
        botName: row.botName };
    }),
  });
});

computersApi.put('/selection', async c => {
  const userId = c.get('user').id;
  const body = await c.req.json().catch(() => null);
  if (!body || !['mac', 'cloud'].includes(body.computer) || !Number.isSafeInteger(body.revision)) return c.json({ error: 'Choose a computer and reload its current selection.' }, 400);
  const access = localAccess(userId);
  if (access.revision !== body.revision) return c.json({ error: 'Your selected computer changed. Reload and try again.' }, 409);
  if (body.computer === 'mac') {
    const grant = localGrant(userId);
    if (!grant.granted || !grant.connected || !nativeLocal.pairingInfo(userId).paired || nativeLocal.haltState(userId)) {
      audit(userId, 'computer_select', 'denied', null, 'Mac requires consent');
      return c.json({ error: 'Connect this Mac in the Swarm Mac app first', code: 'mac_consent_required' }, 409);
    }
  }
  // Clearing the Mac override retains the server's existing default provider and VM allowlist.
  if (access.enabled !== (body.computer === 'mac')) {
    selectLocalComputer(userId, body.computer === 'mac');
    closeComputerViewers(userId);
    hub.emit(userId, { type: 'computer', state: computers.state(userId) });
    audit(userId, 'computer_select', 'ok', null, body.computer);
  }
  return c.json({ selected: body.computer, revision: localAccess(userId).revision });
});

/** Explicit user intent uses the same VM and idle clock as agent tools. Viewers do not call this. */
computersApi.post('/cloud/wake', async c => {
  const userId = c.get('user').id, cloud = cloudComputerFor(userId);
  if (!cloud) return c.json({ error: 'A cloud computer is not available for this account.' }, 409);
  const wait = macRateLimit('wake', userId, null);
  if (wait) { c.header('Retry-After', String(wait)); return c.json({ error: 'Please wait before waking the computer again.', retryAfter: wait }, 429); }
  audit(userId, 'cloud_wake', 'ok');
  try {
    await ensureVm(userId);
    noteAgentComputerUse(userId);
    return c.json({ computer: cloud.state(userId) });
  } catch { return c.json({ error: 'The cloud computer could not start. Try again.' }, 503); }
});
