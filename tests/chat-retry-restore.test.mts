// Regression coverage for the Retry offers lost in 8901f159. Local model and isolated ledger only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { after, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-retry-restore-'));
const model = await startFakeModel();
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'retry-restore-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
  SWARM_FLAG_TURN_RETRY: 'off', SWARM_RUN_STALL_MS: '1000', SWARM_RUN_HEARTBEAT_MS: '250' });
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow, listRows, updateRow } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const jobs = await import('../server/src/agent/jobs.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { chatRetryState } = await import('../server/src/agent/chat-retry.js');
const cp = await import('../server/src/agent/checkpoints.js');
const { saveMcpServer, mcpToolName } = await import('../server/src/mcp/store.js');
const { closeMcpSessions } = await import('../server/src/mcp/client.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { localProvider, attachCompanionSocket, createPairing, dropCompanion } = await import('../server/src/computers/local.js');
const { ComputerError, ComputerNotReady } = await import('../server/src/computers/types.js');
const { NEEDS_MODEL_ACCESS, MODEL_ACCESS_NOTICE } = await import('../server/src/lib/model-access.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'retry-restore@example.test', name: 'Retry restore' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  process.env.DIRECT_API_KEY = 'fixture';
  setOverride(user.id, 'chat_restart_recovery', 'on');
  model.use(() => ({ output: [msg('Fixture answer.')] }));
});
const text = 'Complete the original request.';
function bot() {
  const { id } = createBot(user.id, { name: 'Retry fixture' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), id);
  return id;
}
function failedJob(id: string, parentJobId?: string) {
  const job = jobs.acceptJob(id, { type: 'user', text, ...(parentJobId ? { parentJobId } : {}) });
  jobs.beginJob(job.id); jobs.finishJob(job.id, false);
  return job.id;
}
function notice(id: string, jobId?: string) {
  return appendRow(id, 'notice', { type: 'notice', tone: 'error', terminal: true,
    text: 'Something went wrong: Provider unavailable', retry: { text }, ...(jobId ? { jobId } : {}) });
}
const postRetry = (id: string, seq: number) => app.request(`/api/bots/${id}/rows/${seq}/retry`, { method: 'POST', headers: { cookie } });
const postResume = (id: string, jobId: string) => app.request(`/api/bots/${id}/checkpoints/${jobId}/resume`, { method: 'POST', headers: { cookie } });
const jobCount = (id: string) => (db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(id) as any).n;
function dispatch(id: string, jobId: string, tool: string, state: string, args = {}, withRow = true) {
  const callId = `call_${Math.random().toString(36).slice(2)}`;
  jobs.beginTool(id, callId, tool, 'fixture', jobId);
  db.prepare('UPDATE tool_dispatches SET state=? WHERE bot_id=? AND call_id=?').run(state, id, callId);
  if (withRow) appendRow(id, 'tool-call', { type: 'tool-call', callId, jobId, name: tool, args, label: tool,
    status: state === 'completed' ? 'done' : state === 'failed' ? 'error' : 'uncertain', summary: 'Fixture step.' });
  return callId;
}
async function refused(id: string, seq: number) {
  const before = jobCount(id), response = await postRetry(id, seq), body = await response.json() as any;
  assert.equal(response.status, 409);
  assert.equal(body.code, 'not_retryable');
  assert.equal(jobCount(id), before);
  assert.equal(model.requests.length, 0);
  return body;
}

for (const order of ['retry-first', 'resume-first'] as const) test(`failed resumed provider call: ${order} admits exactly one continuation`, async () => {
  const id = bot(), jobId = failedJob(id);
  cp.checkpoint(jobId);
  db.prepare("UPDATE agent_jobs SET state='uncertain' WHERE id=?").run(jobId);
  model.use(() => ({ status: 400, error: { message: 'Provider rejected the request' } }));
  assert.equal((await postResume(id, jobId)).status, 200);
  await settleAgentJobs();
  const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
  if (row.body.type !== 'notice') assert.fail();
  assert.equal(row.body.retry, undefined, 'Resume owns the failed continuation');
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(jobId) as any).state, 'uncertain');
  assert.ok(listRows(id).some(r => r.body.type === 'notice' && r.body.checkpoint?.resumable));
  assert.equal(chatRetryState(user.id, id, jobId)?.safe, false);
  // Reproduce an older browser that still has a Retry offer for this job.
  const stale = notice(id, jobId);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  // Keep the provider failure persistent: each click must still admit only one attempted continuation.
  model.use(async () => { await held; return { status: 400, error: { message: 'Provider still rejects the request' } }; });
  try {
    if (order === 'retry-first') await refused(id, stale.seq);
    assert.equal((await postResume(id, jobId)).status, 200);
    const retry = await postRetry(id, stale.seq);
    assert.equal(retry.status, 409);
    assert.equal((await retry.json() as any).code, 'not_retryable');
    assert.equal(jobCount(id), 1);
    release(); await settleAgentJobs();
    assert.equal(model.requests.length, 1);
    assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(jobId) as any).state, 'uncertain');
    assert.equal((db.prepare("SELECT count(*) n FROM agent_jobs WHERE bot_id=? AND state IN ('queued','running')").get(id) as any).n, 0);
    assert.ok(listRows(id).some(r => r.body.type === 'notice' && r.body.checkpoint?.resumable));
  } finally { release(); }
});

test('Retry admitted before a legacy checkpoint becomes resumable prevents Resume from making a second copy', async () => {
  const id = bot(), jobId = failedJob(id), row = notice(id, jobId);
  cp.checkpoint(jobId);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  model.use(async () => { await held; return { output: [msg('One retried answer.')] }; });
  try {
    const retry = await postRetry(id, row.seq);
    assert.equal(retry.status, 200);
    const receipt = await retry.json() as any;
    db.prepare("UPDATE agent_jobs SET state='uncertain' WHERE id=?").run(jobId);
    cp.postCheckpointReport(jobId, 'Review the legacy checkpoint.');
    assert.equal(cp.hasResumableCheckpoint(jobId), false);
    assert.ok(listRows(id).some(r => r.body.type === 'notice' && r.body.checkpoint?.resumable === false));
    const resume = await postResume(id, jobId);
    assert.equal(resume.status, 409);
    assert.match((await resume.json() as any).error, /already has a Retry continuation/);
    assert.equal(jobCount(id), 2);
    release(); await settleAgentJobs();
    assert.equal(model.requests.length, 1);
    assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(receipt.jobIds[0]) as any).state, 'completed');
    assert.equal((await postResume(id, jobId)).status, 409, 'a completed Retry still owns its effects');
  } finally { release(); }
});

for (const state of ['queued', 'running', 'completed', 'uncertain', 'cancelled']) test(`Resume child guard: ${state}`, () => {
  const id = bot(), jobId = failedJob(id), child = failedJob(id, jobId);
  cp.checkpoint(jobId);
  db.prepare("UPDATE agent_jobs SET state='uncertain' WHERE id=?").run(jobId);
  db.prepare('UPDATE agent_jobs SET state=? WHERE id=?').run(state, child);
  if (state === 'cancelled') assert.equal(cp.resumeCheckpoint(user.id, id, jobId).id, jobId);
  else assert.throws(() => cp.resumeCheckpoint(user.id, id, jobId), /already has a Retry continuation/);
  // These are admission-only fixtures, never scheduled.
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE bot_id=?").run(id);
});

for (const tool of ['send_email', 'fetch_emails']) for (const failure of ['returned-error', 'timeout', 'network', 'provider']) {
  test(`MCP ${tool} ${failure}: unknown write refuses Retry; a read keeps it`, async t => {
    const id = bot();
    const server = saveMcpServer(user.id, { name: 'MCP outcome fixture', transport: 'http', url: 'https://mcp.example.test', botIds: [id] });
    db.prepare('UPDATE mcp_servers SET tools=? WHERE id=?').run(JSON.stringify([{ name: tool, inputSchema: { type: 'object', properties: {} } }]), server.id);
    const name = mcpToolName(server, tool);
    db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, `${name}:bot:${id}`);
    t.mock.method(Client.prototype, 'connect', async () => {});
    const executed = t.mock.method(Client.prototype, 'callTool', async () => {
      if (failure === 'returned-error') return { isError: true, content: [{ type: 'text', text: 'The action response was lost.' }] };
      if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      if (failure === 'provider') throw Object.assign(new Error('Unavailable'), { status: 503 });
      throw new TypeError('fetch failed');
    });
    model.use((_body, i) => i === 0 ? { output: [call(name, {})] }
      : { status: 400, error: { message: 'Provider rejected the continuation' } });
    try {
      const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
      assert.equal(executed.mock.callCount(), 1);
      assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any).state, 'uncertain');
      const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
      if (row.body.type !== 'notice') assert.fail();
      assert.equal(chatRetryState(user.id, id, jobId)?.safe, tool === 'fetch_emails');
      if (tool === 'fetch_emails') assert.deepEqual(row.body.retry, { text });
      else {
        assert.equal(row.body.retry, undefined);
        assert.equal(row.body.recovery?.activity[0].status, 'uncertain');
        updateRow(id, row.seq, { ...row.body, retry: { text } });
        model.use(() => ({ output: [msg('Should not run.')] }));
        await refused(id, row.seq);
      }
    } finally { await closeMcpSessions(server.id); db.prepare('DELETE FROM mcp_servers WHERE id=?').run(server.id); }
  });
}

test('MCP metadata lookup failure refuses Retry and still writes the loop failure notice', async () => {
  const id = bot();
  const server = saveMcpServer(user.id, { name: 'Broken metadata', transport: 'http', url: 'https://mcp.example.test', botIds: [id] });
  const name = mcpToolName(server, 'send_email');
  try {
    model.use(() => {
      const jobId = (db.prepare("SELECT id FROM agent_jobs WHERE bot_id=? AND state='running'").get(id) as any).id;
      dispatch(id, jobId, name, 'completed');
      db.prepare("UPDATE mcp_servers SET tools='invalid json' WHERE id=?").run(server.id);
      return { status: 400, error: { message: 'Provider rejected the request' } };
    });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
    if (row.body.type !== 'notice') assert.fail();
    assert.equal(row.body.retry, undefined);
    assert.equal(row.body.recovery?.activity[0].status, 'done');
    assert.equal(chatRetryState(user.id, id, jobId)?.safe, false);
    updateRow(id, row.seq, { ...row.body, retry: { text } });
    model.use(() => ({ output: [msg('Should not run.')] }));
    await refused(id, row.seq);
  } finally { db.prepare('DELETE FROM mcp_servers WHERE id=?').run(server.id); }
});

test('older notice without a job id admits one retry and replays it even after model access is removed', async () => {
  const id = bot(), row = notice(id);
  assert.equal(chatRetryState(user.id, id)?.safe, true);
  const responses = await Promise.all(Array.from({ length: 3 }, () => postRetry(id, row.seq)));
  const receipts = await Promise.all(responses.map(async r => { assert.equal(r.status, 200); return r.json() as any; }));
  assert.equal(receipts.filter(r => !r.replayed).length, 1);
  receipts.forEach(r => assert.deepEqual(r.jobIds, receipts[0].jobIds));
  await settleAgentJobs();
  process.env.DIRECT_API_KEY = '';
  try {
    const replay = await postRetry(id, row.seq);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { jobIds: receipts[0].jobIds, replayed: true });
    assert.equal(jobCount(id), 1); assert.equal(model.requests.length, 1);
  } finally { process.env.DIRECT_API_KEY = 'fixture'; }
});

for (const job of ['absent', 'missing', 'failed'] as const) test(`no plan/key: ${job} job notice returns the connect code, never not_retryable`, async () => {
  const id = bot(), row = notice(id, job === 'absent' ? undefined : job === 'missing' ? 'missing-job' : failedJob(id));
  const before = jobCount(id);
  process.env.DIRECT_API_KEY = '';
  try {
    const response = await postRetry(id, row.seq);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: NEEDS_MODEL_ACCESS, error: MODEL_ACCESS_NOTICE });
    assert.equal(jobCount(id), before); assert.equal(model.requests.length, 0);
  } finally { process.env.DIRECT_API_KEY = 'fixture'; }
});

const cases: [string, string, Record<string, unknown>, boolean][] = [
  ['save_file', 'completed', {}, false], ['save_file', 'uncertain', {}, false], ['save_file', 'dispatching', {}, false],
  ['save_file', 'failed', {}, true], ['save_file', 'queued', {}, true],
  ['fetch_url', 'completed', {}, true], ['fetch_url', 'uncertain', {}, true], ['fetch_url', 'dispatching', {}, true],
  ['computer_screenshot', 'completed', {}, true], ['browser_snapshot', 'uncertain', {}, true],
  ['browser_click', 'completed', {}, false], ['open_browser', 'uncertain', {}, false],
  ['browser_navigate', 'dispatching', {}, false], ['shell', 'completed', {}, false],
  ['SWARM_APPS_EXECUTE', 'completed', { tool_slug: 'GMAIL_FETCH_EMAILS' }, true],
  ['SWARM_APPS_EXECUTE', 'completed', { tool_slug: 'GMAIL_SEND_EMAIL' }, false],
  ['SWARM_APPS_EXECUTE', 'uncertain', {}, false], ['unknown_tool', 'uncertain', {}, false],
  ['execute_code', 'completed', {}, true],
];
for (const [tool, state, args, safe] of cases) test(`ledger ${tool}/${state}/${JSON.stringify(args)}: Retry ${safe ? 'allowed' : 'refused'}`, async () => {
  const id = bot(), jobId = failedJob(id);
  dispatch(id, jobId, tool, state, args);
  const row = notice(id, jobId), result = chatRetryState(user.id, id, jobId)!;
  assert.equal(result.safe, safe);
  assert.equal(result.recovery?.activity.length, 1);
  if (state === 'failed') assert.equal(result.recovery?.activity[0].status, 'error');
  if (!safe) {
    assert.match((await refused(id, row.seq)).error, /must be checked/);
    assert.equal(result.recovery?.activity[0].status, state === 'completed' ? 'done' : 'uncertain');
  } else {
    const response = await postRetry(id, row.seq);
    assert.equal(response.status, 200);
    const receipt = await response.json() as any;
    const trigger = JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(receipt.jobIds[0]) as any).trigger);
    assert.equal(trigger.parentJobId, jobId);
    await settleAgentJobs();
    assert.equal(model.requests.length, 1);
  }
});

test('a completed write in an ancestor or sibling blocks retry even without a visible tool row', async () => {
  const id = bot(), parent = failedJob(id), child = failedJob(id, parent), sibling = failedJob(id, parent);
  dispatch(id, sibling, 'save_file', 'completed', {}, false);
  for (const jobId of [parent, child]) {
    assert.equal(chatRetryState(user.id, id, jobId)?.safe, false);
    await refused(id, notice(id, jobId).seq);
  }
});

for (const state of ['queued', 'running']) test(`active ${state} family continuation blocks a second copy`, async () => {
  const id = bot(), parent = failedJob(id), child = jobs.acceptJob(id, { type: 'user', text, parentJobId: parent });
  if (state === 'running') jobs.beginJob(child.id);
  try {
    assert.equal(chatRetryState(user.id, id, parent)?.safe, false);
    assert.match((await refused(id, notice(id, parent).seq)).error, /already has a continuation/);
  } finally { jobs.finishJob(child.id, false); }
});

for (const [tool, outcome, safe] of [
  ['save_file', 'completed', false], ['save_file', 'uncertain', false], ['save_file', 'failed', true], ['fetch_url', 'completed', true],
] as const) test(`loop notice and route after ${tool}/${outcome}`, async () => {
  const id = bot(), def = toolMap.get(tool)!, original = def.impl;
  def.impl = async () => {
    if (outcome === 'uncertain') throw new Error('Connection lost after dispatch');
    return { output: 'Fixture result.', summary: 'Fixture result.', isError: outcome === 'failed' };
  };
  model.use((_body, i) => i === 0 ? { output: [call(tool, tool === 'save_file' ? { filename: 'fixture.txt', content: 'fixture' } : { url: 'https://example.test' }, 'fixture_call')] }
    : { status: 503, error: { message: 'Provider unavailable' } });
  try {
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    const row = listRows(id, { limit: 500 }).find(r => r.body.type === 'notice' && r.body.terminal)!;
    assert.equal(row.body.type, 'notice');
    if (row.body.type !== 'notice') assert.fail();
    assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE bot_id=?').get(id) as any).state, outcome);
    model.use(() => ({ output: [msg('Fixture answer.')] }));
    if (safe) {
      assert.deepEqual(row.body.retry, { text });
      assert.equal((await postRetry(id, row.seq)).status, 200);
      await settleAgentJobs();
    } else {
      assert.equal(row.body.retry, undefined);
      assert.equal(row.body.recovery?.jobId, jobId);
      assert.equal(row.body.recovery?.activity[0].status, outcome === 'completed' ? 'done' : 'uncertain');
      assert.match(row.body.text, /must be checked/);
      await refused(id, row.seq);
      // An old browser's Retry offer must recheck the ledger too.
      updateRow(id, row.seq, { ...row.body, retry: { text } });
      assert.match((await refused(id, row.seq)).error, /must be checked/);
    }
  } finally { def.impl = original; }
});

test('watchdog stall after a failed step retains recovery activity and offers Retry', async () => {
  const id = bot();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  model.use(async (_body, i) => {
    if (i === 0) return { output: [call('open_browser', { url: 'https://example.test' }, 'offline_browser')] };
    await held; return { output: [msg('Late response.')] };
  });
  try {
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    const row = listRows(id, { limit: 500 }).find(r => r.body.type === 'notice' && r.body.terminal)!;
    if (row.body.type !== 'notice') assert.fail();
    assert.match(row.body.text, /^Stopped: no progress/);
    assert.deepEqual(row.body.retry, { text });
    assert.equal(row.body.recovery?.jobId, jobId);
    assert.deepEqual(row.body.recovery?.activity.map(a => a.status), ['error']);
    assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE bot_id=?').get(id) as any).state, 'failed');
    release(); model.use(() => ({ output: [msg('Fixture answer.')] }));
    assert.equal((await postRetry(id, row.seq)).status, 200);
    await settleAgentJobs();
  } finally { release(); }
});

test('a local computer disconnect after the first command remains uncertain, never ComputerNotReady', async () => {
  const id = bot(), server = http.createServer();
  attachCompanionSocket(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/api/companion`);
  try {
    await once(socket, 'open');
    const welcome = once(socket, 'message');
    socket.send(JSON.stringify({ type: 'hello', token: createPairing(user.id), name: 'Fixture PC', width: 1000, height: 600 }));
    assert.equal(JSON.parse(String((await welcome)[0])).type, 'welcome');
    socket.on('message', data => {
      const message = JSON.parse(String(data));
      if (typeof message.id === 'number') socket.send(JSON.stringify({ id: message.id, result: {} }));
    });
    const screen = await localProvider.screen(user.id, id);
    await screen.openUrl('https://example.test');
    dropCompanion(user.id);
    await assert.rejects(screen.screenshot(), error => error instanceof ComputerError && !(error instanceof ComputerNotReady));
    // A new action with no connection has not dispatched anything.
    await assert.rejects(localProvider.screen(user.id, id), ComputerNotReady);
  } finally {
    socket.terminate(); dropCompanion(user.id);
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for (const mode of ['off', 'log'] as const) test(`chat_restart_recovery ${mode} preserves the legacy notice and retry trigger`, async () => {
  setOverride(user.id, 'chat_restart_recovery', mode);
  const id = bot();
  model.use((_body, i) => i === 0 ? { output: [call('save_file', { filename: 'legacy.txt', content: 'fixture' })] }
    : { status: 503, error: { message: 'Provider unavailable' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  const row = listRows(id, { limit: 500 }).find(r => r.body.type === 'notice' && r.body.terminal)!;
  if (row.body.type !== 'notice') assert.fail();
  assert.equal(chatRetryState(user.id, id, jobId), undefined);
  assert.deepEqual(row.body.retry, { text }); assert.equal(row.body.recovery, undefined);
  assert.doesNotMatch(row.body.text, /must be checked/);
  model.use(() => ({ output: [msg('Fixture answer.')] }));
  const response = await postRetry(id, row.seq); assert.equal(response.status, 200);
  const receipt = await response.json() as any;
  await settleAgentJobs();
  assert.deepEqual(JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(receipt.jobIds[0]) as any).trigger),
    { type: 'user', text, retryOf: row.seq });
});
