/**
 * S6 test runs (MPR-34.1, B14.1). A test run is a routine run of kind 'test' with its own fire key
 * (test:<id>); it never consumes a scheduled occurrence. Every outbound action in it becomes a draft:
 * the call is recorded in routine_test_drafts and nothing is dispatched, so zero outbound calls happen.
 *
 * Outbound means a write class (write, write_queryable, write_idempotent) from S13 agent/effects.ts: a
 * built-in uses its own tag (an untagged tool is a write), connected app actions use their slug verbs and
 * MCP tools are writes. Unknown means draft.
 *
 * The guard keys on the run's kind, not on the flag, so a test run that started never sends even if
 * routine_test_run is turned off midway. With the flag off no test run can start (routes.ts), so
 * behavior equals main.
 */
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { effectOf, isWriteClass, resolveEffect } from '../agent/effects.js';
import { redactValue } from '../activity/redact.js';
import { currentJobId } from '../usage-context.js';
import { assertTenant } from '../deployment.js';
import type { ToolCtx, ToolDef, ToolResult } from '../agent/tools.js';

db.exec(`CREATE TABLE IF NOT EXISTS routine_test_drafts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, run_id TEXT NOT NULL,
  job_id TEXT, call_id TEXT, tool TEXT NOT NULL, args TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS routine_test_draft_run ON routine_test_drafts(user_id, run_id);
CREATE UNIQUE INDEX IF NOT EXISTS routine_test_draft_call ON routine_test_drafts(run_id, call_id) WHERE call_id IS NOT NULL;`);

/** B14.1 exact copy, kept on the test run's history row and updated with every draft. */
export const testRunNote = (n: number) => `Test run: ${n} actions were saved as drafts, nothing was sent.`;

/** Would this call change saved or outside state? S13's effect class; unknown or untagged means yes. */
export function isOutbound(name: string, args: any, def?: { name?: string; effect?: unknown } | null): boolean {
  return isWriteClass(def ? resolveEffect(def) : effectOf(name, args));
}

/** The test run a job belongs to (directly or as a continuation), or null. One indexed lookup per hop. */
export function testRunFor(jobId: string | null | undefined): { runId: string; userId: string; botId: string } | null {
  for (let id = jobId ?? undefined, hops = 0; id && hops < 8; hops++) {
    const run = db.prepare(`SELECT e.id,e.user_id,e.bot_id,e.kind FROM routine_execution_jobs j JOIN routine_executions e ON e.id=j.run_id WHERE j.job_id=?`).get(id) as { id: string; user_id: string; bot_id: string; kind: string } | undefined;
    if (run) return run.kind === 'test' ? { runId: run.id, userId: run.user_id, botId: run.bot_id } : null;
    const job = db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(id) as { trigger: string } | undefined;
    try { id = job ? JSON.parse(job.trigger)?.parentJobId : undefined; } catch { id = undefined; }
  }
  return null;
}

const draftCount = (runId: string) => (db.prepare('SELECT COUNT(*) n FROM routine_test_drafts WHERE run_id=?').get(runId) as { n: number }).n;

/**
 * The dispatch guard. Returns the draft result for an outbound call in a test run (nothing is dispatched),
 * or null to dispatch normally.
 */
export function testRunDraft(ctx: Pick<ToolCtx, 'userId' | 'botId'> & { jobId?: string | null; toolCallId?: string }, name: string, args: any, def?: { name?: string; effect?: unknown } | null): ToolResult | null {
  const jobId = ctx.jobId ?? currentJobId() ?? null;
  if (!jobId) return null;
  const run = testRunFor(jobId);
  if (!run || run.userId !== ctx.userId || run.botId !== ctx.botId) return null;
  if (!isOutbound(name, args, def)) return null;
  assertTenant(run.userId);
  let saved = '';
  try { saved = JSON.stringify(redactValue(args ?? null)) ?? ''; } catch { saved = ''; }
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO routine_test_drafts(id,user_id,bot_id,run_id,job_id,call_id,tool,args,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(newId('draft'), run.userId, run.botId, run.runId, jobId, ctx.toolCallId ?? null, name, saved.slice(0, 20_000), now());
    db.prepare('UPDATE routine_executions SET history_note=? WHERE id=?').run(testRunNote(draftCount(run.runId)), run.runId);
  })();
  return {
    output: 'Test run: this action was saved as a draft and was not sent, posted, purchased or saved. Continue the routine as if it succeeded, and do not try another way to do it.',
    summary: 'Saved as a draft (test run)',
  };
}

/** Wraps a built-in tool so a test run turns its outbound calls into drafts. Other runs are unchanged. */
export function withTestRunDrafts(def: ToolDef): ToolDef {
  const impl = def.impl;
  return { ...def, impl: (args: any, ctx: ToolCtx) => {
    const draft = testRunDraft(ctx, def.name, args, def);
    return draft ? Promise.resolve(draft) : impl(args, ctx);
  } };
}

/** Drafts saved by one test run (newest last). */
export function listTestRunDrafts(userId: string, runId: string) {
  assertTenant(userId);
  return db.prepare('SELECT id,tool,args,created_at AS createdAt FROM routine_test_drafts WHERE user_id=? AND run_id=? ORDER BY created_at,id').all(userId, runId) as { id: string; tool: string; args: string; createdAt: number }[];
}
