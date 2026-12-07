import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startProbe, resultText, remoteTestVm, probeRevision } from '../../scripts/browser-latency-probe.mjs';

test('production probe reports the build revision without Git installed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'swarm-probe-revision-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    fs.rmSync(root,{recursive:true,force:true});
  });
  process.env.PATH = '';
  fs.mkdirSync(path.join(root,'server/dist'),{recursive:true});
  const revision = 'a'.repeat(40);
  fs.writeFileSync(path.join(root,'server/dist/release-manifest.json'),JSON.stringify({revision}));
  assert.equal(probeRevision(root),revision);
  fs.unlinkSync(path.join(root,'server/dist/release-manifest.json'));
  assert.equal(probeRevision(root),null, 'missing metadata does not discard the measurements');
});

test('cloud browser latency adapter preserves real MCP behavior', {timeout:90000}, async t => {
  const probe = await startProbe();
  t.after(() => probe.close());
  const browser = probe.browser;
  let target;
  await t.test('compact navigation includes usable refs, URL/title and omits hidden and navigation boilerplate', async () => {
    const r = await browser('browser_navigate',{url:probe.url});
    const text = resultText(r);
    assert.match(text,/- Page URL: http/); assert.match(text,/Title: Browser latency fixture/);
    assert.doesNotMatch(text,/HIDDEN_SENTINEL|Navigation 119/);
    assert.ok(text.length < 13000);
    target = text.match(/button "Book table" \[ref=(\w+)\]/)?.[1];
    assert.ok(target, text.slice(0,1500));
    const {browserObservation} = await import('../../server/src/agent/browser-recovery.ts');
    const observed = browserObservation(r);
    assert.equal(observed.url, probe.url+'/');
    assert.match(observed.snapshot,/Book table/);
    assert.ok(r.timing.navigationMs >= 0);
    assert.ok(r.timing.snapshotMs >= 0);
    assert.ok(r.timing.serverRoundTripMs > 0);
  });
  await t.test('click uses a ref and returns a change without waiting for its tracker', async () => {
    const start = performance.now();
    const r = await browser('browser_click',{target});
    assert.match(resultText(r),/Booked/);
    assert.match(resultText(r),/pending requests/);
    assert.ok(resultText(r).length < 2000);
    assert.ok(performance.now()-start < 5000);
  });
  await t.test('field edits return a small region and fill_form edits all requested fields', async () => {
    const r = await browser('browser_type',{target:'#name',text:'Fixture name'});
    assert.match(resultText(r),/Field region/); assert.ok(resultText(r).length < 2000);
    await browser('browser_fill_form',{fields:[{name:'Name',target:'#name',type:'textbox',value:'Alice Fixture'},{name:'Email',target:'#email',type:'textbox',value:'fixture@example.invalid'}]});
    const state = resultText(await browser('browser_evaluate',{function:"() => [document.querySelector('#name').value, document.querySelector('#email').value]"}));
    assert.match(state,/Alice Fixture/); assert.match(state,/fixture@example.invalid/);
  });
  await t.test('explicit snapshot and find still expose omitted content', async () => {
    const snapshot = resultText(await browser('browser_snapshot'));
    assert.match(snapshot,/Navigation 119/); assert.doesNotMatch(snapshot,/\bHIDDEN_SENTINEL/);
    assert.match(resultText(await browser('browser_find',{text:'Navigation 119'})),/Navigation 119/);
  });
  await t.test('slow images and a stalled parser are bounded and explicitly still loading', async () => {
    for(const route of ['/heavy','/blocking']) {
      const start = performance.now();
      const r = await browser('browser_navigate',{url:probe.url+route});
      assert.match(resultText(r),/Page is still loading/);
      assert.ok(performance.now()-start < 5000, route);
    }
  });
  await t.test('navigation failure is not reported as success', async () => {
    const r = await probe.rpc('browser',{tool:'browser_navigate',args:{url:'http://127.0.0.1:1'}},'failed-navigation');
    assert.equal(r.isError,true);
    await probe.rpc('close',{},'failed-navigation');
  });
  await t.test('same-browser calls submitted together execute in order', async () => {
    await browser('browser_navigate',{url:probe.url});
    await Promise.all([browser('browser_type',{target:'#name',text:'First'}), browser('browser_type',{target:'#name',text:'Second'})]);
    assert.match(resultText(await browser('browser_evaluate',{function:"() => document.querySelector('#name').value"})),/Second/);
  });
  await t.test('CAPTCHA metadata is retained without a separate model observation', async () => {
    await browser('browser_evaluate',{function:"() => {document.title='Just a moment';}"});
    const r = await browser('browser_snapshot');
    assert.equal(r.captcha.kind,'Cloudflare check');
  });
  await t.test('dialogs retain the existing MCP modal-state handling', async () => {
    await browser('browser_navigate',{url:probe.url});
    await browser('browser_evaluate',{function:"() => { setTimeout(() => alert('Fixture dialog'), 0); }"});
    await new Promise(r => setTimeout(r,100));
    assert.match(resultText(await browser('browser_handle_dialog',{accept:true})),/Browser latency fixture/);
  });
  await t.test('browser and desktop screenshots remain JPEG, with desktop at most 1280 pixels', async () => {
    const screenshot = await browser('browser_take_screenshot',{type:'jpeg'});
    assert.equal(screenshot.content.find(c=>c.type==='image')?.mimeType,'image/jpeg');
    const desktop = await probe.rpc('screenshot');
    assert.ok(desktop.width <= 1280);
    assert.equal(Buffer.from(desktop.image,'base64').subarray(0,2).toString('hex'),'ffd8');
  });
});

test('production probe refuses omitted and non-allowlisted users before accessing a VM', async () => {
  await assert.rejects(remoteTestVm(),/explicit --user/);
  await assert.rejects(remoteTestVm('not-a-test-user'),/allowlist/);
});

test('remote probe checks VM ownership, resumes only that VM, and runs an isolated companion', async t => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const {default: Database} = await import('better-sqlite3');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'browser-probe-remote-test-'));
  const database = new Database(path.join(root,'fixture.db'));
  database.exec('CREATE TABLE vms(user_id TEXT, driver TEXT, ext_id TEXT)');
  database.prepare('INSERT INTO vms VALUES (?,?,?)').run('probe-test-user','fly','fixture-machine');
  database.close();
  const values = {DB_PATH:path.join(root,'fixture.db'),SWARM_BROWSER_PROBE_USERS:'probe-test-user',FLY_PRIVATE_IP:'::1',FLY_API_TOKEN:'fixture-token',FLY_VM_APP:'fixture-app',FLY_API_BASE:'http://fixture.invalid'};
  const previous = Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
  Object.assign(process.env,values);
  t.after(()=> {for(const [key,value] of Object.entries(previous)) {if(value===undefined) delete process.env[key];else process.env[key]=value;} fs.rmSync(root,{recursive:true,force:true});});
  let state='suspended',owner='probe-test-user';
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.ok(String(url).startsWith('http://fixture.invalid/v1/apps/fixture-app/machines/fixture-machine'));
    const body=options.body ? JSON.parse(options.body) : null;
    requests.push({url:String(url),body});
    if(String(url).endsWith('/start')) state='started';
    if(String(url).endsWith('/suspend')) state='suspended';
    if(String(url).endsWith('/exec')) return Response.json({exit_code:0,stdout:'',stderr:''});
    return Response.json({state,config:{metadata:{swarm_user:owner}}});
  });
  const {browserProbeActive} = await import('../../server/src/computers/browser-probe-lease.ts');
  const remote=await remoteTestVm('probe-test-user');
  assert.equal(browserProbeActive(values.DB_PATH,'probe-test-user'),true);
  assert.equal(browserProbeActive(values.DB_PATH,'probe-test-user',Date.now()+21*60_000),false);
  assert.equal(browserProbeActive(values.DB_PATH,'another-user'),false);
  assert.equal(remote.initialState,'suspended');
  const stop=await remote.launch({url:'http://[::1]:1234',token:'fixture-pairing',runId:'swarm-browser-probe-fixture'});
  await stop();
  await remote.close();
  assert.equal(state,'suspended');
  assert.equal(browserProbeActive(values.DB_PATH,'probe-test-user'),false);
  const execs=requests.filter(r=>r.url.endsWith('/exec'));
  assert.equal(execs.length,2);
  assert.match(execs[0].body.command[2],/\/opt\/swarm\/companion.mjs/);
  assert.match(execs[0].body.command[2],/\/tmp\/swarm-browser-probe-fixture/);
  assert.doesNotMatch(execs[0].body.command[2],/\/home\/agent\/profiles|\/run\/swarm\/token/);
  owner='another-user';
  const before=requests.filter(r=>r.body).length;
  await assert.rejects(remoteTestVm('probe-test-user'),/owner metadata/);
  assert.equal(requests.filter(r=>r.body).length,before);
});
