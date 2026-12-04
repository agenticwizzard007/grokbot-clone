import './fixtures/platform-open-signups.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {Directory} from '../server/src/platform/directory.js';
import {FakeFly} from './fixtures/fly-tenants.mjs';
import {LifecycleWorker} from '../server/src/platform/lifecycle-worker.js';
import {AdmissionError,admissionCounts} from '../server/src/platform/onboarding.js';
import {tenantsCommand} from '../server/src/platform/tenants-cli.js';
import {releaseGatesCommand} from '../server/src/platform/release-gates-cli.js';
import {infrastructureGates} from '../server/src/platform/release-policy.js';
import {provisionerMode,qualificationScope,customerSignupsLocked} from '../server/src/platform/qualification.js';

// Owner decision t210u (option A): bounded qualification bootstrap on a disposable PostgreSQL schema.
const url=process.env.TEST_DATABASE_URL;
const image='registry.test/swarm-tenant-host@sha256:'+'a'.repeat(64),other='registry.test/swarm-tenant-host@sha256:'+'b'.repeat(64);
const fly={TENANT_DRIVER:'fly'} as NodeJS.ProcessEnv;
test('bounded qualification bootstrap',{skip:!url},async t=>{
  const admin=new Pool({connectionString:url}),schema=`test_${randomBytes(8).toString('hex')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const target=new URL(url!);target.searchParams.set('options',`-c search_path=${schema},public`);
  const directory=new Directory(target.href);await directory.migrate();await directory.migrate();
  t.after(async()=>{await directory.pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();});
  const command=(...args:string[])=>tenantsCommand(args,directory) as Promise<any>;
  const gateRows=async()=>Number((await directory.pool.query('SELECT count(*) AS n FROM release_gates')).rows[0].n);
  const job=async(tenant:string,operation='create')=>(await directory.pool.query('SELECT state,attempts FROM lifecycle_jobs WHERE tenant_id=$1 AND operation=$2',[tenant,operation])).rows[0];
  const fakeFly=new FakeFly();
  const worker=()=>new LifecycleWorker(directory,{fly:fakeFly,image,region:'iad',envelopes:{create:async()=>{}},backups:{prune:async()=>{}},
    scope:client=>qualificationScope(client,image)});
  const drain=async(w:LifecycleWorker)=>{const results=[];for(let i=0;i<10;i++){const r=await w.tick();results.push(r);if(r==='idle')break;}return results;};

  // A customer who signed up before any qualification run (open policy fixture) has a queued create job.
  const customer=await directory.identity('google','customer-before',{name:'Customer'});

  await t.test('provisioner refuses to start for an unqualified image without a bootstrap',async()=>{
    await assert.rejects(provisionerMode(directory.pool,image,fly),/lacks infrastructure or provider qualification/);
    assert.equal(await customerSignupsLocked(directory.pool),false,'no qualification run has begun');
    // The real entrypoint performs the same decision before constructing any provider client.
    const saved={...process.env};
    try{
      Object.assign(process.env,{DATABASE_URL:target.href,TENANT_HOST_IMAGE:image,TENANT_DRIVER:'fly'});
      const {startProvisioner}=await import('../server/src/platform/provisioner.js');
      await assert.rejects(startProvisioner(),/lacks infrastructure or provider qualification/);
    }finally{for(const key of ['DATABASE_URL','TENANT_HOST_IMAGE','TENANT_DRIVER'])if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}
  });

  await t.test('enable validates an exact image, a bounded expiry and an approver',async()=>{
    for(const args of [
      ['--image','registry.test/swarm-tenant-host:latest','--approved-by','owner','--days','7'],
      ['--image','sha256:'+'a'.repeat(64),'--approved-by','owner','--days','7'],
      ['--image',image,'--days','7'],
      ['--image',image,'--approved-by','owner'],
      ['--image',image,'--approved-by','owner','--days','31'],
      ['--image',image,'--approved-by','owner','--days','0'],
      ['--image',image,'--approved-by',' ','--days','7'],
      ['--image',image,'--approved-by','owner','--days','7','--force','yes'],
    ])await assert.rejects(command('qualification','enable',...args));
    await assert.rejects(command('qualification','create-tenant','--label','Early'),/No active qualification bootstrap/);
    assert.equal((await directory.pool.query('SELECT 1 FROM qualification_bootstraps')).rowCount,0);
    // The database also refuses an unbounded row written around the command.
    await assert.rejects(directory.pool.query("INSERT INTO qualification_bootstraps(id,image_digest,approved_by,decision,enabled_at,expires_at) VALUES('x',$1,'o','t210u',now(),now()+interval '31 days')",[image]));
  });

  let bootstrap:string;
  await t.test('an active bootstrap starts the provisioner in qualification mode for that exact image only',async()=>{
    const enabled=await command('qualification','enable','--image',image,'--approved-by','t210u owner','--days','30');
    bootstrap=enabled.bootstrap.id;
    assert.equal(enabled.bootstrap.decision,'t210u');assert.equal(enabled.bootstrap.approved_by,'t210u owner');assert.equal(enabled.bootstrap.active,true);
    assert.equal(enabled.customerSignupsLocked,true);
    const span=(new Date(enabled.bootstrap.expires_at).getTime()-new Date(enabled.bootstrap.enabled_at).getTime())/86400000;
    assert.equal(span,30);
    const mode=await provisionerMode(directory.pool,image,fly);
    assert.equal(mode.mode,'qualification');assert.equal(mode.mode==='qualification'&&mode.bootstrap,bootstrap);
    await assert.rejects(provisionerMode(directory.pool,other,fly),/lacks infrastructure or provider qualification/,'a different image is refused');
    await assert.rejects(command('qualification','enable','--image',other,'--approved-by','owner','--days','1'),/already enabled/);
    assert.equal(await gateRows(),0,'enabling writes no release_gates rows');
  });

  await t.test('expired or disabled bootstraps do not start the provisioner',async()=>{
    await directory.pool.query("UPDATE qualification_bootstraps SET enabled_at=enabled_at-interval '31 days',expires_at=expires_at-interval '31 days' WHERE id=$1",[bootstrap]);
    await assert.rejects(provisionerMode(directory.pool,image,fly),/lacks infrastructure or provider qualification/);
    assert.equal(await qualificationScope(directory.pool,image),'teardown');
    await assert.rejects(command('qualification','create-tenant','--label','Expired'),/No active qualification bootstrap/);
    assert.equal(await customerSignupsLocked(directory.pool),true,'expiry does not reopen customer signups');
    const disabled=await command('qualification','disable','--by','operator');
    assert.equal(disabled.bootstrap.id,bootstrap);assert.equal(disabled.bootstrap.active,false);
    await assert.rejects(command('qualification','disable'),/No qualification bootstrap is enabled/);
    await assert.rejects(provisionerMode(directory.pool,image,fly));
    assert.equal(await customerSignupsLocked(directory.pool),true,'disabling does not reopen customer signups');
    bootstrap=(await command('qualification','enable','--image',image,'--approved-by','t210u owner','--days','7')).bootstrap.id;
    assert.equal((await provisionerMode(directory.pool,image,fly)).mode,'qualification');
  });

  let internal:string[]=[];
  await t.test('at most two qualification tenants, enforced in one transaction even under concurrency',async()=>{
    const results=await Promise.allSettled([1,2,3,4].map(n=>command('qualification','create-tenant','--label',`Qualification ${n}`)));
    const created=results.filter(r=>r.status==='fulfilled').map(r=>(r as PromiseFulfilledResult<any>).value);
    assert.equal(created.length,2);
    assert.ok(results.filter(r=>r.status==='rejected').every(r=>/At most 2 qualification tenants/.test(String((r as PromiseRejectedResult).reason))));
    internal=created.map(c=>c.tenant.id);
    for(const c of created){
      assert.equal(c.tenant.purpose,'qualification');assert.equal(c.job.operation,'create');assert.equal(c.job.state,'queued');assert.equal(c.bootstrap,bootstrap);
      assert.equal((await directory.pool.query('SELECT 1 FROM identities WHERE tenant_id=$1',[c.tenant.id])).rowCount,0,'no customer identity');
    }
    assert.equal((await directory.pool.query("SELECT count(*) AS n FROM tenants WHERE purpose='qualification'")).rows[0].n,'2');
    assert.equal((await admissionCounts(directory.pool)).current,1,'qualification tenants never count as customers');
    await assert.rejects(directory.pool.query("UPDATE tenants SET qualification_bootstrap=NULL WHERE id=$1",[internal[0]]),'purpose and bootstrap stay bound');
    assert.equal(await gateRows(),0);
  });

  await t.test('customer signups are refused with a not-open error while the image is unqualified',async()=>{
    await assert.rejects(directory.identity('google','customer-during',{name:'Late'}),(e:unknown)=>e instanceof AdmissionError&&e.code==='not_open'&&/not open/.test(e.message));
    assert.equal(await directory.identity('google','customer-before',{name:'Customer'}),customer,'existing sign-in is unaffected');
    process.env.SESSION_SECRET??='fixture-qualification-only-0123456789012345';
    const {onboardingRoutes}=await import('../server/src/platform/onboarding-routes.js');
    const response=await onboardingRoutes(directory).request('/onboarding');
    assert.deepEqual(await response.json(),{platform:true,state:'not_open'});
  });

  await t.test('while unqualified, the worker claims only qualification tenant jobs and customer jobs stay queued',async()=>{
    const w=worker();const results=await drain(w);
    assert.ok(results.includes('retry'),'qualification tenants were processed');
    for(const tenant of internal)assert.ok((await job(tenant)).attempts>0);
    assert.deepEqual(await job(customer),{state:'queued',attempts:0},'customer create is neither processed nor failed');
    assert.equal(results.at(-1),'idle');
    assert.equal(await gateRows(),0);
  });

  await t.test('after disable only qualification tenant deletion runs; a deleted slot frees one place',async()=>{
    await command('qualification','disable');
    assert.equal(await qualificationScope(directory.pool,image),'teardown');
    await directory.pool.query("UPDATE lifecycle_jobs SET retry_at=now()");
    const w=worker();
    const before=await job(internal[1]);
    assert.equal(await w.tick(),'idle','create jobs are not claimed in teardown');
    assert.deepEqual(await job(internal[1]),before);
    await command('tenants','delete','--id',internal[0],'--confirm',internal[0]);
    assert.equal(await w.tick(),'completed');
    assert.equal((await directory.pool.query('SELECT state FROM tenants WHERE id=$1',[internal[0]])).rows[0].state,'deleted');
    assert.deepEqual(await job(customer),{state:'queued',attempts:0});
    bootstrap=(await command('qualification','enable','--image',image,'--approved-by','t210u owner','--days','7')).bootstrap.id;
    const replacement=await command('qualification','create-tenant','--label','Replacement');
    await assert.rejects(command('qualification','create-tenant','--label','Third'),/At most 2/);
    internal=[internal[1],replacement.tenant.id];
  });

  await t.test('status reports bootstrap, qualification tenants and gate status without writing gates',async()=>{
    const status=await command('qualification','status');
    assert.equal(status.bootstrap.id,bootstrap);assert.equal(status.bootstrap.active,true);assert.equal(status.bootstrap.image_digest,image);
    assert.equal(status.tenants.length,3,'deleted tenants remain listed for the record');
    assert.ok(status.tenants.every((tenant:any)=>tenant.purpose==='qualification'&&Array.isArray(tenant.jobs)));
    assert.equal(status.gates.qualified,false);assert.deepEqual(status.gates.missing,infrastructureGates);
    assert.equal(status.customerSignupsLocked,true);
    assert.equal((await command('qualification','status','--image',other)).gates.image,other);
    assert.equal(await gateRows(),0,'no release_gates rows are written by any bootstrap command');
  });

  await t.test('once all five gates are approved, customers are processed and signups reopen',async()=>{
    const uri='s3://swarm-evidence/qualification.json',digest='c'.repeat(64);
    for(const gate of infrastructureGates.slice(0,4))await releaseGatesCommand(['record',image,gate,uri,digest,'reviewer','--approve'],directory);
    assert.equal(await qualificationScope(directory.pool,image),'qualification','four gates are not enough');
    await directory.pool.query("UPDATE lifecycle_jobs SET retry_at=now()");
    const w=worker();await drain(w);
    assert.deepEqual(await job(customer),{state:'queued',attempts:0});
    await releaseGatesCommand(['record',image,infrastructureGates[4],uri,digest,'reviewer','--approve'],directory);
    assert.equal(await qualificationScope(directory.pool,image),'all');
    assert.equal((await provisionerMode(directory.pool,image,fly)).mode,'qualified');
    await directory.pool.query("UPDATE lifecycle_jobs SET retry_at=now()");
    await drain(w);
    assert.ok((await job(customer)).attempts>0,'customer create is processed once qualified');
    assert.equal(await customerSignupsLocked(directory.pool),false);
    assert.equal(typeof await directory.identity('google','customer-after',{name:'After'}),'string');
  });
});
