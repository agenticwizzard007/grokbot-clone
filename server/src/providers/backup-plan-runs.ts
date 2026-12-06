/**
 * The backup run table and its one reader on the request path (S21, flag backup_plan; see providers/backup-plan.ts).
 * Kept free of agent imports: agent/binding.ts reads backupCliFor for every agentCli call, and binding.ts loads early.
 * Mode off or log never overrides a provider and reads only the flag.
 */
import { addColumn, db } from '../db.js';
import { flagMode } from '../lib/flags.js';
import { isCliProvider, type CliProvider } from '../cli/store.js';

export type BackupReason = 'plan_hold' | 'plan_limit';

addColumn('bots', 'backup_plan', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS backup_plan_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  from_job_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  from_provider TEXT NOT NULL,
  to_provider TEXT NOT NULL,
  reason TEXT NOT NULL,
  window TEXT,
  resets_at INTEGER,
  created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS backup_plan_runs_from ON backup_plan_runs(user_id, from_job_id);
CREATE INDEX IF NOT EXISTS backup_plan_runs_job ON backup_plan_runs(user_id, job_id);`);

export const backupPlanOn = (userId: string | null | undefined) => !!userId && flagMode('backup_plan', userId) === 'on';

export interface BackupRun {
  id: string; botId: string; fromJobId: string; jobId: string; from: CliProvider; to: CliProvider; reason: BackupReason;
  window: string | null; resetsAt: number | null; createdAt: number;
}
export interface RunRow { id: string; bot_id: string; from_job_id: string; job_id: string; from_provider: string; to_provider: string; reason: string; window: string | null; resets_at: number | null; created_at: number }
export const toRun = (r: RunRow): BackupRun => ({ id: r.id, botId: r.bot_id, fromJobId: r.from_job_id, jobId: r.job_id, from: r.from_provider as CliProvider,
  to: r.to_provider as CliProvider, reason: r.reason as BackupReason, window: r.window, resetsAt: r.resets_at, createdAt: r.created_at });

/** The backup run a job is, or null. */
export function backupRunOf(userId: string, botId: string, jobId: string | null | undefined): BackupRun | null {
  if (!jobId) return null;
  const row = db.prepare('SELECT * FROM backup_plan_runs WHERE user_id=? AND bot_id=? AND job_id=? LIMIT 1').get(userId, botId, jobId) as RunRow | undefined;
  return row ? toRun(row) : null;
}

/**
 * agentCli's backup override, read through binding.ts boundCli: the other plan for a backup job of this Bot, or for a
 * continuation of one (parentJobId). undefined: no override. Mode off or log never overrides and reads only the flag.
 */
export function backupCliFor(userId: string, botId: string, jobId: string | null | undefined): CliProvider | undefined {
  if (!jobId || !backupPlanOn(userId)) return undefined;
  try {
    let id: string | null | undefined = jobId;
    for (let depth = 0; id && depth < 8; depth++) {
      const run = backupRunOf(userId, botId, id);
      if (run) return isCliProvider(run.to) ? run.to : undefined;
      id = (db.prepare("SELECT json_extract(trigger,'$.parentJobId') parent FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=?").get(id, userId, botId) as { parent: string | null } | undefined)?.parent;
    }
  } catch { /* no override */ }
  return undefined;
}
