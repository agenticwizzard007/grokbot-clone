import { isDraining } from '../lifecycle/shutdown.js';
import { collapseResumeNotice, durableRunsEnabled, recoverCheckpointJob, settleResumedCheckpoint, settleStaleSteps } from './checkpoints.js';
import './job-schema.js';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { assertTenant } from '../deployment.js';
import { selectedCli } from '../cli/store.js';
import { legacyWritableRows } from '../platform/legacy-database-fence.js';
import { publishNativeEvent } from '../native/events.js';
import { appendRow, getBotRow, getRow, updateRow } from '../store.js';
import type { NoticeBody, RowBody } from '../types.js';
import { resumableComputerWait, type ComputerJobRow } from '../computers/job-store.js';
import { convertSteersOnRecovery, restoreSteerCheckpoint } from './steer.js';
import { pinJobBinding, resumedNotice } from './binding.js';
import { accountAgentCli } from '../cli/catalog.js';
import { routineRecoveryChat } from '../routine-recovery.js';
import { isOn } from '../lib/flags.js';
export class JobCapacityError extends Error {
  constructor() { super('Your task queue is full. Wait for running tasks to finish.'); }
}

export function acceptJob(botId: string, trigger: unknown) {
  return db.transaction(() => {
    const bot = db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id: string } | undefined;
    if (!bot) throw new Error('Agent not found.'); assertTenant(bot.user_id);
    if (!selectedCli(bot.user_id)) {
      const n = (db.prepare("SELECT count(*) n FROM agent_jobs WHERE user_id=? AND state IN ('queued','running') AND json_extract(trigger,'$.type')!='learning-review'").get(bot.user_id) as { n: number }).n;
      if (n >= 64) throw new JobCapacityError();
    }
    const payload = JSON.stringify(trigger);
    if (Buffer.byteLength(payload) > 16 * 1024 * 1024) throw new Error('Task payload is too large.');
    const id = newId('job');
    db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'queued',?)").run(id, bot.user_id, botId, payload, now());
    pinJobBinding(id, bot.user_id, botId, trigger, accountAgentCli, resumedNotice(botId)); // S16 per_bot_binding (off: nothing written)
    publishNativeEvent({userId:bot.user_id,botId,jobId:id,kind:'job.admitted',sourceType:'job',sourceId:id,sourceRevision:'queued'});
    return { id, userId: bot.user_id };
  })();
}
export function beginJob(id: string) {
  if (isDraining()) return false;
  return db.transaction(()=>{
    if(!db.prepare("UPDATE agent_jobs SET state='running',started_at=COALESCE(started_at,?) WHERE id=? AND state='queued'").run(now(),id).changes)return false;
    const job=db.prepare('SELECT user_id,bot_id FROM agent_jobs WHERE id=?').get(id) as any;
    publishNativeEvent({userId:job.user_id,botId:job.bot_id,jobId:id,kind:'job.started',sourceType:'job',sourceId:id,sourceRevision:'running'});
    collapseResumeNotice(id);
    // Browser warm-up is independent of recovery and never delays starting the model.
    queueMicrotask(() => { void import('../computers/cloudvm.js').then(m => m.prewarmComputerJob(job.user_id, job.bot_id, id)).catch(() => {}); });
    return true;
  })();
}
export function finishJob(id: string, successful: boolean) {
  db.transaction(()=>{
    const state=successful?'completed':'uncertain';
    if(!db.prepare("UPDATE agent_jobs SET state=?,finished_at=? WHERE id=? AND state='running'").run(state,now(),id).changes)return;
    settleStaleSteps(id);
    if(successful)settleResumedCheckpoint(id);
    const job=db.prepare('SELECT user_id,bot_id FROM agent_jobs WHERE id=?').get(id) as any;
    publishNativeEvent({userId:job.user_id,botId:job.bot_id,jobId:id,kind:'job.settled',sourceType:'job',sourceId:id,sourceRevision:state});
  })();
}
export function recoverJobs() {
  // Running work may have issued an external write. Never silently re-execute it on restart.
  const jobs = legacyWritableRows(db, 'agent_jobs'), dispatches = legacyWritableRows(db, 'tool_dispatches');
  return db.transaction(() => {
    const interrupted = db.prepare(`SELECT id,bot_id,trigger,started_at FROM agent_jobs WHERE state='running' AND json_extract(trigger,'$.type')!='learning-review' AND (${jobs})`).all() as InterruptedJob[];
    const recoveredAt = now();
    db.prepare(`UPDATE tool_dispatches SET state='uncertain',finished_at=? WHERE state='dispatching' AND (${dispatches})`).run(recoveredAt);
    for (const job of interrupted) {
      // A turn waiting on a background computer job resumes: the job kept running on the VM during the restart.
      // Durable runs continue the same job and read its background jobs themselves (one continuation).
      const wait = !durableRunsEnabled() && resumableTrigger(job) ? resumableComputerWait(job) : null;
      if (wait) resumeComputerWait(job, wait, recoveredAt);
      else if (durableRunsEnabled()) recoverCheckpointJob(job.id);
      else recoverChat(job, recoveredAt);
    }
    // Commit the notice and terminal states together, so another restart cannot lose or duplicate the notice.
    db.prepare(`UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE state='running' AND json_extract(trigger,'$.type')!='learning-review' AND (${jobs})`).run(recoveredAt);
    convertSteersOnRecovery(acceptJob); // Orphans convert; checkpoint continuations retain their own steers.
    const queued = db.prepare(`SELECT id,user_id,bot_id,trigger FROM agent_jobs WHERE state='queued' AND json_extract(trigger,'$.type')!='learning-review' AND (${jobs}) ORDER BY created_at,rowid`).all() as { id: string; user_id: string; bot_id: string; trigger: string }[];
    // A continuation occupies the interrupted turn's place, ahead of messages accepted while it ran.
    const priority = (job: typeof queued[number]) => isOn('chat_restart_recovery', job.user_id) && JSON.parse(job.trigger).restartOfJobId ? 0 : 1;
    return queued.sort((a, b) => priority(a) - priority(b));
  })();
}

interface InterruptedJob { id: string; bot_id: string; trigger: string; started_at: number }

/** Rebuild the original human input, including attachments, even if the crash preceded history admission. */
export function restartSource(botId: string, trigger: { type: string; restartOfJobId?: string }) {
  if (trigger.type !== 'system' || !trigger.restartOfJobId || !isOn('chat_restart_recovery', getBotRow(botId)?.user_id)) return undefined;
  const original = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(trigger.restartOfJobId, botId) as { trigger: string } | undefined;
  const source = original && JSON.parse(original.trigger);
  return source?.type === 'user' ? source : undefined;
}

/** Only chat turns the user watches resume automatically (the same turns that get a recovery notice). */
function resumableTrigger(job: InterruptedJob) {
  const trigger = JSON.parse(job.trigger);
  return ['user', 'system', 'resume'].includes(trigger.type) && trigger.audience !== 'internal'
    && !trigger.roomId && !trigger.workflowId && !trigger.proactiveSlotKey
    && !db.prepare("SELECT 1 FROM pending_turns WHERE bot_id=? AND json_extract(state,'$.jobId')=?").get(job.bot_id, job.id);
}

/**
 * Continue a turn the restart interrupted while it waited on a background computer job: settle the old run
 * and queue a continuation that checks the job's result. Nothing is replayed (resumableComputerWait refuses
 * turns with any other action in flight), so no uncertain external write can repeat.
 */
function resumeComputerWait(job: InterruptedJob, wait: ComputerJobRow, recoveredAt: number) {
  const bot = getBotRow(job.bot_id);
  if (!bot) return recoverChat(job, recoveredAt);
  const rows = db.prepare(`SELECT seq,body FROM rows WHERE bot_id=? AND generation=? AND (json_extract(body,'$.jobId')=?
    OR (json_extract(body,'$.jobId') IS NULL AND created_at>=?)) ORDER BY seq`).all(bot.id, bot.generation, job.id, job.started_at) as { seq: number; body: string }[];
  for (const row of rows) {
    const body = JSON.parse(row.body) as RowBody;
    if (body.type === 'message' && body.role === 'assistant' && body.streaming) updateRow(bot.id, row.seq, { ...body, jobId: job.id, streaming: false, interrupted: true });
    if (body.type === 'tool-call' && ['queued', 'running'].includes(body.status)) {
      updateRow(bot.id, row.seq, { ...body, jobId: job.id, status: 'interrupted', completedAt: recoveredAt, summary: 'Interrupted by an app restart; continuing automatically.' });
    }
  }
  db.prepare('UPDATE computer_jobs SET waiter_job_id=NULL WHERE waiter_job_id=?').run(job.id);
  db.prepare("UPDATE agent_jobs SET state='completed',finished_at=? WHERE id=? AND state='running'").run(recoveredAt, job.id);
  appendRow(bot.id, 'notice', {
    type: 'notice', tone: 'info', audience: 'user', jobId: job.id,
    text: `The app restarted while this Bot was waiting on its background job "${wait.name}". The job kept running on its computer, so the Bot is continuing automatically.`,
  });
  const trigger = JSON.parse(job.trigger);
  acceptJob(bot.id, {
    type: 'system', parentJobId: job.id, ...(trigger.audience ? { audience: trigger.audience } : {}),
    ...(trigger.coordinationRequestId ? { coordinationRequestId: trigger.coordinationRequestId } : {}),
    ...(trigger.taskId ? { taskId: trigger.taskId } : {}), ...(trigger.goalId ? { goalId: trigger.goalId } : {}),
    text: `Automatic continuation after an app restart. You were waiting on your background computer job "${wait.name}" (job_id ${wait.id}). It kept running on your computer during the restart. Call computer_job_poll with job_id "${wait.id}" to get its status and result, then continue the original task. Do not repeat any other action without checking its outcome first.`,
  });
}

function recoverChat(job: InterruptedJob, recoveredAt: number) {
  const trigger = JSON.parse(job.trigger);
  const followUp = trigger.type === 'wait' && isOn('bot_waits', getBotRow(job.bot_id)?.user_id);
  if (!(['user', 'system', 'resume'].includes(trigger.type) || trigger.type === 'routine' && routineRecoveryChat(job.bot_id) || followUp) || trigger.audience === 'internal'
    || trigger.roomId || trigger.workflowId || trigger.proactiveSlotKey) return;
  const bot = getBotRow(job.bot_id);
  if (!bot) return;
  const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(bot.id) as { state: string } | undefined;
  const state = pending ? JSON.parse(pending.state) : undefined;
  const ownsPending = state && (state.jobId === job.id || trigger.type === 'resume' && state.jobId === trigger.parentJobId);
  const pendingSeqs: number[] = ownsPending ? state.calls.map((call: { rowSeq: number }) => call.rowSeq) : [];
  // Pre-upgrade ordinary rows had no job ID. A Bot runs turns serially, so
  // the running job's start bounds its untagged rows. Pending calls can predate a resume.
  const rows = db.prepare(`SELECT seq,body FROM rows WHERE bot_id=? AND generation=?
    AND COALESCE(json_extract(body,'$.audience'),'user')!='internal'
    AND (json_extract(body,'$.jobId')=? OR seq IN (SELECT value FROM json_each(?))
      OR (json_extract(body,'$.jobId') IS NULL AND created_at>=?)) ORDER BY seq`)
    .all(bot.id, bot.generation, job.id, JSON.stringify(pendingSeqs), job.started_at) as { seq: number; body: string }[];
  const activity: NonNullable<NoticeBody['recovery']>['activity'] = [];
  for (const row of rows) {
    let body = JSON.parse(row.body) as RowBody;
    if (body.type === 'message' && body.role === 'assistant' && body.streaming) {
      updateRow(bot.id, row.seq, { ...body, jobId: job.id, streaming: false, interrupted: true });
    }
    if (body.type !== 'tool-call') continue;
    if (['queued', 'running', 'awaiting-approval'].includes(body.status)) {
      const dispatch = db.prepare('SELECT state FROM tool_dispatches WHERE bot_id=? AND call_id=?').get(bot.id, body.callId) as { state: string } | undefined;
      const status = dispatch?.state === 'completed' ? 'done' : dispatch ? 'uncertain' : 'interrupted';
      body = { ...body, jobId: job.id, status, completedAt: recoveredAt, summary: status === 'uncertain'
        ? 'The external result is unknown. Review it before retrying.'
        : status === 'interrupted' ? 'Not dispatched before the restart.' : 'Completed before the restart.' };
      updateRow(bot.id, row.seq, body);
    }
    activity.push({ label: body.label, status: body.status, summary: body.summary });
  }
  if (ownsPending) {
    // A resumed batch can still reference its old approval. It must not replay an uncertain action.
    const approval = db.prepare("SELECT row_seq FROM approvals WHERE id=? AND bot_id=? AND status='pending'").get(state.approvalId, bot.id) as { row_seq: number } | undefined;
    if (approval) {
      db.prepare("UPDATE approvals SET status='expired',resolved_at=? WHERE id=?").run(recoveredAt, state.approvalId);
      const body = getRow(bot.id, approval.row_seq)?.body;
      if (body?.type === 'card' && body.card === 'approval') updateRow(bot.id, approval.row_seq, { ...body, status: 'expired' });
    }
    restoreSteerCheckpoint(bot.id, state);
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(bot.id);
  }
  const uncertain = activity.some(step => step.status === 'uncertain');
  if (followUp) {
    // The wait was already claimed and must not fire again. Surface the interrupted
    // outcome atomically with recovery, including a dispatch with no transcript row.
    const dispatched = db.prepare('SELECT 1 FROM tool_dispatches WHERE bot_id=? AND created_at>=? LIMIT 1').get(bot.id, job.started_at ?? 0);
    appendRow(bot.id, 'notice', {
      type: 'notice', tone: 'warn', audience: 'user', jobId: job.id,
      text: uncertain || dispatched
        ? 'This follow-up was interrupted by a restart. An action may have completed. Check the affected app and activity before asking the Bot to continue. Nothing was automatically retried.'
        : 'This follow-up was interrupted by a restart and did not finish. Ask the Bot to continue if it is still needed. Nothing was automatically retried.',
      recovery: { jobId: job.id, activity },
    });
    return;
  }
  if (isOn('chat_restart_recovery', bot.user_id) && restartRecovery(job, trigger, bot.id, rows, activity, !!ownsPending)) return;
  appendRow(bot.id, 'notice', {
    type: 'notice', tone: 'warn', audience: 'user', jobId: job.id,
    text: uncertain
      ? 'This request was interrupted by a restart. An external action may have completed, but its result is unknown. Review the activity and check the affected app before retrying. Nothing was automatically retried.'
      : 'This request was interrupted by a restart and did not finish. Any partial reply is incomplete. Review the activity before sending a new request. Nothing was automatically retried.',
    recovery: { jobId: job.id, activity },
  });
}
/**
 * G2 (chat_restart_recovery on): a user chat turn the restart cut before any tool was dispatched is safe to
 * continue. Post a notice whose Retry resends the original request, and queue one continuation in the
 * recoverJobs transaction. Returns false (caller keeps today's notice) when anything was dispatched, completed
 * or uncertain, because a retry or continuation could then repeat an external write.
 */
function restartRecovery(job: InterruptedJob, trigger: any, botId: string, rows: { body: string }[],
  activity: NonNullable<NoticeBody['recovery']>['activity'], ownsPending: boolean) {
  const continuation = trigger.restartOfJobId !== undefined;
  const text = trigger.type === 'user' ? trigger.text : continuation ? trigger.retryText : undefined;
  if (typeof text !== 'string' || !text.trim()) return false;
  if (activity.some(step => step.status !== 'interrupted' && step.status !== 'denied')) return false;
  const callIds = rows.map(row => JSON.parse(row.body)).filter(body => body.type === 'tool-call' && typeof body.callId === 'string').map(body => body.callId);
  // A Bot runs its chat turns serially, so any dispatch since this job started belongs to it.
  if (db.prepare('SELECT 1 FROM tool_dispatches WHERE bot_id=? AND (created_at>=? OR call_id IN (SELECT value FROM json_each(?))) LIMIT 1')
    .get(botId, job.started_at ?? 0, JSON.stringify(callIds))) return false;
  // One continuation per interrupted request: a continuation the restart cuts again only offers Retry.
  const resume = !continuation && !ownsPending && !trigger.channel && !trigger.voiceAssignment
    && !db.prepare("SELECT 1 FROM agent_jobs WHERE bot_id=? AND json_extract(trigger,'$.parentJobId')=?").get(botId, job.id);
  appendRow(botId, 'notice', {
    type: 'notice', tone: resume ? 'info' : 'warn', audience: 'user', jobId: job.id,
    text: resume
      ? 'This request was interrupted by a restart before the Bot took any action, so it is continuing automatically. Any partial reply above is incomplete. If the result still looks wrong, use Retry to send the request again.'
      : 'This request was interrupted by a restart before the Bot took any action. Any partial reply is incomplete. Use Retry to send the request again.',
    retry: { text }, recovery: { jobId: job.id, activity },
  });
  if (resume) acceptJob(botId, {
    type: 'system', parentJobId: job.id, restartOfJobId: job.id, retryText: text,
    ...(trigger.coordinationRequestId ? { coordinationRequestId: trigger.coordinationRequestId } : {}),
    ...(trigger.taskId ? { taskId: trigger.taskId } : {}), ...(trigger.goalId ? { goalId: trigger.goalId } : {}),
    text: 'Automatic continuation after an app restart. Your previous turn on the latest user request was interrupted before you called any tool, so no action ran. Answer that request now from the start. Any partial reply you wrote before the restart is incomplete.',
  });
  return true;
}
export function beginTool(botId: string, callId: string, tool: string, binding: string, jobId?: string) {
  return db.prepare("INSERT OR IGNORE INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at,job_id) VALUES(?,?,?,?,'dispatching',?,?)").run(botId, callId, tool, binding, now(), jobId ?? null).changes === 1;
}
/**
 * completed: returned a result. failed: returned an error, a known outcome. uncertain (or false): no result
 * came back (thrown, timed out or stopped), so the action may or may not have happened.
 */
export function finishTool(botId: string, callId: string, outcome: boolean | 'completed' | 'failed' | 'uncertain') {
  const state = outcome === true ? 'completed' : outcome === false ? 'uncertain' : outcome;
  db.prepare("UPDATE tool_dispatches SET state=?,finished_at=? WHERE bot_id=? AND call_id=?").run(state, now(), botId, callId);
}
