import '../deliverables/schema.js';
import { db } from '../db.js';
import { safeText, parse } from '../flow/facts.js';
import './events.js';
import type { ActivityEvent } from './types.js';

import type { BotRunsPage } from './bot-runs-types.js';
db.exec('CREATE INDEX IF NOT EXISTS agent_jobs_bot_history ON agent_jobs(user_id,bot_id,created_at DESC,id DESC); CREATE INDEX IF NOT EXISTS activity_events_bot_cursor ON activity_events(user_id,bot_id,id DESC);');

const union = `WITH runs AS (
 SELECT 'routine:'||r.id id,'routine' source,r.kind trigger,r.routine_name name,r.status,r.error,r.created_at,r.started_at,r.finished_at
 FROM routine_executions r WHERE r.user_id=@user AND r.bot_id=@bot
 UNION ALL
 SELECT 'job:'||j.id,'job',coalesce(json_extract(j.trigger,'$.type'),'unknown'),'',j.state,
  CASE WHEN j.state='uncertain' THEN coalesce((SELECT json_extract(e.data,'$.summary') FROM activity_events e WHERE e.user_id=j.user_id AND e.bot_id=j.bot_id AND json_extract(e.data,'$.runId')=j.id AND json_extract(e.data,'$.status') IN ('error','uncertain','interrupted') ORDER BY e.id DESC LIMIT 1),'The run ended without a confirmed result.') ELSE NULL END,j.created_at,j.started_at,j.finished_at
 FROM agent_jobs j WHERE j.user_id=@user AND j.bot_id=@bot
 AND NOT EXISTS (SELECT 1 FROM routine_executions r WHERE r.user_id=j.user_id AND r.bot_id=j.bot_id AND r.job_id=j.id)
 AND NOT EXISTS (SELECT 1 FROM routine_execution_jobs x JOIN routine_executions r ON r.id=x.run_id WHERE x.job_id=j.id AND r.user_id=j.user_id AND r.bot_id=j.bot_id)
)`;
export function decodeRunCursor(value?: string): { at:number; id:string } | null {
  if(!value) return null;
  const cursor = parse<{at:number;id:string} | null>(Buffer.from(value,'base64url').toString('utf8'),null);
  if(!cursor || !Number.isSafeInteger(cursor.at) || cursor.at<0 || typeof cursor.id!=='string' || cursor.id.length>200) throw new Error('Invalid run cursor.');
  return cursor;
}
/** Ownership is enforced at the route. Both sides of the union also carry the tenant and bot key. */
export function botRuns(userId:string,botId:string,limit=30,cursor?:string,eventBefore?:number,time=Date.now()):BotRunsPage {
  const before=decodeRunCursor(cursor),args={user:userId,bot:botId};
  const counts=db.prepare(`${union} SELECT count(*) total,sum(created_at>=@since) week FROM runs`).get({...args,since:time-7*86400000}) as {total:number;week:number};
  const records=db.prepare(`${union} SELECT * FROM runs WHERE (@at IS NULL OR created_at<@at OR (created_at=@at AND id<@id)) ORDER BY created_at DESC,id DESC LIMIT @limit`)
    .all({...args,at:before?.at??null,id:before?.id??'',limit:limit+1}) as any[];
  const page=records.slice(0,limit),last=page.at(-1);
  const events=(db.prepare('SELECT data FROM activity_events WHERE user_id=? AND bot_id=? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?').all(userId,botId,eventBefore??null,eventBefore??null,limit+1) as {data:string}[]).map(r=>JSON.parse(r.data) as ActivityEvent);
  return {runs:page.map(r=>({id:r.id,source:r.source,trigger:safeText(r.trigger,60),name:safeText(r.name,120),status:r.status,error:r.error?safeText(r.error,160):null,
    createdAt:r.created_at,startedAt:r.started_at,finishedAt:r.finished_at,durationMs:r.started_at!=null&&r.finished_at!=null?Math.max(0,r.finished_at-r.started_at):null})),
    total:counts.total,runsThisWeek:counts.week??0,next:records.length>limit&&last?Buffer.from(JSON.stringify({at:last.created_at,id:last.id})).toString('base64url'):null,
    events:events.slice(0,limit).map(e=>({...e,app:safeText(e.app,80),action:safeText(e.action,160),args:safeText(e.args,160),argsDetail:e.argsDetail?safeText(e.argsDetail,4000):null,stepText:safeText(e.stepText,240),summary:e.summary?safeText(e.summary,240):null,result:e.result?safeText(e.result,8000):null})),nextEvent:events.length>limit?events[limit-1].id:null};
}
