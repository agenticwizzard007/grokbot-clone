import { Cron } from 'croner';
import { approvalKeyLabel } from '../agent/approval-labels.js';
import { agentCli } from '../cli/catalog.js';
import { apiModelFor, planModelName } from '../agent/binding.js';
import { flagMode } from '../lib/flags.js';
import { scheduleSlotsBetween } from '../lib/schedule-time.js';
import { LEARNING_DEFAULTS } from '../knowledge/settings.js';
import { liveState, parse, runtime, safeText } from './facts.js';
import { one, rows } from './storage.js';
import { botToolUses, connectedToolkits, definitionToolkits, readBotUsage, toolkitOfSlug, type DefinitionSources } from './usage.js';
import { hashValue } from './hash.js';
import { LANE_CAP, scheduleLabel, timezoneOf, type FlowInputs } from './build.js';
import type { FlowLaneId, FlowNode } from './model-types.js';

/** Same calculators and DST flag as routine discovery, without arming timers or calling providers. */
export function nextFire(userId: string, schedule: string, timezone: string, time: number): number | null {
  if (schedule.startsWith('event:')) return null;
  const next = new Cron(schedule, {timezone,paused:true}).nextRun(new Date(time))?.getTime() ?? null;
  if (next === null || flagMode('dst_unified',userId) !== 'on') return next;
  return scheduleSlotsBetween(schedule,timezone,time,next + 2 * 86400000)?.first ?? null;
}

/** Recent transcript window for message facts. Counts beyond it are reported as "recent". */
const MESSAGE_WINDOW = 500;
const DAY = 86400000;
const REPORT_FILE = `(lower(filename) LIKE '%.pdf' OR lower(filename) LIKE '%.md' OR lower(filename) LIKE '%.html' OR lower(filename) LIKE '%.csv')`;
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const iso = (at: number | null | undefined) => at == null ? 'Not recorded' : new Date(at).toISOString();

export interface BotDefinitionRows { brief: Record<string, unknown>; skills: any[]; routines: any[]; sources: DefinitionSources }
/** Definition rows only. No runtime tables are read here. */
export function readDefinitionRows(botId: string): BotDefinitionRows {
  const brief = parse<Record<string,unknown>>(one('bot_setups','SELECT brief FROM bot_setups WHERE bot_id=?',botId)?.brief,{});
  const skills = rows('skills','SELECT * FROM skills WHERE bot_id=? ORDER BY id',botId).filter(s=>!s.deleted_at);
  const routines = rows('routines','SELECT * FROM routines WHERE bot_id=? ORDER BY created_at,id',botId);
  const sources: DefinitionSources = {
    text: [JSON.stringify({purpose:brief.purpose,responsibilities:brief.responsibilities,shared_resources:brief.shared_resources,workflows:brief.workflows}),...skills.map(s=>s.body),...routines.map(r=>r.prompt)].join('\n'),
    eventSlugs: routines.flatMap(r=>typeof r.schedule==='string'&&r.schedule.startsWith('event:')?[r.schedule.slice(6)]:[]),
    checkSlugs: routines.flatMap(r=>parse<{toolSlug?:string}[]>(r.checks,[]).flatMap(c=>typeof c.toolSlug==='string'?[c.toolSlug]:[])),
  };
  return { brief, skills, routines, sources };
}

/** Caller has checked ownership and opened a read transaction, so every query sees one snapshot.
 * Every query is an aggregate, a LIMIT or a bounded window, so cost does not grow with history. */
export function readBotDefinition(userId: string, bot: any, time = Date.now()): FlowInputs {
  const botId = bot.id as string, base = `#bot/${encodeURIComponent(botId)}`;
  const { brief, skills: skillRows, routines: routineRows, sources: definition } = readDefinitionRows(botId);
  const calls = botToolUses(botId);
  const usage = readBotUsage(userId,botId,definition,calls);
  const extra = new Set([...usage.apps.map(a=>a.id),...connectedToolkits(userId)]);
  const laneNodes: Partial<Record<FlowLaneId,FlowNode[]>> = {};
  const node = (lane:FlowLaneId,kind:FlowNode['kind'],id:string,label:string,detail:string,hash:string,extra:Partial<FlowNode>={}) => {
    const n:FlowNode={id:`${lane}:${kind}:${id}`,kind,label:safeText(label,60),detail:safeText(detail),state:'ok',target:{hash},...extra};
    (laneNodes[lane] ??= []).push(n); return n;
  };
  // Only routines that can be displayed read runtime state. Later ones are counted as "more" by the builder.
  const routines:FlowInputs['routines'] = routineRows.map((r,index)=>{
    const event=!!r.trigger_id||r.schedule.startsWith('event:'), timezone=timezoneOf(r.timezone);
    const definitionOnly={id:r.id,name:r.name,schedule:r.schedule,enabled:!!r.enabled,createdAt:r.created_at,event,timezone,activationError:r.activation_error??null,activationPending:r.activation_target!=null};
    if(index>=LANE_CAP) return definitionOnly;
    const run=one('routine_executions','SELECT status,error,created_at,started_at,finished_at FROM routine_executions WHERE user_id=? AND bot_id=? AND routine_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId,r.id);
    const occurrence=one('routine_occurrences','SELECT status,reason,scheduled_at FROM routine_occurrences WHERE user_id=? AND routine_id=? ORDER BY scheduled_at DESC LIMIT 1',userId,r.id);
    const receipt=one('routine_event_receipts','SELECT max(received_at) at FROM routine_event_receipts WHERE routine_id=?',r.id);
    const facts = [{label:'Schedule',value:safeText(r.schedule)},{label:'Timezone',value:timezone}];
    let nextRun=null, scheduleError:string|null=null;
    try { if(r.enabled&&!event) nextRun=nextFire(userId,r.schedule,timezone,time); } catch { scheduleError='Schedule could not be calculated. Check the schedule and timezone.'; }
    if(r.enabled&&!event) {
      const pending=flagMode('routine_occurrences',userId)==='on'?one('routine_occurrences',"SELECT min(scheduled_at) at FROM routine_occurrences WHERE user_id=? AND routine_id=? AND definition_rev=? AND status='pending'",userId,r.id,r.revision??1)?.at:null;
      const followup=flagMode('routine_followups',userId)==='on'&&flagMode('routine_occurrences',userId)==='on'?one('routine_followups',"SELECT min(due_at) at FROM routine_followups WHERE user_id=? AND routine_id=? AND definition_rev=? AND status IN ('waiting','queued')",userId,r.id,r.revision??1)?.at:null;
      for(const at of [pending,followup]) if(typeof at==='number'&&(nextRun===null||at<nextRun))nextRun=at;
    }
    const observation=occurrence && (!run || occurrence.scheduled_at > run.created_at) && ['missed','skipped'].includes(occurrence.status)
      ? {status:occurrence.status,created_at:occurrence.scheduled_at,error:occurrence.reason} : run;
    return {...definitionOnly,
      ...runtime(observation),lastRun:run?.started_at??run?.created_at??r.last_run_at??null,nextRun,lastEvent:receipt?.at??null,facts,
      ...(scheduleError?{state:'attention' as const,lastError:scheduleError}:{}),
      ...(r.activation_error?{state:'error' as const,lastError:safeText(r.activation_error,160)}:r.activation_target!=null?{state:'attention' as const}:{} )};
  });
  for (const [index,r] of routineRows.entries()) {
    if(index>=LANE_CAP) break;
    const routine=routines[index];
    const configuredChecks=parse<{source:string;toolSlug?:string}[]>(r.checks,[]);
    const check=one('routine_check_state','SELECT next_check_at,last_checked_at,last_error FROM routine_check_state WHERE user_id=? AND routine_id=?',userId,r.id);
    const ingest=one('routine_check_ticks',"SELECT max(checked_at) at FROM routine_check_ticks WHERE user_id=? AND routine_id=? AND bot_id=? AND outcome!='failed'",userId,r.id,botId);
    const sources:string[]=definitionToolkits({text:r.prompt,eventSlugs:r.schedule.startsWith('event:')?[r.schedule.slice(6)]:[],checkSlugs:[]},extra);
    if (/\b(?:web pages?|websites?|https?:\/\/)/i.test(r.prompt)) sources.push('Web pages');
    for(const c of configuredChecks) {
      if(c.toolSlug) { const id=toolkitOfSlug(c.toolSlug,{extra}); if(id) sources.push(id); }
      else sources.push(c.source==='page'?'Web pages':c.source==='feed'?'RSS feeds':'Routine run history');
    }
    for(const source of new Set(sources)) node('sources','source',`${r.id}:${source}`,usage.apps.find(a=>a.id===source)?.name??source,
      `${r.name}: ${scheduleLabel(r.schedule)}`,`${base}/settings/routines`,{state:check?.last_error?'error':!r.enabled?'paused':'ok',
        lastIngest:ingest?.at??routine.lastEvent??null,nextRun:check?.next_check_at??null,lastError:check?.last_error?safeText(check.last_error,160):null,
        facts:[{label:'Evidence',value:configuredChecks.length?'Configured source check':'Configured source. A run alone does not prove ingestion.'}]});
    if(configuredChecks.length) node('triggers','watch',r.id,`Watch: ${r.name}`,`${plural(configuredChecks.length,'source')} checked before running`,`${base}/settings/routines`,{
      state:check?.last_error?'error':!r.enabled?'paused':'ok',lastRun:check?.last_checked_at??null,nextRun:r.enabled?check?.next_check_at??routine.nextRun??null:null,lastError:check?.last_error?safeText(check.last_error,160):null});
  }
  const readCalls=calls.filter(c=>['done','completed'].includes(c.status)&&/_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY)(_|$)/.test(c.slug??c.name));
  for(const app of usage.apps) {
    const read=readCalls.find(c=>(c.slug??c.name).toLowerCase().startsWith(`${app.id}_`));
    if(read)node('sources','source',`read:${app.id}`,`${app.name} data`,'Recorded read action',`${base}/details/activity`,{lastIngest:read.at});
  }
  const webRead=calls.find(c=>['web_fetch','fetch_url','read_url'].includes(c.name)&&['done','completed'].includes(c.status));
  if(webRead)node('sources','source','web-read','Web pages','Recorded page read',`${base}/details/activity`,{lastIngest:webRead.at});

  // One pass over the newest transcript messages: last human message, replies and uploads.
  const human=`coalesce(json_extract(body,'$.from.kind'),'human') IN ('human','user','voice','imessage','sms','whatsapp') AND coalesce(json_extract(body,'$.audience'),'user')!='internal'`;
  const reply=`coalesce(json_extract(body,'$.streaming'),0)=0 AND coalesce(json_extract(body,'$.audience'),'user')!='internal'`;
  const uploadRow=`json_type(body,'$.attachments')='array'`;
  const transcript=one('rows',`SELECT count(*) total,
      max(CASE WHEN role='user' AND ${human} THEN created_at END) lastHuman,
      sum(CASE WHEN role='assistant' AND ${reply} THEN 1 ELSE 0 END) replies,
      max(CASE WHEN role='assistant' AND ${reply} THEN created_at END) lastReply,
      sum(CASE WHEN role='user' AND ${uploadRow} THEN json_array_length(body,'$.attachments') ELSE 0 END) uploads,
      max(CASE WHEN role='user' AND ${uploadRow} THEN created_at END) lastUpload
    FROM (SELECT body,created_at,json_extract(body,'$.role') role FROM (SELECT body,created_at FROM rows WHERE bot_id=? AND kind='message' ORDER BY created_at DESC LIMIT ${MESSAGE_WINDOW}) WHERE json_valid(body))`,botId) ?? {};
  const recent=transcript.total>=MESSAGE_WINDOW?' recently':'';
  if(transcript.uploads) node('sources','files','uploads','Uploaded files',`${plural(transcript.uploads,'attachment')} received${recent}`,`${base}/details/files`,{lastIngest:transcript.lastUpload});

  const memories=one('memories',"SELECT count(*) n,max(created_at) at FROM memories WHERE bot_id=? AND status='active'",botId);
  if(memories?.n) {
    const lastWrite=one('knowledge_memory_events','SELECT max(created_at) at FROM knowledge_memory_events WHERE bot_id=?',botId)?.at??memories.at;
    node('memory','knowledge','memories','Active memories',memories.n===1?'1 memory':`${memories.n} memories`,`${base}/settings/memories`,{lastWrite,facts:[{label:'Last memory write',value:iso(lastWrite)}]});
  }
  // Grants are grouped per peer bot and direction, never listed one per memory.
  const grants=rows('knowledge_grants',`SELECT CASE WHEN g.bot_id=@bot THEN 1 ELSE 0 END incoming,b.id peerId,b.name peer,g.kind,count(*) n FROM knowledge_grants g
    JOIN bots b ON b.id=CASE WHEN g.bot_id=@bot THEN g.source_bot_id ELSE g.bot_id END AND b.user_id=g.user_id
    WHERE g.user_id=@user AND (g.bot_id=@bot OR g.source_bot_id=@bot) GROUP BY incoming,b.id,g.kind ORDER BY incoming DESC,b.name,b.id,g.kind LIMIT 64`,{bot:botId,user:userId});
  const peers=new Map<string,{incoming:boolean;peer:string;peerId:string;kinds:string[]}>();
  for(const g of grants) { const key=`${g.incoming}:${g.peerId}`, entry=peers.get(key)??{incoming:!!g.incoming,peer:g.peer,peerId:g.peerId,kinds:[] as string[]}; entry.kinds.push(`${g.n} ${g.kind}`); peers.set(key,entry); }
  for(const [i,p] of [...peers.values()].entries()) {
    const use=p.incoming?one('knowledge_use_receipts',`SELECT max(u.created_at) at FROM (SELECT kind,source_id,created_at FROM knowledge_use_receipts WHERE user_id=? AND bot_id=? ORDER BY created_at DESC LIMIT ${MESSAGE_WINDOW}) u
      JOIN knowledge_grants g ON g.kind=u.kind AND g.source_id=u.source_id AND g.bot_id=? AND g.user_id=? AND g.source_bot_id=?`,userId,botId,botId,userId,p.peerId)?.at??null:null;
    node('memory','knowledge',`grant:${i}`,`${p.incoming?'From':'Shared with'} ${p.peer}`,`${p.kinds.join(', ')} ${p.incoming?'received':'shared'}`,`${base}/settings/memories`,{lastUsed:use});
    if(p.incoming) node('sources','knowledge',`grant:${i}`,`Knowledge from ${p.peer}`,p.kinds.join(', '),`${base}/settings/memories`,{lastIngest:use});
  }
  const receipts=one('knowledge_use_receipts','SELECT count(*) n,max(created_at) at FROM knowledge_use_receipts WHERE user_id=? AND bot_id=?',userId,botId);
  if(receipts?.n) node('memory','knowledge','receipts','Knowledge used',`${receipts.n} use receipt${receipts.n===1?'':'s'}`,`${base}/settings/memories`,{lastUsed:receipts.at});
  for(const [direction,column] of [['sent','from_bot_id'],['received','to_bot_id']] as const) {
    const counts=rows('coordination_requests',`SELECT kind,count(*) n FROM coordination_requests WHERE user_id=? AND ${column}=? GROUP BY kind`,userId,botId);
    if(!counts.length) continue;
    const latest=one('coordination_requests',`SELECT status,reason,created_at,updated_at FROM coordination_requests WHERE user_id=? AND ${column}=? ORDER BY created_at DESC LIMIT 1`,userId,botId);
    const n=(kind:string)=>counts.find(c=>c.kind===kind)?.n??0;
    node('memory','coordination',direction,`Coordination ${direction}`,`${n('request')} requests, ${n('result')} reports`,`${base}/details/activity`,runtime({...latest,error:latest?.status==='failed'?latest.reason:null}));
  }
  const reports=one('coordination_reports',`SELECT count(*) n,max(c.covered_at) at FROM coordination_reports c JOIN agent_jobs j ON j.id=c.report_job_id AND j.user_id=c.user_id WHERE c.user_id=? AND j.bot_id=?`,userId,botId);
  if(reports?.n) node('memory','coordination','reports','Coordination reports',`${reports.n} sources reported`,`${base}/details/activity`,{lastRun:reports.at});
  // Proactivity belongs to the primary bot, not every bot on the account. Historical slots are job/report scoped.
  const primary=one('bots',"SELECT id FROM bots WHERE user_id=? AND is_primary=1 AND coalesce(hidden,0)=0 AND parent_bot_id IS NULL AND coalesce(kind,'agent')!='room'",userId)?.id;
  const proactivity=primary===botId?one('proactivity','SELECT * FROM proactivity WHERE user_id=?',userId):undefined;
  if(proactivity) {
    const slots=one('proactive_due_slots',`SELECT p.admitted_at,j.state job_state,s.last_error report_error FROM (SELECT * FROM proactive_due_slots WHERE user_id=? ORDER BY created_at DESC LIMIT 200) p
      LEFT JOIN agent_jobs j ON j.id=p.job_id AND j.user_id=p.user_id LEFT JOIN coordination_synopses s ON s.id=p.report_id AND s.user_id=p.user_id WHERE j.bot_id=? OR s.bot_id=? ORDER BY p.created_at DESC LIMIT 1`,userId,botId,botId);
    const times=parse<string[]>(proactivity.times,[]), timezone=timezoneOf(proactivity.timezone); let next:number|null=null;
    for(const t of times) { const [h,m]=t.split(':'); try { const n=nextFire(userId,`${m} ${h} * * *`,timezone,time); if(n!==null&&(next===null||n<next))next=n; } catch {} }
    node('triggers','watch','checkins','Proactive check-ins',`${times.join(', ')} · ${timezone}`, `${base}/settings/routines`,
      {state:!proactivity.enabled?'paused':slots?.report_error?'error':liveState(slots?.job_state),lastRun:slots?.admitted_at??null,nextRun:proactivity.enabled?next:null,lastError:slots?.report_error?safeText(slots.report_error,160):null,target:{hash:`${base}/reports`,focus:'synopses'},facts:[{label:'Quiet hours',value:safeText(proactivity.quiet_hours??'[]')}]});
    node('sources','source','checkins','Agent activity and reports','Sources configured for proactive check-ins',`${base}/reports`);
  }
  if(usage.builtin.length) node('inputs','builtin','tools','Built-in tools',usage.builtin.map(b=>b.name).join(', '),`${base}/details/activity`,{
    lastUsed:Math.max(...usage.builtin.map(b=>b.lastUsed)),lastError:usage.builtin.find(b=>b.error)?.error??null,state:usage.builtin.find(b=>b.state==='error')?.state??usage.builtin.find(b=>b.state==='running')?.state??'ok',
    facts:usage.builtin.map(b=>({label:b.name,value:iso(b.lastUsed)}))});
  const latest=one('agent_jobs','SELECT state,created_at,started_at,finished_at FROM agent_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId);
  const prefs=one('account_preferences','SELECT api_approval_level,ask_before_computer FROM account_preferences WHERE user_id=?',userId);
  const used=new Set(calls.flatMap(c=>c.slug?[c.name,c.slug]:[c.name]));
  const policies=rows('policies','SELECT tool,mode FROM policies WHERE user_id=? ORDER BY tool LIMIT 500',userId).filter(p=>{
    const parts=String(p.tool).split(':');
    return p.tool.endsWith(`:bot:${botId}`)||used.has(p.tool)||used.has(parts.at(-1)!);
  }).slice(0,LANE_CAP);
  const approvals=one('approvals',"SELECT count(*) n FROM approvals WHERE bot_id=? AND status='pending'",botId);
  const plan=agentCli(userId,botId), model=plan?planModelName(userId,plan,bot.model):apiModelFor(userId,bot.model);
  node('steps','step','plan','Plan',`Model: ${model}. Effort: ${bot.effort}.`,`${base}/settings/general`,{...runtime(latest),facts:[{label:'Model setting',value:bot.model??'Account default'},{label:'Access',value:plan?`${plan} plan`:'API'}]});
  node('steps','step','act','Act',`Approval policy: ${prefs?.api_approval_level==='every_action'?'every action':'standard'} (account setting).`, '#settings/permissions',{
    state:approvals?.n?'attention':liveState(latest?.state),facts:[{label:'Step approvals pending',value:String(approvals?.n??0)},{label:'Ask before computer actions',value:prefs?.ask_before_computer?'Yes':'No'},...policies.map(p=>({label:safeText(approvalKeyLabel(p.tool,{userId})??p.tool.replace(/:bot:.*$/,'').replaceAll('_',' ')),value:p.mode}))]});
  node('steps','step','check','Check',`Turn-stop gates: ${flagMode('stop_gates',userId)} (account setting).`, '#settings/permissions',{
    facts:['follow_up','unbacked_claim','announced_action','open_checklist'].map(k=>({label:k.replaceAll('_',' '),value:flagMode(`stop_gates_${k}`,userId)}))});
  const accountLearning=one('knowledge_learning_settings',"SELECT settings FROM knowledge_learning_settings WHERE user_id=? AND bot_id=''",userId);
  const botLearning=one('knowledge_learning_settings','SELECT settings FROM knowledge_learning_settings WHERE user_id=? AND bot_id=?',userId,botId);
  const learning={...LEARNING_DEFAULTS,...parse(accountLearning?.settings,{}),...parse(botLearning?.settings,{})};
  const review=one('knowledge_learning_reviews','SELECT status,error,created_at,finished_at FROM knowledge_learning_reviews WHERE user_id=? AND bot_id=? ORDER BY created_at DESC,id DESC LIMIT 1',userId,botId);
  const proposals=rows('knowledge_skill_proposals','SELECT status,count(*) n FROM knowledge_skill_proposals WHERE bot_id=? GROUP BY status ORDER BY status',botId);
  const promotion=one('knowledge_skill_promotions','SELECT p.created_at,s.name FROM knowledge_skill_promotions p JOIN skills s ON s.id=p.skill_id AND s.bot_id=p.bot_id WHERE p.bot_id=? ORDER BY p.created_at DESC LIMIT 1',botId);
  const learningState=one('knowledge_learning_state','SELECT curator_last_at,memory_turns,skill_iterations FROM knowledge_learning_state WHERE user_id=? AND bot_id=?',userId,botId);
  node('steps','learning','learn','Learn',`${learning.enabled?'Enabled':'Paused'}. ${learning.automaticReview?'Automatic':'Manual'} reviews.`,`${base}/settings/learning`,{
    ...runtime(review),state:!learning.enabled?'paused':runtime(review).state??(proposals.some(p=>p.status==='pending')?'attention':'ok'),facts:[
      {label:'Last review',value:review?.finished_at?iso(review.finished_at):'No completed review'},
      {label:'Review memory / skills',value:`${learning.memoryReview?'On':'Off'} / ${learning.skillReview?'On':'Off'}`},
      {label:'Review cadence',value:`Every ${learning.memoryTurnInterval} memory turns and ${learning.skillIterationInterval} skill iterations`},
      {label:'Last curator run',value:learningState?.curator_last_at?iso(learningState.curator_last_at):'Not recorded'},
      {label:'Memory turns / skill iterations',value:`${learningState?.memory_turns??0} / ${learningState?.skill_iterations??0}`},
      {label:'Skill proposals',value:proposals.length?proposals.map(p=>`${p.n} ${p.status}`).join(', '):'0'},
      {label:'Last promoted skill',value:promotion?`${safeText(promotion.name)} · ${iso(promotion.created_at)}`:'None'},
      {label:'Skill approval required',value:learning.skillApproval?'Yes':'No'},
    ]});
  const revisions=new Map((rows('knowledge_skill_revisions','SELECT skill_id,count(*) n FROM knowledge_skill_revisions WHERE bot_id=? GROUP BY skill_id',botId)).map(r=>[r.skill_id,r.n]));
  const skills=skillRows.map(s=>({id:s.id,name:s.name,body:s.body,lastUsed:s.last_used_at??null,state:liveState(s.lifecycle),revisions:revisions.get(s.id)||s.revision||1}));
  const linked=one('messaging_prefs','SELECT active_bot_id FROM messaging_prefs WHERE user_id=?',userId)?.active_bot_id===botId
    ? rows('messaging_links',"SELECT channel,status FROM messaging_links WHERE user_id=? ORDER BY channel LIMIT 16",userId):[];
  const message={lastRun:transcript.lastHuman??null,detail:linked.length?linked.map(l=>`${l.channel}: ${l.status}`).join(', '):'Chat',lastEvent:transcript.lastHuman??null};

  // Outputs are grouped by kind. Only the latest name appears, in the details line.
  const artifactGroups=rows('output_artifacts',`SELECT ${REPORT_FILE} report,count(*) n,max(created_at) at FROM output_artifacts WHERE user_id=? AND bot_id=? GROUP BY report ORDER BY report DESC`,userId,botId);
  for(const g of artifactGroups) {
    const latestFile=one('output_artifacts',`SELECT filename FROM output_artifacts WHERE user_id=? AND bot_id=? AND ${REPORT_FILE}=? ORDER BY created_at DESC,id DESC LIMIT 1`,userId,botId,g.report);
    const noun=g.report?'report':'file';
    node('outputs',g.report?'report':'files',g.report?'reports':'files',g.report?'Reports':'Files',`${plural(g.n,noun)}. Latest: ${safeText(latestFile?.filename??'',80)}`,`${base}/details/files${g.report?'/reports':''}`,{lastRun:g.at});
  }
  const runOutputs=one('run_outputs',"SELECT count(*) n,max(created_at) at FROM run_outputs WHERE user_id=? AND bot_id=? AND status='final'",userId,botId);
  if(runOutputs?.n) {
    const latestOutput=one('run_outputs',"SELECT title FROM run_outputs WHERE user_id=? AND bot_id=? AND status='final' ORDER BY created_at DESC,id DESC LIMIT 1",userId,botId);
    node('outputs','report','results','Saved results',`${plural(runOutputs.n,'result')}. Latest: ${safeText(latestOutput?.title??'',80)}`,`${base}/details/files/reports`,{lastRun:runOutputs.at});
  }
  const tasks=rows('tasks','SELECT state,count(*) n,max(updated_at) at FROM tasks WHERE bot_id=? GROUP BY state ORDER BY state',botId);
  for(const t of tasks) node('outputs','task',t.state,`Tasks: ${t.state.replaceAll('_',' ')}`,plural(t.n,'task'),`${base}/details/tasks`,{lastRun:t.at,state:t.state==='working'?'running':t.state==='needs_input'?'attention':'ok'});
  const deliveries=rows('artifact_deliveries',`SELECT d.channel,count(*) n,max(d.updated_at) at FROM output_artifacts a JOIN artifact_deliveries d ON d.artifact_id=a.id AND d.user_id=a.user_id WHERE a.user_id=? AND a.bot_id=? GROUP BY d.channel ORDER BY d.channel`,userId,botId);
  for(const d of deliveries) {
    const last=one('artifact_deliveries',`SELECT d.status,d.error,d.created_at,d.updated_at FROM output_artifacts a JOIN artifact_deliveries d ON d.artifact_id=a.id AND d.user_id=a.user_id WHERE a.user_id=? AND a.bot_id=? AND d.channel=? ORDER BY d.updated_at DESC,d.id DESC LIMIT 1`,userId,botId,d.channel);
    node('outputs','delivery',d.channel,`Deliveries: ${d.channel==='library'?'artifact library':d.channel}`,`${d.n} ${d.n===1?'delivery':'deliveries'}. Latest ${last?.status??'unknown'}`,`${base}/details/files/reports`,{...runtime({...last,created_at:last?.updated_at??last?.created_at})});
  }
  const sent=rows('messaging_messages',"SELECT channel,count(*) n,max(created_at) at FROM messaging_messages WHERE user_id=? AND bot_id=? AND status='sent' GROUP BY channel ORDER BY channel",userId,botId);
  for(const s of sent.filter(s=>linked.some(l=>l.channel===s.channel))) node('outputs','message_out',s.channel,`${s.channel} messages`,`${s.n} sent`, '#settings/messaging',{lastRun:s.at});
  if(transcript.replies) node('outputs','message_out','chat','Chat messages',`${transcript.replies} sent${recent}`,base,{lastRun:transcript.lastReply});

  const window30=time-30*DAY;
  const handoffFacts=(from:string,to:string)=>{
    const count=one('handoffs','SELECT count(*) n FROM handoffs WHERE user_id=? AND from_bot_id=? AND to_bot_id=? AND created_at>=?',userId,from,to,window30)?.n??0;
    const last=one('handoffs','SELECT status,reason,created_at,updated_at FROM handoffs WHERE user_id=? AND from_bot_id=? AND to_bot_id=? ORDER BY created_at DESC LIMIT 1',userId,from,to);
    return {count,last};
  };
  const links:FlowInputs['links']=rows('handoff_links',`SELECT l.*,b.name,b.hidden,b.kind FROM handoff_links l JOIN bots b ON b.id=CASE WHEN l.from_bot_id=? THEN l.to_bot_id ELSE l.from_bot_id END AND b.user_id=l.user_id WHERE l.user_id=? AND (l.from_bot_id=? OR l.to_bot_id=?) ORDER BY l.id LIMIT 32`,botId,userId,botId,botId).filter(l=>!l.hidden&&l.kind!=='room').map(l=>{
    const {count,last}=handoffFacts(l.from_bot_id,l.to_bot_id);
    return {id:l.id,fromBotId:l.from_bot_id,toBotId:l.to_bot_id,name:l.name,mode:l.mode,trigger:l.trigger,template:l.template,autoApproveLoops:!!l.auto_approve_loops,
      ...runtime(last?{...last,error:last.status==='failed'?last.reason:null}:undefined),detail:`${plural(count,'handoff')} in 30 days`};
  });
  const sentHandoffs=one('handoffs','SELECT count(*) n FROM handoffs WHERE user_id=? AND from_bot_id=? AND created_at>=?',userId,botId,window30)?.n??0;
  const receivedHandoffs=one('handoffs','SELECT count(*) n FROM handoffs WHERE user_id=? AND to_bot_id=? AND created_at>=?',userId,botId,window30)?.n??0;
  const lastHandoff=[one('handoffs','SELECT status,reason,created_at FROM handoffs WHERE user_id=? AND from_bot_id=? ORDER BY created_at DESC LIMIT 1',userId,botId),
    one('handoffs','SELECT status,reason,created_at FROM handoffs WHERE user_id=? AND to_bot_id=? ORDER BY created_at DESC LIMIT 1',userId,botId)].filter(Boolean).sort((a,b)=>b.created_at-a.created_at)[0];
  if(lastHandoff) node('handoffs','inbound_handoff','recent','Recent handoffs',`${sentHandoffs} sent, ${receivedHandoffs} received in 30 days`,`${base}/details/activity`,runtime({...lastHandoff,error:lastHandoff.status==='failed'?lastHandoff.reason:null}));
  const inbound=!!one('handoffs','SELECT 1 x FROM handoffs WHERE user_id=? AND to_bot_id=? LIMIT 1',userId,botId);
  const loops=rows('loops',`SELECT id,name,status,created_at FROM loops WHERE user_id=? AND status IN ('draft','awaiting_approval','running','paused')
    AND CASE WHEN json_valid(spec) THEN EXISTS(SELECT 1 FROM json_each(spec,'$.steps') WHERE json_extract(value,'$.botId')=?) ELSE 0 END ORDER BY id LIMIT ${LANE_CAP + 1}`,userId,botId).map(l=>({id:l.id,name:l.name,...runtime(l)}));
  const artifactCount=artifactGroups.reduce((n,g)=>n+g.n,0), reportCount=artifactGroups.find(g=>g.report)?.n??0;
  return {bot:{id:botId,name:bot.name,avatar:`${bot.avatar_shape}:${bot.avatar_color}`,instructions:bot.instructions},skills,routines,...usage,suggestions:[],knowledge:memories?.n??0,
    outputs:{files:artifactCount,reports:reportCount,tasks:tasks.reduce((n,t)=>n+t.n,0),channels:sent.map(s=>s.channel),purpose:typeof brief.purpose==='string'?brief.purpose:''},
    definitionHash:hashValue({brief,instructions:bot.instructions,model:bot.model??null,effort:bot.effort,routines:routineRows.map(r=>({id:r.id,prompt:r.prompt,schedule:r.schedule,timezone:r.timezone,enabled:r.enabled,checks:r.checks??null}))}),
    links,loops,inbound,message,runtime:laneNodes};
}
