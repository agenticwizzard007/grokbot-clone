// node --import tsx --test --test-concurrency=1 tests/codex-progress.test.mts
// S29 / PAR-33: Codex exec progress names the action in plain words, at most one update per 250 ms,
// never raw JSON. Plain progress sits behind tenant_stream (SWARM_FLAG_TENANT_STREAM), default off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { codexProgress, plainCodexProgress, plainCodexStatus, runGeneration } from '../companion/cli-bridge.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-codex-progress-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'codex-progress-test-only' });
delete process.env.SWARM_FLAG_TENANT_STREAM;
const { progressText, streamOptions } = await import('../server/src/cli/bridge.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { db } = await import('../server/src/db.js');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_codex_progress_on', 'codex-progress@example.test', 'Codex progress', Date.now());
after(() => { delete process.env.SWARM_FLAG_TENANT_STREAM; fs.rmSync(temp, { recursive: true, force: true }); });
const flag = (value: string | undefined) => { if (value === undefined) delete process.env.SWARM_FLAG_TENANT_STREAM; else process.env.SWARM_FLAG_TENANT_STREAM = value; };

// Ten Codex exec --json item events in the shape the CLI prints, with the label each should show.
const RECORDED: [string, string][] = [
  ['{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"**Planning the reply** I should check the inbox first."}}', 'Thinking'],
  ['{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc \'npm test\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}', 'Running a command'],
  ['{"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"bash -lc \'sed -n 1,80p src/app.ts\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}', 'Reading a file'],
  ['{"type":"item.completed","item":{"id":"item_3","type":"file_change","changes":[{"path":"src/app.ts","kind":"update"}],"status":"completed"}}', 'Editing files'],
  ['{"type":"item.started","item":{"id":"item_4","type":"web_search","query":"lisbon weather tomorrow"}}', 'Searching the web'],
  ['{"type":"item.started","item":{"id":"item_5","type":"mcp_tool_call","server":"swarm","tool":"read_app","arguments":{"app":"gmail","query":"from:boss"},"result":null,"error":null,"status":"in_progress"}}', 'Using read app'],
  ['{"type":"item.started","item":{"id":"item_6","type":"mcp_tool_call","server":"github","tool":"list_issues","arguments":{"repo":"acme/site"},"result":null,"error":null,"status":"in_progress"}}', 'Using github'],
  ['{"type":"item.started","item":{"id":"item_7","type":"mcp_tool_call","server":"files","tool":"read_file","arguments":{"path":"/notes.md"},"result":null,"error":null,"status":"in_progress"}}', 'Reading a file'],
  ['{"type":"item.updated","item":{"id":"item_8","type":"todo_list","items":[{"text":"Check the inbox","completed":true},{"text":"Draft the reply","completed":false}]}}', 'Updating the plan'],
  ['{"type":"item.completed","item":{"id":"item_9","type":"agent_message","text":"{\\"text\\":\\"Your boss wrote twice today.\\",\\"tool_calls\\":[]}"}}', 'Writing the reply'],
];
// Events that must not produce any update.
const SILENT = [
  '{"type":"thread.started","thread_id":"0199a213-81c0-7800-8aa1-bbab2a035a53"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_10","type":"error","message":"{\\"detail\\":\\"raw provider JSON\\"}"}}',
  '{"type":"item.started","item":{"id":"item_11","type":"something_new","payload":{"a":1}}}',
  '{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122}}',
  '{"type":"item.started","item":null}',
];

test('PAR-33: ten recorded Codex exec events map to plain-word labels (tenant_stream on)', () => {
  flag('on');
  assert.equal(RECORDED.length, 10);
  for (const [line, label] of RECORDED) {
    const status = plainCodexStatus(JSON.parse(line));
    assert.equal(typeof status, 'string', line);
    assert.equal(progressText(status, true), label, line);
  }
  // The same labels arrive through the stream handler the hosted runner and computer bridge use.
  const seen: unknown[] = [];
  const options = streamOptions(event => seen.push(event));
  assert.equal(options.plainProgress, true);
  assert.equal(options.tenantStream, true, 'the isolated tenant runner is asked to stream');
  for (const [line] of RECORDED) options.onProgress!(plainCodexStatus(JSON.parse(line)));
  assert.deepEqual(seen, RECORDED.map(([, status]) => ({ type: 'progress', status })));
});

test('PAR-33: unknown events give no update and no label ever carries event JSON or text', () => {
  flag('on');
  for (const line of SILENT) assert.equal(plainCodexStatus(JSON.parse(line)), undefined, line);
  for (const value of [undefined, null, 'item.started', 42, { type: 'item.started' }]) assert.equal(plainCodexStatus(value), undefined);
  const labels = RECORDED.map(([line]) => progressText(plainCodexStatus(JSON.parse(line)), true)!);
  for (const label of labels) {
    assert.doesNotMatch(label, /[{}[\]"\\:]/);
    for (const secret of ['gmail', 'boss', 'npm', 'src/app', 'lisbon', 'acme', 'notes', 'inbox']) assert.ok(!label.toLowerCase().includes(secret), `${label} leaks ${secret}`);
  }
  // A runner can only name a tool with a short safe name; anything else is dropped or generic.
  assert.equal(progressText('tool:<script>alert(1)</script>', true), undefined);
  assert.equal(progressText('tool:{"a":1}', true), undefined);
  assert.equal(progressText('tool:', true), undefined);
  assert.equal(progressText('tool', true), 'Using a tool');
  assert.equal(progressText('tool:sendSlackMessage', true), 'Using send slack message');
  assert.equal(progressText('{"type":"item.started"}', true), undefined);
  assert.equal(plainCodexStatus({ type: 'item.started', item: { type: 'mcp_tool_call', server: 'swarm', tool: 'x y {z}' } }), 'tool');
  assert.equal(plainCodexStatus({ type: 'item.started', item: { type: 'command_execution', command: ['bash', '-lc', 'cat README.md'] } }), 'reading');
});

test('PAR-33: native search is visible with tenant_stream off while other action progress remains gated', () => {
  flag(undefined);
  assert.equal(progressText('reasoning'), 'Thinking through the reply');
  assert.equal(progressText('writing'), 'Writing the reply');
  for (const status of ['command', 'editing', 'reading', 'planning', 'tool', 'tool:read_app']) assert.equal(progressText(status), undefined, status);
  const options = streamOptions(() => {});
  assert.deepEqual(Object.keys(options).sort(), ['onProgress', 'onSearch', 'onTextDelta']);
  const seen: unknown[] = [];
  const { onProgress } = streamOptions(event => seen.push(event));
  for (const status of ['reasoning', 'command', 'tool:read_app']) onProgress!(status);
  assert.deepEqual(seen, [{ type: 'progress', status: 'Thinking through the reply' }]);
  flag('log');
  assert.deepEqual(Object.keys(streamOptions(() => {})).sort(), ['onProgress', 'onSearch', 'onTextDelta'], 'log mode behaves as off');
  // A per-account override turns it on for that account only.
  flag(undefined);
  setOverride('usr_codex_progress_on', 'tenant_stream', 'on');
  assert.equal(streamOptions(() => {}, 'usr_codex_progress_on').tenantStream, true);
  assert.equal(streamOptions(() => {}, 'usr_codex_progress_other').tenantStream, undefined);
  setOverride('usr_codex_progress_on', 'tenant_stream', null);
  assert.equal(progressText('searching'), 'Searching the web');
  // Search is visible alongside reasoning and writing without the preview feature flag.
  const legacy: string[] = [];
  const observe = codexProgress((status: string) => legacy.push(status));
  for (const [line] of RECORDED) observe(JSON.parse(line));
  assert.deepEqual(legacy, ['reasoning', 'searching', 'writing']);
});

test('PAR-33: plain progress sends at most one update per 250 ms and repeats nothing', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const seen: { at: number; status: string }[] = [];
    const observe = plainCodexProgress((status: string) => seen.push({ at: Date.now(), status }));
    // All ten at once: one update after 250 ms, naming the latest action.
    for (const [line] of RECORDED) observe(JSON.parse(line));
    mock.timers.tick(249); assert.equal(seen.length, 0);
    mock.timers.tick(1); assert.deepEqual(seen.map(s => s.status), ['writing']);
    // One event every 40 ms for two seconds: never two updates within 250 ms.
    for (let i = 0; i < 50; i++) { observe(JSON.parse(RECORDED[i % RECORDED.length][0])); mock.timers.tick(40); }
    mock.timers.tick(300);
    assert.ok(seen.length >= 7 && seen.length <= 10, `expected about one update per 250 ms, got ${seen.length}`);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i].at - seen[i - 1].at >= 250, `updates ${i - 1} and ${i} were ${seen[i].at - seen[i - 1].at} ms apart`);
    // The same action again is not a new update.
    const count = seen.length, last = seen.at(-1)!.status;
    const same = RECORDED.find(([line]) => plainCodexStatus(JSON.parse(line)) === last)![0];
    observe(JSON.parse(same)); mock.timers.tick(300);
    assert.equal(seen.length, count);
  } finally { mock.timers.reset(); }
});

test('PAR-33: the Codex runner reports plain progress only when asked for it', async () => {
  const cli = path.join(temp, 'codex.mjs');
  const lines = RECORDED.slice(0, 5).map(([line]) => line);
  fs.writeFileSync(cli, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'login') { process.stderr.write('Logged in using ChatGPT\\n'); process.exit(0); }
for await (const _ of process.stdin) {}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const line of ${JSON.stringify(lines)}) { console.log(line); await sleep(300); }
console.log(${JSON.stringify(RECORDED[9][0])});
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ answer: 'done' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }));
`, { mode: 0o700 });
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
  const params = { provider: 'codex', prompt: 'Return the requested JSON.', schema, timeoutMs: 20_000 };
  const options = { codexPath: cli, claudePath: '/missing/claude', env: { PATH: process.env.PATH } };
  const plain: string[] = [], legacy: string[] = [];
  const result = await runGeneration(params, { ...options, plainProgress: true, onProgress: (status: string) => plain.push(status) });
  assert.deepEqual(JSON.parse(result.text), { answer: 'done' });
  assert.deepEqual(plain.slice(0, 5), ['reasoning', 'command', 'reading', 'editing', 'searching']);
  await runGeneration(params, { ...options, onProgress: (status: string) => legacy.push(status) });
  assert.deepEqual(legacy.filter(s => s !== 'writing'), ['reasoning', 'searching'], 'search progress is visible without plainProgress');
});
