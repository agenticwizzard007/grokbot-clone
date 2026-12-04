import { plural } from './lib/plural.js';
import { db, now as dbNow } from './db.js';
import { env } from './env.js';
import { getLive } from './store.js';
import { suspendComputer } from './computers/orgo-box.js';
import { isBotBusy } from './agent/loop.js';

/**
 * Computer hibernation.
 *   Cloud VMs (COMPUTER_PROVIDER=cloudvm): suspend a user's VM SWARM_IDLE_SUSPEND_MIN minutes (default 3)
 *   after the last AGENT activity on it, unless a background computer job is running or an agent turn
 *   that used the computer is still running. Viewers and page views neither wake nor keep a VM awake.
 *   Orgo boxes: suspend when no bot turn runs and no viewer is connected for the idle window (default 20).
 * The next agent computer tool call wakes it again.
 */

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const idleConfig = {
  idleMin: num(process.env.SWARM_IDLE_SUSPEND_MIN, env.computerProvider === 'cloudvm' ? 3 : 20),
  sweepSec: num(process.env.SWARM_IDLE_SWEEP_SEC, env.computerProvider === 'cloudvm' ? 30 : 60),
  /** Log decisions but never call suspend (for test servers sharing a real VM). */
  dryRun: process.env.SWARM_IDLE_DRY_RUN === '1',
};

// ---------- viewer tracking (called from local.ts; shown in Settings, keeps only Orgo boxes awake) ----------

const viewers = new Map<string, number>();
const lastBusy = new Map<string, number>();

export function viewerOpened(userId: string) {
  viewers.set(userId, (viewers.get(userId) ?? 0) + 1);
  lastBusy.set(userId, Date.now());
  console.log(`[idle] viewer connected user=${userId} (now ${viewers.get(userId)})`);
}

export function viewerClosed(userId: string) {
  const n = Math.max(0, (viewers.get(userId) ?? 1) - 1);
  if (n) viewers.set(userId, n); else viewers.delete(userId);
  lastBusy.set(userId, Date.now());
  console.log(`[idle] viewer disconnected user=${userId} (now ${n})`);
}

export const viewerCount = (userId: string) => viewers.get(userId) ?? 0;

// ---------- decision logic (pure, unit-testable) ----------

export interface IdleDeps {
  now(): number;
  /** Computers we might suspend. */
  computers(): { userId: string; status: string }[];
  /** Why this account's computer must stay awake now (a background job, a turn using it), or null. */
  busy(userId: string): string | null;
  /** Latest agent activity on the computer (or when it last woke). */
  lastActivity(userId: string): number;
  suspend(userId: string): Promise<void>;
  log(msg: string): void;
}

export type IdleDecision = { action: 'busy'; reason: string } | { action: 'wait'; idleMs: number } | { action: 'suspend'; idleMs: number };

export function createIdleWatcher(deps: IdleDeps, opts: { idleMs: number; dryRun?: boolean }) {
  const startedAt = deps.now();
  const busyAt = new Map<string, number>();
  const announced = new Set<string>();
  const inFlight = new Set<string>();

  function decide(userId: string): IdleDecision {
    const reason = deps.busy(userId);
    if (reason) {
      busyAt.set(userId, deps.now());
      announced.delete(userId);
      return { action: 'busy', reason };
    }
    const last = Math.max(busyAt.get(userId) ?? startedAt, deps.lastActivity(userId));
    const idleMs = deps.now() - last;
    return idleMs >= opts.idleMs ? { action: 'suspend', idleMs } : { action: 'wait', idleMs };
  }

  async function sweep(): Promise<Record<string, IdleDecision>> {
    const out: Record<string, IdleDecision> = {};
    for (const c of deps.computers()) {
      if (c.status !== 'running' || inFlight.has(c.userId)) continue;
      const d = decide(c.userId);
      out[c.userId] = d;
      if (d.action !== 'suspend') continue;
      const mins = Math.round(d.idleMs / 6000) / 10;
      if (opts.dryRun) {
        if (!announced.has(c.userId)) deps.log(`[idle] (dry run) would suspend computer for user=${c.userId} after ${mins} min idle`);
        announced.add(c.userId);
        continue;
      }
      inFlight.add(c.userId);
      deps.log(`[idle] suspending computer for user=${c.userId}: no agent activity for ${mins} min`);
      try {
        await deps.suspend(c.userId);
      } catch (e: any) {
        deps.log(`[idle] suspend failed for user=${c.userId}: ${e?.message ?? e}`);
        busyAt.set(c.userId, deps.now()); // back off a full window before retrying
      } finally {
        inFlight.delete(c.userId);
      }
    }
    return out;
  }

  return { decide, sweep };
}

// ---------- production wiring ----------

/** Which computers to watch and how to suspend them. Defaults to Orgo boxes; cloudvm.ts passes its VMs. */
export interface IdleSource {
  computers(): { userId: string; status: string }[];
  suspend(userId: string): Promise<void>;
  /** Replaces the default "a turn is running or a viewer is open" check. */
  busy?(userId: string): string | null;
  /** Replaces the default activity time (bot and computer rows). */
  lastActivity?(userId: string): number;
}

const anyTurnRunning = (userId: string) => (db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as any[]).some((b) => isBotBusy(b.id) || getLive(b.id).isRunning);

export function startIdleWatcher(source?: IdleSource) {
  const watcher = createIdleWatcher(
    {
      now: dbNow,
      computers: source?.computers ?? (() => (db.prepare("SELECT user_id, status FROM computers WHERE orgo_id IS NOT NULL").all() as any[]).map((r) => ({ userId: r.user_id, status: r.status }))),
      busy: source?.busy ?? ((userId) => anyTurnRunning(userId) ? 'turn running' : viewerCount(userId) ? plural(viewerCount(userId), 'viewer') : null),
      lastActivity: source?.lastActivity ?? ((userId) => {
        const b = db.prepare('SELECT MAX(updated_at) t FROM bots WHERE user_id=?').get(userId) as any;
        const c = db.prepare('SELECT updated_at t FROM computers WHERE user_id=?').get(userId) as any;
        return Math.max(b?.t ?? 0, c?.t ?? 0, lastBusy.get(userId) ?? 0);
      }),
      suspend: source?.suspend ?? ((userId) => suspendComputer(userId, 'idle')),
      log: (m) => console.log(m),
    },
    { idleMs: idleConfig.idleMin * 60_000, dryRun: idleConfig.dryRun },
  );
  const timer = setInterval(() => { watcher.sweep().catch((e) => console.warn('[idle] sweep failed', e)); }, idleConfig.sweepSec * 1000);
  timer.unref?.();
  console.log(`[idle] hibernation after ${idleConfig.idleMin} min without ${source?.busy ? 'agent activity' : 'turns or viewers'}${idleConfig.dryRun ? ' (dry run)' : ''}`);
  return { watcher, stop: () => clearInterval(timer) };
}
