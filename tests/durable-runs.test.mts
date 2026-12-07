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
    const resumedNote = f.rows().find(r => r.resumed && r.jobId === id);
    assert.equal(resumedNote.text, 'Resumed after an app update and restart', 'one quiet line once the resumed run started');
    assert.equal(resumedNote.retry, undefined, 'a finished run no longer offers Retry on its resume note');
    const replies = f.rows().filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text);
    assert.deepEqual(replies.slice(-2), ['All three steps completed.', 'Queued message completed.']);
    // Major 1: the checkpoint keeps this job's committed call IDs, never a copy of the conversation and its screenshots.
    const checkpoint = f.db.prepare('SELECT * FROM job_checkpoints WHERE job_id=?').get(id) as any;
    assert.deepEqual(JSON.parse(checkpoint.messages), ['step-1', 'step-2', 'final-nav']);
    assert.doesNotMatch(checkpoint.messages, /base64|input_image/);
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
      // Parity P30 (B6.5, routine_recovery on): the review also offers Run it again, for this same routine and run.
      assert.deepEqual(notices[0].rerun, { routineId: 'routine-write-fixture', runId: execution.id });
    }
    assert.equal((await f.request(`/bots/${f.bot.id}/checkpoints/${execution.job_id}/resume`, {})).status, 200);
    await f.until(() => f.calls().filter(call => call === 'model').length > modelCalls && currentRun().status === 'waiting', 'manual verification waits for confirmation');
    assert.equal(f.calls().filter(call => call === 'external-write').length, 1);
    assert.equal((f.db.prepare("SELECT count(*) n FROM routine_executions WHERE routine_id='routine-write-fixture'").get() as any).n, 1);
    assert.equal(currentRun().job_id, execution.job_id); assert.equal(currentRun().finished_at, null);
  } finally { await f.cleanup(); }
});

// ---------- Fix round 1 and the resume addendum ----------

test('long run: 22 steps with a failed shell, catalog lookups and a background job, SIGTERM, automatic resume completes once', async () => {
  const f = await fixture('20000');
  try {
    const id = await f.send('long-fixture');
    await f.until(() => f.calls().includes('inflight'), 'step 22 in flight');
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish step 22'); await f.until(f.exited, 'parked');
    assert.match(f.logs(), /parked .* at step 21/, '22 steps ran, one failed: 21 completed');
    await f.start();
    await f.until(() => f.job(id).state === 'completed', 'automatic resume completed');
    assert.equal(f.job(id).resume_count, 1);
    const steps = f.db.prepare('SELECT call_id,ordinal,tool,status,result_summary FROM job_checkpoint_steps WHERE job_id=? ORDER BY ordinal').all(id) as any[];
    assert.ok(steps.length >= 23, `>= 20 steps, got ${steps.length}`);
    const step = (call: string) => steps.find(s => s.call_id === call);
    // Addendum 1: a returned failure is known. It never becomes Unknown and never blocks resume.
    assert.equal(step('l-3').status, 'failed'); assert.match(step('l-3').result_summary, /make: not found/);
    assert.equal((f.db.prepare("SELECT state FROM tool_dispatches WHERE call_id='l-3'").get() as any).state, 'failed');
    // Addendum 5: catalog lookups are one line, no schema.
    assert.equal(step('l-1').result_summary, 'Looked up the shell tool');
    assert.equal(step('l-2').result_summary, 'Searched for tools: build tools');
    assert.ok(steps.every(s => !/schema_hash|\n/.test(s.result_summary ?? '')));
    assert.deepEqual(steps.map(s => s.ordinal), steps.map((_, n) => n + 1), 'ordinals are the real step numbers');
    // Every action ran exactly once, including the continuation's own step.
    const calls = f.calls();
    for (const name of ['shell:make build', 'job-start', 'click', 'long-final', ...Array.from({ length: 16 }, (_, n) => `long-${n + 6}`)]) assert.equal(calls.filter(c => c === name).length, 1, name);
    assert.equal(calls.filter(c => c === 'long-23').length, 0, 'the step planned after the pause was replanned, not replayed');
    assert.equal((f.db.prepare('SELECT count(*) n, count(DISTINCT call_id) d FROM tool_dispatches WHERE job_id=?').get(id) as any).n,
      (f.db.prepare('SELECT count(DISTINCT call_id) d FROM tool_dispatches WHERE job_id=?').get(id) as any).d);
    // Addendum 3: the background job was polled on resume and its result fed in. Its follow-up was folded in.
    assert.ok(calls.includes('job-poll:job_longBuild'));
    const inputs = fs.readFileSync(`${f.root}/model-inputs`, 'utf8');
    const fed = inputs.slice(inputs.indexOf('Background computer jobs from this run'), inputs.indexOf('Background computer jobs from this run') + 800);
    assert.ok(fed.includes('job_longBuild') && fed.includes('succeeded'), fed);
    assert.equal((f.db.prepare("SELECT status FROM bot_waits WHERE id='wait_longBuild'").get() as any).status, 'cancelled');
    assert.equal((f.db.prepare("SELECT count(*) n FROM agent_jobs WHERE bot_id=? AND json_extract(trigger,'$.type')='wait'").get(f.bot.id) as any).n, 0);
    // Addendum 4: one answer, no warning card, the resume note no longer offers Retry.
    const replies = f.rows().filter(r => r.type === 'message' && r.role === 'assistant' && /Long run finished/.test(r.text));
    assert.deepEqual(replies.map(r => r.text), ['Long run finished once.']);
    assert.equal(f.rows().filter(r => r.checkpoint).length, 0);
    const note = f.rows().filter(r => r.resumed && r.jobId === id);
    assert.equal(note.length, 1); assert.equal(note[0].retry, undefined); assert.equal(note[0].tone, 'info');
  } finally { await f.cleanup(); }
});

test('drain stops a waiting tool at once, marks it interrupted and resumes automatically', async () => {
  const f = await fixture('30000');
  try {
    const id = await f.send('wait-fixture');
    await f.until(() => f.calls().includes('access-wait'), 'access wait in flight');
    const started = Date.now();
    f.signal('SIGTERM'); await f.until(f.exited, 'drain exits');
    assert.ok(Date.now() - started < 5000, `the drain did not hold the deploy for the wait (${Date.now() - started} ms)`);
    assert.equal(f.exitCode(), 0);
    assert.ok(f.job(id).parked_at);
    assert.equal((f.db.prepare("SELECT status FROM job_checkpoint_steps WHERE job_id=? AND call_id='w-1'").get(id) as any).status, 'interrupted');
    await f.start(); await f.until(() => f.job(id).state === 'completed', 'resumed without the owner');
    assert.equal(f.rows().filter(r => r.checkpoint).length, 0);
    assert.ok(f.rows().some(r => r.text === 'Started the access wait again.'));
  } finally { await f.cleanup(); }
});

test('a resumed run asks before repeating a write that completed before the pause; Always allow is one time only', async () => {
  const f = await fixture('20000');
  try {
    const id = await f.send('repeat-fixture');
    await f.until(() => f.calls().includes('inflight'), 'click in flight');
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish'); await f.until(f.exited, 'parked');
    await f.start();
    await f.until(() => f.rows().some(r => r.card === 'approval' && r.repeatOf !== undefined), 'repeat confirmation card');
    const card = f.rows().find(r => r.card === 'approval' && r.repeatOf !== undefined);
    assert.equal(card.repeatOf, 1); assert.match(card.title, /again\? Step 1 did this same action at the same place before the app update\./);
    assert.equal(f.calls().filter(c => c === 'type').length, 1, 'the server refused the identical write without the owner');
    assert.equal((await f.request(`/approvals/${card.approvalId}`, { decision: 'always' })).status, 200);
    await f.until(() => f.rows().some(r => r.text === 'Repeat confirmed.'), 'owner-confirmed repeat');
    assert.equal(f.calls().filter(c => c === 'type').length, 2);
    assert.equal((f.db.prepare('SELECT count(*) n FROM policies').get() as any).n, 0, 'a repeat confirmation never becomes a standing grant');
    assert.equal(f.job(id).resume_count, 1);
  } finally { await f.cleanup(); }
});

test('a routine that fires during a drain is stored as a queued job and runs after the restart', async () => {
  // routine_occurrences on (the default): the proactive scan admits the slot during the drain, or the final scan
  // at exit does when no tick lands in time. Off (rollback): the croner timer fires during the drain.
  const modes = [
    { label: 'occurrences on, tick during the drain', flags: { FIXTURE_PROACTIVE_MS: '1000' }, duringDrain: true },
    { label: 'occurrences on, final scan at exit', flags: {}, duringDrain: false },
    { label: 'occurrences off, croner', flags: { SWARM_FLAG_ROUTINE_OCCURRENCES: 'off' }, duringDrain: true },
  ];
  for (const mode of modes) {
    const f = await fixture('30000', mode.flags);
    try {
      const at = new Date(Date.now() + 12_000);
      f.db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)')
        .run('routine-drain-fire', f.bot.id, 'Drain routine', 'queued-message', `${at.getUTCSeconds()} ${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, 'UTC', Date.now());
      await f.stop(); await f.start(); // arm the timer or the scan
      const id = await f.send('drain-fixture');
      await f.until(() => f.calls().includes('inflight'), `${mode.label}: drain held by an action`);
      f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), `${mode.label}: drain`);
      const fired = () => f.db.prepare("SELECT * FROM routine_executions WHERE routine_id='routine-drain-fire'").get() as any;
      assert.equal(fired(), undefined, `${mode.label}: fires after the drain began`);
      if (mode.duringDrain) {
        await f.until(fired, `${mode.label}: fire admitted during the drain`);
        assert.equal(f.job(fired().job_id).state, 'queued', mode.label);
      } else {
        while (Date.now() < at.getTime() + 1500) await new Promise(r => setTimeout(r, 200));
        assert.equal(f.exited(), false, `${mode.label}: still draining when the slot came due`);
      }
      fs.writeFileSync(`${f.root}/release`, 'finish'); await f.until(f.exited, `${mode.label}: exit`);
      const run = fired();
      assert.ok(run, `${mode.label}: the slot was stored before the process exited`);
      assert.equal(f.job(run.job_id).state, 'queued', mode.label);
      await f.start();
      await f.until(() => f.job(run.job_id).state === 'completed' && f.job(id).state === 'completed', `${mode.label}: routine ran after the restart`);
      assert.equal((f.db.prepare("SELECT count(*) n FROM routine_executions WHERE routine_id='routine-drain-fire'").get() as any).n, 1, `${mode.label}: exactly one run`);
    } finally { await f.cleanup(); }
  }
});

test('a second Ctrl+C in development exits at once', async () => {
  const f = await fixture('60000');
  try {
    await f.send('drain-fixture'); await f.until(() => f.calls().includes('inflight'), 'action in flight');
    f.signal('SIGINT'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    const started = Date.now(); f.signal('SIGINT'); await f.until(f.exited, 'second Ctrl+C');
    assert.ok(Date.now() - started < 2000); assert.equal(f.exitCode(), 130);
  } finally { await f.cleanup(); }
});
