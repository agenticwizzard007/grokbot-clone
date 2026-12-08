// Real queue, outbox and sweep coverage for overlapping native and CLI turns.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { startFakeModel, msg } from './parity/fixtures/fake-model.mts';
const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-learning-overlap-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'fence-fixture-only',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0',
  DIRECT_API_KEY: 'fixture', LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture' });
const originalFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === new URL(model.url).origin) return originalFetch(input, init);
  throw Error('External network refused.');
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { learningForegroundEpoch, startLearningRuntime } = await import('../server/src/agent/learning.js');
const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
const { selectCli, createCliPairing } = await import('../server/src/cli/store.js');
const { attachCliSocket, cliStatus, disconnectCli } = await import('../server/src/cli/bridge.js');
const server = createServer(); attachCliSocket(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = (server.address() as any).port;
const one = (sql: string, ...args: any[]): any => db.prepare(sql).get(...args);
after(async () => { await settleAgentJobs(); await model.close(); await new Promise<void>(r => server.close(() => r())); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
async function until(check: () => boolean) { const end = Date.now() + 10000; while (!check() && Date.now() < end) await new Promise(r => setTimeout(r, 10)); assert.ok(check()); }
for (const provider of ['direct', 'codex', 'claude'] as const) for (const scenario of ['user', 'coordination', 'checkin', 'already-queued'] as const)
test(`${provider}: ${scenario} overlap preserves eligible turns and completes review after foreground work`, { timeout: 20000 }, async t => {
  const userId = `overlap-${provider}-${scenario}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', Date.now());
  const botId = createBot(userId, { name: 'Overlap fixture', model: provider === 'direct' ? 'fixture' : `${provider}/default` }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), botId);
  patchLearningSettings(userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 0 } });
  const aStarted = deferred(), bStarted = deferred(), releaseA = deferred(), releaseB = deferred();
  let requests = 0;
  const respond = async () => {
    const step = requests++;
    if (step === 0) { aStarted.resolve(); await releaseA.promise; }
    if (step === 1) { bStarted.resolve(); await releaseB.promise; }
    return step < 2 ? 'Completed observation.' : 'Nothing to save.';
  };
  if (provider === 'direct') model.use(async () => ({ output: [msg(await respond())] }));
  else {
    selectCli(userId, provider);
    const token = createCliPairing(userId), ws = new WebSocket(`ws://127.0.0.1:${port}/api/cli-bridge`);
    const send = (frame: any) => ws.send(JSON.stringify(frame));
    ws.on('message', async raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.method === 'status') send({ id: frame.id, result: { codex: { installed: true, authenticated: true, subscription: true }, claude: { installed: true, authenticated: true, subscription: true } } });
      if (frame.method === 'usage') send({ id: frame.id, result: { available: false, checkedAt: Date.now(), windows: [] } });
      if (frame.method === 'catalog') send({ id: frame.id, result: { models: [{ id: `${provider}/default`, name: 'Fixture', efforts: ['medium'], defaultEffort: 'medium', vision: true }], defaultModel: `${provider}/default` } });
      if (frame.method === 'generate') send({ id: frame.id, result: { text: JSON.stringify({ text: await respond(), tool_calls: [] }), model: 'fixture', usage: { input_tokens: 20, output_tokens: 5 } } });
    });
    t.after(() => { disconnectCli(userId); ws.terminate(); });
    await once(ws, 'open'); send({ type: 'hello', version: 1, token, nativeMcp: true, noGenerationDeadline: true, codexExecOnly: true });
    await until(() => cliStatus(userId).providers?.[provider]?.authenticated === true);
  }
  let stop = () => {};
  try {
    appendRow(botId, 'message', { type: 'message', role: 'user', text: 'Observe the first update.' });
    const a = enqueue(botId, { type: 'user', text: 'Observe the first update.' });
    await aStarted.promise;
    let queuedId: string | undefined;
    if (scenario === 'already-queued') {
      releaseA.resolve(); await settleAgentJobs();
      queuedId = one("SELECT id FROM knowledge_learning_reviews WHERE user_id=? AND status='queued'", userId)?.id;
      assert.ok(queuedId);
    }
    if (scenario === 'user') appendRow(botId, 'message', { type: 'message', role: 'user', text: 'Observe the second update.' });
    const trigger = scenario === 'user' ? { type: 'user' as const, text: 'Observe the second update.' }
      : { type: 'system' as const, text: 'Observe internal state.', audience: 'internal' as const,
          ...(scenario === 'checkin' ? { proactiveSlotKey: 'overlap-fixture' } : { coordinationWakeId: 'overlap-fixture' }) };
    const b = enqueue(botId, trigger);
    if (queuedId) assert.equal(one('SELECT status FROM knowledge_learning_reviews WHERE id=?', queuedId).status, 'queued', 'admission preserves an unstarted review');
    releaseA.resolve(); await bStarted.promise;
    assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', a).state, 'completed');
    assert.ok(one('SELECT 1 FROM knowledge_learning_turns WHERE job_id=?', a), 'A is counted despite a newer epoch');
    if (!queuedId) {
      assert.equal(one('SELECT count(*) n FROM knowledge_learning_reviews WHERE user_id=?', userId).n, 0, 'stale completion defers review admission');
      const progress = one('SELECT * FROM knowledge_learning_state WHERE bot_id=?', botId);
      assert.equal(progress.memory_turns, 1); assert.ok(progress.deferred_turn);
    }
    stop = startLearningRuntime();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(requests, 2, 'the sweep cannot review while B is running');
    releaseB.resolve(); await settleAgentJobs();
    assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', b).state, 'completed');
    await until(() => !!one("SELECT 1 FROM knowledge_learning_reviews WHERE user_id=? AND status='completed'", userId));
    const review = one('SELECT * FROM knowledge_learning_reviews WHERE user_id=?', userId);
    assert.equal(review.status, 'completed'); assert.equal(review.foreground_epoch, learningForegroundEpoch(userId, botId));
    if (queuedId) assert.equal(review.id, queuedId, 'the original queued review completed');
    assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, scenario === 'user' ? 2 : 1);
    assert.equal(one('SELECT count(*) n FROM knowledge_learning_reviews WHERE user_id=?', userId).n, 1);
    assert.equal(one('SELECT deferred_turn FROM knowledge_learning_state WHERE bot_id=?', botId).deferred_turn, null);
    assert.equal(requests, 3);
  } finally { releaseA.resolve(); releaseB.resolve(); stop(); await settleAgentJobs(); }
});
