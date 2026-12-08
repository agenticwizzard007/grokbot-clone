import { db } from '../db.js';
import { isOn } from '../lib/flags.js';
import { redactText } from '../activity/redact.js';
import { findMcpTool } from '../mcp/store.js';
import { effectOf, isWriteClass } from './effects.js';
import { computerFamily } from './tools.js';
import { hasResumableCheckpoint } from './checkpoints.js';
import type { NoticeBody, ToolCallBody } from '../types.js';

const REVIEW = 'This request did not finish. An action may already have completed. Its result must be checked before repeating the request. Review the activity and check the affected app. Nothing was automatically retried.';
type Job = { id: string; trigger: string; state: string; started_at: number | null; finished_at: number | null };
type Dispatch = { call_id: string; tool: string; state: string };

/** Preserve the failure reason without claiming that earlier dispatched actions changed nothing. */
export function chatRetryFailureText(message: string, state: ReturnType<typeof chatRetryState>) {
  if (state?.safe !== false) return message;
  const reason = message.replace(/Nothing was changed by this step\.\s*|Try again in a minute\.\s*/g, '').trim();
  return `${reason} ${state.text}`;
}

/** The notice is an offer, not authority to repeat work. Recheck the original job's durable ledger on every Retry. */
export function chatRetryState(userId: string, botId: string, jobId?: string, failingJob = false) {
  if (!isOn('chat_restart_recovery', userId)) return undefined;
  // Older/provider-only notices have no job ledger. Preserve their original Retry offer.
  if (!jobId) return { safe: true, text: REVIEW, recovery: undefined };
  const read = (id: string) => db.prepare('SELECT id,trigger,state,started_at,finished_at FROM agent_jobs WHERE id=? AND bot_id=? AND user_id=?').get(id, botId, userId) as Job | undefined;
  const original = jobId ? read(jobId) : undefined;
  if (!original) return { safe: false, text: REVIEW, recovery: undefined };
  let root: Job = original;
  const visited = new Set<string>();
  while (!visited.has(root.id)) {
    visited.add(root.id);
    const parentId: unknown = JSON.parse(root.trigger).parentJobId;
    const parent: Job | undefined = typeof parentId === 'string' ? read(parentId) : undefined;
    if (!parent) break;
    root = parent;
  }
  const family = db.prepare(`WITH RECURSIVE family(id) AS (
    SELECT id FROM agent_jobs WHERE id=? AND bot_id=? AND user_id=?
    UNION SELECT j.id FROM agent_jobs j JOIN family f ON json_extract(j.trigger,'$.parentJobId')=f.id WHERE j.bot_id=? AND j.user_id=?
  ) SELECT id,trigger,state,started_at,finished_at FROM agent_jobs WHERE id IN (SELECT id FROM family)`)
    .all(root.id, botId, userId, botId, userId) as Job[];
  const ids = JSON.stringify(family.map(j => j.id));
  const rows = (db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='tool-call' AND json_extract(body,'$.jobId') IN (SELECT value FROM json_each(?)) ORDER BY seq")
    .all(botId, ids) as { body: string }[]).map(row => JSON.parse(row.body) as ToolCallBody);
  const dispatches = db.prepare(`SELECT call_id,tool,state FROM tool_dispatches d WHERE bot_id=? AND (
    job_id IN (SELECT value FROM json_each(?)) OR call_id IN (SELECT value FROM json_each(?))
    OR (job_id IS NULL AND EXISTS (SELECT 1 FROM agent_jobs j WHERE j.id IN (SELECT value FROM json_each(?))
      AND d.created_at>=j.started_at AND (j.finished_at IS NULL OR d.created_at<=j.finished_at))))`)
    .all(botId, ids, JSON.stringify(rows.map(row => row.callId)), ids) as Dispatch[];
  const active = family.some(j => ['queued', 'running'].includes(j.state) && !(failingJob && j.id === jobId));
  const resumable = family.some(j => j.state === 'uncertain' && hasResumableCheckpoint(j.id));
  const risky = new Set(dispatches.filter(dispatch => {
    if (!['completed', 'uncertain', 'dispatching'].includes(dispatch.state)) return false;
    const row = rows.find(row => row.callId === dispatch.call_id);
    let mcpToolName: string | undefined;
    try {
      if (dispatch.tool.startsWith('mcp_')) mcpToolName = findMcpTool(userId, dispatch.tool, botId)?.tool.name;
    } catch { return true; } // Unavailable metadata cannot establish that an external action was a read.
    const effect = effectOf(dispatch.tool, row?.args, { mcpToolName });
    // Approval permission is not evidence of safety. Reuse effect tags, and keep computer
    // actions (including navigation, which can follow a mutating link) conservative.
    return isWriteClass(effect) || computerFamily(dispatch.tool) !== null;
  }));
  const activity: NonNullable<NoticeBody['recovery']>['activity'] = dispatches.map(dispatch => {
    const row = rows.find(row => row.callId === dispatch.call_id);
    if (!risky.has(dispatch)) return { label: row?.label ?? dispatch.tool,
      status: dispatch.state === 'failed' ? 'error' : dispatch.state === 'completed' ? 'done' : row?.status ?? 'interrupted',
      summary: row?.summary ? redactText(row.summary) : undefined };
    return { label: row?.label ?? dispatch.tool, status: dispatch.state === 'completed' ? 'done' : 'uncertain',
      summary: dispatch.state === 'completed' ? 'Completed in the original request. Do not repeat it.' : 'The external result is unknown. Check it before taking another action.' };
  });
  for (const row of rows) if (!dispatches.some(dispatch => dispatch.call_id === row.callId)) {
    activity.push({ label: row.label, status: row.status, summary: row.summary ? redactText(row.summary) : undefined });
  }
  return { safe: !active && !resumable && risky.size === 0, text: active ? 'This request already has a continuation. Wait for it to finish before retrying.'
    : resumable ? 'This request can continue from its checkpoint. Use Resume to continue it.' : REVIEW,
    recovery: { jobId: jobId!, activity } };
}
