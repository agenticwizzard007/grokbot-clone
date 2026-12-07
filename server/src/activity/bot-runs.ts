import '../deliverables/schema.js';
import { db } from '../db.js';
import { safeText, parse } from '../flow/facts.js';
import './events.js';
import type { ActivityEvent } from './types.js';
import type { BotRunsPage } from './bot-runs-types.js';

// routine_executions.job_id is UNIQUE and routine_execution_jobs.job_id is its primary key, so both
// "is this job a routine run" probes are already indexed. These cover paging and the error lookup.
const INDEXES = `CREATE INDEX IF NOT EXISTS agent_jobs_bot_history ON agent_jobs(user_id,bot_id,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS activity_events_bot_cursor ON activity_events(user_id,bot_id,id DESC);
 CREATE INDEX IF NOT EXISTS routine_executions_bot_history ON routine_executions(user_id,bot_id,created_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS routine_execution_jobs_run ON routine_execution_jobs(run_id);`;

const UNCERTAIN = 'The run ended without a confirmed result.';
/** Events recorded for one run are written while it runs, so the lookup reads a short time range only. */
const ERROR_SCAN = 2000;
const routineJob = `EXISTS (SELECT 1 FROM routine_executions r WHERE r.job_id=j.id AND r.user_id=j.user_id AND r.bot_id=j.bot_id)
 OR EXISTS (SELECT 1 FROM routine_execution_jobs x JOIN routine_executions r ON r.id=x.run_id WHERE x.job_id=j.id AND r.user_id=j.user_id AND r.bot_id=j.bot_id)`;
const prepare = () => ({
  routineCount: db.prepare('SELECT count(*) total,coalesce(sum(created_at>=@since),0) week FROM routine_executions WHERE user_id=@user AND bot_id=@bot'),
  jobCount: db.prepare('SELECT count(*) total,coalesce(sum(created_at>=@since),0) week FROM agent_jobs WHERE user_id=@user AND bot_id=@bot'),
  // Jobs that belong to one of this bot's routine runs are shown once, as the routine run.
  linkedCount: db.prepare(`SELECT count(*) total,coalesce(sum(j.created_at>=@since),0) week FROM agent_jobs j WHERE j.id IN (
    SELECT job_id FROM routine_executions WHERE user_id=@user AND bot_id=@bot AND job_id IS NOT NULL
    UNION SELECT x.job_id FROM routine_execution_jobs x JOIN routine_executions r ON r.id=x.run_id WHERE r.user_id=@user AND r.bot_id=@bot) AND j.user_id=@user AND j.bot_id=@bot`),
  routinePage: db.prepare(`SELECT 'routine:'||id id,'routine' source,kind trigger,routine_name name,status,error,created_at,started_at,finished_at FROM routine_executions
    WHERE user_id=@user AND bot_id=@bot AND created_at<=@at AND (created_at<@at OR 'routine:'||id<@id) ORDER BY created_at DESC,id DESC LIMIT @limit`),
  // Routine-owned jobs are skipped with indexed probes while walking the newest jobs.
  jobPage: db.prepare(`SELECT 'job:'||j.id id,j.id job,'job' source,coalesce(json_extract(j.trigger,'$.type'),'unknown') trigger,'' name,j.state status,NULL error,j.created_at,j.started_at,j.finished_at
    FROM agent_jobs j WHERE j.user_id=@user AND j.bot_id=@bot AND j.created_at<=@at AND (j.created_at<@at OR 'job:'||j.id<@id) AND NOT (${routineJob})
    ORDER BY j.created_at DESC,j.id DESC LIMIT @limit`),
  jobError: db.prepare(`SELECT json_extract(data,'$.summary') summary FROM (SELECT id,data FROM activity_events WHERE bot_id=@bot AND user_id=@user AND created_at>=@from ORDER BY created_at LIMIT ${ERROR_SCAN})
    WHERE json_valid(data) AND json_extract(data,'$.runId')=@job AND json_extract(data,'$.status') IN ('error','uncertain','interrupted') ORDER BY id DESC LIMIT 1`),
  events: db.prepare('SELECT data,user_id FROM activity_events WHERE user_id=? AND bot_id=? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?'),
});
// Routine tables are created by the routine module at startup, so preparation waits for the first request.
let statements: ReturnType<typeof prepare> | undefined;
const ready = () => { if (!statements) { db.exec(INDEXES); statements = prepare(); } return statements; };

export function decodeRunCursor(value?: string): { at:number; id:string } | null {
  if(!value) return null;
  const cursor = parse<{at:number;id:string} | null>(Buffer.from(value,'base64url').toString('utf8'),null);
  if(!cursor || !Number.isSafeInteger(cursor.at) || cursor.at<0 || typeof cursor.id!=='string' || cursor.id.length>200) throw new Error('Invalid run cursor.');
  return cursor;
}
const newest = (a: { created_at: number; id: string }, b: { created_at: number; id: string }) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Ownership is enforced at the route. Every query also carries the tenant and bot key.
 * Each source is paged on its own index and merged, so a page reads at most limit+1 rows per source. */
export function botRuns(userId:string,botId:string,limit=30,cursor?:string,eventBefore?:number,time=Date.now()):BotRunsPage {
  const statements=ready(), before=decodeRunCursor(cursor),args={user:userId,bot:botId},since=time-7*86400000;
  const r=statements.routineCount.get({...args,since}) as {total:number;week:number}, j=statements.jobCount.get({...args,since}) as {total:number;week:number};
  const linked=statements.linkedCount.get({...args,since}) as {total:number;week:number};
  // Without a cursor every row qualifies: created_at<=MAX and the id comparison is never reached.
  const page={...args,at:before?.at??Number.MAX_SAFE_INTEGER,id:before?.id??'',limit:limit+1};
  const records=[...statements.routinePage.all(page) as any[],...statements.jobPage.all(page) as any[]].sort(newest).slice(0,limit+1);
  const runs=records.slice(0,limit),last=runs.at(-1);
  // Error text is looked up only for uncertain jobs on this page.
  for(const run of runs) if(run.source==='job'&&run.status==='uncertain')
    run.error=(statements.jobError.get({...args,from:run.created_at,job:run.job}) as {summary?:string}|undefined)?.summary||UNCERTAIN;
  const events=(statements.events.all(userId,botId,eventBefore??null,eventBefore??null,limit+1) as {data:string}[]).map(r=>JSON.parse(r.data) as ActivityEvent);
  return {runs:runs.map(r=>({id:r.id,source:r.source,trigger:safeText(r.trigger,60),name:safeText(r.name,120),status:r.status,error:r.error?safeText(r.error,160):null,
    createdAt:r.created_at,startedAt:r.started_at,finishedAt:r.finished_at,durationMs:r.started_at!=null&&r.finished_at!=null?Math.max(0,r.finished_at-r.started_at):null})),
    total:r.total+j.total-linked.total,runsThisWeek:r.week+j.week-linked.week,next:records.length>limit&&last?Buffer.from(JSON.stringify({at:last.created_at,id:last.id})).toString('base64url'):null,
    events:events.slice(0,limit).map(e=>({...e,app:safeText(e.app,80),action:safeText(e.action,160),args:safeText(e.args,160),argsDetail:e.argsDetail?safeText(e.argsDetail,4000):null,stepText:safeText(e.stepText,240),summary:e.summary?safeText(e.summary,240):null,result:e.result?safeText(e.result,8000):null})),nextEvent:events.length>limit?events[limit-1].id:null};
}
