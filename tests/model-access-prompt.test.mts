// No plan and no API key: an owner-fixable connect prompt, never an error, never retried.
// Retry re-runs a failed request on its original message and never adds a second user bubble.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-access-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), DEV_LOGIN: '1',
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'model-access-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture',
  OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0',
});
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in model access tests'); });
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../server/src/bots.js');
const { listRows, loadHistory } = await import('../server/src/store.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { hasModelAccess, llmClient } = await import('../server/src/lib/llm.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { MODEL_ACCESS_NOTICE, NEEDS_MODEL_ACCESS, NO_LLM_KEY, ModelAccessRequired, isModelAccessRequired, isModelAccessText } = await import('../server/src/lib/model-access.js');
const { isFailedSendNotice, isModelAccessNotice, isRetriedNotice } = await import('../web/src/lib/noticeKinds.ts');
const { api } = await import('../server/src/routes.js');
const { modelsApi } = await import('../server/src/routes-models.js');
const { apiErrorHandler } = await import('../server/src/lib/json.js');
const { Hono } = await import('hono');
const app = new Hono().onError(apiErrorHandler).route('/api', api).route('/api', modelsApi);

// The client is built while a key exists; its sends are mocked. Tests remove the key for "no access".
let modelCalls = 0, failNext = 0;
mock.method(llmClient(360_000).responses, 'create', async () => {
  modelCalls++;
  if (failNext > 0) { failNext--; throw new Error('Provider unavailable'); }
  return (async function* () {
    const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixture reply.', annotations: [] }] };
    yield { type: 'response.output_item.done', item };
    yield { type: 'response.completed', response: { output: [item] } };
  })();
});
const withKey = (value: boolean) => { process.env.DIRECT_API_KEY = value ? 'fixture' : ''; };

const response = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'model-access@example.test', name: 'Test account' }) });
assert.equal(response.status, 200);
const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('model-access@example.test') as any).id as string;
const cookie = response.headers.get('set-cookie')!.split(';')[0];
let sequence = 0;
function bot() {
  const value = createBot(userId, { name: `Quinn ${++sequence}`, description: 'Answer questions.' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active', confirmed_at=? WHERE bot_id=?").run(Date.now(), value.id);
  return value.id;
}
const post = (url: string, body?: unknown) => app.request(url, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const send = (botId: string, submissionId: string, text = 'Hello, what can you do?') => post(`/api/bots/${botId}/messages`, { text, submissionId });
const retry = (botId: string, seq: number) => post(`/api/bots/${botId}/rows/${seq}/retry`);
const userRows = (botId: string) => listRows(botId).filter(row => row.body.type === 'message' && row.body.role === 'user');
const notices = (botId: string) => listRows(botId).filter(row => row.body.type === 'notice');
const jobs = (botId: string) => db.prepare('SELECT id FROM agent_jobs WHERE bot_id=?').all(botId) as { id: string }[];
const historyUserTexts = (botId: string, text: string) => loadHistory(botId).filter((item: any) => item.role === 'user' && JSON.stringify(item.content).includes(text));
after(async () => { withKey(true); await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('access: a selected plan or the server key counts; neither is the no-plan state', () => {
  withKey(false);
  assert.equal(hasModelAccess(userId), false);
  withKey(true);
  assert.equal(hasModelAccess(userId), true);
  withKey(false);
  selectCli(userId, 'codex');
  assert.equal(hasModelAccess(userId), true, 'a connected plan');
  selectCli(userId, null);
  assert.equal(hasModelAccess(userId), false);
  withKey(true);
});

test('/api/models tells the composer when there is no plan or key', async () => {
  withKey(false);
  const none = await (await app.request('/api/models', { headers: { cookie } })).json();
  assert.equal(none.access, 'none');
  withKey(true);
  const ready = await (await app.request('/api/models', { headers: { cookie } })).json();
  assert.equal(ready.access, 'ready');
});

test('no plan and no key: the message shows once and the reply is a connect prompt, not an error, never retried', async () => {
  withKey(false);
  const id = bot(), calls = modelCalls;
  assert.equal((await send(id, 'no-access-1')).status, 200);
  await settleAgentJobs();
  // Give any automatic retry a chance to appear: there must be none.
  await new Promise(resolve => setTimeout(resolve, 300));
  await settleAgentJobs();
  assert.equal(userRows(id).length, 1, 'exactly one user bubble');
  const rows = notices(id);
  assert.equal(rows.length, 1);
  const body = rows[0].body as any;
  assert.equal(body.code, NEEDS_MODEL_ACCESS);
  assert.equal(body.tone, 'warn');
  assert.equal(body.text, MODEL_ACCESS_NOTICE);
  assert.equal(body.retry, undefined, 'never offers a retry');
  assert.doesNotMatch(body.text, /Something went wrong|retry/i);
  assert.equal(jobs(id).length, 1, 'one run, no automatic retry');
  assert.equal(modelCalls, calls, 'no model request');
  assert.deepEqual(historyUserTexts(id, 'Hello, what can you do?'), [], 'not left in model history to be answered twice later');
  // The client shows it as the connect prompt, not as a failed send.
  assert.equal(isModelAccessNotice(body), true);
  assert.equal(isFailedSendNotice(body), false);
  // Retrying it is refused: it is owner-fixable, not a failure.
  const refused = await retry(id, rows[0].seq);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'not_retryable');
  // A replayed send returns the original receipt without another bubble.
  assert.equal((await send(id, 'no-access-1')).status, 200);
  assert.equal(userRows(id).length, 1);
  withKey(true);
});

test('retry re-runs a failed request on the same message: one bubble, one run for any number of taps', async () => {
  withKey(true);
  const id = bot(), calls = modelCalls;
  failNext = 1;
  assert.equal((await send(id, 'fails-once', 'Summarize my notes.')).status, 200);
  await settleAgentJobs();
  const [failure] = notices(id);
  assert.ok(failure, 'the failure notice');
  assert.equal((failure.body as any).tone, 'error');
  assert.deepEqual((failure.body as any).retry, { text: 'Summarize my notes.' });
  assert.equal(isFailedSendNotice(failure.body), true);
  // Concurrent taps (and a replay after the run) all return the same run.
  const responses = await Promise.all(Array.from({ length: 6 }, () => retry(id, failure.seq)));
  const receipts = await Promise.all(responses.map(async r => { assert.equal(r.status, 200); return r.json(); }));
  for (const receipt of receipts) assert.deepEqual(receipt.jobIds, receipts[0].jobIds);
  assert.equal(receipts.filter(receipt => !receipt.replayed).length, 1);
  await settleAgentJobs();
  const replay = await (await retry(id, failure.seq)).json();
  assert.deepEqual(replay, { jobIds: receipts[0].jobIds, replayed: true });
  assert.equal(userRows(id).length, 1, 'no duplicate user bubble');
  assert.equal(jobs(id).length, 2, 'the original run and one retry');
  assert.equal(modelCalls - calls, 2);
  const retried = listRows(id).find(row => row.seq === failure.seq)!;
  assert.equal((retried.body as any).retriedJobId, receipts[0].jobIds[0]);
  assert.equal(isRetriedNotice(retried.body), true);
  assert.ok(listRows(id).some(row => row.body.type === 'message' && row.body.role === 'assistant' && row.body.text === 'Fixture reply.'));
  assert.equal(historyUserTexts(id, 'Summarize my notes.').length, 1, 'the request is in model history once');
});

test('retry without a plan or key is refused as the connect state and starts nothing', async () => {
  withKey(true);
  const id = bot();
  failNext = 1;
  assert.equal((await send(id, 'fails-then-no-access', 'Draft a reply.')).status, 200);
  await settleAgentJobs();
  const [failure] = notices(id);
  withKey(false);
  const refused = await retry(id, failure.seq);
  assert.equal(refused.status, 409);
  const body = await refused.json();
  assert.equal(body.code, NEEDS_MODEL_ACCESS);
  assert.equal(body.error, MODEL_ACCESS_NOTICE);
  assert.equal(jobs(id).length, 1);
  assert.equal(userRows(id).length, 1);
  withKey(true);
});

test('the no-access error and every stored form of it are recognized', () => {
  assert.equal(isModelAccessRequired(new ModelAccessRequired()), true);
  assert.equal(isModelAccessRequired(new Error(NO_LLM_KEY)), true);
  assert.equal(isModelAccessRequired(new Error('Provider unavailable')), false);
  for (const text of [MODEL_ACCESS_NOTICE, `Something went wrong: ${NO_LLM_KEY}`,
    'Something went wrong: Connect a subscription in Settings → Subscriptions, or add a model key in Settings → API keys.'])
    assert.equal(isModelAccessText(text), true, text);
  assert.equal(isModelAccessText('Something went wrong: Provider unavailable'), false);
  const legacy = { type: 'notice' as const, text: `Something went wrong: ${NO_LLM_KEY}`, tone: 'error' as const, retry: { text: 'Hello' } };
  assert.equal(isModelAccessNotice(legacy), true);
  assert.equal(isFailedSendNotice(legacy), false, 'a stored no-access error is not offered as Tap to retry');
});

test('new copy has no em or en dashes', () => {
  for (const text of [MODEL_ACCESS_NOTICE, fs.readFileSync(new URL('../web/src/components/ModelAccessPrompt.tsx', import.meta.url), 'utf8'),
    fs.readFileSync(new URL('../server/src/lib/model-access.ts', import.meta.url), 'utf8')])
    assert.doesNotMatch(text, /[\u2013\u2014]/);
});
