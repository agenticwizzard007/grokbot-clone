import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { Hono } from 'hono';
import { BadRequestError, InternalServerError } from '@composio/client';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-noauth-connect-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'noauth-connect-test-only',
  SWARM_ROLE: 'standalone', NODE_ENV: 'test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  COMPOSIO_ORG_ID: '', COMPOSIO_PROJECT_ID: '', ADMIN_EMAILS: '', ADMIN_PHONES: '', INKBOX_TUNNEL: '0',
  APP_URL: 'https://app.example.test', SERVER_URL: 'https://app.example.test',
  LLM_PROVIDER: 'direct', DIRECT_API_KEY: 'mock-model-key', DIRECT_BASE_URL: 'https://model.example.test/v1',
  DIRECT_MODEL: 'mock-noauth-model', OPENROUTER_API_KEY: '',
});
const CATALOG = [
  { slug: 'hackernews', name: 'Hacker News', no_auth: true },
  { slug: 'weathermap', name: 'Weather Map', no_auth: false },
  { slug: 'gmail', name: 'Gmail', no_auth: false },
];
mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'registry.npmjs.org') return Response.json({ version: '0.28.0' });
  if (url.hostname === 'telemetry.composio.dev') return Response.json({});
  if (url.hostname === 'backend.composio.dev' && url.pathname.endsWith('/toolkits')) {
    return Response.json({ items: CATALOG.map(t => ({ ...t, meta: { categories: [] } })) });
  }
  throw new Error(`No live provider or model calls are permitted: ${url.hostname}`);
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { createBot } = await import('../server/src/bots.js');
const { appendRow, getRow } = await import('../server/src/store.js');
const { setEnvOverride } = await import('../server/src/env.js');
const { composio, enableNoAuthToolkit, enabledNoAuthToolkits, executeComposio, isToolkitNoAuthError } = await import('../server/src/composio.js');
const { activeAppAccount, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { requestAppConnection } = await import('../server/src/agent/app-connections.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { hub } = await import('../server/src/lib/hub.js');
const { api } = await import('../server/src/routes.js');
const app = new Hono().route('/api', api);
for (const id of ['owner', 'other']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(id, id, Date.now(), Date.now() + 3600_000);
}
let modelCalls = 0;
mock.method(llmClient(360_000).responses, 'create', async () => {
  modelCalls++;
  const text = `Completed fixture work ${modelCalls}.`;
  const message = { id: `mock-noauth-message-${modelCalls}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  return (async function* () {
    yield { type: 'response.output_text.delta', delta: text };
    yield { type: 'response.output_item.done', item: message };
    yield { type: 'response.completed', response: { id: `mock-noauth-response-${modelCalls}`, output: [message], status: 'completed' } };
  })();
});

const noAuthBody = { slug: 'ToolRouterV2_ToolkitsIsNoAuth', code: 4326, message: 'Toolkit weathermap does not require authentication.', status: 400 };
let bot: any, sequence = 0, authorizations: string[] = [];
let client: ReturnType<typeof composio>;
let authorizeHook: ((toolkit: string) => Promise<any>) | undefined;
beforeEach(async () => {
  await settleAgentJobs();
  db.exec('DELETE FROM bots; DELETE FROM composio_sessions; DELETE FROM noauth_toolkits');
  bot = createBot('owner', { name: 'No-auth worker', isPrimary: true });
  authorizations = []; modelCalls = 0; authorizeHook = undefined;
  setEnvOverride('COMPOSIO_API_KEY', `noauth-project-${++sequence}`);
  client = composio();
  mock.method(client, 'create', async (userId: string) => ({ sessionId: `noauth-session-${sequence}-${userId}`, authorize: async (toolkit: string) => {
    authorizations.push(toolkit);
    if (authorizeHook) return authorizeHook(toolkit);
    return { id: `authorized-${authorizations.length}`, redirectUrl: 'https://connect.example.test/SECRET-OAUTH-URL' };
  } }));
  mock.method(client.connectedAccounts, 'list', async () => ({ items: [], nextCursor: null }));
});
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const card = (toolkit: string, toolkitName: string, extra: Record<string, any> = {}) => appendRow(bot.id, 'card', {
  type: 'card', card: 'connect', toolkit, toolkitName, reason: 'Read the front page', status: 'pending', ...extra,
} as any);
const bodyAt = (seq: number): any => getRow(bot.id, seq)?.body;
const jobs = () => db.prepare('SELECT * FROM agent_jobs ORDER BY rowid').all() as any[];
const postConnect = (toolkit: string, row: any) => app.request(`/api/apps/${toolkit}/connect`, {
  method: 'POST', body: JSON.stringify({ botId: row.botId, seq: row.seq }),
  headers: { cookie: 'swarm_session=owner', 'content-type': 'application/json' },
});
const watchConnections = () => {
  const events: unknown[] = [];
  const stop = hub.subscribe('owner', event => { if (event.type === 'connections') events.push(event); });
  return { events, stop };
};

async function assertResolved(row: any, toolkit: string, toolkitName: string, events: unknown[]) {
  const body = bodyAt(row.seq);
  assert.equal(body.status, 'connected');
  assert.equal(body.noAuth, true);
  assert.equal(body.connectedAccountId, undefined);
  assert.ok(body.answerJobId);
  assert.ok(events.length >= 1, 'a connections event is emitted');
  assert.ok(enabledNoAuthToolkits('owner').has(toolkit));
  await settleAgentJobs();
  const all = jobs();
  assert.equal(all.length, 1);
  assert.equal(all[0].id, bodyAt(row.seq).answerJobId);
  const trigger = JSON.parse(all[0].trigger);
  assert.equal(trigger.type, 'system');
  assert.equal(trigger.connectionCardSeq, row.seq);
  assert.equal(trigger.text, `The user connected ${toolkitName}. Continue with what you were doing.`);
  assert.equal(modelCalls, 1);
}

test('detects the no-auth answer in flat, nested and message-only provider errors', () => {
  assert.ok(isToolkitNoAuthError(new BadRequestError(400, { error: noAuthBody }, undefined, new Headers())));
  assert.ok(isToolkitNoAuthError(new BadRequestError(400, noAuthBody, undefined, new Headers())));
  assert.ok(isToolkitNoAuthError(new BadRequestError(400, { error: { code: 4326 } }, undefined, new Headers())));
  assert.ok(isToolkitNoAuthError(new Error('400 {"error":{"message":"Toolkit x does not require authentication."}}')));
  assert.ok(!isToolkitNoAuthError(new BadRequestError(400, { error: { slug: 'Other', code: 1 } }, undefined, new Headers())));
  assert.ok(!isToolkitNoAuthError(undefined));
});

test('a catalog no-auth toolkit connects through the route without authorize', async () => {
  const row = card('hackernews', 'Hacker News', { noAuth: true, jobId: 'original-assignment' });
  const { events, stop } = watchConnections();
  try {
    const response = await postConnect('hackernews', row);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { connected: true });
    assert.equal(authorizations.length, 0);
    await assertResolved(row, 'hackernews', 'Hacker News', events);
    assert.equal(JSON.parse(jobs()[0].trigger).parentJobId, 'original-assignment');
  } finally { stop(); }
  // A resolved card cannot be connected again.
  assert.equal((await postConnect('hackernews', row)).status, 409);
});

test('the provider no-auth answer for an unflagged toolkit resolves the card the same way', async () => {
  const row = card('weathermap', 'Weather Map');
  authorizeHook = async () => { throw new BadRequestError(400, { error: noAuthBody }, undefined, new Headers()); };
  const { events, stop } = watchConnections();
  try {
    const response = await postConnect('weathermap', row);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { connected: true });
    assert.deepEqual(authorizations, ['weathermap']);
    await assertResolved(row, 'weathermap', 'Weather Map', events);
  } finally { stop(); }
});

test('another provider 4xx is a plain JSON 4xx, the card stays pending, and a retry succeeds', async () => {
  const row = card('gmail', 'Gmail');
  authorizeHook = async () => { throw new BadRequestError(400, { error: { slug: 'Other', message: 'SECRET https://provider.example/private key-123' } }, undefined, new Headers()); };
  const failed = await postConnect('gmail', row);
  assert.equal(failed.status, 422);
  const failure = await failed.json() as any;
  assert.deepEqual(failure, { error: 'Could not start connecting Gmail. Try again.' });
  assert.doesNotMatch(JSON.stringify(failure), /SECRET|provider\.example|key-123/);
  assert.equal(bodyAt(row.seq).status, 'pending');
  authorizeHook = async () => { throw new InternalServerError(503, { error: { message: 'SECRET upstream' } }, undefined, new Headers()); };
  const unavailable = await postConnect('gmail', row);
  assert.equal(unavailable.status, 502);
  assert.doesNotMatch(await unavailable.text(), /SECRET/);
  assert.equal(bodyAt(row.seq).status, 'pending');
  authorizeHook = undefined;
  const retried = await postConnect('gmail', row);
  assert.equal(retried.status, 200);
  const result = await retried.json() as any;
  assert.ok(result.redirectUrl);
  assert.equal(bodyAt(row.seq).connectedAccountId, result.connectedAccountId);
  assert.equal(bodyAt(row.seq).status, 'pending');
  assert.equal(authorizations.length, 3);
  assert.equal(jobs().length, 0);
});

test('request_app_connection marks new no-auth cards and reports an enabled no-auth toolkit as connected', async () => {
  const ctx = { userId: 'owner', botId: bot.id } as any;
  const pending = JSON.parse((await requestAppConnection({ toolkit: 'hackernews', reason: 'Read the front page' }, ctx)).output);
  assert.equal(pending.status, 'pending');
  assert.equal(bodyAt(pending.connectionRequest.seq).noAuth, true);
  enableNoAuthToolkit('owner', 'hackernews');
  const connected = JSON.parse((await requestAppConnection({ toolkit: 'hackernews', reason: 'Read the front page' }, ctx)).output);
  assert.equal(connected.status, 'connected');
  assert.equal(connected.connection.id, 'noauth_hackernews');
  assert.equal(connected.connection.noAuth, true);
  assert.equal(connected.connection.revision, 1);
});

test('the standalone adapter searches and executes an enabled no-auth toolkit without an account', async () => {
  const tool = { slug: 'HACKERNEWS_GET_FRONTPAGE', name: 'Get front page', description: 'Get the front page stories', toolkit: { slug: 'hackernews' }, version: '20260101_00', inputParameters: {} };
  mock.method(client.tools, 'getRawComposioTools', async () => [tool]);
  mock.method(client.tools, 'getRawComposioToolBySlug', async () => tool);
  const executed: any[] = [];
  mock.method(client.tools, 'execute', async (slug: string, body: any) => { executed.push({ slug, body }); return { successful: true, data: { stories: [] } }; });
  const execute = { connectionId: 'noauth_hackernews', revision: 1, tool_slug: 'HACKERNEWS_GET_FRONTPAGE', arguments: {} };

  await assert.rejects(executeComposio('owner', 'SWARM_APPS_SEARCH', { toolkit: 'hackernews', query: 'front page' }), /Choose a specific connected account/);
  await assert.rejects(executeComposio('owner', 'SWARM_APPS_EXECUTE', execute), /Connection not found/);
  assert.equal((await activeAppAccount('owner', execute)).ok, false);
  assert.equal(executed.length, 0);

  enableNoAuthToolkit('owner', 'hackernews');
  const search = await executeComposio('owner', 'SWARM_APPS_SEARCH', { toolkit: 'hackernews', query: 'front page' }) as any;
  assert.equal(search.data.connectionId, 'noauth_hackernews');
  assert.equal(search.data.revision, 1);
  assert.deepEqual(search.data.tools.map((t: any) => t.slug), ['HACKERNEWS_GET_FRONTPAGE']);
  // The account line names the app ("Hacker News"), never its slug (FIX-G).
  assert.deepEqual(await activeAppAccount('owner', execute), { ok: true, label: 'Hacker News · No sign-in needed' });
  const result = await executeComposio('owner', 'SWARM_APPS_EXECUTE', execute);
  assert.deepEqual(result, { successful: true, data: { stories: [] } });
  assert.equal(executed.length, 1);
  assert.equal(executed[0].slug, 'HACKERNEWS_GET_FRONTPAGE');
  assert.deepEqual(executed[0].body, { userId: 'owner', version: '20260101_00', arguments: {} });
  assert.ok(!('connectedAccountId' in executed[0].body));

  // Another user, a mismatched tool, a wrong revision, or a synthetic ID for another toolkit are refused.
  await assert.rejects(executeComposio('other', 'SWARM_APPS_EXECUTE', execute), /Connection not found/);
  await assert.rejects(executeComposio('owner', 'SWARM_APPS_EXECUTE', { ...execute, revision: 2 }), /Connection not found/);
  await assert.rejects(executeComposio('owner', 'SWARM_APPS_EXECUTE', { ...execute, connectionId: 'noauth_weathermap' }), /Connection not found/);
  mock.method(client.tools, 'getRawComposioToolBySlug', async () => ({ ...tool, toolkit: { slug: 'gmail' } }));
  await assert.rejects(executeComposio('owner', 'SWARM_APPS_EXECUTE', execute), /Invalid tool selection/);
  mock.method(client.tools, 'getRawComposioToolBySlug', async () => ({ ...tool, version: 'latest' }));
  await assert.rejects(executeComposio('owner', 'SWARM_APPS_EXECUTE', execute), /Invalid tool selection/);
  assert.equal(executed.length, 1);
});

test('app labels, approval titles and account lines use the catalog display name, never an upper case slug (FIX-G)', async () => {
  const { catalog } = await import('../server/src/composio.js');
  const { appName, appToolLabel } = await import('../server/src/tool-activity.js');
  const { humanizeSlug, executionPolicyFor } = await import('../server/src/agent/tools.js');
  await catalog();
  assert.equal(appName('WEATHERMAP'), 'Weather Map');
  assert.equal(appToolLabel('SWARM_APPS_EXECUTE', { tool_slug: 'WEATHERMAP_GET_FORECAST' }), 'Weather Map: Get forecast');
  for (const [slug, title] of [['HACKERNEWS_GET_TOP_STORIES', 'Hacker News: get top stories'], ['WEATHERMAP_GET_FORECAST', 'Weather Map: get forecast'], ['GMAIL_SEND_EMAIL', 'Gmail: send email']]) {
    assert.equal(humanizeSlug(slug), title);
    const pol = await executionPolicyFor('owner', 'SWARM_APPS_EXECUTE', { tool_slug: slug, arguments: {} }, bot.id);
    assert.equal(pol.title, title);
    assert.doesNotMatch(pol.title, /[A-Z]{4,}|Hackernews|Weathermap/);
  }
});

test('the connection list names enabled no sign-in apps, so every connect card for them reads Connected (FIX-I)', async () => {
  const list = async (user: string) => (await app.request('/api/apps/connections', { headers: { cookie: `swarm_session=${user}` } })).json() as Promise<any>;
  // Nothing enabled: the response keeps its usual shape.
  assert.deepEqual(await list('other'), { connections: [], connected: [], connectedCount: 0 });
  enableNoAuthToolkit('owner', 'hackernews');
  const owner = await list('owner');
  assert.deepEqual(owner.noAuthConnected, ['hackernews']);
  // A no sign-in app is not an account: the account list and count are unchanged.
  assert.deepEqual(owner.connected, []); assert.equal(owner.connectedCount, 0);
  // Another user's enabled apps never leak.
  assert.equal((await list('other')).noAuthConnected, undefined);
});
