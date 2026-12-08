import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import ts from 'typescript';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';
import { validateNativeSearch } from '../server/src/cli/native-search.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-native-search-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'fixture.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'native-search-fixture', INKBOX_TUNNEL: '0' });
const { db } = await import('../server/src/db.js');
const { createBot } = await import('../server/src/bots.js');
const { nativeSearchLog } = await import('../server/src/agent/native-search.js');
const { listRows } = await import('../server/src/store.js');
const { botActivity } = await import('../server/src/activity/events.js');
const { hub } = await import('../server/src/lib/hub.js');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('search_fixture', 'search@example.test', 'Search fixture', Date.now());
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('the standalone bridge carries the same activity redactor as the server', () => {
  const source = fs.readFileSync(new URL('../server/src/activity/redact.ts', import.meta.url), 'utf8');
  const expected = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: false } }).outputText;
  const bridge = fs.readFileSync(new URL('../companion/cli-bridge.mjs', import.meta.url), 'utf8');
  assert.ok(bridge.includes(expected + '// END activity redactor'), 'regenerate the standalone copy when the activity redactor changes');
});

test('Codex search updates retain queries, deduplicate phases, and ignore other tools', () => {
  const seen: any[] = [], progress: string[] = [];
  const observe = nativeSearchObserver('codex', search => seen.push(search), status => progress.push(status));
  observe({ type: 'item.started', item: { type: 'web_search', id: 'search1' } });
  observe({ type: 'item.updated', item: { type: 'web_search', id: 'search1', action: { queries: ['fixture sushi', 'fixture Prague'] } } });
  observe({ type: 'item.completed', item: { type: 'web_search', id: 'search1' } });
  observe({ type: 'item.completed', item: { type: 'web_search', id: 'search1' } });
  observe({ type: 'item.started', item: { type: 'mcp_tool_call', id: 'tool1', tool: 'WebSearch' } });
  assert.deepEqual(seen, [
    { id: 'search1', status: 'in_progress' },
    { id: 'search1', status: 'in_progress', query: 'fixture sushi; fixture Prague' },
    { id: 'search1', status: 'completed', query: 'fixture sushi; fixture Prague' },
  ]);
  assert.deepEqual(progress, ['searching']);
});

test('Claude search maps partial progress, complete queries and error results without replaying tools', () => {
  const seen: any[] = [], progress: string[] = [];
  const observe = nativeSearchObserver('claude', search => seen.push(search), status => progress.push(status));
  observe({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'WebSearch', id: 'toolu_fixture' } } });
  assert.deepEqual(seen, []);
  assert.deepEqual(progress, ['searching']);
  const event = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'toolu_fixture', input: { query: 'fixture sushi' } }] } };
  observe(event); observe(event);
  observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'unrelated', is_error: true }, { type: 'tool_result', tool_use_id: 'toolu_fixture', is_error: true }] } });
  assert.deepEqual(seen, [
    { id: 'toolu_fixture', status: 'in_progress', query: 'fixture sushi' },
    { id: 'toolu_fixture', status: 'failed', query: 'fixture sushi' },
  ]);
});

test('search metadata is bounded and validated at the transport boundary', () => {
  for (const value of [null, {}, { id: 'bad id', status: 'completed' }, { id: 's', status: 'unknown' }, { id: 's', status: 'completed', query: {} }, { id: 's', status: 'completed', query: 'x'.repeat(2001) }]) assert.equal(validateNativeSearch(value), undefined);
  assert.deepEqual(validateNativeSearch({ id: 's', status: 'completed', query: 'fixture', output: 'discarded provider payload' }), { id: 's', status: 'completed', query: 'fixture' });
  const seen: any[] = [], observe = nativeSearchObserver('codex', search => seen.push(search));
  for (let n = 0; n < 600; n++) observe({ type: 'item.completed', item: { type: 'web_search', id: `s${n}`, query: 'x'.repeat(3000) } });
  assert.equal(seen.length, 512);
  assert.ok(seen.every(search => search.query.length === 2000));
});

test('native searches appear once in tool and activity logs and unfinished searches close on interruption', () => {
  const bot = createBot('search_fixture', { name: 'Fixture search bot' });
  const log = nativeSearchLog(bot.id, { audience: 'user' });
  const first = { id: 'first', status: 'in_progress', query: 'fixture sushi Prague' };
  log.observe(first); log.observe(first);
  log.observe({ ...first, status: 'completed' }); log.observe({ ...first, status: 'completed' });
  log.observe({ id: 'second', status: 'in_progress' });
  log.close(); log.close();
  const rows = listRows(bot.id).filter(row => row.body.type === 'tool-call');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => (row.body as any).status), ['done', 'interrupted']);
  const activity = botActivity('search_fixture', bot.id);
  assert.equal(activity.length, 2);
  assert.ok(activity.every(event => event.source === 'web' && event.stepText === 'Searching the web'));
  assert.match(activity.find(event => event.status === 'done')!.args, /fixture sushi Prague/);
  // Provider IDs can repeat across generations without reusing a persisted call ID.
  const another = nativeSearchLog(bot.id, { audience: 'user' });
  another.observe({ ...first, status: 'completed' });
  const calls = listRows(bot.id).filter(row => row.body.type === 'tool-call').map(row => (row.body as any).callId);
  assert.equal(new Set(calls).size, 3);
});

for (const provider of ['codex', 'claude']) test(`${provider}: native search results survive the runner, transport and persisted activity`, () => {
  const bot = createBot('search_fixture', { name: `${provider} result fixture` });
  const log = nativeSearchLog(bot.id, { audience: 'user' });
  const seen: any[] = [];
  const streamed: any[] = [];
  const off = hub.subscribe('search_fixture', event => { if (event.type === 'activity' && event.event.botId === bot.id) streamed.push(event.event); });
  const observe = nativeSearchObserver(provider, search => {
    const validated = validateNativeSearch(search);
    seen.push(validated); log.observe(validated);
  });
  const result = [{ type: 'text', text: 'Reference https://example.test/source?token=synthetic-secret' }];
  if (provider === 'codex') {
    observe({ type: 'item.started', item: { type: 'web_search', id: 'result', query: 'reference' } });
    observe({ type: 'item.completed', item: { type: 'web_search', id: 'result', results: result } });
  } else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'result', input: { query: 'reference' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'result', content: result }] } });
  }
  assert.match(seen.at(-1)?.result ?? '', /example.test\/source/);
  assert.doesNotMatch(JSON.stringify(seen), /synthetic-secret/);
  const activity = botActivity('search_fixture', bot.id);
  assert.equal(activity.length, 1);
  assert.match(activity[0].result ?? '', /example.test\/source/);
  assert.match(activity[0].result ?? '', /\[redacted\]/);
  assert.equal(activity[0].status, 'done');
  off();
  assert.equal(streamed.at(-1)?.result, activity[0].result);
  assert.doesNotMatch(JSON.stringify(streamed), /synthetic-secret/);
});

test('search result validation bounds payloads and redacts structured secrets before storage truncation', () => {
  assert.equal(validateNativeSearch({ id: 's', status: 'completed', result: { text: 'wrong transport type' } }), undefined);
  const bot = createBot('search_fixture', { name: 'Failed search result' });
  const result = JSON.stringify({ password: 'synthetic secret with spaces', text: 'Search unavailable. '.repeat(2000) });
  nativeSearchLog(bot.id, { audience: 'user' }).observe({ id: 'failure', status: 'failed', result });
  const event = botActivity('search_fixture', bot.id)[0];
  assert.equal(event.status, 'error');
  assert.equal(event.resultTruncated, true);
  assert.match(event.result ?? '', /Search unavailable/);
  assert.match(event.result ?? '', /\[redacted\]/);
  assert.doesNotMatch(event.result ?? '', /synthetic secret/);
});

test('oversized search updates retain terminal status and bounded, redacted results', () => {
  for (const status of ['completed', 'failed']) {
    const bot = createBot('search_fixture', { name: `Oversized ${status}` });
    const log = nativeSearchLog(bot.id, { audience: 'user' });
    log.observe({ id: 'large', status: 'in_progress', query: 'reference' });
    const result = JSON.stringify({ password: 'synthetic secret with spaces', text: 'Reference '.repeat(150_000) });
    const update = validateNativeSearch({ id: 'large', status, result });
    assert.equal(update?.status, status);
    assert.ok(update!.result!.length <= 16_000);
    assert.equal(update!.resultTruncated, true);
    log.observe(update); log.close();
    const event = botActivity('search_fixture', bot.id)[0];
    assert.equal(event.status, status === 'completed' ? 'done' : 'error');
    assert.equal(event.resultTruncated, true);
    assert.match(event.result!, /Reference/);
    assert.doesNotMatch(event.result!, /synthetic secret/);
  }
});

test('the bridge caps every search result near the stored size and preserves structured redaction', () => {
  let count = 0;
  const observe = nativeSearchObserver('codex', search => {
    count++;
    assert.ok(search.result.length <= 16_000);
    assert.equal(search.resultTruncated, true);
    assert.doesNotThrow(() => JSON.parse(search.result), 'truncation keeps JSON fields intact for the existing redactor');
    assert.doesNotMatch(validateNativeSearch(search)!.result!, /synthetic secret/);
  });
  const results = [{ password: 'synthetic secret '.repeat(2000), text: 'Reference '.repeat(2000) }];
  for (let n = 0; n < 600; n++) observe({ type: 'item.completed', item: { type: 'web_search', id: `bounded_${n}`, results } });
  assert.equal(count, 512);
});

for (const provider of ['codex', 'claude']) for (const structured of [false, true]) test(`${provider}: redact secrets straddling the search cut in ${structured ? 'structured' : 'plain'} text`, () => {
  // The closing quote and provider-token suffix fall beyond the bridge's old cut.
  const prefix = 'Reference '.repeat(structured ? 1596 : 1597) + 'text ';
  for (const secret of ["password='synthetic secret with spaces that must all disappear'", 'ghp_123456789012345678901234567890123456']) {
    const text = prefix + secret + ' trailing reference '.repeat(100);
    const result = structured ? [{ text }] : text;
    const seen: any[] = [];
    const observe = nativeSearchObserver(provider, search => { if (search.status === 'completed') seen.push(search); });
    if (provider === 'codex') observe({ type: 'item.completed', item: { type: 'web_search', id: 'cut', results: result } });
    else {
      observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'cut', input: { query: 'reference' } }] } });
      observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cut', content: result }] } });
    }
    assert.equal(seen.length, 1);
    assert.equal(typeof seen[0].result, 'string', 'search output must reach the server');
    assert.ok(seen[0].result.length <= 16_000);
    assert.equal(seen[0].resultTruncated, true);
    assert.match(seen[0].result, /Reference/);
    assert.match(seen[0].result, /\[redacted\]/);
    assert.doesNotMatch(seen[0].result, /synthetic|secret with|ghp_|123456/);
    assert.doesNotMatch(validateNativeSearch(seen[0])!.result!, /synthetic|secret with|ghp_|123456/);
    if (structured) assert.doesNotThrow(() => JSON.parse(seen[0].result));
  }
});

test('native search with no provider payload explicitly reports unavailable results', () => {
  const bot = createBot('search_fixture', { name: 'No search payload' });
  nativeSearchLog(bot.id, { audience: 'user' }).observe({ id: 'empty', status: 'completed', query: 'reference' });
  assert.match(botActivity('search_fixture', bot.id)[0].result ?? '', /provider did not return search results/i);
});


test('nativeWebSearchEnabled follows hosted billing, approval policy and the pinned run', async () => {
  const { nativeWebSearchEnabled } = await import('../server/src/cli/native-web-search.js');
  const { selectCli, setCliRuntime } = await import('../server/src/cli/store.js');
  const { saveAccountPreferences } = await import('../server/src/settings.js');
  const { setOverride } = await import('../server/src/lib/flags.js');
  const { setBotBilling } = await import('../server/src/agent/binding.js');
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  const { withUsage } = await import('../server/src/usage.js');
  const userId = 'search_fixture', bot = createBot(userId, { name: 'Search billing fixture' });
  setCliRuntime(userId, 'server');
  assert.equal(nativeWebSearchEnabled(userId, bot.id), false);
  selectCli(userId, 'claude');
  assert.equal(nativeWebSearchEnabled(userId, bot.id), true);
  setOverride(userId, 'per_bot_binding', 'on');
  setBotBilling(userId, bot.id, 'api');
  assert.equal(nativeWebSearchEnabled(userId, bot.id), false, 'API billing wins over an account plan');
  setBotBilling(userId, bot.id, 'plan_codex');
  const job = acceptJob(bot.id, { type: 'user', text: 'fixture search' });
  setBotBilling(userId, bot.id, 'api');
  withUsage({ userId, botId: bot.id, jobId: job.id }, () => {
    assert.equal(nativeWebSearchEnabled(userId, bot.id), true, 'the pinned plan wins over changed settings');
    assert.equal(nativeWebSearchEnabled(userId), true, 'the adapter resolves the same current Bot');
  });
  assert.equal(nativeWebSearchEnabled(userId, bot.id), false);
  setBotBilling(userId, bot.id, 'plan_codex');
  selectCli(userId, null);
  saveAccountPreferences(userId, { apiApprovalLevel: 'every_action' });
  assert.equal(nativeWebSearchEnabled(userId, bot.id), false, 'ask before every action disables native search');
  saveAccountPreferences(userId, { apiApprovalLevel: 'standard' });
  assert.equal(nativeWebSearchEnabled(userId, bot.id), true);
  assert.equal(nativeWebSearchEnabled(null, bot.id), false);
  const { nativeWebSearchForTurn } = await import('../server/src/cli/native-web-search.js');
  assert.equal(nativeWebSearchForTurn(userId, bot.id), true, 'a user turn gets native search');
  assert.equal(nativeWebSearchForTurn(userId, bot.id, 'room_fixture'), false, 'group turns never get native search');
  assert.equal(nativeWebSearchForTurn(userId, null), false);
  withUsage({ userId, botId: bot.id, audience: 'internal' }, () => {
    assert.equal(nativeWebSearchForTurn(userId, bot.id), false, 'internal runs never get native search');
  });
  withUsage({ userId, botId: bot.id, audience: 'user' }, () => assert.equal(nativeWebSearchForTurn(userId, bot.id), true));
  db.prepare("UPDATE agent_jobs SET state='cancelled' WHERE id=?").run(job.id);
  setOverride(userId, 'per_bot_binding', null);
});

test('CLI native-search prompt routes local places through one distance-checked places call', async () => {
  const { selectCli, setCliRuntime } = await import('../server/src/cli/store.js');
  const { prepareCliRequest } = await import('../server/src/cli/responses.js');
  const { RESEARCH_TOOLS } = await import('../server/src/agent/research-tools.js');
  const userId = 'local_routing_fixture';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'local@example.test', 'Local routing fixture', Date.now());
  const bot = createBot(userId, { name: 'Local routing fixture' });
  setCliRuntime(userId, 'server');
  for (const provider of ['codex', 'claude'] as const) {
    selectCli(userId, provider);
    const tools = RESEARCH_TOOLS.filter(t => t.name === 'find_places').map(t => ({ ...t, type: 'function' }));
    const request = prepareCliRequest({ input: [], tools, webSearch: true }, true, userId, bot.id);
    assert.equal(request.webSearch, true);
    assert.match(request.prompt, /For local places.*one Swarm find_places call/);
    assert.match(request.prompt, /open_now=true/);
    assert.match(request.prompt, /distance_m/);
    assert.match(request.prompt, /Do not start native web search before find_places for local recommendations/);
    assert.match(request.prompt, /one web-search enrichment step/);
    assert.match(request.prompt, /scope=area/);
    assert.match(request.prompt, /Only set radius_m for area queries when the user specifies one/);
    assert.match(request.prompt, /Google keeps relevance order without a default radius/);
    const schema = request.nativeTools.find((t: any) => t.name === 'find_places').parameters;
    assert.equal(schema.properties.scope.default, 'area');
    assert.equal(schema.properties.open_now.type, 'boolean');
  }
});

test('Claude server search tool results retain redacted source URLs in the RESULT event', () => {
  const bot = createBot('search_fixture', { name: 'Claude server search fixture' });
  const log = nativeSearchLog(bot.id, { audience: 'user' });
  const observe = nativeSearchObserver('claude', value => log.observe(value));
  observe({ type: 'assistant', message: { content: [
    { type: 'server_tool_use', id: 'server-search', name: 'web_search', input: { query: 'markets' } },
    { type: 'web_search_tool_result', tool_use_id: 'server-search', content: [{ type: 'web_search_result', title: 'Bloomberg', url: 'https://example.test/markets?token=synthetic-secret' }] },
  ] } });
  const events = botActivity('search_fixture', bot.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'done');
  assert.match(events[0].result!, /https:\/\/example.test\/markets/);
  assert.doesNotMatch(events[0].result!, /synthetic-secret/);
});

for (const provider of ['codex', 'claude']) test(`${provider}: reply citations use only known safe sources and preserve pending actions`, () => {
  const observe = nativeSearchObserver(provider, () => {});
  const sources = [{ title: 'Source', url: 'https://example.test/a(b)?token=synthetic-secret' },
    { title: 'Unsafe', url: 'javascript:alert(1)' }, { title: 'Credentials', url: 'https://user:password@example.test/private' },
    { title: 'Local', url: 'file:///private' }];
  if (provider === 'codex') observe({ type: 'item.completed', item: { id: 'cite', type: 'web_search', results: sources } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cite', name: 'WebSearch', input: { query: 'source' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cite', content: sources }] } });
  }
  const reply = JSON.parse(observe.citeReply(JSON.stringify({ text: 'Source reports growth.', tool_calls: [] })));
  assert.match(reply.text, /\[Source\]\(https:\/\/example.test\/a%28b%29\?token=%5Bredacted%5D\)/);
  assert.doesNotMatch(reply.text, /synthetic-secret|javascript:|file:|private|password/);
  assert.equal(observe.citeReply(JSON.stringify(reply)), JSON.stringify(reply), 'already cited URLs are not repeated');
  const pending = JSON.stringify({ text: 'Checking.', tool_calls: [{ name: 'fetch_url', arguments: '{}' }] });
  assert.equal(observe.citeReply(pending), pending);
  const unrelated = JSON.stringify({ answer: 'Structured output' });
  assert.equal(observe.citeReply(unrelated), unrelated);
});
