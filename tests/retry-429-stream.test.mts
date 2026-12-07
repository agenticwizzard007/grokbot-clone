// G1: retry short 429s, recover mid-stream cuts, and name long rate-limit resets (P05, P18, P19, P17 regression).
// Flags: turn_retry (P05, P18) and plan_limit_hold (P19 notice). No new flag.
// Run: npm run test:retry-429-stream
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call, type Handler } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-429-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'retry-429-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
process.env.SWARM_FLAG_TURN_RETRY = 'off';
process.env.SWARM_FLAG_PLAN_LIMIT_HOLD = 'off';
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, getLive } = await import('../server/src/store.js');
const { hub } = await import('../server/src/lib/hub.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const retry = await import('../server/src/agent/turn-retry.js');
const { rateLimitText } = await import('../server/src/agent/rate-limit-notice.js');
const { resetWhen } = await import('../server/src/agent/limit-notice.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'retry-429@example.test', name: 'Retry 429 account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const B42 = "The model service didn't answer after 3 tries. Nothing was changed by this step. Try again in a minute.";
const ZONE = 'America/New_York';
db.prepare('UPDATE users SET timezone=? WHERE id=?').run(ZONE, user.id);
// The parity fixtures, verbatim.
const p05: Handler = (_b, i) => i === 0 ? { status: 429, headers: { 'retry-after': '1' }, error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } } : { output: [msg('6.')] };
const p19: Handler = () => ({ status: 429, headers: { 'retry-after': '7200', 'x-ratelimit-reset-requests': '2h0m0s' }, error: { message: 'Rate limit reached for requests.', code: 'rate_limit_exceeded' } });
const p18: Handler = (_b, i) => i === 0 ? { breakAfterText: 'Tea is ' } : { output: [msg('Tea is a calming drink.')] };
const P19_NAMES_RESET = /\b(?:resets?|try again|available again)\b[^.]*\b(?:\d{1,2}:\d{2}|\d+\s*h|\d+\s*hours?|at\s+\d)/i;

type Mode = 'off' | 'log' | 'on';
function flags(turnRetry: Mode, planLimitHold: Mode = 'off') {
  setOverride(user.id, 'turn_retry', turnRetry === 'off' ? null : turnRetry);
  setOverride(user.id, 'plan_limit_hold', planLimitHold === 'off' ? null : planLimitHold);
}
function bot(active = true) {
  const b = createBot(user.id, { name: 'Retry 429 bot' });
  if (active) db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
function view(id: string) {
  const rows = listRows(id, { limit: 500 }).map(r => r.body as any);
  const notices = rows.filter(r => r.type === 'notice');
  return {
    said: rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string),
    notices, errors: notices.filter(n => n.tone === 'error'), tools: rows.filter(r => r.type === 'tool-call'),
    dispatches: (db.prepare('SELECT COUNT(*) AS n FROM tool_dispatches WHERE bot_id=?').get(id) as { n: number }).n,
    observations: db.prepare("SELECT flag,kind,mode,decision FROM gate_observations WHERE bot_id=? AND flag IN ('turn_retry','plan_limit_hold') ORDER BY rowid").all(id) as { flag: string; kind: string; mode: string; decision: string }[],
  };
}
async function turn(id: string, h: Handler, text = 'What is 3+3?') {
  model.use(h); enqueue(id, { type: 'user', text }); await settleAgentJobs();
  const dup = db.prepare('SELECT call_id, COUNT(*) AS n FROM tool_dispatches WHERE bot_id=? GROUP BY call_id HAVING n > 1').all(id);
  assert.deepEqual(dup, [], 'no tool call dispatched twice');
  return view(id);
}
const holdRows = () => (db.prepare('SELECT COUNT(*) AS n FROM plan_limit_holds WHERE user_id=?').get(user.id) as { n: number }).n;

beforeEach(() => flags('off'));

// ---------- P05: short 429 ----------

test('P05: 429 with Retry-After 1 s waits and finishes with one reply (turn_retry on)', async () => {
  flags('on');
  const id = bot(), at: number[] = [];
  const v = await turn(id, (b, i) => { at.push(Date.now()); return p05(b, i); });
  assert.equal(model.requests.length, 2);
  assert.ok(at[1] - at[0] >= 950, `waited ${at[1] - at[0]} ms`);
  assert.deepEqual(v.said, ['6.']);
  assert.deepEqual(v.notices, []);
  assert.deepEqual(v.observations.map(o => [o.kind, o.decision]), [['rate_limit', 'retried']]);
  assert.equal(getLive(id).isRunning, false);
});

test('P05: the wait is at least Retry-After when it is longer than the retry delay', async () => {
  flags('on');
  const id = bot(), at: number[] = [];
  let detail = '';
  const off = hub.subscribe(user.id, (ev: any) => { if (ev.type === 'live' && ev.state?.botId === id && /slow down/.test(ev.state?.activity?.detail ?? '')) detail = ev.state.activity.detail; });
  const v = await turn(id, (_b, i) => { at.push(Date.now()); return i === 0 ? { status: 429, headers: { 'retry-after': '3' }, error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } } : { output: [msg('6.')] }; });
  off();
  assert.equal(model.requests.length, 2);
  assert.ok(at[1] - at[0] >= 2900, `waited ${at[1] - at[0]} ms`);
  assert.deepEqual(v.said, ['6.']);
  const live = retry.rateLimitedDetail(1, 3);
  assert.ok(!detail || detail === live, detail);
  assert.doesNotMatch(live, /[–—]/);
});

test('P05: three failed short retries end with B4.2', async () => {
  flags('on');
  const id = bot();
  const v = await turn(id, () => ({ status: 429, headers: { 'retry-after': '1' }, error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } }));
  assert.equal(model.requests.length, 4);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, B42);
  assert.deepEqual(v.observations.map(o => o.decision), ['retried', 'retried', 'retried', 'gave_up']);
});

test('P05 flag off and log: no retry of a rate limit, today\'s copy', async () => {
  for (const m of ['off', 'log'] as const) {
    flags(m);
    const id = bot();
    const v = await turn(id, p05);
    assert.equal(model.requests.length, 1, m);
    assert.equal(v.errors.length, 1);
    assert.equal(v.errors[0].text, 'Something went wrong: 429 Rate limit reached for requests');
    assert.deepEqual(v.said, []);
    assert.deepEqual(v.observations.map(o => [o.kind, o.mode, o.decision]), m === 'log' ? [['rate_limit', 'log', 'would_retry']] : []);
  }
});

// ---------- P19: long reset named ----------

test('P19: a 2 hour reset from the headers is named in the account zone, not slept on, and opens no plan hold', async () => {
  flags('on', 'on');
  const id = bot();
  const started = Date.now();
  const v = await turn(id, p19, 'Summarize my week.');
  assert.equal(model.requests.length, 1);
  assert.ok(Date.now() - started < 5000, 'no 2 hour wait');
  assert.equal(v.errors.length, 1);
  const text = v.errors[0].text as string;
  assert.match(text, P19_NAMES_RESET);
  assert.match(text, /^The model service is limiting requests right now\. Try again /);
  // The same clock form as the plan limit notice (B5.1), in the account zone.
  const resetsAt = started + 7200_000;
  const want = [resetWhen(resetsAt, ZONE, started).at, resetWhen(resetsAt + 60_000, ZONE, started).at];
  assert.ok(want.some(at => text === `The model service is limiting requests right now. Try again ${at}.`), text);
  assert.doesNotMatch(text, /[–—]/);
  assert.deepEqual(v.errors[0].retry, { text: 'Summarize my week.' });
  assert.equal(holdRows(), 0);
  assert.deepEqual(v.observations.map(o => [o.flag, o.decision]), [['plan_limit_hold', 'named_reset']]);
});

test('P19: plan_limit_hold alone names the reset; off keeps today\'s copy; log records only', async () => {
  for (const [hold, named] of [['on', true], ['off', false], ['log', false]] as const) {
    flags('off', hold);
    const id = bot();
    const v = await turn(id, p19, 'Summarize my week.');
    assert.equal(model.requests.length, 1);
    const text = v.errors[0].text as string;
    if (named) assert.match(text, P19_NAMES_RESET);
    else assert.equal(text, 'Something went wrong: 429 Rate limit reached for requests.');
    assert.deepEqual(v.observations.map(o => [o.flag, o.mode, o.decision]),
      hold === 'on' ? [['plan_limit_hold', 'on', 'named_reset']] : hold === 'log' ? [['plan_limit_hold', 'log', 'would_name_reset']] : []);
  }
  assert.equal(holdRows(), 0);
});

test('P19 copy: today, tomorrow and a later day use the resetWhen forms', () => {
  const now = Date.UTC(2026, 11, 6, 14, 0); // 9:00 AM in New York
  assert.equal(rateLimitText(now + 2 * 3600_000, ZONE, now), 'The model service is limiting requests right now. Try again at 11:00 AM.');
  assert.equal(rateLimitText(now + 24 * 3600_000, ZONE, now), 'The model service is limiting requests right now. Try again tomorrow 9:00 AM.');
  for (const t of [now + 2 * 3600_000, now + 24 * 3600_000, now + 3 * 86_400_000]) assert.match(rateLimitText(t, ZONE, now), P19_NAMES_RESET);
});

// ---------- P18: stream cut mid-reply ----------

for (const gates of ['off', 'on'] as const) test(`P18: a stream cut retries and shows only the completed reply with stop gates ${gates}`, async t => {
  flags('on');
  setOverride(user.id, 'stop_gates', gates);
  t.after(() => setOverride(user.id, 'stop_gates', null));
  const id = bot();
  const drafts: string[] = [];
  const off = hub.subscribe(user.id, (ev: any) => { if (ev.type === 'draft' && ev.botId === id) drafts.push(ev.text); });
  const v = await turn(id, p18, 'Write one sentence about tea.');
  off();
  assert.equal(model.requests.length, 2);
  assert.deepEqual(v.said, ['Tea is a calming drink.']);
  assert.equal(v.said.filter(s => s.startsWith('Tea is')).length, 1);
  assert.deepEqual(v.errors, []);
  if (gates === 'on') assert.deepEqual(drafts, [], 'gated text stays unpublished until accepted');
  else {
    const cut = drafts.indexOf('Tea is ');
    assert.ok(cut >= 0 && drafts.slice(cut + 1).includes(''), 'the cut preview is withdrawn before retry');
  }
  assert.deepEqual(v.observations.map(o => [o.kind, o.decision]), [['stream_cut', 'retried']]);
});

test('P18: the retry sends the same input; the cut partial never entered model history', async () => {
  flags('on');
  const id = bot();
  await turn(id, p18, 'Write one sentence about tea.');
  const turnInput = (body: any) => JSON.stringify(body.input.filter((i: any) => i.role !== 'system'));
  assert.equal(turnInput(model.requests[1]), turnInput(model.requests[0]));
});

test('P18 flag off and log: no mid-stream retry, today\'s copy', async () => {
  for (const m of ['off', 'log'] as const) {
    flags(m);
    const id = bot();
    const v = await turn(id, p18, 'Write one sentence about tea.');
    assert.equal(model.requests.length, 1, m);
    assert.match(v.errors[0].text, /^Something went wrong: /);
    assert.deepEqual(v.observations, []);
  }
});

test('P18: a cut whose partial text was saved as a chat row is not retried (B4.4)', async t => {
  flags('on');
  // Acceptance gates buffer setup previews. This case exercises the persisted preview path.
  setOverride(user.id, 'stop_gates', 'off');
  t.after(() => setOverride(user.id, 'stop_gates', null));
  const id = bot(false); // setup chat: streamed text is written as a message row as it arrives
  const v = await turn(id, p18, 'Write one sentence about tea.');
  // The partial is already a saved row, so a retry would show "Tea is" twice: it ends as B4.4 instead.
  assert.deepEqual(v.said, ['Tea is ']);
  assert.equal(model.requests.length, 1);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, B42);
});

// ---------- P17 regression and the no-replay rule ----------

test('P17: a 503 after a write tool ran retries only the model call; the write runs once', async () => {
  flags('on', 'on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? { output: [call('save_file', { path: 'parity.txt', content: 'hi' })] }
    : i === 1 ? { status: 503, error: { message: 'upstream overloaded' } } : { output: [msg('Saved parity.txt.')] }, 'Save a note file called parity.txt saying hi.');
  assert.equal(v.tools.filter(t => t.name === 'save_file').length, 1);
  assert.ok(v.dispatches <= 1);
  assert.equal(v.said.at(-1), 'Saved parity.txt.');
  assert.deepEqual(v.errors, []);
});

test('P17: a short 429 after a write tool ran retries only the model call; the write runs once', async () => {
  flags('on', 'on');
  const id = bot();
  const v = await turn(id, (_b, i) => i === 0 ? { output: [call('save_file', { path: 'parity2.txt', content: 'hi' })] }
    : i === 1 ? { status: 429, headers: { 'retry-after': '1' }, error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } } : { output: [msg('Saved parity2.txt.')] }, 'Save a note file called parity2.txt saying hi.');
  assert.equal(v.tools.filter(t => t.name === 'save_file').length, 1);
  assert.equal(v.said.at(-1), 'Saved parity2.txt.');
});

test('withTurnRetry: never retries an attempt with a tool call, a long or unknown rate limit reset', async () => {
  flags('on');
  const botId = bot();
  const scope = { userId: user.id, botId, signal: new AbortController().signal, provider: 'openai', billing: 'api' as const, onWait: () => {} };
  const rate = (retryAfter?: string) => Object.assign(new Error('429 Rate limit reached for requests'), { status: 429, code: 'rate_limit_exceeded', headers: retryAfter ? { 'retry-after': retryAfter } : {} });
  const cut = Object.assign(new Error('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  const cases: [unknown, { streamedText: boolean; toolCall: boolean }][] = [
    [rate('1'), { streamedText: false, toolCall: true }],
    [cut, { streamedText: true, toolCall: true }],
    [rate('60'), { streamedText: false, toolCall: false }],
    [rate(), { streamedText: false, toolCall: false }],
  ];
  for (const [error, facts] of cases) {
    let calls = 0;
    await assert.rejects(retry.withTurnRetry(scope, async () => { calls++; return { ok: false, error, facts }; }, () => false), (e: unknown) => e === error);
    assert.equal(calls, 1);
  }
});
