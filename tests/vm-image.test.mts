import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-image-test-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'isolated-image-test', COMPUTER_PROVIDER: 'cloudvm', VM_DRIVER: 'fake', VM_IMAGE: 'test-image:v2', VM_IMAGE_UPDATE_ON_SLEEP: '1', VM_IMAGE_UPDATE_ON_WAKE: '1', VM_ONLINE_CHECK_SEC: '0.3', VM_BOOT_TIMEOUT_SEC: '5', SWARM_NO_SCHEDULER: '1', FLY_API_TOKEN: 'fixture-token', FLY_VM_APP: 'fixture-vms', FLY_API_BASE: 'http://fixture.invalid', COMPOSIO_API_KEY: '' });
const { db } = await import('../server/src/db.js');
const { driver, suspendVm, vmFor, ensureVm, setBackgroundJobSource, onWakeProgress, UPDATING_DETAIL } = await import('../server/src/computers/cloudvm.js');
const {attachCompanionSocket,createPairing,dropCompanion} = await import('../server/src/computers/local.js');
const {flyDriver,flyTiming} = await import('../server/src/computers/vm/fly.js');
flyTiming.pollMs=1;
afterEach(() => {mock.restoreAll();setBackgroundJobSource(()=>0);});
after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

function seed(id: string, image: string) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, Date.now());
  db.prepare('INSERT INTO vms(vm_id,user_id,driver,ext_id,volume_id,status,image,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`vm-${id}`, id, 'fake', `machine-${id}`, `disk-${id}`, 'running', image, Date.now(), Date.now());
}

test('image upgrades stop the VM first and preserve its machine and persistent disk', async () => {
  seed('upgrade', 'test-image:v1');
  const calls: string[] = [];
  mock.method(driver, 'stop', async id => {
    assert.equal(id, 'machine-upgrade');
    assert.equal(vmFor('upgrade')?.status, 'suspending');
    calls.push('stop');
  });
  mock.method(driver, 'setImage', async (id, image) => {
    assert.deepEqual(calls, ['stop']);
    assert.equal(id, 'machine-upgrade');
    assert.equal(image, 'test-image:v2');
    assert.equal(vmFor('upgrade')?.image, 'test-image:v1');
    calls.push('setImage');
  });
  await suspendVm('upgrade', 'idle');
  const vm = vmFor('upgrade')!;
  assert.deepEqual(calls, ['stop', 'setImage']);
  assert.equal(vm.status, 'stopped');
  assert.equal(vm.image, 'test-image:v2');
  assert.equal(vm.ext_id, 'machine-upgrade');
  assert.equal(vm.volume_id, 'disk-upgrade');
});

test('a current-image VM uses normal suspend without an image update', async () => {
  seed('current', 'test-image:v2');
  const suspend = mock.method(driver, 'suspend', async () => {});
  const update = mock.method(driver, 'setImage', async () => { throw new Error('unexpected image update'); });
  await suspendVm('current', 'idle');
  assert.equal(suspend.mock.callCount(), 1);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(vmFor('current')?.status, 'suspended');
});

test('a failed provider update never records the new image or discards the persistent disk', async () => {
  seed('failed', 'test-image:v1');
  mock.method(driver, 'stop', async () => {});
  mock.method(driver, 'setImage', async () => { throw new Error('provider unavailable'); });
  await assert.rejects(suspendVm('failed', 'idle'), /provider unavailable/);
  assert.equal(vmFor('failed')?.image, 'test-image:v1');
  assert.equal(vmFor('failed')?.volume_id, 'disk-failed');
});


async function wakeCompanion(t: any, id: string) {
  const server=http.createServer();attachCompanionSocket(server);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const ws=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/companion`);
  t.after(async()=>{ws.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(ws,'open');
  const welcome=once(ws,'message');
  ws.send(JSON.stringify({type:'hello',token:createPairing(id,`vm-${id}`),mode:'multi',platform:'linux',capabilities:{browser:true}}));
  const [raw]=await welcome;assert.equal(JSON.parse(String(raw)).type,'welcome');
}

test('sleeping VMs upgrade before their next agent wake, keeping the machine and volume',async t=>{
  for(const state of ['suspended','stopped','suspending','stopping'] as const) await t.test(state,async t=>{
    // The provider's image wins even when a stopped VM's database record is stale.
    const id=`wake-${state}`;seed(id,state==='stopped' ? 'test-image:v2' : 'test-image:v1');
    db.prepare('UPDATE vms SET status=? WHERE user_id=?').run(state,id);
    const calls:string[]=[];
    mock.method(driver,'get',async()=>({id:`machine-${id}`,state,image:'test-image:v1'}));
    mock.method(driver,'setImage',async(machine,image)=>{
      assert.equal(machine,`machine-${id}`);assert.equal(image,'test-image:v2');calls.push('image');
    });
    mock.method(driver,'start',async()=>{calls.push('start');await wakeCompanion(t,id);});
    const [a,b]=await Promise.all([ensureVm(id),ensureVm(id)]);
    assert.equal(a,b,'concurrent calls share one wake');
    assert.deepEqual(calls,['image','start']);
    assert.equal(a.ext_id,`machine-${id}`);assert.equal(a.volume_id,`disk-${id}`);
    assert.equal(a.image,'test-image:v2');assert.equal(a.status,'running');
  });
});

test('a suspended background job resumes on its old image without losing memory',async t=>{
  const id='wake-busy';seed(id,'test-image:v1');
  db.prepare("UPDATE vms SET status='suspended' WHERE user_id=?").run(id);
  setBackgroundJobSource(userId=>userId===id ? 1 : 0);
  mock.method(driver,'get',async()=>({id:`machine-${id}`,state:'suspended' as const,image:'test-image:v1'}));
  const image=mock.method(driver,'setImage',async()=>{throw new Error('must not update');});
  mock.method(driver,'start',async()=>{await wakeCompanion(t,id);});
  await ensureVm(id);
  assert.equal(image.mock.callCount(),0);assert.equal(vmFor(id)?.image,'test-image:v1');
  assert.equal(vmFor(id)?.volume_id,`disk-${id}`);
});

test('a current-image VM resumes normally and an already running VM is never updated',async t=>{
  for(const state of ['suspended','started'] as const) await t.test(state,async t=>{
    const id=`skip-${state}`;seed(id,state==='started' ? 'test-image:v1' : 'test-image:v2');
    db.prepare("UPDATE vms SET status='suspended' WHERE user_id=?").run(id);
    mock.method(driver,'get',async()=>({id:`machine-${id}`,state,image:vmFor(id)!.image!}));
    const image=mock.method(driver,'setImage',async()=>{throw new Error('must not update');});
    const start=mock.method(driver,'start',async()=>{await wakeCompanion(t,id);});
    if(state==='started') await wakeCompanion(t,id);
    await ensureVm(id);
    assert.equal(image.mock.callCount(),0);assert.equal(start.mock.callCount(),state==='started' ? 0 : 1);
  });
});

test('a failed wake-time image update boots the old image instead of leaving the VM down, and backs off',async t=>{
  for(const state of ['suspended','stopped'] as const) await t.test(state,async t=>{
    const id=`wake-failed-${state}`;seed(id,'test-image:v1');
    db.prepare('UPDATE vms SET status=? WHERE user_id=?').run(state,id);
    // The provider may have stopped a suspended machine before the config update failed.
    let machineState:'suspended'|'stopped'=state;
    mock.method(driver,'get',async()=>({id:`machine-${id}`,state:machineState,image:'test-image:v1'}));
    const update=mock.method(driver,'setImage',async()=>{machineState='stopped';throw new Error('image unavailable');});
    const start=mock.method(driver,'start',async()=>{await wakeCompanion(t,id);});
    const warn=mock.method(console,'warn',()=>{});
    const row=await ensureVm(id);
    assert.equal(row.status,'running','the computer still starts');
    assert.equal(update.mock.callCount(),1);assert.equal(start.mock.callCount(),1);
    assert.equal(vmFor(id)?.image,'test-image:v1','the old image stays recorded');
    assert.equal(vmFor(id)?.ext_id,`machine-${id}`);assert.equal(vmFor(id)?.volume_id,`disk-${id}`);
    assert.match(String(warn.mock.calls.at(-1)?.arguments[0]),/image update failed.*booting its current image/);
    // The next wake within the backoff boots the old image without another update attempt.
    dropCompanion(id,'test sleep');machineState='suspended';db.prepare("UPDATE vms SET status='suspended' WHERE user_id=?").run(id);
    await ensureVm(id);
    assert.equal(update.mock.callCount(),1,'no retry inside the backoff window');assert.equal(start.mock.callCount(),2);
  });
});

test('Fly image update waits for stop and preserves every config field, including volume and pairing',async t=>{
  for(const state of ['suspended','suspending','stopping','stopped']) await t.test(state,async()=>{
    const config={image:'old:v1',mounts:[{volume:'fixture-volume',path:'/home/agent'}],env:{SWARM_SERVER:'https://fixture.invalid'},files:[{guest_path:'/run/swarm/token',raw_value:'fixture'}],metadata:{swarm_user:'fixture-user'},guest:{memory_mb:2048,cpus:2}};
    const calls:string[]=[];
    let updated=false;
    mock.method(globalThis,'fetch',async(input,options)=>{
      const url=new URL(String(input)),method=options?.method;
      calls.push(`${method} ${url.pathname}${url.search}`);
      if(url.pathname.endsWith('/stop')) return Response.json({});
      if(url.pathname.endsWith('/wait')) return Response.json({state:url.searchParams.get('state')});
      if(method==='POST') {
        if(state!=='stopped') assert.match(calls.at(-2)!,/wait\?state=stopped/);
        assert.deepEqual(JSON.parse(String(options?.body)),{config:{...config,image:'new:v2'},skip_launch:true});
        updated=true;
        return Response.json({instance_id:'fixture-instance-2',state:'replacing'});
      }
      return updated ? Response.json({state:'stopped',instance_id:'fixture-instance-2',config:{...config,image:'new:v2'}}) : Response.json({state,instance_id:'fixture-instance',config});
    });
    await flyDriver.setImage('fixture-machine','new:v2');
    // The update is followed by a wait on the NEW instance and a confirming read.
    assert.match(calls.at(-2)!,/wait\?state=stopped&instance_id=fixture-instance-2/);
    assert.equal(calls.length,{suspended:6,suspending:7,stopping:5,stopped:4}[state]);
    if(state==='suspending') assert.match(calls[1],/wait\?state=suspended/);
    assert.equal(calls.filter(c=>c.includes('/stop') && c.startsWith('POST')).length,['suspended','suspending'].includes(state) ? 1 : 0);
  });
});

test('Fly refuses live image replacement and a failed stop wait cannot proceed to config update',async t=>{
  for(const state of ['started','stopping'] as const) await t.test(state,async()=>{
    const mutations:string[]=[];
    mock.method(globalThis,'fetch',async(input,options)=>{
      if(options?.method!=='GET') mutations.push(String(input));
      if(String(input).includes('/wait?')) return new Response('fixture wait failed',{status:500});
      return Response.json({state,instance_id:'fixture-instance',config:{image:'old:v1'}});
    });
    await assert.rejects(flyDriver.setImage('fixture-machine','new:v2'),state==='started' ? /must be asleep/ : /fixture wait failed/);
    assert.deepEqual(mutations,[]);
  });
});

test('production selects the build-tools image and enables the guarded wake migration',()=>{
  const config=fs.readFileSync(new URL('../fly.toml',import.meta.url),'utf8');
  assert.match(config,/VM_IMAGE = "registry\.fly\.io\/swarm-team-app-vms:v2"/);
  assert.match(config,/VM_IMAGE_UPDATE_ON_WAKE = "1"/);
});

// ---------- first wake onto a new image (Fly replace in progress) ----------

/** A scripted Fly Machines API: one machine, every request recorded. */
function flyFixture(script:(method:string,url:URL,body:any)=>Response|undefined){
  const calls:string[]=[];
  mock.method(globalThis,'fetch',async(input:any,options:any)=>{
    const url=new URL(String(input)),method=options?.method??'GET',body=options?.body ? JSON.parse(String(options.body)) : undefined;
    calls.push(`${method} ${url.pathname.replace(/^\/v1\/apps\/fixture-vms/,'')}${url.search}`);
    const r=script(method,url,body);
    if(!r) throw new Error(`unexpected ${method} ${url.pathname}`);
    return r;
  });
  return calls;
}
const replaced=()=>new Response('{"error":"failed_precondition: machine getting replaced"}',{status:412});

test('Fly setImage returns only after the replace finishes, polling when the wait endpoint fails',async()=>{
  const config={image:'old:v1',mounts:[{volume:'fixture-volume',path:'/home/agent'}],guest:{memory_mb:2048,cpus:2},metadata:{swarm_user:'fixture-user'}};
  let polls=0,state='stopped',updated=false;
  const calls=flyFixture((method,url)=>{
    if(url.pathname.endsWith('/wait')) return new Response('wait unavailable',{status:500});
    if(method==='POST' && url.pathname.endsWith('/fixture-machine')) { updated=true;state='replacing';return Response.json({instance_id:'inst-2',state:'replacing'}); }
    if(method==='GET') {
      // The image pull: two polls still replacing, then the new instance is stopped.
      if(updated && ++polls>2) state='stopped';
      return Response.json({state,instance_id:updated ? 'inst-2' : 'inst-1',config});
    }
  });
  await flyDriver.setImage('fixture-machine','new:v2');
  assert.equal(state,'stopped');assert.ok(polls>=3,'kept polling until the replace finished');
  assert.ok(calls.some(c=>c.includes('wait?state=stopped&instance_id=inst-2')),'waits on the new instance');
  assert.deepEqual(calls.filter(c=>/DELETE|volumes|\/stop/.test(c)),[],'no machine or volume deleted, nothing stopped twice');
});

test('Fly start retries a 412 "machine getting replaced" after the machine settles',async()=>{
  let starts=0,gets=0;
  const calls=flyFixture((method,url)=>{
    if(method==='POST' && url.pathname.endsWith('/start')) return ++starts===1 ? replaced() : Response.json({});
    if(method==='GET') return Response.json({state:++gets<3 ? 'replacing' : 'stopped',instance_id:'inst-2',config:{image:'new:v2'}});
  });
  await flyDriver.start('fixture-machine');
  assert.equal(starts,2,'started again once the replace finished');assert.ok(gets>=3);
  assert.deepEqual(calls.filter(c=>c.startsWith('DELETE')||c.includes('volumes')),[]);
  // A different error is not retried, and a replace that never settles is bounded.
  flyFixture((method)=>method==='POST' ? new Response('{"error":"internal"}',{status:500}) : undefined);
  await assert.rejects(flyDriver.start('fixture-machine'),/500/);
  const saved=flyTiming.settleMs;flyTiming.settleMs=30;
  try {
    flyFixture((method)=>method==='POST' ? replaced() : Response.json({state:'replacing',instance_id:'inst-2'}));
    await assert.rejects(flyDriver.start('fixture-machine'),/still updating/);
  } finally {flyTiming.settleMs=saved;}
});

test('Fly reports replacing and updating machines as updating, not starting',async()=>{
  for(const state of ['replacing','updating']){
    flyFixture(()=>Response.json({id:'fixture-machine',state,config:{image:'new:v2'}}));
    assert.equal((await flyDriver.get('fixture-machine'))?.state,'updating');
  }
});

test('first wake onto a new image: the step shows the update, then the VM starts once',async t=>{
  const id='wake-first-v2';seed(id,'test-image:v1');
  db.prepare("UPDATE vms SET status='suspended' WHERE user_id=?").run(id);
  const calls:string[]=[],statuses:string[]=[],details:string[]=[];
  mock.method(driver,'get',async()=>({id:`machine-${id}`,state:'suspended' as const,image:'test-image:v1'}));
  mock.method(driver,'setImage',async()=>{calls.push('image');statuses.push(vmFor(id)!.status);});
  mock.method(driver,'start',async()=>{calls.push('start');await wakeCompanion(t,id);});
  const stop=onWakeProgress(id,d=>details.push(d));
  try { assert.equal((await ensureVm(id)).status,'running'); } finally { stop(); }
  assert.deepEqual(calls,['image','start']);
  assert.deepEqual(statuses,['updating'],'the computer shows as updating (starting) during the replace, not as an error');
  assert.deepEqual(details,[UPDATING_DETAIL]);
  assert.doesNotMatch(UPDATING_DETAIL,/[\u2013\u2014]/);
  assert.equal(vmFor(id)?.image,'test-image:v2');assert.equal(vmFor(id)?.volume_id,`disk-${id}`);
});

test('a wake that finds the machine still updating waits for it to settle, then starts it',async t=>{
  const id='wake-replacing';seed(id,'test-image:v2');
  db.prepare("UPDATE vms SET status='error' WHERE user_id=?").run(id);
  const calls:string[]=[];
  mock.method(driver,'get',async()=>({id:`machine-${id}`,state:'updating' as const,image:'test-image:v2'}));
  mock.method(driver,'settle',async()=>{calls.push('settle');return {id:`machine-${id}`,state:'stopped' as const,image:'test-image:v2'};});
  const image=mock.method(driver,'setImage',async()=>{throw new Error('must not update');});
  mock.method(driver,'start',async()=>{calls.push('start');await wakeCompanion(t,id);});
  const started=Date.now();
  assert.equal((await ensureVm(id)).status,'running');
  assert.deepEqual(calls,['settle','start']);assert.equal(image.mock.callCount(),0);
  assert.ok(Date.now()-started<3000,'no boot-timeout wait');
  assert.equal(vmFor(id)?.ext_id,`machine-${id}`);assert.equal(vmFor(id)?.volume_id,`disk-${id}`);
});

test('a start the provider dropped is noticed and retried instead of waiting out the boot timeout',async t=>{
  const id='wake-dropped';seed(id,'test-image:v2');
  db.prepare("UPDATE vms SET status='error' WHERE user_id=?").run(id);
  // The provider says starting, but the machine is in fact stopped and nothing will connect.
  let machine:'starting'|'stopped'='starting';
  mock.method(driver,'get',async()=>{const s=machine;machine='stopped';return {id:`machine-${id}`,state:s,image:'test-image:v2'};});
  const start=mock.method(driver,'start',async()=>{await wakeCompanion(t,id);});
  const warn=mock.method(console,'warn',()=>{});
  const started=Date.now();
  assert.equal((await ensureVm(id)).status,'running');
  assert.equal(start.mock.callCount(),1,'started once after noticing it was stopped');
  assert.ok(Date.now()-started<3000,'well under the boot timeout');
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]),/stopped while waking; starting it again/);
});
