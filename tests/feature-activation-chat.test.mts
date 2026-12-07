// Production configuration qualification: all product env values on, no account overrides.
// Network is limited to a disposable local Responses provider; no business destinations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';
const model = await startFakeModel();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-chat-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), SESSION_SECRET: 'activation-chat-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture', INKBOX_TUNNEL: '0' });
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  if (String(input?.url ?? input).startsWith(model.url)) return realFetch(input, init);
  throw new Error('External requests are forbidden in activation fixtures');
});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/db-config.js');
const { FLAGS, flagMode } = await import('../server/src/lib/flags.js');
for (const name of Object.keys(FLAGS)) process.env[`SWARM_FLAG_${name.toUpperCase()}`] = 'on';
const { createBot } = await import('../server/src/bots.js');
const { appendRow, listRows } = await import('../server/src/store.js');
const { hub } = await import('../server/src/lib/hub.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
const { runLearningReview } = await import('../server/src/agent/learning.js');
const { listMemories } = await import('../server/src/knowledge/memory.js');
for (const id of ['activation-owner', 'activation-other']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@test.invalid`, id, Date.now());
function bot(userId = 'activation-owner') {
  const b = createBot(userId, { name: 'Activation fixture' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b;
}
after(async () => { await settleAgentJobs(); await model.close(); mock.restoreAll(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('all-on runtime holds rejected API text before web and native SSE publication', async () => {
  const b = bot(), events: any[] = [];
  const rejected = 'I sent the weekly report.', accepted = 'The weekly report has not been sent.';
  assert.equal(flagMode('stop_gates', 'activation-owner'), 'on');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM feature_overrides').get() as any).n, 0);
  const unsubscribe = hub.subscribe('activation-owner', event => { if ('botId' in event && event.botId === b.id) events.push(structuredClone(event)); });
  try {
    model.use((_body, index) => ({ output: [msg(index ? accepted : rejected)], streamDelayMs: 100 }));
    enqueue(b.id, { type: 'user', text: 'Send the weekly report.' });
    await settleAgentJobs();
    const drafts = events.filter(e => e.type === 'draft').map(e => e.text);
    assert.ok(!drafts.some(text => text.includes(rejected)), 'unvalidated text must never reach any SSE client');
    const publicMessages = events.filter(e => e.type === 'rows').flatMap(e => e.rows).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && r.audience !== 'internal' && r.body.audience !== 'internal');
    assert.deepEqual(publicMessages.map(r => r.body.text), [accepted]);
    assert.equal(model.requests.length, 2);
  } finally { unsubscribe(); }
});

test('eligible API completion creates review intent, persists memory, and uses it in future context with account isolation', async () => {
  const b = bot(), other = bot('activation-other');
  patchLearningSettings('activation-owner', { botId: b.id, expectedRevision: 0, settings: { memoryTurnInterval: 1 } });
  model.use(() => ({ output: [msg('Understood.')] }));
  const request = 'Please use named owners and original source links in daily reports.';
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: request });
  const jobId = enqueue(b.id, { type: 'user', text: request });
  await settleAgentJobs();
  const review = db.prepare('SELECT * FROM knowledge_learning_reviews WHERE parent_job_id=?').get(jobId) as any;
  assert.ok(review, 'real settlement must enqueue review intent for the current foreground epoch');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM knowledge_learning_turns WHERE job_id=?').get(jobId) as any).n, 1);
  const source = listRows(b.id, { limit: 100 }).find(r => r.body.type === 'message' && r.body.role === 'user')!;
  assert.ok(source);
  const learned = 'Prefers daily reports with named owners and original source links.';
  model.use((_body, index) => ({ output: index ? [msg('Review complete.')] : [call('manage_memory', { action: 'add', expected_revision: 0, text: learned, target: 'user', evidence: [{ botId: b.id, generation: source.generation, seq: source.seq }] })] }));
  const result = await runLearningReview(review.id);
  assert.equal(result?.status, 'completed', result?.error);
  assert.equal(listMemories('activation-owner', b.id)[0]?.text, learned);
  model.use(() => ({ output: [msg('Report outline ready.')] }));
  enqueue(b.id, { type: 'user', text: 'Prepare my next report outline.' });
  await settleAgentJobs();
  assert.ok(JSON.stringify(model.requests[0].input).includes(learned));
  model.use(() => ({ output: [msg('Hello.')] }));
  enqueue(other.id, { type: 'user', text: 'Hello.' });
  await settleAgentJobs();
  assert.ok(!JSON.stringify(model.requests[0].input).includes(learned));
  assert.equal(listMemories('activation-other', other.id).length, 0);
});

test('a later admission defers review but counts completion even before the first fence caller resumes', async () => {
  const b = bot();
  patchLearningSettings('activation-owner', { botId: b.id, expectedRevision: 0, settings: { memoryTurnInterval: 1 } });
  const { beforeForegroundTurn, onLearningTurn } = await import('../server/src/agent/learning.js');
  const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
  const completion = (foregroundEpoch: number) => {
    const job = acceptJob(b.id, { type: 'user', text: 'Remember the report preference.' });
    assert.equal(beginJob(job.id), true); finishJob(job.id, true);
    return onLearningTurn({ userId: 'activation-owner', botId: b.id, jobId: job.id, triggerType: 'user', depth: 0,
      generation: 1, model: 'fixture', provider: 'direct', status: 'completed', finalText: 'Understood.', iterations: 1,
      foregroundEpoch, messagesSnapshot: [{ role: 'user', content: 'Remember the report preference.' }] });
  };
  const firstFence = beforeForegroundTurn('activation-owner', b.id);
  const laterFence = beforeForegroundTurn('activation-owner', b.id);
  const firstEpoch = await firstFence, laterEpoch = await laterFence;
  assert.equal(laterEpoch, firstEpoch + 1, 'each fence still returns its own transaction epoch');
  assert.equal(completion(firstEpoch), undefined, 'an older completion defers review admission');
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns WHERE bot_id=?').get(b.id) as any).n, 1);
  assert.ok((db.prepare('SELECT deferred_turn FROM knowledge_learning_state WHERE bot_id=?').get(b.id) as any).deferred_turn);
  assert.ok(completion(laterEpoch), 'the current admission still creates automatic review intent');
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns WHERE bot_id=?').get(b.id) as any).n, 2);
  assert.equal((db.prepare('SELECT deferred_turn FROM knowledge_learning_state WHERE bot_id=?').get(b.id) as any).deferred_turn, null);
});

test('routine and workflow completions remain excluded from automatic learning', async () => {
  const b = bot();
  patchLearningSettings('activation-owner', { botId: b.id, expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1 } });
  const { onLearningTurn } = await import('../server/src/agent/learning.js');
  const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
  for (const triggerType of ['routine', 'workflow']) {
    const job = acceptJob(b.id, { type: 'user', text: 'Fixture completion eligibility.' });
    assert.equal(beginJob(job.id), true); finishJob(job.id, true);
    assert.equal(onLearningTurn({ userId: 'activation-owner', botId: b.id, jobId: job.id, triggerType, depth: 0,
      generation: 1, model: 'fixture', provider: 'direct', status: 'completed', finalText: 'The check is complete.', iterations: 1 }), undefined);
  }
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_turns WHERE bot_id=?').get(b.id) as any).n, 0);
  assert.equal((db.prepare('SELECT count(*) n FROM knowledge_learning_reviews WHERE bot_id=?').get(b.id) as any).n, 0);
});

for (const channel of ['imessage', 'sms', 'whatsapp'] as const) test(`${channel}: only the validated final reply reaches the text adapter`, async () => {
  const { upsertLink } = await import('../server/src/messaging/store.js');
  const { registerAdapter, startBridge, drain } = await import('../server/src/messaging/bridge.js');
  const sent: string[] = [], b = bot();
  // Fixture adapter owns every destination. It performs no network operations.
  upsertLink('activation-owner', channel, 'inkbox', { status: 'connected', phone: '15550100001', chatRef: `fixture-${channel}` });
  registerAdapter({ transport: 'inkbox', ready: () => true, format: text => text, maxChars: () => 10000,
    send: async (link, message) => { assert.equal(link.chatRef, `fixture-${channel}`); sent.push(message.text ?? ''); return `fixture-${sent.length}`; } });
  const stop = startBridge();
  try {
    model.use((_body, index) => ({ output: [msg(index ? 'The report has not been sent.' : 'I sent the report.')], streamDelayMs: 100 }));
    enqueue(b.id, { type: 'user', text: 'Send the report.', channel });
    await settleAgentJobs(); await drain('activation-owner');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes('The report has not been sent.'));
    assert.ok(!sent[0].includes('I sent the report.'));
  } finally { stop(); }
});
