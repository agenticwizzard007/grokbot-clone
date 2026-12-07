#!/usr/bin/env node
// Fixture-only probe: real companion --multi -> pinned Playwright MCP -> real Chrome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const fixture = `<!doctype html><title>Browser latency fixture</title><body>
<nav>${Array.from({length: 120}, (_, i) => `<a href="#item${i}">Navigation ${i}</a>`).join('')}</nav>
<main><h1>Restaurant booking fixture</h1><p id="status" role="status">Ready</p>
<label>Name <input id="name" oninput="document.querySelector('#status').textContent='Editing name'"></label>
<label>Email <input id="email"></label><label>Notes <textarea id="notes"></textarea></label>
<button id="book" onclick="document.querySelector('#status').textContent='Booked'; fetch('/tracker')">Book table</button>
<a id="next" href="/heavy">Heavy page</a><div hidden>HIDDEN_SENTINEL</div><div aria-hidden="true">ARIA_HIDDEN_SENTINEL</div>
${Array.from({length: 200}, (_, i) => `<p>Menu item ${i}: Fixture content for snapshot size measurement.</p>`).join('')}
</main><footer>Fixture footer</footer></body>`;
export const resultText = r => (r.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
export const percentile = (values, p) => [...values].sort((a,b) => a-b)[Math.max(0, Math.ceil(values.length*p)-1)] ?? null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function probeRevision(root = fileURLToPath(new URL('..', import.meta.url))) {
  const revision = spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).stdout?.trim();
  if (revision) return revision;
  // The production image contains the build manifest, but no Git binary or checkout.
  try { return JSON.parse(fs.readFileSync(path.join(root,'server/dist/release-manifest.json'),'utf8')).revision ?? null; }
  catch { return null; }
}

// Reads only the explicitly allowlisted test VM. The app database is never opened for writing.
export async function remoteTestVm(userId, {cold = false} = {}) {
  if (!userId || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) throw new Error('An explicit --user test account id is required.');
  const allowed = (process.env.SWARM_BROWSER_PROBE_USERS ?? '').split(',').map(s => s.trim());
  if (!allowed.includes(userId)) throw new Error('Refusing account: --user must be in SWARM_BROWSER_PROBE_USERS, an explicit test-account allowlist.');
  if (!process.env.FLY_PRIVATE_IP || !process.env.FLY_API_TOKEN || !process.env.FLY_VM_APP || !process.env.DB_PATH) throw new Error('Remote probe must run on the app machine with Fly VM configuration and DB_PATH.');
  const {default: Database} = await import('better-sqlite3');
  const db = new Database(process.env.DB_PATH, {readonly:true, fileMustExist:true});
  let row;
  try { row = db.prepare("SELECT ext_id FROM vms WHERE user_id=? AND driver='fly'").get(userId); } finally { db.close(); }
  if (!row?.ext_id) throw new Error('The test account must already have a Fly VM. This probe never creates machines.');
  const base = `${process.env.FLY_API_BASE ?? 'https://api.machines.dev'}/v1/apps/${encodeURIComponent(process.env.FLY_VM_APP)}/machines/${encodeURIComponent(row.ext_id)}`;
  const api = async (suffix='', body) => {
    const r = await fetch(base+suffix,{method:body === undefined ? 'GET' : 'POST',headers:{Authorization:`Bearer ${process.env.FLY_API_TOKEN}`,'Content-Type':'application/json'},body:body === undefined ? undefined : JSON.stringify(body),signal:AbortSignal.timeout(60000)});
    if (!r.ok) throw new Error(`Test VM API failed: HTTP ${r.status}`); // no API body or credentials in output
    const text = await r.text();
    return text ? JSON.parse(text) : {};
  };
  let info = await api();
  if (info.config?.metadata?.swarm_user !== userId) throw new Error('Test VM owner metadata does not match --user.');
  const waitState = async state => {
    const end = Date.now()+120000;
    while ((await api()).state !== state) { if(Date.now()>end) throw new Error(`Test VM did not reach ${state}`); await sleep(500); }
  };
  const leaseDir = path.join(path.dirname(process.env.DB_PATH),'browser-latency-probes');
  const leaseFile = path.join(leaseDir,`${userId}.json`), runId = randomUUID();
  fs.mkdirSync(leaseDir,{recursive:true,mode:0o700});
  const leaseText = () => JSON.stringify({runId,expiresAt:Date.now()+20*60_000});
  try {if(JSON.parse(fs.readFileSync(leaseFile,'utf8')).expiresAt <= Date.now()) fs.unlinkSync(leaseFile);} catch {}
  fs.writeFileSync(leaseFile,leaseText(),{flag:'wx',mode:0o600});
  const renew = setInterval(()=> {
    const tmp = `${leaseFile}.${runId}.tmp`;
    try {fs.writeFileSync(tmp,leaseText(),{mode:0o600});fs.renameSync(tmp,leaseFile);}catch {try {fs.unlinkSync(tmp);}catch{}}
  },60000);
  renew.unref();
  const release = () => {clearInterval(renew);try {if(JSON.parse(fs.readFileSync(leaseFile,'utf8')).runId===runId) fs.unlinkSync(leaseFile);}catch{}};
  try {
  if (cold && info.state === 'started') { await api('/suspend',{}); await waitState('suspended'); info = await api(); }
  const initialState = info.state;
  const start = performance.now();
  if (['suspended','stopped','starting','suspending'].includes(info.state)) {
    if (info.state === 'suspending') await waitState('suspended');
    if (info.state !== 'starting') await api('/start',{});
    await waitState('started');
  } else if (info.state !== 'started') throw new Error(`Unsupported test VM state: ${info.state}`);
  const wakeMs = performance.now()-start;
  const shell = async script => {
    const r = await api('/exec',{command:['bash','-lc',script],timeout:30});
    if(r.exit_code) throw new Error('Test VM probe process failed. Check the isolated probe directory.');
    return r;
  };
  const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`;
  return {release,initialState,wakeMs,host:process.env.FLY_PRIVATE_IP, async launch({url,token,runId}) {
    const dir = `/tmp/${runId}`;
    const args = ['node','/opt/swarm/companion.mjs','--server',url,'--token-file',`${dir}/token`,'--multi','--no-sandbox','--data-dir',dir,'--screen-width','1280','--screen-height','800'];
    // Token is ephemeral and scoped to our temporary fixture server, never a production pairing.
    await shell(`umask 077\nmkdir -p ${quote(dir)}\nprintf %s ${quote(token)} > ${quote(dir+'/token')}\nnohup ${args.map(quote).join(' ')} > ${quote(dir+'/log')} 2>&1 < /dev/null &`);
    return async () => {
      // Match complete argv fields, so cleanup cannot match its own shell/script or another VM job.
      const cleanup = `const fs=require('fs'); const dir=${JSON.stringify(dir)};
        const pids=()=>fs.readdirSync('/proc').filter(p=>/^\\d+$/.test(p)).filter(p=>{
          try {const a=fs.readFileSync('/proc/'+p+'/cmdline','utf8').split('\\0');
            return a.includes(dir)||a.some(v=>v.startsWith(dir+'/')||v.startsWith('--user-data-dir='+dir+'/'));}catch{return false;}});
        for(const p of pids())try{process.kill(Number(p),'SIGTERM');}catch{}
        setTimeout(()=>{for(const p of pids())try{process.kill(Number(p),'SIGKILL');}catch{}
          fs.rmSync(dir,{recursive:true,force:true});},1000);`;
      try {await shell(`node -e ${quote(cleanup)}`);} finally {release();}
    };
  }};
  } catch (error) {release();throw error;}
}

export async function startProbe({ companion = fileURLToPath(new URL('../companion/swarm-companion.mjs', import.meta.url)), trackerMs = 12000, remote, builtServer = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-browser-probe-'));
  const timers = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/tracker' || req.url === '/blocking.js') {
      const t = setTimeout(() => { timers.delete(t); res.end(''); }, trackerMs);
      timers.add(t); res.on('close', () => { clearTimeout(t); timers.delete(t); }); return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(fixture + (req.url === '/heavy' ? '<img src="/tracker">' : req.url === '/blocking' ? '<script src="/blocking.js"></script>' : ''));
  });
  // Use the real server WebSocket/RPC dispatcher with an isolated database in both modes.
  // Nothing imports server code until DB_PATH has been redirected away from the app database.
  const rootSource = path.resolve(path.dirname(companion), '..');
  Object.assign(process.env, {DB_PATH:path.join(root,'probe.db'),FILES_DIR:path.join(root,'files'),
    SESSION_SECRET:'fixture-only-probe',COMPUTER_PROVIDER:'cloudvm',VM_DRIVER:'fake',VM_ALLOWED_USERS:'latency-fixture',
    SWARM_ROLE:'standalone',SWARM_NO_SCHEDULER:'1',COMPOSIO_API_KEY:''});
  const source = !builtServer && fs.existsSync(path.join(rootSource,'server/src/computers/local.ts')) ? 'src' : 'dist';
  if (source === 'src') (await import('tsx/esm/api')).register();
  const extension = source === 'src' ? 'ts' : 'js';
  const load = name => import(pathToFileURL(path.join(rootSource,`server/${source}/${name}.${extension}`)).href);
  const {db} = await load('db');
  const {localProvider,createPairing,attachCompanionSocket,waitForCompanion,dropCompanion} = await load('computers/local');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('latency-fixture','probe@example.invalid','Fixture',Date.now());
  const pairing = createPairing('latency-fixture');
  attachCompanionSocket(server);
  await new Promise(r => server.listen(0, remote?.host ?? '127.0.0.1', r));
  const host = remote?.host ? `[${remote.host}]` : '127.0.0.1';
  const url = `http://${host}:${server.address().port}`;
  let child, stopRemote, logs = '';
  let closing;
  const close = () => closing ??= (async () => {
    child?.kill('SIGTERM');
    await sleep(500);
    if (child) spawnSync('pkill', ['-KILL', '-f', root]);
    for (const t of timers) clearTimeout(t);
    let remoteError;
    try {await stopRemote?.();} catch(error) {remoteError=error;}
    dropCompanion('latency-fixture');
    server.closeAllConnections(); await new Promise(r => server.close(r));
    db.close();
    fs.rmSync(root, {recursive:true, force:true});
    if(remoteError) throw remoteError;
  })();
  try {
    if (remote) stopRemote = await remote.launch({url,token:pairing,runId:`swarm-browser-probe-${randomUUID()}`});
    else {
      const token = path.join(root, 'token'); fs.writeFileSync(token, pairing, {mode:0o600});
      child = spawn(process.execPath, [companion, '--server', url, '--token-file', token, '--multi', '--no-sandbox', '--data-dir', root, '--screen-width', '1280', '--screen-height', '800'], {stdio:['ignore','pipe','pipe'], env:{...process.env, SWARM_FFMPEG:'swarm-no-ffmpeg'}});
    }
    child?.stdout.on('data', d => { logs = (logs + d).slice(-8000); });
    child?.stderr.on('data', d => { logs = (logs + d).slice(-8000); });
    if (!await waitForCompanion('latency-fixture',remote ? 60000 : 15000)) throw new Error(`Companion did not connect: ${logs}`);
  } catch(e) { await close(); throw e; }
  const rpc = async (method, params = {}, botId = 'latency-probe') => {
    db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId,'latency-fixture','Fixture',Date.now(),Date.now());
    if (method === 'close') return localProvider.resetScreen('latency-fixture',botId);
    const screen = await localProvider.screen('latency-fixture',botId);
    if (method === 'browser') return screen.browser(params.tool,params.args);
    if (method === 'screenshot') return screen.screenshot();
    throw new Error(`Unsupported probe action: ${method}`);
  };
  const suspendedNavigation = child ? async () => {
    // A CI surrogate, explicitly labelled separately from Fly VM resume. Freeze every descendant,
    // including MCP's separate process group, and force the real WebSocket reconnect path.
    const rows = spawnSync('ps',['-axo','pid=,ppid='],{encoding:'utf8'}).stdout.trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number));
    const pids = new Set([child.pid]);
    for(let changed=true;changed;) { changed=false; for(const [pid,parent] of rows) if(pids.has(parent)&&!pids.has(pid)){pids.add(pid);changed=true;} }
    const signal = sig => { for(const pid of pids) try {process.kill(pid,sig);} catch{} };
    signal('SIGSTOP');
    try {
      dropCompanion('latency-fixture');
      await sleep(300);
      const start = performance.now();
      signal('SIGCONT');
      if(!await waitForCompanion('latency-fixture',60000)) throw new Error('Suspended companion did not reconnect');
      const r = await rpc('browser',{tool:'browser_navigate',args:{url}});
      assert.equal(!!r.isError,false,resultText(r));
      return {result:r,ms:performance.now()-start};
    } finally { signal('SIGCONT'); }
  } : undefined;
  return {url, rpc, close, suspendedNavigation, logs:() => logs, browser: async (tool,args={},botId) => {
    const r = await rpc('browser',{tool,args},botId);
    assert.equal(!!r.isError, false, resultText(r)); return r;
  }};
}

export async function measure(probe, {iterations=20, coldIterations=3} = {}) {
  const samples = [];
  async function action(name, state, fn) {
    const start = performance.now();
    const r = await fn();
    samples.push({action:name,state,ms:Math.round((performance.now()-start)*10)/10,bytes:Buffer.byteLength(JSON.stringify(r)),timing:r.timing ?? null});
    return r;
  }
  for (let i=0; i<coldIterations; i++) {
    await action('navigate','cold-browser', () => probe.browser('browser_navigate',{url:probe.url},`cold-${i}`));
    await probe.rpc('close',{},`cold-${i}`);
  }
  await probe.browser('browser_navigate',{url:probe.url});
  if (probe.suspendedNavigation) for(let i=0;i<coldIterations;i++) {
    const {result,ms} = await probe.suspendedNavigation();
    samples.push({action:'navigate',state:'local-suspended-processes',ms:Math.round(ms*10)/10,bytes:Buffer.byteLength(JSON.stringify(result)),timing:result.timing ?? null});
  }
  for (let i=0;i<iterations;i++) {
    await action('navigate','warm',() => probe.browser('browser_navigate',{url:probe.url}));
    await action('click','warm',() => probe.browser('browser_click',{element:'Book table',target:'#book'}));
    await action('type','warm',() => probe.browser('browser_type',{element:'Name',target:'#name',text:`Fixture ${i}`}));
    await action('fill_form','warm',() => probe.browser('browser_fill_form',{fields:[{name:'Name',target:'#name',type:'textbox',value:`Fixture ${i}`},{name:'Email',target:'#email',type:'textbox',value:'fixture@example.invalid'},{name:'Notes',target:'#notes',type:'textbox',value:'Fixture notes'}]}));
    await action('snapshot','warm',() => probe.browser('browser_snapshot'));
    await action('browser_screenshot','warm',() => probe.browser('browser_take_screenshot',{type:'jpeg'}));
    await action('computer_screenshot','warm',() => probe.rpc('screenshot'));
    await action('navigate-heavy','warm',() => probe.browser('browser_navigate',{url:`${probe.url}/heavy`}));
    await action('navigate-blocking','warm',() => probe.browser('browser_navigate',{url:`${probe.url}/blocking`}));
  }
  const groups = [...new Set(samples.map(s => `${s.state}/${s.action}`))].map(key => {
    const rows = samples.filter(s => `${s.state}/${s.action}` === key);
    return {state:rows[0].state,action:rows[0].action,n:rows.length,p50_ms:percentile(rows.map(s=>s.ms),.5),p95_ms:percentile(rows.map(s=>s.ms),.95),p50_bytes:percentile(rows.map(s=>s.bytes),.5), phases:Object.fromEntries([...new Set(rows.flatMap(r=>Object.keys(r.timing ?? {})))].map(k=>[k,{p50:percentile(rows.map(r=>r.timing?.[k]).filter(Number.isFinite),.5),p95:percentile(rows.map(r=>r.timing?.[k]).filter(Number.isFinite),.95)}]))};
  });
  return {at:new Date().toISOString(),iterations,groups,samples};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = name => args.includes(name) ? args[args.indexOf(name)+1] : undefined;
  if (args.includes('--local') === args.includes('--user')) throw new Error('Choose --local or pass an explicit --user test account. No account is selected by default.');
  const iterations = args.includes('--cold-only') ? 0 : Number(arg('--iterations') ?? 20), coldIterations = Number(arg('--cold-iterations') ?? 3);
  if (coldIterations < 1 || ![iterations,coldIterations].every(n => Number.isInteger(n) && n >= 0 && n <= 100)) throw new Error('Iteration counts must be integers from 0 to 100.');
  const remote = args.includes('--user') ? await remoteTestVm(arg('--user'), {cold:args.includes('--cold')}) : undefined;
  const connectStart = performance.now();
  let probe;
  try {probe = await startProbe({companion:arg('--companion'),remote,builtServer:args.includes('--built-server')});}
  catch(error) {remote?.release(); throw error;}
  const companionConnectMs = performance.now()-connectStart;
  try {
    const report = await measure(probe,{iterations,coldIterations});
    if (remote) report.vm = {initialState:remote.initialState,wakeMs:remote.wakeMs,companionConnectMs,firstNavigateTotalMs:remote.wakeMs+companionConnectMs+report.samples[0].ms, n:1};
    report.revision = probeRevision();
    report.environment = {node:process.version,platform:process.platform,arch:process.arch,screen:'1280x800',trackerMs:12000};
    if (!remote) {
      report.companionSha256 = createHash('sha256').update(fs.readFileSync(arg('--companion') ?? new URL('../companion/swarm-companion.mjs',import.meta.url))).digest('hex');
      // The adapter hash changes only with the adapter code or its MCP flags, unlike the whole-file hash.
      const companionUrl = arg('--companion') ? pathToFileURL(path.resolve(arg('--companion'))) : new URL('../companion/swarm-companion.mjs',import.meta.url);
      report.adapterSha256 = (await import(companionUrl.href)).cloudAdapterSha256?.() ?? null;
      report.environment.chrome = spawnSync(process.env.CHROME_PATH ?? 'google-chrome',['--version'],{encoding:'utf8'}).stdout.trim();
    }
    console.table(report.groups.map(({phases,...row})=>row));
    if (report.vm) console.log(JSON.stringify({vm:report.vm}));
    if (arg('--output')) fs.writeFileSync(arg('--output'),JSON.stringify(report,null,2)+'\n');
  } finally { try {await probe.close();} finally {remote?.release();} }
}
