/**
 * MPR-07.5 (S15, P0): a turn started by a background job's note, or by its wake on exit, MUST NOT start a new
 * background job, so a job can never keep itself (or a chain of jobs) alive through the Bot. computers/jobs.ts calls
 * this before computer_job_start does anything; agent/tools.ts is not edited.
 *
 * Such a turn is the agent job of a fired job_note wait (computers/job-notify.ts). Approval resumes and other
 * continuations carry the original turn as parentJobId, so the chain is followed.
 */
import { db } from '../db.js';

export const JOB_NOTE_WAIT_KIND = 'job_note';

export const JOB_NOTE_START_REFUSAL = 'This turn was started by a note from a background job, so it cannot start a new background job. '
  + 'Tell the person what the note said. A new job can start when they ask for it.';

/** True when this agent job (or the turn it continues) was started by a job note or a wake on exit. */
export function startedByJobNote(agentJobId: string | null | undefined): boolean {
  let id = agentJobId ?? null;
  for (let depth = 0; id && depth < 16; depth++) {
    const row = db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(id) as { trigger: string } | undefined;
    if (!row) return false;
    let trigger: { type?: string; waitId?: unknown; parentJobId?: unknown };
    try { trigger = JSON.parse(row.trigger); } catch { return false; }
    if (trigger.type === 'wait' && typeof trigger.waitId === 'string') {
      const wait = db.prepare('SELECT kind FROM bot_waits WHERE id=?').get(trigger.waitId) as { kind: string } | undefined;
      if (wait?.kind === JOB_NOTE_WAIT_KIND) return true;
    }
    id = typeof trigger.parentJobId === 'string' && trigger.parentJobId !== id ? trigger.parentJobId : null;
  }
  return false;
}
