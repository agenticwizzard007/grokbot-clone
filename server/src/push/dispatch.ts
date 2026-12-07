/**
 * S28 (PAR-58): remote pushes for needs-you items, so a closed iOS app still alerts.
 *
 * tickRemotePush runs on the one periodic pass (tickProactive, every 60 s); there is no timer here.
 * For each account with a registered device it reads the same needs-you list the apps poll
 * (routes-attention.ts needsYou) and gives every item one push per device, newest first, at most
 * MAX_PER_PASS per device per pass. An item that is resolved leaves the list and gets nothing more.
 *
 * Flag remote_push (lib/flags.ts), per account:
 *   off  (default) nothing: no reads beyond the flag check, no rows, no sends. Behavior equals main.
 *   log  records which items would get a push (push_sent status 'logged' and one gate observation
 *        per pass) and sends nothing.
 *   on   sends through the installed sender. Without a sender
 *        (sender.ts) the pass sends and records nothing.
 *
 * A row is written before each send, so a crash or an uncertain send never pushes the same item twice.
 */
import { db, now } from '../db.js';
import { isTenant, tenantId } from '../deployment.js';
import { flagMode, observe } from '../lib/flags.js';
import { needsYou } from '../routes-attention.js';
import { accountsWithDevices, forgetPushDevice, pushDevices, tokenLabel } from './devices.js';
import { activePushSender, pushMessageFor, type PushOutcome } from './sender.js';
import { needsYouNotificationsEnabled } from '../notification-preferences.js';

/** At most this many pushes per device per pass; older new items are marked seen without one. */
export const MAX_PER_PASS = 5;
/** push_sent rows for items no longer waiting are kept this long, then pruned. */
const SENT_RETENTION_MS = 7 * 24 * 3600_000;

export type PushPassResult = { sent: number; logged: number; skipped: number; gone: number };
const empty = (): PushPassResult => ({ sent: 0, logged: 0, skipped: 0, gone: 0 });

/** True when remote_push is off for the server and no account overrides it, so the pass reads nothing. */
export function remotePushOffEverywhere(): boolean {
  if (flagMode('remote_push') !== 'off') return false;
  try { return !db.prepare("SELECT 1 FROM feature_overrides WHERE flag='remote_push' AND mode!='off' LIMIT 1").get(); } catch { return true; }
}

let running: Promise<void> | null = null;

/** Called from tickProactive. Never throws; a pass still sending is not overlapped. */
export function tickRemotePush(time = now()): Promise<void> {
  if (running || remotePushOffEverywhere()) return running ?? Promise.resolve();
  running = (async () => {
    for (const userId of accountsWithDevices()) {
      if (isTenant && userId !== tenantId) continue;
      try { await pushPassFor(userId, time); } catch (e) { console.warn('[push] pass', (e as Error).message); }
    }
  })().finally(() => { running = null; });
  return running;
}

/** One account's pass. Exported for tests. */
export async function pushPassFor(userId: string, time = now()): Promise<PushPassResult> {
  const result = empty();
  const mode = flagMode('remote_push', userId);
  if (mode === 'off') return result;
  if (!needsYouNotificationsEnabled(userId)) return result;
  const devices = pushDevices(userId);
  if (!devices.length) return result;
  const sender = mode === 'on' ? activePushSender() : null;
  if (mode === 'on' && !sender) return result;

  const items = needsYou(userId);
  const recorded = db.prepare('SELECT status,attempts,retry_at FROM push_sent WHERE device_id=? AND item_id=?');
  const record = db.prepare('INSERT OR IGNORE INTO push_sent(user_id,device_id,item_id,status,created_at) VALUES (?,?,?,?,?)');
  const setStatus = db.prepare('UPDATE push_sent SET status=? WHERE user_id=? AND device_id=? AND item_id=?');
  const unrecord = db.prepare('DELETE FROM push_sent WHERE user_id=? AND device_id=? AND item_id=?');

  for (const device of devices) {
    let budget = MAX_PER_PASS;
    for (const item of items) {
      const previous = recorded.get(device.id, item.id) as { status: string; attempts: number; retry_at: number } | undefined;
      if (previous && !(previous.status === 'retry' && previous.retry_at <= time) && !(previous.status === 'logged' && mode === 'on')) continue;
      if (previous && budget <= 0) continue;
      // Waiting before this device registered: the app was open then and showed it.
      if (item.createdAt < device.createdAt || budget <= 0) {
        record.run(userId, device.id, item.id, 'skipped', time);
        result.skipped++;
        continue;
      }
      budget--;
      if (previous) unrecord.run(userId, device.id, item.id);
      if (mode === 'log') {
        record.run(userId, device.id, item.id, 'logged', time);
        result.logged++;
        continue;
      }
      // Registration or preference may have changed while the previous delivery was awaited.
      if (!needsYouNotificationsEnabled(userId) || !pushDevices(userId).some(current => current.id === device.id)) break;
      if (record.run(userId, device.id, item.id, 'sending', time).changes === 0) continue;
      let outcome: PushOutcome;
      try { outcome = await sender!.send(device, pushMessageFor(item)); } catch {
        // The request may have reached Apple: never send it again.
        outcome = 'uncertain';
      }
      if (outcome === 'retry') {
        const attempts = (previous?.attempts ?? 0) + 1;
        db.prepare('UPDATE push_sent SET status=?,attempts=?,retry_at=? WHERE user_id=? AND device_id=? AND item_id=?')
          .run(attempts >= 3 ? 'rejected' : 'retry', attempts, time + 60_000 * attempts, userId, device.id, item.id);
        continue;
      }
      if (outcome === 'gone') { forgetPushDevice(userId, device.id); result.gone++; break; }
      setStatus.run(outcome, userId, device.id, item.id);
      if (outcome === 'sent') result.sent++;
    }
  }

  if (mode === 'log' && result.logged > 0) {
    observe({ flag: 'remote_push', kind: 'send', decision: 'would_send', userId, detail: { items: result.logged, devices: devices.map((d) => tokenLabel(d.token)) } });
  }
  const waiting = new Set(items.map((i) => i.id));
  const old = db.prepare('SELECT device_id, item_id FROM push_sent WHERE user_id=? AND created_at<?').all(userId, time - SENT_RETENTION_MS) as { device_id: string; item_id: string }[];
  for (const row of old) if (!waiting.has(row.item_id)) unrecord.run(userId, row.device_id, row.item_id);
  return result;
}
