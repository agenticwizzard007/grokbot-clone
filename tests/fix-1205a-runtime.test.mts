// node --import tsx --test --test-concurrency=1 tests/fix-1205a-runtime.test.mts
// Chat runtime fixes (owner request t217u, FIX-A): streamed replies (bug 4), a status line that
// follows the latest step (bug 5) and MCP step labels (bug 7). Local fixtures only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { claudeReplyPreview, codexProgress, envelopeTextPrefix, runGeneration } from '../companion/cli-bridge.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-1205a-'));

// ---------- a scripted Responses API model that streams its reply slowly ----------
let reply = 'The weather in Lisbon is sunny with a light breeze, about 21 degrees this afternoon.';
const model = createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', async () => {
    const body = JSON.parse(raw || '{}');
    if (!body.stream || !Array.isArray(body.tools) || !body.tools.length || body.text?.format?.schema) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_bg', object: 'response', status: 'completed', output: [{ type: 'message', id: 'msg_bg', role: 'assistant', content: [{ type: 'output_text', text: body.text?.format?.schema ? '{}' : 'Noted.', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const text = reply;
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    const response = { id: 'resp_1', object: 'response', status: 'completed', model: body.model, output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let seq = 0;
    const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
    ev('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    ev('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
    for (let i = 0; i < text.length; i += 12) {
      ev('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text.slice(i, i + 12) });
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    ev('response.output_item.done', { output_index: 0, item });
    ev('response.completed', { response });
    res.end();
  });
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
const modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
after(() => { model.closeAllConnections(); model.close(); });

Object.assign(process.env, {
  DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'fix-1205a-test-only',
  SERVER_URL: modelUrl, APP_URL: modelUrl, COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', ADMIN_EMAILS: '',
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `${modelUrl}/v1`, DIRECT_MODEL: 'fixture-model', LLM_PROVIDER: 'direct',
  OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0', SWARM_NO_SCHEDULER: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
});

const { db } = await import('../server/src/db.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { hub } = await import('../server/src/lib/hub.js');
const { createBot } = await import('../server/src/bots.js');
const { skipSetup } = await import('../server/src/bot-setup.js');
const { enqueue, runInBotQueue } = await import('../server/src/agent/loop.js');
const { activityFor } = await import('../server/src/agent/tools.js');
const { describeTool } = await import('../server/src/activity/describe.js');
const { mcpToolDisplay, forgetMcpLabels } = await import('../server/src/mcp/labels.js');
const { mcpToolName } = await import('../server/src/mcp/store.js');
const { sealPrivate } = await import('../server/src/security/secrets.js');
const { pickLastStep } = await import('../server/src/activity/last-step.js');
const { checkRuns, watchRun, unwatchRun } = await import('../server/src/activity/watchdog.js');
const { appendRow, updateRow } = await import('../server/src/store.js');
const { withUsage } = await import('../server/src/usage-context.js');
const { streamOptions } = await import('../server/src/cli/bridge.js');
const { mayBeSetupRefusal } = await import('../server/src/agent/setup-reply.js');
const { tsImport } = await import('tsx/esm/api');
const { withLiveStep } = await tsImport('../web/src/activity/heartbeatStep.ts', { parentURL: import.meta.url, tsconfig: 'web/tsconfig.json' });

function account(id: string) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Test account', Date.now());
  const bot = createBot(id, { name: 'Fixture Bot', isPrimary: true });
  try { skipSetup(id, bot.id); } catch { /* already active */ }
  return bot;
}

// ---------- bug 4: reading the reply out of partial structured output ----------

test('envelopeTextPrefix reads the reply text from partial JSON, in any key order', () => {
  assert.equal(envelopeTextPrefix(''), null);
  assert.equal(envelopeTextPrefix('{"te'), null);
  assert.equal(envelopeTextPrefix('{"text":'), null);
  assert.equal(envelopeTextPrefix('{"text":"'), '');
  assert.equal(envelopeTextPrefix('{"text":"Hello, wor'), 'Hello, wor');
  assert.equal(envelopeTextPrefix('{"text":"Line one\\nLine \\"two\\"'), 'Line one\nLine "two"');
  assert.equal(envelopeTextPrefix('{"text":"Caf\\u00e9 ok'), 'Café ok');
  // An escape split across chunks waits for its next character.
  assert.equal(envelopeTextPrefix('{"text":"Wait \\'), 'Wait ');
  assert.equal(envelopeTextPrefix('{"text":"Smile \\ud83d'), 'Smile ');
  assert.equal(envelopeTextPrefix('{"text":"Smile \\ud83d\\ude00"'), 'Smile \u{1F600}');
  assert.equal(envelopeTextPrefix('{"tool_calls":[{"name":"x","arguments":"{\\"text\\":\\"no\\"}"}],"text":"Real reply'), 'Real reply');
  assert.equal(envelopeTextPrefix('{"tool_calls":[{"name":"x"'), null);
  assert.equal(envelopeTextPrefix('Plain narration, not the reply'), null);
  assert.equal(envelopeTextPrefix('  {"text":"Done.","tool_calls":[]}'), 'Done.');
});

test('claudeReplyPreview reports StructuredOutput text and JSON text blocks, never narration', () => {
  const seen: string[] = [];
  const observe = claudeReplyPreview((text: string) => seen.push(text));
  observe({ type: 'message_start', message: {} });
  observe({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  observe({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me look that up first.' } });
  observe({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'mcp__swarm__web_search', input: {} } });
  observe({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"text":"not a reply"}' } });
  assert.deepEqual(seen, []);
  observe({ type: 'message_start', message: {} });
  observe({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'StructuredOutput', input: {} } });
  for (const part of ['{"te', 'xt": "Two pull', ' requests are', ' open.", "tool_calls": []}']) observe({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part } });
  assert.deepEqual(seen, ['Two pull', 'Two pull requests are', 'Two pull requests are open.']);
  observe({ type: 'message_start', message: {} });
  observe({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  observe({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"text":"Plain JSON reply' } });
  assert.equal(seen.at(-1), 'Plain JSON reply');
});

test('codexProgress turns whole Codex items into progress', () => {
  const seen: string[] = [];
  const observe = codexProgress((status: string) => seen.push(status));
  observe({ type: 'turn.started' });
  observe({ type: 'item.started', item: { type: 'reasoning' } });
  observe({ type: 'item.completed', item: { type: 'mcp_tool_call' } });
  observe({ type: 'item.completed', item: { type: 'agent_message', text: '{}' } });
  assert.deepEqual(seen, ['reasoning', 'writing']);
});

test('runner streams Claude Code partial messages as reply text and keeps the final result intact', async () => {
  const dir = fs.mkdtempSync(path.join(temp, 'claude-'));
  const cli = path.join(dir, 'claude.mjs'), argsFile = path.join(dir, 'args.jsonl');
  fs.writeFileSync(cli, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args) + '\\n');
const out = value => process.stdout.write(JSON.stringify(value) + '\\n');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const partial = args.includes('--include-partial-messages');
const final = { text: 'Streaming works: the reply arrives in pieces while Claude writes it.', tool_calls: [] };
out({ type: 'system', subtype: 'init' });
if (partial) {
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'StructuredOutput', input: {} } } });
  const json = JSON.stringify(final);
  for (let i = 0; i < json.length; i += 9) { out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(i, i + 9) } } }); await sleep(120); }
}
out({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-fixture', content: [{ type: 'tool_use', id: 't1', name: 'StructuredOutput', input: final }], usage: { input_tokens: 5, output_tokens: 7 } } });
out({ type: 'result', subtype: 'success', is_error: false, structured_output: final, usage: { input_tokens: 5, output_tokens: 7 }, modelUsage: { 'claude-fixture': {} } });
`, { mode: 0o700 });
  const params = { provider: 'claude', prompt: 'Say something', schema: { type: 'object' }, timeoutMs: 20_000 };
  const options = { claudePath: cli, codexPath: '/missing/codex', env: { PATH: process.env.PATH } };
  const seen: { at: number; text: string }[] = [];
  const result = await runGeneration(params, { ...options, onTextDelta: (text: string) => seen.push({ at: Date.now(), text }) });
  assert.equal(JSON.parse(result.text).text, 'Streaming works: the reply arrives in pieces while Claude writes it.');
  assert.ok(seen.length >= 3, `expected several previews, got ${seen.length}`);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].text.startsWith(seen[i - 1].text) && seen[i].text.length > seen[i - 1].text.length, 'previews only grow');
  assert.ok(seen.at(-1)!.at - seen[0].at >= 300, 'previews are spread over the generation, not sent at the end');
  assert.ok(JSON.parse(fs.readFileSync(argsFile, 'utf8').trim().split('\n')[0]).includes('--include-partial-messages'));
  // Without a preview listener the runner keeps its previous arguments.
  await runGeneration(params, options);
  assert.equal(JSON.parse(fs.readFileSync(argsFile, 'utf8').trim().split('\n')[1]).includes('--include-partial-messages'), false);
});

test('stream options drop malformed runner values and show fixed progress copy', () => {
  const seen: unknown[] = [];
  const { onTextDelta, onProgress } = streamOptions(event => seen.push(event));
  onTextDelta!('Partial reply');
  onTextDelta!(42 as never);
  onProgress!('writing');
  onProgress!('<script>' as never);
  assert.deepEqual(seen, [{ type: 'delta', text: 'Partial reply' }, { type: 'progress', status: 'Writing the reply' }]);
  assert.deepEqual(streamOptions(undefined), {});
});

test('a reply that could still become the setup refusal is held back', () => {
  assert.equal(mayBeSetupRefusal("I'm still"), true);
  assert.equal(mayBeSetupRefusal('I’m still being set up. Tap'), true);
  assert.equal(mayBeSetupRefusal('I can help with that.'), false);
  assert.equal(mayBeSetupRefusal("I'm still checking the logs, one moment."), false);
});

test('API replies stream to the client as drafts before the validated row (bug 4)', async () => {
  const bot = account('stream-account');
  const events: any[] = [];
  const stop = hub.subscribe('stream-account', ev => events.push({ ...ev, at: Date.now() }));
  try {
    enqueue(bot.id, { type: 'user', text: 'What is the weather in Lisbon?' });
    await runInBotQueue(bot.id, async () => {});
    for (let i = 0; i < 100 && !events.some(e => e.type === 'rows' && e.rows.some((r: any) => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.streaming)); i++) await new Promise(r => setTimeout(r, 50));
  } finally { stop(); }
  const drafts = events.filter(e => e.type === 'draft' && e.text);
  const finalRow = events.find(e => e.type === 'rows' && e.rows.some((r: any) => r.body.type === 'message' && r.body.role === 'assistant' && r.body.text === reply));
  assert.ok(finalRow, 'the validated reply row arrives');
  assert.ok(drafts.length >= 3, `expected progressive drafts, got ${drafts.length}`);
  assert.ok(drafts.every(d => d.at <= finalRow.at), 'drafts arrive before the row');
  assert.ok(drafts[0].at < finalRow.at - 300, 'the first words arrive well before the end');
  for (let i = 1; i < drafts.length; i++) assert.ok(drafts[i].text.startsWith(drafts[i - 1].text), 'each draft extends the last');
  assert.ok(reply.startsWith(drafts.at(-1).text));
  assert.ok(drafts.every(d => d.botId === bot.id && d.runId), 'drafts are scoped to the run');
});

test('a setup refusal is never previewed and its draft is withdrawn', async () => {
  const bot = account('refusal-account');
  const events: any[] = [];
  const stop = hub.subscribe('refusal-account', ev => events.push(ev));
  reply = "I'm still being set up. Tap Skip setup to start using me.";
  try {
    enqueue(bot.id, { type: 'user', text: 'Hello' });
    await runInBotQueue(bot.id, async () => {}).catch(() => {});
    await new Promise(r => setTimeout(r, 300));
  } finally { stop(); reply = 'The weather in Lisbon is sunny with a light breeze, about 21 degrees this afternoon.'; }
  assert.equal(events.filter(e => e.type === 'draft' && /still being set up/i.test(e.text)).length, 0);
});

// ---------- bug 7: MCP step labels ----------

test('MCP steps show the server name and tool name, never the hashed model-facing name (bug 7)', () => {
  const userId = 'mcp-label-account';
  account(userId);
  const id = 'mcp_FixtureDeepWiki1';
  const config = { name: 'DeepWiki', transport: 'http', url: 'https://mcp.deepwiki.example/mcp', command: '', args: [], cwd: '', folders: [], bearerToken: '', headers: {}, env: {}, enabled: true, botIds: null };
  db.prepare('INSERT INTO mcp_servers(id,user_id,config,tools,created_at) VALUES (?,?,?,?,?)').run(id, userId, sealPrivate(userId, `mcp:${id}`, config), JSON.stringify([{ name: 'ask_wiki_question', description: 'Ask a question' }, { name: 'read_wiki_structure_for_a_repository_quickly', description: 'Long name' }]), Date.now());
  forgetMcpLabels(userId);
  const server = { id, revision: 1 } as never;
  const name = mcpToolName(server, 'ask_wiki_question');
  assert.match(name, /^mcp_[0-9a-f]{12}_1_ask_wiki_question_[0-9a-f]{8}$/);
  assert.deepEqual(mcpToolDisplay(name, userId), { server: 'DeepWiki', tool: 'ask_wiki_question', label: 'DeepWiki: ask_wiki_question' });
  // The full tool name, not the 24 character model-facing slice.
  assert.equal(mcpToolDisplay(mcpToolName(server, 'read_wiki_structure_for_a_repository_quickly'), userId)!.tool, 'read_wiki_structure_for_a_repository_quickly');
  // Run log label (activityFor, inside the run's account scope) and activity description.
  const label = withUsage({ userId, botId: null, kind: 'chat' } as never, () => activityFor(name, {}).label);
  assert.equal(label, 'DeepWiki: ask_wiki_question');
  const described = describeTool(name, { question: 'How does streaming work?' }, label, userId);
  assert.equal(described.app, 'DeepWiki');
  assert.equal(described.action, 'ask_wiki_question');
  assert.equal(described.stepText, 'Calling DeepWiki: ask_wiki_question');
  assert.equal(`${described.app}: ${described.action}`, 'DeepWiki: ask_wiki_question', 'the heartbeat label');
  // Another account, a removed server or no account: a plain fallback without hex ids.
  for (const display of [mcpToolDisplay(name, 'someone-else'), mcpToolDisplay(name, null), mcpToolDisplay('mcp_0123456789ab_3_lookup_deadbeef', userId)]) {
    assert.ok(display);
    assert.equal(display.server, 'MCP');
    assert.doesNotMatch(display.label, /[0-9a-f]{8}/);
  }
  assert.equal(mcpToolDisplay('mcp_0123456789ab_3_lookup_deadbeef', userId)!.label, 'MCP: lookup');
  assert.equal(mcpToolDisplay('shell', userId), null);
  assert.equal(withUsage({ userId, botId: null, kind: 'chat' } as never, () => activityFor('mcp_bad', {}).label).includes('custom MCP tool'), false);
});

// ---------- bug 5: the status line follows the latest step ----------

test('pickLastStep names the running step, else the step that finished last', () => {
  const ev = (id: number, seq: number, status: string, runId: string | null = 'run1', startedAt = 1000 + seq, createdAt = 1000 + seq) => ({ id, seq, status, runId, startedAt, createdAt }) as never;
  // Rows recorded without a run id during this run still count; older runs do not.
  assert.equal((pickLastStep([ev(1, 1, 'done'), ev(5, 9, 'done', null), ev(3, 2, 'done', 'run0')], 'run1', 1000) as any).seq, 9);
  assert.equal(pickLastStep([ev(3, 2, 'done', null, 10, 10)], 'run1', 1000), null);
  // A running step wins over a later finished snapshot; the latest started running step wins.
  assert.equal((pickLastStep([ev(9, 3, 'done'), ev(7, 4, 'running'), ev(8, 5, 'running')], 'run1', 1000) as any).seq, 5);
  // Update order, not creation order: a long first step that finishes last is the last step.
  assert.equal((pickLastStep([ev(4, 1, 'done'), ev(2, 2, 'done')], 'run1', 1000) as any).seq, 1);
});

test('heartbeats follow new steps right away, including steps without a run id (bug 5)', async () => {
  const bot = account('heartbeat-account');
  const beats: any[] = [];
  const stop = hub.subscribe('heartbeat-account', ev => { if (ev.type === 'heartbeat') beats.push(ev.heartbeat); });
  const { setLive } = await import('../server/src/store.js');
  try {
    watchRun({ userId: 'heartbeat-account', botId: bot.id, runId: 'job_heartbeatRun', abort: () => {} });
    setLive(bot.id, { isRunning: true, startedAt: Date.now() });
    const finding = withUsage({ userId: 'heartbeat-account', botId: bot.id, kind: 'chat', jobId: 'job_heartbeatRun' } as never, () =>
      appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'c1', name: 'tool_search', label: 'Finding tools', status: 'running', args: { query: 'browser' }, startedAt: Date.now() }));
    withUsage({ userId: 'heartbeat-account', botId: bot.id, kind: 'chat', jobId: 'job_heartbeatRun' } as never, () =>
      updateRow(bot.id, finding.seq, { type: 'tool-call', callId: 'c1', name: 'tool_search', label: 'Finding tools', status: 'done', args: { query: 'browser' }, startedAt: Date.now(), completedAt: Date.now() }));
    checkRuns();
    assert.equal(beats.at(-1).lastStep.label, 'Swarm: Finding tools');
    // Later steps, one of them recorded outside the run's context (no run id).
    await new Promise(r => setTimeout(r, 5));
    appendRow(bot.id, 'tool-call', { type: 'tool-call', callId: 'c2', name: 'shell', label: 'Running a command', status: 'running', args: { command: 'ls -la' }, startedAt: Date.now() });
    // A fresh heartbeat follows within a second, without waiting for the 15 s interval.
    const count = beats.length;
    for (let i = 0; i < 40 && beats.length === count; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(beats.length > count, 'a step change sends a heartbeat');
    assert.equal(beats.at(-1).lastStep.label, 'Shell: Run command');
    assert.equal(beats.at(-1).lastStep.status, 'running');
  } finally { stop(); unwatchRun(bot.id, 'job_heartbeatRun'); }
});

test('the heartbeat line takes the newest step from live activity events', () => {
  const beat = { botId: 'b1', runId: 'run1', at: 5000, startedAt: 1000, elapsedMs: 4000, idleMs: 0, stallAfterMs: 300000, stalled: false, receivedAt: 5000,
    lastStep: { label: 'Swarm: Finding tools', status: 'done', summary: null, timeoutSeconds: null } } as const;
  const event = (id: number, seq: number, app: string, action: string, status: string, runId: string | null = 'run1') =>
    ({ id, botId: 'b1', runId, audience: 'user', createdAt: 1000 + seq, startedAt: 1000 + seq, status, seq, app, action, summary: null }) as never;
  const updated = withLiveStep(beat as never, [event(1, 1, 'Swarm', 'Finding tools', 'done'), event(4, 5, 'Computer', 'Browsing a site', 'running', null), event(3, 9, 'Other', 'Other bot', 'running', 'run2')]);
  assert.equal((updated as any).lastStep.label, 'Computer: Browsing a site');
  assert.equal((updated as any).receivedAt, 5000);
  assert.equal(withLiveStep(beat as never, []), beat);
});
