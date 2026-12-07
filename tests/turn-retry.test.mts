// S2: in-turn retry of safe model failures (flag turn_retry). PAR-01..04, MPR-06.2.
// Run: npm run test:turn-retry
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call, type Handler } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-retry-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'turn-retry-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
delete process.env.SWARM_FLAG_TURN_RETRY;
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, getLive } = await import('../server/src/store.js');
const { enqueue, interrupt, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { setOverride, isOn } = await import('../server/src/lib/flags.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const retry = await import('../server/src/agent/turn-retry.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'turn-retry@example.test', name: 'Retry account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const B42 = "The model service didn't answer after 3 tries. Nothing was changed by this step. Try again in a minute.";
const B43 = 'The model ended without a reply twice. Try again, or switch this bot to another model.';
const TODAY_EMPTY = 'Something went wrong: The model ended without a reply. Please retry your request.';
const unavailable = { status: 503, error: { message: 'upstream overloaded' } } as const;

function mode(m: 'off' | 'log' | 'on') { setOverride(user.id, 'turn_retry', m === 'off' ? null : m); }
function bot() {
  const b = createBot(user.id, { name: 'Retry bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
function view(id: string) {
  const rows = listRows(id, { limit: 500 }).map(r => r.body as any);
  const notices = rows.filter(r => r.type === 'notice');
  return {
    said: rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string),
    notices, errors: notices.filter(n => n.tone === 'error'), tools: rows.filter(r => r.type === 'tool-call'),
    dispatches: (db.prepare('SELECT COUNT(*) AS n FROM tool_dispatches WHERE bot_id=?').get(id) as { n: number }).n,
    observations: db.prepare("SELECT kind,mode,decision FROM gate_observations WHERE bot_id=? AND flag='turn_retry' ORDER BY rowid").all(id) as { kind: string; mode: string; decision: string }[],
  };
}
// Every turn asserts that no tool call was dispatched twice (MPR-06.2).
async function turn(id: string, h: Handler, text = 'What is 2+2?') { model.use(h); enqueue(id, { type: 'user', text }); await settleAgentJobs(); assertNoDoubleDispatch(id); return view(id); }
const until = async (check: () => boolean, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await new Promise(r => setTimeout(r, 5)); } return false; };
// Every dispatch row belongs to exactly one tool-call row: nothing ran twice.
function assertNoDoubleDispatch(id: string) {
  const dup = db.prepare('SELECT call_id, COUNT(*) AS n FROM tool_dispatches WHERE bot_id=? GROUP BY call_id HAVING n > 1').all(id);
  assert.deepEqual(dup, []);
}

beforeEach(() => mode('off'));

test('PAR-04: one retry owner, the SDK keeps maxRetries 0', () => {
  assert.equal((llmClient() as any).maxRetries, 0);
  assert.deepEqual([...retry.RETRY_DELAYS_MS], [1000, 3000, 8000]);
  assert.equal(retry.retryingDetail(2), 'The model service hiccupped. Trying again (2 of 3).');
  assert.equal(retry.TRANSIENT_GAVE_UP, B42);
  assert.equal(retry.EMPTY_TWICE, B43);
});

test('PAR-01: 503 then 200 gives one reply and no error row', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? unavailable : { output: [msg('4.')] });
  assert.deepEqual(v.said, ['4.']);
  assert.deepEqual(v.notices, []);
  assert.equal(model.requests.length, 2);
  assert.deepEqual(v.observations, [{ kind: 'transient', mode: 'on', decision: 'retried' }]);
  assert.equal(v.dispatches, 0);
});

test('B4.1: the activity line names the retry during the wait', async () => {
  mode('on');
  const id = bot();
  model.use((_b, i) => i === 0 ? unavailable : { output: [msg('ok')] });
  enqueue(id, { type: 'user', text: 'Hello?' });
  assert.ok(await until(() => getLive(id).activity?.detail === 'The model service hiccupped. Trying again (1 of 3).', 3000));
  await settleAgentJobs();
  assert.deepEqual(view(id).said, ['ok']);
});

test('PAR-01/B4.2: 503 four times ends with B4.2 after waits of 1, 3 and 8 s', async () => {
  mode('on');
  const id = bot(), at: number[] = [];
  const started = Date.now();
  const v = await turn(id, () => { at.push(Date.now()); return unavailable; });
  assert.equal(model.requests.length, 4);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  for (const [i, want] of [1000, 3000, 8000].entries()) assert.ok(gaps[i] >= want - 50 && gaps[i] < want + 1500, `gap ${i} ${gaps[i]}`);
  assert.ok(Date.now() - started >= 12000);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, B42);
  assert.equal(v.errors[0].terminal, true);
  assert.deepEqual(v.errors[0].retry, { text: 'What is 2+2?' });
  assert.deepEqual(v.said, []);
  assert.deepEqual(v.observations.map(o => o.decision), ['retried', 'retried', 'retried', 'gave_up']);
  assert.equal(v.dispatches, 0);
  assert.equal(getLive(id).isRunning, false);
});

test('B4.4 (G1): a stream cut after text started is retried; the preview is replaced, never duplicated', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? { breakAfterText: 'Tea is ' } : { output: [msg('Tea is a calming drink.')] }, 'Write one sentence about tea.');
  assert.equal(model.requests.length, 2);
  // A dropped stream reads as transient (connection closed). The partial preview left no row; the retry's reply is the only one.
  assert.deepEqual(v.said, ['Tea is a calming drink.']);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.observations, [{ kind: 'stream_cut', mode: 'on', decision: 'retried' }]);
});

test('PAR-02: empty then text gives text', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? { output: [] } : { output: [msg('Here it is.')] });
  assert.deepEqual(v.said, ['Here it is.']);
  assert.deepEqual(v.notices, []);
  assert.equal(model.requests.length, 2);
  assert.deepEqual(v.observations, [{ kind: 'empty', mode: 'on', decision: 'retried' }]);
  // The empty attempt never entered model history: the retry sees the same input.
  const turnInput = (body: any) => body.input.filter((i: any) => i.role !== 'system');
  assert.deepEqual(turnInput(model.requests[1]), turnInput(model.requests[0]));
});

test('PAR-02/B4.3: empty twice ends with B4.3, retried with no wait', async () => {
  mode('on');
  const id = bot(), at: number[] = [];
  const v = await turn(id, () => { at.push(Date.now()); return { output: [] }; });
  assert.equal(model.requests.length, 2);
  assert.ok(at[1] - at[0] < 900, `empty retry waited ${at[1] - at[0]} ms`);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, B43);
  assert.deepEqual(v.errors[0].retry, { text: 'What is 2+2?' });
  assert.deepEqual(v.observations.map(o => o.decision), ['retried', 'gave_up']);
  assert.equal(v.dispatches, 0);
});

test('PAR-03/B4.5: Stop during the 3 s wait ends the turn within 1 s', async () => {
  mode('on');
  const id = bot();
  model.use(() => unavailable);
  enqueue(id, { type: 'user', text: 'Hello?' });
  assert.ok(await until(() => getLive(id).activity?.detail === 'The model service hiccupped. Trying again (2 of 3).', 5000));
  const stopped = Date.now();
  interrupt(id, undefined, 'user');
  await settleAgentJobs();
  assert.ok(Date.now() - stopped < 1000, `stop took ${Date.now() - stopped} ms`);
  await new Promise(r => setTimeout(r, 3500));
  assert.equal(model.requests.length, 2, 'no request after Stop');
  const v = view(id);
  assert.equal(v.notices.length, 1);
  assert.equal(v.notices[0].text, 'You stopped this request.');
  assert.equal(v.notices[0].tone, 'info');
  assert.equal(getLive(id).isRunning, false);
});

test('MPR-06.2: a 503 after a tool ran retries only the model call; the tool is dispatched once', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, (_b, i) =>
    i === 0 ? { output: [call('save_file', { filename: 'retry.txt', content: 'hi' })] }
    : i === 1 || i === 2 ? unavailable : { output: [msg('Saved retry.txt.')] }, 'Save a note file called retry.txt saying hi.');
  assert.equal(v.said.at(-1), 'Saved retry.txt.');
  assert.equal(v.tools.filter(t => t.name === 'save_file').length, 1, JSON.stringify(v.tools));
  assert.equal(v.dispatches, 1);
  assertNoDoubleDispatch(id);
  assert.deepEqual(v.errors, []);
  assert.equal(model.requests.length, 4);
});

test('MPR-06.2: a tool call that comes back is dispatched once even when every later call fails', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? { output: [call('save_file', { filename: 'once.txt', content: 'x' })] } : unavailable, 'Save once.txt.');
  assert.equal(v.dispatches, 1);
  assertNoDoubleDispatch(id);
  if (isOn('chat_restart_recovery', user.id)) {
    const notice = v.errors.at(-1)!;
    assert.match(notice.text, /model service didn't answer/);
    assert.doesNotMatch(notice.text, /Nothing was changed/);
    assert.equal(notice.retry, undefined);
    assert.equal(notice.recovery.activity[0].status, 'done');
  } else assert.equal(v.errors.at(-1)?.text, B42);
});

test('other causes keep today\'s copy and are not retried', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, () => ({ status: 400, error: { message: 'Invalid value for input', type: 'invalid_request_error' } }));
  assert.equal(model.requests.length, 1);
  assert.match(v.errors[0].text, /^Something went wrong: 400 Invalid value for input/);
  assert.deepEqual(v.observations, []);
});

test('flag off: identical to main (no retry, today\'s copy, no observations)', async () => {
  const id = bot();
  let v = await turn(id, (_b, i) => i === 0 ? unavailable : { output: [msg('4.')] });
  assert.equal(model.requests.length, 1);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, 'Something went wrong: 503 upstream overloaded');
  assert.deepEqual(v.said, []);
  const id2 = bot();
  v = await turn(id2, (_b, i) => i === 0 ? { output: [] } : { output: [msg('x')] });
  assert.equal(model.requests.length, 1);
  assert.equal(v.errors[0].text, TODAY_EMPTY);
  const id3 = bot();
  v = await turn(id3, () => ({ breakAfterText: 'Tea is ' }));
  assert.equal(model.requests.length, 1);
  assert.match(v.errors[0].text, /^Something went wrong: /);
  assert.notEqual(v.errors[0].text, B42);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM gate_observations WHERE flag='turn_retry' AND bot_id IN (?,?,?)").get(id, id2, id3) as { n: number }).n, 0);
});

test('log mode: writes would_retry rows and does not retry', async () => {
  mode('log');
  const id = bot();
  let v = await turn(id, (_b, i) => i === 0 ? unavailable : { output: [msg('4.')] });
  assert.equal(model.requests.length, 1);
  assert.equal(v.errors[0].text, 'Something went wrong: 503 upstream overloaded');
  assert.deepEqual(v.observations, [{ kind: 'transient', mode: 'log', decision: 'would_retry' }]);
  const id2 = bot();
  v = await turn(id2, (_b, i) => i === 0 ? { output: [] } : { output: [msg('x')] });
  assert.equal(model.requests.length, 1);
  assert.equal(v.errors[0].text, TODAY_EMPTY);
  assert.deepEqual(v.observations, [{ kind: 'empty', mode: 'log', decision: 'would_retry' }]);
  // A streamed reply is never a would-retry.
  const id3 = bot();
  v = await turn(id3, () => ({ breakAfterText: 'Tea is ' }));
  assert.deepEqual(v.observations, []);
  assert.notEqual(v.errors[0].text, B42);
});

test('abortableWait rejects at once with the signal reason', async () => {
  const c = new AbortController(), reason = new Error('stop');
  const started = Date.now();
  const wait = retry.abortableWait(8000, c.signal);
  setTimeout(() => c.abort(reason), 20);
  await assert.rejects(wait, e => e === reason);
  assert.ok(Date.now() - started < 500);
});
