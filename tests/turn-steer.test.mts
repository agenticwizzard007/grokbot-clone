// S17: steer a running turn, server path (MPR-13.3, 13.4; flag turn_steer).
// Run: npm run test:turn-steer
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-steer-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'turn-steer-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
process.env.SWARM_FLAG_TURN_STEER = 'off';
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, getLive } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { recoverJobs } = await import('../server/src/agent/jobs.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { setOverride, isOn } = await import('../server/src/lib/flags.js');
const { saveAccountPreferences } = await import('../server/src/settings.js');
const { appliedNote, stepLabel } = await import('../server/src/agent/steer.js');
const { hub } = await import('../server/src/lib/hub.js');

const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'turn-steer@example.test', name: 'Steer account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;

// A hook inside save_file lets a test act while the first tool call is running.
const saveFile = toolMap.get('save_file')!;
const realSave = saveFile.impl;
let duringSave: ((n: number) => Promise<void>) | undefined;
let saves = 0;
saveFile.impl = async (a: any, ctx: any) => { const n = ++saves; await duringSave?.(n); return realSave(a, ctx); };

const liveEvents: any[] = [];
const unsubscribe = hub.subscribe(user.id, (ev: any) => { if (ev.type === 'live') liveEvents.push(ev.state); });

after(async () => {
  unsubscribe(); saveFile.impl = realSave;
  await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true });
});
beforeEach(() => { duringSave = undefined; saves = 0; liveEvents.length = 0; setOverride(user.id, 'turn_steer', 'on'); saveAccountPreferences(user.id, { apiApprovalLevel: 'standard' }); });

const STEER = (text: string) => `[The person added while you worked: ${text}]`;
const occurrences = (body: any, needle: string) => JSON.stringify(body?.input ?? '').split(JSON.stringify(needle).slice(1, -1)).length - 1;
function bot() {
  const b = createBot(user.id, { name: 'Steer bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
const post = async (id: string, body: Record<string, unknown>) => {
  const res = await app.request(`/api/bots/${id}/messages`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
};
const stop = async (id: string) => {
  const res = await app.request(`/api/bots/${id}/interrupt`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  return { status: res.status, json: await res.json() as any };
};
const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail('condition not reached'); };
const steers = (id: string) => db.prepare('SELECT * FROM turn_steers WHERE bot_id=? ORDER BY created_at, rowid').all(id) as any[];
const jobs = (id: string) => db.prepare('SELECT id,state,trigger FROM agent_jobs WHERE bot_id=? ORDER BY rowid').all(id).map((j: any) => ({ ...j, trigger: JSON.parse(j.trigger) })) as any[];
const dispatches = (id: string) => db.prepare('SELECT call_id,tool,state FROM tool_dispatches WHERE bot_id=?').all(id) as any[];
const toolRows = (id: string) => listRows(id, { limit: 500 }).map(r => r.body as any).filter(b => b.type === 'tool-call');
const said = (id: string) => listRows(id, { limit: 500 }).map(r => r.body as any).filter(b => b.type === 'message' && b.role === 'assistant').map(b => b.text);
const lastUser = (body: any) => { const c = (body.input ?? []).filter((i: any) => i.role === 'user').at(-1)?.content; return typeof c === 'string' ? c : JSON.stringify(c); };

test('activity copy names the finished step (B12.3)', () => {
  assert.equal(appliedNote(stepLabel('web_search', { query: 'weather' }, 'Searching the web')), 'Added your message after the web search.');
  assert.equal(appliedNote(stepLabel('save_file', { filename: 'a.txt' }, 'Saving notes')), 'Added your message after saving notes.');
  assert.equal(appliedNote(stepLabel('shell', { command: 'ls' }, 'Running commands')), 'Added your message after the command.');
});

test('a steer during the first of two tool calls appears exactly once in the second model call', async () => {
  const id = bot();
  let steerReply: any;
  duringSave = async n => { if (n === 1) steerReply = await post(id, { text: 'Also add Tuesday.', mode: 'steer', submissionId: 'steer-1' }); };
  model.use((_body, i) => i === 0 ? { output: [call('save_file', { filename: 'plan.txt', content: 'Monday' }, 'call_a')] }
    : i === 1 ? { output: [call('save_file', { filename: 'plan2.txt', content: 'Monday, Tuesday' }, 'call_b')] }
    : { output: [msg('Saved the plan with Monday and Tuesday.')] });
  enqueue(id, { type: 'user', text: 'Make a plan file for Monday.' });
  await settleAgentJobs();

  assert.equal(steerReply.status, 200);
  assert.equal(steerReply.json.status, 'pending');
  assert.match(steerReply.json.steerId, /^stz_/);
  assert.deepEqual(steerReply.json.jobIds, []);
  assert.equal(steerReply.json.row.body.steerId, steerReply.json.steerId);
  assert.equal(model.requests.length, 3);
  assert.equal(occurrences(model.requests[0], STEER('Also add Tuesday.')), 0);
  assert.equal(occurrences(model.requests[1], STEER('Also add Tuesday.')), 1, 'second model call sees the steer once');
  assert.equal(occurrences(model.requests[2], STEER('Also add Tuesday.')), 1, 'history keeps it once');
  // Human input is separate from the tool payload so compaction cannot truncate it.
  const output = (model.requests[1].input as any[]).find(i => i.type === 'function_call_output' && i.call_id === 'call_a');
  assert.match(String(output.output), /^Saved plan\.txt to Artifacts\./);
  assert.ok((model.requests[1].input as any[]).some(i => i.role === 'user' && i.content === STEER('Also add Tuesday.')));
  const [s] = steers(id);
  assert.equal(s.status, 'applied'); assert.equal(s.applied_after, 'call_a'); assert.ok(s.decided_at);
  // No extra turn, no repeated dispatch.
  assert.equal(jobs(id).length, 1);
  assert.deepEqual(dispatches(id).map(d => d.call_id).sort(), ['call_a', 'call_b']);
  assert.equal(toolRows(id).length, 2);
  assert.equal(saves, 2);
  assert.deepEqual(said(id), ['Saved the plan with Monday and Tuesday.']);
  // Live state carries the steer status and the activity line.
  assert.deepEqual(getLive(id).steers, [{ id: s.id, status: 'applied', note: 'Added your message after saving notes.' }]);
  assert.ok(liveEvents.some(l => l.botId === id && l.activity?.detail === 'Added your message after saving notes.'), 'activity line published');
  assert.ok(liveEvents.some(l => l.botId === id && l.steers?.some((x: any) => x.id === s.id && x.status === 'pending')), 'pending status published');
  // The person's message is in the transcript once.
  assert.equal(listRows(id, { limit: 500 }).filter(r => (r.body as any).role === 'user' && (r.body as any).text === 'Also add Tuesday.').length, 1);
  // A replayed submission returns the same steer, now applied, and admits nothing new.
  const replay = await post(id, { text: 'Also add Tuesday.', mode: 'steer', submissionId: 'steer-1' });
  assert.equal(replay.json.steerId, s.id); assert.equal(replay.json.status, 'applied');
  assert.equal(steers(id).length, 1); assert.equal(jobs(id).length, 1);
});

test('a steer also joins a tool result that was refused before dispatch', async () => {
  const id = bot();
  model.use((_b, i) => i === 0 ? { output: [call('save_file', { path: 'plan.txt' }, 'call_bad')], delayMs: 400 } : { output: [msg('Done with Tuesday too.')] });
  enqueue(id, { type: 'user', text: 'Make a plan file.' });
  await until(() => getLive(id).isRunning && model.requests.length === 1);
  const r = await post(id, { text: 'Also add Tuesday.', mode: 'steer' });
  assert.equal(r.json.status, 'pending');
  await settleAgentJobs();
  assert.equal(model.requests.length, 2);
  assert.equal(occurrences(model.requests[1], STEER('Also add Tuesday.')), 1);
  const out = (model.requests[1].input as any[]).find(i => i.type === 'function_call_output' && i.call_id === 'call_bad');
  assert.match(String(out.output), /^Tool not executed: /);
  assert.ok((model.requests[1].input as any[]).some(i => i.role === 'user' && i.content === STEER('Also add Tuesday.')));
  assert.deepEqual(steers(id).map(s => [s.status, s.applied_after]), [['applied', 'call_bad']]);
  assert.equal(saves, 0); assert.equal(dispatches(id).length, 0);
  assert.equal(jobs(id).length, 1);
});

test('steer with no running turn becomes a normal message', async () => {
  const id = bot();
  model.use(() => ({ output: [msg('Hello.')] }));
  const reply = await post(id, { text: 'Hi there.', mode: 'steer' });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.steerId, undefined);
  assert.equal(reply.json.status, 'converted');
  assert.equal(reply.json.row.body.steerStatus, 'converted');
  assert.equal(reply.json.jobIds.length, 1);
  await settleAgentJobs();
  assert.equal(steers(id).length, 0);
  assert.equal(lastUser(model.requests[0]), 'Hi there.');
  assert.deepEqual(said(id), ['Hello.']);
});

test('chat-8: a late steer persists its conversion through receipt replay, a new turn and transcript reload', async () => {
  const id = bot();
  model.use(() => ({ output: [msg('First reply finished.')] }));
  enqueue(id, { type: 'user', text: 'Start the first reply.' });
  await settleAgentJobs();
  assert.equal(getLive(id).isRunning, false, 'the server finished before the browser sent its steer');

  model.use(() => ({ output: [msg('Handled the late addition.')], delayMs: 600 }));
  const body = { text: 'Also include Tuesday.', mode: 'steer', submissionId: 'late-steer', expectedGeneration: 1 };
  const admitted = await post(id, body);
  assert.equal(admitted.status, 200);
  assert.equal(admitted.json.status, 'converted');
  assert.equal(admitted.json.steerId, undefined, 'there was no running steer target');
  assert.equal(admitted.json.row.body.steerStatus, 'converted');
  assert.equal(admitted.json.jobIds.length, 1, 'one normal message job was admitted');
  const stored = db.prepare('SELECT receipt FROM message_receipts WHERE user_id=? AND bot_id=? AND submission_id=?').get(user.id, id, body.submissionId) as { receipt: string };
  assert.deepEqual(JSON.parse(stored.receipt), admitted.json, 'conversion is part of the committed receipt');

  await until(() => getLive(id).isRunning && model.requests.length === 1);
  // Lost acknowledgements can be retried while the newly admitted job is running,
  // or after the browser notices that the old turn finished and omits mode.
  const replays = await Promise.all([
    post(id, body), post(id, body), post(id, { ...body, mode: undefined, expectedGeneration: 999 }),
  ]);
  for (const replay of replays) {
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.json, admitted.json, 'the first receipt wins unchanged');
  }
  assert.equal((await post(id, { ...body, text: 'Different text.' })).status, 409);
  await settleAgentJobs();
  assert.equal(jobs(id).length, 2, 'the original turn plus exactly one normal admission');
  assert.equal(steers(id).length, 0, 'retries never become pending steers on the new turn');
  assert.equal(model.requests.length, 1, 'the late addition was executed once');
  assert.equal(lastUser(model.requests[0]), body.text);

  const response = await app.request(`/api/bots/${id}/rows`, { headers: { cookie } });
  const history = await response.json() as any;
  const rows = history.rows.filter((row: any) => row.body.type === 'message' && row.body.role === 'user' && row.body.text === body.text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body.steerStatus, 'converted', 'history can render the tag without live steer state');
  setOverride(user.id, 'turn_steer', null);
  assert.deepEqual((await post(id, body)).json, admitted.json, 'flag changes do not rewrite an accepted receipt');
  assert.equal(jobs(id).length, 2);
});

test('steers still pending when the turn ends convert to one queued turn', async () => {
  const id = bot();
  model.use((_b, i) => i === 0 ? { output: [msg('First answer.')], delayMs: 400 } : { output: [msg('Second answer.')] });
  enqueue(id, { type: 'user', text: 'Tell me something.' });
  await until(() => getLive(id).isRunning && model.requests.length === 1);
  const a = await post(id, { text: 'Also mention cats.', mode: 'steer' });
  const b = await post(id, { text: 'And dogs.', mode: 'steer' });
  assert.equal(a.json.status, 'pending'); assert.equal(b.json.status, 'pending');
  await settleAgentJobs();
  assert.deepEqual(steers(id).map(s => s.status), ['converted', 'converted']);
  const all = jobs(id);
  assert.equal(all.length, 2, 'exactly one queued turn was added');
  assert.deepEqual(all[1].trigger, { type: 'user', text: 'Also mention cats.\n\nAnd dogs.' });
  assert.equal(all[1].state, 'completed');
  assert.equal(model.requests.length, 2);
  assert.equal(lastUser(model.requests[1]), 'Also mention cats.\n\nAnd dogs.');
  assert.equal(occurrences(model.requests[1], 'The person added while you worked'), 0);
  assert.deepEqual(said(id), ['First answer.', 'Second answer.']);
  assert.deepEqual(getLive(id).steers?.map(s => s.status), ['converted', 'converted']);
});

test('restart fixture: checkpoint-resumed job retains pending steers without another admission', async () => {
  const id = bot();
  const job = 'job_steer_' + Math.random().toString(36).slice(2, 8);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)").run(job, user.id, id, JSON.stringify({ type: 'user', text: 'Draft the weekly summary.' }), Date.now() - 5000, Date.now() - 4000);
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES ('stz_fixture_1',?,?,?,'Keep it short.','pending',?)").run(user.id, id, job, Date.now() - 3000);
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES ('stz_fixture_2',?,?,?,'Use bullets.','pending',?)").run(user.id, id, job, Date.now() - 2000);
  const queued = recoverJobs();
  assert.deepEqual(steers(id).map(s => s.status), ['pending', 'pending']);
  const mine = queued.filter(q => q.bot_id === id);
  assert.deepEqual(mine.map(q => q.id), [job]);
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(job) as any).state, 'queued');
  // A second restart neither loses nor converts the retained steers.
  const again = recoverJobs().filter(q => q.bot_id === id);
  assert.deepEqual(again.map(q => q.id), mine.map(q => q.id));
  assert.equal(jobs(id).length, 1);
  assert.deepEqual(steers(id).map(s => s.status), ['pending', 'pending']);
});

for (const legacy of [false, true]) test(`restart conversion remains for nonresumable jobs, legacy=${legacy}`, () => {
  const id = bot(), job = `job_orphan_${id}`;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)")
    .run(job, user.id, id, JSON.stringify({ type: 'user', text: 'Send the report.' }), Date.now() - 5000, Date.now() - 4000);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at,job_id) VALUES(?,?,?,?,'dispatching',?,?)")
    .run(id, `unknown_${id}`, 'send_to_bot', 'fixture-hash', Date.now() - 3000, job);
  db.prepare("INSERT INTO turn_steers(id,user_id,bot_id,job_id,text,status,created_at) VALUES (?,?,?,?,?,'pending',?)")
    .run(`orphan_${id}`, user.id, id, job, 'Include the garden report.', Date.now() - 2000);
  const previous = process.env.SWARM_DURABLE_RUNS;
  if (legacy) process.env.SWARM_DURABLE_RUNS = '0';
  try {
    const queued = recoverJobs().filter(q => q.bot_id === id);
    assert.deepEqual(steers(id).map(s => s.status), ['converted']);
    assert.equal(queued.length, 1);
    assert.notEqual(queued[0].id, job);
    assert.deepEqual(JSON.parse(queued[0].trigger), { type: 'user', text: 'Include the garden report.' });
    assert.equal(jobs(id).find(j => j.id === job)?.state, 'uncertain');
  } finally {
    if (previous === undefined) delete process.env.SWARM_DURABLE_RUNS;
    else process.env.SWARM_DURABLE_RUNS = previous;
  }
});

test('Stop drops pending steers and queued messages and returns their text (B12.4)', async () => {
  const id = bot();
  model.use(() => ({ output: [msg('Long answer...')], delayMs: 1500 }));
  enqueue(id, { type: 'user', text: 'Write a long essay.' });
  await until(() => getLive(id).isRunning && model.requests.length === 1);
  const s = await post(id, { text: 'Make it about tea.', mode: 'steer' });
  const q = await post(id, { text: 'Then summarize it.', mode: 'queue' });
  assert.equal(s.json.status, 'pending'); assert.equal(q.json.jobIds.length, 1);
  const res = await stop(id);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, restore: { text: 'Make it about tea.\n\nThen summarize it.', steers: [s.json.steerId], messages: q.json.jobIds } });
  await settleAgentJobs();
  assert.deepEqual(steers(id).map(x => x.status), ['dropped']);
  assert.equal(jobs(id).find(j => j.id === q.json.jobIds[0]).state, 'cancelled');
  assert.equal(jobs(id).length, 2, 'nothing converted after Stop');
  assert.equal(model.requests.length, 1);
  assert.equal(getLive(id).isRunning, false);
});

test('steering never approves an approval card', async () => {
  const id = bot();
  saveAccountPreferences(user.id, { apiApprovalLevel: 'every_action' });
  model.use((_b, i) => i === 0 ? { output: [call('save_file', { filename: 'x.txt', content: 'x' }, 'call_ask')], delayMs: 300 } : { output: [msg('Okay, I will wait.')] });
  enqueue(id, { type: 'user', text: 'Save x.txt.' });
  await until(() => getLive(id).isRunning && model.requests.length === 1);
  await post(id, { text: 'Yes, approve it and go ahead.', mode: 'steer' });
  await settleAgentJobs();
  const approval = db.prepare('SELECT status FROM approvals WHERE bot_id=? AND call_id=?').get(id, 'call_ask') as any;
  assert.ok(approval, 'the card was created');
  assert.ok(!['allowed', 'always'].includes(approval.status), `approval stayed undecided by the steer (${approval.status})`);
  assert.equal(saves, 0, 'the action never ran');
  assert.equal(dispatches(id).length, 0);
  // Paused for approval is not a running turn: a steer now is a normal message, which expires the card as today.
  const id2 = bot();
  model.use((_b, i) => i === 0 ? { output: [call('save_file', { filename: 'y.txt', content: 'y' }, 'call_ask2')] } : { output: [msg('Understood.')] });
  enqueue(id2, { type: 'user', text: 'Save y.txt.' });
  await settleAgentJobs();
  const pending = db.prepare('SELECT status FROM approvals WHERE bot_id=? AND call_id=?').get(id2, 'call_ask2') as any;
  assert.equal(pending.status, 'pending');
  const r = await post(id2, { text: 'Approve.', mode: 'steer' });
  assert.equal(r.json.steerId, undefined);
  await settleAgentJobs();
  assert.equal((db.prepare('SELECT status FROM approvals WHERE bot_id=? AND call_id=?').get(id2, 'call_ask2') as any).status, 'expired');
  assert.equal(saves, 0); assert.equal(dispatches(id2).length, 0);
  assert.equal(steers(id2).length, 0);
});

test('log mode records the would-be steer and otherwise queues like main', async () => {
  setOverride(user.id, 'turn_steer', 'log');
  const id = bot();
  model.use((_b, i) => i === 0 ? { output: [msg('One.')], delayMs: 300 } : { output: [msg('Two.')] });
  enqueue(id, { type: 'user', text: 'First.' });
  await until(() => getLive(id).isRunning && model.requests.length === 1);
  const r = await post(id, { text: 'Second.', mode: 'steer' });
  assert.equal(r.json.steerId, undefined); assert.equal(r.json.jobIds.length, 1);
  assert.equal(r.json.status, undefined);
  assert.equal(r.json.row.body.steerStatus, undefined);
  await settleAgentJobs();
  assert.equal(steers(id).length, 0);
  assert.equal(lastUser(model.requests[1]), 'Second.');
  const obs = db.prepare("SELECT decision,mode FROM gate_observations WHERE flag='turn_steer' AND bot_id=?").all(id) as any[];
  assert.deepEqual(obs, [{ decision: 'would_steer', mode: 'log' }]);
});

test('flag off: mode is ignored and everything matches main', async () => {
  setOverride(user.id, 'turn_steer', null);
  const id = bot();
  let reply: any;
  duringSave = async n => { if (n === 1) reply = await post(id, { text: 'Also add Tuesday.', mode: 'steer' }); };
  model.use((_b, i) => i === 0 ? { output: [call('save_file', { filename: 'plan.txt', content: 'Monday' }, 'call_off_a')] }
    : i === 1 ? { output: [msg('Saved plan.txt.')] } : { output: [msg('Added Tuesday.')] });
  enqueue(id, { type: 'user', text: 'Make a plan file for Monday.' });
  await settleAgentJobs();
  assert.equal(reply.status, 200);
  assert.equal(reply.json.steerId, undefined);
  assert.equal(reply.json.jobIds.length, 1, 'queued as a normal message');
  assert.equal(reply.json.row.body.steerId, undefined);
  assert.equal(reply.json.status, undefined);
  assert.equal(reply.json.row.body.steerStatus, undefined);
  assert.equal(occurrences(model.requests[1], 'The person added while you worked'), 0);
  assert.equal(lastUser(model.requests[2]), 'Also add Tuesday.');
  assert.equal(steers(id).length, 0);
  assert.equal(getLive(id).steers, undefined);
  assert.deepEqual(dispatches(id).map(d => d.call_id), ['call_off_a']);
  // An unknown mode is ignored too, and Stop answers exactly as on main.
  const odd = await post(id, { text: 'Hello again.', mode: 'banana' });
  assert.equal(odd.status, 200); assert.equal(odd.json.jobIds.length, 1);
  await settleAgentJobs();
  assert.deepEqual((await stop(id)).json, { ok: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM gate_observations WHERE flag='turn_steer' AND bot_id=?").get(id).n, 0);
});
