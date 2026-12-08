// Run watchdog and computer fallback (owner report t187u), on the real server
// and agent loop with a scripted local model (tests/fixtures/live-activity-server.mts):
// 1. a failed computer tool ("Your PC isn't connected") is followed by a
//    server-side fetch of the page and the logo, then a reply;
// 2. heartbeat events stream while a run is in progress;
// 3. a run whose model stops answering ends after the stall timeout with an
//    explained error (reason, last step, secrets redacted) and Retry;
// 4. a worker restart resumes the same run; a stalled continuation also ends with no endless spinner.
// The SSRF limits of the server-side fetch are covered in live-activity.test.mts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const root = process.cwd(), tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'run-watchdog-'));
async function port() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const n = s.address().port; await new Promise(r => s.close(r)); return n; }
const [apiPort, modelPort, controlPort, brandPort] = [await port(), await port(), await port(), await port()];
const origin = `http://127.0.0.1:${apiPort}`;
const STALL_MS = 5000, HEARTBEAT_MS = 500;
const env = {
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(tmp, 'db'), FILES_DIR: path.join(tmp, 'files'), CLI_PROFILES_DIR: path.join(tmp, 'profiles'), SESSION_SECRET: 'run-watchdog-local',
  COMPUTER_PROVIDER: 'local', PORT: String(apiPort), APP_URL: origin, SERVER_URL: origin,
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_PROVIDER: 'direct', OPENROUTER_API_KEY: '',
  COMPOSIO_API_KEY: 'fixture', INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
  FIXTURE_MODEL_PORT: String(modelPort), FIXTURE_CONTROL_PORT: String(controlPort), FIXTURE_BRAND_PORT: String(brandPort),
  FIXTURE_MODEL_DELAY_MS: '300', FIXTURE_APP_DELAY_MS: '300',
  SWARM_FETCH_TEST_HOSTS: 'brand.fixture.test=127.0.0.1', SWARM_RUN_STALL_MS: String(STALL_MS), SWARM_RUN_HEARTBEAT_MS: String(HEARTBEAT_MS),
};
let log = '', server;
function start(extra = {}) {
  server = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/live-activity-server.mts'], { cwd: root, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [server.stdout, server.stderr]) s.on('data', b => { log += b; });
}
async function until(fn, label, tries = 600) { for (let n = 0; n < tries; n++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw Error(`Timed out: ${label}`); }
const ready = () => until(() => fetch(`${origin}/api/health`).then(r => r.ok, () => false), 'server');

try {
  start(); await ready();
  const login = await fetch(`${origin}/api/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: 'watchdog@example.test', name: 'Fixture account' }) });
  const headers = { cookie: login.headers.getSetCookie().map(c => c.split(';')[0]).join('; '), origin, 'content-type': 'application/json' };
  const get = async pathname => (await fetch(`${origin}/api${pathname}`, { headers })).json();
  const { bots } = await get('/bots');
  const bot = bots.find(b => b.isPrimary);
  const rows = async () => (await get(`/bots/${bot.id}/rows`)).rows ?? [];
  const send = async text => assert.equal((await fetch(`${origin}/api/bots/${bot.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ text }) })).status, 200);
  const live = async () => (await get('/bots')).live.find(state => state.botId === bot.id);

  // Collect SSE heartbeats.
  const heartbeats = [];
  const controller = new AbortController();
  const sse = fetch(`${origin}/api/events`, { headers, signal: controller.signal }).then(async response => {
    const reader = response.body.getReader(); let buffer = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) return;
      buffer += Buffer.from(value).toString();
      let at; while ((at = buffer.indexOf('\n\n')) >= 0) {
        const data = buffer.slice(0, at).split('\n').find(line => line.startsWith('data: ')); buffer = buffer.slice(at + 2);
        if (data) { const event = JSON.parse(data.slice(6)); if (event.type === 'heartbeat') heartbeats.push(event.heartbeat); }
      }
    }
  }).catch(() => {});

  // 1 + 2: failed computer step, then the server-side fallback and a reply.
  await send('Redesign our banners as motion graphics with an animated logo from the brand site.');
  await until(async () => (await rows()).some(r => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.streaming && /downloaded the logo/.test(r.body.text)), 'fallback reply');
  const steps = (await rows()).filter(r => r.body.type === 'tool-call').map(r => r.body);
  const browse = steps.find(s => s.name === 'open_browser');
  assert.equal(browse.status, 'error'); assert.match(browse.summary, /isn't connected/);
  assert.equal(steps.find(s => s.name === 'fetch_url').status, 'done');
  const download = steps.find(s => s.name === 'download_file');
  assert.equal(download.status, 'done'); assert.equal(download.savedFile.filename, 'brand-logo.svg');
  const { outputs } = await (await fetch(`http://127.0.0.1:${controlPort}/outputs`)).json();
  assert.ok(outputs.some(o => /isn't connected/.test(o) && /download_file/.test(o)), 'the model was told how to continue without a computer');
  assert.ok(outputs.some(o => /Images \(logos and icons first\):\n- http:\/\/brand\.fixture\.test:\d+\/logo\.svg/.test(o)), 'fetch_url found the logo');
  assert.equal((await live()).isRunning, false);
  const firstRun = heartbeats.filter(b => b.botId === bot.id);
  assert.ok(firstRun.length >= 1, 'heartbeats were sent while the run worked');
  assert.ok(firstRun.every(b => b.elapsedMs >= 0 && b.stallAfterMs === STALL_MS && !b.stalled));
  console.log(`PASS failed tool then fallback reply; ${firstRun.length} heartbeats`);

  // 3: the model stops answering after the failed browser step.
  heartbeats.length = 0;
  const sent = Date.now();
  await send('This run will stall after the browser step.');
  await until(async () => heartbeats.some(b => b.botId === bot.id && b.lastStep?.status === 'error'), 'heartbeat with the failed last step');
  const notice = async () => (await rows()).find(r => r.body.type === 'notice' && /no progress/.test(r.body.text));
  await until(async () => !!await notice(), 'stall notice', 300);
  const elapsed = Date.now() - sent;
  const stalled = (await notice()).body;
  assert.equal(stalled.tone, 'error');
  assert.match(stalled.text, /^Stopped: no progress for \d+ seconds\. Last step: Computer: Browsing a site \(failed: Your PC isn't connected/);
  assert.ok(stalled.retry?.text, 'Retry is offered for the user request');
  assert.deepEqual(stalled.recovery.activity.map(step => [step.label, step.status]), [['Browsing a site', 'error']], 'the error keeps the run steps for review');
  assert.ok(elapsed >= STALL_MS && elapsed < STALL_MS + 20_000, `ended after the stall timeout (${elapsed} ms)`);
  await until(async () => (await live()).isRunning === false, 'run ended');
  const beats = heartbeats.filter(b => b.botId === bot.id);
  assert.ok(beats.length >= 3, 'heartbeats continued during the stall');
  assert.ok(beats.at(-1).stalled || beats.some(b => b.stalled), 'the last heartbeat reports the stall');
  assert.ok(beats.some(b => b.idleMs >= HEARTBEAT_MS), 'idle time grows without progress');
  console.log(`PASS stall timeout ended the run after ${elapsed} ms with an explained error`);

  // 4: durable recovery (#445/#463/#467) resumes the same job. It can be running at
  // boot; the watchdog must still end that continuation if its model never answers.
  controller.abort(); await sse;
  await send('This run will stall again before the restart.');
  await until(async () => (await rows()).filter(r => r.body.type === 'tool-call' && r.body.name === 'open_browser').length >= 3, 'third run started');
  await until(async () => (await rows()).findLast(r => r.body.type === 'tool-call')?.body.status === 'error', 'failed step committed before restart');
  const interruptedJobId = (await rows()).findLast(r => r.body.type === 'tool-call').body.jobId;
  const ledger = () => {
    const db = new Database(env.DB_PATH, { readonly: true });
    try { return {
      job: db.prepare('SELECT state,resume_count FROM agent_jobs WHERE id=?').get(interruptedJobId),
      dispatches: db.prepare('SELECT call_id,tool,state FROM tool_dispatches WHERE job_id=? ORDER BY call_id').all(interruptedJobId),
      jobs: db.prepare('SELECT id FROM agent_jobs WHERE bot_id=? ORDER BY id').all(bot.id),
    }; } finally { db.close(); }
  };
  const beforeRestart = ledger();
  assert.deepEqual(beforeRestart.dispatches.map(d => [d.tool, d.state]), [['open_browser', 'failed']]);
  server.kill('SIGKILL'); await once(server, 'exit');
  // Boot like production: startup recovery runs with the scheduler.
  const restartedAt = Date.now();
  start({ SWARM_NO_SCHEDULER: '0' }); await ready();
  await until(async () => (await rows()).some(r => r.body.type === 'notice' && /restart/.test(r.body.text)), 'restart notice');
  const after = await rows();
  const lastPrompt = after.findLast(r => r.body.type === 'message' && r.body.role === 'user').seq;
  const recovered = after.filter(r => r.seq > lastPrompt && r.body.type === 'notice');
  assert.ok(recovered.length >= 1, 'a notice explains the interruption');
  const resumed = recovered.find(r => r.body.jobId === interruptedJobId && r.body.resumed);
  assert.ok(resumed, 'durable recovery explains that the original job resumed');
  await until(async () => { const state = await live(); return state.isRunning && state.runId === interruptedJobId; }, 'same job resumes', 50);
  assert.equal(ledger().job.resume_count, beforeRestart.job.resume_count + 1, 'one automatic continuation');
  const retryWhileRunning = await fetch(`${origin}/api/bots/${bot.id}/rows/${resumed.seq}/retry`, { method: 'POST', headers });
  assert.equal(retryWhileRunning.status, 409, 'Retry cannot start a second copy of a resumed run');
  assert.equal((await retryWhileRunning.json()).code, 'not_retryable');
  const continuationFailure = async () => (await rows()).find(r => r.body.type === 'notice' && r.body.jobId === interruptedJobId && r.body.terminal && /no progress/.test(r.body.text));
  await until(async () => !!await continuationFailure(), 'resumed run stall notice', 250);
  assert.ok(Date.now() - restartedAt < STALL_MS + 20_000, 'the resumed run also ends within the watchdog deadline');
  assert.deepEqual((await continuationFailure()).body.retry, { text: 'This run will stall again before the restart.' });
  assert.deepEqual((await continuationFailure()).body.recovery.activity.map(step => [step.label, step.status]), [['Browsing a site', 'error']], 'the resumed failure retains the original failed step for review');
  await until(async () => !(await live()).isRunning, 'resumed run settles', 50);
  const settled = ledger();
  assert.ok(!['queued', 'running'].includes(settled.job.state), 'the original durable job is terminal');
  assert.deepEqual(settled.dispatches, beforeRestart.dispatches, 'recovery did not repeat the failed tool or dispatch new work');
  assert.deepEqual(settled.jobs, beforeRestart.jobs, 'recovery and the refused Retry created no second job');
  // Background (internal) jobs the scheduler may start are hidden from the chat, as before.
  const state = await live();
  assert.ok(!state.isRunning || state.audience === 'internal' || state.runId !== after.findLast(r => r.body.type === 'notice').body.jobId, 'no endless spinner for the interrupted request after a restart');
  console.log(`PASS worker restart: ${recovered.map(r => r.body.text).join(' | ').slice(0, 160)}`);
} catch (error) { console.error(log.split('\n').slice(-50).join('\n')); throw error; }
finally { server?.kill(); }
