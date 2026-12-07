// Launch regressions for plans-1 through plans-5, with every production feature flag on.
// All accounts, profiles and CLI replies are local fixtures. No external requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { after, mock, test } from 'node:test';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-plans-launch-'));
for (const [provider, file] of [['claude', 'plan-accounts-fake-claude'], ['codex', 'backup-fake-codex']]) {
  fs.copyFileSync(new URL(`./fixtures/${file}.mjs`, import.meta.url), path.join(root, `${provider}.mjs`));
  fs.chmodSync(path.join(root, `${provider}.mjs`), 0o755);
}
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: path.join(root, 'profiles'), SESSION_SECRET: 'plans-launch-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0',
  SWARM_CLI_CLAUDE_PATH: path.join(root, 'claude.mjs'), SWARM_CLI_CODEX_PATH: path.join(root, 'codex.mjs'),
});
const { FLAGS, setOverride } = await import('../server/src/lib/flags.js');
for (const flag of Object.keys(FLAGS)) process.env[`SWARM_FLAG_${flag.toUpperCase()}`] = 'on';
mock.method(globalThis, 'fetch', async () => { throw new Error('External requests disabled in plans launch tests'); });
mock.method(console, 'warn', () => {});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const { modelsApi } = await import('../server/src/routes-models.js');
const { connectPromptApi } = await import('../server/src/routes-connect-prompt.js');
const { createBot } = await import('../server/src/bots.js');
const { selectCli, createCliPairing } = await import('../server/src/cli/store.js');
const { savePlanStatus } = await import('../server/src/cli/status-history.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { acceptJob } = await import('../server/src/agent/jobs.js');
const { jobBinding } = await import('../server/src/agent/binding.js');
const { hasModelAccess, modelAccessByBot, llmClient } = await import('../server/src/lib/llm.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { listRows, appendRow } = await import('../server/src/store.js');
const { scanWaits, createWait } = await import('../server/src/agent/waits.js');
const pa = await import('../server/src/providers/plan-accounts.js');
const backup = await import('../server/src/providers/backup-plan.js');
const holds = await import('../server/src/providers/plan-holds.js');
const limit = await import('../server/src/agent/limit-notice.js');
const app = new Hono().route('/api', api).route('/api', modelsApi).route('/api', connectPromptApi);
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
const setCase = (modes: Record<string, string> = {}) => {
  fs.writeFileSync(path.join(root, 'case.json'), JSON.stringify({ modes, reset: Math.floor(Date.now() / 1000) + 7200 }));
  fs.writeFileSync(path.join(root, 'codex.json'), JSON.stringify({ signedIn: true, reply: 'Backup reply.' }));
};
setCase();
let counter = 0;
function account() {
  const userId = `usr_launch_${++counter}`, time = Date.now();
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, `${userId}@example.test`, 'Local fixture', time, 'UTC');
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(userId, userId, time, time + 3600_000, time);
  const bot = createBot(userId, { name: 'QA Test Bot', isPrimary: true });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(time, bot.id);
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api${url}`, { method, headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'http://localhost:5173' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as any };
  };
  const connected = (provider: 'claude' | 'codex', label: string) => {
    const a = pa.addPlanAccount(userId, provider, label); pa.setPlanAccountStatus(userId, a.id, true); return pa.getPlanAccount(userId, a.id)!;
  };
  const choose = (a: ReturnType<typeof connected>) => db.prepare('UPDATE bots SET billing=?,plan_account_ref=?,model=? WHERE id=?').run(`plan_${a.provider}`, a.id, `${a.provider}/default`, bot.id);
  const send = async (text: string) => { assert.equal((await request('POST', `/bots/${bot.id}/messages`, { text })).status, 200); await settleAgentJobs(); };
  const rows = () => listRows(bot.id).map(r => r.body as any);
  const apiMeter = () => db.prepare("SELECT count(*) n FROM usage_events WHERE user_id=? AND provider NOT LIKE '%-cli'").get(userId)!.n;
  return { userId, bot, request, connected, choose, send, rows, apiMeter };
}
function hold(a: ReturnType<typeof account>, provider = 'claude', accountRef = 'default', window = '5h', resetsAt: number | null = Date.now() + 3600_000, time = Date.now()) {
  return holds.recordPlanLimit({ userId: a.userId, provider, accountRef, now: time,
    error: Object.assign(new Error('Usage limit reached'), { code: 'rate_limit', limitKind: 'usage', window, ...(resetsAt ? { resetsAt } : {}) }) })!;
}

test('plans-2: no-plan user gets a prompt, then a named plan works without selecting a legacy plan', async () => {
  const a = account();
  assert.equal((await a.request('GET', '/models')).body.access, 'none');
  await a.send('Hello before connecting');
  assert.equal(a.rows().filter(r => r.code === 'needs-model-access').length, 1);
  const claude = a.connected('claude', 'Work');
  assert.equal(hasModelAccess(a.userId), false, 'a named sign-in alone selects no plan');
  assert.equal(hasModelAccess(a.userId, a.bot.id), false);
  assert.equal((await a.request('GET', '/models')).body.access, 'none');
  assert.equal((await a.request('GET', '/native/connect-prompt')).body.show, true);
  await a.send('Hello with a connected but unselected named account');
  assert.equal(a.rows().filter(r => r.code === 'needs-model-access').length, 2);
  assert.equal(a.rows().filter(r => r.type === 'notice' && r.tone === 'error').length, 0);
  a.choose(claude);
  assert.equal(hasModelAccess(a.userId, a.bot.id), true);
  const catalog = (await a.request('GET', '/models')).body;
  assert.equal(catalog.access, 'none', 'the account default still has no plan');
  assert.equal(catalog.botAccess[a.bot.id], 'ready');
  const other = createBot(a.userId, { name: 'Unbound Bot' });
  assert.equal(modelAccessByBot(a.userId)?.[other.id], 'none');
  assert.equal(Object.hasOwn((await account().request('GET', '/models')).body.botAccess, a.bot.id), false);
  assert.equal((await a.request('GET', '/native/connect-prompt')).body.access, 'ready');
  assert.equal((await a.request('GET', `/bots/${a.bot.id}/binding`)).body.blocked, null);
  await a.send('Reply using Work');
  assert.ok(a.rows().some(r => r.role === 'assistant' && r.text === `Reply from ${claude.profileKey}.`), JSON.stringify(a.rows()));
  assert.equal(a.rows().filter(r => r.code === 'needs-model-access').length, 2, 'no false connect notice');
  assert.equal(a.apiMeter(), 0);
  // Rollout off/log retains the original missing-access result for this same saved configuration.
  for (const mode of ['off', 'log'] as const) {
    setOverride(a.userId, 'per_bot_binding', mode); setOverride(a.userId, 'multi_plan_accounts', mode);
    assert.equal(hasModelAccess(a.userId, a.bot.id), false);
  }
});

test('plans-2: an explicit bot plan counts when the account default has no plan', () => {
  const a = account();
  setOverride(a.userId, 'multi_plan_accounts', 'off');
  savePlanStatus(a.userId, { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
  db.prepare("UPDATE bots SET billing='plan_claude',model='claude/default' WHERE id=?").run(a.bot.id);
  assert.equal(hasModelAccess(a.userId, a.bot.id), true);
  assert.equal(hasModelAccess(a.userId), false);
  assert.equal(modelAccessByBot(a.userId)?.[a.bot.id], 'ready');
  selectCli(a.userId, 'claude');
  assert.equal(hasModelAccess(a.userId), true);
  db.prepare("UPDATE bots SET billing='api' WHERE id=?").run(a.bot.id);
  assert.equal(hasModelAccess(a.userId, a.bot.id), false, 'an API-bound bot cannot use the account plan');
  process.env.DIRECT_API_KEY = 'fixture-key-not-real';
  try { assert.equal(hasModelAccess(a.userId, a.bot.id), true); } finally { process.env.DIRECT_API_KEY = ''; }
});

test('plans-1: cleared and expired notices become historical, reject stale continuation, and stay owner scoped', async () => {
  const a = account(), stranger = account();
  const claude = a.connected('claude', 'Work'); a.choose(claude);
  const h = hold(a, 'claude', claude.id), job = acceptJob(a.bot.id, { type: 'user', text: 'Original request' });
  const row = appendRow(a.bot.id, 'notice', { type: 'notice', tone: 'warn', ...limit.noticeFor(a.userId, h, { jobId: job.id, actions: true }) });
  const url = `/bots/${a.bot.id}/limit/${row.seq}`;
  assert.equal((await a.request('GET', url)).body.active, true);
  assert.equal((await stranger.request('GET', url)).status, 404);
  hold(a, 'claude', claude.id, '5h', h.resetsAt, row.createdAt + 1);
  assert.equal((await a.request('GET', url)).body.active, true, 're-observing the same hold keeps its notice actionable');
  db.prepare('UPDATE plan_limit_holds SET started_at=NULL WHERE user_id=?').run(a.userId);
  hold(a, 'claude', claude.id, '5h', h.resetsAt, row.createdAt + 2);
  assert.equal((await a.request('GET', url)).body.active, true, 'pre-upgrade holds stay active when re-observed');
  assert.equal(limit.limitNoticeState(a.userId, a.bot.id, row.seq, h.resetsAt! + 1).active, false);
  holds.clearPlanHold(a.userId, 'claude', { accountRef: claude.id });
  const state = (await a.request('GET', url)).body;
  assert.equal(state.active, false); assert.match(state.text, /This request paused.*no longer active/);
  assert.equal((await a.request('POST', `${url}/continue`)).status, 409);
  assert.equal(db.prepare('SELECT count(*) n FROM bot_waits WHERE user_id=?').get(a.userId)!.n, 0);
  hold(a, 'claude', claude.id, '5h', Date.now() + 7200_000, row.createdAt + 1000);
  assert.equal((await a.request('GET', url)).body.active, false, 'a later hold cannot revive the old request');
  setOverride(a.userId, 'plan_limit_hold', 'off');
  assert.equal((await a.request('GET', url)).body.active, null, 'flag off leaves stored copy alone');
});

test('plans-5: an expired known window cannot release work still held by an unknown weekly reset', async () => {
  const a = account(), time = Date.now(); selectCli(a.userId, 'claude');
  hold(a, 'claude', 'default', 'weekly', null, time);
  hold(a, 'claude', 'default', '5h', time + 60_000, time);
  const job = acceptJob(a.bot.id, { type: 'user', text: 'Wait for both windows' });
  const wait = createWait({ userId: a.userId, botId: a.bot.id, kind: 'limit_reset', spec: { provider: 'claude' }, originJobId: job.id, now: time });
  holds.recheckPlanHolds(time + 61_000, { statusRead: () => null });
  assert.equal(limit.activeHold(a.userId, a.bot.id, time + 61_000)?.window, 'weekly');
  assert.equal(limit.activeHold(a.userId, a.bot.id, time + 61_000)?.resetsAt, null);
  await scanWaits(time + 61_000);
  assert.equal(db.prepare('SELECT status FROM bot_waits WHERE id=?').get(wait.id)!.status, 'waiting');
  holds.clearPlanHold(a.userId, 'claude');
});

test('plans-4: backup checks the actual named target, its status and its own holds', async () => {
  const a = account(), claude = a.connected('claude', 'Work'), codex = a.connected('codex', 'Backup'); a.choose(claude);
  db.prepare("UPDATE bots SET backup_plan='other_plan' WHERE id=?").run(a.bot.id);
  const h = hold(a, 'claude', claude.id), job = acceptJob(a.bot.id, { type: 'user', text: 'Backup decision' });
  const decision = () => backup.decideBackup({ userId: a.userId, botId: a.bot.id, jobId: job.id, hold: h, trigger: { type: 'user' } });
  assert.equal(decision().switch, true, 'named target connected, legacy target disconnected');
  assert.equal(backup.backupSettingView(a.userId, a.bot.id, 'claude').otherConnected, true);
  pa.setPlanAccountStatus(a.userId, codex.id, false);
  assert.equal((decision() as any).reason, 'other_plan_missing');
  pa.setPlanAccountStatus(a.userId, codex.id, true);
  hold(a, 'codex', codex.id, 'weekly', null);
  hold(a, 'codex', codex.id, '5h', Date.now() + 60_000);
  assert.equal(backup.decideBackup({ userId: a.userId, botId: a.bot.id, jobId: job.id, hold: h, trigger: { type: 'user' }, time: Date.now() + 61_000 }).switch, false);
  holds.clearPlanHold(a.userId, 'codex', { accountRef: codex.id });
  await a.send('Use only the named backup plan');
  assert.ok(a.rows().some(r => r.role === 'assistant' && r.text === 'Backup reply.'));
  assert.equal(a.apiMeter(), 0);
});

test('plans-3: both backup paths pin the target profile across default changes and continuation admission', async () => {
  for (const when of ['before', 'after']) {
    const a = account(), claude = a.connected('claude', 'Work'), first = a.connected('codex', 'Backup A'), second = a.connected('codex', 'Backup B'); a.choose(claude);
    db.prepare("UPDATE bots SET backup_plan='other_plan' WHERE id=?").run(a.bot.id);
    const job = acceptJob(a.bot.id, { type: 'user', text: `Pin backup ${when}` }), h = hold(a, 'claude', claude.id);
    const id = when === 'before'
      ? (assert.equal(backup.backupBeforeTurn({ userId: a.userId, botId: a.bot.id, jobId: job.id, hold: h }), true), job.id)
      : backup.backupAfterLimit({ userId: a.userId, botId: a.bot.id, jobId: job.id, hold: h, trigger: { type: 'user', text: `Pin backup ${when}` }, toolDispatched: false, replyShown: false, enqueue: t => acceptJob(a.bot.id, t).id })!;
    assert.equal(jobBinding(a.userId, a.bot.id, id)?.account_ref, first.id);
    pa.makeDefaultPlanAccount(a.userId, second.id);
    assert.equal(pa.runPlanAccount(a.userId, 'codex', a.bot.id, id)?.account?.id, first.id);
    const child = acceptJob(a.bot.id, { type: 'system', parentJobId: id, text: 'Continue backup' });
    assert.equal(jobBinding(a.userId, a.bot.id, child.id)?.account_ref, first.id);
    db.prepare("UPDATE agent_jobs SET state='running' WHERE id=?").run(id);
    assert.equal(pa.pinnedWork(a.userId, first).running, 1);
    assert.equal(pa.pinnedWork(a.userId, second).running, 0);
    // Execute through the real hosted runner, after the default changed, and inspect the isolated profile it used.
    await withUsage({ userId: a.userId, botId: a.bot.id, jobId: id, kind: 'chat' }, async () => {
      const response = await llmClient(60_000).responses.create({ model: 'codex/default', input: 'Pinned profile check', stream: true });
      for await (const _ of response as any) { /* drain */ }
    });
    const calls = fs.readFileSync(path.join(root, 'codex-calls.log'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    assert.ok(calls.at(-1).configDir.includes(`/accounts/${first.profileKey}/`));
    assert.ok(!calls.at(-1).configDir.includes(second.profileKey));
    assert.equal(a.apiMeter(), 0);
  }
});


test('verifier-2: legacy backup follows the active Mac runtime, while named profiles keep their location', async () => {
  const a = account(); selectCli(a.userId, 'claude');
  const signedIn = { installed: true, authenticated: true, subscription: true };
  const providers = { claude: { ...signedIn }, codex: { ...signedIn } };
  savePlanStatus(a.userId, providers);
  pa.ensureLegacyAccounts(a.userId);
  const legacy = pa.defaultPlanAccount(a.userId, 'codex')!;
  assert.equal(legacy.profileKey, pa.LEGACY_PROFILE_KEY);
  assert.equal(legacy.location, 'server');
  db.prepare("UPDATE bots SET backup_plan='other_plan' WHERE id=?").run(a.bot.id);
  const { attachCliSocket, cliRequest, disconnectCli, refreshCli } = await import('../server/src/cli/bridge.js');
  const server = createServer(); attachCliSocket(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const token = createCliPairing(a.userId); // fixture-only pairing also switches the current runtime to Mac
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/cli-bridge`);
  const generations: any[] = [];
  const welcome = new Promise<void>(resolve => ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'welcome') resolve();
    if (frame.method === 'status') ws.send(JSON.stringify({ id: frame.id, result: providers }));
    if (frame.method === 'generate') {
      generations.push(frame.params);
      ws.send(JSON.stringify({ id: frame.id, result: { text: 'Mac legacy reply.' } }));
    }
  }));
  try {
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', version: 1, token, codexExecOnly: true, planAccounts: true }));
    await welcome; await refreshCli(a.userId);
    const h = hold(a), job = acceptJob(a.bot.id, { type: 'user', text: 'Use Mac backup' });
    assert.equal(backup.backupBeforeTurn({ userId: a.userId, botId: a.bot.id, jobId: job.id, hold: h }), true);
    assert.equal(jobBinding(a.userId, a.bot.id, job.id)?.account_ref, legacy.id);
    assert.equal(pa.getPlanAccount(a.userId, legacy.id)?.location, 'server', 'migration metadata remains unchanged');
    const nextJob = acceptJob(a.bot.id, { type: 'user', text: 'Another request' });
    const decision = () => backup.decideBackup({ userId: a.userId, botId: a.bot.id, jobId: nextJob.id, hold: h, trigger: { type: 'user' } });
    providers.codex.authenticated = false; await refreshCli(a.userId);
    assert.equal((decision() as any).reason, 'other_plan_missing', 'current Mac status is authoritative');
    providers.codex.authenticated = true; await refreshCli(a.userId);
    const named = a.connected('codex', 'Server only'); pa.makeDefaultPlanAccount(a.userId, named.id);
    assert.equal((decision() as any).reason, 'other_plan_missing', 'a named server profile cannot run on Mac');
    const reply = await withUsage({ userId: a.userId, botId: a.bot.id, jobId: job.id, kind: 'chat' },
      () => cliRequest(a.userId, 'generate', { provider: 'codex', prompt: 'Pinned legacy check', model: 'default' }, 5000));
    assert.equal(reply.text, 'Mac legacy reply.');
    assert.equal(generations.length, 1);
    assert.equal(generations[0].provider, 'codex');
    assert.equal(generations[0].account, undefined, 'the captured legacy profile is used after the default changes');
    assert.equal(a.apiMeter(), 0);
  } finally {
    disconnectCli(a.userId); ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
