import { FLAG_METADATA } from '../server/src/lib/flag-metadata.js';
// Exercise the legacy recovery contract with the durable-runs rollback switch.
process.env.SWARM_DURABLE_RUNS = '0';
// S8 through the real agent loop: a fake Responses endpoint injects the faults (tests/parity/fixtures/fake-model.mts).
// routine_recovery is on for this account; turn_retry stays off, so a provider 503 ends the routine turn.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-recovery-loop-'));
for (const k of Object.keys(process.env)) if (k.startsWith('SWARM_FLAG_')) delete process.env[k];
// Preserve this fixture's isolated baseline; each case opts its named gates in explicitly.
for (const { feature } of FLAG_METADATA.productFlags) process.env[`SWARM_FLAG_${feature.toUpperCase()}`] = 'off';
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'routine-recovery-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0' });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
// The same app modules the parity suite loads (they add the columns a turn reads).
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const routines = await import('../server/src/routines.js');
const { tickRoutineRecovery } = await import('../server/src/routine-recovery.js');
routines.initRoutines(enqueue);
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const user = 'u_rrl';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, 'rrl@example.test', 'Fixture', Date.now());
setOverride(user, 'routine_recovery', 'on');
let n = 0;
function bot() {
  const b = createBot(user, { name: `Scout ${++n}` });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  const rt = `rt_rrl_${n}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(rt, b.id, 'Inbox check', 'Check for new invoices.', '0 9 * * *', 'UTC', Date.now());
  return { bot: b.id, rt };
}
const rows = (rt: string) => db.prepare("SELECT * FROM routine_executions WHERE routine_id=? ORDER BY created_at,rowid").all(rt) as any[];

test('503 once then 200: one retry row, two model calls, the routine finishes', async () => {
  const { rt } = bot();
  model.use((_b, i) => i === 0 ? { status: 503, error: { message: 'upstream overloaded' } } : { output: [msg('Two new invoices.')] });
  assert.equal(routines.runRoutine(rt, 'schedule', { fireKey: 'schedule:loop-1' }).ok, true);
  await settleAgentJobs();
  let r = rows(rt);
  assert.equal(r.length, 2);
  assert.equal(r[0].status, 'failed');
  assert.equal(r[1].fire_key, 'schedule:loop-1#retry1');
  assert.equal(r[1].status, 'queued');
  assert.equal(r[1].history_note, 'Retried once after a model service error.');
  tickRoutineRecovery(r[1].hold_until);
  await settleAgentJobs();
  r = rows(rt);
  assert.deepEqual(r.map(x => x.status), ['failed', 'completed']);
  assert.equal(model.requests.length, 2);
});

test('a dispatched write then 503: not retried', async () => {
  const { rt } = bot();
  model.use((_b, i) => i === 0 ? { output: [call('save_file', { filename: 'invoices.txt', content: 'two' })] } : { status: 503, error: { message: 'upstream overloaded' } });
  assert.equal(routines.runRoutine(rt, 'schedule', { fireKey: 'schedule:loop-2' }).ok, true);
  await settleAgentJobs();
  const r = rows(rt);
  assert.equal(db.prepare("SELECT state FROM tool_dispatches WHERE tool='save_file'").all().length, 1, 'the write was dispatched');
  assert.equal(r.length, 1, 'no retry row');
  assert.equal(r[0].status, 'unknown');
  tickRoutineRecovery(Date.now() + 120_000);
  await settleAgentJobs();
  assert.equal(rows(rt).length, 1);
  assert.equal(model.requests.length, 2, 'no further model call');
});

test('event failure through the real loop retries the original payload after a definition edit', async () => {
  const { bot: botId, rt } = bot();
  db.prepare("UPDATE routines SET schedule='event:TEST_EVENT',trigger_id=? WHERE id=?").run('fixture-retry-trigger', rt);
  const { retainTriggerEvent, drainTriggerEvents } = await import('../server/src/trigger-events.js');
  model.use((_body, index) => index === 0 ? { status: 503, error: { message: 'upstream overloaded' } } : { output: [msg('Processed the retained finding.')] });
  retainTriggerEvent({ id: 'fixture-retry-trigger', eventId: 'fixture-event', payload: { finding: 'RETRY_PAYLOAD_ONLY' } });
  drainTriggerEvents(enqueue);
  await settleAgentJobs();
  assert.deepEqual(rows(rt).map(r => r.status), ['failed', 'queued']);
  db.prepare('UPDATE routines SET prompt=? WHERE id=?').run('Edited prompt without event data.', rt);
  tickRoutineRecovery(rows(rt)[1].hold_until);
  await settleAgentJobs();
  assert.deepEqual(rows(rt).map(r => r.status), ['failed', 'completed']);
  assert.equal(model.requests.length, 2);
  assert.match(JSON.stringify(model.requests[1].input), /RETRY_PAYLOAD_ONLY/);
  const retry = rows(rt)[1];
  const accepted = db.prepare('SELECT trigger FROM agent_jobs WHERE id=? AND bot_id=?').get(retry.job_id, botId) as any;
  assert.match(JSON.parse(accepted.trigger).prompt, /RETRY_PAYLOAD_ONLY/);
  assert.doesNotMatch(JSON.parse(accepted.trigger).prompt, /Edited prompt/);
});
