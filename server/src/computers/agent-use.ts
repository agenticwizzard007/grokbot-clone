import { db } from '../db.js';
import { currentJobId } from '../usage-context.js';

/**
 * Agent computer activity, for idle suspend: a cloud VM sleeps a few minutes after the last time an
 * AGENT used it (a computer tool, the shell, browser tools, a background job). Only running turns that
 * actually used the computer keep it awake, plus a short grace for a follow-up waiting on a background
 * computer job. Queued turns, other follow-ups ("remind me next week"), page views, the live viewer and
 * Settings don't count: the next real computer call wakes the VM again.
 */

// Survives a server restart and a parked turn being replaced by its continuation.
db.exec(`CREATE TABLE IF NOT EXISTS computer_agent_jobs (
  job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  FOREIGN KEY(job_id) REFERENCES agent_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS computer_agent_jobs_owner ON computer_agent_jobs(user_id,bot_id,job_id);`);
// When the job last used the computer: bounds pre-wake to recent use and stale running jobs. Added later.
if (!(db.prepare('PRAGMA table_info(computer_agent_jobs)').all() as { name: string }[]).some((c) => c.name === 'used_at')) {
  db.exec('ALTER TABLE computer_agent_jobs ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0');
}

const minutes = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 60_000;
};
/** A running turn that has not touched the computer for this long no longer keeps it awake. */
export const RUNNING_WARM_MS = minutes('SWARM_VM_RUNNING_WARM_MIN', 30);
/** After a background computer job ends, a follow-up waiting on it keeps the VM awake this long. */
export const JOB_WAIT_WARM_MS = minutes('SWARM_VM_JOB_WAIT_WARM_MIN', 5);
/** Pre-wake only for Bots that used the computer this recently. */
export const PREWARM_RECENT_MS = minutes('SWARM_VM_PREWARM_RECENT_MIN', 15);

const lastUse = new Map<string, number>();

/** Record that an agent used this account's computer now (inside its turn, if any). */
export function noteAgentComputerUse(userId: string, at = Date.now(), jobId: string | null | undefined = currentJobId()) {
  lastUse.set(userId, Math.max(lastUse.get(userId) ?? 0, at));
  if (jobId) {
    try { db.prepare(`INSERT INTO computer_agent_jobs(job_id,user_id,bot_id,used_at)
      SELECT id,user_id,bot_id,? FROM agent_jobs WHERE id=? AND user_id=?
      ON CONFLICT(job_id) DO UPDATE SET used_at=max(used_at,excluded.used_at)`).run(at, jobId, userId); } catch { /* schema initializes lazily */ }
  }
}

/** When an agent last used this account's computer (0 = not since the server started). */
export const lastAgentComputerUse = (userId: string) => lastUse.get(userId) ?? 0;

/** Whether this Bot's agents used the computer since `since` (persisted, so it survives restarts). */
export function botUsedComputerSince(userId: string, botId: string, since: number): boolean {
  try {
    return !!db.prepare('SELECT 1 FROM computer_agent_jobs WHERE user_id=? AND bot_id=? AND used_at>=? LIMIT 1').get(userId, botId, since);
  } catch { return false; }
}

/**
 * Bots keeping the VM awake: running turns (parked durable runs included) that used the computer recently,
 * and follow-ups waiting on a background computer job that is running or ended moments ago.
 */
export function computerBotsBusy(userId: string, at = Date.now()): string[] {
  const bots = new Set<string>();
  try {
    const active = db.prepare(`SELECT DISTINCT j.bot_id FROM agent_jobs j JOIN computer_agent_jobs c
      ON c.job_id=j.id AND c.user_id=j.user_id
      WHERE j.user_id=? AND j.state='running' AND c.used_at>=?`).all(userId, at - RUNNING_WARM_MS) as { bot_id: string }[];
    for (const row of active) bots.add(row.bot_id);
  } catch { /* schema initializes lazily */ }
  try {
    const waiting = db.prepare(`SELECT DISTINCT w.bot_id FROM bot_waits w JOIN computer_jobs cj
      ON cj.id=json_extract(w.spec,'$.jobId') AND cj.user_id=w.user_id
      WHERE w.user_id=? AND w.kind='computer_job_done' AND w.status='waiting' AND w.expires_at>?
        AND (cj.status IN ('starting','running') OR COALESCE(cj.finished_at,cj.updated_at)>=?)`).all(userId, at, at - JOB_WAIT_WARM_MS) as { bot_id: string }[];
    for (const row of waiting) bots.add(row.bot_id);
  } catch { /* waits and computer jobs are optional */ }
  return [...bots];
}

export function computerTurnRunning(userId: string): boolean {
  return computerBotsBusy(userId).length > 0;
}

/** Tests only. */
export function resetAgentComputerUse() { lastUse.clear(); db.exec('DELETE FROM computer_agent_jobs'); }
