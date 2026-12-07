import { Cron } from 'croner';
import { approvalKeyLabel } from '../agent/approval-labels.js';
import { agentCli } from '../cli/catalog.js';
import { apiModelFor, planModelName } from '../agent/binding.js';
import { flagMode } from '../lib/flags.js';
import { scheduleSlotsBetween } from '../lib/schedule-time.js';
import { LEARNING_DEFAULTS } from '../knowledge/settings.js';
import { liveState, parse, runtime, safeText } from './facts.js';
import { one, rows, hasTable } from './storage.js';
import { botToolUses, readBotUsage, referencedToolkits } from './usage.js';
import { hashValue } from './hash.js';
import { scheduleLabel, type FlowInputs } from './build.js';
import type { FlowLaneId, FlowNode } from './model-types.js';

/** Same calculators and DST flag as routine discovery, without arming timers or calling providers. */
export function nextFire(userId: string, schedule: string, timezone: string, time: number): number | null {
  if (schedule.startsWith('event:')) return null;
  const next = new Cron(schedule, {timezone,paused:true}).nextRun(new Date(time))?.getTime() ?? null;
  if (next === null || flagMode('dst_unified',userId) !== 'on') return next;
  return scheduleSlotsBetween(schedule,timezone,time,next + 2 * 86400000)?.first ?? null;
}

/** Caller has checked ownership. The transaction in getFlow provides a consistent local snapshot. */
export function readBotDefinition(userId: string, bot: any, time = Date.now()): FlowInputs {
  const botId = bot.id as string, base = `#bot/${encodeURIComponent(botId)}`;
  const brief = parse<Record<string,unknown>>(one('bot_setups','SELECT brief FROM bot_setups WHERE bot_id=?',botId)?.brief,{});
  const skillRows = rows('skills','SELECT * FROM skills WHERE bot_id=? ORDER BY id',botId).filter(s=>!s.deleted_at);
  const routineRows = rows('routines','SELECT * FROM routines WHERE bot_id=? ORDER BY created_at,id',botId);
  const calls = botToolUses(botId);
  const usage = readBotUsage(userId,botId,[JSON.stringify({purpose:brief.purpose,responsibilities:brief.responsibilities,shared_resources:brief.shared_resources,workflows:brief.workflows}),...skillRows.map(s=>s.body),...routineRows.map(r=>`${r.prompt}\n${r.schedule}\n${parse<{toolSlug?:string}[]>(r.checks,[]).map(c=>c.toolSlug??'').join(' ')}`)].join('\n'),calls);
  const laneNodes: Partial<Record<FlowLaneId,FlowNode[]>> = {};
  const node = (lane:FlowLaneId,kind:FlowNode['kind'],id:string,label:string,detail:string,hash:string,extra:Partial<FlowNode>={}) => {
    const n:FlowNode={id:`${lane}:${kind}:${id}`,kind,label:safeText(label,60),detail:safeText(detail),state:'ok',target:{hash},...extra};
    (laneNodes[lane] ??= []).push(n); return n;
  };
  const routines:FlowInputs['routines'] = routineRows.map(r=>{
    const run=one('routine_executions','SELECT * FROM routine_executions WHERE user_id=? AND bot_id=? AND routine_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId,r.id);
    const occurrence=one('routine_occurrences','SELECT * FROM routine_occurrences WHERE user_id=? AND routine_id=? ORDER BY scheduled_at DESC LIMIT 1',userId,r.id);
    const receipt=one('routine_event_receipts','SELECT max(received_at) at FROM routine_event_receipts WHERE routine_id=?',r.id);
    const event=!!r.trigger_id||r.schedule.startsWith('event:');
    const facts = [{label:'Schedule',value:safeText(r.schedule)},{label:'Timezone',value:r.timezone}];
    let nextRun=null, scheduleError:string|null=null;
    try { if(r.enabled&&!event) nextRun=nextFire(userId,r.schedule,r.timezone||'UTC',time); } catch { scheduleError='Schedule could not be calculated. Check the schedule and timezone.'; }
    if(r.enabled&&!event) {
      const pending=flagMode('routine_occurrences',userId)==='on'?one('routine_occurrences',"SELECT min(scheduled_at) at FROM routine_occurrences WHERE user_id=? AND routine_id=? AND definition_rev=? AND status='pending'",userId,r.id,r.revision??1)?.at:null;
      const followup=flagMode('routine_followups',userId)==='on'&&flagMode('routine_occurrences',userId)==='on'?one('routine_followups',"SELECT min(due_at) at FROM routine_followups WHERE user_id=? AND routine_id=? AND definition_rev=? AND status IN ('waiting','queued')",userId,r.id,r.revision??1)?.at:null;
      for(const at of [pending,followup]) if(typeof at==='number'&&(nextRun===null||at<nextRun))nextRun=at;
    }
    const observation=occurrence && (!run || occurrence.scheduled_at > run.created_at) && ['missed','skipped'].includes(occurrence.status)
      ? {status:occurrence.status,created_at:occurrence.scheduled_at,error:occurrence.reason} : run;
    return {id:r.id,name:r.name,schedule:r.schedule,enabled:!!r.enabled,createdAt:r.created_at,event,timezone:r.timezone,activationError:r.activation_error??null,activationPending:r.activation_target!=null,
      ...runtime(observation),lastRun:run?.started_at??run?.created_at??r.last_run_at??null,nextRun,lastEvent:receipt?.at??null,facts,
      ...(scheduleError?{state:'attention' as const,lastError:scheduleError}:{}),
      ...(r.activation_error?{state:'error' as const,lastError:safeText(r.activation_error,160)}:r.activation_target!=null?{state:'attention' as const}:{} )};
  });
  for (const r of routineRows) {
    const routine=routines.find(x=>x.id===r.id)!;
    const configuredChecks=parse<{source:string;toolSlug?:string}[]>(r.checks,[]);
    const check=one('routine_check_state','SELECT * FROM routine_check_state WHERE user_id=? AND routine_id=?',userId,r.id);
    const ingest=one('routine_check_ticks',"SELECT max(checked_at) at FROM routine_check_ticks WHERE user_id=? AND bot_id=? AND routine_id=? AND outcome!='failed'",userId,botId,r.id);
    const sources=referencedToolkits(`${r.prompt}\n${r.schedule}`,usage.apps);
    if (/\b(?:web pages?|websites?|https?:\/\/)/i.test(r.prompt)) sources.push('Web pages');
    for(const c of configuredChecks) {
      if(c.toolSlug) sources.push(...referencedToolkits(c.toolSlug));
      else sources.push(c.source==='page'?'Web pages':c.source==='feed'?'RSS feeds':'Routine run history');
    }
    for(const source of new Set(sources)) node('sources','source',`${r.id}:${source}`,usage.apps.find(a=>a.id===source)?.name??source,
      `${r.name}: ${scheduleLabel(r.schedule)}`,`${base}/settings/routines`,{state:check?.last_error?'error':!r.enabled?'paused':'ok',
        lastIngest:ingest?.at??routine.lastEvent??null,nextRun:check?.next_check_at??null,lastError:check?.last_error?safeText(check.last_error,160):null,
        facts:[{label:'Evidence',value:configuredChecks.length?'Configured source check':'Configured source. A run alone does not prove ingestion.'}]});
    if(configuredChecks.length) node('triggers','watch',r.id,`Watch: ${r.name}`,`${configuredChecks.length} sources checked before running`,`${base}/settings/routines`,{
      state:check?.last_error?'error':!r.enabled?'paused':'ok',lastRun:check?.last_checked_at??null,nextRun:r.enabled?check?.next_check_at??routine.nextRun:null,lastError:check?.last_error?safeText(check.last_error,160):null});
  }
  const readCalls=calls.filter(c=>['done','completed'].includes(c.status)&&/_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY)(_|$)/.test(c.slug??c.name));
  for(const app of usage.apps) {
    const read=readCalls.find(c=>(c.slug??c.name).startsWith(`${app.id.toUpperCase()}_`));
    if(read)node('sources','source',`read:${app.id}`,`${app.name} data`,'Recorded read action',`${base}/details/activity`,{lastIngest:read.at});
  }
  const webRead=calls.find(c=>['web_fetch','fetch_url','read_url'].includes(c.name)&&['done','completed'].includes(c.status));
  if(webRead)node('sources','source','web-read','Web pages','Recorded page read',`${base}/details/activity`,{lastIngest:webRead.at});

  const uploads=rows('rows',`SELECT created_at,body FROM rows WHERE bot_id=? AND kind='message' AND json_valid(body) AND json_extract(body,'$.role')='user' AND json_type(body,'$.attachments')='array'`,botId);
  const uploadCount=uploads.reduce((n,r)=>n+parse<{attachments?:unknown[]}>(r.body,{}).attachments!.length,0);
  if(uploadCount) node('sources','files','uploads','Uploaded files',`${uploadCount} attachments received`,`${base}/details/files`,{lastIngest:Math.max(...uploads.map(r=>r.created_at))});
  const memories=rows('memories',"SELECT * FROM memories WHERE bot_id=?",botId).filter(m=>!m.status||m.status==='active');
  const grants=rows('knowledge_grants',`SELECT g.*,b.name peer FROM knowledge_grants g JOIN bots b ON b.id=CASE WHEN g.bot_id=? THEN g.source_bot_id ELSE g.bot_id END AND b.user_id=g.user_id WHERE g.user_id=? AND (g.bot_id=? OR g.source_bot_id=?) ORDER BY g.kind,g.source_id,g.bot_id`,botId,userId,botId,botId);
  const receipts=one('knowledge_use_receipts','SELECT count(*) n,max(created_at) at FROM knowledge_use_receipts WHERE user_id=? AND bot_id=?',userId,botId);
  if(memories.length) node('memory','knowledge','memories','Active memories',`${memories.length} memories`,`${base}/settings/memories`,{lastWrite:one('knowledge_memory_events','SELECT max(created_at) at FROM knowledge_memory_events WHERE bot_id=?',botId)?.at??Math.max(...memories.map(m=>m.created_at)),facts:[{label:'Last memory write',value:new Date(one('knowledge_memory_events','SELECT max(created_at) at FROM knowledge_memory_events WHERE bot_id=?',botId)?.at??Math.max(...memories.map(m=>m.created_at))).toISOString()}]});
  for(const [i,g] of grants.entries()) {
    const incoming=g.bot_id===botId;
    const use=one('knowledge_use_receipts','SELECT max(created_at) at FROM knowledge_use_receipts WHERE user_id=? AND bot_id=? AND kind=? AND source_id=?',userId,botId,g.kind,g.source_id);
    node('memory','knowledge',`grant:${i}`,`${incoming?'From':'Shared with'} ${g.peer}`,`${g.kind} grant ${incoming?'received':'sent'}`,`${base}/settings/memories`,{lastUsed:use?.at??null});
    if(incoming) node('sources','knowledge',`grant:${i}`,`Knowledge from ${g.peer}`,`${g.kind} grant`,`${base}/settings/memories`,{lastIngest:use?.at??null});
  }
  if(receipts?.n) node('memory','knowledge','receipts','Knowledge used',`${receipts.n} use receipt${receipts.n===1?'':'s'}`,`${base}/settings/memories`,{lastUsed:receipts.at});
  const coordination=rows('coordination_requests','SELECT * FROM coordination_requests WHERE user_id=? AND (from_bot_id=? OR to_bot_id=?) ORDER BY created_at DESC',userId,botId,botId);
  for(const direction of ['sent','received']) {
    const matches=coordination.filter(c=>direction==='sent'?c.from_bot_id===botId:c.to_bot_id===botId);
    if(matches.length) node('memory','coordination',direction,`Coordination ${direction}`,`${matches.filter(c=>c.kind==='request').length} requests, ${matches.filter(c=>c.kind==='result').length} reports`,`${base}/details/activity`,runtime({...matches[0],error:matches[0].status==='failed'?matches[0].reason:null}));
  }
  const reports=one('coordination_reports',`SELECT count(*) n,max(c.covered_at) at FROM coordination_reports c JOIN agent_jobs j ON j.id=c.report_job_id AND j.user_id=c.user_id WHERE c.user_id=? AND j.bot_id=?`,userId,botId);
  if(reports?.n) node('memory','coordination','reports','Coordination reports',`${reports.n} sources reported`,`${base}/details/activity`,{lastRun:reports.at});
  // Proactivity belongs to the primary bot, not every bot on the account. Historical slots are job/report scoped.
  const primary=one('bots',"SELECT id FROM bots WHERE user_id=? AND is_primary=1 AND coalesce(hidden,0)=0 AND parent_bot_id IS NULL AND coalesce(kind,'agent')!='room'",userId)?.id;
  const proactivity=primary===botId?one('proactivity','SELECT * FROM proactivity WHERE user_id=?',userId):undefined;
  if(proactivity) {
    const slots=hasTable('proactive_due_slots')?one('proactive_due_slots',`SELECT p.*,j.state job_state,s.last_error report_error FROM proactive_due_slots p LEFT JOIN agent_jobs j ON j.id=p.job_id AND j.user_id=p.user_id LEFT JOIN coordination_synopses s ON s.id=p.report_id AND s.user_id=p.user_id WHERE p.user_id=? AND (j.bot_id=? OR s.bot_id=?) ORDER BY p.created_at DESC LIMIT 1`,userId,botId,botId):undefined;
    const times=parse<string[]>(proactivity.times,[]); let next:number|null=null;
    for(const t of times) { const [h,m]=t.split(':'); try { const n=nextFire(userId,`${m} ${h} * * *`,proactivity.timezone,time); if(n!==null&&(next===null||n<next))next=n; } catch {} }
    node('triggers','watch','checkins','Proactive check-ins',`${times.join(', ')} · ${proactivity.timezone}`, `${base}/settings/routines`,
      {state:!proactivity.enabled?'paused':slots?.report_error?'error':liveState(slots?.job_state),lastRun:slots?.admitted_at??null,nextRun:proactivity.enabled?next:null,lastError:slots?.report_error?safeText(slots.report_error,160):null,target:{hash:`${base}/reports`,focus:'synopses'},facts:[{label:'Quiet hours',value:safeText(proactivity.quiet_hours??'[]')}]});
    node('sources','source','checkins','Agent activity and reports','Sources configured for proactive check-ins',`${base}/reports`);
  }
  if(usage.builtin.length) node('inputs','builtin','tools','Built-in tools',usage.builtin.map(b=>b.name).join(', '),`${base}/details/activity`,{
    lastUsed:Math.max(...usage.builtin.map(b=>b.lastUsed)),lastError:usage.builtin.find(b=>b.error)?.error??null,state:usage.builtin.find(b=>b.state==='error')?.state??usage.builtin.find(b=>b.state==='running')?.state??'ok',
    facts:usage.builtin.map(b=>({label:b.name,value:new Date(b.lastUsed).toISOString()}))});
  const latest=one('agent_jobs','SELECT * FROM agent_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId);
  const prefs=one('account_preferences','SELECT * FROM account_preferences WHERE user_id=?',userId);
  const policies=rows('policies','SELECT tool,mode FROM policies WHERE user_id=?',userId).filter(p=>p.tool.endsWith(`:bot:${botId}`)||calls.some(c=>c.name===p.tool||c.slug===p.tool||p.tool.endsWith(`:${c.name}`)||c.slug&&p.tool.endsWith(`:${c.name}:${c.slug}`)));
  const approvals=one('approvals',"SELECT count(*) n,max(created_at) at FROM approvals WHERE bot_id=? AND status='pending'",botId);
  const plan=agentCli(userId,botId), model=plan?planModelName(userId,plan,bot.model):apiModelFor(userId,bot.model);
  node('steps','step','plan','Plan',`Model: ${model}. Effort: ${bot.effort}.`,`${base}/settings/general`,{...runtime(latest),facts:[{label:'Model setting',value:bot.model??'Account default'},{label:'Access',value:plan?`${plan} plan`:'API'}]});
  node('steps','step','act','Act',`Approval policy: ${prefs?.api_approval_level==='every_action'?'every action':'standard'} (account setting).`, '#settings/permissions',{
    state:approvals?.n?'attention':liveState(latest?.state),facts:[{label:'Step approvals pending',value:String(approvals?.n??0)},{label:'Ask before computer actions',value:prefs?.ask_before_computer?'Yes':'No'},...policies.map(p=>({label:safeText(approvalKeyLabel(p.tool,{userId})??p.tool.replace(/:bot:.*$/,'').replaceAll('_',' ')),value:p.mode}))]});
  node('steps','step','check','Check',`Turn-stop gates: ${flagMode('stop_gates',userId)} (account setting).`, '#settings/permissions',{
    facts:['follow_up','unbacked_claim','announced_action','open_checklist'].map(k=>({label:k.replaceAll('_',' '),value:flagMode(`stop_gates_${k}`,userId)}))});
  const accountLearning=one('knowledge_learning_settings',"SELECT settings FROM knowledge_learning_settings WHERE user_id=? AND bot_id=''",userId);
  const botLearning=one('knowledge_learning_settings','SELECT settings FROM knowledge_learning_settings WHERE user_id=? AND bot_id=?',userId,botId);
  const learning={...LEARNING_DEFAULTS,...parse(accountLearning?.settings,{}),...parse(botLearning?.settings,{})};
  const review=one('knowledge_learning_reviews','SELECT * FROM knowledge_learning_reviews WHERE user_id=? AND bot_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId);
  const proposals=rows('knowledge_skill_proposals','SELECT status,count(*) n FROM knowledge_skill_proposals WHERE bot_id=? GROUP BY status',botId);
  const promotion=one('knowledge_skill_promotions','SELECT p.created_at,s.name FROM knowledge_skill_promotions p JOIN skills s ON s.id=p.skill_id AND s.bot_id=p.bot_id WHERE p.bot_id=? ORDER BY p.created_at DESC LIMIT 1',botId);
  const learningState=one('knowledge_learning_state','SELECT * FROM knowledge_learning_state WHERE user_id=? AND bot_id=?',userId,botId);
  node('steps','learning','learn','Learn',`${learning.enabled?'Enabled':'Paused'}. ${learning.automaticReview?'Automatic':'Manual'} reviews.`,`${base}/settings/learning`,{
    ...runtime(review),state:!learning.enabled?'paused':runtime(review).state??(proposals.some(p=>p.status==='pending')?'attention':'ok'),facts:[
      {label:'Last review',value:review?.finished_at?new Date(review.finished_at).toISOString():'No completed review'},
      {label:'Review memory / skills',value:`${learning.memoryReview?'On':'Off'} / ${learning.skillReview?'On':'Off'}`},
      {label:'Review cadence',value:`Every ${learning.memoryTurnInterval} memory turns and ${learning.skillIterationInterval} skill iterations`},
      {label:'Last curator run',value:learningState?.curator_last_at?new Date(learningState.curator_last_at).toISOString():'Not recorded'},
      {label:'Memory turns / skill iterations',value:`${learningState?.memory_turns??0} / ${learningState?.skill_iterations??0}`},
      {label:'Skill proposals',value:proposals.length?proposals.map(p=>`${p.n} ${p.status}`).join(', '):'0'},
      {label:'Last promoted skill',value:promotion?`${safeText(promotion.name)} · ${new Date(promotion.created_at).toISOString()}`:'None'},
      {label:'Skill approval required',value:learning.skillApproval?'Yes':'No'},
    ]});
  const skills=skillRows.map(s=>({id:s.id,name:s.name,body:s.body,lastUsed:s.last_used_at??null,state:liveState(s.lifecycle),
    revisions:one('knowledge_skill_revisions','SELECT count(*) n FROM knowledge_skill_revisions WHERE bot_id=? AND skill_id=?',botId,s.id)?.n||s.revision||1}));
  const lastMessage=one('rows',`SELECT max(created_at) at FROM rows WHERE bot_id=? AND kind='message' AND json_valid(body) AND json_extract(body,'$.role')='user' AND coalesce(json_extract(body,'$.from.kind'),'human') IN ('human','user','voice','imessage','sms','whatsapp') AND coalesce(json_extract(body,'$.audience'),'user')!='internal'`,botId);
  const linked=one('messaging_prefs','SELECT active_bot_id FROM messaging_prefs WHERE user_id=?',userId)?.active_bot_id===botId
    ? rows('messaging_links',"SELECT channel,status FROM messaging_links WHERE user_id=?",userId):[];
  const message={lastRun:lastMessage?.at??null,detail:linked.length?linked.map(l=>`${l.channel}: ${l.status}`).join(', '):'Chat',lastEvent:lastMessage?.at??null};
  const artifacts=rows('output_artifacts','SELECT * FROM output_artifacts WHERE user_id=? AND bot_id=? ORDER BY created_at DESC,id DESC',userId,botId);
  const outputs=rows('run_outputs',"SELECT id,title,manifest,created_at FROM run_outputs WHERE user_id=? AND bot_id=? AND status='final' ORDER BY created_at DESC,id DESC",userId,botId);
  const artifactIds=new Set(artifacts.map(a=>a.id));
  for(const a of artifacts) node('outputs',/\.(pdf|md|html|csv)$/i.test(a.filename)?'report':'files',a.id,a.filename,'Saved artifact',`${base}/details/files/reports`,{lastRun:a.created_at});
  for(const o of outputs) for(const [i,part] of parse<{kind:string;filename?:string;artifactId?:string}[]>(o.manifest,[]).entries()) if(part.kind==='file'&&part.filename&&!artifactIds.has(part.artifactId)) {
    node('outputs','files',`${o.id}:${i}`,part.filename,'Run output',`${base}/details/files`,{lastRun:o.created_at}); artifactIds.add(part.artifactId??`${o.id}:${i}`);
  }
  for(const o of outputs) if(parse<{kind:string}[]>(o.manifest,[]).some(p=>p.kind==='text'||p.kind==='data')) node('outputs','report',o.id,o.title,'Saved run report',`#output/${encodeURIComponent(o.id)}`,{lastRun:o.created_at});
  const tasks=rows('tasks','SELECT state,count(*) n,max(updated_at) at FROM tasks WHERE bot_id=? GROUP BY state',botId);
  for(const t of tasks) node('outputs','task',t.state,`Tasks: ${t.state.replaceAll('_',' ')}`,`${t.n} task${t.n===1?'':'s'}`,`${base}/details/tasks`,{lastRun:t.at,state:t.state==='working'?'running':t.state==='needs_input'?'attention':'ok'});
  const deliveries=rows('artifact_deliveries',`SELECT d.id,d.channel,json_extract(d.target_json,'$.phone') phone,d.status,d.error,d.created_at,d.updated_at FROM artifact_deliveries d JOIN output_artifacts a ON a.id=d.artifact_id AND a.user_id=d.user_id WHERE d.user_id=? AND a.bot_id=? ORDER BY d.created_at DESC,d.id DESC`,userId,botId);
  for(const d of deliveries) node('outputs','delivery',d.id,`Delivery: ${d.channel}`,d.status,`${base}/details/files/reports`,{...runtime(d),facts:[{label:'Destination',value:d.channel==='library'?'Artifact library':typeof d.phone==='string'&&d.phone.replace(/\D/g,'').length>=4?`Phone ending in ${d.phone.replace(/\D/g,'').slice(-4)}`:'Saved chat destination'}]});
  const sent=rows('messaging_messages',"SELECT channel,count(*) n,max(created_at) at FROM messaging_messages WHERE user_id=? AND bot_id=? AND status='sent' GROUP BY channel",userId,botId);
  for(const s of sent.filter(s=>linked.some(l=>l.channel===s.channel))) node('outputs','message_out',s.channel,`${s.channel} messages`,`${s.n} sent`, '#settings/messaging',{lastRun:s.at});
  const chat=one('rows',`SELECT count(*) n,max(created_at) at FROM rows WHERE bot_id=? AND kind='message' AND json_valid(body) AND json_extract(body,'$.role')='assistant' AND coalesce(json_extract(body,'$.streaming'),0)=0 AND coalesce(json_extract(body,'$.audience'),'user')!='internal'`,botId);
  if(chat?.n) node('outputs','message_out','chat','Chat messages',`${chat.n} sent`,base,{lastRun:chat.at});
  const handoffs=rows('handoffs','SELECT * FROM handoffs WHERE user_id=? AND (from_bot_id=? OR to_bot_id=?) ORDER BY created_at DESC,id DESC',userId,botId,botId);
  const links:FlowInputs['links']=rows('handoff_links',`SELECT l.*,b.name,b.hidden,b.kind FROM handoff_links l JOIN bots b ON b.id=CASE WHEN l.from_bot_id=? THEN l.to_bot_id ELSE l.from_bot_id END AND b.user_id=l.user_id WHERE l.user_id=? AND (l.from_bot_id=? OR l.to_bot_id=?)`,botId,userId,botId,botId).filter(l=>!l.hidden&&l.kind!=='room').map(l=>{
    const recent=handoffs.filter(h=>h.from_bot_id===l.from_bot_id&&h.to_bot_id===l.to_bot_id);
    return {id:l.id,fromBotId:l.from_bot_id,toBotId:l.to_bot_id,name:l.name,mode:l.mode,trigger:l.trigger,template:l.template,autoApproveLoops:!!l.auto_approve_loops,
      ...runtime(recent[0]?{...recent[0],error:recent[0].status==='failed'?recent[0].reason:null}:undefined),detail:`${recent.filter(h=>h.created_at>=time-30*86400000).length} handoffs in 30 days`};
  });
  if(handoffs.length) node('handoffs','inbound_handoff','recent','Recent handoffs',`${handoffs.filter(h=>h.created_at>=time-30*86400000).length} in 30 days`,`${base}/details/activity`,runtime({...handoffs[0],error:handoffs[0].status==='failed'?handoffs[0].reason:null}));
  const loops=rows('loops',"SELECT * FROM loops WHERE user_id=? AND status IN ('draft','awaiting_approval','running','paused')",userId).filter(l=>parse<{steps?:{botId:string}[]}>(l.spec,{}).steps?.some(s=>s.botId===botId)).map(l=>({id:l.id,name:l.name,...runtime(l)}));
  return {bot:{id:botId,name:bot.name,avatar:`${bot.avatar_shape}:${bot.avatar_color}`,instructions:bot.instructions},skills,routines,...usage,suggestions:[],knowledge:memories.length,
    outputs:{files:artifactIds.size,reports:artifacts.filter(a=>/\.(pdf|md|html|csv)$/i.test(a.filename)).length,tasks:tasks.reduce((n,t)=>n+t.n,0),channels:sent.map(s=>s.channel),purpose:typeof brief.purpose==='string'?brief.purpose:''},
    definitionHash:hashValue({brief,instructions:bot.instructions,model:bot.model??null,effort:bot.effort,routines:routineRows.map(r=>({id:r.id,prompt:r.prompt,schedule:r.schedule,timezone:r.timezone,enabled:r.enabled,checks:r.checks??null}))}),
    links,loops,inbound:handoffs.some(h=>h.to_bot_id===botId),message,runtime:laneNodes};
}
