// Exercise the legacy recovery contract with the durable-runs rollback switch.
process.env.SWARM_DURABLE_RUNS = '0';
// Local fault injection with every product flag on. No external service or user data is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { spawnSync } from 'node:child_process';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-durability-'));
const model = await startFakeModel();
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'local-chat-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0' });
const flagSource = fs.readFileSync(new URL('../server/src/lib/flags.ts', import.meta.url), 'utf8').split('export const FLAGS = {')[1].split('} as const')[0];
for (const [, name] of flagSource.matchAll(/^\s*(\w+): '(?:off|on|log)'/gm)) process.env[`SWARM_FLAG_${name.toUpperCase()}`] = 'on';
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init: any) => {
  const url = new URL(String(input?.url ?? input));
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), `Unexpected external request to ${url.hostname}`);
  return realFetch(input, init);
}) as typeof fetch;

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow, appendHistory, loadHistory, listRows } = await import('../server/src/store.js');
const { initDurableJobs, settleAgentJobs, enqueue } = await import('../server/src/agent/loop.js');
const jobs = await import('../server/src/agent/jobs.js');
const { FLAGS, flagMode, setOverride } = await import('../server/src/lib/flags.js');
const { createUpload, claimUploads } = await import('../server/src/uploads/store.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { updateRow } = await import('../server/src/store.js');
const { insertSteer, applySteers } = await import('../server/src/agent/steer.js');
const { memoryConfig, maybeCompact, latestAsk } = await import('../server/src/agent/memory.js');
const { chatRetryState } = await import('../server/src/agent/chat-retry.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { nativeToolHandler } = await import('../server/src/cli/native-tools.js');
const { runVoiceControl } = await import('../server/src/voice-controls.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'wizzardagentic@gmail.com', name: 'Local chat regression' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
assert.ok(Object.keys(FLAGS).every(name => flagMode(name as keyof typeof FLAGS, user.id) === 'on'));
after(async () => { await settleAgentJobs(); await model.close(); db.close(); globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); });
function bot() {
  const b = createBot(user.id, { name: 'Chat regression' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
const post = (url: string, body = {}) => app.request(`/api${url}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

for (const legacy of [false, true]) test(`chat-1: schema-only initialization supplies dispatch job ownership, legacy=${legacy}`, () => {
  const script = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async () => { throw new Error('External requests are forbidden'); };
    const { db } = await import('./server/src/db.js');
    if (${legacy}) {
      db.exec(\`CREATE TABLE tool_dispatches (bot_id TEXT NOT NULL, call_id TEXT NOT NULL,
        tool TEXT NOT NULL, arguments_hash TEXT NOT NULL, state TEXT NOT NULL,
        created_at INTEGER NOT NULL, finished_at INTEGER, PRIMARY KEY(bot_id,call_id))\`);
      db.prepare('INSERT INTO tool_dispatches VALUES (?,?,?,?,?,?,?)').run('fixture', 'prior-call', 'save_file', 'fixture', 'uncertain', 1, 2);
    }
    // Do not import jobs.ts: schema initialization must include this migration on its own.
    await import('./server/src/agent/job-schema.js');
    const column = db.prepare('PRAGMA table_info(tool_dispatches)').all().find(c => c.name === 'job_id');
    assert.ok(column, 'tool_dispatches.job_id must exist before runtime imports');
    assert.equal(column.type, 'TEXT');
    if (${legacy}) assert.deepEqual(db.prepare('SELECT call_id,state,job_id FROM tool_dispatches').get(),
      { call_id: 'prior-call', state: 'uncertain', job_id: null });
    db.close();
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
    env: { ...process.env, DB_PATH: path.join(root, `schema-${legacy}.db`) }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(child.status, 0, child.stderr);
});

for (const inHistory of [false, true]) test(`chat-2: restart answers A then queued B once, original history present=${inHistory}`, async () => {
  const id = bot(), a = 'Question A: describe oranges.', b = 'Question B: describe violets.';
  appendRow(id, 'message', { type: 'message', role: 'user', text: a });
  if (inHistory) appendHistory(id, [{ role: 'user', content: a }, msg('An incomplete answer'),
    { role: 'user', content: '[Swarm: finish the current request before ending.]' }]);
  const original = jobs.acceptJob(id, { type: 'user', text: a }); jobs.beginJob(original.id);
  appendRow(id, 'message', { type: 'message', role: 'user', text: b });
  const queued = jobs.acceptJob(id, { type: 'user', text: b });
  const recovered = jobs.recoverJobs().filter(j => j.bot_id === id);
  assert.equal(JSON.parse(recovered[0].trigger).restartOfJobId, original.id);
  assert.equal(recovered[1].id, queued.id);
  assert.deepEqual(jobs.recoverJobs().filter(j => j.bot_id === id).map(j => j.id), recovered.map(j => j.id));
  const asked: string[] = [];
  model.use(body => {
    const latest = body.input.filter((it: any) => it.role === 'user' && !String(it.content).startsWith('[Swarm:')).at(-1)?.content;
    asked.push(latest);
    assert.equal(body.input.filter((it: any) => it.role === 'user' && it.content === a).length, 1);
    return { output: [msg(latest === a ? 'Orange answer.' : 'Violet answer.')] };
  });
  initDurableJobs(); await settleAgentJobs();
  assert.deepEqual(asked, [a, b]);
  assert.deepEqual(listRows(id, { limit: 500 }).map(r => r.body as any).filter(r => r.role === 'assistant').map(r => r.text), ['Orange answer.', 'Violet answer.']);
});

test('chat-2: a crash before history admission retains the original attachment and image', async () => {
  const id = bot(), text = 'Read the attached request.';
  const upload = createUpload({ userId: user.id, botId: id, filename: 'request.txt', data: Buffer.from('Attachment belongs to request A.') });
  claimUploads(user.id, id, [upload.id], () => appendRow(id, 'message', { type: 'message', role: 'user', text }).seq);
  const original = jobs.acceptJob(id, { type: 'user', text, attachments: [upload.id], images: ['data:image/png;base64,fixture'] });
  jobs.beginJob(original.id);
  model.use(() => ({ output: [msg('The attachment belongs to request A.')] }));
  initDurableJobs(); await settleAgentJobs();
  assert.equal(model.requests.length, 1);
  const input = model.requests[0].input;
  assert.ok(JSON.stringify(input).includes('Attachment belongs to request A.'));
  assert.ok(JSON.stringify(input).includes('data:image/png;base64,fixture'));
  assert.equal(input.filter((it: any) => it.role === 'user' && JSON.stringify(it.content).includes(text)).length, 1);
});

test('chat-2: a crash after planning tools keeps the resumed provider input paired', async () => {
  const id = bot(), text = 'Continue request A after planning.';
  const original = jobs.acceptJob(id, { type: 'user', text }); jobs.beginJob(original.id);
  appendHistory(id, [{ role: 'user', content: text }, call('save_file', { filename: 'planned.txt', content: 'fixture' }, 'never_dispatched')]);
  model.use(body => {
    assert.equal(body.input.filter((it: any) => it.call_id === 'never_dispatched' && it.type === 'function_call_output').length, 1);
    assert.equal(body.input.filter((it: any) => it.role === 'user' && it.content === text).length, 1);
    return { output: [msg('The original request is available.')] };
  });
  initDurableJobs(); await settleAgentJobs();
  assert.equal(model.requests.length, 1);
});

test('chat-1: real Retry rejects an uncertain durable effect, including an old notice with Retry', async () => {
  const id = bot(), effect = path.join(root, 'effects.txt');
  const save = toolMap.get('save_file')!, originalImpl = save.impl;
  save.impl = async () => { fs.appendFileSync(effect, 'effect\n'); throw new Error('connection lost after effect'); };
  try {
    model.use((_body, i) => i === 0 ? { output: [call('save_file', { filename: 'report.txt', content: 'local' }, 'write_once')] }
      : { status: 503, error: { message: 'upstream overloaded' } });
    const jobId = enqueue(id, { type: 'user', text: 'Save exactly once.' });
    await settleAgentJobs();
    const notice = listRows(id, { limit: 500 }).find(r => r.body.type === 'notice' && r.body.terminal)!;
    assert.equal(notice.body.type, 'notice');
    if (notice.body.type !== 'notice') assert.fail();
    assert.equal(notice.body.retry, undefined);
    assert.equal(notice.body.recovery?.jobId, jobId);
    assert.equal(notice.body.recovery?.activity[0].status, 'uncertain');
    assert.doesNotMatch(notice.body.text, /Nothing was changed/);
    model.use(() => ({ output: [call('save_file', { filename: 'report.txt', content: 'local' }, 'new_provider_id')] }));
    assert.equal((await post(`/bots/${id}/rows/${notice.seq}/retry`)).status, 409);
    // An old browser/server notice is not authority to repeat a dispatch with a fresh call ID.
    updateRow(id, notice.seq, { ...notice.body, retry: { text: 'Save exactly once.' } });
    const rejected = await post(`/bots/${id}/rows/${notice.seq}/retry`);
    assert.equal(rejected.status, 409);
    assert.match((await rejected.json() as any).error, /must be checked/);
    await settleAgentJobs();
    assert.equal(model.requests.length, 0);
    assert.equal(fs.readFileSync(effect, 'utf8'), 'effect\n');
    assert.deepEqual(db.prepare('SELECT call_id,state,job_id FROM tool_dispatches WHERE bot_id=?').all(id), [{ call_id: 'write_once', state: 'uncertain', job_id: jobId }]);
  } finally { save.impl = originalImpl; }
});

test('chat-1: an old restart Retry rechecks the continuation ledger and cannot race queued work', async () => {
  const id = bot(), text = 'Keep this request bound to its original job.';
  const original = jobs.acceptJob(id, { type: 'user', text }); jobs.beginJob(original.id);
  const [continuation] = jobs.recoverJobs().filter(j => j.bot_id === id);
  const notice = listRows(id, { limit: 500 }).find(r => r.body.type === 'notice' && r.body.retry)!;
  assert.equal((await post(`/bots/${id}/rows/${notice.seq}/retry`)).status, 409);
  jobs.beginJob(continuation.id);
  jobs.beginTool(id, 'child_effect', 'save_file', 'fixture', continuation.id);
  jobs.finishTool(id, 'child_effect', true); jobs.finishJob(continuation.id, false);
  assert.equal((await post(`/bots/${id}/rows/${notice.seq}/retry`)).status, 409);
});

test('chat-1: no-dispatch Retry remains idempotent and keeps the failed job identity', async () => {
  const id = bot(), text = 'Answer the original question.';
  const original = jobs.acceptJob(id, { type: 'user', text }); jobs.beginJob(original.id); jobs.finishJob(original.id, false);
  const notice = appendRow(id, 'notice', { type: 'notice', tone: 'error', text: 'Failed before tools.', jobId: original.id, retry: { text } });
  model.use(() => ({ output: [msg('The answer is four.')] }));
  const first = await (await post(`/bots/${id}/rows/${notice.seq}/retry`)).json() as any;
  const replay = await (await post(`/bots/${id}/rows/${notice.seq}/retry`)).json() as any;
  assert.equal(replay.replayed, true); assert.deepEqual(first.jobIds, replay.jobIds);
  await settleAgentJobs();
  assert.equal(model.requests.length, 1);
  const trigger = JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(first.jobIds[0]) as any).trigger);
  assert.equal(trigger.parentJobId, original.id);
});

for (const mode of ['off', 'log'] as const) test(`chat-1: ${mode} keeps main Retry admission and trigger shape`, async () => {
  setOverride(user.id, 'chat_restart_recovery', mode);
  try {
    const id = bot(), text = 'A fixture question.';
    const original = jobs.acceptJob(id, { type: 'user', text }); jobs.beginJob(original.id);
    jobs.beginTool(id, `legacy_${mode}`, 'fixture', 'fixture', original.id);
    jobs.finishTool(id, `legacy_${mode}`, false); jobs.finishJob(original.id, false);
    assert.equal(chatRetryState(user.id, id, original.id), undefined);
    const notice = appendRow(id, 'notice', { type: 'notice', tone: 'error', text: 'Fixture error.', jobId: original.id, retry: { text } });
    model.use(() => ({ output: [msg('A fixture answer.')] }));
    const response = await post(`/bots/${id}/rows/${notice.seq}/retry`);
    assert.equal(response.status, 200);
    const admitted = await response.json() as any;
    await settleAgentJobs();
    assert.deepEqual(JSON.parse((db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(admitted.jobIds[0]) as any).trigger), { type: 'user', text, retryOf: notice.seq });
  } finally { setOverride(user.id, 'chat_restart_recovery', null); }
});

test('chat-3: hard process exit in the second tool restores the consumed steer and first result exactly once', async () => {
  const id = bot();
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/chat-steer-crash.mts', id], { env: process.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.status, 73, child.stderr);
  const steer = db.prepare('SELECT id,status FROM turn_steers WHERE bot_id=?').get(id) as any;
  assert.equal(steer.status, 'applied');
  const pending = JSON.parse((db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(id) as any).state);
  assert.equal(pending.outputs[0].output, 'First result is durable.');
  assert.equal(pending.steerInputs[0].role, 'user');
  assert.match(pending.steerInputs[0].content, /Use the revised title after the crash/);
  assert.equal(jobs.recoverJobs().filter(j => j.bot_id === id).length, 0, 'uncertain actions are never resumed');
  const history = loadHistory(id);
  assert.equal(history.filter(it => it.role === 'user' && String(it.content).includes('revised title')).length, 1);
  assert.equal(history.filter(it => it.type === 'function_call_output' && it.call_id === 'crash_first').length, 1);
  assert.equal(history.find(it => it.call_id === 'crash_first' && it.type === 'function_call_output').output, 'First result is durable.');
  assert.match(history.find(it => it.call_id === 'crash_second' && it.type === 'function_call_output').output, /Do not repeat/);
  jobs.recoverJobs();
  assert.deepEqual(loadHistory(id), history);
  assert.equal(db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(id), undefined);
  model.use(() => ({ output: [msg('The revised title is available.')] }));
  enqueue(id, { type: 'user', text: 'Which title did I request?' }); await settleAgentJobs();
  assert.ok(JSON.stringify(model.requests[0].input).includes('Use the revised title after the crash.'));
  assert.equal((db.prepare('SELECT count(*) n FROM tool_dispatches WHERE bot_id=?').get(id) as any).n, 2);
});

test('chat-3: checkpoint failure rolls steer consumption back', () => {
  const id = bot(), job = jobs.acceptJob(id, { type: 'user', text: 'Keep my correction.' });
  jobs.beginJob(job.id);
  const steerId = insertSteer(user.id, id, job.id, 'This correction must survive.');
  assert.throws(() => applySteers({ userId: user.id, botId: id, jobId: job.id, callId: 'rollback_result', step: () => undefined,
    checkpoint: () => { throw new Error('disk unavailable'); } }), /disk unavailable/);
  assert.equal((db.prepare('SELECT status FROM turn_steers WHERE id=?').get(steerId) as any).status, 'pending');
  jobs.finishJob(job.id, false);
  const converted = jobs.recoverJobs().filter(j => j.bot_id === id);
  assert.equal(converted.length, 1);
  assert.equal(JSON.parse(converted[0].trigger).text, 'This correction must survive.');
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(converted[0].id);
});

test('chat-3: a native callback checkpoints after a steer and reloads structured human input before more actions', async t => {
  const id = bot(), text = 'Use the revised native title.';
  const save = toolMap.get('save_file')!, originalImpl = save.impl;
  let writes = 0, generations = 0;
  save.impl = async (_args, ctx) => {
    writes++;
    insertSteer(user.id, id, ctx.jobId!, text);
    return { output: 'Native result.', summary: 'Native result' };
  };
  t.mock.method(llmClient(360_000).responses, 'create', async (body: any) => (async function* () {
    if (++generations === 1) {
      const handler = nativeToolHandler(user.id)!;
      const result = await handler({ id: 'native_first', name: 'save_file', arguments: { filename: 'native.txt', content: 'fixture' } });
      assert.equal(result.stop, true, 'the runner must reload the checkpoint before continuing');
      const stale = await handler({ id: 'native_stale', name: 'save_file', arguments: { filename: 'stale.txt', content: 'fixture' } });
      assert.equal(stale.stop, true);
      yield { type: 'response.completed', response: { output: [] } };
    } else {
      assert.equal(body.input.filter((it: any) => it.role === 'user' && String(it.content).includes(text)).length, 1);
      assert.equal(body.input.filter((it: any) => it.type === 'function_call_output' && it.output === 'Native result.').length, 1);
      yield { type: 'response.completed', response: { output: [msg('The revised native title is ready.')] } };
    }
  })());
  try {
    enqueue(id, { type: 'user', text: 'Prepare the native fixture.' }); await settleAgentJobs();
    assert.equal(generations, 2); assert.equal(writes, 1);
    assert.equal((db.prepare('SELECT count(*) n FROM tool_dispatches WHERE bot_id=?').get(id) as any).n, 1);
  } finally { save.impl = originalImpl; }
});

for (const stop of ['voice', 'text'] as const) test(`chat-3: ${stop} Stop preserves the steer and distinguishes dispatched writes from skipped calls`, async () => {
  const id = bot(), text = 'Keep this correction when stopped.';
  const effects = path.join(root, `${id}-stop-effects.txt`);
  const save = toolMap.get('save_file')!, originalImpl = save.impl;
  let started!: () => void, release!: () => void, calls = 0;
  const secondTool = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  save.impl = async (args, ctx) => {
    fs.appendFileSync(effects, `${args.filename}\n`);
    if (++calls === 1) insertSteer(user.id, id, ctx.jobId!, text);
    else { started(); await held; }
    return { output: 'Fixture result.', summary: 'Fixture result' };
  };
  model.use(() => ({ output: [call('save_file', { filename: 'one.txt', content: 'fixture' }, 'voice_first'),
    call('save_file', { filename: 'two.txt', content: 'fixture' }, 'voice_second'),
    call('save_file', { filename: 'three.txt', content: 'fixture' }, 'voice_third')] }));
  try {
    enqueue(id, { type: 'user', text: 'Prepare two fixture files.' });
    await secondTool;
    if (stop === 'voice') {
      const result = await runVoiceControl('control_agent', { bot_id: id, action: 'stop' }, { userId: user.id, botId: id, callId: 'local-voice-stop' });
      assert.equal(JSON.parse(result!.output).ok, true);
    } else assert.equal((await post(`/bots/${id}/interrupt`)).status, 200);
    release(); await settleAgentJobs();
    const history = loadHistory(id);
    assert.equal(history.filter(it => it.role === 'user' && String(it.content).includes(text)).length, 1);
    assert.equal(db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(id), undefined);
    assert.equal(fs.readFileSync(effects, 'utf8'), 'one.txt\ntwo.txt\n', 'the dispatched second write ran exactly once; the third never ran');
    for (const callId of ['voice_first', 'voice_second', 'voice_third']) assert.equal(history.filter(it => it.type === 'function_call_output' && it.call_id === callId).length, 1);
    const stopped = history.find(it => it.type === 'function_call_output' && it.call_id === 'voice_second').output;
    assert.doesNotMatch(stopped, /Skipped/);
    assert.match(stopped, /dispatched.*uncertain.*Do not repeat/i);
    assert.match(history.find(it => it.type === 'function_call_output' && it.call_id === 'voice_third').output, /^Skipped:/);
    const dispatches = db.prepare('SELECT call_id,state,finished_at FROM tool_dispatches WHERE bot_id=? ORDER BY call_id').all(id) as any[];
    assert.deepEqual(dispatches.map(({ call_id, state }) => ({ call_id, state })), [
      { call_id: 'voice_first', state: 'completed' }, { call_id: 'voice_second', state: 'uncertain' },
    ]);
    assert.ok(dispatches.every(d => d.finished_at !== null));
    const rows = listRows(id, { limit: 500 }).map(r => r.body as any).filter(r => r.type === 'tool-call');
    assert.equal(rows.find(r => r.callId === 'voice_second').status, 'uncertain');
    assert.equal(rows.find(r => r.callId === 'voice_third').status, 'denied');
    model.use(() => ({ output: [msg('The correction is still available.')] }));
    enqueue(id, { type: 'user', text: 'Which correction did I give?' }); await settleAgentJobs();
    assert.ok(JSON.stringify(model.requests[0].input).includes(text));
    assert.equal(fs.readFileSync(effects, 'utf8'), 'one.txt\ntwo.txt\n');
  } finally { release(); save.impl = originalImpl; }
});

for (const method of ['summary', 'auto'] as const) test(`chat-4: ${method} compaction keeps the applied steer as verbatim human input`, async () => {
  const id = bot(), oldAsk = 'Research both options.';
  const steerText = 'Critical new direction: compare only violet and omit orange. ' + 'Keep this requirement. '.repeat(210) + 'Preserve this final detail.';
  const save = toolMap.get('save_file')!, originalImpl = save.impl;
  save.impl = async (_args, ctx) => {
    const steerId = insertSteer(user.id, id, ctx.jobId!, steerText);
    appendRow(id, 'message', { type: 'message', role: 'user', text: steerText, steerId });
    return { output: 'x'.repeat(5000), summary: 'Read the options' };
  };
  try {
    model.use((_body, i) => i === 0 ? { output: [call('save_file', { filename: 'options.txt', content: 'fixture' }, 'compact_result')] }
      : { output: [msg('Violet is the selected option.')] });
    enqueue(id, { type: 'user', text: oldAsk }); await settleAgentJobs();
  } finally { save.impl = originalImpl; }
  const steer = loadHistory(id).find(it => it.role === 'user' && it.content.includes(steerText));
  assert.ok(steer);
  // Force a cut after the steer, while the same turn still has a long tool sequence.
  appendHistory(id, [{ role: 'user', content: '[Swarm: finish the current request before ending.]' }, call('read_file', { path: 'more' }, 'compact_tail'),
    { type: 'function_call_output', call_id: 'compact_tail', output: 'y'.repeat(5000) }, msg('Continuing the comparison.')]);
  const config = { ...memoryConfig };
  Object.assign(memoryConfig, { compactChars: 2000, compactMethod: method });
  model.use(() => ({ output: [msg('## Active task\nResearch both options.\n## Pending asks\n- None')] }));
  try {
    const before = loadHistory(id);
    assert.equal(latestAsk(before), steer.content);
    const compacted = await maybeCompact(id, before, { force: true });
    assert.ok(compacted.length < before.length);
    assert.ok(JSON.stringify(model.requests).includes('Preserve this final detail.'), 'the compactor sees the full steer');
    assert.equal(compacted.filter(it => it.role === 'user' && it.content === steer.content).length, 1);
    assert.deepEqual(loadHistory(id), compacted);
    assert.equal(latestAsk(compacted), steer.content);
    if (method === 'summary') assert.ok(compacted.some(it => typeof it.content === 'string' && it.content.includes(`## Active task\n${steer.content}`)));
  } finally { Object.assign(memoryConfig, config); }
});

for (const method of ['summary', 'auto'] as const) test(`chat-4: ${method} compaction preserves cumulative applied steers within its carry budget`, async () => {
  const id = bot(), corrections = ['Use a table.', 'Report prices in USD.', 'Write for the finance team.'];
  const save = toolMap.get('save_file')!, originalImpl = save.impl;
  save.impl = async (_args, ctx) => {
    for (const text of corrections) insertSteer(user.id, id, ctx.jobId!, text);
    return { output: 'x'.repeat(5000), summary: 'Read the options' };
  };
  try {
    model.use((_body, i) => i === 0 ? { output: [call('save_file', { filename: 'options.txt', content: 'fixture' }, 'cumulative_result')] }
      : { output: [msg('The comparison is ready.')] });
    enqueue(id, { type: 'user', text: 'Compare the options.' }); await settleAgentJobs();
  } finally { save.impl = originalImpl; }
  const steers = loadHistory(id).filter(it => it.role === 'user' && corrections.some(text => it.content.includes(text)));
  assert.equal(steers.length, 3);
  const config = { ...memoryConfig };
  Object.assign(memoryConfig, { compactChars: 2000, compactMethod: method });
  // Direct compaction may return retained user inputs alongside its compacted notes.
  model.use(body => ({ output: [msg('A deliberately lossy summary.'), ...(method === 'auto'
    ? body.input.filter((it: any) => it.role === 'user' && steers.some(steer => steer.content === it.content))
      .map((it: any) => ({ role: 'user', content: [{ type: 'input_text', text: it.content }] })) : [])] }));
  try {
    for (let round = 0; round < 2; round++) {
      appendHistory(id, [call('read_file', { path: 'more' }, `cumulative_tail_${round}`),
        { type: 'function_call_output', call_id: `cumulative_tail_${round}`, output: 'y'.repeat(5000) }, msg('Continuing.')]);
      const compacted = await maybeCompact(id, loadHistory(id), { force: true });
      const humanText = (it: any) => typeof it.content === 'string' ? it.content : (it.content ?? []).map((part: any) => part.text ?? '').join('');
      for (const steer of steers) assert.equal(compacted.filter(it => it.role === 'user' && humanText(it) === steer.content).length, 1);
      const retained = compacted.filter(it => steers.some(steer => steer.content === it.content));
      assert.deepEqual(retained, steers, 'cumulative instructions retain their original order');
    }
  } finally { Object.assign(memoryConfig, config); }
});
