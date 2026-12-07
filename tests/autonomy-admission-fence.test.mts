// Same-job admission must fence before execution captures its epoch, including outer transactions.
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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-admission-fence-'));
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
const { transactionWithEffects } = await import('../server/src/lib/commit-effects.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { learningForegroundEpoch } = await import('../server/src/agent/learning.js');
const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
const { selectCli, createCliPairing } = await import('../server/src/cli/store.js');
const { attachCliSocket, cliStatus, disconnectCli } = await import('../server/src/cli/bridge.js');
const server = createServer(); attachCliSocket(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = (server.address() as any).port;
const one = (sql: string, ...args: any[]): any => db.prepare(sql).get(...args);
after(async () => { await settleAgentJobs(); await model.close(); await new Promise<void>(r => server.close(() => r())); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });
for (const provider of ['direct', 'codex', 'claude'] as const) test(`${provider}: same-job admission fence precedes capture and cannot stale its completion`, async t => {
  const userId = `fence-${provider}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', Date.now());
  const botId = createBot(userId, { name: 'Fence fixture', model: provider === 'direct' ? 'fixture' : `${provider}/default` }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), botId);
  patchLearningSettings(userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 0 } });
  let expectedCapture = 0, observedEpoch = 0;
  const observe = () => { observedEpoch = learningForegroundEpoch(userId, botId); };
  if (provider === 'direct') model.use(() => { observe(); return { output: [msg('Completed observation.')] }; });
  else {
    selectCli(userId, provider);
    const token = createCliPairing(userId), ws = new WebSocket(`ws://127.0.0.1:${port}/api/cli-bridge`);
    const send = (frame: any) => ws.send(JSON.stringify(frame));
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.method === 'status') send({ id: frame.id, result: { codex: { installed: true, authenticated: true, subscription: true }, claude: { installed: true, authenticated: true, subscription: true } } });
      if (frame.method === 'usage') send({ id: frame.id, result: { available: false, checkedAt: Date.now(), windows: [] } });
      if (frame.method === 'catalog') send({ id: frame.id, result: { models: [{ id: `${provider}/default`, name: 'Fixture', efforts: ['medium'], defaultEffort: 'medium', vision: true }], defaultModel: `${provider}/default` } });
      if (frame.method === 'generate') {
        observe();
        send({ id: frame.id, result: { text: JSON.stringify({ text: 'Completed observation.', tool_calls: [] }), model: 'fixture', usage: { input_tokens: 20, output_tokens: 5 } } });
      }
    });
    t.after(() => { disconnectCli(userId); ws.terminate(); });
    await once(ws, 'open'); send({ type: 'hello', version: 1, token, nativeMcp: true, noGenerationDeadline: true, codexExecOnly: true });
    const deadline = Date.now() + 5000;
    while (!cliStatus(userId).providers?.[provider]?.authenticated && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    assert.equal(cliStatus(userId).providers?.[provider]?.authenticated, true);
  }
  for (const outerTransaction of [false, true]) {
    const before = learningForegroundEpoch(userId, botId); expectedCapture = before + 2;
    const text = `Observe completion with outer transaction ${outerTransaction}.`;
    appendRow(botId, 'message', { type: 'message', role: 'user', text });
    let jobId = '';
    if (outerTransaction) transactionWithEffects(() => {
      jobId = enqueue(botId, { type: 'user', text });
      assert.equal(learningForegroundEpoch(userId, botId), before, 'admission effects wait for commit');
      assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', jobId).state, 'queued');
    });
    else jobId = enqueue(botId, { type: 'user', text });
    assert.equal(learningForegroundEpoch(userId, botId), before + 1, 'admission fence is synchronous before enqueue returns');
    await settleAgentJobs();
    assert.equal(observedEpoch, expectedCapture, 'turn-start fence completes before the model runs');
    assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', jobId).state, 'completed');
    const completion = JSON.parse(one('SELECT payload FROM native_job_completions WHERE job_id=?', jobId).payload).completion;
    assert.equal(completion.foregroundEpoch, expectedCapture);
    assert.equal(learningForegroundEpoch(userId, botId), expectedCapture, 'no delayed admission fence after capture');
    assert.ok(one('SELECT 1 FROM knowledge_learning_turns WHERE user_id=? AND job_id=?', userId, jobId));
    // First eligible turn reaches interval 1. The next admission preserves its queued review for later settlement.
    if (!outerTransaction) assert.ok(one("SELECT 1 FROM knowledge_learning_reviews WHERE user_id=? AND parent_job_id=? AND status='queued'", userId, jobId));
  }
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', userId).n, 2);
});
