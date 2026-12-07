import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {test,after} from 'node:test';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'activation-operator-'));
Object.assign(process.env,{NODE_ENV:'test',SWARM_ROLE:'standalone',SWARM_NO_SCHEDULER:'1',DB_PATH:path.join(root,'db'),FILES_DIR:path.join(root,'files'),SESSION_SECRET:'activation-fixture',COMPOSIO_API_KEY:'',COMPUTER_PROVIDER:'local'});
for(const key of Object.keys(process.env))if(key.startsWith('SWARM_FLAG_'))delete process.env[key];
const {db}=await import('../server/src/db.js');
await import('../server/src/db-config.js');
await import('../server/src/routines.js');
await import('../server/src/computers/job-notify.js');
await import('../server/src/agent/waits.js');
const {setOverride,flagMode}=await import('../server/src/lib/flags.js');
const service=await import('../server/src/ops/activation.js');
const {startActivationOperator}=await import('../server/src/ops/activation-server.js');
const {activationRequest}=await import('../server/src/ops/activation-cli.js');
const {ACTIVATION_FLAG_NAMES,FLAG_METADATA}=await import('../server/src/lib/flag-metadata.js');
for(const id of ['operator-one','operator-two'])db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id,`${id}@example.test`,id,Date.now());
service.initializeActivationLedger();
// C's additive reset-ledger contract, in this isolated fixture only. Production inspect never creates it.
const {addColumn}=await import('../server/src/db.js');
addColumn('routines','limit_cleared_through','INTEGER');
addColumn('bots','plan_account_ref','TEXT');
db.exec('CREATE TABLE IF NOT EXISTS routine_limit_resets (user_id TEXT NOT NULL REFERENCES users(id), provider TEXT NOT NULL, account_ref TEXT NOT NULL, cleared_at INTEGER NOT NULL, resets_at INTEGER, PRIMARY KEY(user_id,provider,account_ref,cleared_at))');
const allOn=Object.fromEntries(ACTIVATION_FLAG_NAMES.map(name=>[name,'on']));
const ids=['operator-one','operator-two'];
const plan=(changes:Record<string,string>=allOn)=>service.planActivation({accounts:ids,changes,reason:'isolated activation fixture'});
after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});

let occurrenceFixtureId=0;
async function admittedOccurrence() {
 const {createBot}=await import('../server/src/bots.js');
 const routines=await import('../server/src/routines.js');
 const jobs=await import('../server/src/agent/jobs.js');
 const user=`operator-occurrence-${++occurrenceFixtureId}`, routine=`${user}-routine`, time=Date.now();
 db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user,`${user}@example.test`,user,time);
 const bot=createBot(user,{name:'Occurrence rollback fixture'}).id;
 setOverride(user,'routine_occurrences','on');setOverride(user,'turn_retry','off');
 const operation=service.planActivation({accounts:[user],changes:{turn_retry:'on'},reason:'occurrence rollback fixture'});
 service.applyActivation(operation);
 routines.initRoutines((botId,trigger)=>jobs.acceptJob(botId,trigger).id);
 db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,discovered_through) VALUES(?,?,'Review','fixture','* * * * *','UTC',1,?,?)").run(routine,bot,time-60000,time-60000);
 routines.scanRoutineOccurrences(time);
 const run=db.prepare('SELECT id,job_id FROM routine_executions WHERE routine_id=?').get(routine) as {id:string;job_id:string};
 assert.ok(run?.job_id,'the production scheduler must admit a durable job');
 return {user,routine,bot,run,operation,finish:()=>{
  assert.equal(jobs.beginJob(run.job_id),true);
  routines.onJobStarted({jobId:run.job_id,botId:bot});
  jobs.finishJob(run.job_id,true);
  routines.onJobFinished({jobId:run.job_id,botId:bot,status:'completed'});
 },cleanup:()=>{routines.unscheduleRoutine(routine);db.prepare('DELETE FROM users WHERE id=?').run(user);}};
}

test('completed occurrence permits rollback without deleting its admission history',async()=>{
 const f=await admittedOccurrence();
 try {
  assert.equal(service.inspectActivation([f.user]).accounts[0].pending.occurrences,1);
  assert.throws(()=>service.revertActivation({id:f.operation.id,reason:'still queued'}),/pending work/);
  f.finish();
  const history=db.prepare('SELECT * FROM routine_occurrences WHERE routine_id=?').all(f.routine);
  assert.equal((history[0] as any).status,'admitted');
  assert.ok(Object.values(service.inspectActivation([f.user]).accounts[0].pending).every(value=>value===0));
  assert.equal(service.revertActivation({id:f.operation.id,reason:'completed work'}).status,'reverted');
  assert.equal(flagMode('turn_retry',f.user),'off');
  assert.deepEqual(db.prepare('SELECT * FROM routine_occurrences WHERE routine_id=?').all(f.routine),history);
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(f.run.job_id) as any).state,'completed');
 }finally {f.cleanup();}
});

test('pending occurrences and missing, mismatched or unsettled lineage still prevent rollback',async()=>{
 const f=await admittedOccurrence();
 try {
  f.finish();
  const cases:[string,()=>void][]=[
   ['pending ledger',()=>db.prepare("UPDATE routine_occurrences SET status='pending' WHERE routine_id=?").run(f.routine)],
   ['missing run reference',()=>db.prepare('UPDATE routine_occurrences SET run_id=NULL WHERE routine_id=?').run(f.routine)],
   ['missing run',()=>db.prepare('DELETE FROM routine_executions WHERE id=?').run(f.run.id)],
   ['foreign run owner',()=>db.prepare('UPDATE routine_executions SET user_id=? WHERE id=?').run(ids[1],f.run.id)],
   ['different routine',()=>db.prepare("UPDATE routine_executions SET routine_id='another-routine' WHERE id=?").run(f.run.id)],
   ['different occurrence',()=>db.prepare("UPDATE routine_executions SET occurrence_key='another-slot' WHERE id=?").run(f.run.id)],
   ['different revision',()=>db.prepare('UPDATE routine_executions SET definition_rev=definition_rev+1 WHERE id=?').run(f.run.id)],
   ['missing finish receipt',()=>db.prepare('UPDATE routine_executions SET finished_at=NULL WHERE id=?').run(f.run.id)],
   ...['queued','running','waiting','unknown'].map(status=>[`${status} run`,()=>db.prepare('UPDATE routine_executions SET status=? WHERE id=?').run(status,f.run.id)] as [string,()=>void]),
   ['missing bound job',()=>db.prepare('DELETE FROM agent_jobs WHERE id=?').run(f.run.job_id)],
   ['missing binding',()=>db.prepare('DELETE FROM routine_execution_jobs WHERE job_id=?').run(f.run.job_id)],
   ['foreign job owner',()=>db.prepare('UPDATE agent_jobs SET user_id=? WHERE id=?').run(ids[1],f.run.job_id)],
   ['uncertain job',()=>db.prepare("UPDATE agent_jobs SET state='uncertain' WHERE id=?").run(f.run.job_id)],
   ['unfinished job receipt',()=>db.prepare('UPDATE agent_jobs SET finished_at=NULL WHERE id=?').run(f.run.job_id)],
  ];
  for(const [label,mutate] of cases) {
   db.exec('SAVEPOINT occurrence_review');
   try {
    mutate();
    assert.equal(service.inspectActivation([f.user]).accounts[0].pending.occurrences,1,label);
    assert.throws(()=>service.revertActivation({id:f.operation.id,reason:label}),/pending work/,label);
    assert.equal(flagMode('turn_retry',f.user),'on',label);
    assert.equal((db.prepare('SELECT status FROM feature_activation_operations WHERE id=?').get(f.operation.id) as any).status,'applied',label);
   }finally {db.exec('ROLLBACK TO occurrence_review; RELEASE occurrence_review');}
  }
  db.exec('SAVEPOINT occurrence_schema');
  try {
   db.exec('ALTER TABLE routine_execution_jobs RENAME TO unavailable_execution_jobs');
   assert.equal(service.inspectActivation([f.user]).accounts[0].pending.occurrences,null);
   assert.throws(()=>service.revertActivation({id:f.operation.id,reason:'missing lineage schema'}),/pending work/);
  }finally {db.exec('ROLLBACK TO occurrence_schema; RELEASE occurrence_schema');}
  assert.equal(service.inspectActivation([f.user]).accounts[0].pending.occurrences,0);
  assert.equal(service.revertActivation({id:f.operation.id,reason:'restored settled lineage'}).status,'reverted');
 }finally {f.cleanup();}
});

test('inspect shows process environment, account precedence, four explicit kinds and missing push readiness',()=>{
 process.env.SWARM_FLAG_TURN_RETRY='log'; setOverride(ids[0],'turn_retry','on');
 const state=service.inspectActivation(ids);
 assert.equal(state.accounts[0].flags.find(f=>f.name==='turn_retry')!.effective,'on');
 assert.equal(state.accounts[1].flags.find(f=>f.name==='turn_retry')!.effective,'log');
 assert.equal(state.accounts[0].flags.filter(f=>f.name.startsWith('stop_gates_')).length,4);
 assert.equal(state.accounts[0].flags.find(f=>f.name==='remote_push')!.dependencies.find(d=>d.name==='apns_sender')!.ready,false);
 setOverride(ids[0],'turn_retry',null);delete process.env.SWARM_FLAG_TURN_RETRY;
});
test('plan/apply/replay/revert preserve exact before values, isolation, and audit ledger',()=>{
 setOverride(ids[0],'turn_retry','log');
 const p=plan();assert.equal(p.before.accounts[0].flags.find(f=>f.name==='turn_retry')!.account,'log');
 const applied=service.applyActivation(p);assert.equal(applied.replay,false);
 for(const id of ids)for(const name of ACTIVATION_FLAG_NAMES)assert.equal(flagMode(name,id),'on');
 assert.equal(service.applyActivation(p).replay,true);
 assert.equal(service.revertActivation({id:p.id,reason:'fixture restoration'}).replay,false);
 assert.equal(flagMode('turn_retry',ids[0]),'log');
 assert.equal(service.revertActivation({id:p.id,reason:'fixture replay'}).replay,true);
 assert.equal((db.prepare('SELECT count(*) AS n FROM feature_activation_events WHERE operation_id=?').get(p.id) as any).n,3);
 setOverride(ids[0],'turn_retry',null);
});
test('tampered plan and changed process environment or account settings are rejected before any mutation',()=>{
 const p=plan();assert.throws(()=>service.applyActivation({...p,reason:'edited'}),/modified/);
 const planFile=path.join(root,'stale-process-plan.json');fs.writeFileSync(planFile,JSON.stringify(p),{mode:0o600});
 const restarted=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',`import fs from 'node:fs'; const {applyActivation}=await import('./server/src/ops/activation.ts'); applyActivation(JSON.parse(fs.readFileSync(process.argv[1],'utf8')));`,planFile],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env},encoding:'utf8'});
 assert.notEqual(restarted.status,0);assert.match(restarted.stderr,/Stale plan/);
 process.env.SWARM_FLAG_TURN_RETRY='off';assert.throws(()=>service.applyActivation(p),/Stale plan/);delete process.env.SWARM_FLAG_TURN_RETRY;
 const q=plan();setOverride(ids[1],'job_notify','log');assert.throws(()=>service.applyActivation(q),/Stale plan/);
 assert.equal(flagMode('job_notify',ids[1]),'log');setOverride(ids[1],'job_notify',null);
});
test('explicit accounts and only known technical flags are accepted; dependencies cannot be stranded',()=>{
 assert.throws(()=>service.planActivation({accounts:[],changes:allOn,reason:'x'}),/explicit accounts/);
 assert.throws(()=>service.planActivation({accounts:['missing'],changes:allOn,reason:'x'}),/Unknown account/);
 assert.throws(()=>plan({DEV_LOGIN:'on'}),/technical/);
 assert.throws(()=>plan({...allOn,bot_waits:'off'}),/Dependency/);
});
test('revert retains pending promises and refuses changed source settings',()=>{
 for(const id of ids)for(const name of ACTIVATION_FLAG_NAMES)if(name!=='boot')setOverride(id,name,'off');
 const p=plan();service.applyActivation(p);
 db.prepare("INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES ('activation-bot',?,'fixture',?,?)").run(ids[0],Date.now(),Date.now());
 db.prepare("INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,status,next_check_at,expires_at,created_at) VALUES ('accepted',?,'activation-bot','time','{}','waiting',?,?,?)").run(ids[0],Date.now()+3600000,Date.now()+7200000,Date.now());
 assert.throws(()=>service.revertActivation({id:p.id,reason:'fixture'}),/pending work/);
 assert.equal((db.prepare("SELECT status FROM bot_waits WHERE id='accepted'").get() as any).status,'waiting');
 db.prepare("DELETE FROM bot_waits WHERE id='accepted'").run();
 db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES ('activation-routine','activation-bot','fixture','fixture','0 9 * * *',?)").run(Date.now());
 for(const status of ['waiting','queued']) {
  db.prepare("INSERT INTO routine_followups(user_id,routine_id,source_run_id,occurrence_key,due_at,in_minutes,chain,local_day,definition_rev,status,created_at) VALUES (?,'activation-routine','accepted-followup','again:fixture',?,60,1,'2026-12-07',1,?,?)").run(ids[0],Date.now()+3600000,status,Date.now());
  assert.equal(service.inspectActivation([ids[0]]).accounts[0].pending.followups,1);
  assert.throws(()=>service.revertActivation({id:p.id,reason:'preserve accepted followup'}),/pending work/);
  assert.equal((db.prepare("SELECT status FROM routine_followups WHERE source_run_id='accepted-followup'").get() as any).status,status);
  db.prepare("DELETE FROM routine_followups WHERE source_run_id='accepted-followup'").run();
 }
 db.prepare("UPDATE routines SET schedule='limit:claude:every',created_at=? WHERE id='activation-routine'").run(Date.now()-10000);
 db.prepare("INSERT INTO routine_limit_resets VALUES (?,'claude','default',?,?)").run(ids[0],Date.now()-1000,Date.now()-1000);
 assert.equal(service.inspectActivation([ids[0]]).accounts[0].pending.limitResetIntents,1);
 assert.throws(()=>service.revertActivation({id:p.id,reason:'preserve reset intent'}),/pending work/);
 db.prepare("UPDATE routines SET limit_cleared_through=? WHERE id='activation-routine'").run(Date.now());
 assert.equal(service.inspectActivation([ids[0]]).accounts[0].pending.limitResetIntents,0);
 setOverride(ids[1],'turn_retry','log');assert.throws(()=>service.revertActivation({id:p.id,reason:'fixture'}),/Stale revert/);
 for(const id of ids)for(const name of ACTIVATION_FLAG_NAMES)setOverride(id,name,null);
});
test('verify refuses missing inventory, stale release, incomplete targets, absent dependencies and fake receipts',()=>{
 const state=service.inspectActivation(ids);
 const result=service.verifyActivation({accounts:ids,manifest:FLAG_METADATA,expected:state.runtime,requiredAccounts:[...ids,'not-yet-rolled'],receipts:[]});
 assert.equal(result.ok,false);
 assert.ok(result.failures.some(f=>f.includes('identity')));
 assert.ok(result.failures.some(f=>f.includes('rollout targets')));
 assert.ok(result.failures.some(f=>f.includes('behavior')));
 const bad=service.verifyActivation({accounts:ids,manifest:{...FLAG_METADATA,productFlags:[]},expected:state.runtime,requiredAccounts:ids,receipts:[]});
 assert.ok(bad.failures.some(f=>f.includes('Manifest')));
});
test('verify requires exact current runtime and live receipts even when every effective mode is on',()=>{
 const state=service.inspectActivation(ids);
 Object.assign(state.runtime,{revision:'a'.repeat(40),image:'registry.fixture.invalid/app@sha256:'+ 'b'.repeat(64),frontendSha256:'c'.repeat(64),serverSha256:'d'.repeat(64)});
 for(const row of state.accounts){for(const flag of row.flags){flag.effective='on';for(const dep of flag.dependencies)dep.ready=true;}row.nonRegistry.schedulerStarted=true;Object.assign(row.nonRegistry.environment,{UI_CUSTOMIZATION:'on',UI_ADAPT:'on',UI_AGENT_WIDGETS:'on'});}
 const features=[...ACTIVATION_FLAG_NAMES,...FLAG_METADATA.additionalCapabilities.filter(row=>row.activationRequired!==false).map(row=>row.feature)];
 const receipts=ids.flatMap(account=>features.map(feature=>({account,feature,status:'verified',evidence:'fixture only, never a production receipt',verifiedAt:new Date().toISOString(),runtime:state.runtime,source:'live' as const,dependenciesVerified:true})));
 const input={accounts:ids,manifest:FLAG_METADATA,expected:state.runtime,requiredAccounts:ids,receipts};
 assert.equal(service.verifyActivationState(state,input).ok,true);
 assert.equal(service.verifyActivationState(state,{...input,expected:{...state.runtime,image:'registry.fixture.invalid/app:latest'}}).ok,false);
 assert.equal(service.verifyActivationState(state,{...input,receipts:receipts.filter(r=>r.feature!=='learning_reviews')}).ok,false);
 assert.equal(service.verifyActivationState(state,{...input,manifest:{...FLAG_METADATA,additionalCapabilities:[]}}).ok,false);
 assert.equal(service.verifyActivationState(state,{...input,receipts:receipts.slice(1)}).ok,false);
 assert.equal(service.verifyActivationState(state,{...input,expected:{...state.runtime,revision:'e'.repeat(40)}}).ok,false);
 const invalid=structuredClone(input);invalid.receipts[0].runtime.instance='old-process';
 assert.equal(service.verifyActivationState(state,invalid).ok,false);
 const fake=structuredClone(input);fake.receipts[0].source='fixture' as any;
 assert.equal(service.verifyActivationState(state,fake).ok,false);
});
test('UI capability inspection preserves explicit choices and approval policy across activation',()=>{
 db.prepare("INSERT INTO account_preferences(user_id,ui_custom_enabled,ui_adapt,ui_agent_widgets,ui_agent_apply,updated_at) VALUES (?,0,0,0,'ask',?) ON CONFLICT(user_id) DO UPDATE SET ui_custom_enabled=0,ui_adapt=0,ui_agent_widgets=0,ui_agent_apply='ask'").run(ids[0],Date.now());
 Object.assign(process.env,{UI_CUSTOMIZATION:'on',UI_ADAPT:'on',UI_AGENT_WIDGETS:'on'});
 const p=plan();service.applyActivation(p);
 const rows=service.inspectActivation(ids).accounts;
 assert.equal(rows[0].nonRegistry.uiCustomization,false);assert.equal(rows[0].nonRegistry.uiAdapt,false);assert.equal(rows[0].nonRegistry.uiAgentWidgets,false);assert.equal(rows[0].nonRegistry.uiAgentApply,'ask');
 assert.equal(rows[1].nonRegistry.uiCustomization,true);assert.equal(rows[1].nonRegistry.uiAdapt,true);assert.equal(rows[1].nonRegistry.uiAgentWidgets,true);
 service.revertActivation({id:p.id,reason:'restore fixture'});
 db.prepare('DELETE FROM account_preferences WHERE user_id=?').run(ids[0]);
 for(const key of ['UI_CUSTOMIZATION','UI_ADAPT','UI_AGENT_WIDGETS'])delete process.env[key];
});
test('owner-only Unix socket serves actual process state and CLI never reads a second database',async()=>{
 const socket=path.join(root,'operator','activation.sock');
 const server=await startActivationOperator(socket);assert.ok(server);
 try {
  assert.equal(fs.statSync(socket).mode & 0o777,0o600);
  process.env.SWARM_FLAG_TURN_RETRY='log';
  const response=await activationRequest(socket,{command:'inspect',accounts:[ids[0]]});
  assert.equal(response.accounts[0].flags.find((f:any)=>f.name==='turn_retry').effective,'log');
  const cli=await promisify(execFile)(process.execPath,['--import','tsx','server/src/ops/activation-cli.ts','inspect','--socket',socket,'--accounts',ids[0]],{cwd:path.resolve(import.meta.dirname,'..'),env:{PATH:process.env.PATH,SWARM_FLAG_TURN_RETRY:'off',DB_PATH:'/inaccessible/should-not-open.db'}});
  assert.equal(JSON.parse(cli.stdout).accounts[0].flags.find((f:any)=>f.name==='turn_retry').effective,'log','inspect must use serving environment, not CLI environment');
  const file=path.join(root,'plan.json');
  await promisify(execFile)(process.execPath,['--import','tsx','server/src/ops/activation-cli.ts','plan','--socket',socket,'--accounts',ids[0],'--reason','private fixture','--output',file],{cwd:path.resolve(import.meta.dirname,'..'),env:{PATH:process.env.PATH}});
  assert.equal(fs.statSync(file).mode&0o777,0o400);
  await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx','server/src/ops/activation-cli.ts','plan','--socket',socket,'--accounts',ids[0],'--reason','private fixture','--output',file],{cwd:path.resolve(import.meta.dirname,'..'),env:{PATH:process.env.PATH}}),/overwrite/);
  const expected=path.join(root,'expected.json'),targets=path.join(root,'targets.json'),receipts=path.join(root,'receipts.json');
  fs.writeFileSync(expected,JSON.stringify(response.runtime));fs.writeFileSync(targets,JSON.stringify([ids[0]]));fs.writeFileSync(receipts,'[]');
  await assert.rejects(promisify(execFile)(process.execPath,['--import','tsx','server/src/ops/activation-cli.ts','verify','--socket',socket,'--accounts',ids[0],'--expected',expected,'--targets',targets,'--receipts',receipts],{cwd:path.resolve(import.meta.dirname,'..'),env:{PATH:process.env.PATH}}), (error:any)=>error.code===1 && JSON.parse(error.stdout).ok===false);
  await assert.rejects(startActivationOperator(socket),/already serving/);
  await assert.rejects(activationRequest(socket,{command:'inspect',accounts:['foreign']}),/Unknown account/);
  // Metadata preload is safe even when the database path is unusable.
  const child=spawnSync(process.execPath,['--require','./tests/with-all-flags.cjs','-e','console.log(process.env.SWARM_FLAG_TURN_RETRY)'],{cwd:path.resolve(import.meta.dirname,'..'),env:{PATH:process.env.PATH,DB_PATH:'/does-not-exist/no.db',SWARM_FLAG_TURN_RETRY:'off'},encoding:'utf8'});
  assert.equal(child.status,0);assert.equal(child.stdout.trim(),'off');
 }finally {delete process.env.SWARM_FLAG_TURN_RETRY;await new Promise<void>((resolve,reject)=>server!.close(e=>e?reject(e):resolve()));}
});
test('held-account fence permits process diagnostics but still protects account overrides',async()=>{
 const {holdLegacyDatabase}=await import('../server/src/platform/legacy-database-fence.js');
 const user='usr_activation_held';
 db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user,'held@example.test','fixture',Date.now());
 holdLegacyDatabase(db,user,'activation-fixture-migration','1');
 assert.throws(()=>setOverride(user,'turn_retry','on'),/held|migration/i);
 assert.doesNotThrow(()=>db.prepare('INSERT INTO boot_heartbeats(singleton,boot_id,started_at,heartbeat_at) VALUES (1,?,?,?)').run('fixture-boot',Date.now(),Date.now()));
 assert.doesNotThrow(()=>service.planActivation({accounts:[ids[0]],changes:allOn,reason:'unheld fixture'}));
});
