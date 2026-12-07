import { db } from '../db.js';
import { currentJobId } from '../usage-context.js';

/**
 * Agent computer activity, for idle suspend: a cloud VM sleeps a few minutes after the last time an
 * AGENT used it (a computer tool, the shell, browser tools, a background job), unless an agent turn
 * is active, queued, or parked after computer use. Page views, the live viewer and Settings don't count.
 */

// Survives a server restart and a parked turn being replaced by its continuation.
db.exec(`CREATE TABLE IF NOT EXISTS computer_agent_jobs (
  job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  FOREIGN KEY(job_id) REFERENCES agent_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS computer_agent_jobs_owner ON computer_agent_jobs(user_id,bot_id,job_id);`);
const lastUse = new Map<string, number>();

/** Record that an agent used this account's computer now (inside its turn, if any). */
export function noteAgentComputerUse(userId: string, at = Date.now(), jobId: string | null | undefined = currentJobId()) {
  lastUse.set(userId, Math.max(lastUse.get(userId) ?? 0, at));
  if (jobId) {
    try { db.prepare(`INSERT OR IGNORE INTO computer_agent_jobs(job_id,user_id,bot_id)
      SELECT id,user_id,bot_id FROM agent_jobs WHERE id=? AND user_id=?`).run(jobId, userId); } catch { /* schema initializes lazily */ }
  }
}

/** When an agent last used this account's computer (0 = not since the server started). */
export const lastAgentComputerUse = (userId: string) => lastUse.get(userId) ?? 0;

/** Active and queued agent jobs, plus unexpired parked jobs that used the computer. */
export function computerBotsBusy(userId: string): string[] {
  const bots = new Set<string>();
  try {
    // Keep an existing VM awake even while a job is thinking before its first computer call.
    // Durable runs remain running with parked_at set, then queue the same ID on automatic or manual resume.
    const active = db.prepare(`SELECT DISTINCT bot_id FROM agent_jobs
      WHERE user_id=? AND state IN ('queued','running')`).all(userId) as { bot_id: string }[];
    for (const row of active) bots.add(row.bot_id);
  } catch { /* schema initializes lazily */ }
  try {
    const parked = db.prepare(`SELECT DISTINCT w.bot_id FROM bot_waits w JOIN computer_agent_jobs c
      ON c.job_id=w.origin_job_id AND c.user_id=w.user_id AND c.bot_id=w.bot_id
      WHERE w.user_id=? AND w.status='waiting' AND w.expires_at>?`).all(userId, Date.now()) as {bot_id: string}[];
    for (const row of parked) bots.add(row.bot_id);
  } catch { /* waits are optional */ }
  return [...bots];
}

export function computerTurnRunning(userId: string): boolean {
  return computerBotsBusy(userId).length > 0;
}

/** Tests only. */
export function resetAgentComputerUse() { lastUse.clear(); db.exec('DELETE FROM computer_agent_jobs'); }
