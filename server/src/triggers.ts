import { isTenant, tenantId } from './deployment.js';
import { gatewayRequest } from './runtime/gateway-client.js';
import { db, now } from './db.js';
import { APPS_OFF, composio } from './composio.js';
import { heldLegacyOwners, legacyWorkHeld } from './security/legacy-work.js';
import { eventAppName } from './lib/event-app.js';
import { importReconnectNote } from './agent-file/reconnect-note.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { waitForTriggerSubscription } from './trigger-subscription.js';
import { checkRoutineCreate } from './routine-limits.js';
import { retainTriggerEvent, drainTriggerEvents } from './trigger-events.js';

/**
 * Event routines: Composio triggers (e.g. GMAIL_NEW_GMAIL_MESSAGE, SLACK_RECEIVE_MESSAGE,
 * GITHUB_PULL_REQUEST_EVENT) that wake a bot with a prompt. Stored in the `routines` table
 * with schedule `event:<TRIGGER_SLUG>` so they show up alongside cron routines.
 * Delivery uses Composio's realtime subscription (no public webhook URL needed).
 */

let enqueueFn: ((botId: string, t: any) => string | void) | null = null;
let drainTimer: ReturnType<typeof setInterval> | undefined;
let drainScheduled = false;
let reconciliationTimer: ReturnType<typeof setInterval> | undefined;
let subscribed = false;
let subscriptionAttempt: Promise<void> | null = null;
const routineChanges = new Map<string, Promise<void>>();
let subscriptionClient: ReturnType<typeof composio> | null = null;
let subscriptionChange: Promise<void> = Promise.resolve();

export const isEventSchedule = (schedule: string) => schedule.startsWith('event:');

/** Background activation retries: 1, 2, 4 ... minutes, at most one hour apart, then a final error. */
export const ACTIVATION_RETRY_BASE_MS = 60_000;
export const ACTIVATION_RETRY_MAX_MS = 3600_000;
export const MAX_ACTIVATION_ATTEMPTS = 12;
export const activationRetryDelay = (attempts: number) =>
  Math.min(ACTIVATION_RETRY_MAX_MS, ACTIVATION_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
export const reconnectFailedText = (schedule: string) => {
  const app = eventAppName(schedule);
  return `Could not reconnect ${app}. Reconnect it, then turn the routine on.`;
};
export const pauseFailedText = (schedule: string) =>
  `Paused locally, but could not pause ${eventAppName(schedule)} events. Reconnect the app, then pause the routine again.`;
export const MISSING_TRIGGER_TEXT = 'This routine is not connected to an app event. Set it up again to turn it on.';

export async function initTriggers(enqueue: (botId: string, t: any) => string | void) {
  enqueueFn = enqueue;
  drainTimer ??= setInterval(() => drainTriggerEvents(enqueueFn!), 1000).unref();
  reconciliationTimer ??= setInterval(() => {
    void retryPendingEventRoutines().catch(() => console.warn('[triggers] reconciliation deferred'));
  }, 60_000).unref();
  drainTriggerEvents(enqueue);
  await reconcileEventRoutines();
}

async function ensureSubscribed() {
  if (isTenant || subscribed) return;
  if (subscriptionAttempt) return subscriptionAttempt;
  const client = composio();
  subscriptionAttempt = Promise.resolve().then(async () => {
    try {
      await subscriptionClient?.triggers.unsubscribe();
      subscriptionClient = client;
      let failed = false;
      await client.triggers.subscribe(
        (data: any) => { if (subscriptionClient === client) onTrigger(data); },
        undefined,
        () => {
          if (subscriptionClient !== client) return;
          failed = true;
          subscribed = false;
          failActiveSubscriptions();
        },
      );
      if (failed) throw new Error('Event subscription failed.');
      await waitForTriggerSubscription(client);
      if (failed) throw new Error('Event subscription failed.');
      subscribed = true;
      console.log('[triggers] realtime subscription active');
    } catch (e) {
      subscribed = false;
      subscriptionClient = null;
      await client.triggers.unsubscribe().catch(() => {});
      throw e;
    } finally { subscriptionAttempt = null; }
  });
  return subscriptionAttempt;
}

/** Only idempotent subscription/toggle operations are retried, never trigger creation. */
async function retryChange(change: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt++) {
    try { await change(); return; }
    catch (e) {
      if (attempt === 2) throw e;
      await new Promise(resolve => setTimeout(resolve, 100 * 3 ** attempt));
    }
  }
}

function emitRoutine(routineId: string) {
  const row = db.prepare('SELECT r.bot_id,b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=?').get(routineId) as any;
  if (row) hub.emit(row.user_id, { type: 'routines', botId: row.bot_id });
}

function failActiveSubscriptions() {
  const rows = db.prepare("SELECT id FROM routines WHERE schedule LIKE 'event:%' AND enabled=1").all() as { id: string }[];
  db.prepare("UPDATE routines SET enabled=0,activation_target=COALESCE(activation_target,1),activation_error=? WHERE schedule LIKE 'event:%' AND enabled=1")
    .run('Event delivery could not connect. Check the connected app and retry.');
  for (const row of rows) emitRoutine(row.id);
}

/** Reapply saved intent after a crash, including provider changes made before a local commit. */
async function reconcileEventRoutines() {
  settleMissingTriggers();
  // Routines that already reached the final reconnect error stay off until the owner acts.
  const rows = db.prepare(`SELECT id,COALESCE(activation_target,enabled) target FROM routines WHERE schedule LIKE 'event:%'
    AND NOT (activation_target IS NULL AND enabled=0 AND activation_error IS NOT NULL)`).all() as { id: string; target: number }[];
  // Do not advertise enabled routines while their delivery subscription is being restored.
  db.prepare("UPDATE routines SET activation_target=COALESCE(activation_target,enabled),enabled=0 WHERE schedule LIKE 'event:%' AND enabled=1 AND COALESCE(activation_target,enabled)=1").run();
  await Promise.allSettled(rows.map(row => setEventRoutineEnabled(row.id, !!row.target, { background: true })));
}

/** Rows with no provider trigger (for example imported routines) can never connect. Settle them
 * once: a pause simply completes, an enable stays off with an error the owner can act on. */
function settleMissingTriggers(ids?: string[]) {
  const scope = ids ? `AND id IN (SELECT value FROM json_each(?))` : '';
  const rows = db.prepare(`SELECT * FROM routines WHERE schedule LIKE 'event:%'
    AND (activation_target IS NOT NULL OR activation_error LIKE 'Routine pause failed%')
    AND (trigger_id IS NULL OR trigger_id='') ${scope}`).all(...(ids ? [JSON.stringify(ids)] : [])) as { id: string; bot_id: string; name: string; schedule: string; trigger_id: string | null; activation_target: number | null }[];
  if (!rows.length) return;
  const settle = db.prepare(`UPDATE routines SET enabled=0,activation_error=CASE WHEN activation_target=1 THEN ? ELSE NULL END,
    activation_target=NULL,activation_attempts=0,activation_retry_at=NULL WHERE id=?`);
  for (const row of rows) if (!routineChanges.has(row.id) && settle.run(importReconnectNote(row) ?? MISSING_TRIGGER_TEXT, row.id).changes) emitRoutine(row.id);
}

/** Retry persisted intent for due routines only. Each routine backs off on its own, and after
 * MAX_ACTIVATION_ATTEMPTS it stops with a final error the owner sees. Never overtakes owner changes. */
export async function retryPendingEventRoutines(time = now()) {
  if (!db.open) return;
  const held = JSON.stringify(heldLegacyOwners());
  const tenant = isTenant ? tenantId : null;
  const due = db.prepare(`SELECT r.id,r.activation_target target,r.trigger_id FROM routines r JOIN bots b ON b.id=r.bot_id
    WHERE r.activation_target IS NOT NULL AND (r.activation_retry_at IS NULL OR r.activation_retry_at<=?)
      AND r.schedule LIKE 'event:%' AND (? IS NULL OR b.user_id=?) AND b.user_id NOT IN (SELECT value FROM json_each(?))
    ORDER BY r.activation_retry_at,r.id LIMIT 50`).all(time, tenant, tenant, held) as { id: string; target: number; trigger_id: string | null }[];
  const missing = due.filter(r => !r.trigger_id).map(r => r.id);
  if (missing.length) settleMissingTriggers(missing);
  const batch = due.filter(r => r.trigger_id && !routineChanges.has(r.id));
  await Promise.allSettled(batch.map(r => setEventRoutineEnabled(r.id, !!r.target, { background: true, time })));
}

/** Live key changes must reconnect event delivery to the current project too. */
export function refreshTriggerSubscription(): Promise<void> {
  if (isTenant) return Promise.resolve();
  subscriptionChange = subscriptionChange.catch(() => {}).then(async () => {
    await subscriptionAttempt?.catch(() => {});
    const next = env.composioEnabled ? composio() : null;
    // A changed app configuration is a reason to try again now, not at the next backoff slot.
    db.prepare('UPDATE routines SET activation_retry_at=NULL WHERE activation_target IS NOT NULL AND activation_retry_at IS NOT NULL').run();
    if (subscriptionClient === next && subscribed) { await retryPendingEventRoutines(); return; }
    const previous = subscriptionClient;
    subscriptionClient = null;
    subscribed = false;
    await previous?.triggers.unsubscribe();
    if (!next) { failActiveSubscriptions(); return; }
    if (!enqueueFn) return;
    const active = db.prepare("SELECT 1 FROM routines WHERE schedule LIKE 'event:%' AND COALESCE(activation_target,enabled)=1 LIMIT 1").get();
    if (active) {
      try { await retryChange(ensureSubscribed); }
      catch {
        failActiveSubscriptions();
        throw new Error('Event delivery could not connect. Check the connected app and retry.');
      }
    }
    await retryPendingEventRoutines();
  });
  return subscriptionChange;
}

export function onTrigger(data: any, deliveryId?: string) {
  retainTriggerEvent(data, deliveryId);
  // The inbox's outer transaction must commit before any model work can start.
  if (drainScheduled) return;
  drainScheduled = true;
  queueMicrotask(() => {
    drainScheduled = false;
    if (enqueueFn) drainTriggerEvents(enqueueFn);
  });
}

export async function listTriggerTypes(toolkit: string) {
  const r: any = isTenant ? await gatewayRequest(tenantId, 'trigger-types', { toolkit }) : await composio().triggers.listTypes({ toolkits: [toolkit] } as any);
  const items: any[] = r?.items ?? r ?? [];
  return items.slice(0, 40).map((t) => ({
    slug: t.slug,
    name: t.name,
    description: String(t.description ?? '').slice(0, 300),
    config: t.config?.properties ? { properties: t.config.properties, required: t.config.required ?? [] } : t.config ?? {},
  }));
}

export async function createEventRoutine(userId: string, botId: string, a: { name: string; prompt: string; trigger_slug: string; config?: Record<string, unknown> }) {
  if (!env.composioEnabled) throw new Error(APPS_OFF);
  // A failed initial connection must not create an orphaned active provider trigger.
  try { await retryChange(ensureSubscribed); }
  catch { throw new Error('Routine activation failed. Check the connected app and try again.'); }
  const slug = a.trigger_slug.toUpperCase();
  const res: any = isTenant ? await gatewayRequest(userId, 'trigger-create', { slug, config: a.config ?? {} }) : await composio().triggers.create(userId, slug, { triggerConfig: a.config ?? {} } as any);
  const triggerId = res?.triggerId ?? res?.trigger_id ?? res?.id;
  if (!triggerId) throw new Error(`Composio did not return a trigger id: ${JSON.stringify(res).slice(0, 200)}`);
  const id = `rt_${Math.random().toString(36).slice(2, 12)}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,trigger_id,trigger_config,activation_target) VALUES (?,?,?,?,?,?,0,?,?,?,1)')
    .run(id, botId, a.name, a.prompt, `event:${slug}`, 'UTC', now(), triggerId, JSON.stringify(a.config ?? {}));
  await setEventRoutineEnabled(id, true);
  return { id, triggerId };
}

/** Serialize changes per routine so a slow enable cannot overtake a later pause.
 * Owner changes start a fresh retry budget; background retries continue the current one. */
export function setEventRoutineEnabled(routineId: string, enabled: boolean, opts: { background?: boolean; time?: number } = {}): Promise<void> {
  const previous = routineChanges.get(routineId) ?? Promise.resolve();
  const change = previous.catch(() => {}).then(async () => {
    const r = db.prepare('SELECT * FROM routines WHERE id=?').get(routineId) as any;
    if (!r) throw new Error('Routine not found.');
    // Pending activation reserves a slot while enabled remains false. Recheck after queued changes.
    if (enabled && !r.enabled && r.activation_target !== 1) {
      const limit = checkRoutineCreate(r.bot_id, r.schedule, { timezone: r.timezone, excludeRoutineId: routineId });
      if (limit) throw new Error(limit);
    }
    if (!r.trigger_id) {
      // Nothing to reach at the provider. Imported definitions keep their saved reconnect guidance.
      const message = importReconnectNote(r) ?? MISSING_TRIGGER_TEXT;
      db.prepare('UPDATE routines SET enabled=0,activation_target=NULL,activation_error=?,activation_attempts=0,activation_retry_at=NULL WHERE id=?')
        .run(enabled ? message : null, routineId);
      emitRoutine(routineId);
      if (enabled) throw new Error(message);
      return;
    }
    db.prepare('UPDATE routines SET activation_target=?,activation_error=NULL WHERE id=?').run(enabled ? 1 : 0, routineId);
    if (!opts.background) db.prepare('UPDATE routines SET activation_attempts=0,activation_retry_at=NULL WHERE id=?').run(routineId);
    if (enabled) db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(routineId);
    emitRoutine(routineId);
    try {
      if (!env.composioEnabled) throw new Error(APPS_OFF);
      await retryChange(async () => {
        if (isTenant) {
          await gatewayRequest(tenantId, enabled ? 'trigger-enable' : 'trigger-disable', { triggerId: r.trigger_id });
        } else {
          // Connect delivery before enabling the provider, and share in-flight subscription setup.
          if (enabled) { await ensureSubscribed(); await composio().triggers.enable(r.trigger_id); }
          else await composio().triggers.disable(r.trigger_id);
        }
      });
      if (enabled && !isTenant && !subscribed) throw new Error('Event subscription failed.');
      db.prepare('UPDATE routines SET enabled=?,activation_target=NULL,activation_error=NULL,activation_attempts=0,activation_retry_at=NULL WHERE id=?').run(enabled ? 1 : 0, routineId);
    } catch {
      const time = opts.time ?? now();
      const attempts = ((db.prepare('SELECT activation_attempts n FROM routines WHERE id=?').get(routineId) as { n: number } | undefined)?.n ?? 0) + 1;
      if (attempts >= MAX_ACTIVATION_ATTEMPTS) {
        // Final state: off locally (events are ignored), no more background retries.
        const message = enabled ? reconnectFailedText(r.schedule) : pauseFailedText(r.schedule);
        db.prepare('UPDATE routines SET enabled=0,activation_target=NULL,activation_error=?,activation_attempts=?,activation_retry_at=NULL WHERE id=?')
          .run(message, attempts, routineId);
        throw new Error(message);
      }
      const message = enabled
        ? 'Routine activation failed. Check the connected app and retry.'
        : 'Routine pause failed. Check the connected app and retry.';
      db.prepare('UPDATE routines SET activation_error=?,activation_attempts=?,activation_retry_at=? WHERE id=?')
        .run(message, attempts, time + activationRetryDelay(attempts), routineId);
      throw new Error(message);
    } finally { emitRoutine(routineId); }
  });
  routineChanges.set(routineId, change);
  // Attach both handlers without creating an unhandled rejected cleanup promise.
  void change.then(() => cleanup(), () => cleanup());
  function cleanup() { if (routineChanges.get(routineId) === change) routineChanges.delete(routineId); }
  return change;
}

export function describeEvent(schedule: string) {
  const slug = schedule.slice(6);
  const words = slug.split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

/** Remove the Composio trigger behind an event routine (call before deleting the routine row). */
export async function deleteEventTrigger(routineId: string) {
  const r = db.prepare('SELECT trigger_id FROM routines WHERE id=?').get(routineId) as any;
  if (!r?.trigger_id) return;
  if (isTenant) { await gatewayRequest(tenantId, 'trigger-delete', { triggerId: r.trigger_id }); return; }
  try { await composio().triggers.delete(r.trigger_id); } catch (e) { console.warn('[triggers] delete failed', routineId, (e as Error).message); }
}
