import { db } from '../db.js';
import { hub } from '../lib/hub.js';
import { withRun } from '../agent/run-scope.js';
import { TurnInterruption } from '../agent/interruption.js';
import { getLive } from '../store.js';
import { redactText } from './redact.js';
import type { ActivityEvent, RunHeartbeat } from './types.js';
import { pickLastStep } from './last-step.js';
import { backgroundJobKeepsTurnAlive } from '../computers/job-store.js';

/**
 * Run watchdog. Every running turn is registered here. A heartbeat goes to the
 * user's SSE stream every SWARM_RUN_HEARTBEAT_MS (default 15 s) with the elapsed
 * time and the last real step. A turn with no progress (no new row, step,
 * tool result or streamed token) for SWARM_RUN_STALL_MS (default 5 minutes) is
 * aborted with an explained error. Waiting for a person (approval, sign-in
 * hand-off) is not a stall, and a tool with its own longer timeout gets it.
 * A Bot's running background computer job with a live heartbeat (or frozen on a
 * suspended VM) counts as progress; the watchdog never touches the job itself.
 */
const envMs = (name: string, fallback: number, min: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? value : fallback;
};
export const HEARTBEAT_MS = envMs('SWARM_RUN_HEARTBEAT_MS', 15_000, 250);
export const STALL_MS = envMs('SWARM_RUN_STALL_MS', 300_000, 1_000);

interface Watched { userId: string; botId: string; runId: string; startedAt: number; lastProgressAt: number; abort: (reason: Error) => void; stalled: boolean }
const runs = new Map<string, Watched>();

/** Stall reason with the last step; shown as the run's error notice. */
export class RunStalled extends TurnInterruption {
  constructor(message: string) { super('system'); this.message = message; this.name = 'RunStalled'; }
}

export function watchRun(input: { userId: string; botId: string; runId: string; abort: (reason: Error) => void }) {
  const at = Date.now();
  runs.set(input.botId, { ...input, startedAt: at, lastProgressAt: at, stalled: false });
}

export function unwatchRun(botId: string, runId: string) {
  if (runs.get(botId)?.runId === runId) runs.delete(botId);
}

/** Any new row, row update (tool state, streamed text) or tool result counts as progress. */
export function noteProgress(botId: string) {
  const run = runs.get(botId);
  if (run) run.lastProgressAt = Date.now();
}

// Every state change of a call stores a new snapshot with a larger id, so id order is update order.
// Prepared on first use: activity/events.ts creates the table and imports this module.
let recentStatement: ReturnType<typeof db.prepare> | undefined;
const recent = () => recentStatement ??= db.prepare('SELECT data FROM activity_events WHERE bot_id=? AND created_at>=? ORDER BY id DESC LIMIT 200');

function lastStep(run: Watched): RunHeartbeat['lastStep'] {
  const events = (recent().all(run.botId, run.startedAt - 86_400_000) as { data: string }[]).map(row => JSON.parse(row.data) as ActivityEvent);
  const event = pickLastStep(events, run.runId, run.startedAt);
  if (!event) return null;
  return { label: `${event.app}: ${event.action}`, status: event.status, summary: event.summary ? redactText(event.summary).slice(0, 200).replace(/[.\s]+$/, '') : null, timeoutSeconds: timeoutOf(event) };
}

function timeoutOf(event: ActivityEvent): number | null {
  if (event.status !== 'running' || !event.argsDetail) return null;
  try { const value = Number(JSON.parse(event.argsDetail).timeout_seconds); return Number.isFinite(value) && value > 0 ? value : null; } catch { return null; }
}

const minutes = (ms: number) => ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : ms >= 60_000 ? '1 minute' : `${Math.round(ms / 1000)} seconds`;

/** One watchdog pass; exported for tests. With a botId, only that run, and never a stall check. */
export function checkRuns(at = Date.now(), only?: string) {
  for (const run of [...runs.values()]) {
    if (only && run.botId !== only) continue;
    const live = getLive(run.botId);
    if (!live.isRunning && !live.awaiting) continue;
    const step = lastStep(run);
    // A person is needed (approval card, sign-in hand-off): not a stall.
    const waiting = !!live.awaiting || live.activity?.kind === 'waiting_for_you' || step?.status === 'awaiting-approval';
    if (waiting) run.lastProgressAt = Math.max(run.lastProgressAt, at - HEARTBEAT_MS);
    // A background computer job that is alive (computer_job_*) is progress for the turn waiting on it.
    else if (backgroundJobKeepsTurnAlive(run.botId, at)) run.lastProgressAt = Math.max(run.lastProgressAt, at - HEARTBEAT_MS);
    const allowance = Math.max(STALL_MS, step?.timeoutSeconds ? step.timeoutSeconds * 1000 + 60_000 : 0);
    const idle = at - run.lastProgressAt;
    const heartbeat: RunHeartbeat = { botId: run.botId, runId: run.runId, at, startedAt: run.startedAt, elapsedMs: at - run.startedAt, idleMs: idle, stallAfterMs: allowance, lastStep: step, stalled: false };
    if (!only && !run.stalled && !waiting && idle >= allowance) {
      run.stalled = true;
      heartbeat.stalled = true;
      const last = step ? ` Last step: ${step.label}${step.status === 'error' ? ' (failed' + (step.summary ? `: ${step.summary}` : '') + ')' : step.status === 'running' ? ' (still running)' : ''}.` : '';
      run.abort(new RunStalled(`Stopped: no progress for ${minutes(idle)}.${last} The run was ended so it would not keep waiting. Review the activity, then retry.`));
    }
    withRun(undefined, () => hub.emit(run.userId, { type: 'heartbeat', heartbeat }));
  }
}

/**
 * A step started or finished: send a fresh heartbeat soon (at most one per second per Bot) so the
 * status line names the new step without waiting for the next interval.
 */
const nudges = new Map<string, ReturnType<typeof setTimeout>>();
export function nudgeHeartbeat(botId: string) {
  if (!runs.has(botId) || nudges.has(botId)) return;
  const timer = setTimeout(() => {
    nudges.delete(botId);
    try { checkRuns(Date.now(), botId); } catch (error) { console.warn('[watchdog] heartbeat failed', (error as Error).message); }
  }, Math.min(1000, HEARTBEAT_MS));
  timer.unref?.();
  nudges.set(botId, timer);
}

setInterval(() => { try { checkRuns(); } catch (error) { console.warn('[watchdog] check failed', (error as Error).message); } }, HEARTBEAT_MS).unref();
