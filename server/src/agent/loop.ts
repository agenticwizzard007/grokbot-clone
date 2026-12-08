import { isDraining, registerShutdown, ShutdownPause } from '../lifecycle/shutdown.js';
import { checkpoint, checkpointToolStart, checkpointToolResult, durableRunsEnabled, parkJob, resumingCheckpoint, checkpointCaptureTools, checkpointPrompt, checkpointVerificationPending, recordCheckpointObservation, safeCheckpointTool, postCheckpointReport, resumeCheckpoint, repeatedCheckpointWrite, repeatCheckpointTitle, historyHasOutput, DRAIN_WAIT_TOOLS, checkpointInspectionAllowed, checkpointComputerJobs } from './checkpoints.js';
import { toolReason } from '../activity/details.js';
import { nativeWebSearchForTurn } from '../cli/native-web-search.js';
import { nativeSearchLog } from './native-search.js';
import { executionComputerFor } from '../computers/index.js';
import { textApprovalExpired } from '../messaging/store.js';
import { isReviewApproval } from './review-approvals.js';
import { apiRunDiagnostic, withApiRunDiagnostics } from './run-diagnostics.js';
import { resumeVoiceApproval } from '../voice-action-approvals.js';
import { asksBeforeEveryAction, MAX_APPROVAL_PREFIX } from './approval-level.js';
import { currentMessageCreate, currentCreateGuidance, redirectCreateLookup } from './current-message-create.js';
import { ApiCreditsError, isCreditError } from '../lib/model-request-policy.js';
import { classifyFailure, type FailureClass } from '../lib/failure-cause.js';
import { clearPlanHold, recordPlanLimit } from '../providers/plan-holds.js';
import { planAccountBlockedText, runHoldRef } from '../providers/plan-accounts.js';
import { noteRoutineFailure, routineSpendGuard } from '../routine-recovery.js';
import { TurnRetryEnd, withTurnRetry, type AttemptFacts } from './turn-retry.js';
import { rateLimitNotice } from './rate-limit-notice.js';
import { CONTEXT_OVERFLOW, overflowRecovery, shrinkForRetry } from './overflow-recovery.js';
import { configureWaitRuntime, waitFire } from './waits.js';
import { afterPlanLimit, holdMessage } from './limit-notice.js';
import { abortable, currentRun, withRun, type RunScope } from './run-scope.js';
import { connectedDate, connectionStatusLabel, fallbackAccountLabel, visibleConnections } from '../connection-details.js';
import { AppToolFailure } from './app-errors.js';
import { TurnInterruption, interruptionMessage, type InterruptionSource } from './interruption.js';
import { recordModelUsage, withUsage } from '../usage.js';
import { selectedCli } from '../cli/store.js';
import { agentCli, lookupPlanModel } from '../cli/catalog.js';
import { noteRunFailure, pinnedBot } from './binding.js';
import { modelWaitDetail } from './run-status.js';
import { settleWaitingTakeovers } from './takeover.js';
import { withNativeTools, nativeActionConfirmation, type NativeToolHandler } from '../cli/native-tools.js';
import { ModelAccessRequired, MODEL_ACCESS_NOTICE, NEEDS_MODEL_ACCESS, isModelAccessRequired } from '../lib/model-access.js';
import { hasModelAccess, llmClient, llmProvider, modelFor, withFast, modelInfo, prepareInput, textOnlyInput, providerFields, serverTools, tagOutput } from '../lib/llm.js';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId, sha256 } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { withAttachments } from '../uploads/model-input.js';
import { appendHistory, appendRow, emitBot, getBotRow, getLive, getRow, loadHistory, setLive, updateRow } from '../store.js';
import type { ApprovalStatus, RowBody, ToolCallBody } from '../types.js';
import { catalog, composioTools, connectionsDetail, enabledNoAuthToolkits, noAuthToolkitOf } from '../composio.js';
import { isTenant } from '../deployment.js';
import { appName, toolkitHasLogo } from '../tool-activity.js';
import { recordToolResult } from '../activity/events.js';
import { redactText } from '../activity/redact.js';
import { noteProgress, RunStalled, unwatchRun, watchRun } from '../activity/watchdog.js';
import { computerFailureHint } from './web-fetch-tools.js';
import { computerKindFor } from '../computers/index.js';
import { ComputerNotReady } from '../computers/types.js';
import { systemPrompt } from './prompt.js';
import { requestAppConnection, connectionRequiredMessage } from './app-connections.js';
import { isSetupRefusal, mayBeSetupRefusal, messageText, operationalHistory } from './setup-reply.js';
import { deduplicateBrowserSnapshots, repairHistory } from './history.js';
import { maybeCompact, noteUsage, latestHumanInput, latestAsk } from './memory.js';
import { approvalKeyLabel } from './approval-labels.js';
import { activityFor, allowedDuringSetup, allowedInGroupTurn, COMPUTER_POLICY_TITLES, policyFor, executionPolicyFor, functionSchemas, humanizeSlug, runComposioTool, toolMap, type ToolCtx, type ToolResult } from './tools.js';
import { postToRoomById, setupNotice } from './rooms.js';
import { isConfiguring, repairActiveSetup } from '../bot-setup.js';
import { mcpSchemas, runMcpTool } from '../mcp/client.js';
import { findMcpTool } from '../mcp/store.js';
import { latency } from '../lib/latency.js';
import { localAccess } from '../computers/local-access.js';
import { currentComputerRevision, executionAudience } from '../usage-context.js';
import { approvalBinding } from '../security/approval.js';
import { acceptJob, beginJob, finishJob, recoverJobs, beginTool, finishTool, restartSource } from './jobs.js';
import { newStopGateTurn, stopGatesAtAccept, stopGateModes } from './stop-gates.js';
import { applySteers, convertSteersAtTurnEnd, toolBatchHistory, settleStoppedCalls, settleStoppedSteerCheckpoint, type SteerInput } from './steer.js';
import { chatRetryState, chatRetryFailureText } from './chat-retry.js';
import { afterCommit } from '../lib/commit-effects.js';
import { BrowserRecovery } from './browser-recovery.js';
import { assembleToolCatalog, isSchemaRetry, resolveToolCall, SCHEMA_CHANGED, toolSchemaHash, validateToolArguments } from './tool-catalog.js';
import { runProgram, isProgramResumable, recoverPrograms, cancelProgram } from './programs.js';
import { configureWorkflowRuntime, workflowPreTurn, checkWorkflowBudget, workflowToolGate, workflowAfterTurn, recoverWorkflows } from './workflows.js';
import { onJobStarted, onJobFinished, recoverDeliverables, drainDeliveries } from '../deliverables/index.js';
import {contextRevision} from './context-refresh.js';
import {recordJobCompletion,pendingJobCompletions,acknowledgeJobCompletion,deferJobCompletion} from '../native/job-completions.js';
import { beforeForegroundTurn, onLearningTurn, learningForegroundEpoch, learningSourceSnapshot } from './learning.js';
import { configureCoordinationRuntime, recordCoordinationJobOutcome, enqueueInternalMessage, onCoordinationJobFinished, coordinationPreTurn } from '../coordination/index.js';
import { onJobFinished as onHandoffJobFinished } from '../handoffs/hooks.js';
import { prepareDeliveryAction } from '../deliverables/approval.js';
import { holdsRoutineDraft, routineQuietInstruction, routineReplyFilter } from '../routines/quiet.js';
import { bindSetupHandoffRuntime, releaseReadySetupHandoffs } from '../bot-setup.js';
import { isVaultApprovalKey, scrubToolResult } from '../vault/fill.js';
import { scrubVaultDeep } from '../vault/redact.js';
import { audit as vaultAudit } from '../vault/store.js';
import { routineFollowupContext } from '../routines/followups.js';
import { backupAfterLimit } from '../providers/backup-plan.js';

// A native CLI generation can span the entire agent workflow, including tool
// calls. Let it finish or be cancelled; an API request keeps its own deadline.
const llm = () => llmClient(360_000, { subscriptionTimeoutMs: 0 });

export type Trigger = (
  /** channel: where the user wrote it (a text channel via the messaging bridge; absent = the web app). */
  | { type: 'user'; text: string; channel?: 'imessage' | 'sms' | 'whatsapp'; images?: string[]; voice?: boolean; quote?: string; voiceAssignment?: boolean; /** Retry of the failed request whose notice has this seq: no new message row. */ retryOf?: number; /** "Send anyway" during a plan limit hold (B5.5): runs now instead of waiting for the reset. */ bypassHold?: boolean }
  | { type: 'routine'; routineId: string; routineRunId?: string; name: string; prompt: string }
  | { type: 'bot'; fromBotId: string; fromName: string; text: string; depth: number }
  | { type: 'system'; text: string; connectionCardSeq?: number; restartOfJobId?: string }
  | { type: 'native-tool'; name: 'SWARM_APPS_EXECUTE'; args: Record<string, unknown>; callId: string; requireApproval?: boolean; readOnly?: boolean }
  | { type: 'resume' }
  /** A fired bot wait (agent/waits.ts). Its kind's onFire says what to run. */
  | { type: 'wait'; waitId: string }) & { /** Upload ids on a user or group message; read at turn time (see uploads/model-input.ts). */ attachments?: string[]; parentJobId?: string; audience?: 'internal'; /** Group chat turn: the final reply goes to this room. */ roomId?: string; coordinationRequestId?:string; coordinationWakeId?:string; workflowId?:string;taskId?:string;goalId?:string;proactiveSlotKey?:string;coordinationReportPeriod?:string };

interface PendingState {
  /** A native voice invocation resumes the exact tool without asking a text model to re-plan it. */
  native?: boolean;
  nativeRequireApproval?: boolean;
  nativeReadOnly?: boolean;
  /** A browser recovery invalidates any sibling actions planned on the old page. */
  replan?: boolean;
  jobId?: string;
  /** Keep paused approvals bound to the computer on which this batch was planned. */
  computerRevision?: number;
  /** function_call items still to process, in order. */
  calls: { call_id: string; name: string; arguments: string; rowSeq: number; schemaHash?: string }[];
  /** outputs already produced for this batch. */
  outputs: any[];
  steerInputs?: SteerInput[];
  steerCheckpoint?: boolean;
  approvalId: string;
  approvedWrappers?: string[];
  depth: number;
}

// Rotate native CLI generations so replay caches and model context stay bounded.
// This is a checkpoint interval, not a limit on the task's total tool calls.
const CLI_TOOL_CHECKPOINT_INTERVAL = 60;
const KEEP_IMAGES = 3;

// ---------- per-bot serial queue ----------

const queues = new Map<string, Promise<void>>();
const aborts = new Map<string, AbortController>();
const running = new Map<string, Trigger>();
const activeJobs = new Map<string, string>();
const completions = new Map<string, {status:string;finalText:string;failureCode?:string;iterations:number;generation:number;model:string;provider:string;messagesSnapshot:any[];systemPrompt?:string;contextWindow?:number;temporary:boolean;foregroundEpoch:number;sourceSnapshot:ReturnType<typeof learningSourceSnapshot>}>();
const modelSnapshots = new WeakMap<ToolCtx,{systemPrompt:string;contextWindow?:number;model:string;provider:string;contextRevision:string}>();
const scheduledJobs = new Set<string>();
const jobControllers = new Map<string, AbortController>();
const toolDepth = new Map<string, number>();
/** In-flight tools per job that only wait. A drain stops these at once; they are safe to start again. */
const waitDepth = new Map<string, number>();
const onlyWaiting = (jobId: string) => !!toolDepth.get(jobId) && toolDepth.get(jobId) === waitDepth.get(jobId);
registerShutdown({
  drain: async () => {
    for (const [id, controller] of jobControllers) if (!toolDepth.get(id) || onlyWaiting(id)) controller.abort(new ShutdownPause());
    await settleAgentJobs();
  },
  force: () => {
    for (const id of activeJobs.values()) parkJob(id);
  },
});
function pauseAtBoundary(jobId?: string) {
  if (isDraining() && !toolDepth.get(jobId ?? '')) {
    jobControllers.get(jobId ?? '')?.abort(new ShutdownPause());
    throw new ShutdownPause();
  }
}
export function resumeDurableJob(userId: string, botId: string, jobId: string) {
  const job = db.transaction(() => resumeCheckpoint(userId, botId, jobId))();
  scheduleJob(jobId, userId, botId, JSON.parse(job.trigger));
  return jobId;
}
/** Drain accepted work before orderly shutdown or test storage teardown. */
export async function settleAgentJobs() { while (queues.size) await Promise.allSettled([...queues.values()]); }


/** The trigger of the turn a Bot is running right now (rows it writes during the turn belong to it). */
export const currentTrigger = (botId: string): Trigger | undefined => running.get(botId);

export function enqueue(botId: string, trigger: Trigger) {
  const admitted=db.transaction(()=>{
  repairActiveSetup(botId);
  // Questions and approvals end one run before their continuation starts. Preserve the
  // lineage so observers track the assignment instead of mistaking that pause for completion.
  let question: ReturnType<typeof getRow> = null;
  if (trigger.type === 'resume') {
    const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as { state: string } | undefined;
    const parentJobId = pending ? (JSON.parse(pending.state) as PendingState).jobId : undefined;
    if (parentJobId) {
      const prior=db.prepare("SELECT id,user_id FROM agent_jobs WHERE bot_id=? AND json_extract(trigger,'$.parentJobId')=? AND json_extract(trigger,'$.type')='resume' AND state IN ('queued','running') ORDER BY created_at DESC LIMIT 1").get(botId,parentJobId) as {id:string;user_id:string}|undefined;
      if(prior)return {job:{id:prior.id,userId:prior.user_id},trigger:{...trigger,parentJobId}};
      trigger={...trigger,parentJobId};
    }
  } else if (trigger.type === 'user' && !trigger.voiceAssignment) {
    const bot = getBotRow(botId);
    const pending = bot && db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='question' AND json_extract(body,'$.status') IN ('pending','answered') AND json_extract(body,'$.jobId') IS NOT NULL AND json_extract(body,'$.answerJobId') IS NULL ORDER BY seq DESC LIMIT 1").get(botId, bot.generation) as { seq: number } | undefined;
    question = pending ? getRow(botId, pending.seq) : null;
    if (question?.body.type === 'card' && question.body.card === 'question' && question.body.jobId) trigger = { ...trigger, parentJobId: question.body.jobId };
  } else if (trigger.type === 'system' && !independentTrigger(trigger)) {
    const bot = getBotRow(botId);
    if (trigger.connectionCardSeq !== undefined) {
      const candidate = bot ? getRow(botId, trigger.connectionCardSeq) : null;
      if(candidate?.body.type==='card'&&candidate.body.card==='connect'&&candidate.body.answerJobId) {
        const prior=db.prepare('SELECT id,user_id,trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(candidate.body.answerJobId,botId) as any;
        if(prior)return {job:{id:prior.id,userId:prior.user_id},trigger:JSON.parse(prior.trigger) as Trigger};
      }
      if (candidate?.body.type === 'card' && candidate.body.card === 'connect' && ['connected', 'skipped'].includes(candidate.body.status) && !candidate.body.answerJobId) question = candidate;
    } else {
      const resolved = bot && db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND json_extract(body,'$.card')='connect' AND json_extract(body,'$.status') IN ('connected','skipped') AND json_extract(body,'$.jobId') IS NOT NULL AND json_extract(body,'$.answerJobId') IS NULL ORDER BY seq DESC LIMIT 1").get(botId, bot.generation) as { seq: number } | undefined;
      question = resolved ? getRow(botId, resolved.seq) : null;
    }
    if (question?.body.type === 'card' && question.body.card === 'connect' && question.body.jobId) trigger = { ...trigger, parentJobId: question.body.jobId };
  }
  if (trigger.parentJobId) {
    const parent = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(trigger.parentJobId,botId) as {trigger:string}|undefined;
    if (parent) { const t = JSON.parse(parent.trigger); trigger = { ...trigger, audience:t.audience, roomId:t.roomId, coordinationRequestId:t.coordinationRequestId, coordinationWakeId:t.coordinationWakeId,workflowId:t.workflowId,taskId:t.taskId,goalId:t.goalId,proactiveSlotKey:t.proactiveSlotKey,coordinationReportPeriod:t.coordinationReportPeriod }; }
  }
  const job = acceptJob(botId, trigger);
  afterCommit(() => { void beforeForegroundTurn(job.userId,botId).catch(()=>console.error('[learning] foreground admission fence failed')); });
  // The user wrote back: a takeover card still waiting in this chat is finished.
  if (trigger.type === 'user' && !trigger.voiceAssignment) settleWaitingTakeovers(botId);
  if (question?.body.type === 'card' && question.body.card === 'question' && trigger.type === 'user') {
    updateRow(botId, question.seq, { ...question.body, status: 'answered', answer: question.body.answer ?? trigger.text, answerJobId: job.id });
  } else if (question?.body.type === 'card' && question.body.card === 'connect' && trigger.type === 'system') {
    updateRow(botId, question.seq, { ...question.body, answerJobId: job.id });
  }
  return {job,trigger};
  })();
  afterCommit(() => withRun(undefined, () => {
    // Only committed admission can change live state or schedule execution.
    if (userFacing(admitted.trigger) && !aborts.has(botId)) {
      setLive(botId, { isRunning: true, activity: { kind: 'queued', detail: waitingBehind(admitted.job.userId, botId), since: now() }, awaiting: null, startedAt: now(), runId: admitted.job.id });
    }
    scheduleJob(admitted.job.id,admitted.job.userId,botId,admitted.trigger);
  }));
  return admitted.job.id;
}

/** Work the user is watching for in this chat (not background, internal or scheduled work). */
function userFacing(t: Trigger) {
  if (t.audience === 'internal' || t.workflowId || t.proactiveSlotKey) return false;
  return t.type === 'user' || t.type === 'resume' || t.type === 'system' || t.type === 'wait';
}

/** The Bot this job waits behind when the account's concurrent slots are full. */
function waitingBehind(userId: string, botId: string): string | undefined {
  if (selectedCli(userId)) return undefined;
  const busy = [...activeJobs.keys()].filter(id => id !== botId).map(id => getBotRow(id)).filter(b => b?.user_id === userId);
  return busy.length >= accountConcurrency() ? busy[0]?.name : undefined;
}

function clearQueuedLive(botId: string) {
  if (!aborts.has(botId) && getLive(botId).activity?.kind === 'queued') setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
}

// ---------- per-account concurrency ----------
// Different Bots of one account may run side by side up to a small limit. Each Bot stays strictly
// serial through its own queue, and every turn keeps its own withUsage attribution.
const accountConcurrency = () => {
  const n = Number(process.env.SWARM_ACCOUNT_CONCURRENCY ?? 2);
  return Number.isFinite(n) ? Math.max(1, Math.min(8, Math.floor(n))) : 2;
};
interface AccountSlots { active: number; waiting: { foreground: boolean; start: () => void }[] }
const accountSlots = new Map<string, AccountSlots>();
function acquireAccountSlot(userId: string, foreground: boolean, signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  let slots = accountSlots.get(userId);
  if (!slots) accountSlots.set(userId, slots = { active: 0, waiting: [] });
  const s = slots;
  return new Promise((resolve, reject) => {
    const abort = () => {
      s.waiting = s.waiting.filter(w => w.start !== start);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener('abort', abort);
      s.active++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        s.active--;
        const next = s.waiting.shift();
        if (next) next.start();
        else if (!s.active && accountSlots.get(userId) === s) accountSlots.delete(userId);
      });
    };
    if (s.active < accountConcurrency()) return start();
    signal.addEventListener('abort', abort, { once: true });
    // Turns the user is waiting on go ahead of background work (routines, internal messages).
    const index = foreground ? s.waiting.findIndex(w => !w.foreground) : -1;
    if (index < 0) s.waiting.push({ foreground, start });
    else s.waiting.splice(index, 0, { foreground, start });
  });
}

// Independent voice assignments and legacy native invocations share one durable FIFO.
// Answers, corrections and approval/connection continuations must be able to bypass it.
const independentJobSql = `(json_extract(trigger,'$.type') IN ('native-tool','bot','routine') OR
  (json_extract(trigger,'$.type')='system' AND (json_extract(trigger,'$.audience')='internal' OR json_extract(trigger,'$.workflowId') IS NOT NULL OR json_extract(trigger,'$.proactiveSlotKey') IS NOT NULL)) OR
  (json_extract(trigger,'$.type')='user' AND json_extract(trigger,'$.voiceAssignment')=1))`;
function independentTrigger(t:Trigger) { return !t.parentJobId && (t.type==='native-tool' || t.type==='bot' || t.type==='routine' || t.type==='user' && t.voiceAssignment===true || t.type==='system' && (t.audience==='internal' || !!t.workflowId || !!t.proactiveSlotKey)); }
function hasPendingDecision(botId: string) {
  // A card can resolve before its answer/callback runs; that continuation still
  // takes priority over independent work already scheduled on this bot.
  return !!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)
    || !!db.prepare(`SELECT 1 FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
      WHERE r.bot_id=? AND r.kind='card' AND json_extract(r.body,'$.card') IN ('question','approval','connect')
      AND (json_extract(r.body,'$.status')='pending' OR EXISTS (
        SELECT 1 FROM agent_jobs j WHERE j.id=json_extract(r.body,'$.answerJobId')
        AND j.bot_id=r.bot_id AND j.state IN ('queued','running')
      )) LIMIT 1`).get(botId);
}

function scheduleJob(jobId: string, userId: string, botId: string, trigger: Trigger) {
  if (isDraining() || scheduledJobs.has(jobId)) return;
  // Scheduling can originate inside another turn. Do not inherit its cancellation scope.
  withRun(undefined, () => scheduleAdmittedJob(jobId, userId, botId, trigger));
}
function scheduleAdmittedJob(jobId: string, userId: string, botId: string, trigger: Trigger) {
  scheduledJobs.add(jobId);
  const controller = new AbortController();
  jobControllers.set(jobId, controller);
  const queuedAt = performance.now();
  const prev = queues.get(botId) ?? Promise.resolve();
  const subscription = !!selectedCli(userId);
  // Usage attribution: every model call in this turn (including compaction) is billed to this Bot and its owner.
  const next = prev.then(async () => {
    if (isDraining() || controller.signal.aborted) return;
    const release = subscription ? () => {} : await acquireAccountSlot(userId, userFacing(trigger), controller.signal);
    try {
      // Independent work cannot replace an unresolved approval or answer a question.
      // Release the serial queue while it waits so another agent or a follow-up can run.
      if (independentTrigger(trigger) && (
        hasPendingDecision(botId) ||
        db.prepare(`SELECT 1 FROM agent_jobs WHERE bot_id=? AND state='queued' AND ${independentJobSql}
          AND rowid < (SELECT rowid FROM agent_jobs WHERE id=?) LIMIT 1`).get(botId, jobId)
      )) { clearQueuedLive(botId); return; }
      if (!beginJob(jobId)) { clearQueuedLive(botId); return; }
      latency('queue', queuedAt, { botId });
      try {
        await withUsage({ userId,botId,jobId,reviewId:null,kind:'chat',audience:trigger.audience??(trigger.type==='bot'?'internal':'user') }, () => runTurn(botId,trigger,jobId,controller));
        db.transaction(()=>{if (!isDraining()) finishJob(jobId,true);const c=completions.get(jobId);if(c){recordCoordinationJobOutcome({userId,botId,jobId,status:c.status,finalText:c.finalText,trigger});onHandoffJobFinished({userId,botId,jobId,status:c.status,finalText:c.finalText,trigger});recordJobCompletion({userId,botId,jobId,trigger,completion:c});}})();
      } catch { db.transaction(()=>{if (!isDraining()) finishJob(jobId,false);const c=completions.get(jobId);if(c){recordCoordinationJobOutcome({userId,botId,jobId,status:c.status,finalText:c.finalText,trigger});onHandoffJobFinished({userId,botId,jobId,status:c.status,finalText:c.finalText,trigger});recordJobCompletion({userId,botId,jobId,trigger,completion:c});}})(); }
    } finally { release(); }
    completions.delete(jobId);
    if (isDraining()) return;
    convertSteersAtTurnEnd(jobId, botId, enqueue);
    await dispatchJobCompletions(jobId);
  }).catch(() => { if (!isDraining()) finishJob(jobId, false); });
  queues.set(botId, next);
  next.finally(() => {
    scheduledJobs.delete(jobId);
    jobControllers.delete(jobId);
    if (queues.get(botId) === next) queues.delete(botId);
    // Answers, resumes and connection callbacks release the next independent job
    // only after their own continuation has cleared every pending decision.
    if (!hasPendingDecision(botId)) {
      const waiting = db.prepare(`SELECT id,user_id,trigger FROM agent_jobs WHERE bot_id=? AND state='queued' AND ${independentJobSql} ORDER BY rowid`).all(botId) as { id: string; user_id: string; trigger: string }[];
      for (const job of waiting) scheduleJob(job.id, job.user_id, botId, JSON.parse(job.trigger));
    }
  });
}
export async function dispatchJobCompletions(jobId?:string) {
 for(const item of pendingJobCompletions(jobId)) {
  const {userId,botId,jobId:sourceJobId,trigger,completion}=item.input;
  if(item.coordinationReady)try {
   await onCoordinationJobFinished({userId,botId,jobId:sourceJobId,status:completion.status,finalText:completion.finalText,trigger});
   acknowledgeJobCompletion(userId,sourceJobId,'coordination');
  }catch{deferJobCompletion(userId,sourceJobId,'coordination');console.error('[coordination] completion deferred for recovery');}
  if(item.learningReady)try {
   await withUsage({userId,botId,jobId:sourceJobId,kind:'background_review'},()=>onLearningTurn({userId,botId,jobId:sourceJobId,triggerType:trigger.workflowId?'workflow':trigger.coordinationWakeId?'coordination':trigger.proactiveSlotKey?'checkin':trigger.type,depth:trigger.type==='bot'?trigger.depth:0,...completion} as Parameters<typeof onLearningTurn>[0]));
   acknowledgeJobCompletion(userId,sourceJobId,'learning');
  }catch{deferJobCompletion(userId,sourceJobId,'learning');console.error('[learning] completion deferred for recovery');}
 }
}
let completionTimer:ReturnType<typeof setInterval>|undefined;
export function initDurableJobs() {
  recoverPrograms();
  const jobs = recoverJobs();
  recoverWorkflows();
  recoverDeliverables();
  void dispatchJobCompletions().catch(()=>console.error('[native] completion recovery deferred'));
  completionTimer ??= setInterval(()=>void dispatchJobCompletions().catch(()=>console.error('[native] completion recovery deferred')),2000);
  completionTimer.unref();
  void drainDeliveries().catch(() => console.error('[deliverables] pending delivery drain failed'));
  for (const job of jobs) scheduleJob(job.id, job.user_id, job.bot_id, JSON.parse(job.trigger));
  releaseReadySetupHandoffs();
}
configureWorkflowRuntime({ enqueue, interrupt: (botId, jobId) => interrupt(botId, jobId, 'workflow') });
// A fired wait accepted its job inside the wait's own transaction; start it here (restarts use recoverJobs).
configureWaitRuntime((jobId, userId, botId) => {
  const job = db.prepare("SELECT trigger FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=? AND state='queued'").get(jobId, userId, botId) as { trigger: string } | undefined;
  if (!job) return;
  const trigger = JSON.parse(job.trigger) as Trigger;
  withRun(undefined, () => {
    if (userFacing(trigger) && !aborts.has(botId)) setLive(botId, { isRunning: true, activity: { kind: 'queued', detail: waitingBehind(userId, botId), since: now() }, awaiting: null, startedAt: now(), runId: jobId });
    scheduleJob(jobId, userId, botId, trigger);
  });
});
bindSetupHandoffRuntime((botId, trigger) => enqueue(botId, trigger as Trigger));
configureCoordinationRuntime({ enqueue:(botId,t)=>{
  if(t.type==='bot'&&(!t.fromBotId||!t.fromName||t.depth===undefined))throw new Error('Internal sender identity is required.');
  return enqueue(botId,t as Trigger);
}, interrupt: (botId, jobId) => interrupt(botId, jobId, 'workflow') });

/** The running turn's signal. Only server controls abort it, never SSE transport. */
export const turnSignal = (botId: string): AbortSignal | undefined => currentRun()?.botId === botId ? currentRun()!.signal : aborts.get(botId)?.signal;

export function interrupt(botId: string, expectedJobId?: string, source: InterruptionSource = 'system') {
  // Stop from the chat also drops the user's messages still waiting in the queue.
  // beginJob only starts 'queued' jobs, so an already scheduled promise will not run them.
  if (expectedJobId === undefined) {
    const cancelled = db.prepare(`UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE bot_id=? AND state='queued'
      AND json_extract(trigger,'$.type')='user' AND COALESCE(json_extract(trigger,'$.voiceAssignment'),0)=0
      AND json_extract(trigger,'$.workflowId') IS NULL AND json_extract(trigger,'$.coordinationRequestId') IS NULL
      AND json_extract(trigger,'$.goalId') IS NULL AND json_extract(trigger,'$.taskId') IS NULL RETURNING id,trigger`).all(now(), botId) as { id: string; trigger: string }[];
    for (const [id, controller] of jobControllers) {
      if (db.prepare("SELECT 1 FROM agent_jobs WHERE id=? AND bot_id=? AND state='cancelled'").get(id, botId)) controller.abort(new TurnInterruption(source));
    }
    if (!aborts.has(botId) && getLive(botId).activity?.kind === 'queued') {
      const job = cancelled.find(job => job.id === getLive(botId).runId) ?? cancelled.at(-1);
      if (job) withRun(undefined, () => {
        const trigger = JSON.parse(job.trigger) as Trigger;
        appendRow(botId, 'notice', { type: 'notice', jobId: job.id, text: new TurnInterruption(source).message, tone: source === 'user' ? 'info' : 'error', terminal: true,
          ...(source !== 'user' && trigger.type === 'user' ? { retry: { text: trigger.text } } : {}) });
      });
      clearQueuedLive(botId); emitBot(botId);
    }
  }
  // Workflow controls target a durable job. Cancelling queued work must not
  // abort an unrelated chat that currently owns this Bot's serial queue.
  const matchesActive = expectedJobId === undefined || activeJobs.get(botId) === expectedJobId;
  if (matchesActive) aborts.get(botId)?.abort(new TurnInterruption(source));
  if (expectedJobId && db.prepare('SELECT 1 FROM agent_jobs WHERE id=? AND bot_id=?').get(expectedJobId, botId)) jobControllers.get(expectedJobId)?.abort(new TurnInterruption(source));
  if (!aborts.has(botId) || !matchesActive) {
    const pending = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as { state: string } | undefined;
    const bot = getBotRow(botId);
    const state = pending ? JSON.parse(pending.state) as PendingState : undefined;
    if (state && bot && (expectedJobId === undefined || state.jobId === expectedJobId)) {
      void finishPending({ userId: bot.user_id, botId, enqueueBotMessage, depth: 0 }, state, 'stopped')
        .catch(() => console.error('[agent] pending cancellation failed', botId));
      if (!aborts.has(botId)) setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
      emitBot(botId);
    }
  }
}

/** Run a job in the bot's serial queue, after any running turn (e.g. a manual compaction). */
export function runInBotQueue<T>(botId: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(botId) ?? Promise.resolve();
  const result = prev.then(() => withUsage({ botId }, job));
  const next = result.then(() => {}, () => {});
  queues.set(botId, next);
  next.finally(() => { if (queues.get(botId) === next) queues.delete(botId); });
  return result;
}

export const isBotBusy = (botId: string) => queues.has(botId);

function enqueueBotMessage(fromBotId: string, toBotId: string, text: string, depth: number) {
  return enqueueInternalMessage(fromBotId,toBotId,text,depth);
}

// ---------- history helpers ----------

/** Keep only the most recent screenshots inline; older ones become a short caption. */
function pruneImages(items: any[]): any[] {
  let seen = 0;
  const out = [...items];
  for (let i = out.length - 1; i >= 0; i--) {
    const it = out[i];
    const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
    if (!Array.isArray(content)) continue;
    if (!content.some((c: any) => c?.type === 'input_image')) continue;
    seen++;
    if (seen > KEEP_IMAGES) {
      const replaced = content.map((c: any) => (c?.type === 'input_image' ? { type: 'input_text', text: '[older screenshot omitted]' } : c));
      out[i] = it.type === 'function_call_output' ? { ...it, output: replaced } : { ...it, content: replaced };
    }
  }
  return out;
}

function triggerItem(t: Trigger): any | null {
  switch (t.type) {
    case 'user': {
      const label = t.channel === 'sms' ? 'SMS' : t.channel === 'whatsapp' ? 'WhatsApp' : 'iMessage';
      const text = t.channel ? `[via ${label}${t.voice ? ', voice note' : ''}] ${t.text}` : t.text;
      if (!t.images?.length) return { role: 'user', content: text };
      return { role: 'user', content: [{ type: 'input_text', text }, ...t.images.map((url) => ({ type: 'input_image', image_url: url, detail: 'auto' }))] };
    }
    case 'routine': return { role: 'user', content: `[Routine "${t.name}" is running now. Do this:]\n${t.prompt}${routineQuietInstruction(t.routineId)}${routineFollowupContext(t)}` };
    case 'bot': return { role: 'user', content: `[Message from ${t.fromName}, another Bot on the team. Your final result is returned automatically to the originating request; do not create a redundant reply request.]\n${t.text}` };
    case 'system': return { role: 'user', content: `[System notice] ${t.text}` };
    case 'resume':
    case 'wait':
    case 'native-tool': return null;
  }
}

// ---------- the turn ----------

async function runTurn(botId: string, trigger: Trigger, jobId: string, ctrl: AbortController) {
  const run: RunScope = { id: jobId, botId, signal: ctrl.signal, closed: false };
  const work = () => withRun({ ...run, control: true }, () => runScopedTurn(botId, trigger, jobId, ctrl, run));
  const bot = getBotRow(botId);
  return bot && !selectedCli(bot.user_id) ? withApiRunDiagnostics(bot.user_id, llmProvider(), ctrl.signal, work) : work();
}

async function runScopedTurn(botId: string, trigger: Trigger, jobId: string, ctrl: AbortController, run: RunScope) {
  const turnStart = performance.now();
  const bot = getBotRow(botId);
  if (!bot) return;
  const userId: string = bot.user_id;
  aborts.set(botId, ctrl);
  running.set(botId, trigger);
  activeJobs.set(botId, jobId);
  // Heartbeat and stall timeout (activity/watchdog.ts): a run without progress ends with a reason.
  watchRun({ userId, botId, runId: jobId, abort: reason => { if (!ctrl.signal.aborted) ctrl.abort(reason); } });
  let depth = trigger.type === 'bot' ? trigger.depth : 0;
  const toolRows: number[] = [];
  const stopGates = newStopGateTurn();
  let outcome: 'completed' | 'waiting' | 'interrupted' | 'failed' = 'completed';
  let finalText = '';
  let failureCode: string | undefined;
  let iterations = 0;
  let foregroundEpoch=learningForegroundEpoch(userId,botId);
  let admitted = false;
  let routineStarted = false;
  let parked = false;
  const resuming = resumingCheckpoint(jobId);

  const ctx: ToolCtx = { userId, botId, jobId, enqueueBotMessage, depth, recovery: new BrowserRecovery(), roomId: trigger.roomId };
  // Group turns (R2F-001, PD-R2-05 B): no connected apps, MCP tools, computer, delivery or cards.
  // Every row they write to the member's own transcript is explicitly internal.
  if (trigger.roomId) ctx.readOnlyApps = true;
  const audience = turnAudience(ctx);
  ctx.availableTools = trigger.roomId
    ? async () => functionSchemas(botId, { userId, depth, roomId: trigger.roomId }).filter(t => allowedInGroupTurn(t.name))
    : async () => [
      ...functionSchemas(botId), ...mcpSchemas(userId, botId), ...await composioTools(userId),
      ...(isConfiguring(botId) ? [] : serverTools()),
    ];
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now(), runId: jobId });

  try {
    await abortable(ctrl.signal, () => withRun(run, async () => {
    // Use this fence's epoch, even if another admission runs before await resumes.
    // Later foreground work must still invalidate this completion.
    foregroundEpoch = await beforeForegroundTurn(userId, botId);
    ctrl.signal.throwIfAborted();
    // Settle a superseded approval before adopting the new job into a goal.
    // The old run may block its goal; that must not capture the replacement chat.
    const pendingRow = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as any;
    if (pendingRow && trigger.type !== 'resume' && !independentTrigger(trigger)) {
      const st = JSON.parse(pendingRow.state) as PendingState;
      await finishPending(ctx, st, 'denied-by-new-message');
    }
    const authority = coordinationPreTurn({userId,botId,jobId,trigger});
    if (!authority.allowed) throw new Error(authority.reason??'Coordination authority changed.');
    const gate = workflowPreTurn({ userId, botId, jobId });
    if (!gate.allowed) throw new Error(gate.reason ?? 'Workflow cannot continue.');
    admitted = true;
    ctx.workflowPrompt = gate.prompt;
    ctx.remainingTokens = gate.remainingTokens;
    onJobStarted({ jobId, botId, trigger });
    routineStarted = true;
    if (trigger.roomId && trigger.type !== 'resume' && isConfiguring(botId)) {
      // Joined the group before setup restarted: answer nothing privately; say so in the group.
      appendRow(trigger.roomId, 'notice', { type: 'notice', text: setupNotice(bot.name), tone: 'info' });
      return;
    }
    if (resuming) {
      if (trigger.type === 'user') {
        const original = await withAttachments(triggerItem(trigger), userId, botId, trigger.attachments, { library: !trigger.roomId });
        if (original && !loadHistory(botId).some(item => JSON.stringify(item) === JSON.stringify(original))) appendHistory(botId, [original]);
      }
      let observation: unknown;
      const captures = checkpointCaptureTools(jobId);
      for (const name of captures) {
        try {
          const capture = toolMap.get(name);
          if (!capture) continue;
          const result = await abortable(AbortSignal.any([ctrl.signal, AbortSignal.timeout(15_000)]), () => capture.impl({}, ctx));
          if (result.isError) continue;
          observation = result.output;
          recordCheckpointObservation(jobId, observation);
          break;
        } catch {
          if (isDraining()) throw new ShutdownPause();
          ctrl.signal.throwIfAborted();
        }
      }
      if (captures.length && observation === undefined) {
        db.prepare("UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE id=?").run(now(), jobId);
        postCheckpointReport(jobId, 'The computer state could not be verified. Reconnect it, then resume.');
        return;
      }
      // Background jobs kept running on the computer through the restart: read their status now.
      const backgroundJobs: string[] = [];
      for (const job of checkpointComputerJobs(jobId)) {
        try {
          const poll = toolMap.get('computer_job_poll');
          const result = poll ? await abortable(AbortSignal.any([ctrl.signal, AbortSignal.timeout(15_000)]), () => poll.impl({ job_id: job.id, wait_seconds: 0 }, ctx)) : undefined;
          backgroundJobs.push(`${job.name} (job_id ${job.id}): ${typeof result?.output === 'string' ? result.output.slice(0, 2000) : job.status}`);
        } catch {
          if (isDraining()) throw new ShutdownPause();
          ctrl.signal.throwIfAborted();
          backgroundJobs.push(`${job.name} (job_id ${job.id}): last known status ${job.status}. Check it with computer_job_poll.`);
        }
      }
      const prompt = checkpointPrompt(jobId, observation, backgroundJobs);
      const images = Array.isArray(observation) ? observation.filter(item => item?.type === 'input_image') : [];
      appendHistory(botId, [{ role: 'user', content: images.length ? [{ type: 'input_text', text: prompt }, ...images] : prompt }]);
      // A paused turn may finish directly, so its retained steers cannot wait for another tool.
      applySteers({ userId, botId, jobId, callId: `resume:${jobId}`,
        checkpoint: instructions => { appendHistory(botId, instructions); checkpoint(jobId); },
        step: () => ({ label: 'Resuming the paused request' }) });
    } else if (trigger.type === 'resume') {
      if (!pendingRow) return;
      const st = JSON.parse(pendingRow.state) as PendingState;
      const pausedJobId=st.jobId;
      st.jobId = jobId;
      toolRows.push(...st.calls.map(c => c.rowSeq));
      if ((st.computerRevision ?? 0) !== localAccess(userId).revision) {
        outcome='interrupted';
        await finishPending(ctx, {...st,jobId:pausedJobId}, 'computer-changed');
        appendRow(botId, 'notice', { type: 'notice', text: 'Your selected computer changed. The previous approval and its remaining actions were cancelled. Send a new request to continue on the selected computer.', tone: 'info', ...audience });
        return;
      }
      depth = st.depth;
      ctx.depth=st.depth;
      ctx.readOnlyApps = st.nativeReadOnly || !!trigger.roomId;
      const paused = await processCalls(ctx, st);
      if (paused) return;
      if (st.native) { publishNativeResult(botId, st); return; }
      if (st.outputs.some((o: any) => o.__endTurn)) return;
    } else if (trigger.type === 'native-tool') {
      if (trigger.name !== 'SWARM_APPS_EXECUTE') throw new Error('Unsupported native app operation.');
      ctx.readOnlyApps = trigger.readOnly;
      const call = { type: 'function_call', call_id: trigger.callId, name: trigger.name, arguments: JSON.stringify(trigger.args) };
      appendHistory(botId, [call]);
      const activity = activityFor(call.name, trigger.args);
      const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: call.call_id, name: call.name, label: activity.label, status: 'queued', args: trigger.args, ...audience });
      toolRows.push(row.seq);
      const st: PendingState = { native: true, nativeRequireApproval: trigger.requireApproval, nativeReadOnly: trigger.readOnly, jobId, computerRevision: currentComputerRevision() ?? localAccess(userId).revision, calls: [{ ...call, rowSeq: row.seq }], outputs: [], approvalId: '', depth: 0 };
      if (!await processCalls(ctx, st)) publishNativeResult(botId, st);
      return;
    } else {
      // Without a plan or key no model can answer. Stop before the request enters model history,
      // so the owner's next message after connecting is not answered twice.
      if (!hasModelAccess(userId)) throw new ModelAccessRequired();
      // B5.5 (plan_limit_hold and bot_waits on): during an active plan hold the person's message is saved for the
      // reset as one limit_reset wait, and no model is called. "Send anyway" runs it with bypassHold.
      if (trigger.type === 'user' && !trigger.bypassHold && !trigger.voiceAssignment && !trigger.roomId && trigger.audience !== 'internal' && holdMessage(userId, botId, jobId)) return;
      const restarted = restartSource(botId, trigger);
      let source: Trigger = restarted ?? trigger;
      if (trigger.type === 'wait') {
        const fired = await waitFire(userId, trigger.waitId);
        if (!fired) return;
        const { prompt, sendHeld, notice, attachments, images, channel } = fired.fire;
        if (notice) appendRow(botId, 'event', { type: 'event', event: 'limit', text: notice, ...audience });
        source = sendHeld ? { type: 'user', text: prompt, ...(attachments?.length ? { attachments } : {}), ...(images?.length ? { images } : {}), ...(channel ? { channel } : {}) } : { type: 'system', text: prompt };
      }
      const item = await withAttachments(triggerItem(source), userId, botId, source.attachments, { library: !trigger.roomId });
      // Retry re-runs a failed request on its original message. When that request already
      // reached model history, it is not added a second time. A wait that carries on a request does the same.
      const last = restarted ? latestHumanInput(loadHistory(botId))
        : (trigger.type === 'user' && trigger.retryOf !== undefined) || trigger.type === 'wait' ? loadHistory(botId).at(-1) : undefined;
      if (item && !(last && JSON.stringify(last) === JSON.stringify(item))) appendHistory(botId, [item]);
    }

    const toolsStart = performance.now();
    const tools = (async () => {
      const schemas = await ctx.availableTools!();
      latency('tools_prepare', toolsStart, { botId });
      return schemas;
    })();

    if (durableRunsEnabled()) checkpoint(jobId);
    while (true) {
      pauseAtBoundary(jobId);
      if (ctrl.signal.aborted) throw new Error('interrupted');
      const budget = checkWorkflowBudget({ userId, botId, jobId });
      if (!budget.allowed) throw new Error(budget.reason ?? 'Workflow budget exhausted.');
      ctx.remainingTokens = budget.remainingTokens;
      let nativeCount = 0;
      let nativeFailure: AppToolFailure | undefined;
      let nativeBoundary: 'approval' | 'end' | 'replan' | 'checkpoint' | undefined;
      const nativeCall: NativeToolHandler = async call => {
        pauseAtBoundary(jobId);
        ctrl.signal.throwIfAborted();
        if (nativeBoundary) return { output: 'This turn has paused. No further actions were executed.', stop: true };
        if(modelSnapshots.get(ctx)?.contextRevision!==contextRevision(userId,botId)){
          nativeBoundary='checkpoint';
          return {output:'Authorized knowledge or instructions changed. This action was not executed. Reload current context and choose the next action again.',isError:true,stop:true};
        }
        const available = await ctx.availableTools!();
        if (!available.some(tool => tool.type === 'function' && tool.name === call.name)) throw new Error('This tool is unavailable to the current agent.');
        nativeCount++;
        iterations++;
        ctx.learningIteration=iterations;
        // Never trust a runner-provided ID as a durable dispatch identifier.
        // The adapter deduplicates its IDs within this generation; Swarm owns
        // the history, journal and approval IDs across all generations.
        const item = { type: 'function_call', call_id: newId('cli'), name: call.name, arguments: JSON.stringify(call.arguments) };
        appendHistory(botId, [item]);
        const activity = activityFor(item.name, call.arguments);
        const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: item.call_id, name: item.name, label: activity.label, status: 'queued', args: call.arguments, reason: toolReason(call), ...audience });
        toolRows.push(row.seq);
        const state: PendingState = { jobId, computerRevision: currentComputerRevision() ?? localAccess(userId).revision,
          calls: [{ ...item, rowSeq: row.seq }], outputs: [], approvalId: '', depth };
        let paused = false;
        try { paused = await processCalls(ctx, state); }
        catch (error) {
          if (!(error instanceof AppToolFailure)) throw error;
          // Return the persisted, sanitized failure to MCP before ending the job.
          // Throwing from its handler would replace it with a generic runner failure.
          nativeFailure = error;
        }
        const output = state.outputs.find(value => value.call_id === item.call_id)?.output;
        if (paused) nativeBoundary = 'approval';
        else if (state.outputs.some(value => value.__endTurn)) nativeBoundary = 'end';
        else if (state.replan || state.steerInputs?.length) nativeBoundary = 'replan';
        else if (nativeCount >= CLI_TOOL_CHECKPOINT_INTERVAL) nativeBoundary = 'checkpoint';
        // The agent's own plan and model (agentCli), never the account's plan preference.
        if (!nativeBoundary) setLive(botId, { activity: { kind: 'thinking', detail: modelWaitDetail(agentCli(userId, botId), runModelNames.get(ctx)), since: now() } });
        // Wrappers can finish while their resolved action waits for a decision.
        // Use the persisted admission and tool name, not the wrapper's return label.
        const pending = state.approvalId ? db.prepare("SELECT call_id FROM approvals WHERE id=? AND bot_id=? AND status='pending'").get(state.approvalId, botId) as { call_id: string } | undefined : undefined;
        const admitted = pending ? db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call' AND json_extract(body,'$.callId')=? ORDER BY seq DESC LIMIT 1").get(botId, getBotRow(botId).generation, pending.call_id) as { body: string } | undefined : undefined;
        const resolved = admitted ? JSON.parse(admitted.body) as ToolCallBody : getRow(botId, row.seq)?.body as ToolCallBody | undefined;
        return { output: paused ? JSON.stringify({ status: 'pending_approval', approvalId: state.approvalId, executed: false,
          message: 'An approval card is waiting in the main chat. This action has not executed. Stop and wait for the user to decide.' }) : output ?? 'No action result was returned.',
          isError: getRow(botId, row.seq)?.body.type === 'tool-call' && ['error', 'denied'].includes((getRow(botId, row.seq)!.body as ToolCallBody).status),
          diagnostic: { tool: resolved?.name ?? call.name, pendingApproval: !!pending, ...(pending ? { approvalId: state.approvalId } : {}) },
          ...(nativeBoundary ? { stop: true } : {}) };
      };
      routineSpendGuard(userId, botId, jobId); // S8 self cap (MPR-35.1): stops a routine run only while routine_recovery is on
      iterations++;
      ctx.learningIteration=iterations;
      // turn_retry (PAR-01, PAR-02): the model call alone is retried, never a tool call. Off = as main.
      const result = await withTurnRetry<{ output: any[]; gateNote?: string | null }>({ userId, botId, jobId, signal: ctrl.signal, ...retryProvider(),
        onWait: detail => setLive(botId, { activity: { kind: 'thinking', detail, since: now() } }),
        // overflow_recovery (MPR-35.3): one forced compaction and one more call. Off = as main.
        recover: overflowRecovery({ userId, botId, jobId, signal: ctrl.signal, ...retryProvider(),
          onRecover: detail => setLive(botId, { activity: { kind: 'thinking', detail, since: now() } }),
          shrink: () => overflowShrunk.add(ctx), modelName: () => runModelNames.get(ctx) || modelSnapshots.get(ctx)?.model || '' }) }, async () => {
        const facts: AttemptFacts = { streamedText: false, toolCall: false };
        const toolsBefore = toolRows.length;
        const ranTool = () => toolRows.length !== toolsBefore || !!nativeBoundary || !!nativeFailure;
        callFacts.set(ctx, facts);
        try {
          const result = await withNativeTools(userId, nativeCall, () => callModel(ctx, tools, ctrl.signal, output => {
            if (nativeBoundary || output.some(item => item.type === 'function_call') || !replyText(output).trim()) return null;
            return stopGatesAtAccept({ userId, botId, jobId, requestText: latestAsk(loadHistory(botId)), replyText: replyText(output), toolRows, turn: stopGates, beforePublish: true });
          }), () => nativeBoundary ? undefined : confirmedActionReply(ctx));
          facts.toolCall ||= ranTool() || result.output.some((o: any) => o.type === 'function_call');
          return { ok: true, result, facts };
        } catch (error) {
          facts.toolCall ||= ranTool();
          return { ok: false, error, facts };
        } finally { callFacts.delete(ctx); }
      }, result => !result.output.some((o: any) => o.type === 'function_call') && !replyText(result.output).trim());
      if (nativeFailure) throw nativeFailure;
      appendHistory(botId, result.output);
      finalText = replyText(result.output);
      if (nativeBoundary === 'approval' || nativeBoundary === 'end') return;
      // Tool results are already persisted. A fresh generation consumes them;
      // it never replays the completed calls just to continue the same job.
      if (nativeBoundary === 'replan' || nativeBoundary === 'checkpoint') continue;
      const calls = result.output.filter((o: any) => o.type === 'function_call');
      if (!calls.length) {
        if (checkpointVerificationPending(jobId)) {
          db.prepare("UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE id=?").run(now(), jobId);
          postCheckpointReport(jobId, 'Please confirm the unknown action before continuing.');
          return;
        }
        if (!finalText.trim()) throw new Error('The model ended without a reply. Please retry your request.');
        // Stop gates (flag stop_gates, per kind stop_gates_<kind>). Off and log accept the reply (log records, S13).
        // A kind that is on returns one hidden note (B9.2): the same turn continues, at most 2 notes (S14). Never throws.
        const gateNote = result.gateNote;
        if (gateNote) { appendHistory(botId, [{ role: 'user', content: gateNote }]); continue; }
        break;
      }

      const st: PendingState = {
        jobId,
        computerRevision: currentComputerRevision() ?? localAccess(userId).revision,
        calls: calls.map((c: any) => {
          const args = safeParse(c.arguments);
          const act = activityFor(c.name, args);
          const row = appendRow(botId, 'tool-call', { type: 'tool-call', callId: c.call_id, name: c.name, label: act.label, status: 'queued', args, reason: toolReason(c, result.output), ...audience } satisfies RowBody);
          toolRows.push(row.seq);
          return { call_id: c.call_id, name: c.name, arguments: c.arguments, rowSeq: row.seq };
        }),
        outputs: [],
        approvalId: '',
        depth,
      };
      const paused = await processCalls(ctx, st);
      if (paused) return;
      if (st.outputs.some((o: any) => o.__endTurn)) break;
    }
    if (trigger.roomId) postRoomReply(botId, trigger.roomId, finalText, toolRows);
    }));
  } catch (e: any) {
    if (e instanceof ShutdownPause || ctrl.signal.reason instanceof ShutdownPause) {
      parked = true;
      parkJob(jobId);
      // Parked, not running: clients stop showing a live tail until the run resumes after the restart.
      setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
      throw e;
    }
    outcome = ctrl.signal.aborted ? 'interrupted' : 'failed';
    run.closed = true;
    if (ctrl.signal.aborted) {
      db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE id=? AND state='running'").run(now(), jobId);
    }
    if (ctrl.signal.aborted && getBotRow(botId)?.generation === bot.generation) {
      // Close the unfinished user request in model history. Otherwise the next model
      // can answer both the cancelled prompt and the new prompt in a single reply.
      appendHistory(botId, [{ role: 'assistant', content: 'This request was cancelled. Do not continue it or include its unfinished answer in a later reply. Wait for the next user request.' }]);
      const rows = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND json_extract(body,'$.jobId')=? AND json_extract(body,'$.streaming')=1").all(botId, bot.generation, jobId) as { seq: number }[];
      for (const { seq } of rows) {
        const row = getRow(botId, seq);
        if (row?.body.type === 'message') updateRow(botId, seq, { ...row.body, streaming: false, interrupted: true });
      }
    }
    const userStopped = ctrl.signal.aborted && ctrl.signal.reason instanceof TurnInterruption && ctrl.signal.reason.source === 'user';
    const credits = !ctrl.signal.aborted && isCreditError(e)
      ? (e instanceof ApiCreditsError ? e : new ApiCreditsError(e, llmProvider(), llmProvider() === 'openrouter' ? env.openrouterBaseUrl : env.directBaseUrl)).credits
      : undefined;
    // No plan and no key is owner-fixable: a connect prompt, never an error and never retried.
    const needsAccess = !ctrl.signal.aborted && !credits && isModelAccessRequired(e);
    const msg = ctrl.signal.aborted ? interruptionMessage(ctrl.signal) : credits ? 'Out of API credits' : needsAccess ? MODEL_ACCESS_NOTICE : planAccountBlockedText(e) ?? (e instanceof TurnRetryEnd ? e.message : `Something went wrong: ${redactText(String(e?.message ?? e))}`);
    // B13.2 (overflow_recovery on): "New chat" and "Switch model" instead of a Retry that would overflow again.
    const overflowEnd = !ctrl.signal.aborted && e instanceof TurnRetryEnd && e.kind === 'overflow';
    // Internal failure metadata (MPR-03.1): only logged. The notice, its copy and retries stay as they are.
    const original = e instanceof TurnRetryEnd && e.original !== undefined ? e.original : e;
    const failure = failureCause(ctrl.signal.aborted ? ctrl.signal.reason ?? e : original, { streamedText: replyShown.has(ctx), toolDispatched: toolRows.length > 0 });
    // Persist only a bounded category, never provider error text or credentials.
    failureCode = typeof original?.message === 'string' && original.message.includes('CLI returned neither a reply nor an action') ? 'empty_cli_envelope'
      : typeof original?.message === 'string' && original.message.includes('CLI returned an invalid Swarm response') ? 'invalid_cli_envelope'
      : failure?.cause ?? 'unknown';
    noteRoutineFailure(jobId, failure); // S8: the routine run's cause, read once by onJobFinished
    noteRunFailure(userId, botId, jobId, failure?.cause); // S16 per_bot_binding on: a signed-out plan run can say B11.3 once fixed
    // Plan limit hold (MPR-03.3), off by default. With plan_limit_hold on the notice names the limit and its reset
    // (B5.1 to B5.3) and offers to continue then; a turn a limit wait started re-arms once instead (B5.6).
    const hold = !ctrl.signal.aborted && (failure?.cause === 'usage_limit' || failure?.cause === 'rate_limit') ? recordPlanLimit({ userId, provider: llmProvider(), error: original, botId, jobId, accountRef: runHoldRef(userId, llmProvider(), botId, jobId) }) : null;
    const planLimit = hold ? afterPlanLimit({ userId, botId, jobId, hold, trigger: trigger as Parameters<typeof afterPlanLimit>[0]['trigger'] }) : null;
    // G1 (P19, plan_limit_hold on): an API request rate limit with a long known reset names when to try again. No hold row.
    const rateLimitText = !ctrl.signal.aborted && !hold && !(e instanceof TurnRetryEnd) ? rateLimitNotice({ userId, botId, jobId, failure }) : null;
    // A stalled run did real work: keep its steps with the error so it is reviewed before a retry.
    const stalled = ctrl.signal.reason instanceof RunStalled ? { recovery: { jobId, activity: toolRows.flatMap(seq => { const step = getRow(botId, seq)?.body; return step?.type === 'tool-call' && step.audience !== 'internal' ? [{ label: step.label, status: step.status, summary: step.summary ? redactText(step.summary) : step.summary }] : []; }) } } : {};
    // A failed continuation belongs to Resume. Aborted stalls are already cancelled above:
    // their checkpoint cannot resume, so the ledger may still offer a safe Retry.
    const checkpointOwnsContinuation = resuming && !ctrl.signal.aborted;
    if (checkpointOwnsContinuation) db.prepare("UPDATE agent_jobs SET state='uncertain',finished_at=? WHERE id=? AND state='running'").run(now(), jobId);
    const retryState = !userStopped && !needsAccess && !overflowEnd && trigger.type === 'user' ? chatRetryState(userId, botId, jobId, true) : undefined;
    if (planLimit && getBotRow(botId)?.generation === bot.generation) {
      if ('event' in planLimit) appendRow(botId, 'event', { type: 'event', event: 'limit', text: planLimit.event, ...audience });
      else appendRow(botId, 'notice', { type: 'notice', text: planLimit.notice.text, tone: 'warn', terminal: true, limit: planLimit.notice.limit, ...audience });
    } else if (getBotRow(botId)?.generation === bot.generation) appendRow(botId, 'notice', { type: 'notice', text: chatRetryFailureText(rateLimitText ?? msg, retryState), tone: userStopped ? 'info' : needsAccess ? 'warn' : 'error', terminal: true, ...(credits ? { credits } : {}), ...stalled,
      // A resumed stall still owns the steps from before the restart, including safe/failed ones.
      ...(retryState?.recovery && (retryState.safe === false || ctrl.signal.reason instanceof RunStalled) ? { recovery: retryState.recovery } : {}),
      ...(needsAccess ? { code: NEEDS_MODEL_ACCESS } : overflowEnd ? { code: CONTEXT_OVERFLOW } : {}),
      ...(!checkpointOwnsContinuation && !userStopped && !needsAccess && !overflowEnd && retryState?.safe !== false && trigger.type === 'user' ? { retry: { text: trigger.text } } : {}), ...audience });
    if (resuming && !userStopped) {
      // Cancelled stalls retain their report/activity, with Resume disabled by their terminal state.
      postCheckpointReport(jobId, 'This continuation could not finish. Review the checkpoint before resuming.');
    }
    // S21 (backup_plan on, off by default): an opted-in Bot's own request runs on the account's other plan. Never an API.
    if (hold && getBotRow(botId)?.generation === bot.generation) backupAfterLimit({ userId, botId, jobId, hold, trigger, toolDispatched: toolRows.length > 0, replyShown: replyShown.has(ctx), enqueue: t => enqueue(botId, t) });
    if (ctrl.signal.aborted) console.warn('[agent] turn interrupted', { botId, jobId, source: ctrl.signal.reason instanceof TurnInterruption ? ctrl.signal.reason.source : 'unknown', ...failure });
    else console.error('[agent] turn failed', botId, failure ?? {});
    throw new Error('Task did not complete. Review its activity before retrying.');
  } finally {
    run.closed = true;
    latency('turn', turnStart, { botId });
    unwatchRun(botId, jobId);
    aborts.delete(botId);
    running.delete(botId);
    activeJobs.delete(botId);
    toolDepth.delete(jobId);
    waitDepth.delete(jobId);
    if (ctrl.signal.aborted && !parked) settleStoppedSteerCheckpoint(botId, jobId, trigger.type === 'resume' ? trigger.parentJobId : undefined);
    if (resuming && db.prepare("SELECT 1 FROM agent_jobs WHERE id=? AND state='uncertain'").get(jobId)) outcome = 'waiting';
    const stillPending = db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId);
    const decisionPending = db.prepare(`SELECT 1 FROM rows WHERE bot_id=? AND generation=? AND kind='card'
      AND json_extract(body,'$.jobId')=? AND json_extract(body,'$.status')='pending'
      AND json_extract(body,'$.card') IN ('question','approval','connect') LIMIT 1`).get(botId, bot.generation, jobId);
    if (outcome === 'completed' && (stillPending || decisionPending)) outcome = 'waiting';
    try {
      try {
        if (admitted && !parked) await workflowAfterTurn({ userId, botId, jobId, status: outcome, finalText });
      } catch (error) {
        outcome = 'failed';
        throw error;
      } finally {
        if (routineStarted && !parked) onJobFinished({ jobId, botId, status: outcome === 'interrupted' ? 'cancelled' : outcome === 'failed' ? 'unknown' : outcome });
      }
    } finally {
      if (!stillPending && !parked) {
        for (const seq of getBotRow(botId)?.generation === bot.generation ? toolRows : []) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'tool-call' && ['queued', 'running'].includes(row.body.status)) {
            if (ctrl.signal.aborted && row.body.status === 'running') finishTool(botId, row.body.callId, false);
            updateRow(botId, seq, { ...row.body, status: ctrl.signal.aborted && row.body.status === 'running' ? 'uncertain' : 'denied', summary: ctrl.signal.aborted ? 'Stopped' : 'Not executed', completedAt: now() });
          }
        }
        emitBot(botId);
        setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
      }
      if (!parked) completions.set(jobId,{status:outcome,finalText,...(failureCode?{failureCode}:{}),iterations,generation:bot.generation,model:modelFor(bot.model),provider:llmProvider(),messagesSnapshot:loadHistory(botId),temporary:!!bot.parent_bot_id,foregroundEpoch,sourceSnapshot:learningSourceSnapshot(botId,bot.generation),...modelSnapshots.get(ctx)});
      if (stillPending) emitBot(botId);
    }
  }
}

/** Run function calls in order. Returns true if the turn paused for approval. */
async function processCalls(ctx: ToolCtx, st: PendingState, options: { nested?: boolean; signal?: AbortSignal; onPause?: (state: PendingState) => void } = {}): Promise<boolean> {
  const { botId, userId } = ctx;
  let failure: string | undefined;
  // Steer safe point (MPR-13.3): after a recorded result, commit pending steers beside the batch.
  // Never in a nested batch, a stopped turn or a batch that ends the turn.
  let steerNote: string | undefined, steerSeen = st.outputs.length;
  const steerRows = new Map(st.calls.map(call => [call.call_id, call.rowSeq]));
  const steerSafePoint = () => {
    if (options.nested || st.outputs.length <= steerSeen) return;
    steerSeen = st.outputs.length;
    const item = st.outputs[st.outputs.length - 1];
    if (st.outputs.some((o: any) => o.__endTurn) || turnSignal(botId)?.aborted) return;
    steerNote = applySteers({ userId, botId, jobId: ctx.jobId, callId: item.call_id,
      checkpoint: instructions => {
        st.steerInputs = [...(st.steerInputs ?? []), ...instructions];
        st.steerCheckpoint = true;
        db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
      },
      step: () => getRow(botId, steerRows.get(item.call_id) ?? -1)?.body as ToolCallBody | undefined }) ?? steerNote;
  };
  const assertTurnCanContinue = () => {
    turnSignal(botId)?.throwIfAborted();
    options.signal?.throwIfAborted();
    if (ctx.jobId) {
      const authority = coordinationPreTurn({ userId, botId, jobId: ctx.jobId, trigger: currentTrigger(botId) });
      if (!authority.allowed) throw new Error(authority.reason ?? 'Coordination authority changed.');
      const budget = checkWorkflowBudget({ userId, botId, jobId: ctx.jobId });
      if (!budget.allowed) throw new Error(budget.reason ?? 'Workflow cannot continue.');
    }
  };
  const invalidateStaleContext=()=>{
    const loadedContext=modelSnapshots.get(ctx);
    if(loadedContext&&loadedContext.contextRevision!==contextRevision(userId,botId)){
      st.replan=true;
      for(const remaining of st.calls.splice(0)){
        const previous=getRow(botId,remaining.rowSeq);
        if(previous)updateRow(botId,remaining.rowSeq,{...(previous.body as ToolCallBody),status:'denied',summary:'Context changed; replan required'});
        st.outputs.push({type:'function_call_output',call_id:remaining.call_id,output:'Not executed: authorized knowledge or instructions changed. Inspect current context before choosing the next action.'});
      }
      return true;
    }
    return false;
  };
  while (st.calls.length) {
    steerSafePoint();
    pauseAtBoundary(ctx.jobId);
    assertTurnCanContinue();
    if(invalidateStaleContext())break;
    let c = st.calls[0];
    let args = safeParse(c.arguments) ?? {};
    const row = getRow(botId, c.rowSeq);
    let body = { ...(row?.body ?? {}), jobId: ctx.jobId } as ToolCallBody & { jobId?: string };
    // Resume wrappers already dispatched by an older server through their original
    // inner call identity. New wrappers resolve before policy and never enter this path.
    const legacyWrapper = c.name === 'tool_call' && st.approvedWrappers?.includes(c.call_id);
    try {
      if (c.name === 'tool_call' && !legacyWrapper) {
        // Approve the resolved action once, with its actual name and arguments.
        const resolved = await resolveToolCall(await ctx.availableTools!(), args);
        const wrapperApproval = st.approvalId ? db.prepare('SELECT call_id,tool,status,binding_hash FROM approvals WHERE id=? AND bot_id=?').get(st.approvalId, botId) as any : undefined;
        if (wrapperApproval?.call_id === c.call_id && wrapperApproval.tool === `${MAX_APPROVAL_PREFIX}tool_call`
          && ['allowed', 'always'].includes(wrapperApproval.status)
          && wrapperApproval.binding_hash === approvalBinding(userId, botId, c.call_id, 'tool_call', args)) {
          // A decision on an old generic card is not permission for the named action.
          st.approvalId = '';
        }
        c = { ...c, name: resolved.name, arguments: JSON.stringify(resolved.args), schemaHash: args.schema_hash };
        st.calls[0] = c;
        args = resolved.args;
        body = { ...body, name: c.name, args, label: activityFor(c.name, args).label };
      }
      if (ctx.availableTools) {
        const definition = (await ctx.availableTools()).find(t => t.type === 'function' && t.name === c.name);
        if (!definition) throw new Error('This tool is no longer available to this Bot.');
        if (c.schemaHash && c.schemaHash !== toolSchemaHash(definition)) throw new Error(SCHEMA_CHANGED);
        await validateToolArguments(definition, args);
      }
      turnSignal(botId)?.throwIfAborted();
      options.signal?.throwIfAborted();
      const workflowGate = workflowToolGate(ctx, c.name);
      if (!workflowGate.allowed) throw new Error(workflowGate.reason ?? 'This action is outside the current workflow.');
      if (c.name === 'deliver_artifact' || c.name === 'retry_delivery') {
        args = await prepareDeliveryAction(userId, botId, c.name, args);
        c = { ...c, arguments: JSON.stringify(args) };
        st.calls[0] = c;
        body = { ...body, name: c.name, args };
      }
    } catch (error: any) {
        // A stale schema is the model's own retry, not a decision by anyone: keep the step out of the
        // visible run log and out of every "denied" count (FIX-G). Other checks keep their wording.
        if (isSchemaRetry(error?.message)) updateRow(botId, c.rowSeq, { ...body, audience: 'internal', status: 'error', summary: 'The tool schema changed; describing it again', completedAt: now() } as ToolCallBody);
        else updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: String(error.message).slice(0, 200) });
        st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: `Tool not executed: ${error.message}` });
        st.approvalId = '';
        st.calls.shift(); continue;
    }

    // Enforce the interview boundary even if a model fabricates a tool call or an old
    // pending call is resumed. Configuring an agent must not launch operational work.
    if (!allowedDuringSetup(botId, c.name)) {
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Complete Bot setup first' });
      st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: 'This agent is still being configured. Continue the interview with ask_user and save_agent_setup. Native connection discovery, authorization and provider-verified read-only access checks are available; operational tools become available after the user activates the specification in Configuration.' });
      st.calls.shift();
      continue;
    }

    // A model may still search for evidence despite the direct-create prompt.
    // Resolve wrappers and validate first, then return current-message guidance
    // before policy can create a card. No lookup is executed or auto-approved.
    const createRedirect = redirectCreateLookup(ctx, c.name);
    if (createRedirect && !st.approvalId) {
      updateRow(botId, c.rowSeq, { ...body, status: 'done', summary: 'Use the current request to create this item' });
      st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: createRedirect });
      st.calls.shift();
      continue;
    }

    // Was this call just approved/denied?
    const ap = st.approvalId ? (db.prepare('SELECT * FROM approvals WHERE id=?').get(st.approvalId) as any) : null;
    apiRunDiagnostic({ event: 'tool', tool: c.name, admission: 'admitted' });
    // App actions: read the (cached) app catalog first so the title, card and account line use the
    // toolkit's display name and logo, never its slug.
    if (c.name === 'SWARM_APPS_EXECUTE' || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(c.name)) await warmToolkitNames();
    const pol = await executionPolicyFor(userId, c.name, args, botId);
    let accountLabel: string | undefined;
    let connectionRequired: ToolResult | undefined;
    if (c.name === 'SWARM_APPS_EXECUTE' && pol.decision !== 'block' && !(ap && ap.call_id === c.call_id)) {
      let refusal: string | undefined;
      if (ctx.roomId && !pol.readOnlyApps) {
        refusal = 'Group chat turns can only read from connected apps. Nothing was sent. Answer in the group instead, or ask the user to request this action in your own chat.';
      } else if (pol.decision === 'ask' || st.nativeRequireApproval) {
        // Never ask the user to approve an action on an account they have not connected.
        const account = await activeAppAccount(userId, args);
        if (account.ok) accountLabel = account.label;
        else {
          refusal = account.message;
          if (account.toolkit && !ctx.roomId) {
            const result = await requestAppConnection({ toolkit: account.toolkit, reason: account.message }, ctx);
            if (result.endTurn) connectionRequired = result;
          }
        }
      }
      if (refusal && !connectionRequired) {
        updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: refusal.slice(0, 200) });
        st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: refusal });
        st.calls.shift();
        continue;
      }
    }
    // A sibling can spend the shared budget or revoke authority while tool
    // discovery, validation or policy lookup is awaiting. Fence the actual
    // approval/dispatch boundary with the current durable state.
    pauseAtBoundary(ctx.jobId);
    assertTurnCanContinue();
    if(invalidateStaleContext())break;
    let decision = connectionRequired ? 'block' : pol.decision;
    if (st.nativeRequireApproval && decision === 'allow') decision = 'ask';
    if (legacyWrapper || st.approvedWrappers?.includes(c.call_id) && c.name === 'execute_code') decision = 'allow';
    // Resumed runs: a write identical to one that completed before the pause runs again only after the owner confirms.
    const repeat = ctx.jobId && decision !== 'block' && !(ap && ap.call_id === c.call_id) ? repeatedCheckpointWrite(ctx.jobId, c.name, args) : undefined;
    if (repeat) decision = 'ask';
    if (ap && ap.call_id === c.call_id) {
      if (ap.status === 'pending') return true;
      decision = ap.bot_id === botId && ['allowed', 'always'].includes(ap.status)
        && ap.binding_hash === approvalBinding(userId, botId, c.call_id, c.name, args)
        && decision !== 'block' ? 'allow' : 'block';
      st.approvalId = '';
    } else if (decision === 'ask' && ctx.roomId && !asksBeforeEveryAction(userId)) {
      // A group turn never asks for approval and never writes a card in the member's own chat (R2F-001).
      // The ask becomes a denial; it is never turned into an allow.
      const refusal = 'Group chat turns can\'t ask for approval. Nothing was done. Answer in the group, or ask the user to request this in your own chat.';
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not available in group chats' });
      st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: refusal });
      st.approvalId = '';
      st.calls.shift();
      continue;
    } else if (decision === 'ask') {
      const approvalId = newId('apr');
      const mcp = c.name.startsWith('mcp_') ? findMcpTool(userId, c.name, botId) : undefined;
      const card = appendRow(botId, 'card', {
        type: 'card', card: 'approval', computer: executionComputerFor(userId), approvalId, audience: 'user', jobId: ctx.jobId, title: repeat ? repeatCheckpointTitle(getBotRow(botId).name, pol.title.replace(/^MCP: /, ''), c.name, repeat.step) : `Allow ${getBotRow(botId).name} to ${pol.title.replace(/^MCP: /, '')}?`, ...(repeat ? { repeatOf: repeat.step } : {}),
        detail: describeArgs(args, accountLabel), accountLabel, tool: pol.key.startsWith(MAX_APPROVAL_PREFIX) ? pol.key.slice(MAX_APPROVAL_PREFIX.length).replace(/^SWARM_APPS_EXECUTE:/, '') : pol.key, toolkit: pol.toolkit, toolkitName: mcp?.server.config.name ?? appName(pol.toolkit), ...(toolkitHasLogo(pol.toolkit) ? { logo: 'catalog' } : {}), args, status: 'pending',
      });
      db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,binding_hash) VALUES (?,?,?,?,?,?,?,?)').run(approvalId, botId, card.seq, c.call_id, pol.key, 'pending', now(), approvalBinding(userId, botId, c.call_id, c.name, args));
      apiRunDiagnostic({ event: 'tool_result', tool: c.name, admission: 'pending_approval', approvalId });
      updateRow(botId, c.rowSeq, { ...body, status: 'awaiting-approval' });
      st.approvalId = approvalId;
      if (ctx.roomId) appendRow(ctx.roomId, 'notice', { type: 'notice', text: `${getBotRow(botId).name} is waiting for approval. Open this Bot's chat to allow or decline the action.`, tone: 'info' });
      if (options.onPause) options.onPause(st);
      else db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
      setLive(botId, { isRunning: false, activity: { kind: 'waiting_for_you', since: now() }, awaiting: { reason: asksBeforeEveryAction(userId) || Object.hasOwn(COMPUTER_POLICY_TITLES, pol.key) || isVaultApprovalKey(pol.key) ? pol.title : approvalKeyLabel(pol.key, { userId, toolkitName: mcp?.server.config.name }) ?? humanizeSlug(pol.key), since: now() } });
      hub.emit(userId, { type: 'tasks', botId });
      return true;
    }

    let res: ToolResult;
    let dispatched = false, thrown = false;
    if (connectionRequired) {
      res = connectionRequired;
      apiRunDiagnostic({ event: 'tool_result', tool: c.name, admission: 'connection_required' });
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: res.summary });
    } else if (decision === 'block') {
      apiRunDiagnostic({ event: 'tool_result', tool: c.name, admission: 'refused', errorClass: 'policy_denied' });
      res = { output: 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.', summary: 'Not allowed' };
      if (['session_search', 'recall', 'list_skills'].includes(c.name)) {
        const create = currentMessageCreate(ctx);
        if (create) res.output += ` ${currentCreateGuidance(create)} Use only details supplied in the current message; if the create depends on unavailable earlier details, ask the user to supply them.`;
      }
      updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not allowed' });
    } else {
      const act = activityFor(c.name, args);
      const detail = c.name === 'send_to_bot' ? String(args.bot_name ?? '') : act.kind === 'connecting_service' ? act.label : undefined;
      body = { ...body, label: act.label, status: 'running', startedAt: now() };
      updateRow(botId, c.rowSeq, body);
      setLive(botId, { isRunning: true, activity: { kind: c.name === 'send_to_bot' ? 'messaging_named' : act.kind, detail, since: now() }, awaiting: null });
      const toolStart = performance.now();
      // Native CLI model streams can be waiting on this tool. Keep their signal alive until the result is committed.
      const waiting = DRAIN_WAIT_TOOLS.has(c.name);
      if (ctx.jobId) {
        toolDepth.set(ctx.jobId, (toolDepth.get(ctx.jobId) ?? 0) + 1);
        if (waiting) waitDepth.set(ctx.jobId, (waitDepth.get(ctx.jobId) ?? 0) + 1);
      }
      try {
        if (ctx.jobId && checkpointVerificationPending(ctx.jobId) && c.name !== 'resolve_checkpoint' && !safeCheckpointTool(c.name, args) && !checkpointInspectionAllowed(ctx.jobId, c.name)) throw new Error('Verify the unknown external action with read-only tools and ask the owner to confirm its outcome before making changes.');
        if (!beginTool(botId, c.call_id, c.name, approvalBinding(userId, botId, c.call_id, c.name, args), ctx.jobId)
          && !(c.name === 'execute_code' && isProgramResumable(c.call_id, botId)) && !st.approvedWrappers?.includes(c.call_id)) throw new Error('This action has already been dispatched. Reconcile its outcome before requesting another action.');
        dispatched = true;
        if (ctx.jobId) checkpointToolStart(ctx.jobId, c.call_id, c.name, args);
        // A wait admitted as the drain began holds nothing worth finishing: stop it now.
        if (ctx.jobId && waiting && isDraining() && onlyWaiting(ctx.jobId)) jobControllers.get(ctx.jobId)?.abort(new ShutdownPause());
        const impl = toolMap.get(c.name);
        if (legacyWrapper) {
          const resolved = await resolveToolCall(await ctx.availableTools!(), args);
          const innerId = `${c.call_id}:resolved`;
          const existing = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call' AND json_extract(body,'$.callId')=? ORDER BY seq DESC LIMIT 1").get(botId, getBotRow(botId).generation, innerId) as { seq: number } | undefined;
          const innerRow = existing ?? appendRow(botId, 'tool-call', { type: 'tool-call', callId: innerId, name: resolved.name, args: resolved.args, label: activityFor(resolved.name, resolved.args).label, status: 'queued', ...turnAudience(ctx) });
          const inner: PendingState = { ...st, calls: [{ call_id: innerId, name: resolved.name, arguments: JSON.stringify(resolved.args), rowSeq: innerRow.seq }], outputs: [] };
          const paused = await processCalls(ctx, inner, { nested: true, signal: options.signal, onPause: pending => {
            st.approvalId = pending.approvalId;
            if (options.onPause) options.onPause(st);
            else db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
          } });
          if (paused) return true;
          st.approvalId = '';
          res = { output: inner.outputs[0]?.output, summary: (getRow(botId, innerRow.seq)?.body as ToolCallBody)?.summary };
        } else if (c.name === 'execute_code') {
          st.approvedWrappers ??= [];
          if (!st.approvedWrappers.includes(c.call_id)) st.approvedWrappers.push(c.call_id);
          const program = await runProgram({ userId, botId, jobId: ctx.jobId, callId: c.call_id, args,
            catalog: ctx.availableTools!, signal: turnSignal(botId), dispatch: async action => {
              const existing = db.prepare("SELECT seq FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call' AND json_extract(body,'$.callId')=? ORDER BY seq DESC LIMIT 1").get(botId, getBotRow(botId).generation, action.callId) as { seq: number } | undefined;
              const innerRow = existing ?? appendRow(botId, 'tool-call', { type: 'tool-call', callId: action.callId, name: action.name, args: action.args, label: activityFor(action.name, action.args).label, status: 'queued', ...turnAudience(ctx) });
              const inner: PendingState = { jobId: ctx.jobId, computerRevision: st.computerRevision, approvedWrappers: st.approvedWrappers, calls: [{ call_id: action.callId, name: action.name, arguments: JSON.stringify(action.args), rowSeq: innerRow.seq }], outputs: [], approvalId: action.approvalId ?? '', depth: st.depth };
              const paused = await processCalls(ctx, inner, { nested: true, signal: action.signal, onPause: pending => {
                st.approvalId = pending.approvalId;
                if (options.onPause) options.onPause(st);
                else db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
              } });
              const status = (getRow(botId, innerRow.seq)?.body as ToolCallBody)?.status;
              return { paused, approvalId: inner.approvalId, output: inner.outputs[0]?.output, isError: status === 'error' || status === 'denied' };
            } });
          if (program.status === 'waiting') {
            st.approvalId = program.approval_id ?? '';
            if (options.onPause) options.onPause(st);
            else db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
            updateRow(botId, c.rowSeq, { ...body, status: 'awaiting-approval', summary: 'Program paused for an action approval' });
            return true;
          }
          st.approvalId = '';
          res = { output: JSON.stringify(program), summary: program.status === 'completed' ? 'Data processed' : program.status, isError: program.status !== 'completed' };
        } else {
          // A stalled or stopped run must not wait on a tool that ignores the abort signal.
          const signal = turnSignal(botId);
          const run = () => impl ? impl.impl(args, { ...ctx, depth: st.depth, toolCallId: c.call_id })
            : c.name.startsWith('mcp_') ? runMcpTool(userId, botId, c.name, args)
            : runComposioTool({ ...ctx, readOnlyApps: ctx.readOnlyApps === true || pol.readOnlyApps }, c.name, args);
          res = signal ? await abortable(signal, run) : await run();
        }
        assertTurnCanContinue();
        const hint = res.isError && typeof res.output === 'string' ? computerFailureHint(c.name, `${res.summary ?? ''} ${res.output}`, computerKindFor(userId)) : null;
        if (hint) res.output += `\n${hint}`;
        const successful = res.isError !== true && res.summary !== 'failed';
        apiRunDiagnostic({ event: 'tool_result', tool: c.name, admission: successful ? 'returned' : 'refused', ...(successful ? {} : { errorClass: 'tool_or_runner_error' }) });

        updateRow(botId, c.rowSeq, { ...body, status: successful ? 'done' : 'error', summary: res.summary, savedFile: successful ? res.savedFile : undefined, completedAt: now() });
      } catch (e: any) {
        turnSignal(botId)?.throwIfAborted();
        // The computer could not take the action (it did not start, or the request was refused first): nothing ran,
        // a known failure. Any other throw may come after the action reached the computer, so its outcome is unknown.
        thrown = !(e instanceof ComputerNotReady);
        apiRunDiagnostic({ event: 'tool_result', tool: c.name, admission: 'refused', errorClass: 'tool_or_runner_error' });

        res = { output: `Tool error: ${e?.message ?? e}`, isError: true, summary: String(e?.message ?? e).slice(0, 200), replan: /^(?:browser_|computer_|open_browser$|wait_for_browser_access$)/.test(c.name) };
        // No computer: point the model at server-side fetch (a local PC), or retry (the hosted cloud computer starts on its own).
        const hint = computerFailureHint(c.name, String(e?.message ?? e), computerKindFor(userId));
        if (hint) res.output += `\n${hint}`;
        updateRow(botId, c.rowSeq, { ...body, status: 'error', summary: String(e?.message ?? e).slice(0, 200), completedAt: now() });
      } finally {
        if (ctx.jobId) {
          toolDepth.set(ctx.jobId, Math.max(0, (toolDepth.get(ctx.jobId) ?? 1) - 1));
          if (waiting) waitDepth.set(ctx.jobId, Math.max(0, (waitDepth.get(ctx.jobId) ?? 1) - 1));
        }
        latency('tool', toolStart, { botId, tool: c.name });
      }
    }
    // Central redaction: no decrypted vault value leaves a tool result for history, transcripts, SSE or the model.
    res = scrubToolResult(res, botId);
    db.transaction(() => {
      // A returned provider error can still hide a completed write (timeout, 5xx, lost response).
      const outcome = thrown || res.outcomeUnknown ? 'uncertain' : res.isError || res.summary === 'failed' ? 'failed' : 'completed';
      if (dispatched) finishTool(botId, c.call_id, outcome);
      checkpointToolResult(ctx, c.call_id, c.name, res, { nested: options.nested, outcome });
    })();
    if (thrown || res.isError || res.summary === 'failed') failedConfirmationTurns.add(ctx);
    else if (res.confirmation?.trim()) {
      const confirmations = actionConfirmations.get(ctx) ?? new Map<string, string>();
      confirmations.set(c.call_id, scrubVaultDeep(res.confirmation.trim()));
      actionConfirmations.set(ctx, confirmations);
    }
    // Live activity keeps the redacted output for the expandable result.
    recordToolResult(userId, botId, getBotRow(botId)?.generation ?? -1, c.rowSeq, res.output, res.isError === true ? undefined : res.savedFile);
    if (['SWARM_APPS_SEARCH', 'SWARM_APPS_EXECUTE'].includes(c.name) && (res.isError || res.summary === 'failed')) {
      failure = res.summary && res.summary !== 'failed' ? res.summary : 'The connected app operation failed. Check the connection in Settings, then retry. Review activity before repeating any external action.';
      res.endTurn = true;
    }
    const out: any = { type: 'function_call_output', call_id: c.call_id, output: res.output };
    st.outputs.push(res.endTurn ? { ...out, __endTurn: true } : out);
    st.calls.shift();
    pauseAtBoundary(ctx.jobId);
    // These calls were planned against the old page or before a request to wait. Never run
    // a stale click/submission after a login redirect, dialog, failed action or human handoff.
    if (res.replan || res.endTurn || turnSignal(botId)?.aborted) {
      if (res.replan) st.replan = true;
      const reason = res.endTurn || turnSignal(botId)?.aborted
        ? 'Skipped because this turn stopped or is waiting for the user. Continue only after their reply.'
        : 'Skipped because the preceding result requires a fresh plan. Inspect that result and current screen before choosing the next action.';
      for (const remaining of st.calls.splice(0)) {
        const pending = getRow(botId, remaining.rowSeq);
        if (pending) updateRow(botId, remaining.rowSeq, { ...(pending.body as ToolCallBody), status: 'denied', summary: 'Skipped remaining planned action' });
        st.outputs.push({ type: 'function_call_output', call_id: remaining.call_id, output: reason });
      }
    }
  }
  steerSafePoint();
  // Batch complete: persist outputs (strip internal markers).
  if (!options.nested) {
    const persist = () => {
      // Outputs committed per result are already in history. Check only this batch's call IDs.
      appendHistory(botId, toolBatchHistory(st).filter(item => item.type !== 'function_call_output' || !historyHasOutput(botId, item.call_id)));
      db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
    };
    if (st.steerCheckpoint) db.transaction(persist)();
    else persist();
  }
  if (failure) throw new AppToolFailure(failure);
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', ...(steerNote ? { detail: steerNote } : {}), since: now() }, awaiting: null });
  return false;
}

/** When a new message arrives while an approval is pending, close the batch with denials. */
async function finishPending(ctx: ToolCtx, st: PendingState, reason: string) {
  const { botId } = ctx;
  if (st.approvalId) {
    const ap = db.prepare('SELECT * FROM approvals WHERE id=?').get(st.approvalId) as any;
    if (ap && (ap.status === 'pending' || reason === 'computer-changed')) {
      db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?").run(now(), ap.id);
      const card = getRow(botId, ap.row_seq);
      if (card && card.body.type === 'card' && card.body.card === 'approval') updateRow(botId, ap.row_seq, { ...card.body, status: 'expired' });
    }
  }
  for (const c of st.calls) cancelProgram(c.call_id, botId);
  db.transaction(()=>{
    st.outputs.push(...settleStoppedCalls(botId, st.calls, reason === 'computer-changed'
      ? 'Skipped: the selected computer changed after these actions were planned. Do not retry unless the user sends a new request.'
      : reason === 'stopped' ? 'Skipped: the user stopped this work. Do not retry unless they ask.'
      : 'Skipped: the user sent a new message before approving this. Do not retry unless they ask.'));
    appendHistory(botId, toolBatchHistory(st));
    db.prepare("DELETE FROM pending_turns WHERE bot_id=? AND (? IS NULL OR json_extract(state,'$.jobId')=?)").run(botId,st.jobId??null,st.jobId??null);
    if(st.jobId)recordCoordinationJobOutcome({userId:ctx.userId,botId,jobId:st.jobId,status:'interrupted',finalText:''});
  })();
  if (st.jobId) {
    await workflowAfterTurn({ userId: ctx.userId, botId, jobId: st.jobId, status: 'interrupted' });
    onJobFinished({ jobId: st.jobId, botId, status: 'cancelled' });
    const origin=db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(st.jobId,botId) as {trigger:string}|undefined;
    if(origin) onCoordinationJobFinished({userId:ctx.userId,botId,jobId:st.jobId,status:'interrupted',finalText:'',trigger:JSON.parse(origin.trigger)});
  }
}

/** Publish native execution results to the normal transcript and live voice feed. */
function publishNativeResult(botId: string, state: PendingState) {
  const results = state.outputs.map((item: any) => ({ callId: item.call_id, output: item.output }));
  appendRow(botId, 'message', { type: 'message', role: 'assistant', text: `Connected app result (inspect the returned data for success or failure):\n${JSON.stringify(results).slice(0, 60000)}` });
}

/** Rows a group turn writes to the member's own transcript are always internal (R2F-001), not only via AsyncLocalStorage. */
function turnAudience(ctx: Pick<ToolCtx, 'roomId'>): { audience?: 'internal' } {
  return ctx.roomId ? { audience: 'internal' } : {};
}

// ---------- model call with streaming into a message row ----------

const imageWarnings = new WeakSet<ToolCtx>();
/** Explicit server-authored confirmations only, never arbitrary tool summaries or fetched text. */
const actionConfirmations = new WeakMap<ToolCtx, Map<string, string>>();
const failedConfirmationTurns = new WeakSet<ToolCtx>();
const confirmedActionReply = (ctx: ToolCtx) => failedConfirmationTurns.has(ctx) ? undefined
  : [...(actionConfirmations.get(ctx)?.values() ?? [])].join('\n') || undefined;
/** Turns whose reply text reached the user (a draft, a streamed row or a final message): never safe to retry. */
const replyShown = new WeakSet<ToolCtx>();
/** What the model call in flight for a turn has left behind (turn_retry). Set only around a call. */
const callFacts = new WeakMap<ToolCtx, AttemptFacts>();
/** Turns that recovered from a context overflow: their model calls send shrinkForRetry input (stored history unchanged). */
const overflowShrunk = new WeakSet<ToolCtx>();
const noteShown = (ctx: ToolCtx) => { replyShown.add(ctx); const facts = callFacts.get(ctx); if (facts) facts.streamedText = true; };
/** The joined output_text of a model output's messages. */
const replyText = (output: any[]): string => output.filter((item: any) => item.type === 'message').flatMap((item: any) => item.content ?? []).filter((part: any) => part.type === 'output_text').map((part: any) => part.text).join('\n');
/** History to send: as is, or shortened for a turn that recovered from a context overflow. */
const overflowInput = (ctx: ToolCtx, items: any[]) => overflowShrunk.has(ctx) ? shrinkForRetry(items) : items;
/** The provider facts classifyFailure needs to read a model failure. */
function retryProvider(): { provider: string; billing: 'plan' | 'api' } {
  const p = llmProvider();
  return { provider: p === 'claude-cli' ? 'claude' : p === 'codex-cli' ? 'codex' : p === 'openrouter' ? 'openrouter' : 'openai', billing: p.endsWith('-cli') ? 'plan' : 'api' };
}

/** The shared failure cause for logs. Pure, and it never throws into the failure path. No message text. */
function failureCause(error: unknown, facts: { streamedText: boolean; toolDispatched: boolean }): Partial<FailureClass> | undefined {
  try {
    const { provider, billing } = retryProvider();
    const { cause, retryable, ownerFixable, httpStatus, window, resetsAt, resetApprox } = classifyFailure(error, { ...facts, provider, billing });
    return { cause, retryable, ownerFixable, provider, ...(httpStatus ? { httpStatus } : {}), ...(window ? { window } : {}), ...(resetsAt ? { resetsAt, resetApprox } : {}) };
  } catch { return undefined; }
}
const planFallbackNotices = new WeakSet<ToolCtx>();
/** The display name of the model the current generation runs on, for the live status after native tool results. */
const runModelNames = new WeakMap<ToolCtx, string>();
async function callModel(ctx: ToolCtx, toolsPromise: Promise<any[]>, signal: AbortSignal, acceptReply: (output: any[]) => string | null, refreshes=0, setupRetries=0): Promise<{ output: any[]; gateNote?: string | null }> {
  const { botId, userId } = ctx;
  const bot = pinnedBot(getBotRow(botId), ctx.jobId); // S16 per_bot_binding on: model, effort and Fast pinned for the run
  const operational = !isConfiguring(botId);
  const gateBeforePublish = [...stopGateModes(userId).values()].includes('on');
  const prepareStart = performance.now();
  const preparedRevision=contextRevision(userId,botId);
  let model = modelFor(bot.model);
  const checkModelBudget = () => {
    signal.throwIfAborted();
    if (ctx.jobId) {
      const authority=coordinationPreTurn({userId,botId,jobId:ctx.jobId,trigger:currentTrigger(botId)});
      if(!authority.allowed) throw new Error(authority.reason??'Coordination authority changed.');
      const budget = checkWorkflowBudget({ userId, botId, jobId: ctx.jobId });
      if (!budget.allowed) throw new Error(budget.reason ?? 'Workflow budget exhausted.');
      ctx.remainingTokens = budget.remainingTokens;
    }
    return ctx.remainingTokens;
  };
  setLive(botId, { activity: { kind: 'thinking', detail: 'Preparing model context', since: now() } });
  // Runs inside the bot's serial queue, so compaction can't race a turn.
  const availableTools = ctx.availableTools?.() ?? toolsPromise;
  const [history, prompt, savedInfo, allTools] = await Promise.all([
    maybeCompact(botId, loadHistory(botId), { beforeModel: checkModelBudget, signal }).catch(error => { if (isCreditError(error)) throw error; return loadHistory(botId); }),
    availableTools.then(tools => systemPrompt(userId, botId, ctx.jobId, tools)),
    modelInfo(model, bot.model === model, signal),
    availableTools,
  ]);
  let info = savedInfo;
  // Only a complete fresh catalog can establish that a saved plan model is unavailable.
  const planCli = agentCli(userId, botId);
  if (planCli && !info && model !== `${planCli}/default` && model.startsWith(`${planCli}/`)) {
    const cli = planCli;
    const availability = await lookupPlanModel(userId, cli, model, signal);
    if (availability.info) info = availability.info;
    const fallback = availability.status === 'not-offered' ? await modelInfo(`${cli}/default`, true, signal).catch(() => undefined) : undefined;
    if (fallback) {
      if (!planFallbackNotices.has(ctx)) {
        planFallbackNotices.add(ctx);
        appendRow(botId, 'notice', { type: 'notice', text: `${model.slice(cli.length + 1)} is not on your ${cli === 'codex' ? 'Codex' : 'Claude Code'} plan. Using the plan default, ${fallback.name}. Choose a model in the model picker.`, tone: 'warn', ...turnAudience(ctx) });
      }
      model = `${cli}/default`; info = fallback;
    }
  }
  // Compaction can consume the remaining budget. Its usage is persisted before
  // returning, so check again before issuing the primary model request.
  checkModelBudget();
  if(preparedRevision!==contextRevision(userId,botId)){
    if(refreshes>=3)throw new Error('Knowledge changed repeatedly while preparing context. Retry with the latest version.');
    return callModel(ctx,toolsPromise,signal,acceptReply,refreshes+1,setupRetries);
  }
  modelSnapshots.set(ctx,{systemPrompt:prompt,contextWindow:info?.context,model,provider:llmProvider(),contextRevision:preparedRevision});
  const { tools, manifest } = assembleToolCatalog(allTools);
  apiRunDiagnostic({ event: 'tools', manifestCount: tools.length });
  // The model is only called when no approval is pending, so every orphaned call can be repaired.
  let input = [{ role: 'system', content: prompt + (ctx.workflowPrompt ? `\n\n${ctx.workflowPrompt}` : '') + (manifest ? `\n\n## Available tools\n${manifest}` : '') }, ...prepareInput(overflowInput(ctx, pruneImages(deduplicateBrowserSnapshots(repairHistory(operational ? operationalHistory(history) : history)))), model)];
  input = scrubVaultDeep(input);
  if (setupRetries) input.push({ role: 'system', content: 'The previous response repeated an obsolete setup refusal and was discarded. Answer the latest user request using the active configuration. Setup is already complete.' });

  const discloseImages = (omitted: number) => {
    if (omitted && !imageWarnings.has(ctx)) {
      imageWarnings.add(ctx);
      appendRow(botId, 'notice', { type: 'notice', text: 'Earlier images were omitted for this text-only model endpoint. Their text is preserved. Choose a model with image support to inspect those images.', tone: 'warn', ...turnAudience(ctx) });
    }
  };
  if (info?.vision === false) {
    const prepared = textOnlyInput(input);
    input = prepared.input; discloseImages(prepared.omitted);
  }

  const body: any = {
    model: withFast(model, !!bot.fast),
    input,
    tools,
    store: false,
    stream: true,
    ...(planCli ? { webSearch: nativeWebSearchForTurn(userId, botId, ctx.roomId) } : {}),
    ...(ctx.remainingTokens !== undefined ? { max_output_tokens: Math.max(1, ctx.remainingTokens) } : {}),
    ...providerFields({
      effort: bot.effort ?? 'medium',
      reasoning: info?.reasoning ?? true,
      efforts: info ? info.efforts : planCli && model !== `${planCli}/default` ? null : undefined,
      fast: !!bot.fast && !!(info as { fast?: boolean } | undefined)?.fast,
      cacheKey: `swarm:${botId}:${bot.generation}`,
      safetyId: sha256(userId).slice(0, 32),
    }),
  };
  latency('model_prepare', prepareStart, { botId, model });

  const modelStart = performance.now();
  runModelNames.set(ctx, info?.name ?? '');
  setLive(botId, { activity: { kind: 'thinking', detail: modelWaitDetail(agentCli(userId, botId), info?.name), since: now() } });
  let receivedText = false;
  let stream: any;
  try {
    stream = await llm().responses.create(body, { signal });
  } catch (e: any) {
    signal.throwIfAborted();
    if (e?.status === 404 && /image input/i.test(e?.message ?? '')) {
      const prepared = textOnlyInput(body.input);
      if (!prepared.omitted) throw new Error('The selected API model has no endpoint available for image input. Choose another image-capable model or connect your plan in Settings → Models & access. No fallback was used.');
      body.input = prepared.input;
      discloseImages(prepared.omitted);
      // Same selected model/provider. Never reroute a plan request to an API.
      stream = await llm().responses.create(body, { signal });
    } else if (e?.status === 400 && tools.some(t => t.name?.startsWith('mcp_'))) {
      console.warn('[agent] 400 with custom MCP tools, retrying without those schemas');
      appendRow(botId, 'notice', { type: 'notice', text: 'The model rejected the request with custom MCP tools. Retrying without those tools; native connected-app tools remain available.', tone: 'warn', ...turnAudience(ctx) });
      body.tools = tools.filter(t => !t.name?.startsWith('mcp_'));
      stream = await llm().responses.create(body, { signal });
    } else throw e;
  }

  let msgSeq: number | null = null;
  let text = '';
  let lastFlush = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let flushError: unknown;
  let final: any = null;
  // Live reply preview. An operational reply is validated as a whole before its row is written (an
  // obsolete setup refusal is discarded and retried), so its partial text streams to the client as
  // an ephemeral draft over SSE instead. The validated message row replaces the draft. Internal
  // (group) turns never preview. CLI runners send their own preview events (swarm.preview).
  // Stop gates validate the complete reply. A partial preview is publication too,
  // so only transport progress may reach clients until the reply is accepted.
  let draftOff = gateBeforePublish || !operational || (ctx.roomId ? 'internal' : executionAudience(botId)) === 'internal' || holdsRoutineDraft(userId, ctx.jobId);
  let draftText = '', draftSent = '', drafted = false, draftDone = '', draftCurrent = '';
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  const sendDraft = () => {
    clearTimeout(draftTimer);
    draftTimer = undefined;
    if (draftOff || signal.aborted || draftText === draftSent) return;
    draftSent = draftText;
    drafted = true;
    noteShown(ctx);
    hub.emit(userId, { type: 'draft', botId, text: draftText });
  };
  const draft = (value: string) => {
    if (draftOff || !value) return;
    if (isSetupRefusal(value)) { draftOff = true; clearDraft(); return; }
    draftText = value;
    // A reply that opens like the obsolete setup refusal waits until it clearly is something else.
    if (mayBeSetupRefusal(value)) return;
    noteProgress(botId);
    // The first words go out at once, then at most one update every 75 ms.
    if (!draftTimer) draftTimer = setTimeout(sendDraft, draftSent ? 75 : 0);
  };
  const clearDraft = () => {
    clearTimeout(draftTimer);
    draftTimer = undefined;
    if (drafted) hub.emit(userId, { type: 'draft', botId, text: '' });
    drafted = false; draftSent = ''; draftText = '';
  };
  const flush = (streaming: boolean) => {
    if (signal.aborted) return;
    clearTimeout(flushTimer);
    flushTimer = undefined;
    // Validate the entire active response before any row or SSE text is emitted.
    // Checking only a prefix misses refusals copied later in an otherwise normal reply.
    if (operational || gateBeforePublish || !isConfiguring(botId)) return;
    const b: RowBody = { type: 'message', role: 'assistant', text, streaming, ...turnAudience(ctx) };
    if (msgSeq === null) msgSeq = appendRow(botId, 'message', b).seq;
    else updateRow(botId, msgSeq, b);
    if (text) noteShown(ctx);
    lastFlush = Date.now();
  };

  const searches = nativeSearchLog(botId, turnAudience(ctx));
  const abortStream = () => { clearTimeout(flushTimer); stream.controller?.abort(); };
  signal.addEventListener('abort', abortStream, { once: true });
  if (signal.aborted) abortStream();
  try {
    for await (const ev of stream as AsyncIterable<any>) {
      signal.throwIfAborted();
      if (flushError) throw flushError;
      switch (ev.type) {
        case 'response.output_text.delta':
          if (!receivedText) { latency('model_first_text', modelStart, { botId, model }); receivedText = true; }
          text += ev.delta;
          if (ev.delta) { const facts = callFacts.get(ctx); if (facts) facts.streamedText = true; }
          if (operational && typeof ev.delta === 'string') { draftCurrent += ev.delta; draft(draftDone + draftCurrent); }
          if (msgSeq === null || Date.now() - lastFlush >= 75) flush(true);
          else if (!flushTimer) flushTimer = setTimeout(() => {
            try { flush(true); } catch (e) { flushError = e; stream.controller?.abort(); }
          }, 75 - (Date.now() - lastFlush));
          break;
        case 'response.output_item.added':
          if (ev.item?.type === 'web_search_call' || (ev.item?.type !== 'x_search_call' && /search/.test(String(ev.item?.type ?? '')))) setLive(botId, { activity: { kind: 'searching_web', since: now() } });
          if (ev.item?.type === 'x_search_call') setLive(botId, { activity: { kind: 'searching_web', detail: 'X', since: now() } });
          if (ev.item?.type === 'message') setLive(botId, { activity: { kind: 'working', since: now() } });
          if (ev.item?.type === 'function_call') { const facts = callFacts.get(ctx); if (facts) facts.toolCall = true; }
          break;
        case 'swarm.preview':
          // The CLI runner's reply text so far, parsed from the model's partial structured output.
          if (typeof ev.text === 'string') draft(ev.text);
          if (typeof ev.text === 'string' && ev.text) { const facts = callFacts.get(ctx); if (facts) facts.streamedText = true; }
          break;
        case 'swarm.search':
          if (body.webSearch === true) {
            searches.observe(ev.search);
            const facts = callFacts.get(ctx); if (facts) facts.toolCall = true;
            if (ev.search?.status === 'in_progress') setLive(botId, { activity: { kind: 'searching_web', since: now() } });
          }
          break;
        case 'swarm.status':
          // A runner that cannot stream text reports progress instead (for example Codex writing its reply).
          if (typeof ev.text === 'string' && ev.text && !getLive(botId).step) setLive(botId, { activity: { kind: 'thinking', detail: ev.text.slice(0, 120), since: now() } });
          break;
        case 'response.output_item.done':
          // Separate the preview of consecutive messages in one response, like their rows.
          if (ev.item?.type === 'message' && operational && draftCurrent) { draftDone += `${draftCurrent}\n\n`; draftCurrent = ''; }
          if (ev.item?.type === 'message' && msgSeq !== null) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
            // finalize this message; a later message in the same response gets its own row
            const citations = (ev.item.content ?? []).flatMap((c: any) => (c.annotations ?? []).filter((a: any) => a.url).map((a: any) => ({ url: a.url, title: a.title })));
            updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text, streaming: false, citations: citations.length ? citations : undefined, ...turnAudience(ctx) });
            if(!ctx.roomId&&executionAudience(botId)!=='internal')db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
            msgSeq = null;
            text = '';
          }
          break;
        case 'response.completed':
        case 'response.incomplete':
          final = ev.response;
          break;
        case 'response.failed':
        case 'error':
          throw new Error(ev.response?.error?.message ?? ev.message ?? 'model error');
      }
    }
  } finally {
    searches.close();
    signal.removeEventListener('abort', abortStream);
    clearTimeout(flushTimer);
    if (msgSeq !== null) flush(false);
    clearTimeout(draftTimer);
    draftTimer = undefined;
    // A failed or stopped generation leaves no message row: withdraw its preview.
    if (!final) clearDraft();
  }
  if (flushError) throw flushError;
  if (!final) throw new Error('model stream ended without a response');
  latency('model_complete', modelStart, { botId, model });
  if (final.usage?.input_tokens) noteUsage(botId, final.usage.input_tokens, history.length);
  await recordModelUsage({ userId, botId, kind: 'chat', model, response: final });
  clearPlanHold(userId, llmProvider(), { botId, jobId: ctx.jobId, accountRef: runHoldRef(userId, llmProvider(), botId, ctx.jobId) });
  signal.throwIfAborted();
  if (operational !== !isConfiguring(botId) || (!isConfiguring(botId) &&
      (isSetupRefusal(text) || (final.output ?? []).some((item: any) => isSetupRefusal(messageText(item)))))) {
    clearDraft();
    if (setupRetries >= 2) throw new Error('The model repeatedly returned an obsolete setup response. Please retry your request.');
    return callModel(ctx, toolsPromise, signal, acceptReply, refreshes, setupRetries + 1);
  }
  if (!(final.output ?? []).some((item: any) => item.type === 'function_call') && !replyText(final.output ?? []).trim()) {
    const confirmation = nativeActionConfirmation(userId);
    if (confirmation) final.output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: confirmation }] }];
  }
  const gateNote = acceptReply(final.output ?? []);
  if (gateNote) clearDraft();
  if (operational || gateBeforePublish) {
    // No message to replace the preview with (for example only tool calls): withdraw it.
    if (!(final.output ?? []).some((item: any) => item.type === 'message' && messageText(item))) clearDraft();
    const filteredText = gateNote ? messageText : routineReplyFilter({ userId, botId, jobId: ctx.jobId, output: final.output ?? [], text: messageText });
    for (const item of final.output ?? []) {
      if (item.type !== 'message' || !messageText(item) || !filteredText(item)) continue;
      const citations = (item.content ?? []).flatMap((part: any) => (part.annotations ?? []).filter((a: any) => a.url).map((a: any) => ({ url: a.url, title: a.title })));
      appendRow(botId, 'message', { type: 'message', role: 'assistant', text: filteredText(item), streaming: false, citations: citations.length ? citations : undefined, ...turnAudience(ctx), ...(gateNote ? { audience: 'internal' } : {}) });
      if (!gateNote) noteShown(ctx);
      if (!gateNote && !ctx.roomId && executionAudience(botId) !== 'internal') db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
    }
  }
  return { output: tagOutput(final.output ?? [], model), gateNote };
}

/** Loads the app catalog (cached by composio.ts) for display names, waiting at most 2 s; labels fall back to words. */
function warmToolkitNames(): Promise<void> {
  return Promise.race([
    catalog().then(() => undefined, () => undefined),
    new Promise<void>(resolve => { setTimeout(resolve, 2000).unref?.(); }),
  ]);
}

// ---------- misc ----------

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return undefined; }
}

const toolkitMatches = (toolkit: string, slug: string) => {
  const t = toolkit.toLowerCase(), lower = slug.toLowerCase();
  return lower.startsWith(`${t}_`) || lower.startsWith(`${t.replace(/[-_]/g, '')}_`);
};

/** The requested app account must be an ACTIVE, enabled connection of this user for the tool's app. */
export async function activeAppAccount(userId: string, args: any): Promise<{ ok: true; label: string } | { ok: false; message: string; toolkit?: string }> {
  const slug = typeof args?.tool_slug === 'string' ? args.tool_slug : '';
  const app = appName(slug.split('_')[0]) ?? 'app';
  // An enabled toolkit that needs no login has no account; the standalone adapter addresses it by a synthetic ID.
  // The tenant gateway cannot execute without an account, so tenants keep the account check.
  const noAuth = isTenant ? undefined : noAuthToolkitOf(args?.connectionId);
  if (noAuth && toolkitMatches(noAuth, slug) && enabledNoAuthToolkits(userId).has(noAuth)) return { ok: true, label: `${app} · No sign-in needed` };
  let accounts: Awaited<ReturnType<typeof connectionsDetail>>;
  try { accounts = visibleConnections(await connectionsDetail(userId, { details: true, signal: AbortSignal.timeout(15_000) })); }
  catch { return { ok: false, message: `The ${app} connection could not be confirmed because the app provider did not return its status. Open Connected apps to check the account, then ask again. Nothing was done.` }; }
  const usable = accounts.filter(a => a.status === 'ACTIVE' && !a.isDisabled);
  const account = usable.find(a => a.id === args?.connectionId && toolkitMatches(a.toolkit, slug));
  if (!account) {
    const matching = usable.some(a => toolkitMatches(a.toolkit, slug));
    return { ok: false, ...(matching ? {} : { toolkit: slug.split('_')[0].toLowerCase() }),
      message: matching ? `The ${app} account in this request is not connected. Use list_app_connections to select an active account.`
        : connectionRequiredMessage(app, accounts.some(a => toolkitMatches(a.toolkit, slug))) };
  }
  return { ok: true, label: `${account.accountLabel ?? fallbackAccountLabel(account.id)} · ${connectionStatusLabel(account.displayStatus ?? 'active')} · ${connectedDate(account.connectedAt)}` };
}

/** A group turn's plain final text belongs in the group, unless the Bot already posted or stayed silent. */
function postRoomReply(botId: string, roomId: string, finalText: string, toolRows: number[]) {
  const text = finalText.trim();
  if (!text) return;
  const handled = toolRows.some(seq => {
    const body = getRow(botId, seq)?.body;
    return body?.type === 'tool-call' && ['post_to_group', 'stay_silent'].includes(body.name) && body.status === 'done';
  });
  if (!handled) postToRoomById(roomId, botId, text);
}

function describeArgs(args: any, accountLabel?: string): string {
  if (!args || typeof args !== 'object') return '';
  if (typeof args.tool_slug === 'string' && args.arguments && typeof args.arguments === 'object') {
    // Show the app and a readable account label; provider account ids stay out of the card.
    const app = appName(args.tool_slug.split('_')[0]) ?? 'App';
    return `App: ${app}\nAccount: ${accountLabel ?? `Connected ${app} account`}\nAction: ${humanizeSlug(args.tool_slug)}`;
  }
  const inner = Array.isArray(args.tools) ? args.tools.map((t: any) => t.arguments ?? t.args ?? t) : [args];
  const flat = inner.map((a: any) => Object.entries(a ?? {}).filter(([, v]) => typeof v !== 'object' || v === null).slice(0, 6).map(([k, v]) => `${k}: ${String(v).slice(0, 160)}`).join('\n'));
  return flat.join('\n\n').slice(0, 1200);
}

/** Resolve an approval card from the UI. */
export function resolveApproval(userId: string, approvalId: string, decision: 'allow' | 'always' | 'deny') {
  return db.transaction(()=>{
  if(!['allow','always','deny'].includes(decision))throw new Error('Invalid approval decision.');
  const ap = db.prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(approvalId) as any;
  if (!ap || ap.user_id !== userId) throw new Error('not found');
  if (ap.status !== 'pending') return ap.status as ApprovalStatus;
  if ((ap.tool === 'update_profile:timezone' || String(ap.tool).startsWith('mac-risk:')) && decision === 'always') decision = 'allow';
  // Confirming a repeated write after an app update is a one-time decision, never a standing grant.
  const decided = getRow(ap.bot_id, ap.row_seq);
  if (decision === 'always' && decided?.body.type === 'card' && decided.body.card === 'approval' && decided.body.repeatOf !== undefined) decision = 'allow';
  const expired = textApprovalExpired(userId, approvalId, ap.created_at);
  // Vault fills are approved per use: "Always allow" never becomes a standing grant.
  if (isVaultApprovalKey(ap.tool)) {
    if (decision === 'always') decision = 'allow';
    if (!expired && decision === 'deny') {
      const itemId = String(ap.tool).slice(6, String(ap.tool).indexOf('@'));
      const item = db.prepare('SELECT label FROM vault_items WHERE id=? AND user_id=?').get(itemId, userId) as { label: string } | undefined;
      const origin = String(ap.tool).slice(String(ap.tool).indexOf('@') + 1);
      if (item) vaultAudit(userId, itemId, item.label, 'denied', origin === 'unknown' ? null : origin, ap.bot_id);
    }
  }
  let status: ApprovalStatus = expired ? 'expired'
    : decision === 'deny' ? 'denied' : decision === 'always' ? 'always' : 'allowed';
  const card = getRow(ap.bot_id, ap.row_seq);
  if (status === 'always') {
    // Scope a grant to the mode the user is choosing now, including cards opened before a mode switch.
    const step = db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='tool-call' AND json_extract(body,'$.callId')=? ORDER BY seq DESC LIMIT 1").get(ap.bot_id, ap.call_id) as { body: string } | undefined;
    const reviewAction = isReviewApproval(approvalId) && card?.body.type === 'card' && card.body.card === 'approval'
      ? { name: card.body.tool, args: card.body.args } : undefined;
    const action = step ? JSON.parse(step.body) as ToolCallBody : reviewAction;
    const key = action ? policyFor(userId, action.name, action.args ?? {}, ap.bot_id).key : ap.tool;
    if (key.startsWith('mac-risk:')) status = 'allowed';
    else db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(userId, key);
  }
  db.prepare('UPDATE approvals SET status=?, resolved_at=? WHERE id=?').run(status, now(), approvalId);
  if (card && card.body.type === 'card' && card.body.card === 'approval') updateRow(ap.bot_id, ap.row_seq, { ...card.body, status });
  const separateContinuation = isReviewApproval(approvalId) || resumeVoiceApproval(approvalId);
  // The decision is made: drop "Waiting for you" now instead of when the resumed turn starts.
  if (!separateContinuation) setLive(ap.bot_id, { awaiting: null, activity: null });
  emitBot(ap.bot_id);
  hub.emit(userId, { type: 'tasks', botId: ap.bot_id });
  if (!separateContinuation) enqueue(ap.bot_id, { type: 'resume' });
  return status;
  })();
}
