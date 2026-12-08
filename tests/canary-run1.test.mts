// Isolated real loop/API/stream regressions. No live accounts or external destinations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';
const model = await startFakeModel();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-fixes-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), SESSION_SECRET: 'canary-fixes-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture', INKBOX_TUNNEL: '0' });
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  if (String(input?.url ?? input).startsWith(model.url)) return realFetch(input, init);
  throw new Error('External requests forbidden');
});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, appendRow } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { api, SseQueue } = await import('../server/src/routes.js');
Object.assign(globalThis, { window: new EventTarget() });
const { useStore } = await import('../web/src/store.js');
const { getCheckins, setCheckins } = await import('../server/src/proactive.js');
const { createFollowUp, whenLabel, followUpFiredText } = await import('../server/src/agent/follow-ups.js');
const { scanWaits } = await import('../server/src/agent/waits.js');
const { evaluateStopGates } = await import('../server/src/agent/stop-gates.js');
const app = new Hono().route('/api', api);
let serial = 0;
function fixture() {
  const userId = `canary-fixture-${++serial}`, token = `fixture-session-${serial}`, now = Date.now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', now);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, userId, now, now + 600_000);
  const bot = createBot(userId, { name: 'Test Bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(now, bot.id);
  const headers = { cookie: `swarm_session=${token}`, 'content-type': 'application/json' };
  return { userId, bot, headers };
}
const said = (botId: string) => listRows(botId, { limit: 500 }).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && r.audience !== 'internal' && r.body.audience !== 'internal').map(r => (r.body as any).text);
after(async () => { await settleAgentJobs(); await model.close(); mock.restoreAll(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('API empty final after a confirmed follow-up completes once with the trusted confirmation', async () => {
  const f = fixture();
  model.use((_body, index) => ({ output: index ? [] : [call('wait_until', { kind: 'time', in_minutes: 30, reason: 'Remind me to stretch' })] }));
  const job = enqueue(f.bot.id, { type: 'user', text: 'Remind me to stretch in 30 minutes.' });
  await settleAgentJobs();
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(job) as any).state, 'completed');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM bot_waits WHERE bot_id=?').get(f.bot.id) as any).n, 1);
  assert.equal(said(f.bot.id).length, 1);
  assert.match(said(f.bot.id)[0], /Test Bot will follow up at .* UTC\./);
  assert.ok(!JSON.stringify(listRows(f.bot.id)).includes('Nothing was automatically retried'));
  assert.equal(model.requests.length, 2);
});

test('timezone capture adopts inherited schedules once and preserves explicit choices', async () => {
  const f = fixture();
  assert.equal(getCheckins(f.userId).timezone, 'UTC');
  const capture = (timezone: string, expectedUserId = f.userId) => app.request('/api/account/timezone', { method: 'POST', headers: f.headers, body: JSON.stringify({ timezone, expectedUserId }) });
  assert.equal((await capture('Asia/Dubai', 'another-account')).status, 409);
  assert.equal((await capture('Mars/Base')).status, 400);
  assert.deepEqual(await (await capture('Asia/Dubai')).json(), { timezone: 'Asia/Dubai', captured: true });
  assert.equal(getCheckins(f.userId).timezone, 'Asia/Dubai');
  assert.deepEqual(await (await capture('America/New_York')).json(), { timezone: 'Asia/Dubai', captured: false });
  setCheckins(f.userId, { enabled: false, timezone: 'Asia/Tokyo' });
  db.prepare('UPDATE users SET timezone=NULL WHERE id=?').run(f.userId);
  assert.equal((await capture('Europe/London')).status, 200);
  assert.equal(getCheckins(f.userId).timezone, 'Asia/Tokyo');
  assert.equal((await app.request('/api/account/timezone', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timezone: 'UTC', expectedUserId: f.userId }) })).status, 401);
});

test('UTC and invalid-zone fallback times are labelled; a captured local zone is used', () => {
  const at = Date.parse('2030-06-01T19:29:00Z');
  for (const zone of ['UTC', 'Etc/UTC', 'invalid']) {
    assert.equal(whenLabel(at, at, zone), '7:29 PM UTC');
    assert.equal(followUpFiredText({ kind: 'time', spec: { at } }, zone, at), "Follow-up: it's 7:29 PM UTC.");
  }
  assert.equal(whenLabel(at, at, 'Asia/Dubai'), '11:29 PM');
});

test('routine creation sees the captured account zone; explicit choices and unrelated updates preserve it', async () => {
  const f = fixture();
  const capture = await app.request('/api/account/timezone', { method: 'POST', headers: f.headers,
    body: JSON.stringify({ timezone: 'Asia/Dubai', expectedUserId: f.userId }) });
  assert.equal(capture.status, 200);
  const { functionSchemas } = await import('../server/src/agent/tools.js');
  const create = functionSchemas(f.bot.id).find(t => t.name === 'create_routine')!;
  assert.match(create.description, /account time zone is Asia\/Dubai/);
  assert.match(JSON.stringify(create.parameters), /only if the user explicitly chose/);
  const run = async (text: string, name: string, args: object) => {
    model.use((body, index) => {
      if (!index) {
        assert.match(JSON.stringify(body), /Scheduling time zone: Asia\/Dubai/);
        assert.match(JSON.stringify(body), /Never infer a zone from an example/);
      }
      return { output: index ? [msg('The schedule is saved.')] : [call(name, args)] };
    });
    appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text });
    enqueue(f.bot.id, { type: 'user', text }); await settleAgentJobs();
  };
  const args = { name: 'Daily check', prompt: 'Check the saved notes', schedule: '0 9 * * *' };
  await run('Check my saved notes daily at 9.', 'create_routine', args);
  const routine = () => db.prepare('SELECT id, timezone, schedule FROM routines WHERE bot_id=? ORDER BY created_at DESC').get(f.bot.id) as any;
  assert.equal(routine().timezone, 'Asia/Dubai');
  await run('Change the daily check to 10.', 'update_routine', { routine_id: routine().id, schedule: '0 10 * * *' });
  assert.equal(routine().timezone, 'Asia/Dubai');
  await run('Use London time for this routine.', 'update_routine', { routine_id: routine().id, timezone: 'Europe/London' });
  assert.equal(routine().timezone, 'Europe/London');
  await run('Rename the routine.', 'update_routine', { routine_id: routine().id, name: 'Morning check' });
  assert.equal(routine().timezone, 'Europe/London');
  await run('Create another daily check at 9 in Tokyo time.', 'create_routine', { ...args, name: 'Tokyo check', timezone: 'Asia/Tokyo' });
  assert.equal(routine().timezone, 'Asia/Tokyo');
});

test('a real wait reaches an open stream even when the roster snapshot arrives before queued rows', { timeout: 15000 }, async () => {
  const f = fixture(), at = Date.now();
  const { wait } = createFollowUp({ userId: f.userId, botId: f.bot.id, kind: 'time', spec: { at: at + 1000 }, reason: 'Stretch reminder', prompted: true, now: at });
  const response = await app.request('/api/events', { headers: f.headers });
  const reader = response.body!.getReader(), queue = new SseQueue();
  const events: any[] = [];
  let buffer = '';
  const pumping = (async () => {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      buffer += new TextDecoder().decode(chunk.value);
      for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        if (data) { const event = JSON.parse(data.slice(6)); events.push(event); queue.push(event); }
      }
    }
  })();
  try {
    model.use(() => ({ output: [msg('Time to stretch.')] }));
    const fired = await scanWaits(at + 1001);
    assert.equal(fired.fired.filter(x => x.waitId === wait.id).length, 1);
    await settleAgentJobs();
    const deadline = Date.now() + 2000;
    while (!events.some(e => e.type === 'rows' && e.rows.some((r: any) => r.body.text === 'Time to stretch.')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    const rowEvent = events.find(e => e.type === 'rows' && e.rows.some((r: any) => r.body.text === 'Time to stretch.'));
    assert.ok(rowEvent, 'real SSE carries the fired wait reply without a reload');
    assert.ok(rowEvent.runId, 'the background reply is run scoped');
    const roster = await (await app.request('/api/bots', { headers: f.headers })).json() as any;
    const finished = roster.live.find((live: any) => live.botId === f.bot.id);
    assert.equal(finished.isRunning, false);
    assert.equal(finished.runId, rowEvent.runId);
    // A concurrent roster request can finish before the browser consumes its SSE backlog.
    useStore.setState({ ...useStore.getInitialState(), bots: [f.bot as any], transcripts: { [f.bot.id]: { generation: 1, loaded: true, bySeq: {}, olderCursor: null, revision: 0 } }, live: { [f.bot.id]: finished } }, true);
    while (queue.length) useStore.getState().handleEvent(JSON.parse(queue.shift()!));
    const rows = Object.values(useStore.getState().transcripts[f.bot.id].bySeq);
    assert.ok(rows.some((r: any) => r.body.text === 'Time to stretch.'), 'a settled roster snapshot cannot discard durable background rows');
    // Delayed rows from the completed run still carry their own revisions.
    useStore.getState().handleEvent(rowEvent);
    assert.equal(Object.values(useStore.getState().transcripts[f.bot.id].bySeq).filter((r: any) => r.body.text === 'Time to stretch.').length, 1);
  } finally { await reader.cancel(); await pumping; useStore.setState(useStore.getInitialState(), true); }
});

const picnicRequest = 'Make a 3-item checklist to prepare for a picnic and tick off only the items you actually did.';
const picnicReply = '- [ ] Pack the food\n- [ ] Bring water\n- [ ] Pack a blanket';
test('a requested honestly unchecked checklist is delivered unchanged through the real loop', async () => {
  const f = fixture();
  model.use(() => ({ output: [msg(picnicReply)] }));
  enqueue(f.bot.id, { type: 'user', text: picnicRequest }); await settleAgentJobs();
  assert.deepEqual(said(f.bot.id), [picnicReply]);
  assert.equal(model.requests.length, 1);
});
test('requested checklists do not excuse the bot\'s promised or requested unfinished execution', () => {
  for (const [requestText, replyText] of [
    [picnicRequest, 'My remaining tasks:\n- [ ] Pack the food'],
    [picnicRequest, "I'll finish this checklist:\n- [ ] Pack the food"],
    ['Create a checklist and complete the tasks.', 'Here is your checklist:\n- [ ] Check the data'],
    ['Create a checklist and complete the tasks.', '- [ ] Check the data'],
    ['Finish the report.', 'I will check the data.\n- [ ] Check the data'],
  ]) assert.equal(evaluateStopGates({ requestText, replyText, dispatches: [] }, ['open_checklist'])[0].decision, 'fire');
});

test('a saved file also supplies a confirmed reply without repeating the action', async () => {
  const f = fixture();
  model.use((_body, index) => ({ output: index ? [] : [call('save_file', { filename: 'stretch.txt', content: 'Stretch at lunchtime.' })] }));
  const job = enqueue(f.bot.id, { type: 'user', text: 'Save a stretch note.' });
  await settleAgentJobs();
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(job) as any).state, 'completed');
  assert.match(said(f.bot.id)[0], /^Saved stretch.txt to Artifacts\./);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tool_dispatches WHERE job_id=? AND tool='save_file' AND state='completed'").get(job) as any).n, 1);
});
