import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, mock } from 'node:test';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-flow-v2-'));
Object.assign(process.env,{DB_PATH:path.join(root,'test.db'),FILES_DIR:path.join(root,'files'),SWARM_ROLE:'standalone',SWARM_NO_SCHEDULER:'1',NODE_ENV:'test',SESSION_SECRET:'flow-test-fixture',COMPUTER_PROVIDER:'local',COMPOSIO_API_KEY:'',INKBOX_TUNNEL:'0'});
mock.method(globalThis,'fetch',async()=>{throw new Error('No provider calls in flow tests');});
const { db }=await import('../server/src/db.js');
const { seedAgentFlow,insert }=await import('./fixtures/agent-flow-data.mts');
const f=seedAgentFlow(Date.parse('2026-12-07T12:00:00Z'));
const { getFlow,readFlowInputs,recordFlowConnections }=await import('../server/src/flow/cache.js');
const { readBotDefinition,nextFire }=await import('../server/src/flow/read.js');
const { buildFlowModel,stepHash }=await import('../server/src/flow/build.js');
const { referencedToolkits }=await import('../server/src/flow/usage.js');
const { flowApi }=await import('../server/src/flow/routes.js');
const { activityApi }=await import('../server/src/routes-activity.js');
const { artifactLibrary }=await import('../server/src/deliverables/collaboration.js');
const { deliverablesApi }=await import('../server/src/routes-deliverables.js');
const { sessionHash }=await import('../server/src/lib/auth.js');
for(const id of ['flow-owner','flow-other']) insert('auth_sessions',{token:sessionHash(`fixture-${id}`),user_id:id,created_at:Date.now(),expires_at:Date.now()+3600000});
const cookie=(id='flow-owner')=>({cookie:`swarm_session=fixture-${id}`});
const lane=(m:any,id:string)=>m.lanes.find((l:any)=>l.id===id);
const nodes=(m:any)=>m.lanes.flatMap((l:any)=>l.nodes);
const at=(id:string)=>readBotDefinition(f.userId,db.prepare('SELECT * FROM bots WHERE id=?').get(id),f.time);
after(()=>{mock.restoreAll();db.close();fs.rmSync(root,{recursive:true,force:true});});

test('two bots on one account have different facts in every lane; account Gmail never becomes usage',()=>{
  const q=buildFlowModel(at(f.quinn.id)), t=buildFlowModel(at(f.trading.id));
  assert.equal(q.v,2); assert.equal(t.v,2);
  assert.doesNotMatch(JSON.stringify(q),/Gmail/i);assert.doesNotMatch(JSON.stringify(t),/Gmail/i);
  for(const l of q.lanes) assert.notDeepEqual(l.nodes,lane(t,l.id).nodes,l.id);
  assert.equal(lane(q,'inputs').nodes.length,0);assert.equal(lane(q,'inputs').emptyText,'No connected apps used yet.');
  assert.equal(lane(q,'outputs').nodes.length,0);assert.match(lane(q,'outputs').emptyText,/No files/);
  assert.match(lane(q,'triggers').notes[0],/No schedules/);
  assert.equal(t.purpose,'Build and verify trading strategies.');assert.ok(!lane(t,'outputs').nodes.some((n:any)=>n.label===t.purpose));
  const cron=nodes(t).find((n:any)=>n.kind==='routine');assert.equal(cron.nextRun,Date.parse('2026-12-07T14:00:00Z'));assert.equal(cron.state,'error');assert.equal(cron.lastError,'Market data request failed.');assert.match(cron.detail,/America\/New_York/);
  assert.equal(nodes(t).find((n:any)=>n.kind==='event').lastEvent,f.time-1800000);
  assert.equal(nodes(t).find((n:any)=>n.label==='Active memories').detail,'2 memories');
  assert.equal(nodes(t).find((n:any)=>n.kind==='skill').detail,'2 revisions');
  assert.ok(nodes(t).some((n:any)=>n.kind==='builtin'));assert.ok(nodes(t).some((n:any)=>n.badge==='From instructions'));
  assert.ok(nodes(t).filter((n:any)=>n.kind==='step').length>=5);
});

test('used apps show connected, reconnect and absent status; explicit references work without usage',()=>{
  assert.deepEqual(referencedToolkits('Use NOTION_SEARCH and toolkit: stripe'),['notion','stripe']);
  const original=readFlowInputs(f.userId,f.trading.id).apps.find(a=>a.id==='github');assert.equal(original?.status,'connected');assert.ok(original?.lastUsed);
  recordFlowConnections(f.userId,[{id:'gmail',name:'Gmail'},{id:'github',name:'GitHub',attention:true}]);
  assert.equal(readFlowInputs(f.userId,f.trading.id).apps.find(a=>a.id==='github')?.status,'needs reconnect');
  recordFlowConnections(f.userId,[{id:'gmail',name:'Gmail'}]);
  assert.equal(readFlowInputs(f.userId,f.trading.id).apps.find(a=>a.id==='github')?.status,'not connected');
  recordFlowConnections(f.userId,[{id:'gmail',name:'Gmail'},{id:'github',name:'GitHub'}]);
});

test('agent summaries are used only while the definition matches; instruction labels finish at a word',()=>{
  const input=at(f.trading.id),summary={steps:[{label:'Verify strategy evidence'}]};
  const current=buildFlowModel(input,{version:1,generatedAt:f.time,summary,summaryHash:stepHash(input)});
  assert.equal(current.source,'agent+auto');assert.ok(nodes(current).some((n:any)=>n.badge==='Agent summary'));
  const changed=buildFlowModel({...input,bot:{...input.bot,instructions:'Review the new strategy.'}},{version:2,generatedAt:f.time,summary,summaryHash:stepHash(input)});
  assert.equal(changed.source,'auto');
  const label=nodes(buildFlowModel(input)).find((n:any)=>n.badge==='From instructions').label;
  assert.ok(label.length<=60);assert.match(label,/…$/);assert.ok(!label.endsWith('trad…'));
});

test('cache v1 rows are invalidated and runtime changes advance the version',()=>{
  const first=getFlow(f.userId,f.trading.id);
  db.prepare('UPDATE bot_flow_cache SET model_json=? WHERE bot_id=?').run(JSON.stringify({...first,v:1}),f.trading.id);
  const upgraded=getFlow(f.userId,f.trading.id);assert.equal(upgraded.v,2);assert.ok(upgraded.version>first.version);
  assert.equal(getFlow(f.userId,f.trading.id).version,upgraded.version);
  db.prepare("UPDATE routine_executions SET status='completed',error=NULL WHERE id='flow-run'").run();
  const updated=getFlow(f.userId,f.trading.id);assert.ok(updated.version>upgraded.version);assert.equal(nodes(updated).find((n:any)=>n.kind==='routine').state,'ok');
  db.prepare("UPDATE routine_executions SET status='failed',error='Market data request failed.' WHERE id='flow-run'").run();
});

test('Flow and refresh require a session and reject other-account bots',async()=>{
  for(const method of ['GET','POST']) {
    const url=`/bots/${f.trading.id}/flow${method==='POST'?'/refresh':''}`;
    const options={method,...(method==='POST'?{body:'{}',headers:{'content-type':'application/json'}}:{})};
    assert.equal((await flowApi.request(url,options)).status,401);
    assert.equal((await flowApi.request(url,{...options,headers:{...options.headers,...cookie('flow-other')}})).status,404);
  }
  const response=await flowApi.request(`/bots/${f.trading.id}/flow`,{headers:cookie()});assert.equal(response.status,200);
  assert.equal((await response.json()).botId,f.trading.id);
});

test('bot run route includes routines once, exact count beyond account cap, stable pagination and errors',async()=>{
  const now=Date.now();
  for(let i=0;i<225;i++) insert('agent_jobs',{id:`other-${i}`,user_id:f.userId,bot_id:f.quinn.id,trigger:'{"type":"user"}',state:'completed',created_at:now+i});
  for(let i=0;i<5;i++) insert('agent_jobs',{id:`trading-${i}`,user_id:f.userId,bot_id:f.trading.id,trigger:'{"type":"user"}',state:'completed',created_at:now,started_at:now,finished_at:now+1000});
  const url=`/bots/${f.trading.id}/runs?limit=2`;
  const first=await activityApi.request(url,{headers:cookie()});assert.equal(first.status,200);
  const body=await first.json();assert.equal(body.total,6);assert.ok(body.runsThisWeek>=5);assert.equal(body.runs.length,2);assert.ok(body.next);
  const ids=new Set(body.runs.map((r:any)=>r.id));let cursor=body.next;let failure:any;
  while(cursor){const p=await (await activityApi.request(`${url}&cursor=${cursor}`,{headers:cookie()})).json();for(const r of p.runs){assert.ok(!ids.has(r.id));ids.add(r.id);if(r.source==='routine')failure=r;}cursor=p.next;}
  assert.equal(ids.size,6);assert.equal(failure.status,'failed');assert.equal(failure.durationMs,10000);assert.equal(failure.error,'Market data request failed.');
  assert.ok(body.events.every((e:any)=>e.botId===f.trading.id));
  assert.equal((await activityApi.request(`${url}&cursor=bad`,{headers:cookie()})).status,400);
  assert.equal((await activityApi.request(`/bots/${f.trading.id}/runs?limit=1000`,{headers:cookie()})).status,400);
});

test('new run route requires a session and checks ownership before reading',async()=>{
  const url=`/bots/${f.trading.id}/runs`;
  assert.equal((await activityApi.request(url)).status,401);
  assert.equal((await activityApi.request(url,{headers:cookie('flow-other')})).status,404);
  assert.equal((await activityApi.request('/bots/missing/runs',{headers:cookie()})).status,404);
});

test('artifacts stay bot scoped and a foreign bot filter is rejected',async()=>{
  assert.equal(artifactLibrary(f.userId,0,f.quinn.id).total,0);
  assert.equal(artifactLibrary(f.userId,0,f.trading.id).total,1);
  assert.throws(()=>artifactLibrary('flow-other',0,f.trading.id),/Agent not found/);
  assert.equal((await deliverablesApi.request(`/library?botId=${f.trading.id}`,{headers:cookie('flow-other')})).status,404);
});

test('cron calculation respects timezone, paused routines and DST scheduler rules',()=>{
  assert.equal(nextFire(f.userId,'0 9 * * 1-5','America/New_York',f.time),Date.parse('2026-12-07T14:00:00Z'));
  db.prepare("UPDATE routines SET enabled=0 WHERE id='flow-cron'").run();
  const paused=nodes(buildFlowModel(at(f.trading.id))).find((n:any)=>n.kind==='routine');assert.equal(paused.state,'paused');assert.equal(paused.nextRun,null);
  db.prepare("UPDATE routines SET enabled=1 WHERE id='flow-cron'").run();
  process.env.SWARM_FLAG_DST_UNIFIED='on';
  assert.equal(nextFire(f.userId,'30 2 * * *','America/New_York',Date.parse('2026-03-08T05:00:00Z')),Date.parse('2026-03-08T07:00:00Z'));
  delete process.env.SWARM_FLAG_DST_UNIFIED;
});

test('MCP requires explicit bot assignment or a real call, including historical tool revisions',async()=>{
  const {saveMcpServer,mcpToolName}=await import('../server/src/mcp/store.js');
  const {appendRow}=await import('../server/src/store.js');
  const global=saveMcpServer(f.userId,{name:'Global test tools',url:'https://example.com/mcp',transport:'http',botIds:null});
  const scoped=saveMcpServer(f.userId,{name:'Strategy tools',url:'https://example.com/strategy',transport:'http',botIds:[f.trading.id]});
  assert.equal(readFlowInputs(f.userId,f.quinn.id).mcp.length,0);
  assert.deepEqual(readFlowInputs(f.userId,f.trading.id).mcp.map(m=>m.name),['Strategy tools']);
  appendRow(f.trading.id,'tool-call',{type:'tool-call',callId:'mcp-use',name:mcpToolName({...global,revision:0},'read'),args:{},status:'done'});
  assert.ok(readFlowInputs(f.userId,f.trading.id).mcp.some(m=>m.name==='Global test tools'&&m.lastUsed));
  assert.equal(readFlowInputs(f.userId,f.quinn.id).mcp.length,0);
  db.prepare('DELETE FROM mcp_servers WHERE id IN (?,?)').run(global.id,scoped.id);
});

test('subscription activation failures and source checks carry actual states without provider identifiers',()=>{
  db.prepare("UPDATE routines SET enabled=0,activation_target=1,activation_error='Event delivery could not connect.' WHERE id='flow-event'").run();
  const event=nodes(getFlow(f.userId,f.trading.id)).find((n:any)=>n.kind==='event');assert.equal(event.state,'error');assert.match(event.lastError,/could not connect/);
  db.prepare("UPDATE routines SET enabled=1,activation_target=NULL,activation_error=NULL WHERE id='flow-event'").run();
  db.prepare("UPDATE routines SET checks=? WHERE id='flow-cron'").run(JSON.stringify([{source:'app_new',toolSlug:'NOTION_SEARCH',connectionId:'fixture-private-reference'}]));
  insert('routine_check_state',{user_id:f.userId,routine_id:'flow-cron',failures:1,next_check_at:f.time+100000,last_checked_at:f.time,last_error:'Source temporarily unavailable.',updated_at:f.time});
  insert('routine_check_ticks',{id:'flow-tick',user_id:f.userId,bot_id:f.trading.id,routine_id:'flow-cron',checked_at:f.time-1000,local_day:'2026-12-07',outcome:'unchanged'});
  const model=getFlow(f.userId,f.trading.id);
  assert.ok(nodes(model).some((n:any)=>n.kind==='watch'&&n.state==='error'));
  assert.ok(lane(model,'sources').nodes.some((n:any)=>n.label==='Notion'&&n.lastIngest===f.time-1000));
  assert.ok(lane(model,'inputs').nodes.some((n:any)=>n.label==='Notion'&&n.detail==='not connected'));
  assert.doesNotMatch(JSON.stringify(model),/fixture-private-reference/);
  db.prepare("UPDATE routines SET checks=NULL WHERE id='flow-cron'").run();
});

test('check-ins belong only to the assigned primary bot, with actual slot history',async()=>{
  const {getCheckins}=await import('../server/src/proactive.js');getCheckins(f.userId);
  insert('proactivity',{user_id:f.userId,enabled:1,times:'["09:00"]',timezone:'UTC',updated_at:f.time});
  insert('agent_jobs',{id:'checkin-job',user_id:f.userId,bot_id:f.quinn.id,trigger:'{"type":"system","proactiveSlotKey":"fixture"}',state:'completed',created_at:f.time-1000});
  insert('proactive_due_slots',{user_id:f.userId,slot_key:'fixture',status:'admitted',job_id:'checkin-job',created_at:f.time-1000,admitted_at:f.time});
  const q=buildFlowModel(at(f.quinn.id)),t=buildFlowModel(at(f.trading.id));
  assert.equal(nodes(q).find((n:any)=>n.kind==='watch').lastRun,f.time);
  assert.ok(nodes(q).find((n:any)=>n.kind==='watch').nextRun>f.time);
  assert.ok(!nodes(t).some((n:any)=>n.id.includes('checkins')));
  db.prepare('DELETE FROM proactivity WHERE user_id=?').run(f.userId);
});

test('message trigger and sent channels are tied to this bot, and empty outputs stay empty',()=>{
  insert('messaging_prefs',{user_id:f.userId,active_bot_id:f.trading.id});
  insert('messaging_links',{user_id:f.userId,channel:'sms',transport:'fixture',status:'connected',created_at:f.time,updated_at:f.time});
  insert('messaging_messages',{user_id:f.userId,bot_id:f.trading.id,channel:'sms',kind:'message',status:'sent',created_at:f.time});
  const t=getFlow(f.userId,f.trading.id),q=getFlow(f.userId,f.quinn.id);
  assert.match(nodes(t).find((n:any)=>n.kind==='message').detail,/sms/);
  assert.equal(nodes(q).find((n:any)=>n.kind==='message').detail,'Chat');
  assert.ok(nodes(t).some((n:any)=>n.kind==='message_out'&&n.label==='sms messages'));
  assert.ok(!nodes(q).some((n:any)=>n.kind==='message_out'));
});

test('learning reviews, proposals and promotions are bot scoped and redacted',()=>{
  insert('knowledge_learning_reviews',{id:'learning-review',user_id:f.userId,bot_id:f.trading.id,job_id:'flow-job',status:'failed',reason:'review',review_memory:1,review_skills:1,model:'fixture',provider:'direct',settings_revision:'1',foreground_epoch:1,generation:1,snapshot:'{}',source_snapshot:'{}',settings:'{}',created_at:f.time,finished_at:f.time+1,error:'Service refused the request: password=private-fixture-value'});
  insert('knowledge_skill_evaluations',{id:'skill-evaluation',bot_id:f.trading.id,proposal_id:'flow-proposal',candidate_hash:'fixture',source_hash:'fixture',base_hash:'fixture',policy_revision:1,settings_revision:'1',evaluator:'fixture',status:'passed',reason:'fixture',results:'{}',created_at:f.time});
  insert('knowledge_skill_promotions',{id:'skill-promotion',bot_id:f.trading.id,skill_id:'flow-skill',proposal_id:'flow-proposal',evaluation_id:'skill-evaluation',revision:3,policy_revision:1,actor:'user',rollback:'{}',created_at:f.time});
  const t=getFlow(f.userId,f.trading.id),q=getFlow(f.userId,f.quinn.id),learn=nodes(t).find((n:any)=>n.kind==='learning');
  assert.equal(learn.state,'error');assert.match(learn.lastError,/\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(t),/private-fixture-value/);
  assert.match(learn.facts.find((x:any)=>x.label==='Last promoted skill').value,/Strategy validation/);
  assert.equal(nodes(q).find((n:any)=>n.kind==='learning').facts.find((x:any)=>x.label==='Last promoted skill').value,'None');
});

test('every empty lane has plain copy; all nodes carry runtime slots; activity events paginate at equal times',async()=>{
  const model=getFlow('flow-other',f.foreign.id);
  for(const l of model.lanes) if(!l.nodes.length) assert.ok(l.emptyText);
  for(const n of nodes(model)) for(const key of ['state','lastRun','nextRun','lastError']) assert.ok(Object.hasOwn(n,key),key);
  const {appendRow}=await import('../server/src/store.js');
  for(let i=0;i<4;i++) appendRow(f.trading.id,'tool-call',{type:'tool-call',callId:`page-${i}`,name:'shell',args:{command:'true'},status:'done',jobId:'flow-job'});
  db.prepare('UPDATE activity_events SET created_at=? WHERE bot_id=?').run(f.time,f.trading.id);
  const url=`/bots/${f.trading.id}/runs?limit=2`,seen=new Set();let before:any;
  do { const result=await (await activityApi.request(`${url}${before?`&eventBefore=${before}`:''}`,{headers:cookie()})).json();
    for(const e of result.events){assert.ok(!seen.has(e.id));seen.add(e.id);assert.equal(e.botId,f.trading.id);}before=result.nextEvent;
  } while(before);
  assert.equal(seen.size,(db.prepare('SELECT count(*) n FROM activity_events WHERE bot_id=?').get(f.trading.id) as any).n);
});

test('pending occurrences and promised followups use the active scheduler definition',()=>{
  process.env.SWARM_FLAG_ROUTINE_OCCURRENCES='on';process.env.SWARM_FLAG_ROUTINE_FOLLOWUPS='on';
  const rev=(db.prepare("SELECT revision FROM routines WHERE id='flow-cron'").get() as any).revision;
  insert('routine_occurrences',{user_id:f.userId,routine_id:'flow-cron',occurrence_key:'future',scheduled_at:f.time+600000,definition_rev:rev,status:'pending',created_at:f.time});
  insert('routine_followups',{user_id:f.userId,routine_id:'flow-cron',source_run_id:'flow-run',occurrence_key:'followup',due_at:f.time+300000,in_minutes:5,chain:1,local_day:'2026-12-07',definition_rev:rev,status:'waiting',created_at:f.time});
  assert.equal(nodes(buildFlowModel(at(f.trading.id))).find((n:any)=>n.kind==='routine').nextRun,f.time+300000);
  db.prepare("UPDATE routine_followups SET status='completed'").run();
  assert.equal(nodes(buildFlowModel(at(f.trading.id))).find((n:any)=>n.kind==='routine').nextRun,f.time+600000);
  db.prepare("UPDATE routine_occurrences SET status='missed',reason='No capacity for this occurrence.'").run();
  const cron=nodes(buildFlowModel(at(f.trading.id))).find((n:any)=>n.kind==='routine');assert.equal(cron.state,'attention');assert.equal(cron.lastStatus,'missed');
  delete process.env.SWARM_FLAG_ROUTINE_OCCURRENCES;delete process.env.SWARM_FLAG_ROUTINE_FOLLOWUPS;
});

test('routine prompt and setup edits invalidate a previously fresh agent summary',()=>{
  const old=readFlowInputs(f.userId,f.trading.id), summary={steps:[{label:'Previous workflow'}]};
  db.prepare("UPDATE routines SET prompt=prompt||' Verify all results.' WHERE id='flow-cron'").run();
  const next=readFlowInputs(f.userId,f.trading.id);
  assert.notEqual(stepHash(next),stepHash(old));
  assert.equal(buildFlowModel(next,{version:1,generatedAt:f.time,summary,summaryHash:stepHash(old)}).source,'auto');
});

test('real output files, reports, deliveries and tasks retain provenance; no purpose output',()=>{
  const model=getFlow(f.userId,f.trading.id),out=lane(model,'outputs').nodes;
  assert.ok(out.some((n:any)=>n.label==='strategy-report.md'&&n.lastRun===f.time-3000000));
  assert.ok(out.some((n:any)=>n.kind==='delivery'&&n.detail==='delivered'));
  assert.ok(out.some((n:any)=>n.kind==='task'&&n.detail==='1 task'));
  assert.ok(!out.some((n:any)=>n.label===model.purpose));
});

test('handoff counts, coordination directions, loop state and real run reports stay bot scoped',()=>{
  insert('run_outputs',{id:'flow-output',user_id:f.userId,bot_id:f.trading.id,source:'message',status:'final',title:'Strategy review',summary:'Saved report',manifest:'[{"kind":"text"}]',provenance:'{}',content_hash:'fixture',created_at:f.time});
  insert('handoffs',{id:'flow-handoff',user_id:f.userId,from_bot_id:f.trading.id,to_bot_id:f.quinn.id,source_output_id:'flow-output',initiated_by:'user',instruction:'Review',status:'failed',reason:'Review could not finish.',idempotency_key:'fixture',fingerprint:'fixture',created_at:f.time,updated_at:f.time});
  for(const kind of ['request','result']) insert('coordination_requests',{id:`coord-${kind}`,user_id:f.userId,from_bot_id:f.trading.id,to_bot_id:f.quinn.id,text:'Review',kind,status:'completed',correlation_id:'fixture',depth:1,idempotency_key:kind,created_at:f.time,updated_at:f.time});
  insert('loops',{id:'flow-loop',user_id:f.userId,owner_bot_id:f.trading.id,name:'Strategy loop',spec:JSON.stringify({steps:[{botId:f.trading.id}]}),status:'paused',initiated_by:'user',idempotency_key:'fixture',created_at:f.time,updated_at:f.time});
  const t=buildFlowModel(at(f.trading.id)),q=buildFlowModel(at(f.quinn.id));
  assert.equal(nodes(t).find((n:any)=>n.kind==='handoff_to').detail,'1 handoffs in 30 days');
  assert.equal(nodes(t).find((n:any)=>n.kind==='handoff_to').lastError,'Review could not finish.');
  assert.equal(nodes(t).find((n:any)=>n.kind==='loop').state,'paused');assert.ok(!nodes(q).some((n:any)=>n.kind==='loop'));
  assert.ok(nodes(t).some((n:any)=>n.label==='Coordination sent'&&n.detail==='1 requests, 1 reports'));
  assert.ok(nodes(q).some((n:any)=>n.label==='Coordination received'));
  assert.ok(lane(t,'outputs').nodes.some((n:any)=>n.label==='Strategy review'&&n.kind==='report'));
});

test('setup exclusions are not integrations, and response text redacts connection references',async()=>{
  const prior=JSON.parse((db.prepare('SELECT brief FROM bot_setups WHERE bot_id=?').get(f.trading.id) as any).brief);
  db.prepare('UPDATE bot_setups SET brief=? WHERE bot_id=?').run(JSON.stringify({...prior,out_of_scope:['Gmail inbox management']}),f.trading.id);
  assert.ok(!readFlowInputs(f.userId,f.trading.id).apps.some(a=>a.id==='gmail'));
  const {safeText}=await import('../server/src/flow/facts.js');
  assert.doesNotMatch(safeText('Failed: "connection_id":"private-reference" password=private-value'),/private-reference|private-value/);
});

test('app discovery and excluded or ambiguous prose are not evidence of an app being used',async()=>{
  const {appendRow}=await import('../server/src/store.js');
  appendRow(f.quinn.id,'tool-call',{type:'tool-call',callId:'app-discovery',name:'SWARM_APPS_SEARCH',args:{toolkit:'gmail',query:'send'},status:'done'});
  assert.equal(readFlowInputs(f.userId,f.quinn.id).apps.length,0);
  assert.deepEqual(referencedToolkits('Do not use Gmail. Use GitHub. Fit a linear regression to the market outlook.'),['github']);
  assert.deepEqual(referencedToolkits('Use Linear to track work. Search with SWARM_APPS_SEARCH.'),['linear']);
});
