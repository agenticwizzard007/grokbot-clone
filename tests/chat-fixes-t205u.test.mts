// node --import tsx --test --test-concurrency=1 tests/chat-fixes-t205u.test.mts
// Chat fixes (owner report t205u): MCP servers from chat (approval card, OAuth connect card, self-UI guard),
// the takeover card (tool, auto-attach rules) and the browser-start failure path. Test bots and local fixtures only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-fixes-t205u-'));
Object.assign(process.env, {
  SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'fixture',
  APP_URL: 'https://swarm-app.example.test', SERVER_URL: 'https://swarm-api.example.test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  INKBOX_TUNNEL: '0', DIRECT_API_KEY: 'unused-fixture-key', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct',
  BROWSER_ACCESS_WAIT_MIN: '0.001', CAPTCHA_AUTOPASS_SEC: '0', CAPTCHA_WAIT_MIN: '0.002',
});

// A local MCP fixture behind a public-looking host. It answers 401 without credentials; "authorized" simulates a
// finished OAuth flow by adding the fixture's credentials, so no token ever appears in a card, a tool or a log.
const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
const fixture = spawn(process.execPath, ['tests/fixtures/mcp-server.mjs', String(port)], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}`;
for (let n = 0; n < 100; n++) { try { if ((await fetch(base + '/health')).ok) break; } catch { /* starting */ } await new Promise(r => setTimeout(r, 50)); }
let authorized = false;
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init), url = new URL(request.url);
  if (url.hostname === 'registry.npmjs.org') return Response.json({ version: '0.28.0' });
  if (url.hostname !== 'mcp-fixture.example') throw new Error(`No external requests allowed: ${url.hostname}`);
  const headers = new Headers(request.headers);
  if (authorized && headers.get('authorization') === 'Bearer oauth-fixture-access') { headers.set('authorization', 'Bearer secret-fixture-token'); headers.set('x-fixture', 'header-secret'); }
  return realFetch(base + url.pathname + url.search, { method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body, signal: request.signal, duplex: 'half' } as RequestInit);
});

const { db } = await import('../server/src/db.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { TOOLS, functionSchemas, executionPolicyFor } = await import('../server/src/agent/tools.js');
const { DISCOVERY_TOOLS } = await import('../server/src/agent/tool-catalog.js');
const { listMcpServers, getMcpServer } = await import('../server/src/mcp/store.js');
const { mcpAuthorizedFromChat } = await import('../server/src/agent/mcp-chat.js');
const { asksForTakeover } = await import('../server/src/agent/takeover.js');
const { resetBrowserStartFailures, browserStartReason } = await import('../server/src/agent/browser-start.js');
const { isSwarmSelfUrl } = await import('../server/src/agent/self-ui-guard.js');
const { sealPrivate } = await import('../server/src/security/secrets.js');
const { listRows, getRow } = await import('../server/src/store.js');
const { computers } = await import('../server/src/computers/index.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { closeMcpSessions } = await import('../server/src/mcp/client.js');
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const http = new Hono().route('/api', api);

for (const id of ['codex-user', 'claude-user', 'other-user']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Fixture account', Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(id, id, Date.now(), Date.now() + 3600000, Date.now());
}
selectCli('codex-user', 'codex'); selectCli('claude-user', 'claude');
const bots = { codex: createBot('codex-user', { name: 'Fixture Codex Bot', isPrimary: true }), claude: createBot('claude-user', { name: 'Fixture Claude Bot', isPrimary: true }) };
const helper = createBot('claude-user', { name: 'Fixture Helper', isPrimary: false });
const tool = (name: string) => TOOLS.find(t => t.name === name)!;
const ctx = (userId: string, botId: string) => ({ userId, botId, depth: 0, enqueueBotMessage() {} });
const cards = (botId: string, card: string) => listRows(botId).map(row => ({ seq: row.seq, ...(row.body as any) })).filter(body => body.type === 'card' && body.card === card);
const decide = (userId: string, botId: string, seq: number, body: unknown) => http.request(`/api/bots/${botId}/cards/${seq}/mcp`, { method: 'POST', headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'https://swarm-app.example.test' }, body: JSON.stringify(body) });
// Agent continuations run the loop: answer them locally so nothing reaches a provider.
mock.method(llmClient(360_000).responses, 'create', async () => {
  return (async function* () { yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted.' }] }] } }; })();
});
after(async () => { await settleAgentJobs(); await closeMcpSessions(); mock.restoreAll(); fixture.kill(); await once(fixture, 'exit'); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

// ---------- MCP from chat ----------

test('add_mcp_server, list_mcp_servers and request_takeover are offered on both plan runtimes and found by tool_search / tool_describe', async () => {
  const search = DISCOVERY_TOOLS.find(t => t.name === 'tool_search')!, describe = DISCOVERY_TOOLS.find(t => t.name === 'tool_describe')!;
  for (const [userId, bot] of [['codex-user', bots.codex], ['claude-user', bots.claude]] as const) {
    const schemas = functionSchemas(bot.id, { userId, depth: 0 });
    for (const name of ['add_mcp_server', 'list_mcp_servers', 'request_takeover']) assert.ok(schemas.some(s => s.name === name), `${userId}: ${name} in the native manifest`);
    const context = { ...ctx(userId, bot.id), availableTools: async () => schemas };
    const found = JSON.parse(String((await search.impl({ query: 'add an MCP server' }, context)).output));
    assert.ok(JSON.stringify(found).includes('add_mcp_server'), `${userId}: tool_search finds add_mcp_server`);
    const described = JSON.parse(String((await describe.impl({ tool_name: 'add_mcp_server' }, context)).output));
    assert.deepEqual(described.parameters.properties.transport.enum, ['http', 'sse'], 'stdio is never offered from chat');
    assert.ok(described.schema_hash);
    // The card is the approval: no second policy approval at the standard level.
    assert.equal((await executionPolicyFor(userId, 'add_mcp_server', {}, bot.id)).decision, 'allow');
  }
});

test('add_mcp_server shows an approval card and saves nothing until Allow; credentials and stdio never pass through chat', async () => {
  const add = tool('add_mcp_server');
  for (const url of ['https://user:pass@mcp-fixture.example/mcp', 'https://mcp-fixture.example/mcp?token=abc', 'https://mcp-fixture.example/mcp#key']) {
    const refused = await add.impl({ name: 'Fixture', url }, ctx('claude-user', bots.claude.id));
    assert.equal(refused.isError, true, url);
  }
  assert.equal((await add.impl({ name: 'Fixture', url: 'https://mcp-fixture.example/mcp', transport: 'stdio' }, ctx('claude-user', bots.claude.id))).isError, true);
  const result = await add.impl({ name: 'Conductor fixture', url: 'https://mcp-fixture.example/mcp', reason: 'You asked me to connect it.' }, ctx('claude-user', bots.claude.id));
  assert.equal(result.endTurn, true);
  const [card] = cards(bots.claude.id, 'mcp');
  assert.equal(card.status, 'pending'); assert.equal(card.assign, 'agent'); assert.match(card.requestId, /^[a-f0-9]{32}$/);
  assert.equal(listMcpServers('claude-user').length, 0, 'nothing is saved before Allow');
  // A second identical request reuses the pending card.
  await add.impl({ name: 'Conductor fixture', url: 'https://mcp-fixture.example/mcp' }, ctx('claude-user', bots.claude.id));
  assert.equal(cards(bots.claude.id, 'mcp').length, 1);
  // Another account cannot decide it; a wrong request id is refused.
  assert.equal((await decide('other-user', bots.claude.id, card.seq, { requestId: card.requestId, decision: 'allow' })).status, 404);
  assert.equal((await decide('claude-user', bots.claude.id, card.seq, { requestId: 'f'.repeat(32), decision: 'allow' })).status, 404);
  assert.equal(listMcpServers('claude-user').length, 0);
});

test("Don't allow saves nothing and tells the agent", async () => {
  await tool('add_mcp_server').impl({ name: 'Declined fixture', url: 'https://mcp-fixture.example/declined' }, ctx('claude-user', helper.id));
  const [card] = cards(helper.id, 'mcp');
  const response = await decide('claude-user', helper.id, card.seq, { requestId: card.requestId, decision: 'deny' });
  assert.equal(response.status, 200);
  assert.equal((getRow(helper.id, card.seq)!.body as any).status, 'denied');
  assert.equal(listMcpServers('claude-user').some(s => s.config.url.endsWith('/declined')), false);
  assert.equal((await decide('claude-user', helper.id, card.seq, { requestId: card.requestId, decision: 'allow' })).status, 409, 'a decided card cannot be allowed later');
  await settleAgentJobs();
});

test('Allow saves and assigns the server to the calling agent, a 401 switches the card to the OAuth connect step, and the agent continues once connected', async () => {
  const [card] = cards(bots.claude.id, 'mcp');
  const response = await decide('claude-user', bots.claude.id, card.seq, { requestId: card.requestId, decision: 'allow' });
  assert.equal(response.status, 200);
  const servers = listMcpServers('claude-user');
  assert.equal(servers.length, 1);
  const [server] = servers;
  assert.deepEqual(server.config.botIds, [bots.claude.id], 'assigned to the calling agent only');
  assert.equal(server.config.requireApproval, true);
  assert.equal(server.config.bearerToken, '');
  assert.equal(server.config.oauth, true, 'the server answered 401, so it is connected with OAuth from the card');
  const resolved = getRow(bots.claude.id, card.seq)!.body as any;
  assert.equal(resolved.status, 'needs_auth'); assert.equal(resolved.serverId, server.id);
  assert.equal((await decide('claude-user', bots.claude.id, card.seq, { requestId: card.requestId, decision: 'allow' })).status, 409, 'a double tap never saves twice');
  // The OAuth flow finishes in the user's own browser tab (simulated: a sealed token for this server revision).
  const current = getMcpServer('claude-user', server.id)!;
  db.prepare('INSERT OR REPLACE INTO mcp_oauth VALUES(?,?,?,?)').run(current.id, 'claude-user', current.revision,
    sealPrivate('claude-user', `mcp-oauth:${current.id}:${current.revision}`, { client: { client_id: 'fixture', issuer: 'https://mcp-fixture.example' }, tokens: { access_token: 'oauth-fixture-access', token_type: 'Bearer', issuer: 'https://mcp-fixture.example' }, savedAt: Date.now() }));
  authorized = true;
  await mcpAuthorizedFromChat('claude-user', server.id);
  const connected = getRow(bots.claude.id, card.seq)!.body as any;
  assert.equal(connected.status, 'connected', JSON.stringify(connected));
  assert.ok(connected.toolCount > 0);
  await settleAgentJobs();
  const triggers = (db.prepare('SELECT trigger FROM agent_jobs WHERE bot_id=?').all(bots.claude.id) as { trigger: string }[]).map(row => JSON.parse(row.trigger));
  assert.ok(triggers.some(trigger => trigger.type === 'system' && /Conductor fixture.*connected with \d+ tools/.test(trigger.text)), 'the agent continues once connected');
  assert.ok(triggers.some(trigger => trigger.type === 'system' && /needs the user to authorize it/.test(trigger.text)), 'the agent is told to wait for the connect step');
  const listed = JSON.parse(String((await tool('list_mcp_servers').impl({}, ctx('claude-user', bots.claude.id))).output));
  assert.equal(listed.servers[0].status, 'connected'); assert.equal(listed.servers[0].assigned, 'this_agent');
  for (const row of listRows(bots.claude.id)) assert.doesNotMatch(JSON.stringify(row.body), /oauth-fixture-access|secret-fixture-token|header-secret/, 'no secret in any chat row');
  assert.equal(JSON.parse(String((await tool('list_mcp_servers').impl({}, ctx('claude-user', helper.id))).output)).servers.length, 0, 'other agents do not get it');
});

test('self-UI guard: the agent browser never opens the Swarm app or server', async t => {
  const calls: string[] = [];
  const screen = mock.method(computers, 'screen', async () => ({ browser: async (name: string) => { calls.push(name); return { content: [{ type: 'text', text: 'ok' }] }; }, openUrl: async () => { calls.push('open'); } }) as any);
  t.after(() => screen.mock.restore());
  for (const url of ['https://swarm-app.example.test/#settings', 'http://swarm-app.example.test/', 'swarm-api.example.test/api/mcp', 'HTTPS://SWARM-APP.EXAMPLE.TEST/?screen=x']) {
    assert.equal(isSwarmSelfUrl(url), true, url);
    const result = await tool('browser_navigate').impl({ url }, ctx('codex-user', bots.codex.id));
    assert.equal(result.isError, true); assert.match(String(result.output), /Swarm app itself.*add_mcp_server/s);
    assert.equal((await tool('open_browser').impl({ url }, ctx('codex-user', bots.codex.id))).isError, true);
  }
  assert.deepEqual(calls, [], 'the browser was never driven to the Swarm app');
  assert.equal(isSwarmSelfUrl('https://swarm-app.example.test.evil.example/'), false);
  await tool('browser_navigate').impl({ url: 'https://example.org/' }, ctx('codex-user', bots.codex.id));
  assert.deepEqual(calls, ['browser_navigate']);
});

// ---------- takeover card ----------

test('request_takeover posts a takeover card for this Bot and ends the turn; no screen link is written', async () => {
  const result = await tool('request_takeover').impl({ reason: 'Sign in to the fixture site on my screen.', checkpoint: 'Opened the login page; next read the dashboard.' }, ctx('codex-user', bots.codex.id));
  assert.equal(result.endTurn, true);
  const [card] = cards(bots.codex.id, 'takeover');
  assert.equal(card.botId, bots.codex.id); assert.equal(card.status, 'waiting'); assert.match(card.reason, /Sign in/);
  assert.doesNotMatch(JSON.stringify(listRows(bots.codex.id).map(r => r.body)), /\?screen=/);
  // The user writes back: the waiting card is finished.
  enqueue(bots.codex.id, { type: 'user', text: 'Done, I signed in.' });
  await settleAgentJobs();
  assert.equal((getRow(bots.codex.id, card.seq)!.body as any).status, 'done');
});

test('ask_user attaches the takeover widget for takeover: true and conservative sign-in-on-screen wording only', async () => {
  const ask = tool('ask_user');
  const b = createBot('codex-user', { name: 'Fixture Asker', isPrimary: false });
  await ask.impl({ question: 'Which report?', options: ['Weekly', 'Monthly'], takeover: true }, ctx('codex-user', b.id));
  await ask.impl({ question: 'Could you sign in on my screen? I will continue after.', options: ['Done', 'Skip'] }, ctx('codex-user', b.id));
  await ask.impl({ question: 'Should I sign in with Google or with email?', options: ['Google', 'Email'] }, ctx('codex-user', b.id));
  await ask.impl({ question: 'Which browser tab should I keep?', options: ['First', 'Second'] }, ctx('codex-user', b.id));
  assert.deepEqual(cards(b.id, 'question').map(card => card.takeoverBotId ?? null), [b.id, b.id, null, null]);
  for (const [question, expected] of [['Please log in to the bank in the browser window', true], ['Take over my screen to solve the CAPTCHA', true], ['Do you want me to log in later?', false], ['Is the screen size fine?', false]] as const) {
    assert.equal(asksForTakeover(question), expected, question);
  }
});

test('wait_for_browser_access and the CAPTCHA handoff attach the takeover card instead of a link', async t => {
  const login = { content: [{ type: 'text', text: '### Page\n- Page URL: https://accounts.example/login\n- Page Title: Sign in\n### Snapshot\n```yaml\n- heading "Sign in" [level=1]\n- textbox "Email"\n- textbox "Password"\n- button "Sign in"\n```' }] };
  const b = createBot('codex-user', { name: 'Fixture Waiter', isPrimary: false });
  const screen = mock.method(computers, 'screen', async () => ({ browser: async () => login }) as any);
  t.after(() => screen.mock.restore());
  const result = await tool('wait_for_browser_access').impl({ reason: 'Please sign in to the fixture account.', checkpoint: 'Next export the report.' }, ctx('codex-user', b.id));
  assert.equal(result.endTurn, true);
  const takeovers = cards(b.id, 'takeover');
  assert.ok(takeovers.length >= 1 && takeovers.every(card => card.botId === b.id));
  assert.doesNotMatch(JSON.stringify(listRows(b.id).map(r => r.body)), /\?screen=|Take control:/);
  const { handOffCaptcha } = await import('../server/src/agent/captcha.js');
  const c = createBot('codex-user', { name: 'Fixture Captcha', isPrimary: false });
  // Solved by the user on the Bot's screen at the first check after the handoff.
  const outcome = await handOffCaptcha(c.id, { captcha: async () => null } as any, { kind: 'reCAPTCHA', url: 'https://site.example/' });
  assert.equal(outcome.solved, true);
  const [captchaCard] = cards(c.id, 'takeover');
  assert.equal(captchaCard.status, 'done'); assert.equal(captchaCard.botId, c.id);
  assert.doesNotMatch(JSON.stringify(listRows(c.id).map(r => r.body)), /\?screen=/);
});

// ---------- browser did not start ----------

test('a browser that did not start is a clear failure: retry once, then stop; wait_for_browser_access never waits for it', async t => {
  resetBrowserStartFailures();
  assert.equal(browserStartReason(new Error('Chrome exited (code 1): Missing X server or $DISPLAY.')), 'Chrome exited (code 1): Missing X server or $DISPLAY');
  assert.equal(browserStartReason('Error: Chrome did not start within 45 s. Last output: x.'), 'Chrome did not start within 45 s. Last output: x');
  assert.equal(browserStartReason('Timeout 5000ms exceeded.'), null);
  const b = createBot('codex-user', { name: 'Fixture Browserless', isPrimary: false });
  const screen = mock.method(computers, 'screen', async () => ({ browser: async () => { throw new Error('Chrome exited (code 1): Missing X server or $DISPLAY.'); } }) as any);
  t.after(() => screen.mock.restore());
  const first = await tool('browser_navigate').impl({ url: 'https://example.org/' }, ctx('codex-user', b.id));
  assert.equal(first.isError, true);
  assert.match(String(first.output), /^The browser on your cloud computer did not start: Chrome exited \(code 1\): Missing X server or \$DISPLAY\. I will retry once\./);
  assert.match(String(first.output), /Do not call wait_for_browser_access/);
  const second = await tool('browser_navigate').impl({ url: 'https://example.org/' }, ctx('codex-user', b.id));
  assert.match(String(second.output), /did not start again.*Do not retry/s);
  // The generic cloud "try the step once more" hint must not contradict "Do not retry".
  const { computerFailureHint } = await import('../server/src/agent/web-fetch-tools.js');
  for (const result of [first, second]) assert.equal(computerFailureHint('browser_navigate', String(result.output), 'cloudvm'), null);
  const started = Date.now();
  const wait = await tool('wait_for_browser_access').impl({ reason: 'Sign in.', checkpoint: 'Next step.' }, ctx('codex-user', b.id));
  assert.ok(Date.now() - started < 1000, 'returns at once');
  assert.match(String(wait.output), /not running.*Waiting for the user cannot fix this/s);
  assert.equal(cards(b.id, 'takeover').length, 0, 'no takeover card for a browser that is not running');
  // Mid-wait: the browser dies while waiting for a sign-in; the wait ends at once with the reason.
  resetBrowserStartFailures();
  const d = createBot('codex-user', { name: 'Fixture Crash Mid Wait', isPrimary: false });
  let reads = 0;
  screen.mock.mockImplementation(async () => ({ browser: async () => {
    if (reads++ === 0) return { content: [{ type: 'text', text: '### Page\n- Page URL: https://accounts.example/login\n- Page Title: Sign in\n### Snapshot\n```yaml\n- heading "Sign in"\n- textbox "Password"\n```' }] };
    throw new Error('Chrome exited (signal SIGSEGV): Received signal 11.');
  } }) as any);
  process.env.BROWSER_ACCESS_WAIT_MIN = '1';
  try {
    const midStart = Date.now();
    const mid = await tool('wait_for_browser_access').impl({ reason: 'Sign in.', checkpoint: 'Next step.' }, ctx('codex-user', d.id));
    assert.ok(Date.now() - midStart < 10_000, `ended at once instead of waiting a minute (${Date.now() - midStart} ms)`);
    assert.match(String(mid.output), /did not start: Chrome exited \(signal SIGSEGV\)/);
    assert.equal(cards(d.id, 'takeover')[0]?.status, 'expired');
  } finally { process.env.BROWSER_ACCESS_WAIT_MIN = '0.001'; }
});
