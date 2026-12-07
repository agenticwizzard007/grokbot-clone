// In-process checks for durable checkpoints (fix round 1 and the resume addendum). Real-process
// drain and restart journeys live in durable-runs.test.mts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-units-'));
Object.assign(process.env, { DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'durable-units', DEV_LOGIN: '1',
  SWARM_NO_SCHEDULER: '1', COMPOSIO_API_KEY: '', NODE_ENV: 'test' });
const { db } = await import('../server/src/db.js');
await import('../server/src/agent/tools.js');
const cp = await import('../server/src/agent/checkpoints.js');
const { finishJob, beginJob, beginTool, finishTool } = await import('../server/src/agent/jobs.js');
const { appendHistory, appendRow, getRow } = await import('../server/src/store.js');
await import('../server/src/computers/job-store.js');
await import('../server/src/agent/waits.js');

const t0 = Date.now();
let n = 0;
function bot() {
  const id = `u${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, t0);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`bot-${id}`, id, id, t0, t0);
  return { userId: id, botId: `bot-${id}` };
}
function job(b: { userId: string; botId: string }, trigger: unknown = { type: 'user', text: 'Do the long task.' }, state = 'running') {
  const id = `job_${b.botId}_${++n}`;
  db.prepare('INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES (?,?,?,?,?,?,?)').run(id, b.userId, b.botId, JSON.stringify(trigger), state, t0, t0);
  cp.checkpoint(id);
  return id;
}
function step(jobId: string, callId: string, tool: string, args: unknown, status: string, extra: { output?: string; finished?: boolean } = {}) {
  cp.checkpointToolStart(jobId, callId, tool, args);
  db.prepare('UPDATE job_checkpoint_steps SET status=?,finished_at=?,output=? WHERE job_id=? AND call_id=?')
    .run(status, extra.finished ? t0 : null, extra.output ?? null, jobId, callId);
}
const jobRow = (id: string) => db.prepare('SELECT * FROM agent_jobs WHERE id=?').get(id) as any;
const report = (b: { botId: string }, id: string) => (db.prepare("SELECT body FROM rows WHERE bot_id=? AND json_extract(body,'$.checkpoint.jobId')=?").all(b.botId, id) as any[]).map(r => JSON.parse(r.body));

test('Major 1: a checkpoint stores call IDs only and stays fast with a large chat of screenshots', () => {
  const b = bot(), id = job(b);
  const image = `data:image/png;base64,${'A'.repeat(300_000)}`;
  appendHistory(b.botId, Array.from({ length: 600 }, (_, i) => i % 30 === 0
    ? { role: 'user', content: [{ type: 'input_text', text: `shot ${i}` }, { type: 'input_image', image_url: image }] }
    : { role: 'assistant', content: `message ${i}` }));
  const before = (db.prepare('SELECT updated_at FROM job_checkpoints WHERE job_id=?').get(id) as any).updated_at;
  appendHistory(b.botId, [{ type: 'function_call', call_id: 'big-1', name: 'fetch_url', arguments: '{}' }]);
  cp.checkpointToolStart(id, 'big-1', 'fetch_url', { url: 'https://example.test' });
  assert.equal((db.prepare('SELECT updated_at FROM job_checkpoints WHERE job_id=?').get(id) as any).updated_at, before, 'no checkpoint refresh on start');
  const started = performance.now();
  cp.checkpointToolResult({ userId: b.userId, botId: b.botId, jobId: id } as any, 'big-1', 'fetch_url', { output: 'Page text', summary: 'Fetched the page' });
  const elapsed = performance.now() - started;
  const saved = db.prepare('SELECT messages FROM job_checkpoints WHERE job_id=?').get(id) as any;
  assert.deepEqual(JSON.parse(saved.messages), ['big-1']);
  assert.ok(saved.messages.length < 100);
  assert.ok(elapsed < 100, `result commit took ${elapsed.toFixed(1)} ms with a 6 MB chat`);
  assert.equal(cp.historyHasOutput(b.botId, 'big-1'), true);
});

test('Major 2 and addendum 1: a returned error is failed, a call with no result is uncertain; legacy rows settle', () => {
  const b = bot(), id = job(b);
  const ctx = { userId: b.userId, botId: b.botId, jobId: id } as any;
  for (const call of ['app-404', 'thrown']) { beginTool(b.botId, call, 'SWARM_APPS_EXECUTE', 'h', id); cp.checkpointToolStart(id, call, 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL', call }); }
  finishTool(b.botId, 'app-404', 'failed');
  cp.checkpointToolResult(ctx, 'app-404', 'SWARM_APPS_EXECUTE', { output: 'HTTP 404: not found', isError: true }, { outcome: 'failed' });
  finishTool(b.botId, 'thrown', 'uncertain');
  cp.checkpointToolResult(ctx, 'thrown', 'SWARM_APPS_EXECUTE', { output: 'Tool error: socket hang up', isError: true }, { outcome: 'uncertain' });
  const status = (call: string) => (db.prepare('SELECT status,output FROM job_checkpoint_steps WHERE call_id=?').get(call) as any);
  assert.equal(status('app-404').status, 'failed'); assert.equal(status('thrown').status, 'uncertain'); assert.equal(status('thrown').output, null);
  assert.equal((db.prepare("SELECT state FROM tool_dispatches WHERE call_id='app-404'").get() as any).state, 'failed');

  // Production shape: a shell that returned exit 127 was stored as uncertain with its output.
  const legacyBot = bot(), legacy = job(legacyBot);
  step(legacy, 'legacy-shell', 'shell', { command: 'make' }, 'uncertain', { finished: true, output: JSON.stringify('make: not found') });
  step(legacy, 'legacy-send', 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL' }, 'uncertain', { finished: true, output: JSON.stringify('HTTP 404') });
  cp.recoverCheckpointJob(legacy);
  assert.equal(status('legacy-shell').status, 'failed'); assert.equal(status('legacy-send').status, 'failed');
  assert.equal(jobRow(legacy).state, 'queued'); assert.equal(jobRow(legacy).resume_mode, 'automatic');
});

test('addendum 2: reads, lookups and the Bot\'s own computer never block automatic resume; an external send does', () => {
  for (const [tool, args] of [['tool_describe', { tool_name: 'shell' }], ['shell', { command: 'make' }], ['computer_job_start', {}], ['computer_type', { text: 'x' }], ['browser_navigate', { url: 'https://x.test' }], ['computer_job_poll', { job_id: 'j' }]] as const) {
    const b = bot(), id = job(b);
    step(id, `${tool}-1`, tool, args, 'dispatching');
    cp.recoverCheckpointJob(id);
    assert.equal(jobRow(id).state, 'queued', tool);
    assert.equal(report(b, id).length, 0, tool);
  }
  const b = bot(), id = job(b);
  step(id, 'send-1', 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL' }, 'dispatching');
  cp.recoverCheckpointJob(id);
  assert.equal(jobRow(id).state, 'uncertain');
  assert.match(report(b, id)[0].text, /Unknown\n1\. SWARM_APPS_EXECUTE/);
  // Minor 4: navigation is not a safe redo, reads and waits are.
  assert.equal(cp.safeCheckpointTool('browser_navigate', { url: 'https://x.test' }), false);
  for (const tool of ['tool_describe', 'tool_search', 'computer_job_poll', 'computer_job_tail', 'browser_snapshot', 'wait_for_browser_access']) assert.equal(cp.safeCheckpointTool(tool), true, tool);
});

test('addendum 5: the card is one line per step, numbered by real step, with a stated plan as Remaining', () => {
  const b = bot(), id = job(b, { type: 'user', text: `Build the project. ${'Long details. '.repeat(200)}` });
  const ctx = { userId: b.userId, botId: b.botId, jobId: id } as any;
  cp.checkpointToolStart(id, 'd-1', 'tool_describe', { tool_name: 'shell' });
  cp.checkpointToolResult(ctx, 'd-1', 'tool_describe', { output: JSON.stringify({ name: 'shell', schema_hash: 'abc123', parameters: { type: 'object' } }) });
  cp.checkpointToolStart(id, 's-1', 'shell', { command: 'make' });
  cp.checkpointToolResult(ctx, 's-1', 'shell', { output: 'make: not found\nexit code 127\nmore', isError: true }, { outcome: 'failed' });
  cp.checkpointToolStart(id, 'x-1', 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL' });
  appendRow(b.botId, 'message', { type: 'message', role: 'assistant', text: 'Plan: build, then I will send the report.', jobId: id } as any);
  cp.postCheckpointReport(id, 'Please check the unknown external action before continuing.');
  const [body] = report(b, id);
  assert.deepEqual(body.checkpoint.completed.map((s: any) => [s.step, s.resultSummary]), [[1, 'Looked up the shell tool']]);
  assert.deepEqual(body.checkpoint.failed.map((s: any) => [s.step, s.resultSummary]), [[2, 'make: not found']]);
  assert.deepEqual(body.checkpoint.unknown.map((s: any) => s.step), [3]);
  assert.doesNotMatch(body.text, /schema_hash|"parameters"/);
  assert.match(body.text, /Completed\n1\. tool_describe: Looked up the shell tool/);
  assert.match(body.text, /Failed\n2\. shell: make: not found/);
  assert.match(body.text, /Unknown\n3\. SWARM_APPS_EXECUTE/);
  assert.equal(body.checkpoint.remaining, 'Plan: build, then I will send the report.');
});

test('Minor 2 and 3: resumable reflects the real state; earlier conversations and internal runs are handled', () => {
  const b = bot(), id = job(b);
  step(id, 'send-2', 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL' }, 'dispatching');
  cp.recoverCheckpointJob(id);
  assert.equal(report(b, id)[0].checkpoint.resumable, true);
  assert.equal(report(b, id)[0].audience, 'user');
  // A steer safe point is not an approval; a real approval is.
  db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run(b.botId, JSON.stringify({ jobId: id, steerCheckpoint: true, approvalId: '', calls: [], outputs: [] }));
  cp.postCheckpointReport(id, 'Review.');
  assert.equal(report(b, id)[0].checkpoint.resumable, true);
  db.prepare('UPDATE pending_turns SET state=? WHERE bot_id=?').run(JSON.stringify({ jobId: id, approvalId: 'apr_x', calls: [], outputs: [] }), b.botId);
  cp.postCheckpointReport(id, 'Review.');
  assert.equal(report(b, id)[0].checkpoint.resumable, false);
  assert.throws(() => cp.resumeCheckpoint(b.userId, b.botId, id), /Resolve the existing approval card/);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(b.botId);
  // Resume retires the button; the finished run collapses the card into an info note.
  cp.resumeCheckpoint(b.userId, b.botId, id);
  assert.equal(report(b, id)[0].checkpoint.resumable, false);
  db.prepare("UPDATE agent_jobs SET state='running' WHERE id=?").run(id);
  const seq = (db.prepare('SELECT report_seq FROM job_checkpoints WHERE job_id=?').get(id) as any).report_seq;
  finishJob(id, true);
  const collapsed = getRow(b.botId, seq)!.body as any;
  assert.equal(collapsed.text, 'Resumed after an app update and restart'); assert.equal(collapsed.tone, 'info'); assert.equal(collapsed.checkpoint, undefined);

  // The conversation was cleared while the run was paused: no automatic resume, no Resume button.
  const c = bot(), cleared = job(c);
  db.prepare('UPDATE bots SET generation=generation+1 WHERE id=?').run(c.botId);
  cp.recoverCheckpointJob(cleared);
  assert.equal(jobRow(cleared).state, 'uncertain');
  assert.match(report(c, cleared)[0].text, /before the conversation was cleared/);
  assert.equal(report(c, cleared)[0].checkpoint.resumable, false);

  // Bot-to-bot and group runs keep their notices out of the person's chat.
  for (const trigger of [{ type: 'bot', fromBotId: 'other', text: 'x', depth: 1 }, { type: 'user', text: 'x', roomId: 'room-1' }, { type: 'system', text: 'x', audience: 'internal' }]) {
    const d = bot(), internal = job(d, trigger);
    cp.recoverCheckpointJob(internal);
    const notes = (db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='notice'").all(d.botId) as any[]).map(r => JSON.parse(r.body));
    assert.ok(notes.length && notes.every(note => note.audience === 'internal'), JSON.stringify(trigger));
  }
});

test('Major 4: only an identical write completed before the pause needs confirmation', () => {
  const b = bot(), id = job(b);
  step(id, 'w-1', 'browser_type', { text: 'Hello', target: 'e2' }, 'completed', { finished: true });
  step(id, 'nav-1', 'browser_navigate', { url: 'https://x.test' }, 'completed', { finished: true });
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_type', { text: 'Hello', target: 'e2' }), undefined, 'not resumed yet');
  cp.recoverCheckpointJob(id);
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_type', { target: 'e2', text: 'Hello' })?.step, 1, 'argument order does not matter');
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_type', { text: 'Other', target: 'e2' }), undefined);
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_navigate', { url: 'https://x.test' }), undefined, 'local effects are not writes');
  step(id, 'w-2', 'browser_type', { text: 'After', target: 'e3' }, 'completed', { finished: true });
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_type', { text: 'After', target: 'e3' }), undefined, 'writes after the resume point are not fenced');
  // An approval continuation of the resumed run is fenced too.
  const cont = job(b, { type: 'resume', parentJobId: id });
  assert.equal(cp.repeatedCheckpointWrite(cont, 'browser_type', { text: 'Hello', target: 'e2' })?.step, 1);
});

test('addendum 3: automatic resume folds computer_job_done follow-ups into the continuation', () => {
  const b = bot(), id = job(b);
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,name,command,status,created_at,updated_at) VALUES ('cj-1',?,?,?,'Build','make','running',?,?)").run(b.userId, b.botId, id, t0, t0);
  const fired = job(b, { type: 'wait', waitId: 'wt-2' }, 'queued');
  const wait = db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,origin_job_id,status,next_check_at,expires_at,created_at,fired_job_id) VALUES (?,?,?,'computer_job_done',?,?,?,?,?,?,?)`);
  wait.run('wt-1', b.userId, b.botId, JSON.stringify({ jobId: 'cj-1' }), id, 'waiting', t0, t0 + 3_600_000, t0, null);
  wait.run('wt-2', b.userId, b.botId, JSON.stringify({ jobId: 'cj-1' }), id, 'fired', t0, t0 + 3_600_000, t0, fired);
  step(id, 'start-1', 'computer_job_start', { name: 'Build' }, 'completed', { finished: true });
  cp.recoverCheckpointJob(id);
  assert.equal(jobRow(id).state, 'queued');
  assert.equal((db.prepare("SELECT status FROM bot_waits WHERE id='wt-1'").get() as any).status, 'cancelled');
  assert.equal(jobRow(fired).state, 'cancelled', 'the fired follow-up turn never answers a second time');
  assert.deepEqual(cp.checkpointComputerJobs(id).map(j => j.id), ['cj-1']);
  assert.match(cp.checkpointPrompt(id, undefined, ['Build (job_id cj-1): {"status":"succeeded"}']), /Background computer jobs from this run.*cj-1/s);
});

test('fix2 F1: Retry only until the resumed run starts, then one quiet line; F4: stale steps settle when the job finishes', () => {
  const b = bot(), id = job(b);
  const tool = (callId: string, status: string) => appendRow(b.botId, 'tool-call', { type: 'tool-call', callId, name: 'tool_call', label: 'Using selected tool', status, args: {}, jobId: id } as any);
  const planned = tool('planned-1', 'queued');
  cp.recoverCheckpointJob(id);
  const note = () => (db.prepare("SELECT body FROM rows WHERE bot_id=? AND json_extract(body,'$.resumed')=1").get(b.botId) as any) && JSON.parse((db.prepare("SELECT body FROM rows WHERE bot_id=? AND json_extract(body,'$.resumed')=1").get(b.botId) as any).body);
  assert.deepEqual(note().retry, { text: 'Do the long task.' }, 'a run that has not started yet keeps a way on');
  assert.equal(getRow(b.botId, planned.seq)!.body.status, 'interrupted', 'recovery settles a call that never ran');
  assert.equal(beginJob(id), true);
  assert.equal(note().retry, undefined); assert.equal(note().text, 'Resumed after an app update and restart'); assert.equal(note().tone, 'info');
  // The resumed generation leaves a wrapper row queued and a dispatched one running.
  const wrapper = tool('wrap-1', 'queued'), ran = tool('ran-1', 'running');
  beginTool(b.botId, 'ran-1', 'tool_call', 'h', id); finishTool(b.botId, 'ran-1', 'completed');
  finishJob(id, true);
  assert.equal(getRow(b.botId, wrapper.seq)!.body.status, 'interrupted');
  assert.equal((getRow(b.botId, wrapper.seq)!.body as any).summary, 'Not run');
  assert.equal(getRow(b.botId, ran.seq)!.body.status, 'done');
  // A job waiting on an approval keeps its planned batch.
  const c = bot(), waiting = job(c);
  const queued = appendRow(c.botId, 'tool-call', { type: 'tool-call', callId: 'after-approval', name: 'save_file', label: 'Saving', status: 'queued', args: {}, jobId: waiting } as any);
  db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run(c.botId, JSON.stringify({ jobId: waiting, approvalId: 'apr_1', calls: [], outputs: [] }));
  finishJob(waiting, true);
  assert.equal(getRow(c.botId, queued.seq)!.body.status, 'queued');
});

test('fix2 F5: the resume prompt lists tools already described, with their schema_hash', () => {
  const b = bot(), id = job(b);
  const ctx = { userId: b.userId, botId: b.botId, jobId: id } as any;
  cp.checkpointToolStart(id, 'd-1', 'tool_describe', { tool_name: 'GMAIL_FETCH_EMAILS' });
  cp.checkpointToolResult(ctx, 'd-1', 'tool_describe', { output: JSON.stringify({ name: 'GMAIL_FETCH_EMAILS', schema_hash: 'hash_abc123', parameters: {} }) });
  cp.checkpointToolStart(id, 'd-2', 'tool_describe', { tool_name: 'shell' });
  cp.checkpointToolResult(ctx, 'd-2', 'tool_describe', { output: [{ type: 'input_text', text: '{"schema_hash":"hash_shell99"}' }] });
  const prompt = cp.checkpointPrompt(id);
  assert.match(prompt, /Tools already described in this run[^.]*GMAIL_FETCH_EMAILS \(schema_hash hash_abc123\), shell \(schema_hash hash_shell99\)\. Do not describe them again\./);
});

test('fix3 Major 2: boot recovery works before agent/waits.ts has created bot_waits', () => {
  const b = bot(), id = job(b);
  db.exec('ALTER TABLE bot_waits RENAME TO bot_waits_absent');
  try {
    assert.doesNotThrow(() => db.transaction(() => cp.recoverCheckpointJob(id))());
    assert.equal(jobRow(id).state, 'queued');
    assert.deepEqual(cp.checkpointComputerJobs(id), []);
  } finally { db.exec('ALTER TABLE bot_waits_absent RENAME TO bot_waits'); }
});

test('fix3 Minor 3: a repeated click is fenced only on the same page; an unknown page stays fail-safe', () => {
  const b = bot(), id = job(b);
  const observe = (callId: string, url: string) => {
    step(id, callId, 'browser_snapshot', {}, 'completed', { finished: true });
    db.prepare('UPDATE job_checkpoint_steps SET evidence=? WHERE job_id=? AND call_id=?').run(JSON.stringify({ url }), id, callId);
  };
  observe('s-1', 'https://shop.test/list?page=1');
  step(id, 'c-1', 'browser_click', { target: 'e7' }, 'completed', { finished: true });
  cp.recoverCheckpointJob(id);
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_click', { target: 'e7' })?.step, 2, 'no page seen since the resume: ask');
  observe('s-2', 'https://shop.test/list?page=1');
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_click', { target: 'e7' })?.step, 2, 'same page, same target: ask');
  observe('s-3', 'https://shop.test/list?page=2');
  assert.equal(cp.repeatedCheckpointWrite(id, 'browser_click', { target: 'e7' }), undefined, 'Next on a new page is new work');
  assert.match(cp.repeatCheckpointTitle('Nia', 'click in the browser', 'browser_click', 2), /^Allow Nia to click in the browser again\? Step 2 did this same action at the same place before the app update\./);
  assert.equal(cp.repeatCheckpointTitle('Nia', 'send an email', 'GMAIL_SEND_EMAIL', 1), 'Allow Nia to send an email again? This already completed as step 1 before the app update.');
});

test('fix3 Minor 2: Retry on a resumed note is refused while its run is queued or running, with recovery flags off', async () => {
  const { api } = await import('../server/src/routes.js');
  const { createBot } = await import('../server/src/bots.js');
  const { Hono } = await import('hono');
  const app = new Hono().route('/api', api);
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'retry-fence@example.test', name: 'Fixture' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('retry-fence@example.test') as any).id as string;
  const botId = createBot(userId, { name: 'Retry fence' }).id;
  const id = job({ userId, botId });
  db.transaction(() => cp.recoverCheckpointJob(id))();
  const note = (db.prepare("SELECT seq,body FROM rows WHERE bot_id=? AND json_extract(body,'$.resumed')=1").get(botId) as any);
  assert.ok(JSON.parse(note.body).retry, 'the offer exists until the run starts');
  const retry = () => app.request(`/api/bots/${botId}/rows/${note.seq}/retry`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  for (const state of ['queued', 'running']) {
    db.prepare('UPDATE agent_jobs SET state=? WHERE id=?').run(state, id);
    const res = await retry();
    assert.equal(res.status, 409);
    assert.match((await res.json() as any).error, /resumed after the app update and is still running/);
  }
  assert.equal((db.prepare("SELECT count(*) n FROM agent_jobs WHERE bot_id=?").get(botId) as any).n, 1, 'no second copy started');
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(id);
  assert.doesNotMatch(JSON.stringify(await (await retry()).json()), /still running/, 'a resumed run that ended without finishing can be retried');
});
