// S16: per-bot billing and a binding pinned per run (MPR-03.5, MPR-03.6, B11.1 to B11.3). Flag per_bot_binding.
// Real agent loop with a fake Claude CLI (tests/fixtures/binding-fake-claude.mjs) for plan runs and a local Responses
// server for API runs. No external requests.
// Run: npm run test:per-bot-binding
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { after, mock, test } from 'node:test';

import { FLAG_METADATA } from '../server/src/lib/flag-metadata.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-per-bot-binding-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
// These cases isolate their named gates; account overrides below enable each tested feature.
for (const { feature } of FLAG_METADATA.productFlags) process.env[`SWARM_FLAG_${feature.toUpperCase()}`] = 'off';
const fake = path.join(root, 'claude.mjs');
fs.copyFileSync(new URL('./fixtures/binding-fake-claude.mjs', import.meta.url), fake);
fs.chmodSync(fake, 0o755);

// The API provider: a Responses endpoint on 127.0.0.1. 'tool-then-reply' answers the first request with a tool call.
type ApiRequest = { model: string; text: string; hasToolOutput: boolean };
const apiRequests: ApiRequest[] = [];
let onApiRequest: ((r: ApiRequest) => void) | undefined;
const apiServer = http.createServer(async (req, res) => {
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fixture-api-model' }] })); }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const text = JSON.stringify(body.input.findLast((item: any) => item.role === 'user')?.content ?? '');
  const request = { model: body.model, text, hasToolOutput: body.input.some((item: any) => item.type === 'function_call_output') };
  apiRequests.push(request);
  onApiRequest?.(request);
  const usage = { input_tokens: 12, output_tokens: 3 };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  if (/tool-then-reply/.test(text) && !request.hasToolOutput) {
    const call = { type: 'function_call', call_id: 'binding-tool', name: 'list_app_connections', arguments: '{}' };
    event({ type: 'response.output_item.done', item: call });
    event({ type: 'response.completed', response: { output: [call], usage } });
    return res.end();
  }
  const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'API reply.' }] };
  event({ type: 'response.output_text.delta', delta: 'API reply.' });
  event({ type: 'response.output_item.done', item });
  event({ type: 'response.completed', response: { output: [item], usage } });
  res.end();
});
apiServer.listen(0, '127.0.0.1'); await once(apiServer, 'listening');
const apiBase = `http://127.0.0.1:${(apiServer.address() as any).port}/v1`;

Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: path.join(root, 'profiles'), SESSION_SECRET: 'per-bot-binding-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: 'fixture-direct-key', DIRECT_BASE_URL: apiBase, DIRECT_MODEL: 'fixture-api-model', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct',
  INKBOX_TUNNEL: '0', SWARM_CLI_CLAUDE_PATH: fake,
});
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (url.startsWith(apiBase)) return realFetch(input, init);
  throw new Error(`No external requests in per-bot binding tests: ${url}`);
});
mock.method(console, 'warn', () => {});

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const { modelsApi } = await import('../server/src/routes-models.js');
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { acceptJob } = await import('../server/src/agent/jobs.js');
const { agentCli, accountAgentCli, connectedCliProviders } = await import('../server/src/cli/catalog.js');
const { refreshHosted } = await import('../server/src/cli/hosted.js');
const { llmProvider, modelFor } = await import('../server/src/lib/llm.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { reserveRoutineRun } = await import('../server/src/deliverables/runs.js');
const { listRows } = await import('../server/src/store.js');
const binding = await import('../server/src/agent/binding.js');
// Mounted as tenant-app.ts mounts them: api first, then modelsApi.
const app = new Hono().route('/api', api).route('/api', modelsApi);
after(async () => {
  await settleAgentJobs(); mock.restoreAll(); db.close();
  apiServer.closeAllConnections(); await new Promise<void>(resolve => apiServer.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

type Mode = 'ok' | 'signedout';
const setCase = (mode: Mode) => fs.writeFileSync(path.join(root, 'case.json'), JSON.stringify({ mode, reply: 'Plan reply.' }));
setCase('ok');
const claudeCalls = (): { mode: Mode; input: string }[] => {
  const file = path.join(root, 'calls.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
};

let counter = 0;
function account(o: { flag?: 'on' | 'log' | 'off'; plan?: 'claude' | null } = {}) {
  const userId = `usr_binding_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture account', Date.now(), 'UTC');
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(userId, userId, Date.now(), Date.now() + 3600_000, Date.now());
  if (o.plan !== null) selectCli(userId, o.plan ?? 'claude');
  setOverride(userId, 'per_bot_binding', o.flag ?? 'off');
  const bot = (name: string, primary = false) => {
    const b = createBot(userId, { name, isPrimary: primary });
    db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
    db.prepare('UPDATE bots SET model=?,effort=? WHERE id=?').run(o.plan === null ? null : 'claude/default', 'high', b.id);
    return b;
  };
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api${url}`, { method, headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'http://localhost:5173' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const send = async (botId: string, text: string) => { const r = await request('POST', `/bots/${botId}/messages`, { text }); assert.equal(r.status, 200, JSON.stringify(r.body)); await settleAgentJobs(); };
  const meter = (botId: string) => db.prepare('SELECT provider,key_kind,model,job_id FROM usage_events WHERE user_id=? AND bot_id=? AND kind=? ORDER BY id').all(userId, botId, 'chat') as { provider: string; key_kind: string; model: string; job_id: string }[];
  const jobs = (botId: string) => db.prepare('SELECT id,binding FROM agent_jobs WHERE user_id=? AND bot_id=? ORDER BY created_at,rowid').all(userId, botId) as { id: string; binding: string | null }[];
  return { userId, bot, request, send, meter, jobs };
}
const parse = (raw: string | null) => (raw ? JSON.parse(raw) : null);
const inRun = <T>(userId: string, botId: string, jobId: string, fn: () => T) => withUsage({ userId, botId, jobId, kind: 'chat' }, fn);

// ---------- copy (B11.1 to B11.3), full strings ----------

test('B11.1 to B11.3 copy', () => {
  assert.equal(binding.accountDefaultLabel('claude'), 'Account default (Claude plan)');
  assert.equal(binding.accountDefaultLabel('codex'), 'Account default (Codex plan)');
  assert.deepEqual(Object.values(binding.CHOICE_LABEL), ['Claude plan', 'Codex plan', 'API (OpenRouter)']);
  assert.equal(binding.modelEffortText('Opus 5.5', 'High'), 'Model: Opus 5.5. Effort: High.');
  assert.equal(binding.blockedText('Scout', 'claude'), 'Scout runs on your Claude plan, which is signed out. Sign in again, or switch Scout to another AI.');
  assert.equal(binding.resumedText('claude', 'Opus 5.5'), 'Resumed on your Claude plan with Opus 5.5, as before.');
});

// ---------- resolution table ----------

test('resolution table: the Bot choice against the account default', () => {
  const plan = account({ flag: 'on' });
  const apiAccount = account({ flag: 'on', plan: null });
  const rows: { a: ReturnType<typeof account>; choice: 'plan_claude' | 'plan_codex' | 'api' | null; provider: string; billing: 'plan' | 'api'; ref: string | null; cli: 'claude' | 'codex' | null }[] = [
    { a: plan, choice: null, provider: 'claude', billing: 'plan', ref: 'default', cli: 'claude' },
    { a: plan, choice: 'plan_claude', provider: 'claude', billing: 'plan', ref: 'default', cli: 'claude' },
    { a: plan, choice: 'plan_codex', provider: 'codex', billing: 'plan', ref: 'default', cli: 'codex' },
    { a: plan, choice: 'api', provider: 'direct', billing: 'api', ref: null, cli: null },
    { a: apiAccount, choice: null, provider: 'direct', billing: 'api', ref: null, cli: null },
    { a: apiAccount, choice: 'plan_claude', provider: 'claude', billing: 'plan', ref: 'default', cli: 'claude' },
    { a: apiAccount, choice: 'api', provider: 'direct', billing: 'api', ref: null, cli: null },
  ];
  for (const [i, row] of rows.entries()) {
    const b = row.a.bot(`Bot ${i}`);
    binding.setBotBilling(row.a.userId, b.id, row.choice);
    db.prepare('UPDATE bots SET fast=1 WHERE id=?').run(b.id);
    const r = binding.resolveBinding(row.a.userId, b.id, accountAgentCli)!;
    assert.deepEqual({ provider: r.provider, billing: r.billing, account_ref: r.account_ref, choice: r.choice }, { provider: row.provider, billing: row.billing, account_ref: row.ref, choice: row.choice }, `row ${i}`);
    assert.equal(r.effort, 'high'); assert.equal(r.fast, true);
    // Outside a run, agentCli applies the Bot's choice; the account default keeps the account rule.
    assert.equal(agentCli(row.a.userId, b.id), row.cli, `agentCli row ${i}`);
  }
});

test('flag off: no binding is written or read, and the routes show no UI', async () => {
  const a = account();
  const b = a.bot('Scout', true);
  binding.setBotBilling(a.userId, b.id, 'api');
  assert.equal(agentCli(a.userId, b.id), 'claude', 'the Bot choice is ignored with the flag off');
  const job = acceptJob(b.id, { type: 'system', text: 'x', audience: 'internal' });
  assert.equal(a.jobs(b.id).find(j => j.id === job.id)!.binding, null);
  assert.deepEqual((await a.request('GET', `/bots/${b.id}/binding`)).body, { enabled: false });
  assert.equal((await a.request('PUT', `/bots/${b.id}/binding`, { billing: 'api' })).status, 404);
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(job.id);
});

test('flag log: the binding is written and observed, never read', () => {
  const a = account({ flag: 'log' });
  const b = a.bot('Scout', true);
  binding.setBotBilling(a.userId, b.id, 'api');
  const job = acceptJob(b.id, { type: 'system', text: 'x', audience: 'internal' });
  assert.equal(parse(a.jobs(b.id).find(j => j.id === job.id)!.binding).billing, 'api');
  assert.equal(inRun(a.userId, b.id, job.id, () => agentCli(a.userId, b.id)), 'claude', 'log mode never acts');
  const obs = db.prepare("SELECT decision FROM gate_observations WHERE user_id=? AND flag='per_bot_binding' AND job_id=?").get(a.userId, job.id) as { decision: string };
  assert.equal(obs.decision, 'differs');
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(job.id);
});

// ---------- pinned per run ----------

test('a settings change after admission does not change the admitted run (provider, billing, model, effort)', async () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  const job = acceptJob(b.id, { type: 'system', text: 'x', audience: 'internal' });
  // Settings change mid-run: API billing, another model and effort.
  assert.equal((await a.request('PUT', `/bots/${b.id}/binding`, { billing: 'api' })).status, 200);
  db.prepare('UPDATE bots SET model=?,effort=? WHERE id=?').run('fixture-api-model', 'low', b.id);
  inRun(a.userId, b.id, job.id, () => {
    assert.equal(agentCli(a.userId, b.id), 'claude');
    assert.equal(llmProvider(), 'claude-cli');
    const bot = binding.pinnedBot(db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any, job.id);
    assert.equal(bot.model, 'claude/default'); assert.equal(bot.effort, 'high');
    assert.equal(modelFor(bot.model), 'claude/default');
  });
  // A new run takes the new choice.
  const next = acceptJob(b.id, { type: 'system', text: 'y', audience: 'internal' });
  inRun(a.userId, b.id, next.id, () => assert.equal(llmProvider(), 'direct'));
  // A continuation of the first run keeps its binding.
  const child = acceptJob(b.id, { type: 'system', text: 'z', audience: 'internal', parentJobId: job.id });
  inRun(a.userId, b.id, child.id, () => assert.equal(llmProvider(), 'claude-cli'));
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id IN (?,?,?)").run(job.id, next.id, child.id);
});

test('mid-run change in a real run: every model call of the run stays on its admitted billing', async () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  binding.setBotBilling(a.userId, b.id, 'api');
  db.prepare('UPDATE bots SET model=NULL WHERE id=?').run(b.id);
  const claudeBefore = claudeCalls().length, apiBefore = apiRequests.length;
  // While the first model request is answered, the person switches Scout to the Claude plan.
  onApiRequest = () => { binding.setBotBilling(a.userId, b.id, 'plan_claude'); db.prepare('UPDATE bots SET model=? WHERE id=?').run('claude/default', b.id); onApiRequest = undefined; };
  await a.send(b.id, 'tool-then-reply please');
  const sent = apiRequests.slice(apiBefore);
  assert.equal(sent.length, 2, 'the tool call and the reply both went to the API');
  assert.ok(sent[1].hasToolOutput);
  assert.deepEqual(sent.map(r => r.model), ['fixture-api-model', 'fixture-api-model']);
  assert.equal(claudeCalls().length, claudeBefore, 'no plan call inside the API run');
  const meter = a.meter(b.id);
  assert.deepEqual(meter.map(m => m.provider), ['direct', 'direct']);
  assert.ok(listRows(b.id).some(r => r.body.type === 'message' && r.body.role === 'assistant' && r.body.text === 'API reply.'));
  // The next run uses the new choice.
  await a.send(b.id, 'hello again');
  assert.equal(claudeCalls().length, claudeBefore + 1);
  assert.equal(a.meter(b.id).at(-1)!.provider, 'claude-cli');
});

test('two Bots, one on the plan and one on API: meter rows match each binding', async () => {
  const a = account({ flag: 'on' });
  const planBot = a.bot('Planner', true), apiBot = a.bot('Coster');
  binding.setBotBilling(a.userId, apiBot.id, 'api');
  const claudeBefore = claudeCalls().length, apiBefore = apiRequests.length;
  await a.send(planBot.id, 'plan bot question');
  await a.send(apiBot.id, 'api bot question');
  assert.equal(claudeCalls().length - claudeBefore, 1);
  assert.equal(apiRequests.length - apiBefore, 1);
  const planMeter = a.meter(planBot.id), apiMeter = a.meter(apiBot.id);
  assert.equal(planMeter.length, 1); assert.equal(apiMeter.length, 1);
  assert.equal(planMeter[0].provider, 'claude-cli'); assert.equal(planMeter[0].key_kind, 'subscription');
  assert.equal(apiMeter[0].provider, 'direct'); assert.notEqual(apiMeter[0].key_kind, 'subscription');
  for (const [bot, row] of [[planBot, planMeter[0]], [apiBot, apiMeter[0]]] as const) {
    const pinned = parse(a.jobs(bot.id).find(j => j.id === row.job_id)!.binding);
    assert.equal(pinned.billing === 'plan', row.provider.endsWith('-cli'), bot.name);
    assert.equal(row.provider, pinned.billing === 'plan' ? `${pinned.provider}-cli` : pinned.provider);
  }
});

test('a routine run pins its binding at reservation and its job inherits it', () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES ('rt_binding',?,?,?,?,1,?)").run(b.id, 'Daily', 'Do it', '0 9 * * *', Date.now());
  const run = db.transaction(() => reserveRoutineRun({ userId: a.userId, botId: b.id, routineId: 'rt_binding', name: 'Daily', kind: 'manual', fireKey: 'manual:binding' }))();
  const pinned = parse((db.prepare('SELECT binding FROM routine_executions WHERE id=?').get(run.run.id) as any).binding);
  assert.equal(pinned.billing, 'plan');
  binding.setBotBilling(a.userId, b.id, 'api');
  const job = acceptJob(b.id, { type: 'routine', routineId: 'rt_binding', routineRunId: run.run.id, name: 'Daily', prompt: 'Do it' });
  assert.equal(parse(a.jobs(b.id).find(j => j.id === job.id)!.binding).billing, 'plan');
  inRun(a.userId, b.id, job.id, () => assert.equal(llmProvider(), 'claude-cli'));
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(job.id);
  db.prepare("UPDATE routine_executions SET status='cancelled' WHERE id=?").run(run.run.id);
});

// ---------- routes, B11.2 and B11.3 ----------

test('GET and PUT /bots/:id/binding: options, model and effort, and validation', async () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  const view = (await a.request('GET', `/bots/${b.id}/binding`)).body;
  assert.equal(view.enabled, true);
  assert.equal(view.billing, null);
  assert.deepEqual(view.options.map((o: any) => o.label), ['Account default (Claude plan)', 'Claude plan', 'Codex plan', 'API (OpenRouter)']);
  assert.match(view.detail, /^Model: .+\. Effort: High\.$/);
  const apiView = (await a.request('PUT', `/bots/${b.id}/binding`, { billing: 'api' })).body;
  assert.equal(apiView.billing, 'api');
  assert.equal(apiView.runsOn.billing, 'api');
  assert.equal(apiView.detail, 'Model: fixture-api-model. Effort: High.');
  assert.equal(apiView.blocked, null);
  assert.equal((await a.request('PUT', `/bots/${b.id}/binding`, { billing: 'plan' })).status, 400);
  assert.equal((await a.request('PUT', `/bots/${b.id}/binding`, {})).status, 400);
  // Another account's Bot is not found.
  const other = account({ flag: 'on' });
  assert.equal((await other.request('GET', `/bots/${b.id}/binding`)).status, 404);
  assert.equal((await other.request('PUT', `/bots/${b.id}/binding`, { billing: null })).status, 404);
});

test('B11.2: a Bot on a signed out plan shows the blocked copy', async () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  const view = (await a.request('PUT', `/bots/${b.id}/binding`, { billing: 'plan_codex' })).body;
  assert.equal(view.runsOn.plan, 'codex');
  assert.deepEqual(view.blocked, { plan: 'codex', text: 'Scout runs on your Codex plan, which is signed out. Sign in again, or switch Scout to another AI.' });
});

test('B11.3: after a signed out run, the next run on the same plan says it resumed, once', async () => {
  const a = account({ flag: 'on' });
  const b = a.bot('Scout', true);
  binding.setBotBilling(a.userId, b.id, 'plan_claude');
  setCase('signedout');
  await a.send(b.id, 'first try');
  const failed = a.jobs(b.id).at(-1)!;
  assert.equal(parse(failed.binding).blocked, true, 'the signed out run is marked');
  // The fix: the person signs in again, so the status check sees the plan signed in.
  setCase('ok');
  await refreshHosted(a.userId);
  assert.deepEqual(connectedCliProviders(a.userId), ['claude']);
  await a.send(b.id, 'second try');
  await a.send(b.id, 'third try');
  const resumed = listRows(b.id, { limit: 200 }).filter(r => r.body.type === 'notice' && /^Resumed on your/.test((r.body as any).text));
  assert.equal(resumed.length, 1);
  assert.equal((resumed[0].body as any).text, `Resumed on your Claude plan with ${binding.planModelName(a.userId, 'claude', 'claude/default')}, as before.`);
  assert.match((resumed[0].body as any).text, /^Resumed on your Claude plan with .+, as before\.$/);
  assert.equal(parse(failed.binding).blocked, true);
  assert.equal(parse(a.jobs(b.id).find(j => j.id === failed.id)!.binding).resumed, true);
});
