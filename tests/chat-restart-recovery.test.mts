// Exercise the legacy recovery contract with the durable-runs rollback switch.
process.env.SWARM_DURABLE_RUNS = '0';
// G2 chat restart recovery (server/src/agent/jobs.ts recoverChat, flag chat_restart_recovery).
// Isolated database and a local fake model; recoverJobs() stands in for a restart, initDurableJobs() for the boot that runs queued work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { startFakeModel, msg } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-chat-restart-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'test-only-secret',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0' });
for (const k of Object.keys(process.env)) if (k.startsWith('SWARM_FLAG_')) delete process.env[k];

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { setOverride, FLAGS } = await import('../server/src/lib/flags.js');
const { listRows, appendRow } = await import('../server/src/store.js');
const { initDurableJobs, settleAgentJobs } = await import('../server/src/agent/loop.js');
const jobs = await import('../server/src/agent/jobs.js');
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const MAIN_TEXT = 'This request was interrupted by a restart and did not finish. Any partial reply is incomplete. Review the activity before sending a new request. Nothing was automatically retried.';
const MAIN_UNCERTAIN = 'This request was interrupted by a restart. An external action may have completed, but its result is unknown. Review the activity and check the affected app before retrying. Nothing was automatically retried.';

let n = 0;
function account(mode: 'off' | 'log' | 'on') {
  const user = `u_crr_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.com`, user, Date.now());
  const bot = createBot(user, { name: `Scout ${n}` }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot);
  setOverride(user, 'chat_restart_recovery', mode);
  return { user, bot };
}
/** A user chat turn that was running when the process died. */
function runningJob(a: { user: string; bot: string }, text: string, trigger: Record<string, unknown> = { type: 'user', text }) {
  const id = `job_crr_${++n}`;
  appendRow(a.bot, 'message', { type: 'message', role: 'user', text, jobId: id } as any);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)")
    .run(id, a.user, a.bot, JSON.stringify(trigger), Date.now() - 5000, Date.now() - 4000);
  return id;
}
function toolCall(a: { bot: string }, job: string, status: string, dispatch?: string) {
  const callId = `call_crr_${++n}`;
  appendRow(a.bot, 'tool-call', { type: 'tool-call', callId, name: 'send_email', args: {}, label: 'Sending email', status, jobId: job } as any);
  if (dispatch) db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)').run(a.bot, callId, 'send_email', 'h', dispatch, Date.now() - 3000);
  return callId;
}
const notices = (bot: string) => listRows(bot, { limit: 500 }).map(r => r.body as any).filter(b => b.type === 'notice');
const continuations = (bot: string) => db.prepare("SELECT id,state,trigger FROM agent_jobs WHERE bot_id=? AND json_extract(trigger,'$.restartOfJobId') IS NOT NULL").all(bot) as { id: string; state: string; trigger: string }[];
const state = (id: string) => (db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(id) as { state: string }).state;

test('flag registered and off by default', () => {
  assert.equal(FLAGS.chat_restart_recovery, 'off');
});

test('on, no tools: one queued continuation, notice.retry.text is the original request, and the turn finishes', async () => {
  const a = account('on');
  const job = runningJob(a, 'Draft the weekly summary.');
  const queued = jobs.recoverJobs();
  const mine = queued.filter(q => q.bot_id === a.bot);
  assert.equal(mine.length, 1);
  const trigger = JSON.parse(mine[0].trigger);
  assert.equal(trigger.type, 'system');
  assert.equal(trigger.parentJobId, job);
  assert.equal(trigger.restartOfJobId, job);
  assert.equal(state(job), 'uncertain');
  const ns = notices(a.bot);
  assert.equal(ns.length, 1);
  assert.deepEqual(ns[0].retry, { text: 'Draft the weekly summary.' });
  assert.equal(ns[0].jobId, job);
  assert.match(ns[0].text, /continuing automatically/);
  assert.doesNotMatch(ns[0].text, /[–—]/);

  // A second restart before the continuation ran: no second continuation, no second notice.
  jobs.recoverJobs();
  assert.equal(continuations(a.bot).length, 1);
  assert.equal(notices(a.bot).length, 1);

  // Boot runs the queued continuation; nothing else.
  model.use(() => ({ output: [msg('Here is the weekly summary.')] }));
  const before = model.requests.length;
  initDurableJobs(); await settleAgentJobs();
  assert.equal(model.requests.length - before, 1);
  assert.equal(state(continuations(a.bot)[0].id), 'completed');
  const said = listRows(a.bot, { limit: 500 }).map(r => r.body as any).filter(b => b.type === 'message' && b.role === 'assistant').map(b => b.text);
  assert.deepEqual(said, ['Here is the weekly summary.']);
});

test('on, uncertain write: zero continuations, zero model calls, and no retry that would replay the write', async () => {
  const a = account('on');
  const job = runningJob(a, 'Send the invoice.');
  toolCall(a, job, 'running', 'dispatching');
  const queued = jobs.recoverJobs();
  assert.equal(queued.filter(q => q.bot_id === a.bot).length, 0);
  assert.equal(continuations(a.bot).length, 0);
  const ns = notices(a.bot);
  assert.equal(ns.length, 1);
  assert.equal(ns[0].text, MAIN_UNCERTAIN);
  assert.equal(ns[0].retry, undefined);
  assert.equal(ns[0].recovery.activity[0].status, 'uncertain');
  model.use(() => ({ output: [msg('should not run')] }));
  const before = model.requests.length;
  initDurableJobs(); await settleAgentJobs();
  assert.equal(model.requests.length - before, 0);
});

test('on, a write already completed in the turn: no retry and no continuation', () => {
  const a = account('on');
  const job = runningJob(a, 'Send the invoice and summarize.');
  toolCall(a, job, 'done', 'completed');
  jobs.recoverJobs();
  assert.equal(continuations(a.bot).length, 0);
  const ns = notices(a.bot);
  assert.equal(ns.length, 1);
  assert.equal(ns[0].retry, undefined);
  assert.equal(ns[0].text, MAIN_TEXT);
});

test('on, a dispatch with no tool row since the job started also blocks recovery', () => {
  const a = account('on');
  runningJob(a, 'Book the room.');
  db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)').run(a.bot, `call_crr_${++n}`, 'book', 'h', 'dispatching', Date.now() - 1000);
  jobs.recoverJobs();
  assert.equal(continuations(a.bot).length, 0);
  assert.equal(notices(a.bot)[0].retry, undefined);
});

test('on, a call that never dispatched counts as safe: continuation and retry', () => {
  const a = account('on');
  const job = runningJob(a, 'Check my calendar.');
  toolCall(a, job, 'queued');
  jobs.recoverJobs();
  assert.equal(continuations(a.bot).length, 1);
  const ns = notices(a.bot);
  assert.deepEqual(ns[0].retry, { text: 'Check my calendar.' });
  assert.equal(ns[0].recovery.activity[0].status, 'interrupted');
});

test('on, a continuation a restart cuts again offers Retry with the original text but never a second continuation', () => {
  const a = account('on');
  const job = runningJob(a, 'Plan the offsite.');
  jobs.recoverJobs();
  const [cont] = continuations(a.bot);
  db.prepare("UPDATE agent_jobs SET state='running',started_at=? WHERE id=?").run(Date.now(), cont.id);
  const queued = jobs.recoverJobs();
  assert.equal(queued.filter(q => q.bot_id === a.bot).length, 0);
  assert.equal(continuations(a.bot).length, 1);
  assert.equal(state(cont.id), 'uncertain');
  const ns = notices(a.bot);
  assert.equal(ns.length, 2);
  assert.deepEqual(ns[1].retry, { text: 'Plan the offsite.' });
  assert.equal(ns[1].jobId, cont.id);
  assert.notEqual(ns[1].jobId, job);
});

test('on, routine and internal turns keep the current recovery', () => {
  const a = account('on');
  runningJob(a, 'internal', { type: 'system', text: 'internal', audience: 'internal' });
  runningJob(a, 'room', { type: 'user', text: 'room', roomId: 'room_x' });
  jobs.recoverJobs();
  assert.equal(continuations(a.bot).length, 0);
  assert.equal(notices(a.bot).length, 0);
});

for (const mode of ['off', 'log'] as const) test(`${mode}: identical to main (main notice, no retry, no continuation)`, () => {
  const a = account(mode);
  runningJob(a, 'Draft the weekly summary.');
  const queued = jobs.recoverJobs();
  assert.equal(queued.filter(q => q.bot_id === a.bot).length, 0);
  assert.equal(continuations(a.bot).length, 0);
  const ns = notices(a.bot);
  assert.equal(ns.length, 1);
  assert.equal(ns[0].text, MAIN_TEXT);
  assert.equal(ns[0].tone, 'warn');
  assert.equal('retry' in ns[0], false);
});
