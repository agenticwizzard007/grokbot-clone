import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-empty-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'stop-empty-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: 'http://127.0.0.1:1', INKBOX_TUNNEL: '0',
});
const { executions } = await import('./fixtures/stop-voice-backends.mjs');
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, getLive } = await import('../server/src/store.js');
const { enqueue, interrupt, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'stop-fixture@example.test', name: 'QA account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, 'GMAIL_FETCH_EMAILS');
db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES(?,?,'always_allow')").run(user.id, 'GMAIL_SEND_EMAIL');
setOverride(user.id, 'chat_restart_recovery', 'on');
let mode = 'slow', calls = 0, slug = 'GMAIL_FETCH_EMAILS';
mock.method(llmClient(360_000).responses, 'create', async () => (async function* () {
  if (slug === 'GMAIL_SEND_EMAIL' && calls > 0) throw Object.assign(new Error('Provider rejected the continuation'), { status: 400 });
  const output = mode === 'empty' ? [] : calls++ === 0 ? [{ type: 'function_call', call_id: 'fixture-call', name: 'SWARM_APPS_EXECUTE', arguments: JSON.stringify({ connectionId: mode === 'not-connected' ? 'missing-connection' : 'fixture-gmail', revision: 1, tool_slug: slug, arguments: { scenario: mode } }) }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Local fixture read completed.' }] }];
  yield { type: 'response.completed', response: { output } };
})());
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });
function bot(scenario: string, tool = 'GMAIL_FETCH_EMAILS') {
  mode = scenario; calls = 0; slug = tool;
  const bot = createBot(user.id, { name: 'Stop fixture' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  return bot.id;
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(r => setTimeout(r, 5)); }
  assert.fail('Fixture did not reach running tool');
}
for (const scenario of ['failed', 'expired', 'timeout', 'gateway-timeout', 'empty']) {
  test(`S-01: ${scenario} ends with an actionable terminal error and ledger-safe retry`, async () => {
    const id = bot(scenario);
    enqueue(id, { type: 'user', text: 'Read the local fixture.' }); await settleAgentJobs();
    const rows = listRows(id), notice = rows.find(r => r.body.type === 'notice' && r.body.terminal)?.body as any;
    assert.equal(notice?.tone, 'error');
    assert.match(notice.text, scenario === 'empty' ? /without a reply/i : scenario.includes('timeout') ? /Gmail:.*timed out/ : scenario === 'expired' ? /Gmail:.*rejected authorization/ : /Gmail:.*could not be completed/);
    assert.deepEqual(notice.retry, { text: 'Read the local fixture.' });
    assert.doesNotMatch(notice.text, /Stopped\.|private fixture/);
    assert.equal(getLive(id).isRunning, false);
  });
}
test('S-01: closing and reopening SSE does not cancel a slow tool run', async () => {
  const id = bot('slow');
  const stream = await app.request('/api/events', { headers: { cookie } });
  const reader = stream.body!.getReader(); await reader.read();
  const count = executions.length;
  enqueue(id, { type: 'user', text: 'Read the local fixture.' });
  await until(() => executions.length > count);
  await reader.cancel();
  assert.equal(getLive(id).isRunning, true);
  const resumed = await app.request('/api/events', { headers: { cookie } });
  const next = resumed.body!.getReader(); await next.read(); await next.cancel();
  await settleAgentJobs();
  assert.ok(listRows(id).some(r => r.body.type === 'message' && r.body.text === 'Local fixture read completed.'));
  assert.equal(listRows(id).some(r => r.body.type === 'notice'), false);
});
for (const source of ['user', 'system'] as const) {
  test(`S-01: ${source} interruption is explicitly attributed`, async () => {
    const id = bot('slow'), count = executions.length;
    enqueue(id, { type: 'user', text: 'Read the local fixture.' });
    await until(() => executions.length > count);
    if (source === 'user') assert.equal((await app.request(`/api/bots/${id}/interrupt`, { method: 'POST', headers: { cookie } })).status, 200);
    else interrupt(id);
    await settleAgentJobs();
    const notice = listRows(id).find(r => r.body.type === 'notice')?.body as any;
    assert.equal(notice.terminal, true);
    assert.match(notice.text, source === 'user' ? /You stopped/ : /server action.*retry/);
    assert.equal(notice.tone, source === 'user' ? 'info' : 'error');
    assert.equal(!!notice.retry, source !== 'user');
  });
}

// A failed read can be repeated; a send whose response was lost cannot. Exercise the real adapter and loop ledger.
for (const [scenario, state] of [
  ['slow', 'completed'], ['failed', 'uncertain'], ['timeout', 'uncertain'], ['gateway-timeout', 'uncertain'],
  ['network', 'uncertain'], ['provider', 'uncertain'], ['expired', 'failed'], ['access', 'failed'],
  ['validation', 'failed'], ['not-found', 'failed'], ['rate-limit', 'failed'], ['not-connected', 'failed'],
] as const) {
  test(`S-01: GMAIL_SEND_EMAIL ${scenario} records ${state} and gates Retry by the external outcome`, async () => {
    const id = bot(scenario, 'GMAIL_SEND_EMAIL'), text = 'Send the fixture email.';
    const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
    const row = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)!;
    assert.equal(row.body.type, 'notice');
    if (row.body.type !== 'notice') assert.fail();
    assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any).state, state);
    assert.equal((db.prepare('SELECT status FROM job_checkpoint_steps WHERE job_id=?').get(jobId) as any).status, state);
    if (state === 'failed') assert.deepEqual(row.body.retry, { text });
    else {
      assert.equal(row.body.retry, undefined);
      assert.equal(row.body.recovery?.jobId, jobId);
      assert.deepEqual(row.body.recovery?.activity.map(s => s.status), [state === 'completed' ? 'done' : 'uncertain']);
      assert.match(row.body.text, /must be checked/);
      // A stale Retry button cannot bypass the same write fence at admission.
      (await import('../server/src/store.js')).updateRow(id, row.seq, { ...row.body, retry: { text } });
      const response = await app.request(`/api/bots/${id}/rows/${row.seq}/retry`, { method: 'POST', headers: { cookie } });
      assert.equal(response.status, 409);
      assert.equal((await response.json() as any).code, 'not_retryable');
      assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(id) as any).n, 1);
    }
  });
}

for (const scenario of ['network', 'provider', 'validation', 'not-connected']) test(`S-01: read-only ${scenario} keeps Retry`, async () => {
  const id = bot(scenario), text = 'Read the local fixture.';
  const jobId = enqueue(id, { type: 'user', text }); await settleAgentJobs();
  const notice = listRows(id).find(r => r.body.type === 'notice' && r.body.terminal)?.body as any;
  assert.deepEqual(notice.retry, { text });
  assert.equal((db.prepare('SELECT state FROM tool_dispatches WHERE job_id=?').get(jobId) as any).state, 'failed');
});

for (const scenario of ['denied', 'timeout', 'network'] as const) {
  test(`S-02: voice session ${scenario} returns a safe reason and creates no call`, async t => {
    const id = bot('slow');
    const before = listRows(id).length;
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
      if (!String(input).endsWith('/realtime/client_secrets')) return original(input, init);
      assert.ok(init.signal instanceof AbortSignal);
      if (scenario === 'denied') return Response.json({ error: 'private provider detail' }, { status: 403 });
      if (scenario === 'timeout') throw new DOMException('private provider detail', 'TimeoutError');
      throw new Error('private provider detail');
    });
    const response = await app.request('/api/voice/session', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ botId: id }) });
    assert.equal(response.status, 502);
    const body = await response.json() as any;
    assert.match(body.error, scenario === 'denied' ? /rejected.*permissions/ : scenario === 'timeout' ? /timed out/ : /could not be reached/);
    assert.doesNotMatch(body.error, /private provider detail/);
    assert.equal(listRows(id).length, before);
  });
}
