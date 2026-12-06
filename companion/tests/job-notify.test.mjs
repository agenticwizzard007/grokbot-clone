// S15: a background job started with a notify URL and token gets swarm-notify on its PATH and the env it needs; the
// script posts { text, tell, seq } with the job's bearer token, reuses seq on retries, and exits 1 with the server's
// reason when refused. Real detached processes in a temp folder (no sudo), a local HTTP server stands in for Swarm.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { createJobRunner, SWARM_NOTIFY_SCRIPT } from '../swarm-companion.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-job-notify-'));
const runner = createJobRunner({ home, heartbeatSec: 1 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const linux = process.platform === 'linux';
const TOKEN = 'sjt_' + 'a'.repeat(43);

const seen = [];
let reply = { status: 202, body: { ok: true } };
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/api/jobs/notify`;
after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });

async function finish(botId, jobId) {
  let st;
  for (let i = 0; i < 100 && (st = await runner.status({ botId, jobId })).state === 'running'; i++) await sleep(100);
  return st;
}

test('a job with a notify token runs swarm-notify from its PATH; the token never lands in the command file', { skip: !linux }, async () => {
  seen.length = 0;
  await runner.start({ botId: 'bot1', jobId: 'n1', command: 'swarm-notify \'Price dropped to $412\' && swarm-notify --tell "Halfway there"; echo "url=${SWARM_JOB_NOTIFY_URL:+set}"', env: { SWARM_JOB_NOTIFY_URL: url, SWARM_JOB_TOKEN: TOKEN } });
  const st = await finish('bot1', 'n1');
  assert.equal(st.state, 'succeeded', JSON.stringify(await runner.tail({ botId: 'bot1', jobId: 'n1' })));
  assert.deepEqual(seen.map((s) => s.body), [{ text: 'Price dropped to $412', tell: false, seq: 1 }, { text: 'Halfway there', tell: true, seq: 2 }]);
  assert.ok(seen.every((s) => s.auth === `Bearer ${TOKEN}`));
  const dir = path.join(home, 'bots', 'bot1', 'jobs', 'n1');
  assert.ok(!fs.readFileSync(path.join(dir, 'command'), 'utf8').includes(TOKEN));
  assert.equal((fs.statSync(path.join(dir, 'notify_token')).mode & 0o077), 0, 'token file is private to the Bots\' user');
  assert.ok(fs.existsSync(path.join(home, '.local', 'bin', 'swarm-notify')));
  assert.equal((await runner.tail({ botId: 'bot1', jobId: 'n1' })).stdout, 'url=set\n');
});

test('B10.3: a refused note prints the server reason and exits 1', { skip: !linux }, async () => {
  seen.length = 0;
  reply = { status: 429, body: { error: 'Too many notes this hour (60). Next allowed at 4:10 PM.' } };
  await runner.start({ botId: 'bot1', jobId: 'n2', command: 'swarm-notify "one more"; echo "exit=$?"', env: { SWARM_JOB_NOTIFY_URL: url, SWARM_JOB_TOKEN: TOKEN } });
  await finish('bot1', 'n2');
  const tail = await runner.tail({ botId: 'bot1', jobId: 'n2' });
  assert.equal(tail.stdout, 'exit=1\n');
  assert.equal(tail.stderr, 'Too many notes this hour (60). Next allowed at 4:10 PM.\n');
  reply = { status: 202, body: { ok: true } };
});

test('without a token (flag off) the launch is unchanged: no notify env, no files', { skip: !linux }, async () => {
  await runner.start({ botId: 'bot2', jobId: 'n3', command: 'echo "token=${SWARM_JOB_TOKEN:-none}"' });
  await finish('bot2', 'n3');
  assert.equal((await runner.tail({ botId: 'bot2', jobId: 'n3' })).stdout, 'token=none\n');
  assert.ok(!fs.existsSync(path.join(home, 'bots', 'bot2', 'jobs', 'n3', 'notify_token')));
  // A malformed token is ignored the same way.
  await runner.start({ botId: 'bot2', jobId: 'n4', command: 'echo "token=${SWARM_JOB_TOKEN:-none}"', env: { SWARM_JOB_NOTIFY_URL: url, SWARM_JOB_TOKEN: 'x; rm -rf /' } });
  await finish('bot2', 'n4');
  assert.equal((await runner.tail({ botId: 'bot2', jobId: 'n4' })).stdout, 'token=none\n');
});

test('swarm-notify outside a job exits 2 with a reason; a retry after a server error keeps the same seq', { skip: !linux }, async () => {
  const script = path.join(home, 'swarm-notify-test');
  fs.writeFileSync(script, SWARM_NOTIFY_SCRIPT, { mode: 0o755 });
  const bare = spawnSync(process.execPath, [script, 'hi'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /only inside a background job/);
  seen.length = 0;
  let calls = 0;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => { seen.push(JSON.parse(raw)); calls++; res.writeHead(calls === 1 ? 503 : 202).end('{}'); });
  });
  const jobDir = fs.mkdtempSync(path.join(home, 'jobdir-'));
  const env = { PATH: process.env.PATH, SWARM_JOB_NOTIFY_URL: url, SWARM_JOB_TOKEN: TOKEN, SWARM_JOB_DIR: jobDir };
  const code = await new Promise((resolve) => spawn(process.execPath, [script, 'retry me'], { env }).on('exit', resolve));
  assert.equal(code, 0);
  assert.ok(seen.length >= 2);
  assert.equal(new Set(seen.map((b) => b.seq)).size, 1, 'the retry reuses its seq');
});
