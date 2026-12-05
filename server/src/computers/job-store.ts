import { db } from '../db.js';

/**
 * Background computer jobs (computer_job_* tools): long-running commands detached on the user's cloud VM.
 * The records live here so they survive app restarts and deploys; the VM keeps each job's real state in
 * its folder (/home/agent/bots/<botId>/jobs/<jobId>) and computers/jobs.ts reconciles the two.
 * This module only touches the database, so agent job recovery can use it without loading providers.
 */

db.exec(`CREATE TABLE IF NOT EXISTS computer_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  agent_job_id TEXT,
  waiter_job_id TEXT,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('starting','running','succeeded','failed','cancelled','lost')),
  pid INTEGER,
  exit_code INTEGER,
  heartbeat_at INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  checked_at INTEGER,
  excerpt TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS computer_jobs_active ON computer_jobs(status, user_id);
CREATE INDEX IF NOT EXISTS computer_jobs_bot ON computer_jobs(bot_id, created_at);`);
// The optional time limit the Bot gave (computer_job_start time_limit_minutes). Added later, so guarded.
// A job that hits it keeps the stored status 'failed' (exit code 124); jobs.ts derives "timed out" from it.
if (!(db.prepare('PRAGMA table_info(computer_jobs)').all() as { name: string }[]).some((c) => c.name === 'time_limit_sec')) {
  db.exec('ALTER TABLE computer_jobs ADD COLUMN time_limit_sec INTEGER');
}

export type ComputerJobStatus = 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'lost';
export const ACTIVE_JOB_STATUSES: readonly ComputerJobStatus[] = ['starting', 'running'];
export const isActiveJob = (status: string) => status === 'starting' || status === 'running';

export interface ComputerJobRow {
  id: string; user_id: string; bot_id: string; agent_job_id: string | null; waiter_job_id: string | null;
  name: string; command: string; status: ComputerJobStatus; pid: number | null; exit_code: number | null;
  heartbeat_at: number | null; started_at: number | null; finished_at: number | null; checked_at: number | null;
  excerpt: string | null; error: string | null; created_at: number; updated_at: number;
  /** The time limit in seconds when the job was started with one, else null. */
  time_limit_sec: number | null;
}

export const getComputerJob = (id: string) => db.prepare('SELECT * FROM computer_jobs WHERE id=?').get(id) as ComputerJobRow | undefined;

/** Running (or starting) background jobs for this account: they keep its VM awake. */
export const runningComputerJobs = (userId: string) =>
  (db.prepare("SELECT COUNT(*) n FROM computer_jobs WHERE user_id=? AND status IN ('starting','running')").get(userId) as { n: number }).n;

/** A running job whose VM heartbeat is older than this (on an awake VM) is treated as possibly gone. */
export const JOB_STALE_MS = Math.max(30, Number(process.env.COMPUTER_JOB_STALE_SEC ?? 120)) * 1000;

/**
 * Does a background job keep this Bot's chat turn alive (run watchdog, activity/watchdog.ts)? Yes while one of
 * its jobs is starting, has a fresh heartbeat from the VM, or is frozen on a suspended VM (it continues when an
 * agent wakes it). A job with a stale heartbeat on an awake VM, or one marked lost or finished, does not. The
 * watchdog only ends the chat turn; the job itself runs detached on the VM and is never touched by it.
 */
export function backgroundJobKeepsTurnAlive(botId: string, at = Date.now()): boolean {
  let rows: { status: string; heartbeat_at: number | null; created_at: number; vm_status: string | null }[];
  try {
    rows = db.prepare(`SELECT j.status, j.heartbeat_at, j.created_at, (SELECT status FROM vms v WHERE v.user_id=j.user_id) vm_status
      FROM computer_jobs j WHERE j.bot_id=? AND j.status IN ('starting','running')`).all(botId) as typeof rows;
  } catch { return false; }
  return rows.some((r) => {
    if (r.vm_status && ['suspending', 'suspended'].includes(r.vm_status)) return true; // frozen with the VM's memory
    if (r.status === 'starting') return at - r.created_at < 120_000;
    return r.heartbeat_at !== null && at - r.heartbeat_at < JOB_STALE_MS;
  });
}

/** Tools that only read a background job's state: safe to leave in flight across a restart. */
export const JOB_READ_TOOLS = ['computer_job_poll', 'computer_job_tail', 'computer_job_list'] as const;

/**
 * The background job an interrupted agent turn was waiting on, if its turn can be resumed safely:
 * it was waiting in computer_job_poll (or started a job that is still running), the job had already
 * started (no start in flight), and no other action of the turn was in flight (nothing uncertain).
 */
export function resumableComputerWait(agentJob: { id: string; bot_id: string; started_at: number | null }): ComputerJobRow | null {
  const job = db.prepare(`SELECT * FROM computer_jobs WHERE bot_id=? AND (waiter_job_id=? OR (agent_job_id=? AND status IN ('starting','running')))
    ORDER BY (waiter_job_id=?) DESC, created_at DESC LIMIT 1`).get(agentJob.bot_id, agentJob.id, agentJob.id, agentJob.id) as ComputerJobRow | undefined;
  if (!job || job.status === 'starting') return null;
  const reads = JSON.stringify(JOB_READ_TOOLS);
  // Recovery marks in-flight dispatches 'uncertain' before this runs; either state means the outcome is unknown.
  const inFlight = db.prepare(`SELECT 1 FROM tool_dispatches WHERE bot_id=? AND state IN ('dispatching','uncertain') AND created_at>=?
    AND tool NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(agentJob.bot_id, agentJob.started_at ?? 0, reads);
  return inFlight ? null : job;
}
