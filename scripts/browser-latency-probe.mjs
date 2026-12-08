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
/** A process and all its descendants, including those in other process groups (Playwright MCP, Xvfb, Chrome). */
export function processTree(root) {
  const rows = spawnSync('ps',['-axo','pid=,ppid='],{encoding:'utf8'}).stdout.trim().split('\n').map(l=>l.trim().split(/\s+/).map(Number));
  const pids = new Set([root]);
  for(let changed=true;changed;) { changed=false; for(const [pid,parent] of rows) if(pids.has(parent)&&!pids.has(pid)){pids.add(pid);changed=true;} }
  return pids;
}
export const probeDiagnostics = (text, secrets = []) => {
  let safe = String(text ?? '');
  for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, '[redacted]');
  return safe.replace(/swc_[A-Za-z0-9_-]+/g,'[redacted]').replace(/Bearer\s+\S+/gi,'Bearer [redacted]').slice(-8000);
};

export function probeRevision(root = fileURLToPath(new URL('..', import.meta.url))) {
  const revision = spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).stdout?.trim();
  if (revision) return revision;
  // The production image contains the build manifest, but no Git binary or checkout.
  try { return JSON.parse(fs.readFileSync(path.join(root,'server/dist/release-manifest.json'),'utf8')).revision ?? null; }
  catch { return null; }
}

// Reads only the explicitly allowlisted test VM. The app database is never opened for writing.
export async function remoteTestVm(userId, {cold = false, live = false} = {}) {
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
  // startedAt is fixed: renewals extend expiresAt, but the app keeps the VM awake for at most an hour per run.
  const startedAt = Date.now();
  const leaseText = () => JSON.stringify({runId,mode:live ? 'live' : 'isolated',startedAt,expiresAt:Date.now()+20*60_000});
  try {if(JSON.parse(fs.readFileSync(leaseFile,'utf8')).expiresAt <= Date.now()) fs.unlinkSync(leaseFile);} catch {}
  fs.writeFileSync(leaseFile,leaseText(),{flag:'wx',mode:0o600});
  const renew = setInterval(()=> {
    const tmp = `${leaseFile}.${runId}.tmp`;
    try {fs.writeFileSync(tmp,leaseText(),{mode:0o600});fs.renameSync(tmp,leaseFile);}catch {try {fs.unlinkSync(tmp);}catch{}}
  },60000);
  renew.unref();
  const release = () => {clearInterval(renew);try {if(JSON.parse(fs.readFileSync(leaseFile,'utf8')).runId===runId) fs.unlinkSync(leaseFile);}catch{}};
  const databasePath = process.env.DB_PATH;
  const cleanups = new Set();
  const secrets = [process.env.FLY_API_TOKEN];
  let restoreState = info.state, changed = false, closing;
  const close = () => closing ??= (async () => {
    const errors = [];
    for (const cleanup of cleanups) try { await cleanup(); } catch(e) { errors.push(e); }
    try {
      if (changed) {
        const current = await api();
        if (current.config?.metadata?.swarm_user !== userId) throw new Error('Refusing state restoration: VM owner metadata changed.');
        if (restoreState === 'suspended' && current.state !== 'suspended') { await api('/suspend',{}); await waitState('suspended'); }
        else if (restoreState === 'stopped' && current.state !== 'stopped') { await api('/stop',{}); await waitState('stopped'); }
        else if (restoreState === 'started' && current.state !== 'started') { await api('/start',{}); await waitState('started'); }
      }
    } catch(e) { errors.push(e); }
    finally { release(); }
    if (errors.length) throw new AggregateError(errors,'Probe cleanup/state restoration failed: '+errors.map(e=>e.message).join('; '));
  })();
  try {
    // Settle an in-progress transition before choosing the state that cleanup must restore.
    if (info.state === 'starting' || info.state === 'suspending') {
      restoreState = info.state === 'starting' ? 'started' : 'suspended';
      await waitState(restoreState); info = await api();
    }
    if (!['started','suspended','stopped'].includes(info.state)) throw new Error(`Unsupported test VM state: ${info.state}`);
    if (cold && info.state === 'started') { changed=true; await api('/suspend',{}); await waitState('suspended'); info = await api(); }
    const initialState = info.state;
    const start = performance.now();
    if (info.state !== 'started') { changed=true; await api('/start',{}); await waitState('started'); }
    const wakeMs = performance.now()-start;
    const shell = async script => {
      const r = await api('/exec',{command:['bash','-lc',script],timeout:30});
      if(r.exit_code) throw new Error('Test VM probe process failed: '+probeDiagnostics(r.stderr || r.stdout || `exit ${r.exit_code}`,secrets));
      return r;
    };
    const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`;
    return {close,initialState,restoreState,wakeMs,databasePath,runId,userId,host:process.env.FLY_PRIVATE_IP, async launch({url,token,runId:launchId}) {
      if (!/^swarm-browser-probe-[A-Za-z0-9-]+$/.test(launchId)) throw new Error('Invalid probe directory.');
      const dir = `/tmp/${launchId}`;
      secrets.push(token);
      const diagnostics = async () => {
        try {
          const r = await shell(`if [ -f ${quote(dir+'/log')} ]; then tail -c 8000 ${quote(dir+'/log')}; else printf '%s' 'No companion log was created'; fi`);
          return probeDiagnostics((r.stdout ?? '')+'\n'+(r.stderr ?? ''),secrets);
        } catch(e) { return `Unable to read companion stderr: ${e.message}`; }
      };
      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        // Match complete argv fields, never another Bot or the cleanup command itself.
        const script = `const fs=require('fs'); const dir=${JSON.stringify(dir)};
          const pids=()=>fs.readdirSync('/proc').filter(p=>/^\\d+$/.test(p)).filter(p=>{
            try {const a=fs.readFileSync('/proc/'+p+'/cmdline','utf8').split('\\0');
              return a.includes(dir)||a.some(v=>v.startsWith(dir+'/')||v.startsWith('--user-data-dir='+dir+'/'));}catch{return false;}});
          for(const p of pids())try{process.kill(Number(p),'SIGTERM');}catch{}
          setTimeout(()=>{for(const p of pids())try{process.kill(Number(p),'SIGKILL');}catch{}
            fs.rmSync(dir,{recursive:true,force:true});},1000);`;
        await shell(`node -e ${quote(script)}`);
        cleaned = true;
      };
      cleanup.diagnostics = diagnostics;
      cleanups.add(cleanup); // Registered before launch, including a partially successful exec.
      const args = ['--server',url,'--token-file',`${dir}/token`,'--multi','--no-sandbox','--data-dir',dir,'--screen-width','1280','--screen-height','800'];
      // Mirror entrypoint.sh's refreshed-runtime preference. Never use the production pairing/profile.
      try {
        await shell(`set -e\numask 077\nmkdir -p ${quote(dir)}\nJS=/var/lib/swarm/companion.mjs\n[ -r "$JS" ] || JS=/opt/swarm/companion.mjs\nnode --check "$JS"\nprintf %s ${quote(token)} > ${quote(dir+'/token')}\nprintf 'companion source: %s\\n' "$JS" > ${quote(dir+'/log')}\nnohup node "$JS" ${args.map(quote).join(' ')} >> ${quote(dir+'/log')} 2>&1 < /dev/null &`);
      } catch(e) { throw new Error(`${e.message}\nCompanion stderr: ${await diagnostics()}`); }
      return cleanup;
    }};
  } catch (error) {
    try { await close(); } catch(cleanupError) { throw new AggregateError([error,cleanupError],`${error.message}; ${cleanupError.message}`); }
    throw error;
  }
}

export async function startProbe({ companion = fileURLToPath(new URL('../companion/swarm-companion.mjs', import.meta.url)), trackerMs = 12000, remote, builtServer = false, connectTimeoutMs } = {}) {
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
    SWARM_BROWSER_PROBE_PROCESS:'1',SESSION_SECRET:'fixture-only-probe',COMPUTER_PROVIDER:'cloudvm',VM_DRIVER:'fake',VM_ALLOWED_USERS:'latency-fixture',
    SWARM_ROLE:'standalone',SWARM_NO_SCHEDULER:'1',COMPOSIO_API_KEY:''});
  const source = !builtServer && fs.existsSync(path.join(rootSource,'server/src/computers/local.ts')) ? 'src' : 'dist';
  if (source === 'src') (await import('tsx/esm/api')).register();
  const extension = source === 'src' ? 'ts' : 'js';
  const load = name => import(pathToFileURL(path.join(rootSource,`server/${source}/${name}.${extension}`)).href);
  const {db} = await load('db');
  const {localProvider,createPairing,attachCompanionSocket,waitForCompanion,dropCompanion,companionCloses} = await load('computers/local');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('latency-fixture','probe@example.invalid','Fixture',Date.now());
  const pairing = createPairing('latency-fixture');
  attachCompanionSocket(server);
  await new Promise(r => server.listen(0, remote?.host ?? '127.0.0.1', r));
  const host = remote?.host ? `[${remote.host}]` : '127.0.0.1';
  const url = `http://${host}:${server.address().port}`;
  let child, stopRemote, logs = '';
  const screenLines = [];
  // The companion's whole output (up to 4 MB, then its last 4 MB) and how its process ended, for failure reports.
  let output = '', exited = null;
  const keep = d => { output += d; if (output.length > 4_000_000) output = output.slice(-4_000_000); };
  const screens = new Map();
  let closing;
  const close = () => closing ??= (async () => {
    if (child) {
      // The companion closes its screens on SIGTERM. Whatever is left after that (it was stuck, or it exited first)
      // is killed by process tree, collected before it exits: an orphaned Xvfb or Chrome would keep its display
      // and DevTools port, and the next run would pick them up.
      const tree = processTree(child.pid);
      const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      const alive = child.exitCode === null && child.signalCode === null; // its pid is not reused yet
      for (const pid of new Set([...tree, ...(alive ? processTree(child.pid) : [])])) try { process.kill(pid, 'SIGKILL'); } catch {}
      spawnSync('pkill', ['-KILL', '-f', root]);
    }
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
    // Each Bot's current screen, from the companion's own launch log (kept apart from the bounded log tail).
    let pending = '';
    child?.on('exit', (code, signal) => { exited = {code, signal, at:new Date().toISOString()}; });
    child?.stdout.on('data', d => {
      keep(d);
      logs = (logs + d).slice(-8000);
      const lines = (pending + d).split('\n'); pending = lines.pop();
      for (const line of lines) {
        // A new screen (no Chrome yet), then each Chrome start on it with the DevTools port that Chrome chose.
        const screen = line.match(/Screen (:\d+) ready for Bot (\S+)/);
        // Every screen opened or lost, kept whole (the log tail above is bounded).
        if (/Screen :\d+ (ready for|of) Bot /.test(line)) screenLines.push(line);
        if (screen) screens.set(screen[2], {display:screen[1], port:null});
        const chrome = line.match(/Chrome for (\S+) ready in \d+ ms.*\(DevTools port (\d+)\)/);
        if (chrome && screens.has(chrome[1])) screens.get(chrome[1]).port = Number(chrome[2]);
      }
    });
    child?.stderr.on('data', d => { keep(d); logs = (logs + d).slice(-8000); });
    if (!await waitForCompanion('latency-fixture',connectTimeoutMs ?? 15000)) {
      const detail = remote ? await stopRemote?.diagnostics?.() : probeDiagnostics(logs,[pairing]);
      throw new Error(`Companion did not connect. Companion stderr: ${detail || '(empty)'}${remote ? '\nVM egress rejects new connections to Fly private IPv6 (fdaa::/16), including this fixture port. Use --live to measure through the production companion WebSocket without changing the firewall.' : ''}`);
    }
  } catch(e) { try { await close(); } catch(cleanupError) { throw new AggregateError([e,cleanupError],`${e.message}; cleanup: ${cleanupError.message}`); } throw e; }
  const closes = () => companionCloses?.('latency-fixture') ?? [];
  const processState = () => !child ? 'remote companion' : exited ? `exited (${exited.signal ? `signal ${exited.signal}` : `code ${exited.code}`}) at ${exited.at}` : `running (pid ${child.pid})`;
  // Everything known about the companion: its process, how the server saw its connections end, and its whole output.
  const report = () => `\n--- companion process: ${processState()} ---\n--- server: companion connections that ended ---\n${closes().map(c => `${new Date(c.at).toISOString()} code ${c.code}${c.reason ? ` "${c.reason}"` : ''}: ${c.by}`).join('\n') || 'none'}\n--- full companion output (${output.length} characters) ---\n${probeDiagnostics(output,[pairing])}`;
  // A companion that died is reported with its exit code or signal: wait briefly for Node to collect it (a process
  // that is still running, rather than dead and not yet collected, adds no wait).
  const settleExit = async (ms = 2000) => {
    for (const end = Date.now() + ms; child && !exited && Date.now() < end; await sleep(50)) {
      let state = 'gone';
      try { state = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8').match(/\) (\S)/)?.[1] ?? 'gone'; } catch { /* gone */ }
      if (state !== 'Z' && state !== 'gone') return;
    }
  };
  const lostConnection = /disconnected|isn't running|isn't connected|didn't respond in time|connection changed|companion exited|connection to the companion closed/i;
  const rpc = async (method, params = {}, botId = 'latency-probe') => {
    // A call fails at once, with the full report, if the companion exits or its connection closes meanwhile; it
    // never waits for a timeout on a companion that is gone.
    const closedBefore = closes().length;
    const work = rpcOnce(method, params, botId);
    work.catch(() => {});
    let watch;
    const gone = new Promise((_, reject) => { watch = setInterval(() => {
      if (exited) reject(new Error(`The companion exited during this ${method} call: ${processState()}.`));
      else if (closes().length > closedBefore) { const c = closes().at(-1); reject(new Error(`The connection to the companion closed during this ${method} call (code ${c.code}: ${c.by}).`)); }
    }, 200); });
    try { return await Promise.race([work, gone]); }
    catch (e) { if (lostConnection.test(String(e?.message))) { await settleExit(); e.message += report(); } throw e; }
    finally { clearInterval(watch); }
  };
  const rpcOnce = async (method, params, botId) => {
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
    const pids = processTree(child.pid);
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
  return {url, rpc, close, suspendedNavigation, logs:() => logs, report, lostConnection:() => !!exited || closes().length > 0, connectionsEnded:closes, companionPid:() => child?.pid ?? null, screenLines:() => [...screenLines], screen:(botId='latency-probe') => screens.get(botId) ?? null, browser: async (tool,args={},botId) => {
    const r = await rpc('browser',{tool,args},botId);
    assert.equal(!!r.isError, false, resultText(r)); return r;
  }};
}

/**
 * The Chrome a local probe's companion launched for a Bot: its DevTools port, from the companion's own launch log for
 * that Bot's current screen (never derived here from a display number), and its browser process id, asked from that
 * Chrome over DevTools (no process-list parsing: Chrome may rewrite its process title). Null without a screen.
 */
export async function probeChrome(probe, botId = 'latency-probe') {
  const port = probe.screen(botId)?.port;
  if (!port) return null;
  try {
    const {webSocketDebuggerUrl} = await (await fetch(`http://127.0.0.1:${port}/json/version`, {signal:AbortSignal.timeout(2000)})).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    try {
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools socket failed')); setTimeout(() => reject(new Error('DevTools did not answer')), 2000); });
      const info = await new Promise((resolve, reject) => {
        ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id === 1) resolve(m.result ?? {}); };
        ws.send(JSON.stringify({id:1, method:'SystemInfo.getProcessInfo'}));
        setTimeout(() => reject(new Error('SystemInfo.getProcessInfo did not answer')), 2000);
      });
      return {port, pid:info.processInfo?.find(p => p.type === 'browser')?.id ?? null};
    } finally { ws.close(); }
  } catch { return {port, pid:null}; }
}

export function liveProbeRequest(socketPath, body, {timeoutMs=180000} = {}) {
  return new Promise((resolve,reject) => {
    const req = http.request({socketPath,path:'/',method:'POST',headers:{'Content-Type':'application/json'}},res => {
      let text = '';
      res.on('data',chunk => { text+=chunk; if(text.length>1_000_000) req.destroy(new Error('Probe response too large')); });
      res.on('end',() => { try { const data=JSON.parse(text); if(res.statusCode!==200) reject(new Error(data.error)); else resolve(data); } catch(e) {reject(e);} });
    });
    req.setTimeout(timeoutMs,() => req.destroy(new Error('Live companion probe timed out')));
    req.on('error',reject); req.end(JSON.stringify(body));
  });
}

export async function startLiveProbe(remote, {connectTimeoutMs=60000} = {}) {
  const dir=path.join(path.dirname(remote.databasePath),'browser-latency-probes');
  const auth={userId:remote.userId,runId:remote.runId};
  const end=Date.now()+connectTimeoutMs;
  let socketPath;
  do {
    for(const name of fs.readdirSync(dir).filter(n=>/^bridge-.*\.sock$/.test(n))) {
      const candidate=path.join(dir,name);
      try { if((await liveProbeRequest(candidate,{...auth,action:'ready'},{timeoutMs:Math.max(1,Math.min(2000,end-Date.now()))})).connected) {socketPath=candidate;break;} } catch {}
    }
    if(socketPath) break;
    await sleep(250);
  } while(Date.now()<end);
  if(!socketPath) throw new Error('No live cloud companion on this app machine. Run the probe on the app machine owning that WebSocket, with the probe bridge installed.');
  const opened=new Set();
  const action=async (action,slot='warm') => {
    if(action==='navigate') opened.add(slot);
    const result=await liveProbeRequest(socketPath,{...auth,action,slot});
    if(action==='close') opened.delete(slot);
    return result;
  };
  return {mode:'live',url:'https://example.com/',action,close:async () => {
    const errors=[];
    for(const slot of opened) try {await action('close',slot);} catch(e) {errors.push(e);}
    if(errors.length) throw new AggregateError(errors,'Live probe screen cleanup failed.');
  }};
}

export async function measureLive(probe,{iterations=20,coldIterations=3,signal}={}) {
  const samples=[];
  const action=async (name,state,slot='warm') => {
    signal?.throwIfAborted();
    const start=performance.now(),r=await probe.action(name,slot);
    samples.push({action:name,state,ms:Math.round((performance.now()-start)*10)/10,bytes:r.bytes,timing:r.timing ?? null});
  };
  for(let i=0;i<coldIterations;i++) {
    await action('navigate','cold-browser',`cold-${i}`);
    await probe.action('close',`cold-${i}`);
  }
  signal?.throwIfAborted();
  await probe.action('navigate');
  for(let i=0;i<iterations;i++) for(const name of ['navigate','snapshot','browser_screenshot','computer_screenshot']) await action(name,'warm');
  return {...summarize(samples,iterations),mode:'live',page:probe.url,omitted:['click','type','fill_form','navigate-heavy','navigate-blocking']};
}

export async function measure(probe, {iterations=20, coldIterations=3, signal} = {}) {
  const samples = [];
  async function action(name, state, fn) {
    signal?.throwIfAborted();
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
  return {...summarize(samples,iterations),mode:'isolated'};
}

function summarize(samples,iterations) {
  const groups = [...new Set(samples.map(s => `${s.state}/${s.action}`))].map(key => {
    const rows = samples.filter(s => `${s.state}/${s.action}` === key);
    return {state:rows[0].state,action:rows[0].action,n:rows.length,p50_ms:percentile(rows.map(s=>s.ms),.5),p95_ms:percentile(rows.map(s=>s.ms),.95),p50_bytes:percentile(rows.map(s=>s.bytes),.5), phases:Object.fromEntries([...new Set(rows.flatMap(r=>Object.keys(r.timing ?? {})))].map(k=>[k,{p50:percentile(rows.map(r=>r.timing?.[k]).filter(Number.isFinite),.5),p95:percentile(rows.map(r=>r.timing?.[k]).filter(Number.isFinite),.95)}]))};
  });
  return {at:new Date().toISOString(),iterations,groups,samples};
}

export async function runProbe(args, {connectTimeoutMs} = {}) {
  const arg = name => args.includes(name) ? args[args.indexOf(name)+1] : undefined;
  if (args.includes('--local') === args.includes('--user')) throw new Error('Choose --local or pass an explicit --user test account. No account is selected by default.');
  if (args.includes('--live') && !args.includes('--user')) throw new Error('--live requires an explicit --user test account.');
  const iterations = args.includes('--cold-only') ? 0 : Number(arg('--iterations') ?? 20), coldIterations = Number(arg('--cold-iterations') ?? 3);
  if (coldIterations < 1 || ![iterations,coldIterations].every(n => Number.isInteger(n) && n >= 0 && n <= 100)) throw new Error('Iteration counts must be integers from 0 to 100.');
  const controller=new AbortController();
  const interrupt=()=>controller.abort(new Error('Probe interrupted; restoring the test VM.'));
  process.on('SIGINT',interrupt); process.on('SIGTERM',interrupt);
  let remote,probe,error;
  try {
    remote=args.includes('--user') ? await remoteTestVm(arg('--user'),{cold:args.includes('--cold'),live:args.includes('--live')}) : undefined;
    controller.signal.throwIfAborted();
    const connectStart=performance.now();
    probe=args.includes('--live') ? await startLiveProbe(remote,{connectTimeoutMs})
      : await startProbe({companion:arg('--companion'),remote,builtServer:args.includes('--built-server'),connectTimeoutMs});
    const companionConnectMs=performance.now()-connectStart;
    const report=await (args.includes('--live') ? measureLive : measure)(probe,{iterations,coldIterations,signal:controller.signal});
    if(remote) report.vm={initialState:remote.initialState,restoreState:remote.restoreState,wakeMs:remote.wakeMs,companionConnectMs,firstNavigateTotalMs:remote.wakeMs+companionConnectMs+report.samples[0].ms,n:1};
    report.revision=probeRevision();
    report.environment={node:process.version,platform:process.platform,arch:process.arch,...(!args.includes('--live') ? {screen:'1280x800',trackerMs:12000} : {})};
    if(!remote) {
      report.companionSha256=createHash('sha256').update(fs.readFileSync(arg('--companion') ?? new URL('../companion/swarm-companion.mjs',import.meta.url))).digest('hex');
      // The adapter hash changes only with the adapter code or its MCP flags, unlike the whole-file hash.
      const companionUrl = arg('--companion') ? pathToFileURL(path.resolve(arg('--companion'))) : new URL('../companion/swarm-companion.mjs',import.meta.url);
      report.adapterSha256 = (await import(companionUrl.href)).cloudAdapterSha256?.() ?? null;
      report.environment.chrome=spawnSync(process.env.CHROME_PATH ?? 'google-chrome',['--version'],{encoding:'utf8'}).stdout.trim();
    }
    console.table(report.groups.map(({phases,...row})=>row));
    if(report.vm) console.log(JSON.stringify({vm:report.vm}));
    if(arg('--output')) fs.writeFileSync(arg('--output'),JSON.stringify(report,null,2)+'\n');
  } catch(e) { error=e; }
  finally {
    try {await probe?.close();} catch(e) {error=new AggregateError([error,e].filter(Boolean),`${error?.message ?? ''}; ${e.message}`);}
    try {await remote?.close();} catch(e) {error=new AggregateError([error,e].filter(Boolean),`${error?.message ?? ''}; ${e.message}`);}
    process.removeListener('SIGINT',interrupt); process.removeListener('SIGTERM',interrupt);
  }
  if(error) throw error;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runProbe(process.argv.slice(2));
