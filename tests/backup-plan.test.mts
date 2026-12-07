// S21: opt-in plan-to-plan backup, off by default (MPR-03.7, AC-03-3, D2). Flag backup_plan.
// Real agent loop and hosted CLI runner with two fake plan CLIs: Claude (tests/fixtures/limit-fake-claude.mjs) fails
// with its 5-hour rate_limit_event or replies; Codex (tests/fixtures/backup-fake-codex.mjs) is signed in or not and
// replies. The API meter is usage_events rows whose provider is not a plan CLI; it must stay 0 in every case.
// Run: npm run test:backup-plan
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-backup-plan-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
const claude = path.join(root, 'claude.mjs');
const codex = path.join(root, 'codex.mjs');
fs.copyFileSync(new URL('./fixtures/limit-fake-claude.mjs', import.meta.url), claude);
fs.copyFileSync(new URL('./fixtures/backup-fake-codex.mjs', import.meta.url), codex);
fs.chmodSync(claude, 0o755);
fs.chmodSync(codex, 0o755);
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: path.join(root, 'profiles'), SESSION_SECRET: 'backup-plan-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0', SWARM_CLI_CLAUDE_PATH: claude, SWARM_CLI_CODEX_PATH: codex,
});
mock.method(globalThis, 'fetch', async (input: unknown) => { throw new Error(`No external requests in backup plan tests: ${String(input)}`); });
mock.method(console, 'warn', () => {});
mock.method(console, 'error', () => {});

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const { modelsApi } = await import('../server/src/routes-models.js');
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { setOverride, FLAGS } = await import('../server/src/lib/flags.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { listRows } = await import('../server/src/store.js');
const { savePrivateKey } = await import('../server/src/providers/private-keys.js');
const { refreshHosted } = await import('../server/src/cli/hosted.js');
const { agentCli } = await import('../server/src/cli/catalog.js');
const { llmProvider } = await import('../server/src/lib/llm.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { recordPlanLimit } = await import('../server/src/providers/plan-holds.js');
const backup = await import('../server/src/providers/backup-plan.js');
const app = new Hono().route('/api', api).route('/api', modelsApi);
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const NY = 'America/New_York';
type Mode = 'off' | 'log' | 'on';

function setClaude(mode: 'limit' | 'ok', resetMs?: number) {
  fs.writeFileSync(path.join(root, 'case.json'), JSON.stringify({ mode, reply: 'Claude reply.', ...(resetMs ? { reset: Math.floor(resetMs / 1000) } : {}) }));
}
const setCodex = (signedIn: boolean) => fs.writeFileSync(path.join(root, 'codex.json'), JSON.stringify({ signedIn, reply: 'Codex reply.' }));
const lines = (file: string) => (fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const codexCallsWith = (text: string) => lines('codex-calls.log').filter((c: { input: string }) => c.input.includes(text)).length;
const claudeCallsWith = (text: string) => lines('calls.log').filter((c: { input: string }) => c.input.includes(text)).length;

let counter = 0;
async function account(o: { flag?: Mode; optIn?: boolean; codex?: boolean; waits?: 'on' | 'off'; apiKey?: boolean } = {}) {
  const userId = `usr_backup_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture account', Date.now(), NY);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(userId, userId, Date.now(), Date.now() + 3600_000, Date.now());
  selectCli(userId, 'claude');
  const bot = createBot(userId, { name: 'Scout', isPrimary: true });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  db.prepare('UPDATE bots SET model=? WHERE id=?').run('claude/default', bot.id);
  setOverride(userId, 'plan_limit_hold', 'on');
  setOverride(userId, 'bot_waits', o.waits ?? 'on');
  setOverride(userId, 'backup_plan', o.flag ?? 'off');
  if (o.apiKey) savePrivateKey(userId, 'direct', 'sk-fixture-not-a-real-key');
  setCodex(o.codex ?? true);
  await refreshHosted(userId);
  if (o.optIn) db.prepare("UPDATE bots SET backup_plan='other_plan' WHERE id=?").run(bot.id);
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api${url}`, { method, headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'http://localhost:5173' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const send = async (text: string) => { const r = await request('POST', `/bots/${bot.id}/messages`, { text }); assert.equal(r.status, 200, JSON.stringify(r.body)); await settleAgentJobs(); };
  const rows = () => listRows(bot.id, { limit: 500 }).map(r => ({ seq: r.seq, ...(r.body as any) }));
  const apiMeter = () => (db.prepare("SELECT count(*) n FROM usage_events WHERE user_id=? AND provider NOT LIKE '%-cli'").get(userId) as { n: number }).n;
  const meter = () => db.prepare('SELECT provider,job_id FROM usage_events WHERE user_id=? AND kind=? ORDER BY id').all(userId, 'chat') as { provider: string; job_id: string }[];
  const runs = () => db.prepare('SELECT * FROM backup_plan_runs WHERE user_id=? ORDER BY created_at,rowid').all(userId) as any[];
  const observations = () => db.prepare("SELECT kind,mode,decision,detail FROM gate_observations WHERE user_id=? AND flag='backup_plan' ORDER BY created_at,rowid").all(userId) as { kind: string; mode: string; decision: string; detail: string }[];
  const jobs = () => db.prepare('SELECT id,trigger FROM agent_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at,rowid').all(userId, bot.id) as { id: string; trigger: string }[];
  return { userId, bot, request, send, rows, apiMeter, meter, runs, observations, jobs };
}
const replies = (rows: any[]) => rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string);
const events = (rows: any[]) => rows.filter(r => r.type === 'event' && r.event === 'limit').map(r => r.text as string);
const limitNotices = (rows: any[]) => rows.filter(r => r.type === 'notice' && r.limit);
const userRows = (rows: any[]) => rows.filter(r => r.type === 'message' && r.role === 'user');
const BACKUP_COPY = /^Your Claude plan is at its limit until (tomorrow )?\d{1,2}:\d{2} [AP]M, so Scout used your Codex plan for this reply\.$/;

// ---------- copy ----------

test('the flag is registered and ships off', () => {
  assert.ok(Object.hasOwn(FLAGS, 'backup_plan'));
});

test('backup copy names the plan, the reset in the account zone (B5.1 forms) and the other plan', () => {
  const MON_10AM = Date.UTC(2026, 11, 7, 15, 0);
  assert.equal(backup.backupText('Scout', 'claude', 'codex', Date.UTC(2026, 11, 7, 20, 40), NY, MON_10AM), 'Your Claude plan is at its limit until 3:40 PM, so Scout used your Codex plan for this reply.');
  assert.equal(backup.backupText('Scout', 'codex', 'claude', Date.UTC(2026, 11, 8, 14, 0), NY, MON_10AM), 'Your Codex plan is at its limit until tomorrow 9:00 AM, so Scout used your Claude plan for this reply.');
  assert.equal(backup.backupText('Scout', 'claude', 'codex', Date.UTC(2026, 11, 7, 20, 40), 'Asia/Dubai', MON_10AM), 'Your Claude plan is at its limit until tomorrow 12:40 AM, so Scout used your Codex plan for this reply.');
  assert.equal(backup.backupText('Scout', 'claude', 'codex', null, NY, MON_10AM), 'Your Claude plan is at its limit, so Scout used your Codex plan for this reply.');
  assert.equal(backup.backupText(' ', 'claude', 'codex', null, NY, MON_10AM), 'Your Claude plan is at its limit, so This Bot used your Codex plan for this reply.');
  for (const text of [backup.backupText('Scout', 'claude', 'codex', null, NY, MON_10AM)]) assert.doesNotMatch(text, /[\u2013\u2014]/);
});

// ---------- integration ----------

test('flag on and opted in: a plan limit runs the request once on the other plan, says so, and never meters an API', async () => {
  const a = await account({ flag: 'on', optIn: true, apiKey: true });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Summarize the pricing pages.');
  const rows = a.rows();
  assert.deepEqual(replies(rows), ['Codex reply.']);
  assert.equal(codexCallsWith('Summarize the pricing pages.'), 1, 'the other plan answered once');
  assert.equal(userRows(rows).length, 1, 'no second message row');
  const [notice] = limitNotices(rows);
  assert.ok(notice, "S4's notice stays");
  assert.equal(notice.limit.status, 'dismissed', 'its Continue button is gone: the backup answered');
  assert.equal(events(rows).length, 1);
  assert.match(events(rows)[0], BACKUP_COPY);
  const [run] = a.runs();
  assert.equal(run.reason, 'plan_limit');
  assert.equal(run.from_provider, 'claude');
  assert.equal(run.to_provider, 'codex');
  assert.equal(run.window, 'five_hour');
  // Meter: the backup job's usage is on the Codex plan; no API row even though the account has an API key.
  assert.deepEqual(a.meter().filter(m => m.job_id === run.job_id).map(m => m.provider), ['codex-cli']);
  assert.equal(a.apiMeter(), 0);
  const usage = backup.backupUsage(a.userId, { botId: a.bot.id });
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0].providers, ['codex-cli']);
  assert.equal(usage[0].requests, 1);
  assert.equal(usage[0].reason, 'plan_limit');
  assert.ok(a.observations().some(o => o.decision === 'switch' && o.mode === 'on'));
  // Outside the backup run, the Bot is on its own plan again.
  assert.equal(agentCli(a.userId, a.bot.id), 'claude');
});

test('flag on and opted in: during an active hold the message runs on the other plan at once, and the composer is not paused', async () => {
  const a = await account({ flag: 'on', optIn: true });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Draft the weekly update.');
  assert.equal(a.runs().length, 1);
  const claudeBefore = lines('calls.log').length;
  assert.equal((await a.request('GET', `/bots/${a.bot.id}/limit`)).body.paused, false, 'the other plan answers, nothing waits');
  await a.send('Also check the FAQ page.');
  assert.equal(lines('calls.log').length, claudeBefore, 'no call reached the held plan');
  assert.equal(codexCallsWith('Also check the FAQ page.'), 1);
  assert.equal(a.runs().length, 2);
  assert.equal(a.runs()[1].reason, 'plan_hold');
  assert.equal(a.runs()[1].from_job_id, a.runs()[1].job_id, 'the request itself was pinned to the other plan');
  assert.equal(db.prepare("SELECT count(*) n FROM bot_waits WHERE user_id=? AND status='waiting'").get(a.userId)!.n, 0, 'nothing held');
  assert.deepEqual(replies(a.rows()), ['Codex reply.', 'Codex reply.']);
  assert.equal(events(a.rows()).length, 2);
  for (const text of events(a.rows())) assert.match(text, BACKUP_COPY);
  assert.equal(a.apiMeter(), 0);
});

test('setting off (Wait for reset) waits, even with the flag on and the other plan ready', async () => {
  const a = await account({ flag: 'on', optIn: false });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Plan the offsite.');
  assert.equal(codexCallsWith('Plan the offsite.'), 0);
  assert.equal(a.runs().length, 0);
  const [notice] = limitNotices(a.rows());
  assert.equal(notice.limit.actions, true, "S4's Continue when it resets is offered as on main");
  assert.equal(notice.limit.status, undefined);
  assert.deepEqual(replies(a.rows()), []);
  assert.deepEqual(events(a.rows()), []);
  await a.send('And book the venue.');
  assert.equal(codexCallsWith('And book the venue.'), 0, 'held for the reset');
  assert.equal(db.prepare("SELECT count(*) n FROM bot_waits WHERE user_id=? AND status='waiting'").get(a.userId)!.n, 1);
  assert.ok(a.observations().every(o => o.decision === 'wait'));
  assert.ok(a.observations().some(o => JSON.parse(o.detail).reason === 'not_opted_in'));
  assert.equal(a.apiMeter(), 0);
});

test('a missing other plan does not fall back, and never to the API key', async () => {
  const a = await account({ flag: 'on', optIn: true, codex: false, apiKey: true });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Check the invoices.');
  assert.equal(codexCallsWith('Check the invoices.'), 0);
  assert.equal(a.runs().length, 0);
  assert.deepEqual(replies(a.rows()), []);
  const [notice] = limitNotices(a.rows());
  assert.match(notice.text, /No API fallback was used\.$/);
  assert.equal(notice.limit.actions, true);
  assert.ok(a.observations().some(o => o.decision === 'wait' && JSON.parse(o.detail).reason === 'other_plan_missing'));
  assert.equal(a.apiMeter(), 0, 'the API meter stays at 0');
  assert.equal(a.meter().length, 0);
});

test('flag off equals main: opted in, other plan ready, still waits; nothing is observed or written', async () => {
  for (const flag of [undefined, 'off'] as const) {
    const a = await account({ flag, optIn: true });
    setClaude('limit', Date.now() + 2 * 3600_000);
    await a.send(`Write the brief ${flag}.`);
    assert.equal(codexCallsWith(`Write the brief ${flag}.`), 0);
    assert.equal(a.runs().length, 0);
    assert.equal(a.observations().length, 0);
    assert.equal(limitNotices(a.rows())[0].limit.actions, true);
    assert.deepEqual(events(a.rows()), []);
    assert.deepEqual((await a.request('GET', `/bots/${a.bot.id}/backup-plan`)).body, { enabled: false });
    assert.equal((await a.request('PUT', `/bots/${a.bot.id}/backup-plan`, { choice: 'wait' })).status, 404);
    assert.equal(a.apiMeter(), 0);
  }
});

test('flag log computes and observes, never switches', async () => {
  const a = await account({ flag: 'log', optIn: true });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Sort the inbox.');
  assert.equal(codexCallsWith('Sort the inbox.'), 0);
  assert.equal(a.runs().length, 0);
  assert.deepEqual(replies(a.rows()), []);
  assert.equal(limitNotices(a.rows())[0].limit.actions, true);
  await a.send('And archive the old threads.');
  assert.equal(codexCallsWith('And archive the old threads.'), 0);
  const obs = a.observations();
  assert.deepEqual(obs.map(o => [o.kind, o.mode, o.decision]), [['plan_limit', 'log', 'would_switch'], ['plan_hold', 'log', 'would_switch']]);
  assert.equal((await a.request('GET', `/bots/${a.bot.id}/limit`)).body.paused, true, 'the composer pauses as on main');
  assert.deepEqual((await a.request('GET', `/bots/${a.bot.id}/backup-plan`)).body, { enabled: false });
  assert.equal(a.apiMeter(), 0);
});

test('a backup run that hits the other plan\'s limit does not back up again', async () => {
  const a = await account({ flag: 'on', optIn: true });
  // Codex is held too: the decision waits.
  const hold = recordPlanLimit({ userId: a.userId, provider: 'codex-cli', error: Object.assign(new Error('Usage limit'), { code: 'rate_limit', resetsAt: Date.now() + 3600_000, window: '5h' }) });
  assert.ok(hold);
  setClaude('limit', Date.now() + 2 * 3600_000);
  await a.send('Count the signups.');
  assert.equal(codexCallsWith('Count the signups.'), 0);
  assert.equal(a.runs().length, 0);
  assert.ok(a.observations().some(o => JSON.parse(o.detail).reason === 'other_plan_held'));
  // A backup job itself is never backed up.
  const b = await account({ flag: 'on', optIn: true });
  setClaude('limit', Date.now() + 2 * 3600_000);
  await b.send('Tidy the docs.');
  const run = b.runs()[0];
  const decision = backup.decideBackup({ userId: b.userId, botId: b.bot.id, jobId: run.job_id, hold: { provider: 'claude' }, trigger: { type: 'user' } });
  assert.deepEqual([decision.switch, !decision.switch && decision.reason], [false, 'backup_run']);
});

test('decision: only a person\'s own request with no tool run and no reply shown', async () => {
  const a = await account({ flag: 'on', optIn: true });
  const base = { userId: a.userId, botId: a.bot.id, jobId: 'job_none', hold: { provider: 'claude' as const }, trigger: { type: 'user' } };
  assert.equal(backup.decideBackup(base).switch, true);
  const reason = (d: ReturnType<typeof backup.decideBackup>) => (d.switch ? 'switch' : d.reason);
  assert.equal(reason(backup.decideBackup({ ...base, toolDispatched: true })), 'tool_dispatched');
  assert.equal(reason(backup.decideBackup({ ...base, replyShown: true })), 'reply_shown');
  assert.equal(reason(backup.decideBackup({ ...base, trigger: { type: 'routine' } })), 'not_own_request');
  assert.equal(reason(backup.decideBackup({ ...base, trigger: { type: 'user', roomId: 'room_1' } })), 'not_own_request');
  assert.equal(reason(backup.decideBackup({ ...base, trigger: { type: 'wait' } })), 'not_own_request');
  assert.equal(reason(backup.decideBackup({ ...base, hold: { provider: 'openrouter' as any } })), 'not_plan');
  // The target is always a plan: never 'direct' or 'openrouter'.
  const d = backup.decideBackup(base);
  assert.ok(d.switch && (d.to === 'codex' || d.to === 'claude'));
  // A pinned backup job runs on the plan CLI provider; outside the flag it is not read at all.
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES('job_pinned',?,?,'{\"type\":\"user\",\"text\":\"x\"}','queued',?)").run(a.userId, a.bot.id, Date.now());
  db.prepare("INSERT INTO backup_plan_runs(id,user_id,bot_id,from_job_id,job_id,from_provider,to_provider,reason,created_at) VALUES('bkp_t',?,?,'job_from','job_pinned','claude','codex','plan_limit',?)").run(a.userId, a.bot.id, Date.now());
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES('job_child',?,?,'{\"type\":\"resume\",\"parentJobId\":\"job_pinned\"}','queued',?)").run(a.userId, a.bot.id, Date.now());
  const inJob = (jobId: string) => withUsage({ userId: a.userId, botId: a.bot.id, jobId, kind: 'chat' }, () => llmProvider());
  assert.equal(inJob('job_pinned'), 'codex-cli');
  assert.equal(inJob('job_child'), 'codex-cli', 'a continuation (approval resume) stays on the backup plan');
  setOverride(a.userId, 'backup_plan', 'off');
  assert.equal(inJob('job_pinned'), 'claude-cli', 'flag off: main');
  setOverride(a.userId, 'backup_plan', 'log');
  assert.equal(inJob('job_pinned'), 'claude-cli', 'flag log: main');
});

test('Bot settings: the choice is per Bot, defaults to Wait for reset, and names the other plan', async () => {
  const a = await account({ flag: 'on' });
  const other = createBot(a.userId, { name: 'Ada' });
  const view = (await a.request('GET', `/bots/${a.bot.id}/backup-plan`)).body;
  assert.equal(view.enabled, true);
  assert.equal(view.choice, 'wait');
  assert.deepEqual(view.options.map((o: any) => o.label), ['Wait for reset', 'Use my other plan']);
  assert.equal(view.plan, 'claude');
  assert.equal(view.other, 'codex');
  assert.equal(view.detail, 'Uses your Codex plan while your Claude plan is at its limit. Never an API key.');
  assert.equal((await a.request('PUT', `/bots/${a.bot.id}/backup-plan`, { choice: 'api' })).status, 400);
  const saved = await a.request('PUT', `/bots/${a.bot.id}/backup-plan`, { choice: 'other_plan' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.choice, 'other_plan');
  assert.equal(backup.botBackupChoice(a.userId, a.bot.id), 'other_plan');
  assert.equal(backup.botBackupChoice(a.userId, other.id), 'wait', 'per Bot');
  // Another account cannot read or change it.
  const b = await account({ flag: 'on' });
  assert.equal((await b.request('GET', `/bots/${a.bot.id}/backup-plan`)).status, 404);
  assert.equal((await b.request('PUT', `/bots/${a.bot.id}/backup-plan`, { choice: 'wait' })).status, 404);
  // Without the other plan the detail says to connect it.
  const c = await account({ flag: 'on', codex: false });
  assert.equal((await c.request('GET', `/bots/${c.bot.id}/backup-plan`)).body.detail, 'Connect your Codex plan to use it while your Claude plan is at its limit.');
  for (const text of [view.detail, ...view.options.map((o: any) => o.label)]) assert.doesNotMatch(text, /[\u2013\u2014]/);
});

test('with S16 per_bot_binding and S22 multi_plan_accounts on, the backup job still runs on the other plan', async () => {
  for (const flags of [{ per_bot_binding: 'on' }, { multi_plan_accounts: 'on' }, { per_bot_binding: 'on', multi_plan_accounts: 'on' }] as const) {
    const a = await account({ flag: 'on', optIn: true });
    for (const [name, mode] of Object.entries(flags)) setOverride(a.userId, name as 'per_bot_binding', mode);
    setClaude('limit', Date.now() + 2 * 3600_000);
    const text = `Review the roadmap ${Object.keys(flags).join(' ')}.`;
    await a.send(text);
    assert.equal(codexCallsWith(text), 1, JSON.stringify(flags));
    assert.deepEqual(replies(a.rows()), ['Codex reply.'], JSON.stringify(flags));
    assert.match(events(a.rows())[0], BACKUP_COPY);
    const [run] = a.runs();
    assert.deepEqual(a.meter().filter(m => m.job_id === run.job_id).map(m => m.provider), ['codex-cli']);
    assert.equal(a.apiMeter(), 0);
  }
});
