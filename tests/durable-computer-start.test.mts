// A computer that cannot take the action (it did not start) is a known failure, not an unknown outcome.
// Drives the real tool loop with a fixture model; no VM, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-computer-start-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'durable-computer-start',
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', NODE_ENV: 'test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0' });
mock.method(globalThis, 'fetch', async () => { throw new Error('Fixture refused external request.'); });
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { llmClient } = await import('../server/src/lib/llm.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { createBot } = await import('../server/src/bots.js');
const { computers } = await import('../server/src/computers/index.js');
const { ComputerNotReady } = await import('../server/src/computers/types.js');
const cp = await import('../server/src/agent/checkpoints.js');
after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

mock.getter(computers, 'capabilities', () => ({ browser: true, screenshot: true, keyboard: true, mouse: true, shell: true, jobs: true }));
// What cloudvm.ensureVm throws when the VM does not come up: before any command reaches it.
mock.method(computers, 'screen', async () => { throw new ComputerNotReady("Your Bots' computer couldn't start: machine did not boot", 503); });
// A throw after the command was handed to the computer: the outcome is unknown.
mock.method(toolMap.get('shell')!, 'impl', async () => { throw new Error('Connection reset while the command was running'); });

const call = (id: string, name: string, args: unknown) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
mock.method(llmClient(360_000).responses, 'create', async (body: any) => {
  // One call per turn: a computer error replans, which skips the rest of a batch.
  const done = (body.input as any[]).filter(item => item.type === 'function_call_output').length;
  const plan = [call('cs-1', 'computer_job_start', { name: 'Build', command: 'npm run build' }), call('cs-2', 'computer_job_start', { name: 'Build again', command: 'npm run build' }),
    call('sh-1', 'shell', { command: 'echo hi' })];
  const output = done < plan.length ? [plan[done]] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reported the failure.', annotations: [] }] }];
  return (async function* () {
    for (const item of output) yield { type: 'response.output_item.done', item };
    yield { type: 'response.completed', response: { output } };
  })();
});

test('a computer that could not start records computer_job_start as failed; a throw after dispatch stays uncertain', async () => {
  const userId = 'u-start';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'start@example.test', 'Fixture', Date.now());
  const bot = createBot(userId, { name: 'Builder', description: 'Builds things.' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active', confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  const jobId = enqueue(bot.id, { type: 'user', text: 'Start the build.' });
  await settleAgentJobs();
  const steps = Object.fromEntries((db.prepare('SELECT call_id,status,result_summary FROM job_checkpoint_steps WHERE job_id=?').all(jobId) as any[]).map(s => [s.call_id, s]));
  assert.equal(steps['cs-1']?.status, 'failed', JSON.stringify(steps));
  assert.equal(steps['cs-2']?.status, 'failed');
  assert.equal(steps['sh-1']?.status, 'uncertain', 'a throw that may follow the action keeps an unknown outcome');
  const dispatches = Object.fromEntries((db.prepare('SELECT call_id,state FROM tool_dispatches WHERE bot_id=?').all(bot.id) as any[]).map(d => [d.call_id, d.state]));
  assert.equal(dispatches['cs-1'], 'failed');
  assert.equal(dispatches['cs-2'], 'failed');
  // The failed starts are not Unknown entries on the checkpoint card.
  const unknown = cp.checkpointSteps(jobId).filter(s => s.status === 'uncertain').map(s => s.callId);
  assert.deepEqual(unknown, ['sh-1']);
});
