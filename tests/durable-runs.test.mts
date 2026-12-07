import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fixture } from './fixtures/durable-runs-harness.mts';

test('SIGTERM finishes only the current browser step, parks, accepts queued messages, and resumes every step exactly once', async () => {
  const f = await fixture();
  try {
    const id = await f.send('drain-fixture');
    await f.until(() => f.calls().includes('inflight'), 'browser action in flight');
    f.signal('SIGTERM');
    await f.until(() => f.logs().includes('[shutdown] drain start'), 'admission fence');
    const queued = await f.send('queued-message');
    assert.equal(f.job(queued).state, 'queued');
    assert.equal((await f.request('/health')).status, 200);
    fs.writeFileSync(`${f.root}/release`, 'finish current step');
    await f.until(f.exited, 'clean exit');
    assert.ok(f.job(id).parked_at); assert.equal(f.job(id).state, 'running');
    assert.equal(f.calls().filter(x => x === 'step3').length, 0);
    assert.match(f.logs(), /parked .* at step 2/); assert.match(f.logs(), /\[shutdown\] drained in \d+ ms/);
    await f.start();
    await f.until(() => f.job(queued).state === 'completed', 'resumed run then queued message');
    assert.equal(f.job(id).state, 'completed');
    const evidence = JSON.parse((f.db.prepare("SELECT evidence FROM job_checkpoint_steps WHERE job_id=? AND tool='browser_navigate' ORDER BY ordinal LIMIT 1").get(id) as any).evidence);
    assert.equal(evidence.url, 'https://fixture.test/step1');
    assert.equal(evidence.title, 'Fixture step1');
    assert.ok(evidence.screenshot.artifactId);
    assert.deepEqual(f.calls().filter(x => ['step1', 'click', 'step3'].includes(x)), ['step1', 'click', 'step3']);
    assert.ok(f.rows().some(r => r.text === 'Paused for an app update, resumed automatically'));
    const replies = f.rows().filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text);
    assert.deepEqual(replies.slice(-2), ['All three steps completed.', 'Queued message completed.']);
    const checkpoint = f.db.prepare('SELECT * FROM job_checkpoints WHERE job_id=?').get(id) as any;
    assert.ok(JSON.parse(checkpoint.messages).some((i: any) => i.call_id === 'step-2' && i.type === 'function_call_output'));
  } finally { await f.cleanup(); }
});

test('SIGKILL mid browser write captures and verifies VM state before continuation, with no duplicate write', async () => {
  const f = await fixture();
  try {
    const id = await f.send('crash-fixture'); await f.until(() => f.calls().includes('inflight'), 'inflight');
    await f.stop(); await f.start();
    await f.until(() => f.job(id).state === 'completed', 'verified completion');
    assert.equal(f.calls().filter(x => x === 'click').length, 1);
    assert.equal(f.calls().filter(x => x === 'capture').length, 1);
    assert.ok(f.calls().indexOf('capture') < f.calls().indexOf('step3'));
    assert.equal((f.db.prepare("SELECT count(*) n FROM tool_dispatches WHERE job_id=? AND tool='resolve_checkpoint' AND state='completed'").get(id) as any).n, 1);
  } finally { await f.cleanup(); }
});

test('unverifiable write posts checkpoint sections, owner Resume verifies without replay, and anonymous Resume is denied', async () => {
  const f = await fixture();
  try {
    const id = await f.send('write-fixture'); await f.until(() => f.calls().includes('inflight'), 'write inflight');
    await f.stop(); await f.start();
    await f.until(() => f.rows().some(r => r.checkpoint?.jobId === id), 'checkpoint report');
    assert.equal(f.job(id).state, 'uncertain');
    const report = f.rows().find(r => r.checkpoint?.jobId === id);
    for (const section of ['Completed', 'Unknown', 'Remaining']) assert.ok(report.text.includes(section));
    assert.equal(report.checkpoint.resumable, true);
    assert.equal((await f.request(`/bots/${f.bot.id}/checkpoints/${id}/resume`, {}, false)).status, 401);
    assert.equal((await f.request(`/bots/${f.bot.id}/checkpoints/${id}/resume`, {})).status, 200);
    await f.until(() => f.rows().some(r => r.text?.includes('Please confirm whether the message was sent.')), 'manual verification');
    assert.equal(f.calls().filter(x => x === 'external-write').length, 1);
    assert.equal(f.job(id).state, 'uncertain');
  } finally { await f.cleanup(); }
});

test('automatic resumes are capped per original request, including interruptions before any tool', async () => {
  const f = await fixture();
  try {
    const id = await f.send('cap-fixture'); await f.until(() => f.calls().includes('generation'), 'model running');
    for (let n = 1; n <= 3; n++) {
      await f.stop(); await f.start();
      await f.until(() => f.calls().filter(x => x === 'generation').length === n + 1, 'resumed model');
      assert.equal(f.job(id).resume_count, n);
    }
    await f.stop(); await f.start();
    await f.until(() => f.rows().some(r => r.checkpoint?.jobId === id), 'resume cap report');
    assert.equal(f.job(id).state, 'uncertain'); assert.equal(f.job(id).resume_count, 3);
    assert.match(f.rows().find(r => r.checkpoint)?.text, /three restarts/);
  } finally { await f.cleanup(); }
});

test('hard drain deadline parks an unfinished tool as unknown for verification on boot', async () => {
  const f = await fixture('200');
  try {
    const id = await f.send('deadline-fixture'); await f.until(() => f.calls().includes('inflight'), 'inflight');
    f.signal('SIGTERM'); await f.until(f.exited, 'deadline exit');
    assert.ok(f.job(id).parked_at);
    await f.start(); await f.until(() => f.job(id).state === 'completed', 'deadline recovery');
    assert.equal(f.calls().filter(x => x === 'click').length, 1);
    assert.equal(f.calls().filter(x => x === 'capture').length, 1);
  } finally { await f.cleanup(); }
});

test('native CLI tool callback survives SIGTERM and the model stream stops at the committed boundary', async () => {
  const f = await fixture();
  try {
    const id = await f.send('native-fixture'); await f.until(() => f.calls().includes('inflight'), 'native callback inflight');
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish');
    await f.until(f.exited, 'native clean exit');
    assert.ok(f.job(id).parked_at);
    assert.equal(f.calls().filter(x => x === 'step3').length, 0);
    await f.start(); await f.until(() => f.job(id).state === 'completed', 'native continuation');
    assert.deepEqual(f.calls().filter(x => ['step1', 'click', 'step3'].includes(x)), ['step1', 'click', 'step3']);
  } finally { await f.cleanup(); }
});

test('routine retains its execution identity across a clean drain and completes after resume', async () => {
  const f = await fixture();
  try {
    f.db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,0,?)')
      .run('routine-fixture', f.bot.id, 'Fixture routine', 'routine-fixture', '0 9 * * *', 'UTC', Date.now());
    assert.equal((await f.request('/routines/routine-fixture/run', {})).status, 200);
    await f.until(() => f.calls().includes('inflight'), 'routine action inflight');
    const execution = f.db.prepare("SELECT * FROM routine_executions WHERE routine_id='routine-fixture'").get() as any;
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish'); await f.until(f.exited, 'exit');
    assert.ok(f.job(execution.job_id).parked_at);
    await f.start(); await f.until(() => f.job(execution.job_id).state === 'completed', 'routine completes');
    const runs = f.db.prepare("SELECT * FROM routine_executions WHERE routine_id='routine-fixture'").all() as any[];
    assert.equal(runs.length, 1); assert.equal(runs[0].id, execution.id); assert.equal(runs[0].status, 'completed');
    assert.equal(f.calls().filter(x => x === 'click').length, 1);
  } finally { await f.cleanup(); }
});

test('verification falls back to a screenshot and includes the image in the model context', async () => {
  const f = await fixture();
  try {
    const id = await f.send('screenshot-fixture'); await f.until(() => f.calls().includes('inflight'), 'inflight');
    await f.stop(); fs.writeFileSync(`${f.root}/capture-screen`, 'use screenshot'); await f.start();
    await f.until(() => f.job(id).state === 'completed', 'screenshot verification');
    assert.equal(f.calls().filter(x => x === 'screenshot-capture').length, 1);
    assert.ok(f.calls().includes('image-context'));
    assert.equal(f.calls().filter(x => x === 'click').length, 1);
  } finally { await f.cleanup(); }
});

test('routine automatic recovery resumes once, then retains its run at a checkpoint report', async () => {
  const f = await fixture('4000', { SWARM_FLAG_ROUTINE_RECOVERY: 'on' });
  try {
    f.db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,0,?)')
      .run('routine-cap-fixture', f.bot.id, 'Fixture routine', 'cap-fixture', '0 9 * * *', 'UTC', Date.now());
    assert.equal((await f.request('/routines/routine-cap-fixture/run', {})).status, 200);
    await f.until(() => f.calls().includes('generation'), 'routine model running');
    const execution = f.db.prepare("SELECT * FROM routine_executions WHERE routine_id='routine-cap-fixture'").get() as any;
    await f.stop(); await f.start();
    await f.until(() => f.calls().filter(call => call === 'generation').length === 2, 'one automatic continuation');
    assert.equal(f.job(execution.job_id).resume_count, 1);
    await f.stop(); await f.start();
    await f.until(() => f.rows().some(row => row.checkpoint?.jobId === execution.job_id), 'routine cap report');
    assert.equal(f.calls().filter(call => call === 'generation').length, 2);
    assert.equal(f.job(execution.job_id).state, 'uncertain');
    assert.match(f.rows().find(row => row.checkpoint?.jobId === execution.job_id).text, /after one restart/);
    const runs = f.db.prepare("SELECT id,job_id,status FROM routine_executions WHERE routine_id='routine-cap-fixture'").all() as any[];
    assert.equal(runs.length, 1); assert.equal(runs[0].id, execution.id); assert.equal(runs[0].job_id, execution.job_id);
    assert.equal(runs[0].status, 'waiting', 'checkpoint waits for the owner without claiming the routine is executing');
  } finally { await f.cleanup(); }
});

test('unknown routine write waits on the same run across boots and manual verification never replays it', async () => {
  const f = await fixture('4000', { SWARM_FLAG_ROUTINE_RECOVERY: 'on' });
  try {
    f.db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,0,?)')
      .run('routine-write-fixture', f.bot.id, 'Fixture routine', 'write-fixture', '0 9 * * *', 'UTC', Date.now());
    assert.equal((await f.request('/routines/routine-write-fixture/run', {})).status, 200);
    await f.until(() => f.calls().includes('external-write'), 'routine write dispatched');
    const execution = f.db.prepare("SELECT * FROM routine_executions WHERE routine_id='routine-write-fixture'").get() as any;
    const currentRun = () => f.db.prepare('SELECT * FROM routine_executions WHERE id=?').get(execution.id) as any;
    const modelCalls = f.calls().filter(call => call === 'model').length;
    for (let boot = 0; boot < 2; boot++) {
      await f.stop(); await f.start();
      await f.until(() => currentRun().status === 'waiting', 'checkpoint waiting for owner');
      assert.equal(currentRun().job_id, execution.job_id); assert.equal(currentRun().finished_at, null);
      assert.equal(f.job(execution.job_id).state, 'uncertain');
      assert.equal(f.calls().filter(call => call === 'model').length, modelCalls, 'no automatic continuation past the unknown write');
      const notices = f.rows().filter(row => row.checkpoint?.jobId === execution.job_id);
      assert.equal(notices.length, 1); assert.equal(notices[0].checkpoint.resumable, true);
      assert.equal(notices[0].rerun, undefined, 'review must not offer a fresh routine run');
    }
    assert.equal((await f.request(`/bots/${f.bot.id}/checkpoints/${execution.job_id}/resume`, {})).status, 200);
    await f.until(() => f.calls().filter(call => call === 'model').length > modelCalls && currentRun().status === 'waiting', 'manual verification waits for confirmation');
    assert.equal(f.calls().filter(call => call === 'external-write').length, 1);
    assert.equal((f.db.prepare("SELECT count(*) n FROM routine_executions WHERE routine_id='routine-write-fixture'").get() as any).n, 1);
    assert.equal(currentRun().job_id, execution.job_id); assert.equal(currentRun().finished_at, null);
  } finally { await f.cleanup(); }
});
