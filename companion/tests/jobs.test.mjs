// Background jobs on a cloud VM (job.start / job.status / job.tail / job.cancel / job.list): real detached
// processes in a temp folder, without sudo (asAgent is the identity). Linux or macOS with bash and GNU date.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createJobRunner, jobState } from '../swarm-companion.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-jobs-'));
const runner = createJobRunner({ home, heartbeatSec: 1 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pids = [];
after(() => { for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch { /* done */ } } fs.rmSync(home, { recursive: true, force: true }); });
const linuxDate = process.platform === 'linux';

test('a job runs detached in the Bot folder, heartbeats, and records its exit code and output', { skip: !linuxDate }, async () => {
  const started = await runner.start({ botId: 'bot1', jobId: 'job1', command: 'pwd; echo out; echo err >&2; sleep 1.5; exit 4' });
  pids.push(started.pid);
  assert.equal(started.state, 'running');
  assert.ok(started.pid > 0);
  const dir = path.join(home, 'bots', 'bot1', 'jobs', 'job1');
  for (const f of ['command', 'pid', 'started_at', 'heartbeat']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  const first = Number(fs.readFileSync(path.join(dir, 'heartbeat'), 'utf8'));
  await sleep(1200);
  assert.ok(Number(fs.readFileSync(path.join(dir, 'heartbeat'), 'utf8')) > first, 'the heartbeat moves while it runs');
  let st;
  for (let i = 0; i < 40 && (st = await runner.status({ botId: 'bot1', jobId: 'job1' })).state === 'running'; i++) await sleep(100);
  assert.equal(st.state, 'failed');
  assert.equal(st.exitCode, 4);
  assert.ok(st.finishedAt >= st.startedAt);
  const tail = await runner.tail({ botId: 'bot1', jobId: 'job1', lines: 5 });
  assert.equal(tail.stdout, `${path.join(home, 'bots', 'bot1')}\nout\n`, 'runs in the Bot folder');
  assert.equal(tail.stderr, 'err\n');
  await assert.rejects(runner.start({ botId: 'bot1', jobId: 'job1', command: 'true' }), /already exists/);
});

test('cancel stops the whole process group; list and unknown jobs', { skip: !linuxDate }, async () => {
  const started = await runner.start({ botId: 'bot1', jobId: 'job2', command: 'sleep 60 & sleep 60; wait' });
  pids.push(started.pid);
  const cancelled = await runner.cancel({ botId: 'bot1', jobId: 'job2' });
  assert.equal(cancelled.state, 'cancelled');
  assert.throws(() => process.kill(-started.pid, 0), 'no process of the job is left');
  const { jobs } = await runner.list({ botId: 'bot1' });
  assert.deepEqual(jobs.map((j) => [j.jobId, j.state]).sort(), [['job1', 'failed'], ['job2', 'cancelled']]);
  assert.equal((await runner.status({ botId: 'bot1', jobId: 'nope' })).state, 'missing');
  await assert.rejects(runner.status({ botId: '../x', jobId: 'job1' }), /bad bot id/);
  await assert.rejects(runner.start({ botId: 'bot1', jobId: 'a/b', command: 'true' }), /bad job id/);
});

test('job state: a vanished process without an exit code is lost; a reboot loses running jobs', () => {
  assert.equal(jobState('pid=5\nheartbeat=100\nalive=0\nnow=200').state, 'lost');
  assert.equal(jobState('pid=5\nheartbeat=100\nalive=1\nnow=200').state, 'running');
  assert.equal(jobState('pid=5\nheartbeat=100\nalive=1\nnow=200').heartbeatAgeMs, 100);
  assert.equal(jobState('pid=5\nboot_id=a\nnow_boot=b\nalive=1').state, 'lost');
  assert.equal(jobState('pid=5\nexit_code=0\nalive=0').state, 'succeeded');
  assert.equal(jobState('pid=5\ncancel_requested=\nalive=0').state, 'cancelled');
  assert.equal(jobState('missing=1').state, 'missing');
});
