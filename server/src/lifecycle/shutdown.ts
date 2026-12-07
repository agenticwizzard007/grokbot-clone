/** One process-wide admission fence. HTTP stays up until checkpoints are durable. */
let draining = false;
let installed = false;
let shutdown: Promise<void> | undefined;
const participants = new Set<{ drain?: () => void | Promise<void>; force?: () => void; close?: () => void }>();
export const isDraining = () => draining;
export class ShutdownPause extends Error {
  constructor() { super('Paused for an app update.'); }
}
export function registerShutdown(participant: { drain?: () => void | Promise<void>; force?: () => void; close?: () => void }) {
  participants.add(participant);
  return () => { participants.delete(participant); };
}
export function drainAndExit(signal: NodeJS.Signals) {
  return shutdown ??= (async () => {
    draining = true;
    const started = Date.now();
    console.log('[shutdown] drain start');
    // Ctrl+C in development drains briefly; deploys (SIGTERM) and production keep the full window.
    const interactive = signal === 'SIGINT' && process.env.NODE_ENV !== 'production' && process.env.SWARM_DRAIN_TIMEOUT_MS === undefined;
    const configured = interactive ? 3_000 : Number(process.env.SWARM_DRAIN_TIMEOUT_MS ?? 90_000);
    const timeout = Number.isFinite(configured) ? Math.max(1, Math.min(110_000, configured)) : 90_000;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, timeout); });
    try {
      const { noteStopSignal } = await import('../lib/boot-reason.js');
      noteStopSignal(signal);
      await Promise.race([Promise.allSettled([...participants].map(p => p.drain?.())), deadline]);
      for (const p of participants) p.force?.();
      const { db } = await import('../db.js');
      db.pragma('wal_checkpoint(TRUNCATE)');
      for (const p of participants) p.close?.();
      console.log(`[shutdown] drained in ${Date.now() - started} ms`);
    } catch { console.error('[shutdown] checkpoint flush failed; boot recovery will verify unfinished work'); }
    finally { clearTimeout(timer!); process.exit(0); }
  })();
}
export function installShutdown() {
  if (installed) return;
  installed = true;
  // Repeated signals must not bypass the deadline or interrupt a checkpoint, except a second
  // Ctrl+C in development, which exits now. Boot recovery verifies anything left unfinished.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => {
    if (signal === 'SIGINT' && shutdown && process.env.NODE_ENV !== 'production') process.exit(130);
    void drainAndExit(signal);
  });
}
