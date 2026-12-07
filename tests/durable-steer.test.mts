import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fixture } from './fixtures/durable-runs-harness.mts';

for (const finalOnly of [false, true]) test(`pending steer stays on the parked job, including receipt replay and two restarts, finalOnly=${finalOnly}`, async () => {
  const f = await fixture('4000', { SWARM_FLAG_TURN_STEER: 'on', SWARM_FLAG_CHAT_RESTART_RECOVERY: 'on', SWARM_FLAG_STOP_GATES: 'on' });
  try {
    const id = await f.send(finalOnly ? 'steer-final-fixture' : 'drain-fixture');
    await f.until(() => f.calls().includes('inflight'), 'action started');
    const text = 'Also include the garden report in the final summary.';
    const body = { text, mode: 'steer', submissionId: 'activation-steer-restart-0001' };
    const submit = async () => {
      const response = await f.request(`/bots/${f.bot.id}/messages`, body);
      assert.equal(response.status, 200);
      return await response.json() as any;
    };
    const first = await submit(), duplicate = await submit();
    assert.ok(first.steerId); assert.equal(duplicate.steerId, first.steerId);
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish current step'); await f.until(f.exited, 'parked');
    assert.ok(f.job(id).parked_at);
    const modelsBefore = f.calls().filter(call => call === 'model').length;
    await f.start(); await f.until(() => f.job(id).state === 'completed', 'continued original request');
    const steer = f.db.prepare('SELECT * FROM turn_steers WHERE id=?').get(first.steerId) as any;
    assert.equal(steer.status, 'applied'); assert.equal(steer.job_id, id);
    const expected = `[The person added while you worked: ${text}]`;
    const history = () => (f.db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY idx').all(f.bot.id) as any[]).map(r => JSON.parse(r.item));
    assert.equal(history().filter(item => item.role === 'user' && item.content === expected).length, 1);
    const modelInputs = fs.readFileSync(`${f.root}/model-inputs`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(modelInputs[modelsBefore].filter((item: any) => item.role === 'user' && item.content === expected).length, 1,
      'the first resumed generation must see the steer, even when no further tool runs');
    const replay = await submit();
    assert.equal(replay.steerId, first.steerId); assert.equal(replay.status, 'applied');
    await f.stop(); await f.start();
    const replayAfterBoot = await submit();
    assert.equal(replayAfterBoot.steerId, first.steerId); assert.equal(replayAfterBoot.status, 'applied');
    assert.equal(history().filter(item => item.role === 'user' && item.content === expected).length, 1);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM turn_steers WHERE bot_id=?').get(f.bot.id) as any).n, 1);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM agent_jobs WHERE bot_id=?').get(f.bot.id) as any).n, 1);
    assert.deepEqual(f.calls().filter(call => ['step1', 'click', 'step3'].includes(call)), finalOnly ? ['step1', 'click'] : ['step1', 'click', 'step3']);
    if (finalOnly) assert.ok(f.rows().some(row => row.text === 'The final summary includes the garden report.'));
  } finally { await f.cleanup(); }
});

test('already applied steer checkpoint restores once without being mistaken for an approval', async () => {
  const f = await fixture('4000', { SWARM_FLAG_TURN_STEER: 'on', SWARM_FLAG_STOP_GATES: 'on' });
  try {
    fs.writeFileSync(`${f.root}/pause-first`, 'wait for steer');
    const id = await f.send('drain-fixture');
    await f.until(() => f.calls().includes('first-inflight'), 'first tool in flight');
    const text = 'Include the garden report after this step.';
    const response = await f.request(`/bots/${f.bot.id}/messages`, { text, mode: 'steer', submissionId: 'applied-before-drain' });
    assert.equal(response.status, 200); const { steerId } = await response.json() as any; assert.ok(steerId);
    fs.writeFileSync(`${f.root}/release-first`, 'finish first tool');
    await f.until(() => f.calls().includes('inflight'), 'second tool in flight');
    assert.equal((f.db.prepare('SELECT status FROM turn_steers WHERE id=?').get(steerId) as any).status, 'applied');
    const pending = JSON.parse((f.db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(f.bot.id) as any).state);
    assert.equal(pending.steerCheckpoint, true); assert.equal(pending.approvalId, '');
    f.signal('SIGTERM'); await f.until(() => f.logs().includes('[shutdown] drain start'), 'drain');
    fs.writeFileSync(`${f.root}/release`, 'finish second tool'); await f.until(f.exited, 'park');
    const before = f.calls().filter(call => call === 'model').length;
    await f.start(); await f.until(() => f.job(id).state === 'completed', 'same job resumed');
    const expected = `[The person added while you worked: ${text}]`;
    const inputs = fs.readFileSync(`${f.root}/model-inputs`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(inputs[before].filter((item: any) => item.role === 'user' && item.content === expected).length, 1);
    assert.equal(f.db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(f.bot.id), undefined);
    assert.equal((f.db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(f.bot.id) as any).n, 1);
    assert.deepEqual(f.calls().filter(call => ['step1', 'click', 'step3'].includes(call)), ['step1', 'click', 'step3']);
  } finally { await f.cleanup(); }
});
