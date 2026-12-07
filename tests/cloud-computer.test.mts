// Hosted cloud computers (COMPUTER_PROVIDER=cloudvm): everyone by default with an optional VM_ALLOWED_USERS
// restriction (exercised here), lazy creation on the first agent computer tool call, agent-only wake, idle suspend,
// background computer jobs (start, poll, tail, cancel, restart reconcile, stale heartbeat, auto-resume)
// and the agent's computer prompt. No VM provider is used: the driver is mocked and a fake VM companion
// connects over the real companion socket, running jobs with the real companion job runner.
import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-cloud-computer-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'cloud-computer-test',
  COMPUTER_PROVIDER: 'cloudvm', VM_DRIVER: 'fake', VM_IMAGE: 'test-image:v1', SERVER_URL: 'https://swarm.test', APP_URL: 'https://swarm.test',
  // The optional restriction, so both cloud and PC accounts can be tested; unset or empty means everyone.
  VM_ALLOWED_USERS: 'vm-user, vm-sleep ,Alice@Example.com,lazy-user', VM_BASE_MEMORY_MB: '2048', VM_SCREEN_MEMORY_MB: '512', VM_BOOT_TIMEOUT_SEC: '5',
  SWARM_NO_SCHEDULER: '1', COMPOSIO_API_KEY: '',
});
delete process.env.SWARM_IDLE_SUSPEND_MIN;
const { db } = await import('../server/src/db.js');
const { env } = await import('../server/src/env.js');
const { vmAllowed } = await import('../server/src/computers/vm-access.js');
const { attachComputerSockets, computers, computerKindFor } = await import('../server/src/computers/index.js');
const { createPairing, companionConnected } = await import('../server/src/computers/local.js');
const { setLocalAccess } = await import('../server/src/computers/local-access.js');
const cloud = await import('../server/src/computers/cloudvm.js');
const jobs = await import('../server/src/computers/jobs.js');
const { computerBotsBusy, resetAgentComputerUse, noteAgentComputerUse, RUNNING_WARM_MS, JOB_WAIT_WARM_MS } = await import('../server/src/computers/agent-use.js');
const { createIdleWatcher, idleConfig, viewerOpened, viewerClosed } = await import('../server/src/idle.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { functionSchemas } = await import('../server/src/agent/tools.js');
const { beginJob, recoverJobs } = await import('../server/src/agent/jobs.js');
const { parkJob, recoverCheckpointJob, resumeCheckpoint } = await import('../server/src/agent/checkpoints.js');
const { createAccount } = await import('../server/src/accounts.js');
const { createJobRunner } = await import('../companion/swarm-companion.mjs');
const { api: appApi } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { Hono } = await import('hono');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();

const t0 = Date.now();
function user(id: string, email = `${id}@example.test`) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, id, t0);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`bot-${id}`, id, id, t0, t0);
}
function vm(userId: string, status: string) {
  db.prepare('INSERT INTO vms(vm_id,user_id,driver,ext_id,volume_id,status,image,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`vm-${userId}`, userId, 'fake', `machine-${userId}`, `disk-${userId}`, status, 'test-image:v1', t0, t0);
}
for (const id of ['vm-user', 'vm-sleep', 'pc-user']) user(id);
user('alice', 'alice@example.com');
vm('vm-user', 'running');
vm('vm-sleep', 'suspended');

// ---------- a fake VM companion: the real job runner, other methods answered minimally ----------
const server = http.createServer();
attachComputerSockets(server);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
const home = path.join(root, 'agent-home');
const runner = createJobRunner({ home, heartbeatSec: 1 });
const sockets = new Set<WebSocket>();
const requests: string[] = [];
const viewerInputs: any[] = [];
async function companion(token: string, mode: 'multi' | 'browser' = 'multi') {
  const ws = new WebSocket(`${origin}/api/companion`);
  sockets.add(ws);
  await once(ws, 'open');
  // Answer requests from the start: the server may send one right after its welcome.
  let first!: (v: any) => void;
  const hello = new Promise<any>((resolve) => { first = resolve; });
  ws.once('close', (code) => first({ code }));
  ws.on('message', async (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.method === 'input') viewerInputs.push(msg.params);
    if (msg.type === 'welcome') { first(msg); ws.send(JSON.stringify({ event: 'browsers', bots: [] })); return; }
    if (msg.id === undefined) return;
    requests.push(msg.method);
    try {
      const fn = ({ 'job.start': runner.start, 'job.status': runner.status, 'job.tail': runner.tail, 'job.cancel': runner.cancel, 'job.list': runner.list } as any)[msg.method];
      const result = fn ? await fn(msg.params) : msg.method === 'screenshot' ? { data: Buffer.from([255, 216, 255, 217]).toString('base64') } : {};
      ws.send(JSON.stringify({ id: msg.id, result }));
    } catch (e: any) { ws.send(JSON.stringify({ id: msg.id, error: e.message })); }
  });
  ws.send(JSON.stringify({ type: 'hello', token, name: 'VM', platform: 'linux', mode, capabilities: { browser: true, shell: true } }));
  const result = await hello;
  return { ws, result };
}
const vmCompanion = await companion(createPairing('vm-user', 'vm-vm-user'));
assert.equal(vmCompanion.result.type, 'welcome');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctx = { userId: 'vm-user', botId: 'bot-vm-user' };
const inTurn = <T>(fn: () => Promise<T>, jobId?: string) => withUsage({ userId: 'vm-user', botId: 'bot-vm-user', jobId: jobId ?? null }, fn);

afterEach(() => mock.restoreAll());
after(async () => {
  for (const ws of sockets) ws.terminate();
  await new Promise<void>((r) => server.close(() => r()));
  // Stop any job process still running in the temp folder.
  for (const dir of fs.existsSync(path.join(home, 'bots')) ? fs.readdirSync(path.join(home, 'bots')) : []) {
    for (const job of fs.existsSync(path.join(home, 'bots', dir, 'jobs')) ? fs.readdirSync(path.join(home, 'bots', dir, 'jobs')) : []) {
      try { process.kill(-Number(fs.readFileSync(path.join(home, 'bots', dir, 'jobs', job, 'pid'), 'utf8')), 'SIGKILL'); } catch { /* done */ }
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- allowlist ----------

test('VM_ALLOWED_USERS: unset, empty or "*" is everyone; a list of ids or emails restricts; "none" is nobody', () => {
  assert.deepEqual(env.vmAllowedUsers, ['vm-user', 'vm-sleep', 'alice@example.com', 'lazy-user']);
  assert.equal(vmAllowed('vm-user'), true);
  assert.equal(vmAllowed('alice'), true, 'matched by email, case-insensitive');
  assert.equal(vmAllowed('pc-user'), false);
  assert.equal(vmAllowed('pc-user', ['*']), true);
  assert.equal(vmAllowed('pc-user', []), true, 'unset or empty means everyone (the default)');
  assert.equal(vmAllowed('pc-user', ['none']), false, '"none" means nobody');
  assert.equal(vmAllowed(null, ['*']), false);
});

test('accounts on the list use the cloud VM; others keep the local PC; Mac Control takes precedence', () => {
  assert.equal(computerKindFor('vm-user'), 'cloudvm');
  assert.equal(computerKindFor('alice'), 'cloudvm');
  assert.equal(computerKindFor('pc-user'), 'local');
  assert.equal(computers.state('pc-user').provider, 'local');
  setLocalAccess('vm-user', true);
  try { assert.equal(computerKindFor('vm-user'), 'local', 'the per-account "use my own computer" choice wins'); }
  finally { setLocalAccess('vm-user', false); }
  assert.equal(computerKindFor('vm-user'), 'cloudvm');
});

test('non-allowlisted accounts connect a PC companion, never a VM one; sign-up creates no VM for them', async () => {
  const pc = await companion(createPairing('pc-user'), 'browser');
  assert.equal(pc.result.type, 'welcome');
  assert.equal(pc.result.mode, 'browser');
  assert.equal(companionConnected('pc-user'), true);
  await assert.rejects(withUsage({ userId: 'pc-user', botId: 'bot-pc-user' }, async () => (await computers.screen('pc-user', 'bot-pc-user')).job!('list', {})), /not a function|Cannot read/);
  pc.ws.close();
  const vmOnPc = await companion(createPairing('pc-user'), 'multi');
  assert.equal(vmOnPc.result.code, 4403);
  const pcOnVm = await companion(createPairing('vm-sleep'), 'browser');
  assert.equal(pcOnVm.result.code, 4403, 'an allowlisted account uses its VM companion');

  const created = createAccount({ email: 'someone@example.test', name: 'Someone' } as any);
  const allowed = createAccount({ email: 'Alice2@example.com', name: 'Alice' } as any);
  const createJobs = db.prepare("SELECT user_id FROM provision_jobs WHERE kind='create'").all() as { user_id: string }[];
  assert.ok(!createJobs.some((j) => j.user_id === created.id), 'no VM job for an account that is not allowlisted');
  assert.ok(!createJobs.some((j) => j.user_id === allowed.id));
});

// ---------- lazy creation and no UI wake ----------

const routes = new Hono();
routes.route('/api', appApi);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('lazy-user', 'lazy@example.test', 'Lazy', t0);
const lazySession = 'cloud-computer-lazy-session';
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (session_hash(?),?,?,?)').run(lazySession, 'lazy-user', t0, t0 + 3_600_000);
const lazyRequest = (method: string, url: string) => routes.request(url, { method, headers: { cookie: `swarm_session=${lazySession}` } });

test('lazy creation: sign-up, Bot creation, Settings, the ensure route and the viewer create no VM; the first agent tool call does', async () => {
  const create = mock.method(cloud.driver, 'create', async () => { throw new Error('must not create'); });
  const start = mock.method(cloud.driver, 'start', async () => { throw new Error('must not start'); });
  // Sign-up of an account that gets a VM: nothing is queued or created.
  const signedUp = createAccount({ email: 'Lazy2@example.test', name: 'Lazy two' } as any);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM provision_jobs WHERE user_id IN (?,?)').get(signedUp.id, 'lazy-user').n, 0);
  // Bots: a primary and a second Bot never create a VM (resize only applies to an existing one).
  const primary = createBot('lazy-user', { name: 'Lazy primary', isPrimary: true });
  createBot('lazy-user', { name: 'Lazy helper' });
  await sleep(200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM provision_jobs WHERE user_id='lazy-user'").get().n, 0, 'no resize without a VM');
  // Settings and the old Wake route: state only.
  for (const [method, url] of [['GET', '/api/computer'], ['POST', '/api/computer/ensure'], ['POST', '/api/computer/ensure']] as const) {
    const res = await lazyRequest(method, url);
    assert.equal(res.status, 200, url);
    assert.equal((await res.json()).computer.status, 'absent');
  }
  await assert.rejects(computers.ensure('lazy-user'), /wakes on its own when a Bot uses it/);
  let closed = 0;
  await computers.viewer({ close: () => { closed++; }, once: () => {}, on: () => {} } as any, 'lazy-user', primary.id, 'watch');
  assert.equal(closed, 1);
  assert.equal(cloud.vmFor('lazy-user'), undefined, 'no VM row');
  assert.equal(create.mock.callCount() + start.mock.callCount(), 0);
  mock.restoreAll();

  // The agent's first computer tool call creates the VM and waits for its companion.
  mock.method(cloud.driver, 'list', async () => []);
  const created = mock.method(cloud.driver, 'create', async (spec: any) => {
    assert.equal(spec.userId, 'lazy-user');
    assert.equal(spec.memoryMb, 2048);
    void companion(spec.token, 'multi');
    return { id: 'machine-lazy', volumeId: 'disk-lazy' };
  });
  const shot = await withUsage({ userId: 'lazy-user', botId: primary.id }, async () => (await computers.screen('lazy-user', primary.id)).screenshot());
  assert.ok(shot.image);
  assert.equal(created.mock.callCount(), 1);
  assert.equal(cloud.vmFor('lazy-user')?.status, 'running');
  assert.equal(cloud.vmFor('lazy-user')?.ext_id, 'machine-lazy');
  // With a VM, a new Bot queues a resize (never a create).
  createBot('lazy-user', { name: 'Lazy third' });
  await until(() => (db.prepare("SELECT COUNT(*) n FROM provision_jobs WHERE user_id='lazy-user'").get() as { n: number }).n > 0);
  assert.deepEqual((db.prepare("SELECT kind FROM provision_jobs WHERE user_id='lazy-user'").all() as { kind: string }[]).map((j) => j.kind), ['resize']);
});

test('the ensure route never wakes a suspended cloud VM', async () => {
  db.prepare("UPDATE vms SET status='suspended' WHERE user_id='lazy-user'").run();
  const start = mock.method(cloud.driver, 'start', async () => { throw new Error('must not start'); });
  const res = await lazyRequest('POST', '/api/computer/ensure');
  assert.equal((await res.json()).computer.status, 'suspended');
  await sleep(50);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(cloud.vmFor('lazy-user')?.status, 'suspended');
  db.prepare("UPDATE vms SET status='running' WHERE user_id='lazy-user'").run();
});

test('companion handshake in cloudvm mode is decided per account', async () => {
  const open: WebSocket[] = [];
  try {
    // A non-allowlisted account's PC companion (no --multi) connects and is used as its computer.
    const pc = await companion(createPairing('pc-user'), 'browser');
    open.push(pc.ws);
    assert.equal(pc.result.type, 'welcome');
    assert.equal(pc.result.mode, 'browser');
    assert.equal(computers.state('pc-user').provider, 'local');
    assert.equal(computers.state('pc-user').status, 'running');
    const shot = await withUsage({ userId: 'pc-user', botId: 'bot-pc-user' }, async () => (await computers.screen('pc-user', 'bot-pc-user')).screenshot());
    assert.ok(shot.image, 'the PC companion serves computer tools');

    // An allowlisted account's VM companion (--multi, the VM's own token) connects in multi mode.
    const vmByToken = await companion(createPairing('vm-sleep', 'vm-vm-sleep'), 'multi');
    open.push(vmByToken.ws);
    assert.equal(vmByToken.result.type, 'welcome');
    assert.equal(vmByToken.result.mode, 'multi');
    assert.equal(computers.state('vm-sleep').provider, 'cloudvm');

    // Allowlisted by email, even with an account-level token, the VM companion connects in multi mode.
    const vmByEmail = await companion(createPairing('alice'), 'multi');
    open.push(vmByEmail.ws);
    assert.equal(vmByEmail.result.type, 'welcome');
    assert.equal(vmByEmail.result.mode, 'multi');

    // The cross cases are refused with a clear reason.
    assert.equal((await companion(createPairing('pc-user'), 'multi')).result.code, 4403, 'no VM companion without the allowlist or a VM token');
    assert.equal((await companion(createPairing('alice'), 'browser')).result.code, 4403, 'an allowlisted account uses its VM companion');
  } finally {
    for (const ws of open) ws.terminate();
    await until(() => !companionConnected('pc-user') && !companionConnected('vm-sleep') && !companionConnected('alice'));
  }
});

test('a Bot browser closed while idle stays listed (logins kept) and Watch never reopens it', async () => {
  const lastUsedAt = Date.now() - 12 * 60_000;
  vmCompanion.ws.send(JSON.stringify({ event: 'browsers', bots: ['bot-open'], closed: [{ botId: 'bot-vm-user', lastUsedAt }, { botId: 'bot-open', lastUsedAt }, { botId: '../bad', lastUsedAt }] }));
  await until(() => computers.screens('vm-user').some((x) => x.closed));
  const screens = computers.screens('vm-user');
  assert.deepEqual(screens.find((x) => x.botId === 'bot-vm-user'), { botId: 'bot-vm-user', screenId: 'browser', lastUsedAt, closed: true });
  assert.equal(screens.find((x) => x.botId === 'bot-open')?.closed, undefined, 'an open browser is never listed as closed');
  assert.ok(!screens.some((x) => x.botId === '../bad'));
  assert.deepEqual(computers.state('vm-user').screens.map((x) => x.botId), ['bot-open'], 'the state lists open browsers only');
  // Watching the closed browser: the viewer closes and nothing is sent to the VM (no Chrome start).
  const before = requests.length;
  let closed: [number, string] | null = null;
  const client = { readyState: 1, close: (code: number, reason: string) => { closed = [code, reason]; }, once: () => {}, on: () => {}, send: () => {} } as any;
  await computers.viewer(client, 'vm-user', 'bot-vm-user', 'watch');
  assert.ok(closed && closed[0] === 4410 && /closed/.test(closed[1]), String(closed));
  assert.equal(requests.length, before, 'no request reached the VM');
  // The Bot's own next use reopens it: the server lists it as open again.
  vmCompanion.ws.send(JSON.stringify({ event: 'browsers', bots: [], closed: [] }));
  await until(() => !computers.screens('vm-user').length);
});

test('VM size is capped at VM_MAX_MEMORY_MB (2048) on two shared vCPUs so Fly can suspend it', () => {
  for (let i = 0; i < 3; i++) db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`extra-${i}`, 'vm-sleep', `extra ${i}`, t0, t0);
  assert.deepEqual(cloud.sizeFor('vm-sleep'), { memoryMb: 2048, cpus: 2 });
  assert.equal(env.vmMaxMemoryMb, 2048);
});

// ---------- agent-only wake ----------

test('the live viewer and page views never wake a suspended VM', async () => {
  const start = mock.method(cloud.driver, 'start', async () => { throw new Error('must not wake'); });
  const get = mock.method(cloud.driver, 'get', async () => ({ id: 'machine-vm-sleep', state: 'suspended' as const }));
  let closed: [number, string] | null = null;
  const client = { close: (code: number, reason: string) => { closed = [code, reason]; }, once: () => {}, on: () => {} } as any;
  await computers.viewer(client, 'vm-sleep', 'bot-vm-sleep', 'watch');
  assert.ok(closed && closed[0] === 4404 && /asleep/.test(closed[1]), 'the viewer closes with an asleep reason');
  assert.equal((await computers.refresh('vm-sleep')).status, 'suspended');
  assert.equal(computers.state('vm-sleep').status, 'suspended');
  assert.equal(await computers.peek('vm-sleep', 'bot-vm-sleep'), null);
  assert.equal(start.mock.callCount(), 0);
  assert.ok(get.mock.callCount() <= 1);
});

test('an agent computer tool call wakes (resumes) the suspended VM', async () => {
  let socket: WebSocket | null = null;
  const start = mock.method(cloud.driver, 'start', async (id: string) => {
    assert.equal(id, 'machine-vm-sleep');
    socket = (await companion(createPairing('vm-sleep', 'vm-vm-sleep'))).ws;
  });
  mock.method(cloud.driver, 'get', async () => ({ id: 'machine-vm-sleep', state: 'suspended' as const }));
  const screen = await withUsage({ userId: 'vm-sleep', botId: 'bot-vm-sleep' }, () => computers.screen('vm-sleep', 'bot-vm-sleep'));
  assert.equal(start.mock.callCount(), 1, 'resume uses start');
  assert.equal(cloud.vmFor('vm-sleep')?.status, 'running');
  assert.ok((await screen.screenshot()).image);
  socket!.terminate();
});

// ---------- idle suspend ----------

test('idle suspend: 3 minutes after the last agent activity by default', async () => {
  assert.equal(idleConfig.idleMin, 3);
  let clock = 1_000_000;
  const suspended: string[] = [];
  let busy: string | null = null;
  let last = clock;
  const w = createIdleWatcher({ now: () => clock, computers: () => [{ userId: 'u', status: 'running' }], busy: () => busy, lastActivity: () => last,
    suspend: async (u) => { suspended.push(u); }, log: () => {} }, { idleMs: 3 * 60_000 });
  clock += 2 * 60_000;
  assert.equal((await w.sweep()).u.action, 'wait');
  clock += 61_000;
  assert.equal((await w.sweep()).u.action, 'suspend');
  assert.deepEqual(suspended, ['u']);

  // A running background job keeps it awake past the window, and the window restarts when it ends.
  busy = '1 background job running';
  clock += 10 * 60_000;
  assert.equal((await w.sweep()).u.action, 'busy');
  busy = null;
  clock += 60_000;
  assert.equal((await w.sweep()).u.action, 'wait');
  clock += 2 * 60_000;
  assert.equal((await w.sweep()).u.action, 'suspend');
});

test('viewers do not keep a VM awake; agent activity and computer-using turns do', () => {
  resetAgentComputerUse();
  db.prepare("UPDATE vms SET updated_at=? WHERE user_id='vm-user'").run(t0);
  viewerOpened('vm-user');
  try {
    assert.equal(cloud.vmBusy('vm-user'), null, 'an open viewer is not activity');
    assert.equal(cloud.vmLastActivity('vm-user'), t0);
  } finally { viewerClosed('vm-user'); }
  noteAgentComputerUse('vm-user', t0 + 5000, null);
  assert.equal(cloud.vmLastActivity('vm-user'), t0 + 5000);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES ('job_turn_running','vm-user','bot-vm-user','{\"type\":\"user\",\"text\":\"x\"}','running',?,?)").run(t0, t0);
  noteAgentComputerUse('vm-user', t0 + 6000, 'job_turn_running');
  assert.match(cloud.vmBusy('vm-user') ?? '', /agent turn/);
  db.prepare("UPDATE agent_jobs SET state='completed' WHERE id='job_turn_running'").run();
  assert.equal(cloud.vmBusy('vm-user'), null);
});

test('suspend is used for idle; stop is only a logged last resort when suspend fails', async () => {
  vm('alice', 'running');
  const suspend = mock.method(cloud.driver, 'suspend', async () => {});
  const stop = mock.method(cloud.driver, 'stop', async () => {});
  await cloud.suspendVm('alice', 'idle');
  assert.equal(suspend.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(cloud.vmFor('alice')?.status, 'suspended');

  db.prepare("UPDATE vms SET status='running' WHERE user_id='alice'").run();
  mock.restoreAll();
  mock.method(cloud.driver, 'suspend', async () => { throw new Error('machine is too large to suspend'); });
  const stop2 = mock.method(cloud.driver, 'stop', async () => {});
  const logged = mock.method(console, 'error', () => {});
  await cloud.suspendVm('alice', 'idle');
  assert.equal(stop2.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /SUSPEND FAILED/);
  assert.equal(cloud.vmFor('alice')?.status, 'stopped');
});

// ---------- background jobs ----------

async function until<T>(fn: () => T | Promise<T>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(100); }
}

test('background jobs: start, poll (waiting), tail with redaction, Activity rows, and they keep the VM awake', async () => {
  const row = await inTurn(() => jobs.startComputerJob(ctx, { name: 'Count', command: 'echo "api_key=supersecretvalue123456"; for i in 1 2 3; do echo line $i; sleep 0.4; done; echo oops >&2; exit 2' }));
  assert.equal(row.status, 'running');
  assert.match(cloud.vmBusy('vm-user') ?? '', /background job/, 'a running job keeps the VM awake');
  const seen = await inTurn(() => jobs.pollComputerJob(ctx, row.id, 20));
  assert.equal(seen.status, 'failed');
  assert.equal(seen.exit_code, 2);
  assert.ok(seen.heartbeat_at && seen.finished_at);
  assert.equal(cloud.vmBusy('vm-user'), null);
  const { stdout, stderr } = await inTurn(() => jobs.tailComputerJob(ctx, row.id, 10));
  assert.match(stdout, /line 3/);
  assert.doesNotMatch(stdout, /supersecretvalue/);
  assert.match(stdout, /\[redacted\]/);
  assert.match(stderr, /oops/);
  const view = jobs.botComputerJobs('vm-user', 'bot-vm-user')[0];
  assert.equal(view.status, 'failed');
  assert.doesNotMatch(JSON.stringify(view), /supersecretvalue/);
  const events = (db.prepare("SELECT body FROM rows WHERE bot_id='bot-vm-user' AND kind='event'").all() as { body: string }[]).map((r) => JSON.parse(r.body));
  assert.ok(events.some(event => event.text === 'Background job started: Count' && event.ref === row.id && event.outcome === 'started'));
  assert.ok(events.some(event => event.text === 'Background job failed: Count (exit code 2)' && event.ref === row.id && event.outcome === 'failed'));
});

test('background jobs: cancel and list', async () => {
  const row = await inTurn(() => jobs.startComputerJob(ctx, { command: 'sleep 60' }));
  const listed = await inTurn(() => jobs.listComputerJobs(ctx));
  assert.ok(listed.some((r) => r.id === row.id && r.status === 'running'));
  const cancelled = await inTurn(() => jobs.cancelComputerJob(ctx, row.id));
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(inTurn(() => jobs.pollComputerJob({ userId: 'vm-user', botId: 'other-bot' }, row.id)), /No background job/);
});

test('restart reconcile: running jobs are refreshed from the VM; jobs whose process vanished are marked lost', async () => {
  // A job the server recorded before a restart, still running on the VM.
  await runner.start({ botId: 'bot-vm-user', jobId: 'job_restartSurvive1', command: 'sleep 1; echo survived' });
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,created_at,updated_at) VALUES ('job_restartSurvive1','vm-user','bot-vm-user','Survivor','sleep','running',?,?)").run(t0, t0);
  // A job whose process died without an exit code (stale heartbeat, process gone).
  const lost = await runner.start({ botId: 'bot-vm-user', jobId: 'job_processGone01', command: 'sleep 60' });
  process.kill(-lost.pid!, 'SIGKILL');
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,heartbeat_at,created_at,updated_at) VALUES ('job_processGone01','vm-user','bot-vm-user','Gone','sleep','running',?,?,?)").run(t0, t0, t0);
  // A start that never reached the VM, long ago.
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,created_at,updated_at) VALUES ('job_neverStarted1','vm-user','bot-vm-user','Never','true','starting',?,?)").run(t0 - 600_000, t0);
  await jobs.reconcileComputerJobs();
  assert.equal(jobs.botComputerJobs('vm-user', 'bot-vm-user').find((j) => j.job_id === 'job_restartSurvive1')?.status, 'running');
  assert.equal(jobs.botComputerJobs('vm-user', 'bot-vm-user').find((j) => j.job_id === 'job_processGone01')?.status, 'lost');
  assert.equal(jobs.botComputerJobs('vm-user', 'bot-vm-user').find((j) => j.job_id === 'job_neverStarted1')?.status, 'lost');
  await sleep(1500);
  await jobs.reconcileComputerJobs();
  const done = jobs.botComputerJobs('vm-user', 'bot-vm-user').find((j) => j.job_id === 'job_restartSurvive1')!;
  assert.equal(done.status, 'succeeded');
  assert.match(done.output_excerpt ?? '', /survived/);
});

test('restart reconcile: jobs on a stopped or archived VM are lost; a suspended VM is left alone and not woken', async () => {
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,created_at,updated_at) VALUES ('job_onStoppedVm01','alice','bot-alice','Stopped','x','running',?,?)").run(t0, t0);
  db.prepare("UPDATE vms SET status='stopped' WHERE user_id='alice'").run();
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,created_at,updated_at) VALUES ('job_onSuspended1','vm-sleep','bot-vm-sleep','Frozen','x','running',?,?)").run(t0, t0);
  db.prepare("UPDATE vms SET status='suspended' WHERE user_id='vm-sleep'").run();
  const start = mock.method(cloud.driver, 'start', async () => { throw new Error('must not wake'); });
  await jobs.reconcileComputerJobs();
  assert.equal(jobs.botComputerJobs('alice', 'bot-alice')[0].status, 'lost');
  assert.equal(jobs.botComputerJobs('vm-sleep', 'bot-vm-sleep')[0].status, 'running');
  assert.equal(start.mock.callCount(), 0);
  db.prepare("UPDATE computer_jobs SET status='cancelled' WHERE id='job_onSuspended1'").run();
});

test('a turn waiting on a background job resumes after a restart; a turn with an uncertain action does not', () => {
  const trigger = JSON.stringify({ type: 'user', text: 'build it' });
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES ('job_waitingTurn1','vm-user','bot-vm-user',?,'running',?,?)").run(trigger, t0, t0);
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,waiter_job_id,name,command,status,created_at,updated_at) VALUES ('job_buildWaited1','vm-user','bot-vm-user','job_waitingTurn1','job_waitingTurn1','Build','make','running',?,?)").run(t0, t0);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES ('bot-vm-user','call-poll','computer_job_poll','h','dispatching',?)").run(t0 + 1);

  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES ('job_uncertain01','alice','bot-alice',?,'running',?,?)").run(trigger, t0, t0);
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,waiter_job_id,name,command,status,created_at,updated_at) VALUES ('job_aliceWait01','alice','bot-alice','job_uncertain01','job_uncertain01','Deploy','x','running',?,?)").run(t0, t0);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES ('bot-alice','call-send','SWARM_APPS_EXECUTE','h','dispatching',?)").run(t0 + 1);

  // Legacy recovery (durable runs off) continues in a new system turn. Durable runs continue the same job instead
  // (tests/durable-runs.test.mts and tests/durable-runs-units.test.mts).
  process.env.SWARM_DURABLE_RUNS = '0';
  let queued: ReturnType<typeof recoverJobs>;
  try { queued = recoverJobs(); } finally { delete process.env.SWARM_DURABLE_RUNS; }
  const state = (id: string) => (db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(id) as { state: string }).state;
  assert.equal(state('job_waitingTurn1'), 'completed');
  const next = queued.find((j) => JSON.parse(j.trigger).parentJobId === 'job_waitingTurn1');
  assert.ok(next, 'a continuation is queued');
  const t = JSON.parse(next!.trigger);
  assert.equal(t.type, 'system');
  assert.match(t.text, /computer_job_poll/);
  assert.match(t.text, /job_buildWaited1/);
  assert.equal(state('job_uncertain01'), 'uncertain', 'an uncertain external write is never resumed or replayed');
  assert.ok(!queued.some((j) => JSON.parse(j.trigger).parentJobId === 'job_uncertain01'));
  const notices = (db.prepare("SELECT body FROM rows WHERE bot_id='bot-vm-user' AND kind='notice'").all() as { body: string }[]).map((r) => JSON.parse(r.body).text);
  assert.ok(notices.some((n) => /continuing automatically/.test(n)));
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE state='queued'").run();
});

test('durable runs: a turn with a background job in flight continues as the same job; an uncertain send does not', () => {
  const trigger = JSON.stringify({ type: 'user', text: 'build it' });
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES ('job_waitingTurn2','vm-user','bot-vm-user',?,'running',?,?)").run(trigger, t0, t0);
  db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,agent_job_id,waiter_job_id,name,command,status,created_at,updated_at) VALUES ('job_buildWaited2','vm-user','bot-vm-user','job_waitingTurn2','job_waitingTurn2','Build','make','running',?,?)").run(t0, t0);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at,job_id) VALUES ('bot-vm-user','call-poll-2','computer_job_poll','h','dispatching',?,'job_waitingTurn2')").run(t0 + 1);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES ('job_uncertain02','alice','bot-alice',?,'running',?,?)").run(trigger, t0, t0);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at,job_id) VALUES ('bot-alice','call-send-2','SWARM_APPS_EXECUTE','h','dispatching',?,'job_uncertain02')").run(t0 + 1);
  const queued = recoverJobs();
  const job = (id: string) => db.prepare('SELECT state,resume_mode FROM agent_jobs WHERE id=?').get(id) as { state: string; resume_mode: string | null };
  assert.deepEqual(job('job_waitingTurn2'), { state: 'queued', resume_mode: 'automatic' });
  assert.ok(queued.some(j => j.id === 'job_waitingTurn2'));
  assert.ok(!queued.some(j => JSON.parse(j.trigger).parentJobId === 'job_waitingTurn2'), 'one continuation only');
  assert.equal((db.prepare("SELECT status FROM job_checkpoint_steps WHERE job_id='job_waitingTurn2' AND call_id='call-poll-2'").get() as { status: string }).status, 'interrupted');
  assert.equal(job('job_uncertain02').state, 'uncertain', 'an uncertain external write is never resumed or replayed');
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE state='queued'").run();
});

// ---------- prompt and tools ----------

test('the computer prompt describes the hosted cloud computer and never asks to connect a PC', () => {
  const line = computers.promptFor('vm-user');
  assert.match(line, /hosted cloud computer/);
  assert.match(line, /Linux desktop/);
  assert.match(line, /browser|Chrome/);
  assert.match(line, /shell/);
  assert.match(line, /sleeps when idle and wakes/);
  assert.doesNotMatch(line, /connect (your|their|the user's) (PC|computer)|Settings → Computer|run the connect command/i);
  assert.doesNotMatch(line, /browserbase|browserless|steel\.dev|third[- ]party browser/i);
  assert.doesNotMatch(line, /[–—]/, 'no em or en dashes');
});

test('background job tools are offered on the cloud VM and not on a PC browser', () => {
  const names = (userId: string, botId: string) => withUsage({ userId, botId }, () => functionSchemas(botId).map((t: any) => t.name));
  const vmTools = names('vm-user', 'bot-vm-user');
  for (const t of ['computer_job_start', 'computer_job_poll', 'computer_job_tail', 'computer_job_cancel', 'computer_job_list']) assert.ok(vmTools.includes(t), t);
  const pcTools = names('pc-user', 'bot-pc-user');
  assert.ok(!pcTools.includes('computer_job_start'));
  assert.ok(!pcTools.includes('shell'));
});

// ---------- run watchdog and computer failure hints ----------

test('run watchdog: a turn waiting on a live background job is not a stall; without one it stalls as before', async () => {
  const { checkRuns, watchRun, unwatchRun, STALL_MS } = await import('../server/src/activity/watchdog.js');
  const { setLive } = await import('../server/src/store.js');
  assert.equal(STALL_MS, 300_000);
  db.prepare("UPDATE vms SET status='running' WHERE user_id='vm-user'").run();
  const bot = 'bot-vm-user';
  const run = (name: string) => {
    const aborted: Error[] = [];
    watchRun({ userId: 'vm-user', botId: bot, runId: name, abort: (e) => aborted.push(e) });
    setLive(bot, { isRunning: true, activity: { kind: 'waiting_on_command', since: Date.now() }, awaiting: null, startedAt: Date.now(), runId: name } as any);
    return aborted;
  };
  db.prepare("UPDATE computer_jobs SET status='cancelled' WHERE bot_id=? AND status IN ('starting','running')").run(bot);
  try {
    // A long job with a fresh VM heartbeat: 6, then 60 minutes without other progress, no stall.
    const start = Date.now();
    db.prepare("INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,heartbeat_at,created_at,updated_at) VALUES ('job_longRunning01','vm-user',?,'Train','x','running',?,?,?)").run(bot, start, start, start);
    let aborted = run('run_waiting');
    for (const minutes of [6, 60]) {
      const at = start + minutes * 60_000;
      db.prepare("UPDATE computer_jobs SET heartbeat_at=? WHERE id='job_longRunning01'").run(at - 10_000);
      checkRuns(at);
    }
    assert.equal(aborted.length, 0, 'a turn waiting on a running job is never stalled');

    // Frozen on a suspended VM (no heartbeat while it sleeps): still alive.
    db.prepare("UPDATE vms SET status='suspended' WHERE user_id='vm-user'").run();
    checkRuns(start + 70 * 60_000);
    assert.equal(aborted.length, 0, 'a job frozen with its suspended VM keeps the turn');
    db.prepare("UPDATE vms SET status='running' WHERE user_id='vm-user'").run();

    // Stale heartbeat on an awake VM (process gone): the turn stalls normally.
    checkRuns(start + 80 * 60_000);
    assert.equal(aborted.length, 1, 'a stale job does not keep the turn alive');
    assert.match(aborted[0].message, /no progress/);
    // The job record itself is untouched by the watchdog (only the turn ends).
    assert.equal((db.prepare("SELECT status FROM computer_jobs WHERE id='job_longRunning01'").get() as any).status, 'running');
    unwatchRun(bot, 'run_waiting');

    // No background job: a stall after 5 minutes, exactly as on main.
    db.prepare("UPDATE computer_jobs SET status='succeeded' WHERE id='job_longRunning01'").run();
    aborted = run('run_plain');
    checkRuns(Date.now() + 4 * 60_000);
    assert.equal(aborted.length, 0);
    checkRuns(Date.now() + 5 * 60_000 + 1000);
    assert.equal(aborted.length, 1);
    unwatchRun(bot, 'run_plain');
  } finally {
    setLive(bot, { isRunning: false, activity: null, awaiting: null, startedAt: null } as any);
  }
});

test('computer failure hints: "connect a computer" only for local companions; the cloud VM gets a retry hint', async () => {
  const { computerFailureHint, COMPUTER_FALLBACK_HINT, CLOUD_COMPUTER_RETRY_HINT } = await import('../server/src/agent/web-fetch-tools.js');
  const pcOffline = "Your PC isn't connected. Open Settings → Computer, then run the connect command on your PC.";
  assert.equal(computerFailureHint('computer_screenshot', pcOffline, 'local'), COMPUTER_FALLBACK_HINT);
  assert.equal(computerFailureHint('computer_screenshot', pcOffline, computerKindFor('pc-user')), COMPUTER_FALLBACK_HINT);
  assert.equal(computerKindFor('vm-user'), 'cloudvm');
  for (const message of ["Your Bots' computer isn't running yet. It starts on its own; try again in a moment.",
    "Your Bots' computer couldn't start: The computer started but did not come online in time."]) {
    const hint = computerFailureHint('browser_navigate', message, computerKindFor('vm-user'));
    assert.equal(hint, CLOUD_COMPUTER_RETRY_HINT);
    assert.doesNotMatch(hint!, /Ask the user to connect|connect command|Settings → Computer/);
    assert.doesNotMatch(hint!, /[–—]/);
  }
  assert.equal(computerFailureHint('computer_click', pcOffline, 'cloudvm'), null, 'never the PC hint for a cloud VM account');
  assert.equal(computerFailureHint('shell', "Your PC isn't connected.", 'local'), null, 'only computer tools');
  assert.match(CLOUD_COMPUTER_RETRY_HINT, /Never ask the user to connect/);
});

// CB fix round 1: only running turns that used the computer keep a VM awake; waits and queued jobs never do,
// except a short grace for a follow-up waiting on a background computer job.
const USER_TRIGGER = '{"type":"user","text":"x"}';
test('VM warmth: only running computer-using turns and a short computer-job wait grace keep the VM awake', () => {
  resetAgentComputerUse();
  const at = Date.now();
  const insert = (id: string, state: string, trigger = USER_TRIGGER) => db.prepare('INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, 'vm-user', 'bot-vm-user', trigger, state, at);
  try {
    insert('warm-parent', 'running');
    assert.equal(cloud.vmBusy('vm-user'), null, 'a running turn that has not used the computer does not keep it awake');
    noteAgentComputerUse('vm-user', at, 'warm-parent');
    assert.match(cloud.vmBusy('vm-user') ?? '', /agent turn/);
    db.prepare("UPDATE computer_agent_jobs SET used_at=? WHERE job_id='warm-parent'").run(at - RUNNING_WARM_MS - 1);
    assert.equal(cloud.vmBusy('vm-user'), null, 'a running turn that stopped using the computer long ago releases it');
    db.prepare("UPDATE computer_agent_jobs SET used_at=? WHERE job_id='warm-parent'").run(at);
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id='warm-parent'").run();
    assert.equal(cloud.vmBusy('vm-user'), null, 'a finished turn releases the VM');

    insert('warm-queued', 'queued', '{"type":"resume","parentJobId":"warm-parent"}');
    noteAgentComputerUse('vm-user', at, 'warm-queued');
    assert.equal(cloud.vmBusy('vm-user'), null, 'queued jobs (for example blocked behind an approval) never keep the VM awake');
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id='warm-queued'").run();

    // "Remind me next week" from a turn that used the computer must not hold the VM for 7 days.
    db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,origin_job_id,status,next_check_at,expires_at,created_at)
      VALUES ('warm-week','vm-user','bot-vm-user','time','{}','warm-parent','waiting',?,?,?)`).run(at + 7 * 86400_000, at + 7 * 86400_000, at);
    assert.equal(cloud.vmBusy('vm-user'), null, 'a time follow-up does not keep the VM awake');

    db.prepare(`INSERT INTO computer_jobs(id,user_id,bot_id,name,command,status,created_at,updated_at) VALUES ('cj-warm','vm-user','bot-vm-user','Build','make','running',?,?)`).run(at, at);
    db.prepare(`INSERT INTO bot_waits(id,user_id,bot_id,kind,spec,origin_job_id,status,next_check_at,expires_at,created_at)
      VALUES ('warm-job','vm-user','bot-vm-user','computer_job_done','{"jobId":"cj-warm"}','warm-parent','waiting',?,?,?)`).run(at, at + 86400_000, at);
    assert.ok(computerBotsBusy('vm-user', at).includes('bot-vm-user'), 'a wait on a running background job keeps the VM awake');
    db.prepare("UPDATE computer_jobs SET status='succeeded',finished_at=? WHERE id='cj-warm'").run(at - 60_000);
    assert.ok(computerBotsBusy('vm-user', at).includes('bot-vm-user'), 'a short grace after the job ends lets the follow-up use the VM');
    db.prepare("UPDATE computer_jobs SET finished_at=? WHERE id='cj-warm'").run(at - JOB_WAIT_WARM_MS - 1);
    assert.equal(cloud.vmBusy('vm-user'), null, 'the grace is capped even though the wait itself has not expired');
  } finally {
    db.exec("DELETE FROM bot_waits WHERE id IN ('warm-week','warm-job'); DELETE FROM computer_jobs WHERE id='cj-warm'");
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id IN ('warm-parent','warm-queued')").run();
    resetAgentComputerUse();
  }
});

test('browser pre-wake is scoped to user-facing chat of Bots that used the computer in the last 15 minutes', async () => {
  resetAgentComputerUse();
  const at = Date.now();
  db.prepare("INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES ('bot-warm-scope','vm-user','Scope fixture',?,?)").run(t0, t0);
  let n = 0;
  const job = (trigger: object | string) => {
    const id = `warm-scope-${++n}`;
    db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,'vm-user','bot-warm-scope',?,'running',?)").run(id, typeof trigger === 'string' ? trigger : JSON.stringify(trigger), at);
    return id;
  };
  const browserCalls = () => requests.filter(m => m === 'browser').length;
  const ids: string[] = [];
  try {
    // No computer use at all: nothing happens.
    ids.push(job(USER_TRIGGER));
    let before = browserCalls();
    await cloud.prewarmComputerJob('vm-user', 'bot-warm-scope', ids.at(-1)!);
    assert.equal(browserCalls(), before);

    // Use 20 minutes ago is too old.
    db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES ('bot-warm-scope','warm-old-call','browser_navigate','fixture','completed',?)").run(at - 20 * 60_000);
    await cloud.prewarmComputerJob('vm-user', 'bot-warm-scope', ids.at(-1)!);
    assert.equal(browserCalls(), before, 'computer use older than the window does not pre-wake');

    // Recent use pre-wakes a user chat turn, without registering the turn as computer use.
    db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES ('bot-warm-scope','warm-new-call','browser_navigate','fixture','completed',?)").run(at - 60_000);
    await cloud.prewarmComputerJob('vm-user', 'bot-warm-scope', ids.at(-1)!, at);
    assert.equal(browserCalls(), before + 1);
    assert.equal(db.prepare('SELECT 1 FROM computer_agent_jobs WHERE job_id=?').get(ids.at(-1)), undefined, 'pre-wake is not computer use');
    assert.equal(cloud.vmBusy('vm-user'), null, 'a pre-woken turn that never uses the computer does not keep the VM awake');

    // Routines, follow-ups, bot-to-bot, learning, internal, room, workflow and coordination jobs never pre-wake.
    before = browserCalls();
    for (const trigger of [
      { type: 'routine', routineId: 'r1', name: 'Daily', prompt: 'x' },
      { type: 'wait', waitId: 'w1' },
      { type: 'bot', fromBotId: 'b2', fromName: 'B', text: 'x', depth: 1 },
      { type: 'learning-review', reviewId: 'lr1' },
      { type: 'native-tool', name: 'SWARM_APPS_EXECUTE', args: {}, callId: 'c1' },
      { type: 'system', text: 'x', audience: 'internal' },
      { type: 'user', text: 'x', roomId: 'room1' },
      { type: 'system', text: 'x', workflowId: 'wf1' },
      { type: 'resume', proactiveSlotKey: 'slot' },
      { type: 'resume', coordinationRequestId: 'cr1' },
    ]) {
      ids.push(job(trigger));
      await cloud.prewarmComputerJob('vm-user', 'bot-warm-scope', ids.at(-1)!, at);
    }
    assert.equal(browserCalls(), before, 'internal and background jobs never pre-wake');

    // Resumes and restarts of a user turn still qualify.
    ids.push(job({ type: 'resume', parentJobId: ids[0] }));
    await cloud.prewarmComputerJob('vm-user', 'bot-warm-scope', ids.at(-1)!, at);
    assert.equal(browserCalls(), before + 1);
  } finally {
    db.prepare(`UPDATE agent_jobs SET state='completed' WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
    db.exec("DELETE FROM tool_dispatches WHERE call_id IN ('warm-old-call','warm-new-call')");
    resetAgentComputerUse();
  }
});

test('browser pre-wake never undoes a manual suspend, restores an archived VM or creates one', async () => {
  resetAgentComputerUse();
  const at = Date.now();
  const get = mock.method(cloud.driver, 'get', async () => ({ id: 'machine-vm-sleep', state: 'suspended' as const }));
  const start = mock.method(cloud.driver, 'start', async () => { throw new Error('must not wake'); });
  const create = mock.method(cloud.driver, 'create', async () => { throw new Error('must not create'); });
  const jobId = 'warm-manual';
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,'vm-sleep','bot-vm-sleep',?,'running',?)").run(jobId, USER_TRIGGER, at);
  noteAgentComputerUse('vm-sleep', at - 60_000, jobId);
  try {
    db.prepare("UPDATE vms SET sleep_reason='manual' WHERE user_id='vm-sleep'").run();
    await cloud.prewarmComputerJob('vm-sleep', 'bot-vm-sleep', jobId, at);
    // Restoring an archived VM boots a new machine: pre-wake leaves that to a real computer call.
    db.prepare("UPDATE vms SET status='archived', ext_id=NULL WHERE user_id='vm-sleep'").run();
    db.prepare("UPDATE vms SET sleep_reason='idle' WHERE user_id='vm-sleep'").run();
    await cloud.prewarmComputerJob('vm-sleep', 'bot-vm-sleep', jobId, at);
    assert.equal(get.mock.callCount() + start.mock.callCount() + create.mock.callCount(), 0);
  } finally {
    db.prepare("UPDATE vms SET status='suspended', ext_id='machine-vm-sleep', sleep_reason=NULL WHERE user_id='vm-sleep'").run();
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(jobId);
    resetAgentComputerUse();
  }
});

test('a manual suspend is recorded as the sleep reason; idle suspend records idle', async () => {
  user('manual-user');
  vm('manual-user', 'running');
  mock.method(cloud.driver, 'suspend', async () => {});
  await cloud.suspendVm('manual-user');
  assert.equal(cloud.vmFor('manual-user')?.sleep_reason, 'manual');
  db.prepare("UPDATE vms SET status='running' WHERE user_id='manual-user'").run();
  await cloud.suspendVm('manual-user', 'idle');
  assert.equal(cloud.vmFor('manual-user')?.sleep_reason, 'idle');
  db.prepare("DELETE FROM vms WHERE user_id='manual-user'").run();
});

test('persisted browser activity is scoped to the owner even with a supplied foreign job id', () => {
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES ('warm-foreign','alice','bot-alice','{}','running',?)").run(Date.now());
  noteAgentComputerUse('vm-user',Date.now(),'warm-foreign');
  assert.equal(db.prepare("SELECT 1 FROM computer_agent_jobs WHERE job_id='warm-foreign'").get(),undefined);
  assert.ok(!computerBotsBusy('vm-user').includes('bot-alice'));
  db.prepare("UPDATE agent_jobs SET state='completed' WHERE id='warm-foreign'").run();
});

test('durable parked jobs keep VM warmth while running; queued resumes do not, and pre-wake from checkpoint history', async () => {
  const botId = 'bot-warm-durable', jobId = 'warm-durable';
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId,'vm-user','Durable fixture',t0,t0);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at,started_at) VALUES (?,'vm-user',?,?,'running',?,?)").run(jobId,botId,USER_TRIGGER,t0,t0);
  // Native checkpoint history may exist without a legacy tool_dispatches row.
  db.prepare(`INSERT INTO job_checkpoint_steps(job_id,call_id,ordinal,tool,args_summary,args_hash,status,started_at)
    VALUES (?,'checkpoint-browser',1,'browser_navigate','{}','fixture','completed',?)`).run(jobId,t0);
  const before = requests.filter(m=>m==='browser').length;
  try {
    assert.ok(!computerBotsBusy('vm-user').includes(botId), 'not busy before the run itself uses the computer');
    noteAgentComputerUse('vm-user',Date.now(),jobId);
    parkJob(jobId);
    assert.ok(computerBotsBusy('vm-user').includes(botId), 'parked running jobs that used the computer keep the VM awake');
    await cloud.prewarmComputerJob('vm-user',botId,jobId);
    assert.equal(requests.filter(m=>m==='browser').length,before, 'parking prevents new browser work');
    recoverCheckpointJob(jobId);
    assert.ok(!computerBotsBusy('vm-user').includes(botId), 'a queued automatic resume does not keep the VM awake');
    assert.equal(beginJob(jobId),true);
    await until(() => requests.filter(m=>m==='browser').length===before+1);
    assert.deepEqual({...db.prepare('SELECT started_at,parked_at,resume_count,resume_mode FROM agent_jobs WHERE id=?').get(jobId) as object},
      {started_at:t0,parked_at:null,resume_count:1,resume_mode:'automatic'});
    db.prepare("UPDATE agent_jobs SET state='uncertain' WHERE id=?").run(jobId);
    resumeCheckpoint('vm-user',botId,jobId);
    assert.ok(!computerBotsBusy('vm-user').includes(botId), 'a queued manual resume does not keep the VM awake');
    assert.equal(beginJob(jobId),true);
    await until(() => requests.filter(m=>m==='browser').length===before+2);
  } finally {
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(jobId);
  }
  assert.ok(!computerBotsBusy('vm-user').includes(botId), 'completion releases the lease');
});

test('persisted computer use pre-wakes a resumed job without dispatch or checkpoint history', async () => {
  const botId = 'bot-warm-persisted', jobId = 'warm-persisted';
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId,'vm-user','Persisted fixture',t0,t0);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,'vm-user',?,?,'running',?)").run(jobId,botId,USER_TRIGGER,t0);
  noteAgentComputerUse('vm-user',Date.now(),jobId);
  const before = requests.filter(m=>m==='browser').length;
  try {
    await cloud.prewarmComputerJob('vm-user',botId,jobId);
    assert.equal(requests.filter(m=>m==='browser').length,before+1);
  } finally {
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(jobId);
  }
});

test('parking during a VM wake preserves the lease without starting browser work', async () => {
  const jobId = 'warm-park-race';
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES (?,'vm-sleep','bot-vm-sleep',?,'running',?)").run(jobId,USER_TRIGGER,t0);
  noteAgentComputerUse('vm-sleep',Date.now(),jobId);
  let finishWake!: () => void;
  const waking = new Promise<void>(resolve => { finishWake=resolve; });
  const get = mock.method(cloud.driver,'get',async () => {
    await waking;
    return {id:'machine-vm-sleep',state:'suspended' as const};
  });
  let socket: WebSocket | undefined;
  mock.method(cloud.driver,'start',async () => { socket=(await companion(createPairing('vm-sleep','vm-vm-sleep'))).ws; });
  const before = requests.filter(m=>m==='browser').length;
  const warm = cloud.prewarmComputerJob('vm-sleep','bot-vm-sleep',jobId);
  try {
    await until(() => get.mock.callCount()===1);
    parkJob(jobId);
    finishWake();
    await warm;
    assert.equal(requests.filter(m=>m==='browser').length,before);
    assert.ok(computerBotsBusy('vm-sleep').includes('bot-vm-sleep'));
  } finally {
    finishWake();
    await warm;
    socket?.terminate();
    db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(jobId);
  }
});

test('shared Computers inventory never wakes; explicit Wake resumes the same account VM and idle clock, with limits', async () => {
  const { computersApi } = await import('../server/src/computers/inventory-routes.js');
  const { resetMacRateLimits, MAC_LIMITS } = await import('../server/src/mac-control/rate-limit.js');
  const { lastAgentComputerUse } = await import('../server/src/computers/agent-use.js');
  const { createSession } = await import('../server/src/lib/auth.js');
  resetMacRateLimits();
  const api = new Hono().get('/session/:id', c => { createSession(c, c.req.param('id')); return c.json({}); }).route('/api/computers', computersApi);
  const cookie = (await api.request('/session/vm-sleep')).headers.getSetCookie().find(c => c.startsWith('swarm_session='))!.split(';')[0];
  const stranger = (await api.request('/session/pc-user')).headers.getSetCookie().find(c => c.startsWith('swarm_session='))!.split(';')[0];
  const { dropCompanion } = await import('../server/src/computers/local.js');
  dropCompanion('vm-sleep', 'fixture asleep');
  db.prepare("UPDATE vms SET status='suspended' WHERE user_id='vm-sleep'").run();
  const machine = cloud.vmFor('vm-sleep')!.ext_id;
  mock.method(cloud.driver, 'get', async () => ({ id: machine!, state: 'suspended' as const }));
  const start = mock.method(cloud.driver, 'start', async (id: string) => {
    assert.equal(id, machine); await companion(createPairing('vm-sleep', 'vm-vm-sleep'));
  });
  const create = mock.method(cloud.driver, 'create', async () => { throw new Error('must reuse existing VM'); });
  const read = await api.request('/api/computers', { headers: { cookie } });
  assert.equal(read.status, 200); assert.equal(read.headers.get('Cache-Control'), 'no-store');
  assert.equal((await read.json()).cloud.status, 'suspended');
  assert.equal(start.mock.callCount(), 0); assert.equal(create.mock.callCount(), 0);
  assert.equal((await api.request('/api/computers/cloud/wake', { method: 'POST' })).status, 401);
  assert.equal((await api.request('/api/computers/cloud/wake', { method: 'POST', headers: { cookie: stranger, 'content-type': 'application/json' }, body: JSON.stringify({ userId: 'vm-sleep' }) })).status, 409);
  const before = Date.now();
  for (let i = 0; i < MAC_LIMITS.wake.account; i++) {
    const res = await api.request('/api/computers/cloud/wake', { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200, await res.clone().text());
  }
  assert.equal(start.mock.callCount(), 1); assert.equal(create.mock.callCount(), 0);
  assert.equal(cloud.vmFor('vm-sleep')!.ext_id, machine);
  assert.ok(lastAgentComputerUse('vm-sleep')! >= before);
  const limited = await api.request('/api/computers/cloud/wake', { method: 'POST', headers: { cookie } });
  assert.equal(limited.status, 429); assert.ok(limited.headers.get('Retry-After'));
});

test('inventory preserves non-running VM states on each Bot screen without waking', async () => {
  const { computersApi } = await import('../server/src/computers/inventory-routes.js');
  const { dropCompanion } = await import('../server/src/computers/local.js');
  dropCompanion('lazy-user', 'fixture asleep');
  const api = new Hono().route('/api/computers', computersApi);
  for (const status of ['starting', 'stopped', 'error', 'creating', 'resuming', 'suspending', 'suspended']) {
    db.prepare('UPDATE vms SET status=? WHERE user_id=?').run(status, 'lazy-user');
    const res = await api.request('/api/computers', { headers: { cookie: `swarm_session=${lazySession}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.cloud.status, status);
    assert.ok(body.cloud.screens.length > 0);
    assert.ok(body.cloud.screens.every((s: any) => s.status === (status === 'suspended' ? 'asleep' : status)), status);
  }
  db.prepare("UPDATE vms SET status='running' WHERE user_id='lazy-user'").run();
});

test('explicit cloud viewer input stays on its Bot screen after account selection changes', async () => {
  const { selectLocalComputer } = await import('../server/src/computers/local-access.js');
  const { createSession } = await import('../server/src/lib/auth.js');
  const session = await new Hono().get('/', c => { createSession(c, 'vm-user'); return c.json({}); }).request('/');
  const cookie = session.headers.getSetCookie().find(c => c.startsWith('swarm_session='))!.split(';')[0];
  vmCompanion.ws.send(JSON.stringify({ event: 'browsers', bots: ['bot-vm-user'] }));
  await until(() => computers.screens('vm-user').some(s => s.botId === 'bot-vm-user' && !s.closed));
  const client = new WebSocket(`${origin}/api/bots/bot-vm-user/screen?mode=control&computer=cloud`, { headers: { cookie } });
  sockets.add(client);
  let initialized = false;
  client.on('message', raw => { if (Buffer.from(raw as Buffer).length > 24) initialized = true; });
  await once(client, 'open');
  client.send(Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1, 1])]));
  await until(() => initialized);
  const key = Buffer.alloc(8); key[0] = 4; key[1] = 1; key.writeUInt32BE(65, 4);
  const before = viewerInputs.length;
  client.send(key);
  await until(() => viewerInputs.length > before);
  try {
    selectLocalComputer('vm-user', true);
    const switched = viewerInputs.length;
    key.writeUInt32BE(66, 4); client.send(key);
    await until(() => viewerInputs.length > switched);
    assert.equal(client.readyState, WebSocket.OPEN);
    assert.equal(viewerInputs.at(-1).botId, 'bot-vm-user');
    assert.equal(viewerInputs.at(-1).keysym, 66);
    const screenshot = await routes.request('/api/bots/bot-vm-user/screenshot?computer=cloud', { headers: { cookie } });
    assert.equal(screenshot.status, 200, 'the pinned cloud thumbnail also ignores the selected Mac');
    assert.equal((await routes.request('/api/bots/bot-vm-user/screenshot?computer=cloud', { headers: { cookie: `swarm_session=${lazySession}` } })).status, 404, 'another account cannot read this screen');
  } finally {
    selectLocalComputer('vm-user', false);
    client.close(); await once(client, 'close');
  }
});
