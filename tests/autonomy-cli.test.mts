// Native CLI Responses adapter and MCP callbacks over a local fake bridge.
import assert from 'node:assert/strict';
import { after, test, mock } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-cli-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'autonomy-cli-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0' });
for (const k of Object.keys(process.env)) if (k.startsWith('SWARM_FLAG_')) delete process.env[k];
mock.method(globalThis, 'fetch', async () => { throw Error('External network refused.'); });
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { selectCli, createCliPairing } = await import('../server/src/cli/store.js');
const { attachCliSocket, cliStatus, disconnectCli } = await import('../server/src/cli/bridge.js');
const { reviewCoordination, setCoordinationEnabled } = await import('../server/src/coordination/supervision.js');
const { startLearningRuntime, configureAutomaticReviewLimits } = await import('../server/src/agent/learning.js');
const memory = await import('../server/src/knowledge/memory.js');
const routines = await import('../server/src/routines.js');
routines.initRoutines(enqueue);
const server = createServer(); attachCliSocket(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = (server.address() as any).port;
const one = (sql: string, ...args: any[]): any => db.prepare(sql).get(...args);
async function until(fn: () => boolean) { for (let n = 0; n < 1000; n++) { if (fn()) return; await new Promise(r => setTimeout(r, 10)); } assert.ok(fn(), 'condition should settle'); }
after(async () => { await settleAgentJobs(); await new Promise<void>(r => server.close(() => r())); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });
for (const provider of ['codex', 'claude'] as const) test(`${provider}: real CLI turns feed default learning and coordination silence settles`, { timeout: 40000 }, async t => {
  const userId = `afc-${provider}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', Date.now());
  const botId = createBot(userId, { name: 'Primary fixture', isPrimary: true, model: `${provider}/default` }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), botId);
  selectCli(userId, provider);
  const token = createCliPairing(userId), ws = new WebSocket(`ws://127.0.0.1:${port}/api/cli-bridge`);
  let mode: 'chat' | 'review' | 'coordination' | 'invalid' | 'malformed' | 'interrupted' = 'chat', reviewStep = 0;
  const generations: any[] = [], callbacks: any[] = [];
  let reviewActions: any[] = [];
  const send = (frame: any) => ws.send(JSON.stringify(frame));
  const finish = (id: string, text: string, tool_calls: any[] = [], stopped = false) => send({ id, result: { text: JSON.stringify({ text, tool_calls }), stopped, model: 'fixture', usage: { input_tokens: 50, output_tokens: 10 } } });
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.method === 'status') send({ id: frame.id, result: { codex: { installed: true, authenticated: true, subscription: true }, claude: { installed: true, authenticated: true, subscription: true } } });
    if (frame.method === 'usage') send({ id: frame.id, result: { available: false, checkedAt: Date.now(), windows: [] } });
    if (frame.method === 'catalog') send({ id: frame.id, result: { models: [{ id: `${provider}/default`, name: 'Fixture', efforts: ['medium'], defaultEffort: 'medium', vision: true }], defaultModel: `${provider}/default`, plan: 'Fixture', usage: { available: false, checkedAt: Date.now(), windows: [] } } });
    if (frame.method === 'generate') {
      generations.push(frame.params);
      if (mode === 'interrupted') return;
      if (mode === 'invalid') finish(frame.id, '');
      else if (mode === 'malformed') send({ id: frame.id, result: { text: 'invalid fixture envelope' } });
      else if (mode === 'coordination') send({ id: frame.id, type: 'tool_call', call: { id: 'silent-fixture', name: 'stay_silent', arguments: { reason: 'No action needed.' } } });
      else if (mode === 'review' && reviewStep++ === 0 && reviewActions.length) finish(frame.id, '', [{ name: 'manage_memory', arguments: JSON.stringify({ action: 'batch', operations: reviewActions }) }]);
      else finish(frame.id, mode === 'review' ? 'Review complete.' : 'Observed the project facts.');
    }
    if (frame.type === 'tool_result') { callbacks.push(frame); finish(frame.id, '', [], !!frame.result?.stop); }
  });
  t.after(async () => { setCoordinationEnabled(userId, false); disconnectCli(userId); ws.terminate(); });
  await once(ws, 'open'); send({ type: 'hello', version: 1, token, nativeMcp: true, noGenerationDeadline: true, codexExecOnly: true });
  await until(() => cliStatus(userId).providers?.[provider]?.authenticated === true);
  const old = appendRow(botId, 'message', { type: 'message', role: 'user', text: 'The project status is planning.' });
  const prior = memory.saveMemory(userId, botId, { text: 'The project status is planning.', evidence: [{ botId, generation: old.generation, seq: old.seq }] }).memory!;
  let source: any;
  for (let n = 0; n < 10; n++) {
    const text = n === 0 ? 'The project status is launch. Always use RFC3339 timestamps in reports.' : `Confirm observation ${n}.`;
    const row = appendRow(botId, 'message', { type: 'message', role: 'user', text });
    if (!n) source = { botId, generation: row.generation, seq: row.seq };
    const jobId = enqueue(botId, { type: 'user', text }); await settleAgentJobs();
    assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', jobId).state, 'completed', JSON.stringify(db.prepare("SELECT json_extract(body,'$.text') text FROM rows WHERE bot_id=? AND kind='notice'").all(botId)));
  }
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_settings WHERE user_id=?', userId).n, 0);
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 10);
  let review = one("SELECT * FROM knowledge_learning_reviews WHERE user_id=? AND status='queued'", userId);
  assert.ok(review); assert.equal(review.provider, `${provider}-cli`);
  reviewActions = [
    { action: 'add', expected_revision: 0, text: 'Always use RFC3339 timestamps in reports.', target: 'user', evidence: [source] },
    { action: 'replace', memory_id: prior.id, expected_revision: 1, text: 'The project status is launch.', target: 'user', evidence: [source] },
  ];
  mode = 'review'; reviewStep = 0;
  let stop = startLearningRuntime();
  try { await until(() => !['queued', 'running'].includes(one('SELECT status FROM knowledge_learning_reviews WHERE id=?', review.id).status)); }
  finally { stop(); }
  assert.equal(one('SELECT status FROM knowledge_learning_reviews WHERE id=?', review.id).status, 'completed');
  assert.ok(memory.listMemories(userId, botId).some(m => m.text.includes('RFC3339')));
  assert.equal(one("SELECT count(*) n FROM knowledge_memory_changes WHERE user_id=? AND status='pending'", userId).n, 1);
  assert.equal(memory.listMemories(userId, botId).find(m => m.id === prior.id)?.text, prior.text, 'unattended replacement remains staged');

  mode = 'chat';
  const routineId = `afc-routine-${provider}`;
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES(?,?,?,'Inspect project status.','0 9 * * *',1,?)").run(routineId, botId, 'Project watch', Date.now());
  assert.equal(routines.runRoutine(routineId, 'schedule', { fireKey: 'fixture:routine' }).ok, true); await settleAgentJobs();
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 10, 'routine completion is excluded');
  assert.equal(one("SELECT count(*) n FROM knowledge_learning_reviews WHERE user_id=? AND status='queued'", userId).n, 0);
  const chat = async (text: string) => {
    appendRow(botId, 'message', { type: 'message', role: 'user', text });
    enqueue(botId, { type: 'user', text }); await settleAgentJobs();
  };
  for (let n = 0; n < 10; n++) await chat(`Confirm the updated project observation ${n}.`);
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 20);
  // The first automatic review ran minutes ago: the one-hour per-bot cooldown defers the next one.
  assert.equal(one("SELECT count(*) n FROM knowledge_learning_reviews WHERE user_id=? AND status='queued'", userId).n, 0);
  assert.ok(one("SELECT count(*) n FROM native_events WHERE user_id=? AND kind='learning.review.deferred' AND json_extract(data,'$.reason')='cooldown'", userId).n >= 1);
  // Simulate the hour passing (review inputs, including created_at, are immutable once executed).
  configureAutomaticReviewLimits({ cooldownMs: 0 });
  t.after(() => configureAutomaticReviewLimits());
  await chat('Review the next observation after the cooldown.');
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 21);
  review = one("SELECT * FROM knowledge_learning_reviews WHERE user_id=? AND status='queued'", userId); assert.ok(review, 'the first turn after the cooldown queues the deferred review');
  mode = 'review'; reviewActions = []; reviewStep = 0; stop = startLearningRuntime();
  try { await until(() => one('SELECT status FROM knowledge_learning_reviews WHERE id=?', review.id).status === 'completed'); }
  finally { stop(); }
  const goals = await import('../server/src/agent/goals.js');
  const { teamState } = await import('../server/src/coordination/state.js');
  const goal = goals.createGoal(userId, botId, { title: 'Unrelated project', maxTurns: 1, criteria: [{ description: 'Project verified', kind: 'row' }] });
  const operational = teamState(userId).sourceVersions.operational;
  mode = 'coordination'; reviewCoordination(); await settleAgentJobs();
  const wake = one('SELECT * FROM coordination_wakes WHERE user_id=? AND job_id IS NOT NULL ORDER BY created_at DESC LIMIT 1', userId);
  assert.ok(wake);
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', wake.job_id).state, 'completed');
  assert.equal(wake.status, 'completed');
  assert.equal(goals.getGoal(userId, goal.id).turnsUsed, 0);
  assert.equal(teamState(userId).sourceVersions.operational, operational, 'supervision must not change goal counters and wake itself');
  assert.ok(callbacks.some(c => c.result?.stop));
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 21, 'coordination cannot recursively generate learning work');
  assert.ok(generations.length >= 24);
  // A malformed empty response must remain failed, but the health report must
  // expose it instead of clearing degradation on the next heartbeat.
  for (const [invalidMode, expectedCode] of [['invalid', 'empty_cli_envelope'], ['malformed', 'invalid_cli_envelope']] as const) {
  mode = invalidMode;
  appendRow(botId, 'message', { type: 'message', role: 'user', text: `A new operational fact needs review: ${invalidMode}.` });
  db.prepare('UPDATE coordination_supervision SET last_review_at=0 WHERE user_id=?').run(userId);
  reviewCoordination(); await settleAgentJobs();
  const failed = one('SELECT * FROM coordination_wakes WHERE user_id=? AND job_id IS NOT NULL ORDER BY rowid DESC LIMIT 1', userId);
  assert.equal(failed.status, 'failed');
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', failed.job_id).state, 'uncertain');
  const completion = one('SELECT payload FROM native_job_completions WHERE job_id=?', failed.job_id);
  assert.equal(JSON.parse(completion.payload).completion.failureCode, expectedCode);
  assert.equal(teamState(userId).health.runtime, 'degraded');
  const count = one('SELECT count(*) n FROM coordination_wakes WHERE user_id=?', userId).n;
  reviewCoordination(); await settleAgentJobs();
  assert.equal(one('SELECT count(*) n FROM coordination_wakes WHERE user_id=?', userId).n, count);
  assert.equal(teamState(userId).health.runtime, 'degraded');
  }
  mode = 'coordination';
  appendRow(botId, 'message', { type: 'message', role: 'user', text: 'The project has new verified evidence.' });
  db.prepare('UPDATE coordination_supervision SET last_review_at=0 WHERE user_id=?').run(userId);
  reviewCoordination(); await settleAgentJobs();
  assert.equal(teamState(userId).health.runtime, 'healthy', 'a newer successful review clears degradation');
  mode = 'interrupted';
  const generationsBefore = generations.length;
  appendRow(botId, 'message', { type: 'message', role: 'user', text: 'Observe a later change without claiming completion.' });
  db.prepare('UPDATE coordination_supervision SET last_review_at=0 WHERE user_id=?').run(userId);
  reviewCoordination();
  await until(() => generations.length > generationsBefore);
  const interrupted = one("SELECT * FROM coordination_wakes WHERE user_id=? AND status='admitted'", userId);
  assert.ok(interrupted);
  disconnectCli(userId); await settleAgentJobs();
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', interrupted.job_id).state, 'uncertain');
  assert.equal(one('SELECT status FROM coordination_job_outcomes WHERE job_id=?', interrupted.job_id).status, 'failed');
  assert.equal(one('SELECT status FROM coordination_wakes WHERE id=?', interrupted.id).status, 'failed');
});
