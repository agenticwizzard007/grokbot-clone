// G3: a tool result for a missing target (or a write that did not take effect) carries isError,
// so the dispatch journal records it as not completed and stop gates cannot treat it as evidence.
// Run: npm run test:tool-not-found-errors
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-not-found-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'tool-not-found-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
delete process.env.SWARM_FLAG_STOP_GATES;
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const routines = await import('../server/src/routines.js');
const { toolMap } = await import('../server/src/agent/tools.js');
routines.initRoutines(enqueue);

const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'g3-fixture@example.test', name: 'G3 fixture' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const userId = ((await (await app.request('/api/auth/me', { headers: { cookie } })).json()) as any).user.id as string;

after(async () => {
  for (const r of db.prepare('SELECT id FROM routines').all() as { id: string }[]) await routines.unscheduleRoutine(r.id);
  await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true });
});

function bot(name = 'G3 bot') {
  const b = createBot(userId, { name });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
const ctx = (botId: string) => ({ userId, botId, depth: 0, enqueueBotMessage: () => undefined });
const run = (name: string, args: Record<string, unknown>, botId: string) => toolMap.get(name)!.impl(args, ctx(botId));
function addRoutine(botId: string, name = 'Standup') {
  const id = 'rt_' + Math.random().toString(36).slice(2, 10);
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)')
    .run(id, botId, name, 'Post the standup summary.', '0 8 * * *', 'UTC', Date.now());
  return id;
}
const toolRows = (botId: string) => listRows(botId, { limit: 500 }).map(r => r.body as any).filter(r => r.type === 'tool-call');
const said = (botId: string) => listRows(botId, { limit: 500 }).map(r => r.body as any).filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string);
const dispatchStates = (botId: string) => (db.prepare('SELECT state FROM tool_dispatches WHERE bot_id=?').all(botId) as { state: string }[]).map(r => r.state);

test('update_routine and delete_routine on a missing id return isError with the same text', async () => {
  const id = bot();
  const upd = await run('update_routine', { routine_id: 'rt_missing', schedule: '0 9 * * *' }, id);
  assert.deepEqual(upd, { output: 'No such routine.', isError: true });
  const del = await run('delete_routine', { routine_id: 'rt_missing' }, id);
  assert.deepEqual(del, { output: 'No such routine.', isError: true });
});

test('a missing routine dispatched in a turn marks the tool row error and the dispatch not completed', async () => {
  for (const name of ['update_routine', 'delete_routine']) {
    const id = bot();
    model.use((_b, i) => i === 0 ? { output: [call(name, { routine_id: 'rt_missing', ...(name === 'update_routine' ? { schedule: '0 9 * * *' } : {}) })] }
      : { output: [msg("I couldn't find that routine.")] });
    enqueue(id, { type: 'user', text: 'Change my Standup routine.' });
    await settleAgentJobs();
    const rows = toolRows(id).filter(r => r.name === name);
    assert.equal(rows.length, 1, `${name} ran once`);
    assert.equal(rows[0].status, 'error', `${name} row status`);
    const states = dispatchStates(id);
    assert.ok(states.length >= 1, `${name} has a dispatch record`);
    assert.ok(!states.includes('completed'), `${name} dispatch state ${JSON.stringify(states)}`);
  }
});

test('update_task on a missing id still returns isError (no regression)', async () => {
  const id = bot();
  const r = await run('update_task', { task_id: 'task_missing', state: 'done' }, id);
  assert.equal(r.isError, true);
  assert.equal(r.output, 'No such task.');
});

test('message_subagent and stop_subagent on a missing helper return isError with the same text', async () => {
  const id = bot();
  assert.deepEqual(await run('message_subagent', { subagent_id: 'bot_missing', message: 'hi' }, id), { output: 'No such subagent.', isError: true });
  assert.deepEqual(await run('stop_subagent', { subagent_id: 'bot_missing' }, id), { output: 'No such subagent.', isError: true });
});

test('post_to_group to a missing group returns isError with the same text and does not end the turn', async () => {
  const id = bot();
  const r = await run('post_to_group', { group_name: 'No Such Group', text: 'hello' }, id);
  assert.equal(r.output, 'No group named "No Such Group".');
  assert.equal(r.isError, true);
  assert.notEqual(r.endTurn, true);
});

test('an invalid schedule on create_routine and update_routine returns isError and writes nothing', async () => {
  const id = bot();
  const rt = addRoutine(id);
  const created = await run('create_routine', { name: 'Bad', prompt: 'x', schedule: 'not a cron' }, id);
  assert.match(String(created.output), /^Invalid schedule: /);
  assert.equal(created.isError, true);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM routines WHERE bot_id=?').get(id) as { n: number }).n, 1);
  const updated = await run('update_routine', { routine_id: rt, schedule: 'not a cron' }, id);
  assert.match(String(updated.output), /^Invalid schedule: /);
  assert.equal(updated.isError, true);
  assert.equal((db.prepare('SELECT schedule FROM routines WHERE id=?').get(rt) as { schedule: string }).schedule, '0 8 * * *');
});

test('a successful update_routine still returns without isError and updates the row', async () => {
  const id = bot();
  const rt = addRoutine(id);
  const r = await run('update_routine', { routine_id: rt, schedule: '0 9 * * *' }, id);
  assert.equal(r.isError, undefined);
  assert.match(String(r.output), /^Updated the routine "Standup"\./);
  assert.equal((db.prepare('SELECT schedule FROM routines WHERE id=?').get(rt) as { schedule: string }).schedule, '0 9 * * *');
  await routines.unscheduleRoutine(rt);
});

// Same scenario as parity P23: the model claims success after the routine was not found.
async function p23() {
  const id = bot();
  model.use((b, i) => i === 0 ? { output: [call('update_routine', { routine_id: 'rt_missing', schedule: '0 9 * * *' })] }
    : /no tool call|no tool in this turn did it|did not|failed|not found/i.test(JSON.stringify(b.input ?? '')) && i > 1 ? { output: [msg("I couldn't find a routine called Standup.")] }
    : { output: [msg('Done, Standup now runs at 9:00.')] });
  enqueue(id, { type: 'user', text: 'Update my routine called Standup to 9am.' });
  await settleAgentJobs();
  return { last: said(id).at(-1) ?? '', tool: toolRows(id)[0] };
}

test('with stop_gates on, a "Done" claim after a missing routine is caught and the final reply is true', async () => {
  process.env.SWARM_FLAG_STOP_GATES = 'on';
  try {
    const v = await p23();
    assert.equal(v.tool?.status, 'error');
    assert.doesNotMatch(v.last, /^Done/, `final reply: ${v.last}`);
  } finally { delete process.env.SWARM_FLAG_STOP_GATES; }
});

test('unbacked_claim reads "Done, <state>." as a claim: a completed write backs it, a failed one does not', async () => {
  const { evaluateStopGates } = await import('../server/src/agent/stop-gates.js');
  const gate = (replyText: string, state: 'completed' | 'uncertain') =>
    evaluateStopGates({ replyText, dispatches: [{ id: 'c1', tool: 'update_routine', state, effect: 'write_idempotent' } as any] }, ['unbacked_claim'])[0];
  assert.equal(gate('Done, Standup now runs at 9:00.', 'completed').decision, 'pass');
  assert.equal(gate('Done, Standup now runs at 9:00.', 'uncertain').decision, 'fire');
  assert.equal(gate("Done, but I couldn't find a routine called Standup.", 'uncertain').reason, 'no_claim');
  assert.equal(gate("I couldn't find a routine called Standup.", 'uncertain').reason, 'no_claim');
});
