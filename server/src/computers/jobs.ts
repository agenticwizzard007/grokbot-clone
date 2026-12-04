import { db, now } from '../db.js';
import { env } from '../env.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { runSignal } from '../agent/run-scope.js';
import { appendRow } from '../store.js';
import { redactTextCredentials } from '../messaging/format.js';
import { scrubVault } from '../vault/redact.js';
import { redactText } from '../activity/redact.js';
import { computers } from './index.js';
import { companionConnected, localProvider } from './local.js';
import { setBackgroundJobSource, vmFor } from './cloudvm.js';
import { noteAgentComputerUse } from './agent-use.js';
import { ComputerError, type BotScreen } from './types.js';
import { getComputerJob, isActiveJob, runningComputerJobs, type ComputerJobRow, type ComputerJobStatus } from './job-store.js';

/**
 * Background computer jobs (computer_job_start, _poll, _tail, _cancel, _list): long-running commands that
 * run detached on the user's cloud VM as the Bots' user, under the Bot's folder. The VM keeps each job's
 * truth (pid, heartbeat, exit code, output); the database keeps a record that survives app restarts and
 * deploys. A monitor refreshes running jobs while the VM is awake (a running job keeps it awake), marks a
 * job lost when its process is gone without an exit code (or its VM was stopped or archived), and posts
 * progress to the Bot's chat and Activity. Starting, polling, tailing or cancelling wakes a sleeping VM;
 * listing and the monitor never do.
 */

setBackgroundJobSource(runningComputerJobs);

const MONITOR_MS = Math.max(5, Number(process.env.COMPUTER_JOB_MONITOR_SEC ?? 20)) * 1000;
/** A job whose VM reports it running is trusted; this only flags a silent heartbeat in what the agent sees. */
const STALE_MS = Math.max(30, Number(process.env.COMPUTER_JOB_STALE_SEC ?? 120)) * 1000;
const MAX_RUNNING = Math.max(1, Number(process.env.COMPUTER_JOB_MAX_RUNNING ?? 8));
const MAX_WAIT_SEC = 280;

/** Secrets never leave a job's output for the model, the chat or Activity. */
export const redactJobText = (text: string) => redactText(scrubVault(redactTextCredentials(String(text ?? ''))));

interface VmJobStatus {
  state: ComputerJobStatus | 'missing'; pid?: number | null; exitCode?: number | null; startedAt?: number | null;
  heartbeatAt?: number | null; finishedAt?: number | null; heartbeatAgeMs?: number | null;
}

const TERMINAL_TEXT: Record<string, string> = { succeeded: 'finished', failed: 'failed', cancelled: 'was cancelled', lost: 'stopped unexpectedly' };

function emit(row: ComputerJobRow) {
  try { hub.emit(row.user_id, { type: 'computer-jobs', botId: row.bot_id }); } catch { /* no listeners */ }
}

function event(row: ComputerJobRow, text: string) {
  try { appendRow(row.bot_id, 'event', { type: 'event', event: 'computer-job', text, ref: row.id }); } catch (e: any) { console.warn('[computer-jobs] activity row failed', e?.message ?? e); }
}

function excerptOf(stdout = '', stderr = '') {
  const lines = (stdout.trimEnd() ? stdout : stderr).trimEnd().split('\n').slice(-5).join('\n');
  return redactJobText(lines).slice(-600) || null;
}

/** Record what the VM says about a job; announces the end once. */
function apply(row: ComputerJobRow, st: VmJobStatus, extra: { excerpt?: string | null; error?: string | null } = {}): ComputerJobRow {
  let status: ComputerJobStatus = st.state === 'missing'
    ? (row.status === 'starting' && now() - row.created_at < 120_000 ? 'starting' : 'lost')
    : st.state;
  if (!isActiveJob(row.status)) status = row.status; // never reopen a finished job
  const error = extra.error !== undefined ? extra.error
    : st.state === 'missing' && status === 'lost' ? 'The job is no longer on the computer.'
    : status === 'lost' && row.status !== 'lost' ? 'The job stopped without an exit code (its process is gone, for example after the computer restarted).'
    : row.error;
  db.prepare(`UPDATE computer_jobs SET status=?, pid=COALESCE(?,pid), exit_code=COALESCE(?,exit_code), heartbeat_at=COALESCE(?,heartbeat_at),
    started_at=COALESCE(?,started_at), finished_at=COALESCE(?,finished_at), checked_at=?, excerpt=COALESCE(?,excerpt), error=?, updated_at=? WHERE id=?`)
    .run(status, st.pid ?? null, st.exitCode ?? null, st.heartbeatAt ?? null, st.startedAt ?? null,
      st.finishedAt ?? (isActiveJob(status) ? null : isActiveJob(row.status) ? now() : null), now(), extra.excerpt ?? null, error, now(), row.id);
  const next = getComputerJob(row.id)!;
  if (isActiveJob(row.status) && !isActiveJob(next.status)) {
    const code = next.exit_code !== null ? ` (exit code ${next.exit_code})` : '';
    event(next, `Background job ${TERMINAL_TEXT[next.status] ?? next.status}: ${next.name}${code}`);
  }
  if (next.status !== row.status || next.heartbeat_at !== row.heartbeat_at || next.excerpt !== row.excerpt) emit(next);
  return next;
}

function markLost(row: ComputerJobRow, error: string) { return apply(row, { state: 'lost' }, { error }); }

function friendly(e: unknown): Error {
  const msg = String((e as Error)?.message ?? e);
  if (/Unknown method job\./.test(msg)) return new ComputerError('This computer runs an older companion without background jobs. It updates the next time the computer restarts.', 409);
  return e instanceof Error ? e : new Error(msg);
}

async function rpc(screen: BotScreen, method: Parameters<NonNullable<BotScreen['job']>>[0], params: Record<string, unknown>, timeoutMs?: number) {
  if (!screen.job) throw new ComputerError('Background jobs run on the hosted cloud computer, which this account does not use. Use the shell tool instead.', 409);
  try { return await screen.job(method, params, timeoutMs); } catch (e) { throw friendly(e); }
}

/** The Bot's screen for an agent: wakes the VM if needed and counts as agent activity. */
async function agentScreen(userId: string, botId: string) {
  const screen = await computers.screen(userId, botId);
  noteAgentComputerUse(userId);
  return screen;
}

function owned(ctx: { userId: string; botId: string }, id: unknown): ComputerJobRow {
  const row = typeof id === 'string' ? getComputerJob(id) : undefined;
  if (!row || row.user_id !== ctx.userId || row.bot_id !== ctx.botId) throw new ComputerError('No background job with that job_id for this Bot. Use computer_job_list to see your jobs.', 404);
  return row;
}

/** What tools and the UI show about a job. */
export function jobView(row: ComputerJobRow) {
  const age = row.heartbeat_at ? Math.max(0, now() - row.heartbeat_at) : null;
  return {
    job_id: row.id, name: row.name, command: row.command, status: row.status, exit_code: row.exit_code,
    started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
    finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    last_heartbeat_at: row.heartbeat_at ? new Date(row.heartbeat_at).toISOString() : null,
    heartbeat_age_seconds: age === null ? null : Math.round(age / 1000),
    ...(row.status === 'running' && age !== null && age > STALE_MS ? { heartbeat_stale: true } : {}),
    output_excerpt: row.excerpt, error: row.error,
  };
}

export async function startComputerJob(ctx: { userId: string; botId: string; jobId?: string | null }, input: { command: string; name?: string }) {
  const command = String(input.command ?? '');
  if (!command.trim()) throw new ComputerError('command is required.', 400);
  if (command.length > 100_000) throw new ComputerError('command is too long (100,000 characters at most).', 400);
  if (runningComputerJobs(ctx.userId) >= MAX_RUNNING) throw new ComputerError(`${MAX_RUNNING} background jobs are already running on this computer. Wait for one to finish or cancel one.`, 409);
  const name = (String(input.name ?? '').trim() || command.trim().split('\n')[0]).replace(/\s+/g, ' ').slice(0, 80);
  const screen = await agentScreen(ctx.userId, ctx.botId);
  if (!screen.job) throw new ComputerError('Background jobs run on the hosted cloud computer, which this account does not use. Use the shell tool instead.', 409);
  const id = newId('job');
  db.prepare(`INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,name,command,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'starting',?,?)`)
    .run(id, ctx.userId, ctx.botId, ctx.jobId ?? null, redactJobText(name), redactJobText(command).slice(0, 2000), now(), now());
  let row = getComputerJob(id)!;
  emit(row);
  try {
    const st = await rpc(screen, 'start', { jobId: id, command }, 45_000) as VmJobStatus;
    if (st.state !== 'missing') event(row, `Background job started: ${row.name}`);
    row = apply(row, st.state === 'missing' ? { state: 'failed' } : st, st.state === 'missing' ? { error: 'The computer did not start the job.' } : {});
  } catch (e: any) {
    // The VM may have launched it even though the reply was lost: keep it 'starting' so the monitor adopts it.
    const message = String(e?.message ?? e).slice(0, 300);
    if (e instanceof ComputerError && e.status === 409) row = apply(row, { state: 'failed' }, { error: message });
    else db.prepare('UPDATE computer_jobs SET error=?, updated_at=? WHERE id=?').run(message, now(), id);
    throw friendly(e);
  }
  return row;
}

async function refresh(screen: BotScreen, row: ComputerJobRow, withExcerpt = true): Promise<ComputerJobRow> {
  const st = await rpc(screen, 'status', { jobId: row.id }) as VmJobStatus;
  let excerpt: string | null = null;
  if (withExcerpt && st.state !== 'missing') {
    try { const t = await rpc(screen, 'tail', { jobId: row.id, lines: 5 }) as { stdout?: string; stderr?: string }; excerpt = excerptOf(t.stdout, t.stderr); } catch { /* status is enough */ }
  }
  return apply(row, st, { excerpt });
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  const stop = () => { clearTimeout(t); reject(signal!.reason); };
  signal?.addEventListener('abort', stop, { once: true });
});

/** The job's current state; with waitSeconds, waits (up to 280 s) for it to finish. Wakes the VM if needed. */
export async function pollComputerJob(ctx: { userId: string; botId: string; jobId?: string | null }, id: string, waitSeconds = 0) {
  let row = owned(ctx, id);
  if (!isActiveJob(row.status)) return row;
  const screen = await agentScreen(ctx.userId, ctx.botId);
  row = await refresh(screen, row);
  const wait = Math.max(0, Math.min(MAX_WAIT_SEC, Math.floor(Number(waitSeconds) || 0))) * 1000;
  if (!wait || !isActiveJob(row.status)) return row;
  const deadline = Date.now() + wait;
  const signal = runSignal();
  // If the app restarts during this wait, agent job recovery resumes the turn (see agent/jobs.ts).
  if (ctx.jobId) db.prepare('UPDATE computer_jobs SET waiter_job_id=? WHERE id=?').run(ctx.jobId, row.id);
  try {
    while (isActiveJob(row.status) && Date.now() < deadline) {
      await sleep(Math.min(3000, Math.max(250, deadline - Date.now())), signal);
      noteAgentComputerUse(ctx.userId);
      row = await refresh(screen, row, false);
    }
    if (!isActiveJob(row.status)) row = await refresh(screen, row).catch(() => row);
  } finally {
    if (ctx.jobId) db.prepare('UPDATE computer_jobs SET waiter_job_id=NULL WHERE id=? AND waiter_job_id=?').run(row.id, ctx.jobId);
  }
  return row;
}

/** The last lines of the job's stdout and stderr (secrets redacted). Wakes the VM if needed. */
export async function tailComputerJob(ctx: { userId: string; botId: string }, id: string, lines = 50) {
  let row = owned(ctx, id);
  const screen = await agentScreen(ctx.userId, ctx.botId);
  const t = await rpc(screen, 'tail', { jobId: row.id, lines: Math.max(1, Math.min(500, Math.floor(Number(lines) || 50))) }) as { stdout?: string; stderr?: string };
  if (isActiveJob(row.status)) row = await refresh(screen, row, false).catch(() => row);
  const stdout = redactJobText(t.stdout ?? '').slice(-20_000);
  const stderr = redactJobText(t.stderr ?? '').slice(-10_000);
  return { row, stdout, stderr };
}

export async function cancelComputerJob(ctx: { userId: string; botId: string }, id: string) {
  const row = owned(ctx, id);
  if (!isActiveJob(row.status)) return row;
  const screen = await agentScreen(ctx.userId, ctx.botId);
  const st = await rpc(screen, 'cancel', { jobId: row.id }, 30_000) as VmJobStatus;
  return apply(row, st.state === 'missing' ? { state: 'cancelled' } : st);
}

/** This Bot's recent jobs. Refreshes running ones only if the computer is already awake (never wakes it). */
export async function listComputerJobs(ctx: { userId: string; botId: string }, limit = 20) {
  const rows = db.prepare('SELECT * FROM computer_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at DESC LIMIT ?').all(ctx.userId, ctx.botId, Math.max(1, Math.min(100, limit))) as ComputerJobRow[];
  if (!rows.some((r) => isActiveJob(r.status)) || !companionConnected(ctx.userId)) return rows;
  const screen = await localProvider.screen(ctx.userId, ctx.botId).catch(() => null);
  if (!screen?.job) return rows;
  return Promise.all(rows.map((r) => (isActiveJob(r.status) ? refresh(screen, r, false).catch(() => r) : r)));
}

/** For the UI: a Bot's jobs from the database only. */
export const botComputerJobs = (userId: string, botId: string, limit = 20) =>
  (db.prepare('SELECT * FROM computer_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at DESC LIMIT ?').all(userId, botId, limit) as ComputerJobRow[]).map(jobView);

// ---------- monitor and restart reconcile ----------

/**
 * One pass over every running job: refresh it from an awake VM (heartbeat, output excerpt, end), adopt or
 * fail jobs whose start was interrupted, and mark jobs lost when their VM was stopped, archived or deleted
 * (their processes are gone). A suspended VM keeps its jobs frozen in memory: they are left alone and
 * continue when an agent wakes it. Never wakes a VM.
 */
export async function reconcileComputerJobs(): Promise<void> {
  const active = db.prepare("SELECT * FROM computer_jobs WHERE status IN ('starting','running') ORDER BY created_at").all() as ComputerJobRow[];
  const byUser = new Map<string, ComputerJobRow[]>();
  for (const r of active) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  for (const [userId, rows] of byUser) {
    if (env.computerProvider === 'cloudvm') {
      const vm = vmFor(userId);
      if (!vm || !vm.ext_id || ['stopped', 'archived'].includes(vm.status)) {
        for (const r of rows) markLost(r, 'The computer was restarted or archived while the job ran, so the job stopped.');
        continue;
      }
    }
    if (!companionConnected(userId)) continue;
    for (const r of rows) {
      try {
        const screen = await localProvider.screen(userId, r.bot_id);
        await refresh(screen, r);
      } catch (e: any) {
        if (/Unknown method job\./.test(String(e?.message ?? e))) markLost(r, 'This computer no longer supports background jobs.');
      }
    }
  }
}

let monitor: NodeJS.Timeout | null = null;
let sweeping = false;
export function startComputerJobMonitor() {
  if (monitor || process.env.SWARM_NO_SCHEDULER === '1') return;
  const run = () => {
    if (sweeping) return;
    sweeping = true;
    reconcileComputerJobs().catch((e) => console.warn('[computer-jobs] reconcile failed', e?.message ?? e)).finally(() => { sweeping = false; });
  };
  monitor = setInterval(run, MONITOR_MS);
  monitor.unref();
  // After a restart or deploy: give companions a moment to reconnect, then reconcile with the VMs.
  setTimeout(run, 15_000).unref();
  console.log(`[computer-jobs] monitor every ${Math.round(MONITOR_MS / 1000)} s`);
}
