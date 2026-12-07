import fs from 'node:fs';
import path from 'node:path';

/** A short-lived, host-local lease made only by the explicit test-account probe.
 * It prevents the normal idle sweeper from suspending a VM halfway through a no-model benchmark.
 * No HTTP route creates these files and no production database rows are changed.
 */
export function browserProbeActive(databasePath: string, userId: string, at = Date.now()): boolean {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) return false;
  try {
    const file = path.join(path.dirname(databasePath), 'browser-latency-probes', `${userId}.json`);
    if (fs.statSync(file).size > 1024) return false;
    const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof lease.runId === 'string' && Number.isFinite(lease.expiresAt)
      && lease.expiresAt > at && lease.expiresAt <= at + 30 * 60_000;
  } catch { return false; }
}
