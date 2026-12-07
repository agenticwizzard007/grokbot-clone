import { db } from '../../server/src/db.js';
await import('../../server/src/db-config.js');
await import('../../server/src/agent/rooms.js').then(m=>m.initRooms());
await import('../../server/src/agent/subagents.js').then(m=>m.initSubagents());
await import('../../server/src/knowledge/schema.js');
await import('../../server/src/routines.js');
await import('../../server/src/coordination/schema.js');
await import('../../server/src/messaging/store.js');
await import('../../server/src/handoffs/db.js');
const { createBot } = await import('../../server/src/bots.js');
const { appendRow } = await import('../../server/src/store.js');
const { recordFlowConnections } = await import('../../server/src/flow/cache.js');

export function insert(table:string,values:Record<string,unknown>) {
  const keys=Object.keys(values);
  db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...Object.values(values));
}
export function seedAgentFlow(time=Date.now()) {
  for(const id of ['flow-owner','flow-other']) insert('users',{id,email:`${id}@example.test`,name:id,created_at:time});
  const quinn=createBot('flow-owner',{name:'Quinn',isPrimary:true});
  const trading=createBot('flow-owner',{name:'Trading Agent Builder'});
  const foreign=createBot('flow-other',{name:'Other account'});
  db.prepare("UPDATE bots SET instructions='',effort='medium' WHERE id=?").run(quinn.id);
  db.prepare("UPDATE bots SET instructions=?,effort='high',model='fixture-trading-model' WHERE id=?").run('Process:\n- Review market prices and verify risk before building a trading strategy.\n- Compare the backtest with the benchmark.',trading.id);
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=?").run(time);
  const prior=JSON.parse((db.prepare('SELECT brief FROM bot_setups WHERE bot_id=?').get(trading.id) as any).brief);
  db.prepare('UPDATE bot_setups SET brief=? WHERE bot_id=?').run(JSON.stringify({...prior,purpose:'Build and verify trading strategies.',shared_resources:['GitHub strategy repository']}),trading.id);
  recordFlowConnections('flow-owner',[{id:'gmail',name:'Gmail'},{id:'github',name:'GitHub'}]);
  for(const [id,name,schedule,prompt] of [
    ['flow-cron','Review market signals','0 9 * * 1-5','Read GITHUB_LIST_REPOSITORY_COMMITS and review strategy web pages.'],
    ['flow-event','Strategy repository webhook','event:GITHUB_COMMIT_EVENT','Read GitHub repository commits and check the strategy.'],
  ]) insert('routines',{id,bot_id:trading.id,name,schedule,prompt,timezone:'America/New_York',enabled:1,created_at:time-86400000});
  insert('agent_jobs',{id:'flow-job',user_id:'flow-owner',bot_id:trading.id,trigger:JSON.stringify({type:'routine',routineId:'flow-cron'}),state:'completed',created_at:time-3600000,started_at:time-3600000,finished_at:time-3590000});
  insert('routine_executions',{id:'flow-run',user_id:'flow-owner',bot_id:trading.id,routine_id:'flow-cron',routine_name:'Review market signals',fire_key:'fixture',kind:'schedule',job_id:'flow-job',status:'failed',error:'Market data request failed.',created_at:time-3600000,started_at:time-3600000,finished_at:time-3590000});
  insert('routine_event_receipts',{routine_id:'flow-event',receipt_id:'fixture-event',slug:'GITHUB_COMMIT_EVENT',payload:'{}',received_at:time-1800000});
  insert('skills',{id:'flow-skill',bot_id:trading.id,name:'Strategy validation',body:'Read GITHUB_LIST_REPOSITORY_COMMITS. Compare risk and benchmark.',created_at:time-86400000,revision:2});
  for(const revision of [1,2]) insert('knowledge_skill_revisions',{skill_id:'flow-skill',bot_id:trading.id,revision,snapshot:'{}',action:'update',actor:'user',created_at:time-86400000+revision});
  for(const id of ['risk','benchmark']) insert('memories',{id:`flow-${id}`,bot_id:trading.id,text:`Use the ${id} criteria`,created_at:time-7200000});
  insert('knowledge_grants',{user_id:'flow-owner',bot_id:quinn.id,source_bot_id:trading.id,kind:'memory',source_id:'flow-risk'});
  insert('knowledge_use_receipts',{user_id:'flow-owner',bot_id:trading.id,job_id:'flow-job',kind:'skill',source_id:'flow-skill',revision:2,hash:'fixture',actor:'agent',created_at:time-3600000});
  insert('knowledge_learning_settings',{user_id:'flow-owner',bot_id:trading.id,revision:1,settings:JSON.stringify({skillApproval:true,memoryTurnInterval:5}),updated_at:time});
  insert('knowledge_skill_proposals',{id:'flow-proposal',bot_id:trading.id,skill_id:'flow-skill',base_revision:2,generation:1,snapshot:'{}',reason:'Improve verification',evidence:'[]',status:'pending',created_at:time-10000});
  insert('output_artifacts',{id:'flow-artifact',user_id:'flow-owner',bot_id:trading.id,run_id:'flow-run',filename:'strategy-report.md',mime_type:'text/markdown',size:12,sha256:'fixture',source_key:'fixture',created_at:time-3000000});
  insert('artifact_deliveries',{id:'flow-delivery',user_id:'flow-owner',artifact_id:'flow-artifact',channel:'library',target_json:'{}',status:'delivered',created_at:time-2900000,updated_at:time-2900000});
  insert('tasks',{id:'flow-task',bot_id:trading.id,title:'Validate strategy',state:'done',created_at:time-3600000,updated_at:time-2900000});
  insert('handoff_links',{id:'flow-link',user_id:'flow-owner',from_bot_id:trading.id,to_bot_id:quinn.id,mode:'suggest',trigger:'task_done',template:'Review the strategy',auto_approve_loops:0,created_at:time,updated_at:time});
  appendRow(trading.id,'message',{type:'message',role:'user',text:'Review the strategy.'});
  appendRow(trading.id,'tool-call',{type:'tool-call',callId:'flow-call',name:'SWARM_APPS_EXECUTE',args:{tool_slug:'GITHUB_LIST_REPOSITORY_COMMITS'},status:'done',jobId:'flow-job',startedAt:time-3600000,completedAt:time-3595000});
  appendRow(trading.id,'tool-call',{type:'tool-call',callId:'flow-web',name:'web_search',args:{query:'market prices'},status:'done',jobId:'flow-job',startedAt:time-3600000,completedAt:time-3595000});
  appendRow(trading.id,'message',{type:'message',role:'assistant',text:'The strategy report is ready.'});
  return {userId:'flow-owner',quinn,trading,foreign,time};
}
