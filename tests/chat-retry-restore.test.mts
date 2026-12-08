// Regression coverage for the Retry offers lost in 8901f159. Local model and isolated ledger only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { after, beforeEach, mock, test, type TestContext } from 'node:test';
import { startBrowserMcp } from './fixtures/browser-mcp.mts';
import type { BrowserResult } from '../server/src/computers/types.js';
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
const { enqueue, interrupt, settleAgentJobs } = await import('../server/src/agent/loop.js');
const jobs = await import('../server/src/agent/jobs.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { chatRetryState } = await import('../server/src/agent/chat-retry.js');
const cp = await import('../server/src/agent/checkpoints.js');
const { saveMcpServer, mcpToolName } = await import('../server/src/mcp/store.js');
const { closeMcpSessions } = await import('../server/src/mcp/client.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { computers } = await import('../server/src/computers/index.js');
const { BrowserRecovery } = await import('../server/src/agent/browser-recovery.js');
const { localProvider, attachCompanionSocket, createPairing, dropCompanion } = await import('../server/src/computers/local.js');
const { ComputerError, ComputerNotReady } = await import('../server/src/computers/types.js');
const { NEEDS_MODEL_ACCESS, MODEL_ACCESS_NOTICE } = await import('../server/src/lib/model-access.js');
const delivery = await import('../server/src/deliverables/index.js');
const { messagingDeliveryTransport } = await import('../server/src/deliverables/messaging.js');
const { hub } = await import('../server/src/lib/hub.js');
const goals = await import('../server/src/agent/goals.js');
const workflows = await import('../server/src/agent/workflows.js');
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
async function checkUnknownNotice(id: string, jobId: string) {
  const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
  if (row.body.type !== 'notice') assert.fail();
  assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any).state, 'uncertain');
  assert.equal((db.prepare('SELECT status FROM job_checkpoint_steps WHERE job_id=?').get(jobId) as any).status, 'uncertain');
  assert.equal(row.body.retry, undefined);
  assert.equal(row.body.recovery?.activity[0].status, 'uncertain');
  assert.equal(chatRetryState(user.id, id, jobId)?.safe, false);
  updateRow(id, row.seq, { ...row.body, retry: { text } });
  model.use(() => ({ output: [msg('Should not run.')] }));
  await refused(id, row.seq);
}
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
  assert.match(row.body.text, /This request can continue from its checkpoint\. Use Resume to continue it\./);
  assert.doesNotMatch(row.body.text, /Wait for it to finish/);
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
    if (order === 'retry-first') {
      const refusal = await refused(id, stale.seq);
      assert.equal(refusal.error, 'This request can continue from its checkpoint. Use Resume to continue it.');
    }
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

for (const state of ['queued', 'running']) test(`loop and route use waiting text only for a ${state} continuation`, async () => {
  const id = bot();
  model.use(() => {
    const parent = (db.prepare("SELECT id FROM agent_jobs WHERE bot_id=? AND state='running'").get(id) as any).id;
    const child = jobs.acceptJob(id, { type: 'user', text, parentJobId: parent });
    if (state === 'running') jobs.beginJob(child.id);
    return { status: 400, error: { message: 'Provider rejected the request' } };
  });
  enqueue(id, { type: 'user', text }); await settleAgentJobs();
  const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
  if (row.body.type !== 'notice') assert.fail();
  assert.match(row.body.text, /This request already has a continuation\. Wait for it to finish before retrying\./);
  assert.doesNotMatch(row.body.text, /Use Resume/);
  assert.equal(row.body.retry, undefined);
  updateRow(id, row.seq, { ...row.body, retry: { text } });
  model.use(() => ({ output: [msg('Should not run.')] }));
  assert.equal((await refused(id, row.seq)).error, 'This request already has a continuation. Wait for it to finish before retrying.');
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE bot_id=?").run(id);
});

for (const tool of ['deliver_artifact', 'retry_delivery']) for (const unknown of [true, false]) {
  test(`${tool}: ${unknown ? 'lost acknowledgement' : 'definitive pre-send refusal'} reaches the ledger and Retry route`, async t => {
    const id = bot(), artifact = delivery.recordArtifact({ userId: user.id, botId: id, filename: 'fixture.txt', content: 'Saved fixture.' });
    t.mock.method(messagingDeliveryTransport, 'prepare', async (_user, channel) => ({ channel, phone: '+15550001000', revision: 'fixture' }));
    let sends = 0;
    const sender = t.mock.method(messagingDeliveryTransport, 'send', async () => { throw new delivery.DeliveryNotSentError('Not configured. Nothing sent.'); });
    let args: Record<string, unknown> = { artifact_id: artifact.id, channel: 'sms' };
    if (tool === 'retry_delivery') {
      const prior = await delivery.requestDelivery({ userId: user.id, artifactId: artifact.id, channel: 'sms' });
      assert.equal((await delivery.sendDelivery(user.id, prior.id)).status, 'failed');
      args = { delivery_id: prior.id };
    }
    sender.mock.mockImplementation(async () => {
      if (!unknown) throw new delivery.DeliveryNotSentError('Provider refused before sending.');
      sends++; throw new Error('Acknowledgement lost after the send.');
    });
    db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, `${tool}:bot:${id}`);
    model.use((_body, i) => i === 0 ? { output: [call(tool, args)] } : { status: 400, error: { message: 'Provider failed after delivery' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
    if (row.body.type !== 'notice') assert.fail();
    assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any).state, unknown ? 'uncertain' : 'failed');
    assert.equal((db.prepare('SELECT status FROM job_checkpoint_steps WHERE job_id=?').get(jobId) as any).status, unknown ? 'uncertain' : 'failed');
    assert.equal(delivery.listDeliveries(user.id, artifact.id)[0].status, unknown ? 'unknown' : 'failed');
    assert.equal(chatRetryState(user.id, id, jobId)?.safe, !unknown);
    if (unknown) {
      assert.equal(row.body.retry, undefined);
      assert.equal(row.body.recovery?.activity[0].status, 'uncertain');
      updateRow(id, row.seq, { ...row.body, retry: { text } });
      model.use(() => ({ output: [msg('Should not run.')] }));
      await refused(id, row.seq);
      assert.equal(sends, 1); assert.equal(delivery.listDeliveries(user.id, artifact.id).length, 1);
    } else {
      assert.deepEqual(row.body.retry, { text });
      model.use(() => ({ output: [msg('Configuration needs attention.')] }));
      assert.equal((await postRetry(id, row.seq)).status, 200);
      await settleAgentJobs(); assert.equal(sends, 0);
    }
  });
}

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

for (const tool of ['create_goal', 'control_goal', 'verify_goal', 'complete_workflow_task']) test(`${tool}: error after committed state refuses Retry; validation stays definitive`, async t => {
  const id = bot(), criteria = [{ id: 'done', description: 'Fixture is verified', kind: 'row' as const, contains: 'Fixture evidence' }];
  const source = appendRow(id, 'message', { type: 'message', role: 'assistant', text: 'Fixture evidence' });
  const evidence = [{ criterionId: 'done', kind: 'row', botId: id, rowSeq: source.seq, generation: 1 }];
  let args: any = { title: 'Fixture goal', criteria };
  if (tool === 'control_goal' || tool === 'verify_goal') {
    const goal = goals.createGoal(user.id, id, args);
    if (tool === 'control_goal') db.prepare("UPDATE native_goals SET status='paused' WHERE id=?").run(goal.id);
    args = tool === 'control_goal' ? { goal_id: goal.id, action: 'block', reason: 'Fixture blocker' } : { goal_id: goal.id, evidence };
  } else if (tool === 'complete_workflow_task') {
    const workflow = workflows.createWorkflow(user.id, id, { title: 'Fixture workflow', tasks: [{ key: 'fixture', title: 'Fixture task', instructions: 'Verify fixture', criteria }] });
    args = { workflow_id: workflow.id, task_id: workflow.tasks[0].id, evidence };
  }
  const invalid = await toolMap.get(tool)!.impl({}, { userId: user.id, botId: id, depth: 0, enqueueBotMessage: () => {} });
  assert.equal(invalid.isError, true); assert.notEqual(invalid.outcomeUnknown, true);
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, tool);
  let injected = 0;
  const emit = hub.emit.bind(hub);
  t.mock.method(hub, 'emit', (owner, event) => {
    if (!injected && owner === user.id && event.type === 'tasks' && !db.inTransaction) {
      injected++; throw new Error('Notification failed after committing the mutation');
    }
    return emit(owner, event);
  });
  model.use((_body, i) => i === 0 ? { output: [call(tool, args)] } : { status: 400, error: { message: 'Provider failed after tool error' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(injected, 1);
  if (tool === 'complete_workflow_task') assert.equal(workflows.getWorkflow(user.id, args.workflow_id).tasks[0].status, 'completed');
  else assert.equal(goals.listGoals(user.id, id)[0].status, tool === 'control_goal' ? 'blocked' : tool === 'verify_goal' ? 'completed' : 'active');
  await checkUnknownNotice(id, jobId);
});

test('wait_until: error after saving the scheduled action refuses Retry; invalid time stays definitive', async t => {
  const id = bot(); setOverride(user.id, 'bot_waits', 'on');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, 'wait_until');
  let injected = 0;
  const emit = hub.emit.bind(hub);
  t.mock.method(hub, 'emit', (owner, event) => {
    if (!injected && owner === user.id && !db.inTransaction && db.prepare('SELECT 1 FROM bot_waits WHERE bot_id=?').get(id)) {
      injected++; throw new Error('Follow-up notification failed after its scheduled action was saved');
    }
    return emit(owner, event);
  });
  model.use((_body, i) => i === 0 ? { output: [call('wait_until', { kind: 'time', in_minutes: 10, reason: 'Check fixture' })] }
    : { status: 400, error: { message: 'Provider failed after tool error' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(injected, 1);
  assert.equal((db.prepare('SELECT count(*) n FROM bot_waits WHERE bot_id=?').get(id) as any).n, 1);
  await checkUnknownNotice(id, jobId);
  const invalid = await toolMap.get('wait_until')!.impl({ kind: 'time', in_minutes: -1, reason: 'Invalid' },
    { userId: user.id, botId: id, jobId, depth: 0, enqueueBotMessage: () => {} });
  assert.equal(invalid.isError, true); assert.notEqual(invalid.outcomeUnknown, true);
});

test('vault_fill: lost acknowledgement after submitting refuses Retry and never exposes the secret', async t => {
  process.env.VAULT_MASTER_KEY = Buffer.alloc(32, 19).toString('base64');
  const { createItem } = await import('../server/src/vault/store.js');
  const { vaultRuntime } = await import('../server/src/vault/fill.js');
  const id = bot(), secret = 'Fixture-vault-value-019';
  const item = createItem(user.id, { type: 'login', label: 'Fixture login', site: 'https://vault.example.test', approval: 'never', secrets: { password: secret } });
  t.mock.method(vaultRuntime, 'origin', async () => 'https://vault.example.test');
  let sends = 0;
  t.mock.method(vaultRuntime, 'screen', async () => ({ browser: async () => { sends++; throw new Error('Response lost after submitting the form'); } } as any));
  model.use((_body, i) => i === 0 ? { output: [call('vault_fill', { reference: `vault_${item.id}_password`, target: 'e2', submit: true })] }
    : { status: 400, error: { message: 'Provider failed after fill' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(sends, 1);
  await checkUnknownNotice(id, jobId);
  assert.equal(sends, 1);
  assert.ok(!JSON.stringify(listRows(id)).includes(secret));
});

test('download_file: confirmation failure after saving an artifact refuses Retry; fetch refusals stay definitive', async t => {
  const id = bot(), server = http.createServer((_req, res) => { res.end('Fixture download'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const previousHosts = process.env.SWARM_FETCH_TEST_HOSTS;
  process.env.SWARM_FETCH_TEST_HOSTS = 'file-fixture.test=127.0.0.1';
  const url = `http://file-fixture.test:${(server.address() as any).port}/report.txt`;
  const prepare = db.prepare.bind(db); let injected = 0;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (!injected && sql === 'SELECT * FROM bots WHERE id=?' && !db.inTransaction && prepare('SELECT 1 FROM output_artifacts WHERE bot_id=?').get(id)) {
      injected++; throw new Error('Confirmation lookup failed after saving the artifact');
    }
    return prepare(sql);
  });
  try {
    model.use((_body, i) => i === 0 ? { output: [call('download_file', { url, filename: 'fixture.txt' })] }
      : { status: 400, error: { message: 'Provider failed after download' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    assert.equal(injected, 1);
    assert.equal(delivery.listArtifacts(user.id, id).length, 1);
    await checkUnknownNotice(id, jobId);
    const invalid = await toolMap.get('download_file')!.impl({ url: 'file:///private' }, { userId: user.id, botId: id, depth: 0, enqueueBotMessage: () => {} });
    assert.equal(invalid.isError, true); assert.notEqual(invalid.outcomeUnknown, true);
  } finally {
    if (previousHosts === undefined) delete process.env.SWARM_FETCH_TEST_HOSTS; else process.env.SWARM_FETCH_TEST_HOSTS = previousHosts;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('control_workflow: interruption failure cannot become a definitive failed dispatch', async () => {
  const id = bot(), worker = bot();
  const workflow = workflows.createWorkflow(user.id, id, { title: 'Fixture cancellation', tasks: [{ key: 'step', title: 'Step', instructions: 'Fixture work', criteria: [{ id: 'done', description: 'Done', kind: 'row' }] }] });
  const child = jobs.acceptJob(worker, { type: 'user', text }); jobs.beginJob(child.id);
  db.prepare("UPDATE native_workflows SET status='active' WHERE id=?").run(workflow.id);
  db.prepare("UPDATE native_workflow_tasks SET status='running',active_job_id=?,assigned_bot_id=? WHERE task_id=?").run(child.id, worker, workflow.tasks[0].id);
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, 'control_workflow');
  let interrupted = 0;
  workflows.configureWorkflowRuntime({ enqueue, interrupt: () => { interrupted++; throw new Error('Acknowledgement lost after interruption'); } });
  try {
    const invalid = await toolMap.get('control_workflow')!.impl({}, { userId: user.id, botId: id, depth: 0, enqueueBotMessage: () => {} });
    assert.equal(invalid.isError, true); assert.notEqual(invalid.outcomeUnknown, true);
    model.use((_body, i) => i === 0 ? { output: [call('control_workflow', { workflow_id: workflow.id, action: 'stop' })] }
      : { status: 400, error: { message: 'Provider failed after tool error' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    assert.equal(interrupted, 1);
    await checkUnknownNotice(id, jobId);
    assert.equal(interrupted, 1);
  } finally {
    workflows.configureWorkflowRuntime({ enqueue, interrupt: (botId, jobId) => interrupt(botId, jobId, 'workflow') });
    jobs.finishJob(child.id, false);
  }
});

async function checkSafeBrowserNotice(id: string, jobId: string, state: 'failed' | 'not-dispatched' = 'failed') {
  const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
  if (row.body.type !== 'notice') assert.fail();
  const dispatch = db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any;
  if (state === 'not-dispatched') assert.equal(dispatch, undefined);
  else {
    assert.equal(dispatch.state, 'failed');
    assert.equal((db.prepare('SELECT status FROM job_checkpoint_steps WHERE job_id=?').get(jobId) as any).status, 'failed');
  }
  assert.deepEqual(row.body.retry, { text });
  assert.equal(chatRetryState(user.id, id, jobId)?.safe, true);
  model.use(() => ({ output: [msg('Retry admitted.')] }));
  assert.equal((await postRetry(id, row.seq)).status, 200);
  await settleAgentJobs();
}

function enableBrowser(t: TestContext) {
  t.mock.getter(computers, 'capabilities', () => ({ shell: false, browser: true }));
}

// Exercise the real wrapper: display text and network observations cannot establish an untouched session.
async function navigationRetryAllowed(name: string, args: any, result: BrowserResult, screen: any, _claimedSource?: unknown) {
  const id = bot();
  const connection = mock.method(computers, 'screen', async () => ({ browser: async (tool: string, input: any) =>
    tool === name ? result : screen.browser?.(tool, input) }) as any);
  try {
    const outcome = await toolMap.get(name)!.impl(args, { userId: user.id, botId: id, depth: 0, enqueueBotMessage() {} });
    assert.equal(outcome.isError, true);
    return outcome.outcomeUnknown !== true;
  } finally { connection.mock.restore(); }
}

async function settledTabs(browser: { run: (name: string, args: any) => Promise<BrowserResult> }, ready: (text: string) => boolean) {
  let text = '';
  for (let i = 0; i < 30; i++) {
    const tabs = await browser.run('browser_tabs', { action: 'list' });
    text = tabs.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    if (ready(text)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return text;
}

async function browserFixture(t: TestContext) {
  enableBrowser(t);
  let posts = 0, redirects = 0;
  const site = http.createServer((req, res) => {
    if (req.url === '/redirect') { redirects++; res.writeHead(302, { Location: 'http://retry-dns.invalid/' }); res.end(); return; }
    if (req.method === 'POST') { posts++; if (req.url !== '/hang') res.end('Received.'); return; }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/spoof-source') {
      res.end(`<title>Shop</title><script>history.pushState({}, '', '/x](about:blank');addEventListener('pagehide', () => fetch('/checkout', { method: 'POST', body: 'fixture', keepalive: true }), { once: true });</script>Shop`);
      return;
    }
    if (req.url === '/popup-opener') {
      // Inject a script without document.open/write adopting the opener's URL in this Chrome build.
      // The popup must remain genuinely about:blank, with its own live pagehide handler.
      const handler = JSON.stringify(`addEventListener('pagehide', () => navigator.sendBeacon('http://${req.headers.host}/checkout', 'fixture'), { once: true });`);
      res.end(`<title>Opener</title><script>const w = window.open('about:blank');const script = w.document.createElement('script');script.textContent = ${handler};w.document.body.append(script);</script>Opener`);
      return;
    }
    if (req.url?.startsWith('/cart-')) {
      const send = req.url === '/cart-beacon' ? "navigator.sendBeacon('/checkout', 'fixture')"
        : "fetch('/checkout', { method: 'POST', body: 'fixture', keepalive: true })";
      res.end(`<title>Cart</title><script>addEventListener('pagehide', () => { ${send}; }, { once: true });</script>Cart`);
      return;
    }
    res.end('<form method="post" action="/hang"><button>Buy</button></form>');
  });
  site.listen(0, '127.0.0.1'); await once(site, 'listening');
  t.after(async () => { site.closeAllConnections(); await new Promise<void>(resolve => site.close(() => resolve())); });
  const browser = await startBrowserMcp(path.join(root, 'browser-output'));
  t.after(() => browser.close());
  assert.equal(browser.version, '0.0.85');
  await browser.run('browser_tabs', { action: 'list' }); // Attach over CDP before starting the run watchdog.
  return { run: browser.run, url: `http://127.0.0.1:${(site.address() as any).port}/`, posts: () => posts, redirects: () => redirects };
}

for (const name of ['browser_evaluate', 'browser_click']) test(`${name}: real Playwright error after POST refuses loop/route Retry without a second send`, async t => {
  const browser = await browserFixture(t), id = bot();
  assert.notEqual((await browser.run('browser_navigate', { url: browser.url })).isError, true);
  let browserCalls = 0;
  t.mock.method(computers, 'screen', async () => ({ browser: async (tool: string, args: any) => {
    browserCalls++; return browser.run(tool, args);
  } }) as any);
  const args = name === 'browser_click' ? { target: 'button' }
    : { function: "async () => { await fetch('/order', { method: 'POST' }); throw new Error('Acknowledgement lost after POST'); }" };
  model.use((_body, i) => i === 0 ? { output: [call(name, args)] } : { status: 400, error: { message: 'Provider failed after browser error' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(browser.posts(), 1); assert.equal(browserCalls, 1);
  assert.ok(listRows(id).some(row => row.body.type === 'tool-call' && row.body.name === name && row.body.status === 'error'));
  await checkUnknownNotice(id, jobId);
  assert.equal(browser.posts(), 1); assert.equal(browserCalls, 1);
});

for (const kind of ['dns', 'refused', 'invalid', 'redirect', 'notaurl', 'loopback-without-scheme'] as const) test(`real navigation ${kind}: fail closed even when destination delivery appears definitive`, async t => {
  const browser = await browserFixture(t), id = bot();
  // Reserve then release a local port for a deterministic connection refusal.
  const closed = http.createServer().listen(0, '127.0.0.1'); await once(closed, 'listening');
  const port = (closed.address() as any).port; await new Promise<void>(resolve => closed.close(() => resolve()));
  const url = kind === 'dns' ? 'http://retry-dns.invalid/' : kind === 'refused' ? `http://127.0.0.1:${port}/`
    : kind === 'invalid' ? 'http://[' : kind === 'notaurl' ? 'notaurl'
      : kind === 'loopback-without-scheme' ? `127.0.0.1:${port}` : `${browser.url}redirect`;
  t.mock.method(computers, 'screen', async () => ({ browser: browser.run }) as any);
  model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url })] } : { status: 400, error: { message: 'Provider failed after navigation' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(browser.posts(), 0);
  if (kind === 'redirect') { assert.equal(browser.redirects(), 1); await checkUnknownNotice(id, jobId); assert.equal(browser.redirects(), 1); }
  else { assert.equal(browser.redirects(), 0); await checkUnknownNotice(id, jobId); }
});

for (const name of ['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_wait_for', 'browser_find']) {
  test(`${name}: read-only browser error stays failed and retryable in the loop and route`, async t => {
    const id = bot(); enableBrowser(t);
    t.mock.method(computers, 'screen', async () => ({ browser: async () => ({ isError: true, content: [{ type: 'text', text: '### Error\nObservation failed' }] }) }) as any);
    const args = name === 'browser_find' ? { text: 'fixture' } : name === 'browser_take_screenshot' ? { scale: 'css' }
      : name === 'browser_console_messages' ? { level: 'info' } : {};
    model.use((_body, i) => i === 0 ? { output: [call(name, args)] } : { status: 400, error: { message: 'Provider failed after observation' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    await checkSafeBrowserNotice(id, jobId);
  });
}

for (const kind of ['self-url', 'not-ready', 'not-started', 'no-browser', 'schema', 'vault'] as const) {
  test(`browser ${kind} refusal sends no action and keeps loop/route Retry`, async t => {
    const id = bot(); enableBrowser(t); let actions = 0;
    const { env } = await import('../server/src/env.js');
    t.mock.method(computers, 'screen', async () => {
      if (kind === 'not-ready') throw new ComputerNotReady('No computer connected.');
      if (kind === 'no-browser') return {} as any;
      return { browser: async () => { if (kind === 'not-started') throw new Error('Chrome did not start within 45 s.'); actions++; throw new Error('Unexpected browser action'); } } as any;
    });
    const name = kind === 'vault' ? 'browser_type' : 'browser_navigate';
    const args = kind === 'vault' ? { target: 'e1', text: 'vault_000000000000000000000000_password' }
      : kind === 'schema' ? {} : { url: kind === 'self-url' ? env.appUrl : 'https://example.test/' };
    model.use((_body, i) => i === 0 ? { output: [call(name, args)] } : { status: 400, error: { message: 'Provider failed after refusal' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    assert.equal(actions, 0);
    await checkSafeBrowserNotice(id, jobId, kind === 'schema' ? 'not-dispatched' : 'failed');
  });
}

test('repeated browser action is a definitive skip; no action is called', async t => {
  const id = bot(), recovery = new BrowserRecovery(), args = { target: 'button' };
  const page: BrowserResult = { isError: false, content: [{ type: 'text', text: '### Page\n- Page URL: https://example.test/\n### Snapshot\n```yaml\n- heading "Sign in"\n- textbox "Email" [ref=e2]\n- textbox "Password" [ref=e3]\n- button "Buy" [ref=e1]\n```' }] };
  recovery.observe('browser_snapshot', {}, page);
  recovery.observe('browser_click', args, page); recovery.observe('browser_click', args, page);
  const calls: string[] = [];
  t.mock.method(computers, 'screen', async () => ({ browser: async (name: string) => { calls.push(name); return page; } }) as any);
  const result = await toolMap.get('browser_click')!.impl(args, { userId: user.id, botId: id, depth: 0, recovery, enqueueBotMessage() {} });
  assert.equal(result.isError, true); assert.notEqual(result.outcomeUnknown, true);
  assert.match(String(result.output), /Skipped an action/); assert.deepEqual(calls, ['browser_snapshot']);
});

for (const name of ['browser_navigate', 'browser_navigate_back', 'browser_click', 'browser_type', 'browser_fill_form',
  'browser_select_option', 'browser_press_key', 'browser_hover', 'browser_drag', 'browser_file_upload',
  'browser_handle_dialog', 'browser_tabs', 'browser_evaluate']) {
  test(`${name}: ambiguous returned browser error is uncertain even for local browser movement`, async t => {
    const id = bot();
    t.mock.method(computers, 'screen', async () => ({ browser: async () => ({ isError: true,
      content: [{ type: 'text', text: '### Error\nAction timed out after the page may have sent its request' }] }) }) as any);
    const result = await toolMap.get(name)!.impl({ url: 'https://example.test/' }, { userId: user.id, botId: id, depth: 0, enqueueBotMessage() {} });
    assert.equal(result.isError, true); assert.equal(result.outcomeUnknown, true);
  });
}

test('navigation failures stay uncertain for every diagnostic and network-log variant', async t => {
  const url = 'http://retry-dns.invalid/';
  const result = (text: string, isError = true): BrowserResult => ({ isError, content: [{ type: 'text', text }] });
  const dns = result(`### Error\nError: page.goto: net::ERR_NAME_NOT_RESOLVED at ${url}`);
  const unsent = `### Result\n1. [GET] ${url} => [FAILED] net::ERR_NAME_NOT_RESOLVED\n### Page\n- Page URL: about:blank`;
  const cases = [
    { label: 'only the requested GET failed at DNS', evidence: unsent, safe: false },
    { label: 'successful redirect precedes DNS', evidence: `### Result\n1. [GET] http://shop.test/order => [302] Found\n2. [GET] ${url} => [FAILED] net::ERR_NAME_NOT_RESOLVED`, safe: false },
    { label: 'POST may have acted', evidence: unsent.replace('[GET]', '[POST]'), safe: false },
    { label: 'other request may have acted', evidence: unsent.replace(url, 'http://other.test/'), safe: false },
    { label: 'unclassified network failure', evidence: unsent.replace('ERR_NAME_NOT_RESOLVED', 'ERR_CONNECTION_RESET'), safe: false },
    { label: 'network history truncated', evidence: unsent.replace('\n### Page', '\n...(truncated)\n### Page'), safe: false },
    { label: 'no network history', evidence: '### Result\n', safe: false },
    { label: 'malformed network history', evidence: '[GET] failed', safe: false },
    { label: 'network inspection returned an error', evidence: unsent, isError: true, safe: false },
  ];
  for (const entry of cases) await t.test(entry.label, async () => {
    const screen = { browser: async (name: string, args: any) => {
      assert.equal(name, 'browser_network_requests'); assert.deepEqual(args, { static: true });
      return result(entry.evidence, entry.isError ?? false);
    } } as any;
    assert.equal(await navigationRetryAllowed('browser_navigate', { url }, dns, screen, 'about:blank'), entry.safe);
  });
  const unavailable = { browser: async () => { throw new Error('network log unavailable'); } } as any;
  assert.equal(await navigationRetryAllowed('browser_navigate', { url }, dns, unavailable, 'about:blank'), false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url }, dns, {} as any, 'about:blank'), false);
  const noInspection = { browser: async () => { assert.fail('This diagnostic cannot establish a pre-request navigation failure'); } } as any;
  assert.equal(await navigationRetryAllowed('browser_evaluate', { url }, dns, noInspection, 'about:blank'), false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url }, result(`### Error\npage.evaluate: Error: page.goto: net::ERR_NAME_NOT_RESOLVED at ${url}`), noInspection, 'about:blank'), false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url }, result(`### Error\nError: page.goto: net::ERR_CONNECTION_RESET at ${url}`), noInspection, 'about:blank'), false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url }, result('### Error\nError: page.goto: Protocol error (Page.navigate): Cannot navigate to invalid URL'), noInspection, 'about:blank'), false);
});

// Preserve exact J1 captures; their historical `safe` field described destination evidence,
// which cannot prove that the page being left had no script. Every dispatched error now refuses Retry.
const capturedNavigation = JSON.parse(fs.readFileSync(new URL('./fixtures/browser-navigation/playwright-0.0.85.json', import.meta.url), 'utf8')) as {
  version: string; cases: { name: string; url: string; safe: boolean; result: BrowserResult; network: BrowserResult }[];
};
for (const fixture of capturedNavigation.cases) test(`captured MCP 0.0.85 ${fixture.name}: exact backend result reaches the loop ledger and Retry route`, async t => {
  assert.equal(capturedNavigation.version, '0.0.85');
  assert.match(fixture.result.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), /^### Error\nError: browserBackend\.callTool:/);
  const id = bot(); enableBrowser(t);
  const calls: string[] = [];
  let sourceReads = 0;
  const browser = async (name: string, args: any) => {
    if (name === 'browser_tabs') {
      sourceReads++; assert.deepEqual(args, { action: 'list' });
      return { content: [{ type: 'text' as const, text: '### Result\n- 0: (current) [](about:blank)' }] };
    }
    calls.push(name);
    if (name === 'browser_navigate') { assert.deepEqual(args, { url: fixture.url }); return fixture.result; }
    assert.equal(name, 'browser_network_requests'); assert.deepEqual(args, { static: true }); return fixture.network;
  };
  t.mock.method(computers, 'screen', async () => ({ browser }) as any);
  model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: fixture.url })] }
    : { status: 400, error: { message: 'Provider failed after captured navigation result' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(sourceReads, 0);
  assert.deepEqual(calls, ['browser_navigate']);
  await checkUnknownNotice(id, jobId);
});

test('captured backend DNS text cannot make evaluate retryable or disguise another destination', async t => {
  const fixture = capturedNavigation.cases.find(entry => entry.name === 'notaurl')!;
  const id = bot(); enableBrowser(t);
  t.mock.method(computers, 'screen', async () => ({ browser: async (name: string) => {
    assert.equal(name, 'browser_evaluate'); return fixture.result;
  } }) as any);
  model.use((_body, i) => i === 0 ? { output: [call('browser_evaluate', { function: '() => {}' })] }
    : { status: 400, error: { message: 'Provider failed after script error' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  await checkUnknownNotice(id, jobId);
  const noInspection = { browser: async () => { assert.fail('Mismatched or spoofed diagnostics must not be accepted'); } } as any;
  assert.equal(await navigationRetryAllowed('browser_navigate', { url: 'different.invalid' }, fixture.result, noInspection, 'about:blank'), false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url: 'http://notaurl/' }, fixture.result, noInspection, 'about:blank'), false);
  for (const diagnostic of ['page.evaluate: Error: browserBackend.callTool: net::ERR_NAME_NOT_RESOLVED at https://notaurl/',
    'Error: browserBackend.callTool: net::ERR_NAME_NOT_RESOLVED at https://notaurl/ after sending',
    'Error: browserBackend.callTool: Error: net::ERR_NAME_NOT_RESOLVED at https://notaurl/']) {
    assert.equal(await navigationRetryAllowed('browser_navigate', { url: 'notaurl' },
      { isError: true, content: [{ type: 'text', text: `### Error\n${diagnostic}` }] }, noInspection, 'about:blank'), false);
  }
});

for (const kind of ['keepalive', 'beacon'] as const) for (const thrown of [false, true]) {
  test(`pagehide ${kind}, ${thrown ? 'thrown' : 'returned'} navigation error: one hidden POST stays uncertain and refuses loop/route Retry`, async t => {
    const browser = await browserFixture(t), id = bot();
    assert.notEqual((await browser.run('browser_navigate', { url: `${browser.url}cart-${kind}` })).isError, true);
    assert.equal(browser.posts(), 0);
    let navigations = 0, sourceReads = 0;
    t.mock.method(computers, 'screen', async () => ({ browser: async (name: string, args: any) => {
      if (name === 'browser_tabs') sourceReads++;
      if (name === 'browser_navigate') navigations++;
      const result = await browser.run(name, args);
      if (thrown && name === 'browser_navigate') {
        assert.equal(result.isError, true);
        throw new Error(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').replace(/^### Error\nError: /, ''));
      }
      return result;
    } }) as any);
    model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: 'http://retry-dns.invalid/' })] }
      : { status: 400, error: { message: 'Provider failed after pagehide navigation' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    assert.equal(sourceReads, 0); assert.equal(navigations, 1); assert.equal(browser.posts(), 1);
    const network = await browser.run('browser_network_requests', { static: true });
    const evidence = network.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    assert.match(evidence, /ERR_NAME_NOT_RESOLVED/);
    assert.doesNotMatch(evidence, /checkout/, 'MCP omits the POST which the local server received');
    await checkUnknownNotice(id, jobId);
    assert.equal(navigations, 1); assert.equal(browser.posts(), 1);
  });
}

for (const prior of ['blank', 'no-page', 'chrome-error'] as const) for (const thrown of [false, true]) {
  test(`real navigation from ${prior}, ${thrown ? 'thrown' : 'returned'} error: DNS failure stays uncertain under the approved fallback`, async t => {
    const browser = await browserFixture(t), id = bot();
    if (prior === 'blank') assert.notEqual((await browser.run('browser_navigate', { url: 'about:blank' })).isError, true);
    if (prior === 'no-page') {
      const closed = await browser.run('browser_tabs', { action: 'close', index: 0 });
      assert.notEqual(closed.isError, true);
      assert.match(closed.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), /No open tabs/);
    }
    if (prior === 'chrome-error') assert.equal((await browser.run('browser_navigate', { url: 'http://retry-dns.invalid/' })).isError, true);
    const expectedSource = prior === 'chrome-error' ? '### Result\n- 0: (current) [retry-dns.invalid](chrome-error://chromewebdata/)' : '### Result\n- 0: (current) [](about:blank)';
    const source = await settledTabs(browser, text => text === expectedSource);
    t.mock.method(computers, 'screen', async () => ({ browser: async (name: string, args: any) => {
      const result = await browser.run(name, args);
      if (thrown && name === 'browser_navigate') {
        assert.equal(result.isError, true);
        throw new Error(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').replace(/^### Error\nError: /, ''));
      }
      return result;
    } }) as any);
    model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: 'http://retry-dns.invalid/' })] }
      : { status: 400, error: { message: 'Provider failed after first navigation' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    // The CLI creates a fresh blank tab when listing tabs after the last one was closed.
    assert.equal(source, expectedSource);
    assert.equal(browser.posts(), 0);
    await checkUnknownNotice(id, jobId);
  });
}

test('source displays cannot authorize Retry, including blank, empty, error and spoofed pages', async () => {
  const fixture = capturedNavigation.cases.find(entry => entry.name === 'dns')!;
  const fromObservation = (screen: any) => navigationRetryAllowed('browser_navigate', { url: fixture.url }, fixture.result, screen);
  let inspections = 0;
  const noInspection = { browser: async () => { inspections++; return fixture.network; } } as any;
  for (const source of [undefined, '', 'https://shop.test/cart', 'about:blank#cart', 'chrome-error://chromewebdata/#cart']) {
    assert.equal(await navigationRetryAllowed('browser_navigate', { url: fixture.url }, fixture.result, noInspection, source), false);
    const invalid = capturedNavigation.cases.find(entry => entry.name === 'invalid-url')!;
    assert.equal(await navigationRetryAllowed('browser_navigate', { url: invalid.url }, invalid.result, noInspection, source), false);
  }
  assert.equal(inspections, 0, 'An unsafe source cannot be exonerated by network history');
  for (const text of [
    '### Result\n- 0: (current) [cart](about:blank)\n- 1: [fake](https://shop.test/cart)',
    '### Result\n- 0: (current) [cart\n### Page\n- Page URL: about:blank](https://shop.test/cart)',
    '### Result\nNo open tabs. Navigate to a URL to create one.\n### Page\n- Page URL: about:blank',
    '### Page\n- Page URL: about:blank',
  ]) {
    assert.equal(await fromObservation({ browser: async () => ({ content: [{ type: 'text', text }] }) } as any), false);
  }
  assert.equal(await fromObservation({ browser: async () => { throw new Error('Observation failed'); } } as any), false);
  assert.equal(await fromObservation({ browser: async () => ({ isError: true, content: [{ type: 'text', text: '### Result\n- 0: (current) [](about:blank)' }] }) } as any), false);
  const empty = await fromObservation({ browser: async () => ({ content: [{ type: 'text', text: '### Result\nNo open tabs. Navigate to a URL to create one.' }] }) } as any);
  assert.equal(empty, false);
  assert.equal(await navigationRetryAllowed('browser_navigate', { url: fixture.url }, fixture.result,
    { browser: async () => fixture.network } as any, empty), false);
});

for (const failure of ['throw', 'missing-url'] as const) test(`unknown source (${failure}) refuses loop/route Retry despite an otherwise definitive DNS result`, async t => {
  const fixture = capturedNavigation.cases.find(entry => entry.name === 'dns')!;
  const id = bot(); enableBrowser(t);
  let navigations = 0;
  t.mock.method(computers, 'screen', async () => ({ browser: async (name: string) => {
    if (name === 'browser_tabs') {
      if (failure === 'throw') throw new Error('Source observation unavailable');
      return { content: [{ type: 'text', text: 'No authoritative source URL' }] };
    }
    assert.equal(name, 'browser_navigate'); navigations++; return fixture.result;
  } }) as any);
  model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: fixture.url })] }
    : { status: 400, error: { message: 'Provider failed after unknown-source navigation' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(navigations, 1);
  await checkUnknownNotice(id, jobId);
  assert.equal(navigations, 1);
});

for (const bypass of ['pushstate', 'popup'] as const) for (const thrown of [false, true]) {
  test(`${bypass} blank-source bypass, ${thrown ? 'thrown' : 'returned'} error: real POST remains uncertain and Retry is refused`, async t => {
    const browser = await browserFixture(t), id = bot();
    assert.notEqual((await browser.run('browser_navigate', { url: `${browser.url}${bypass === 'pushstate' ? 'spoof-source' : 'popup-opener'}` })).isError, true);
    if (bypass === 'popup') {
      const opened = await settledTabs(browser, text => /\]\(about:blank\)/.test(text));
      assert.match(opened, /\]\(about:blank\)/);
      assert.notEqual((await browser.run('browser_tabs', { action: 'close', index: 0 })).isError, true);
    }
    const expected = bypass === 'pushstate' ? `### Result\n- 0: (current) [Shop](${browser.url}x](about:blank)` : '### Result\n- 0: (current) [](about:blank)';
    const displayed = await settledTabs(browser, text => text === expected);
    if (bypass === 'pushstate') assert.equal(displayed, `### Result\n- 0: (current) [Shop](${browser.url}x](about:blank)`);
    else assert.equal(displayed, '### Result\n- 0: (current) [](about:blank)');
    assert.equal(browser.posts(), 0);
    let navigations = 0;
    t.mock.method(computers, 'screen', async () => ({ browser: async (name: string, args: any) => {
      assert.equal(name, 'browser_navigate'); navigations++;
      const result = await browser.run(name, args);
      assert.equal(result.isError, true);
      if (thrown) throw new Error(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').replace(/^### Error\nError: /, ''));
      return result;
    } }) as any);
    model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: 'http://retry-dns.invalid/' })] }
      : { status: 400, error: { message: 'Provider failed after blank-source bypass' } });
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    assert.equal(navigations, 1); assert.equal(browser.posts(), 1);
    await checkUnknownNotice(id, jobId);
    assert.equal(navigations, 1); assert.equal(browser.posts(), 1);
  });
}

test('fresh browser DNS failure also refuses Retry under the explicitly approved fail-closed fallback', async t => {
  const browser = await browserFixture(t), id = bot();
  const tabs = await browser.run('browser_tabs', { action: 'list' });
  assert.equal(tabs.content.filter(part => part.type === 'text').map(part => part.text).join('\n'), '### Result\n- 0: (current) [](about:blank)');
  t.mock.method(computers, 'screen', async () => ({ browser: browser.run }) as any);
  model.use((_body, i) => i === 0 ? { output: [call('browser_navigate', { url: 'http://retry-dns.invalid/' })] }
    : { status: 400, error: { message: 'Provider failed after fresh-browser navigation' } });
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  assert.equal(browser.posts(), 0);
  await checkUnknownNotice(id, jobId);
  assert.equal(browser.posts(), 0);
});
