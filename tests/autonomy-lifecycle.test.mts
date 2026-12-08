// AF-C: real server admission, agent loop, uploads and learning with a local model.
// All external network access is refused. Production evidence SQL runs on this fixture too.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-lifecycle-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DEV_LOGIN: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'autonomy-fixture-only',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
});
const fetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === new URL(model.url).origin) return fetch(input, init);
  if (url.hostname === 'registry.npmjs.org') return Response.json({ version: '0.28.0' });
  if (url.hostname === 'telemetry.composio.dev') return Response.json({});
  throw new Error('External network refused by autonomy fixture.');
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { uploadsApi } = await import('../server/src/uploads/routes.js');
const app = new Hono().route('/api/uploads', uploadsApi).route('/api', api);
const { createBot } = await import('../server/src/bots.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const routines = await import('../server/src/routines.js');
const { onTrigger } = await import('../server/src/triggers.js');
const { drainTriggerEvents } = await import('../server/src/trigger-events.js');
const proactive = await import('../server/src/proactive.js');
const memory = await import('../server/src/knowledge/memory.js');
const skills = await import('../server/src/knowledge/skills.js');
const evaluation = await import('../server/src/knowledge/evaluation.js');
const { patchLearningSettings } = await import('../server/src/knowledge/settings.js');
const { startLearningRuntime } = await import('../server/src/agent/learning.js');
routines.initRoutines(enqueue);
const stopProactive = proactive.initProactive(enqueue);
after(async () => {
  stopProactive(); await proactive.settleProactive(); await settleAgentJobs();
  await model.close(); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true });
});
const one = (sql: string, ...args: any[]): any => db.prepare(sql).get(...args);
const all = (sql: string, ...args: any[]): any[] => db.prepare(sql).all(...args);
async function login(email: string) {
  const response = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'Fixture' }) });
  assert.equal(response.status, 200);
  return response.headers.getSetCookie().find(value => value.startsWith('swarm_session='))!.split(';')[0];
}
const procedure = (fixed: boolean) => JSON.stringify({ version: 1, responsibility: 'report_triage', rules: [{ when: { urgent: true }, outcome: fixed ? 'priority' : 'standard' }], fallback: 'standard' });

// Explicit clock arguments exercise the same scheduler tick used by production.
test('two bots complete scheduled and event work, check in, ingest, share and improve with persisted evidence', async () => {
  const cookie = await login('autonomy@example.test');
  const owner = one('SELECT id FROM users WHERE email=?', 'autonomy@example.test').id;
  const alpha = one('SELECT id FROM bots WHERE user_id=? AND is_primary=1', owner).id;
  const beta = createBot(owner, { name: 'Reviewer' }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id IN (?,?)").run(Date.now(), alpha, beta);
  assert.equal(one('SELECT count(*) n FROM bots WHERE user_id=?', owner).n, 2);
  const foreignCookie = await login('foreign-autonomy@example.test');
  const foreign = one('SELECT id FROM users WHERE email=?', 'foreign-autonomy@example.test').id;
  const foreignBot = one('SELECT id FROM bots WHERE user_id=?', foreign).id;
  const send = (botId: string, text: string, attachments: string[] = []) => app.request(`/api/bots/${botId}/messages`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text, attachments }),
  });

  setOverride(owner, 'routine_occurrences', 'on');
  const due = Date.UTC(2026, 11, 7, 9);
  db.prepare(`INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES('afc-cron',?,'Daily report','Report current state.','0 9 * * *','UTC',1,?)`).run(alpha, due - 60_000);
  model.use(() => ({ output: [msg('Scheduled scan complete. No blockers.')] }));
  routines.scanRoutineOccurrences(due - 30_000);
  assert.equal(one("SELECT count(*) n FROM routine_executions WHERE routine_id='afc-cron'").n, 0);
  routines.scanRoutineOccurrences(due);
  await settleAgentJobs();
  const scheduled = one("SELECT * FROM routine_executions WHERE routine_id='afc-cron'");
  assert.equal(scheduled.status, 'completed');
  assert.equal(scheduled.occurrence_key, new Date(due).toISOString());
  assert.equal(scheduled.history_note, null);
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', scheduled.job_id).state, 'completed');
  assert.equal(one('SELECT status FROM routine_occurrences WHERE run_id=?', scheduled.id).status, 'admitted');
  routines.scanRoutineOccurrences(due);
  assert.equal(one("SELECT count(*) n FROM routine_executions WHERE routine_id='afc-cron'").n, 1);
  assert.equal(model.requests.length, 1);

  db.prepare(`INSERT INTO routines(id,bot_id,name,prompt,schedule,trigger_id,enabled,created_at) VALUES('afc-event',?,'New report','Read the event.','event:TEST_REPORT','fixture-subscription',1,?)`).run(beta, due);
  model.use(() => ({ output: [msg('Received the new report event.')] }));
  onTrigger({ id: 'fixture-subscription', eventId: 'fixture-delivery', payload: { finding: 'REPORT_EVENT_ONLY' } });
  drainTriggerEvents(enqueue);
  await settleAgentJobs();
  assert.equal(one("SELECT status FROM routine_executions WHERE routine_id='afc-event'").status, 'completed');
  const receipt = one("SELECT job_id FROM routine_event_receipts WHERE routine_id='afc-event'");
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', receipt.job_id).state, 'completed');
  assert.match(JSON.stringify(model.requests), /REPORT_EVENT_ONLY/);
  onTrigger({ id: 'fixture-subscription', eventId: 'fixture-delivery', payload: { finding: 'REPORT_EVENT_ONLY' } });
  drainTriggerEvents(enqueue);
  assert.equal(one("SELECT count(*) n FROM routine_event_receipts WHERE routine_id='afc-event'").n, 1);

  proactive.setCheckins(owner, { enabled: true, times: ['09:00'], timezone: 'UTC' }, due - 60_000);
  proactive.tickProactive(due);
  await proactive.settleProactive();
  const slot = one('SELECT * FROM proactive_due_slots WHERE user_id=?', owner);
  assert.equal(slot.status, 'admitted');
  const synopsis = one('SELECT * FROM coordination_synopses WHERE id=?', slot.report_id);
  assert.equal(synopsis.status, 'ready');
  assert.ok(synopsis.delivered_at);
  assert.ok(one('SELECT id FROM output_artifacts WHERE id=? AND user_id=?', synopsis.artifact_id, owner));
  assert.equal(one('SELECT status FROM artifact_deliveries WHERE id=?', synopsis.delivery_id).status, 'delivered');
  model.use(() => ({ output: [msg('Check-in complete. Both scheduled and event work have finished.')] }));
  const checkinJob = proactive.fireCheckin(owner, 0, true, 'manual:fixture');
  await settleAgentJobs();
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', checkinJob).state, 'completed');
  assert.match(JSON.stringify(model.requests), /Requested check-in/);
  assert.equal(one('SELECT count(*) n FROM knowledge_learning_turns WHERE user_id=?', owner).n, 0, 'routine work and check-ins stay excluded from automatic learning');

  // A multipart upload, claimed by a genuine message, reaches the model before remember.
  const form = new FormData();
  form.set('botId', alpha);
  form.set('file', new File(['The project launch code is LANTERN-42.'], 'launch.txt', { type: 'text/plain' }));
  const uploaded = await app.request('/api/uploads', { method: 'POST', headers: { cookie }, body: form });
  assert.equal(uploaded.status, 201);
  const uploadId = (await uploaded.json()).upload.id;
  assert.equal((await app.request(`/api/uploads/${uploadId}`, { headers: { cookie: foreignCookie } })).status, 404);
  model.use((_body, index) => index === 0 ? { output: [call('remember', {
    text: 'The project launch code is LANTERN-42.',
    evidence: [(() => { const r = one("SELECT generation,seq FROM rows WHERE bot_id=? AND kind='message' AND json_array_length(body,'$.attachments')>0 ORDER BY seq DESC LIMIT 1", alpha); return { botId: alpha, generation: r.generation, seq: r.seq }; })()],
  })] } : { output: [msg('Saved the launch code from the uploaded document.')] });
  assert.equal((await send(alpha, 'Remember the launch code in the attached document.', [uploadId])).status, 200);
  await settleAgentJobs();
  assert.match(JSON.stringify(model.requests[0]), /<<<BEGIN.*launch.txt/);
  assert.match(JSON.stringify(model.requests[0]), /LANTERN-42/);
  const learned = memory.listMemories(owner, alpha).find(m => m.text.includes('LANTERN-42'));
  assert.ok(learned, 'real remember tool persists sourced upload knowledge');
  assert.equal(one('SELECT status FROM chat_uploads WHERE id=?', uploadId).status, 'sent');
  assert.equal(learned.evidence[0].seq, one('SELECT message_seq FROM chat_uploads WHERE id=?', uploadId).message_seq);
  assert.ok(learned.evidence[0].contentHash);
  assert.deepEqual(memory.authorizedMemories(owner, beta), []);
  assert.throws(() => memory.setMemoryScope(owner, learned.id, { expectedRevision: learned.revision, scope: 'project', projectId: 'launch', botIds: [foreignBot] }), /Not found/);
  memory.setMemoryScope(owner, learned.id, { expectedRevision: learned.revision, scope: 'project', projectId: 'launch', botIds: [beta] });
  assert.deepEqual(memory.authorizedMemories(foreign, foreignBot), []);
  model.use(() => ({ output: [msg('The shared project launch code is LANTERN-42.')] }));
  const sharedMessage = await send(beta, 'Use the shared launch knowledge.');
  assert.equal(sharedMessage.status, 200);
  await settleAgentJobs();
  assert.match(JSON.stringify(model.requests[0]), /LANTERN-42/);
  assert.ok(one("SELECT 1 FROM knowledge_grants g JOIN knowledge_use_receipts u ON u.user_id=g.user_id AND u.bot_id=g.bot_id AND u.source_id=g.source_id WHERE g.user_id=? AND g.source_id=? AND g.bot_id=? AND u.kind='memory' AND u.revision=?", owner, learned.id, beta, learned.revision + 1));
  assert.throws(() => db.prepare('UPDATE knowledge_use_receipts SET revision=99 WHERE source_id=?').run(learned.id), /immutable/);

  // An eligible user turn queues review, which uses the same fake model HTTP driver.
  const skill = skills.createSkill(owner, alpha, { name: 'Report triage', description: 'Classify frozen reports', body: evaluation.PROCEDURE_BODY, resources: { [evaluation.PROCEDURE_FILE]: procedure(false) } });
  evaluation.setPromotionPolicy(owner, skill.id, { expectedRevision: 0, policy: {
    enabled: true, responsibility: 'report_triage', allowedOutcomes: ['priority', 'standard', 'failure', 'out_of_scope'], cases: [
      { id: 'urgent', category: 'trigger', input: { scope: 'report_triage', facts: { urgent: true } }, expected: 'priority', baselineExpected: 'standard' },
      { id: 'normal', category: 'existing', input: { scope: 'report_triage', facts: { urgent: false } }, expected: 'standard', baselineExpected: 'standard' },
      { id: 'unknown', category: 'existing', input: { scope: 'report_triage', facts: { document: 'other' } }, expected: 'standard', baselineExpected: 'standard' },
      { id: 'outside', category: 'out_of_scope', input: { scope: 'other', facts: { urgent: true } }, expected: 'out_of_scope', baselineExpected: 'out_of_scope' },
      { id: 'invalid', category: 'failure', input: null, expected: 'failure', baselineExpected: 'failure' },
    ],
  } });
  // The primary bot improves its own workflow with the default 32k aggregate budget.
  patchLearningSettings(owner, { botId: alpha, expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1 } });
  const { appendHistory } = await import('../server/src/store.js');
  appendHistory(alpha, [{ role: 'user', content: 'Historical background, not a new instruction.\n' + 'x'.repeat(194000) }]);
  model.use(() => ({ output: [msg('Urgent reports should use the priority category.')] }));
  assert.equal((await send(alpha, 'Urgent reports belong in the priority category. Please improve report triage.')).status, 200);
  await settleAgentJobs();
  const review = one("SELECT * FROM knowledge_learning_reviews WHERE user_id=? AND bot_id=? AND status='queued'", owner, alpha);
  assert.ok(review, 'completion callback queued automatic review');
  assert.equal(review.reason, 'automatic');
  assert.equal(review.review_skills, 1);
  assert.equal(JSON.parse(review.settings).maxInputTokens, 32000, 'the lifecycle uses the default input budget');
  assert.ok(review.snapshot.length >= 194000, 'a real large history reaches the queued review');
  const source = one("SELECT generation,seq FROM rows WHERE bot_id=? AND kind='message' AND json_extract(body,'$.role')='user' ORDER BY seq DESC LIMIT 1", alpha);
  const { reviewSystemContext } = await import('../server/src/agent/learning-input.js');
  const foreground = JSON.parse(review.snapshot).find((item: any) => item.role === 'system').content;
  const reviewSystem = reviewSystemContext(foreground);
  assert.ok(foreground.length > 15000, 'exercise the real long primary foreground prompt');
  assert.ok(reviewSystem.length < foreground.length / 2, 'remove foreground business context before fitting');
  assert.doesNotMatch(reviewSystem, /## How you work|## Unexpected screens and recovery/);
  const charter = foreground.slice(foreground.indexOf('## Your persistent charter (AGENTS.md)'));
  assert.ok(reviewSystem.endsWith(charter), 'the complete owner charter and trailing policy remain unchanged');
  model.use((body, index) => {
    assert.equal(body.input.find((item: any) => item.role === 'system').content, reviewSystem, 'primary policy fits whole, without system excerpts');
    return { output: index === 0 ? [call('read_skill', { skill_id: skill.id, file_path: evaluation.PROCEDURE_FILE })]
    : index === 1 ? [call('manage_skill', { action: 'write_file', skill_id: skill.id, expected_revision: 1, file_path: evaluation.PROCEDURE_FILE, file_content: procedure(true), reason: 'Correct urgent classification with independent frozen cases.', evidence: [{ botId: alpha, generation: source.generation, seq: source.seq }] })]
    : [msg('Promoted the report triage improvement after all five cases passed.')] }; });
  const stopLearning = startLearningRuntime();
  try {
    const deadline = Date.now() + 10_000;
    while (['queued', 'running'].includes(one('SELECT status FROM knowledge_learning_reviews WHERE id=?', review.id).status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const finished = one('SELECT status,error,iterations,budget_input_tokens FROM knowledge_learning_reviews WHERE id=?', review.id);
    assert.equal(finished.status, 'completed', JSON.stringify(finished));
  } finally { stopLearning(); }
  assert.ok(one('SELECT budget_input_tokens n FROM knowledge_learning_reviews WHERE id=?', review.id).n <= 32000);
  assert.equal(skills.getSkill(owner, skill.id).revision, 2);
  const proposal = skills.listSkillProposals(owner, alpha).find(p => p.skillId === skill.id)!;
  assert.equal(proposal.status, 'approved');
  assert.equal(proposal.evaluations[0].status, 'passed');
  assert.equal(proposal.evaluations[0].results.length, 5);
  assert.equal(proposal.promotion?.actor, 'automatic:background_review');
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', review.job_id).state, 'completed');
  assert.ok(one("SELECT 1 FROM agent_evolution WHERE user_id=? AND source_id=? AND source_revision=2", owner, skill.id));
  assert.ok(one("SELECT 1 FROM native_events WHERE user_id=? AND kind='learning.review.completed'", owner));
  assert.ok(one('SELECT 1 FROM activity_events WHERE user_id=?', owner));

  // Keep coordinator queries executable and scoped, including empty evidence for another account.
  const sql = fs.readFileSync(new URL('../docs/autonomy-verification.sql', import.meta.url), 'utf8');
  const statements = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
  for (const statement of statements) {
    assert.match(statement, /^SELECT\b/);
    const prepared = db.prepare(statement);
    assert.equal(prepared.readonly, true);
    prepared.all({ user_id: owner });
    assert.deepEqual(prepared.all({ user_id: 'missing-account' }), []);
    const otherRows = prepared.all({ user_id: foreign });
    assert.ok(!JSON.stringify(otherRows).includes(alpha) && !JSON.stringify(otherRows).includes(beta));
  }
  assert.ok(statements.length >= 25);
});

test('a later foreground admission preserves both eligible completions and merges their review', async () => {
  const userId = 'afc-learning-fence';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, 'afc-fence@example.test', 'Fixture', Date.now());
  const botId = createBot(userId, { name: 'Fence fixture' }).id;
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), botId);
  patchLearningSettings(userId, { expectedRevision: 0, settings: { memoryTurnInterval: 1, skillIterationInterval: 1 } });
  const { appendRow } = await import('../server/src/store.js');
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  model.use(async (_body, index) => {
    if (index === 0) { entered(); await blocked; }
    return { output: [msg(index === 0 ? 'Old observation.' : 'New observation.')] };
  });
  appendRow(botId, 'message', { type: 'message', role: 'user', text: 'First observation.' });
  const oldJob = enqueue(botId, { type: 'user', text: 'First observation.' });
  await started;
  let newJob: string;
  try {
    appendRow(botId, 'message', { type: 'message', role: 'user', text: 'New observation supersedes it.' });
    newJob = enqueue(botId, { type: 'user', text: 'New observation supersedes it.' });
  } finally { release(); }
  await settleAgentJobs();
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', oldJob).state, 'completed');
  assert.equal(one('SELECT state FROM agent_jobs WHERE id=?', newJob!).state, 'completed');
  assert.deepEqual(all('SELECT job_id FROM knowledge_learning_turns WHERE user_id=?', userId).map(r => r.job_id).sort(), [oldJob, newJob!].sort());
  const reviews = all('SELECT status,parent_job_id FROM knowledge_learning_reviews WHERE user_id=?', userId);
  assert.deepEqual(reviews, [{ status: 'queued', parent_job_id: newJob! }]);
});
