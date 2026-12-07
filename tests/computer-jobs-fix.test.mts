// Background job IDs remain intact for tool calls, but visible copy uses job names.
// A job that hits its time limit is reported as timed out, not as a failure.
// The VM is a stub screen: no companion or provider is involved.
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-computer-jobs-fix-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'computer-jobs-fix-test',
  SWARM_NO_SCHEDULER: '1', COMPOSIO_API_KEY: '',
});
const { db } = await import('../server/src/db.js');
const { computers } = await import('../server/src/computers/index.js');
const jobs = await import('../server/src/computers/jobs.js');
const { COMPUTER_JOB_TOOLS } = await import('../server/src/agent/computer-job-tools.js');
const { scrubToolResult } = await import('../server/src/vault/fill.js');
const { redactInternalIds } = await import('../server/src/lib/redact.js');
const { stripInternalIds, INTERNAL_ID_PATTERN } = await import('../web/src/lib/stripInternalIds.js');
const { redactText } = await import('../server/src/activity/redact.js');

const t0 = Date.now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.test', 'u1', t0);
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot-u1', 'u1', 'u1', t0, t0);
const ctx = { userId: 'u1', botId: 'bot-u1' };

/** A stub VM: records what it was asked to start and reports whatever `vm.status` says. */
const vm = {
  started: [] as { jobId: string; command: string }[],
  status: { state: 'running' } as Record<string, unknown>,
  stdout: '',
};
function stubScreen() {
  mock.method(computers, 'screen', async () => ({
    job: async (method: string, params: any) => {
      if (method === 'start') { vm.started.push({ jobId: params.jobId, command: params.command }); return { state: 'running', pid: 42, startedAt: Date.now(), heartbeatAt: Date.now() }; }
      if (method === 'status') return { pid: 42, heartbeatAt: Date.now(), ...vm.status };
      if (method === 'tail') return { stdout: vm.stdout, stderr: '' };
      if (method === 'cancel') return { state: 'cancelled' };
      throw new Error(`unexpected ${method}`);
    },
  }) as any);
}
afterEach(() => { mock.restoreAll(); vm.started = []; vm.status = { state: 'running' }; vm.stdout = ''; });

const tool = (name: string) => COMPUTER_JOB_TOOLS.find((t) => t.name === name)!;
const events = (ref: string) => (db.prepare("SELECT body FROM rows WHERE bot_id='bot-u1' AND kind='event'").all() as { body: string }[])
  .map((r) => JSON.parse(r.body)).filter((b) => b.ref === ref);
const start = (args: Record<string, unknown>) => tool('computer_job_start').impl(args, ctx as any);

// ---------- bug: the job id was shown as "job" ----------

test('root cause: the chat display hides internal job_ ids, so a reply quoting job_XXXX read "job"', () => {
  // What the person saw: the web display (stripInternalIds, R2F-002) replaces internal ids, and agent run ids share
  // the job_ prefix, so a background job id issued as job_ + 12 characters became the bare word "job".
  assert.equal(stripInternalIds('I started heartbeat-test. Its id is job_AbC123xyz-_9.'), 'I started heartbeat-test. Its id is job.');
  assert.equal(stripInternalIds('Background job started: heartbeat-test (job_AbC123xyz-_9)'), 'Background job started: heartbeat-test');
  // None of the secret redactors touch such an id, so the model itself received it intact.
  assert.equal(redactText('{"job_id":"job_AbC123xyz-_9"}'), '{"job_id":"job_AbC123xyz-_9"}');
  assert.equal(jobs.redactJobText('job_AbC123xyz-_9'), 'job_AbC123xyz-_9');
});

test('web-5: the model keeps job_id while summary, events and historical chat show the name', async () => {
  stubScreen();
  const res = await start({ command: 'while true; do date; sleep 5; done', name: 'heartbeat-test' });
  const [{ jobId }] = vm.started;
  assert.match(jobId, /^bgjob_[A-Za-z0-9]{12}$/);
  const output = String(res.output);
  assert.ok(output.startsWith(`Started background job "heartbeat-test" with job_id ${jobId}.`), output);
  const view = JSON.parse(output.slice(output.indexOf('{')));
  assert.equal(view.job_id, jobId);
  assert.equal(view.name, 'heartbeat-test');
  assert.equal(res.summary, 'Started heartbeat-test');
  // The central tool result scrub (vault values) and the secret redactors keep it.
  assert.equal(scrubToolResult(res, 'bot-u1').output, res.output);
  assert.ok(redactText(output).includes(jobId));
  const started = events(jobId).find((e) => /started/.test(e.text));
  assert.equal(started?.text, 'Background job started: heartbeat-test');
  assert.equal(started?.outcome, 'started');
  // Historical model prose is sanitized only for display; structured tool data keeps its ID.
  const reply = `Started heartbeat-test. Its id is ${jobId}.`;
  assert.equal(stripInternalIds(reply), 'Started heartbeat-test. Its id is background job.');
  assert.equal(redactInternalIds(reply), reply);
  assert.equal(stripInternalIds(started!.text), started!.text);
  assert.match(jobId, INTERNAL_ID_PATTERN);
});

test('job ids are letters and digits only: never a leading "-" or "_", never Markdown emphasis', () => {
  for (let i = 0; i < 2000; i++) {
    const id = jobs.newComputerJobId();
    assert.match(id, /^bgjob_[A-Za-z0-9]{12}$/);
    assert.equal(stripInternalIds(id), 'background job');
    assert.equal(redactInternalIds(id), id);
    assert.equal(redactText(id), id);
  }
});

test('internal ids and real secrets are still filtered next to a job id', () => {
  const id = jobs.newComputerJobId();
  assert.equal(stripInternalIds(`Job ${id} for request req_AbCdEf123456`), 'Job background job for request');
  assert.equal(stripInternalIds('Run job_AbCdEf123456 done'), 'Run job done');
  assert.equal(redactText(`${id} api_key=supersecretvalue123456`), `${id} api_key=[redacted]`);
  assert.equal(redactText(`${id} sk-abcdefghijklmnopqrstuvwx`), `${id} [redacted]`);
});

// ---------- time limits ----------

test('time limit: the command runs under timeout, the limit is stored and shown; the stored command is unchanged', async () => {
  stubScreen();
  const command = `python3 -m http.server 8000 --bind 127.0.0.1 # it's "quoted"`;
  const res = await start({ command, name: 'Serve bar chart locally (3 min)', time_limit_minutes: 3 });
  const [{ jobId, command: sent }] = vm.started;
  assert.match(sent, /timeout -k 10s 3m bash -c 'python3 -m http\.server 8000 --bind 127\.0\.0\.1 # it'\\''s "quoted"' &/);
  const row = db.prepare('SELECT command, time_limit_sec FROM computer_jobs WHERE id=?').get(jobId) as { command: string; time_limit_sec: number };
  assert.equal(row.command, command);
  assert.equal(row.time_limit_sec, 180);
  const view = JSON.parse(String(res.output).slice(String(res.output).indexOf('{')));
  assert.equal(view.time_limit_minutes, 3);
  assert.equal(view.command, command);
});

test('time limit: the wrapper runs the exact command in bash and exits 124 at the limit', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const script = jobs.withTimeLimit(`echo "it's ok"; echo $((1+2))`, 1);
  assert.equal(execFileSync('bash', ['-c', script], { encoding: 'utf8' }), "it's ok\n3\n");
  // The same wrapper with a 1 second limit (minutes are the smallest unit the tool accepts).
  const quick = jobs.withTimeLimit('sleep 5', 1).replace('timeout -k 10s 1m', 'timeout -k 10s 1s');
  assert.equal(spawnSync('bash', ['-c', quick]).status, 124);
});

test('time limit: a cancel (TERM to the job\'s process group) still stops a command under timeout', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  // A unique sleep, so the check sees the command's own process and nothing else.
  const sleeper = `sleep 299.${process.pid}${Date.now() % 1000}`;
  // Like the companion: the script is a file run by bash in its own process group, and cancel signals that group.
  const file = path.join(root, 'command');
  fs.writeFileSync(file, `${jobs.withTimeLimit(`${sleeper}; echo done`, 5)}\n`);
  const job = spawn('bash', [file], { detached: true, stdio: 'ignore' });
  job.unref();
  // Matches the sleep process only (the shells' command lines continue after it).
  const alive = () => { try { return execFileSync('pgrep', ['-f', `${sleeper.replace('.', '[.]')}$`], { encoding: 'utf8' }).trim().length > 0; } catch { return false; } };
  try {
    for (let i = 0; i < 50 && !alive(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(alive(), 'the command started');
    process.kill(-job.pid!, 'SIGTERM');
    for (let i = 0; i < 60 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(), false, 'GNU timeout runs in its own process group; the wrapper forwards the cancel to it');
  } finally {
    try { execFileSync('pkill', ['-KILL', '-f', `${sleeper.replace('.', '[.]')}$`]); } catch { /* already gone */ }
  }
});

test('time limit: invalid values are refused', async () => {
  stubScreen();
  for (const bad of [0, 1441, 2.5, 'ten']) await assert.rejects(start({ command: 'true', time_limit_minutes: bad }), /time_limit_minutes/);
  assert.equal(vm.started.length, 0);
});

test('exit 124 with a configured limit: timed_out to the model and "stopped at its time limit" in chat', async () => {
  stubScreen();
  await start({ command: 'python3 -m http.server', name: 'Serve bar chart locally', time_limit_minutes: 3 });
  const [{ jobId }] = vm.started;
  vm.status = { state: 'failed', exitCode: 124, finishedAt: Date.now() };
  const poll = await tool('computer_job_poll').impl({ job_id: jobId }, ctx as any);
  const view = JSON.parse(String(poll.output));
  assert.equal(view.status, 'timed_out');
  assert.equal(view.time_limit_minutes, 3);
  assert.equal(poll.summary, 'Serve bar chart locally: timed out (exit 124)');
  const end = events(jobId).find((e) => e.outcome && e.outcome !== 'started');
  assert.equal(end?.text, 'Background job stopped at its time limit: Serve bar chart locally (3 min)');
  assert.equal(end?.outcome, 'timed_out');
  assert.equal(jobs.botComputerJobs('u1', 'bot-u1').find((j) => j.job_id === jobId)?.status, 'timed_out');
  assert.equal((db.prepare('SELECT status FROM computer_jobs WHERE id=?').get(jobId) as { status: string }).status, 'failed', 'the stored status keeps its CHECK values');
});

test('a name that already ends with the limit is not repeated', async () => {
  stubScreen();
  await start({ command: 'sleep 999', name: 'Serve bar chart locally (3 min)', time_limit_minutes: 3 });
  const [{ jobId }] = vm.started;
  vm.status = { state: 'failed', exitCode: 137, startedAt: Date.now() - 191_000, finishedAt: Date.now() };
  await jobs.pollComputerJob(ctx, jobId, 0);
  assert.equal(events(jobId).find((e) => e.outcome === 'timed_out')?.text, 'Background job stopped at its time limit: Serve bar chart locally (3 min)');
});

test('exit 137 well before the configured limit (killed for another reason) is a failure', async () => {
  stubScreen();
  await start({ command: 'python3 big.py', name: 'Big', time_limit_minutes: 30 });
  const [{ jobId }] = vm.started;
  vm.status = { state: 'failed', exitCode: 137, startedAt: Date.now() - 60_000, finishedAt: Date.now() };
  const row = await jobs.pollComputerJob(ctx, jobId, 0);
  assert.equal(jobs.jobView(row).status, 'failed');
  assert.equal(events(jobId).find((e) => e.outcome === 'failed')?.text, 'Background job failed: Big (exit code 137)');
});

test('exit 124 from a command that uses timeout itself: timed_out with the minutes from its argument', async () => {
  stubScreen();
  await start({ command: 'cd site && timeout 180 python3 -m http.server', name: 'Serve site' });
  const [{ jobId }] = vm.started;
  assert.equal(vm.started[0].command, 'cd site && timeout 180 python3 -m http.server', 'no wrapper without a limit');
  vm.status = { state: 'failed', exitCode: 124, finishedAt: Date.now() };
  const row = await jobs.pollComputerJob(ctx, jobId, 0);
  assert.equal(jobs.jobView(row).status, 'timed_out');
  assert.equal('time_limit_minutes' in jobs.jobView(row), false);
  assert.equal(events(jobId).find((e) => e.outcome === 'timed_out')?.text, 'Background job stopped at its time limit: Serve site (3 min)');
  assert.equal(jobs.commandTimeoutSeconds('timeout -k 5s --signal=INT 5m ./serve'), 300);
  assert.equal(jobs.commandTimeoutSeconds('(timeout 1.5h make)'), 5400);
  assert.equal(jobs.commandTimeoutSeconds('timeout "$LIMIT" make'), null);
});

test('exit 124 with no limit and no timeout in the command is still a failure', async () => {
  stubScreen();
  await start({ command: 'exit 124', name: 'Odd exit' });
  const [{ jobId }] = vm.started;
  vm.status = { state: 'failed', exitCode: 124, finishedAt: Date.now() };
  const row = await jobs.pollComputerJob(ctx, jobId, 0);
  assert.equal(jobs.jobView(row).status, 'failed');
  const end = events(jobId).find((e) => e.outcome && e.outcome !== 'started');
  assert.equal(end?.text, 'Background job failed: Odd exit (exit code 124)');
  assert.equal(end?.outcome, 'failed');
  // "timeouts" or a path is not the timeout utility.
  assert.equal(jobs.commandTimeoutSeconds('./timeouts 180'), null);
});

test('an ordinary failure and success are unchanged', async () => {
  stubScreen();
  await start({ command: 'make', name: 'Build', time_limit_minutes: 30 });
  await start({ command: 'echo ok', name: 'Echo' });
  const [{ jobId: build }, { jobId: echo }] = vm.started;
  vm.status = { state: 'failed', exitCode: 2, finishedAt: Date.now() };
  const failed = await jobs.pollComputerJob(ctx, build, 0);
  assert.equal(jobs.jobView(failed).status, 'failed');
  assert.equal(events(build).find((e) => e.outcome === 'failed')?.text, 'Background job failed: Build (exit code 2)');
  vm.status = { state: 'succeeded', exitCode: 0, finishedAt: Date.now() };
  const ok = await jobs.pollComputerJob(ctx, echo, 0);
  assert.equal(jobs.jobView(ok).status, 'succeeded');
  assert.equal(events(echo).find((e) => e.outcome === 'succeeded')?.text, 'Background job finished: Echo (exit code 0)');
});

test('the tool schemas describe the time limit and the timed_out status', () => {
  const props = (tool('computer_job_start').parameters as any).properties;
  assert.equal(props.time_limit_minutes.type, 'integer');
  assert.equal(props.time_limit_minutes.minimum, 1);
  assert.equal(props.time_limit_minutes.maximum, 1440);
  assert.match(tool('computer_job_poll').description, /timed_out/);
});

test('web-5: historical job asides disappear, including lowercase IDs, while link targets stay intact', () => {
  for (const id of ['bgjob_AbCd1234EfGh', 'bgjob_abcdefghijkl']) {
    assert.equal(stripInternalIds(`Background job started: watch (${id})`), 'Background job started: watch');
    assert.equal(stripInternalIds(`[logs](https://example.test/jobs/${id})`), `[logs](https://example.test/jobs/${id})`);
  }
  assert.doesNotMatch(tool('computer_job_start').description, /quote.*tell the user/);
});
