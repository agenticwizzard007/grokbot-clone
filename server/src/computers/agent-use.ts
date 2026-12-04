import { db } from '../db.js';
import { currentJobId } from '../usage-context.js';

/**
 * Agent computer activity, for idle suspend: a cloud VM sleeps a few minutes after the last time an
 * AGENT used it (a computer tool, the shell, browser tools, a background job), unless an agent turn
 * that used the computer is still running. Page views, the live viewer and Settings don't count.
 */

const lastUse = new Map<string, number>();
/** userId -> agent job ids (turns) that used the computer and may still be running. */
const turns = new Map<string, Set<string>>();

/** Record that an agent used this account's computer now (inside its turn, if any). */
export function noteAgentComputerUse(userId: string, at = Date.now(), jobId: string | null | undefined = currentJobId()) {
  lastUse.set(userId, Math.max(lastUse.get(userId) ?? 0, at));
  if (jobId) {
    let set = turns.get(userId);
    if (!set) turns.set(userId, set = new Set());
    set.add(jobId);
  }
}

/** When an agent last used this account's computer (0 = not since the server started). */
export const lastAgentComputerUse = (userId: string) => lastUse.get(userId) ?? 0;

/** Is an agent turn that used the computer still running (or queued to continue)? */
export function computerTurnRunning(userId: string): boolean {
  const set = turns.get(userId);
  if (!set?.size) return false;
  let running = false;
  for (const jobId of [...set]) {
    let row: { state: string } | undefined;
    try { row = db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(jobId) as { state: string } | undefined; } catch { row = undefined; }
    if (row?.state === 'running') running = true;
    else set.delete(jobId);
  }
  if (!set.size) turns.delete(userId);
  return running;
}

/** Tests only. */
export function resetAgentComputerUse() { lastUse.clear(); turns.clear(); }
