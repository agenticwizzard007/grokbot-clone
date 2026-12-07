import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {remoteTestVm,startProbe,runProbe,probeDiagnostics} from '../../scripts/browser-latency-probe.mjs';

function fixture(t,initial='suspended') {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'probe-remote-'));
  const db=new Database(path.join(root,'test.db'));
  db.exec('CREATE TABLE vms(user_id TEXT, driver TEXT, ext_id TEXT)');
  db.prepare('INSERT INTO vms VALUES (?,?,?)').run('probe-user','fly','fixture-machine');db.close();
  const values={DB_PATH:path.join(root,'test.db'),SWARM_BROWSER_PROBE_USERS:'probe-user',FLY_PRIVATE_IP:'::1',FLY_API_TOKEN:'fixture-api-secret',FLY_VM_APP:'fixture-app',FLY_API_BASE:'http://fixture.invalid'};
  const saved={...process.env}; Object.assign(process.env,values);
  t.after(()=>{for(const k of Object.keys(process.env)) if(!(k in saved)) delete process.env[k];Object.assign(process.env,saved);fs.rmSync(root,{recursive:true,force:true});});
  const f={state:initial,requests:[],failStart:false,failExec:false,failCleanup:false};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const route=new URL(url).pathname.split('/').at(-1);
    const body=options.body ? JSON.parse(options.body) : undefined;
    f.requests.push({route,body});
    if(route==='start') {f.state='started';if(f.failStart) return new Response('',{status:503});}
    if(route==='suspend') f.state='suspended';
    if(route==='stop') f.state='stopped';
    if(route==='exec') {
      assert.equal(f.state,'started','wake completes before remote launch or cleanup');
      const script=body.command[2];
      if(script.includes('tail -c')) return Response.json({exit_code:0,stdout:'connect EHOSTUNREACH fdaa::1\nswc_do_not_log fixture-api-secret',stderr:'remote stderr'});
      if(f.failExec && script.includes('nohup')) return Response.json({exit_code:1,stderr:'Cannot find module /opt/swarm/companion.mjs',stdout:''});
      if(f.failCleanup && script.includes('process.kill')) return Response.json({exit_code:1,stderr:'cleanup failure',stdout:''});
      return Response.json({exit_code:0,stdout:'',stderr:''});
    }
    return Response.json({state:f.state,config:{metadata:{swarm_user:'probe-user'}}});
  });
  return {...f, get stateNow(){return f.state;},control:f,root,values};
}

test('failure during wake restores a VM even if start succeeded before its API error',async t=>{
  const f=fixture(t);f.control.failStart=true;
  await assert.rejects(remoteTestVm('probe-user'),/HTTP 503/);
  assert.equal(f.stateNow,'suspended');
  assert.equal(fs.existsSync(path.join(f.root,'browser-latency-probes/probe-user.json')),false);
});

test('launch errors include stderr and restore the suspended VM despite cleanup failure',async t=>{
  const f=fixture(t); f.control.failExec=true;f.control.failCleanup=true;
  const remote=await remoteTestVm('probe-user');
  await assert.rejects(remote.launch({url:'http://[::1]:1234',token:'fixture-pairing',runId:'swarm-browser-probe-fixture'}),/Cannot find module/);
  await assert.rejects(remote.close(),/cleanup failure/);
  assert.equal(f.stateNow,'suspended');
  assert.equal(fs.existsSync(path.join(f.root,'browser-latency-probes/probe-user.json')),false);
});

test('successful runs restore stopped, suspended and initially running VMs without changing database rows',async t=>{
  for(const initial of ['stopped','suspended','started']) await t.test(initial,async t=>{
    const f=fixture(t,initial),before=fs.readFileSync(f.values.DB_PATH);
    const remote=await remoteTestVm('probe-user',{cold:true});
    const stop=await remote.launch({url:'http://[::1]:1234',token:'fixture-pairing',runId:'swarm-browser-probe-fixture'});
    const launch=f.control.requests.find(r=>r.route==='exec').body.command[2];
    assert.match(launch,/JS=\/var\/lib\/swarm\/companion.mjs/);
    assert.match(launch,/JS=\/opt\/swarm\/companion.mjs/);
    assert.doesNotMatch(launch,/\/run\/swarm\/token|\/home\/agent\/profiles/);
    const diagnostics=await stop.diagnostics();
    assert.match(diagnostics,/EHOSTUNREACH/);assert.doesNotMatch(diagnostics,/swc_do_not_log|fixture-api-secret/);
    await remote.close();await remote.close();
    assert.equal(f.stateNow,initial);
    assert.deepEqual(fs.readFileSync(f.values.DB_PATH),before);
  });
});

test('connection failure reads remote stderr before cleanup and gives the firewall fallback',async t=>{
  const f=fixture(t),remote=await remoteTestVm('probe-user');
  try {
    await assert.rejects(startProbe({remote,connectTimeoutMs:20}),error=>{
      assert.match(error.message,/Companion stderr:.*EHOSTUNREACH/s);
      assert.match(error.message,/fdaa::\/16.*--live/s);
      assert.doesNotMatch(error.message,/swc_do_not_log|fixture-api-secret/);return true;
    });
  } finally {await remote.close();}
  assert.equal(f.stateNow,'suspended');
  const execs=f.control.requests.filter(r=>r.route==='exec');
  assert.ok(execs.findIndex(r=>r.body.command[2].includes('tail -c'))<execs.findIndex(r=>r.body.command[2].includes('process.kill')));
});

test('live mode still requires explicit test-account authorization',async()=>{
  await assert.rejects(runProbe(['--local','--live']),/requires an explicit --user/);
  await assert.rejects(runProbe(['--live']),/explicit --user/);
  await assert.rejects(remoteTestVm('not-allowlisted',{live:true}),/allowlist/);
  assert.equal(probeDiagnostics('Bearer abc swc_credential'), 'Bearer [redacted] [redacted]');
});


test('CLI fallback connection failure restores the VM and removes its lease automatically',async t=>{
  const f=fixture(t);
  await assert.rejects(runProbe(['--user','probe-user','--live'],{connectTimeoutMs:20}),/No live cloud companion/);
  assert.equal(f.stateNow,'suspended');
  assert.equal(fs.existsSync(path.join(f.root,'browser-latency-probes/probe-user.json')),false);
});

test('CLI output failure still closes every live probe screen and restores the VM',async t=>{
  const f=fixture(t);
  (await import('tsx/esm/api')).register();
  const {startBrowserProbeBridge}=await import('../../server/src/computers/browser-probe-lease.ts');
  const actions=[];
  const bridge=await startBrowserProbeBridge(f.values.DB_PATH,async(user,bot,action)=>{
    actions.push(action);return action==='ready' ? {connected:true} : {bytes:10,timing:{serverRoundTripMs:1}};
  });
  t.after(()=>bridge.close());
  await assert.rejects(runProbe(['--user','probe-user','--live','--iterations','0','--cold-iterations','1','--output',path.join(f.root,'missing/report.json')]),/ENOENT/);
  assert.equal(actions.filter(a=>a==='close').length,2);
  assert.equal(f.stateNow,'suspended');
  assert.equal(fs.existsSync(path.join(f.root,'browser-latency-probes/probe-user.json')),false);
});


test('production lease-module import starts the local bridge without opening the database',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'probe-bridge-boot-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const databasePath=path.join(root,'no-database.db');
  const source=new URL('../../server/src/computers/browser-probe-lease.ts',import.meta.url).href;
  const program=`import fs from 'node:fs'; await import(${JSON.stringify(source)});
    setTimeout(()=>{const sockets=fs.readdirSync(${JSON.stringify(path.join(root,'browser-latency-probes'))}).filter(n=>n.endsWith('.sock'));
      if(sockets.length!==1)process.exit(2); console.log('bridge ready');},50);`;
  const output=execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',program],{
    encoding:'utf8',timeout:10000,env:{...process.env,FLY_APP_NAME:'fixture-app',COMPUTER_PROVIDER:'cloudvm',DB_PATH:databasePath,SWARM_BROWSER_PROBE_PROCESS:'0'},
  });
  assert.match(output,/bridge ready/);
  assert.equal(fs.existsSync(databasePath),false);
  assert.deepEqual(fs.readdirSync(path.join(root,'browser-latency-probes')),[],'socket is removed on process exit');
});
