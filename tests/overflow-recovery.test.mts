// S19: context overflow recovery (flag overflow_recovery). MPR-35.3, MPR-06.2, B13.1, B13.2.
// Run: npm run test:overflow-recovery
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg, call, type Handler } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'overflow-recovery-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'overflow-recovery-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
delete process.env.SWARM_FLAG_OVERFLOW_RECOVERY;
delete process.env.SWARM_FLAG_TURN_RETRY;
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { listRows, loadHistory, getBotRow } = await import('../server/src/store.js');
const { enqueue, settleAgentJobs } = await import('../server/src/agent/loop.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { getLive } = await import('../server/src/store.js');
const overflow = await import('../server/src/agent/overflow-recovery.js');
const { withTurnRetry } = await import('../server/src/agent/turn-retry.js');
const { bridgeError } = await import('../server/src/cli/bridge.js');
const { prepareCliRequest } = await import('../server/src/cli/responses.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'overflow@example.test', name: 'Overflow account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
after(async () => { await settleAgentJobs(); await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const B131 = 'This chat got too long for the model. Summarizing older messages and trying again.';
const B132 = 'This chat is too long for fixture-default, even after summarizing. Start a new chat, or switch this bot to a model with a larger context window.';
const tooLarge = { status: 413, error: { message: 'Request too large for this model.' } } as const;
const lengthExceeded = { status: 400, error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.", code: 'context_length_exceeded', type: 'invalid_request_error' } } as const;

function mode(m: 'off' | 'log' | 'on') { setOverride(user.id, 'overflow_recovery', m === 'off' ? null : m); }
function bot() {
  const b = createBot(user.id, { name: 'Overflow bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  return b.id;
}
/** Older turns already in model history, so a forced compaction has something to summarize. */
function seed(id: string, turns = 6) {
  const gen = getBotRow(id).generation;
  const start = ((db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(id, gen) as any).m ?? -1) + 1;
  const items: any[] = [];
  for (let k = 0; k < turns; k++) items.push({ role: 'user', content: `Earlier note ${k}: ` + 'garden '.repeat(200) }, msg(`Noted ${k}.`));
  const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
  items.forEach((it, i) => ins.run(id, gen, start + i, JSON.stringify(it)));
}
/** A direct-provider compaction request (/responses/compact) has no tools; a model call always has some. */
const isCompaction = (body: any) => body.tools === undefined;
const modelCalls = () => model.requests.filter(b => !isCompaction(b));
const compactionCalls = () => model.requests.filter(isCompaction);
const summary = { output: [{ role: 'user', content: '[Automatic summary of the earlier conversation] The user shared garden notes.' }] };

function view(id: string) {
  const rows = listRows(id, { limit: 500 }).map(r => r.body as any);
  const notices = rows.filter(r => r.type === 'notice');
  return {
    said: rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string),
    notices, errors: notices.filter(n => n.tone === 'error'), tools: rows.filter(r => r.type === 'tool-call'),
    dispatches: (db.prepare('SELECT COUNT(*) AS n FROM tool_dispatches WHERE bot_id=?').get(id) as { n: number }).n,
    compactions: (db.prepare('SELECT COUNT(*) AS n FROM compactions WHERE bot_id=?').get(id) as { n: number }).n,
    observations: db.prepare("SELECT kind,mode,decision FROM gate_observations WHERE bot_id=? AND flag='overflow_recovery' ORDER BY rowid").all(id) as { kind: string; mode: string; decision: string }[],
  };
}
// Every turn asserts that no tool call was dispatched twice (MPR-06.2).
function assertNoDoubleDispatch(id: string) {
  assert.deepEqual(db.prepare('SELECT call_id, COUNT(*) AS n FROM tool_dispatches WHERE bot_id=? GROUP BY call_id HAVING n > 1').all(id), []);
}
async function turn(id: string, h: Handler, text = 'Continue.') { model.use(h); enqueue(id, { type: 'user', text }); await settleAgentJobs(); assertNoDoubleDispatch(id); return view(id); }
/** Model-call index within the scenario, skipping compaction requests. */
function byCall(h: (body: any, i: number) => any, compact: (body: any) => any = () => summary): Handler {
  let i = 0;
  return body => isCompaction(body) ? compact(body) : h(body, i++);
}

beforeEach(() => mode('off'));

test('copy: B13.1 and B13.2 full strings', () => {
  assert.equal(overflow.OVERFLOW_RETRYING, B131);
  assert.equal(overflow.overflowGaveUp('fixture-default'), B132);
  assert.equal(overflow.overflowGaveUp(''), 'This chat is too long for this model, even after summarizing. Start a new chat, or switch this bot to a model with a larger context window.');
});

test('MPR-35.3: 413 then 200 recovers after one forced compaction, B13.1 on the activity line', async () => {
  mode('on');
  const id = bot();
  seed(id);
  let activity: string | undefined;
  const v = await turn(id, byCall((_b, i) => i === 0 ? tooLarge : { output: [msg('Here is the answer.')] },
    () => { activity = getLive(id).activity?.detail; return summary; }));
  assert.deepEqual(v.said, ['Here is the answer.']);
  assert.deepEqual(v.notices, []);
  assert.equal(modelCalls().length, 2);
  assert.equal(compactionCalls().length, 1);
  assert.equal(v.compactions, 1, 'one forced compaction');
  assert.equal(activity, B131);
  assert.deepEqual(v.observations, [{ kind: 'context_overflow', mode: 'on', decision: 'recovered' }]);
  // The retry sent the compacted history: the summary, not the six earlier notes.
  const retry = JSON.stringify(modelCalls()[1].input);
  assert.match(retry, /Automatic summary of the earlier conversation/);
  assert.ok(retry.length < JSON.stringify(modelCalls()[0].input).length);
  assert.equal(v.dispatches, 0);
});

test('MPR-35.3: context_length_exceeded twice ends with B13.2, New chat and Switch model, no Retry', async () => {
  mode('on');
  const id = bot();
  seed(id);
  const v = await turn(id, byCall(() => lengthExceeded));
  assert.equal(modelCalls().length, 2, 'retried once only');
  assert.equal(v.compactions, 1);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, B132);
  assert.equal(v.errors[0].code, 'context-overflow');
  assert.equal(v.errors[0].terminal, true);
  assert.equal(v.errors[0].retry, undefined);
  assert.deepEqual(v.said, []);
  assert.deepEqual(v.observations.map(o => o.decision), ['recovered', 'gave_up']);
  assert.equal(v.dispatches, 0);
  assert.equal(getLive(id).isRunning, false);
});

test('MPR-35.3: a giant current-turn tool result is shortened for the retry only; no double dispatch', async () => {
  mode('on');
  const id = bot();
  const giant = 'BEGIN ' + 'x'.repeat(200 * 1024) + ' END';
  const v = await turn(id, byCall((_b, i) => {
    if (i === 0) return { output: [call('save_file', { filename: 'big.txt', content: 'hello' }, 'call_big')] };
    if (i === 1) {
      // The tool already ran and its result is stored. Make it giant, as a large page or file read would be.
      const row = db.prepare("SELECT idx,item FROM llm_items WHERE bot_id=? AND json_extract(item,'$.type')='function_call_output' AND json_extract(item,'$.call_id')='call_big'").get(id) as { idx: number; item: string };
      db.prepare('UPDATE llm_items SET item=? WHERE bot_id=? AND idx=?').run(JSON.stringify({ ...JSON.parse(row.item), output: giant }), id, row.idx);
      return tooLarge;
    }
    return { output: [msg('Saved big.txt.')] };
  }), 'Save big.txt saying hello.');
  assert.deepEqual(v.said.at(-1), 'Saved big.txt.');
  assert.equal(v.dispatches, 1, 'the tool ran once');
  assert.equal(v.tools.filter(t => t.name === 'save_file').length, 1);
  assert.deepEqual(v.errors, []);
  assert.equal(modelCalls().length, 3);
  const sent = (body: any) => body.input.find((it: any) => it.type === 'function_call_output' && it.call_id === 'call_big')?.output as string;
  // The handler grew the stored result after the failed call was sent; the retry is the first call to carry it.
  const shortened = sent(modelCalls()[2]);
  assert.ok(shortened.startsWith('BEGIN ' + 'x'.repeat(3 * 1024 - 6)));
  assert.ok(shortened.endsWith('x'.repeat(1024 - 4) + ' END'));
  assert.match(shortened, /\n\[shortened: 197 KB\]\n/);
  assert.ok(shortened === `${giant.slice(0, 3072)}\n[shortened: 197 KB]\n${giant.slice(-1024)}`, 'first 3 KB, marker, last 1 KB');
  // Stored history keeps the full result.
  const stored = loadHistory(id).find((it: any) => it.type === 'function_call_output' && it.call_id === 'call_big');
  assert.ok(stored.output === giant, 'stored history keeps the full result');
});

test('MPR-06.2: a 413 after a tool ran recovers the model call only; the tool is dispatched once', async () => {
  mode('on');
  const id = bot();
  const v = await turn(id, byCall((_b, i) => i === 0 ? { output: [call('save_file', { filename: 'once.txt', content: 'x' })] }
    : i === 1 ? tooLarge : { output: [msg('Saved once.txt.')] }), 'Save once.txt.');
  assert.equal(v.said.at(-1), 'Saved once.txt.');
  assert.equal(v.dispatches, 1);
  assert.equal(modelCalls().length, 3);
  assert.deepEqual(v.errors, []);
});

test('MPR-06.2: the hook never asks for a retry after a tool call or shown text from that call', async () => {
  mode('on');
  const id = bot();
  seed(id);
  const scope = { userId: user.id, botId: id, signal: new AbortController().signal, provider: 'openai', billing: 'api' as const,
    onRecover: () => {}, shrink: () => {}, modelName: () => 'm' };
  const error = Object.assign(new Error('413 Request too large'), { status: 413 });
  assert.equal(await overflow.overflowRecovery(scope)(error, { toolCall: true, streamedText: false }), false);
  assert.equal(await overflow.overflowRecovery(scope)(error, { toolCall: false, streamedText: true }), false);
  assert.equal(view(id).compactions, 0, 'no compaction for an unsafe call');
  // Through S2's wrapper: an attempt that processed a tool call is not run again.
  let attempts = 0;
  await assert.rejects(withTurnRetry({ ...scope, onWait: () => {}, recover: overflow.overflowRecovery(scope) },
    async () => { attempts++; return { ok: false, error, facts: { toolCall: true, streamedText: false } }; }, () => false), e => e === error);
  assert.equal(attempts, 1);
});

test('log mode: writes would_recover and keeps main behavior', async () => {
  mode('log');
  const id = bot();
  seed(id);
  const v = await turn(id, byCall((_b, i) => i === 0 ? tooLarge : { output: [msg('x')] }));
  assert.equal(modelCalls().length, 1);
  assert.equal(compactionCalls().length, 0);
  assert.equal(v.compactions, 0);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, 'Something went wrong: 413 Request too large for this model.');
  assert.deepEqual(v.errors[0].retry, { text: 'Continue.' });
  assert.equal(v.errors[0].code, undefined);
  assert.deepEqual(v.observations, [{ kind: 'context_overflow', mode: 'log', decision: 'would_recover' }]);
});

test('flag off: identical to main (no compaction, no retry, today\'s copy, no observations)', async () => {
  const id = bot();
  seed(id);
  let v = await turn(id, byCall((_b, i) => i === 0 ? tooLarge : { output: [msg('x')] }));
  assert.equal(modelCalls().length, 1);
  assert.equal(compactionCalls().length, 0);
  assert.equal(v.compactions, 0);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].text, 'Something went wrong: 413 Request too large for this model.');
  assert.deepEqual(v.errors[0].retry, { text: 'Continue.' });
  assert.equal(v.errors[0].code, undefined);
  const id2 = bot();
  v = await turn(id2, byCall(() => lengthExceeded));
  assert.equal(modelCalls().length, 1);
  assert.match(v.errors[0].text, /^Something went wrong: 400 This model's maximum context length/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM gate_observations WHERE flag='overflow_recovery' AND bot_id IN (?,?)").get(id, id2) as { n: number }).n, 0);
});

test('shrinkForRetry: images older than 2 turns are dropped, recent ones and stored items are kept', () => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' };
  const items = [
    { role: 'user', content: [{ type: 'input_text', text: 'turn 1' }, image] }, msg('a'),
    { role: 'user', content: [{ type: 'input_text', text: 'turn 2' }, image] },
    { type: 'function_call', call_id: 'c2', name: 'computer_screenshot', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c2', output: [image] }, msg('b'),
    { role: 'user', content: [{ type: 'input_text', text: 'turn 3' }, image] },
    { type: 'function_call', call_id: 'c3', name: 'computer_screenshot', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c3', output: [image] },
    { role: 'user', content: [{ type: 'input_text', text: 'turn 4' }, image] },
  ];
  const before = JSON.stringify(items);
  const out = overflow.shrinkForRetry(items);
  assert.equal(JSON.stringify(items), before, 'input not modified');
  const images = (it: any) => JSON.stringify(it).includes('input_image');
  assert.deepEqual(out.map(images), [false, false, false, false, false, false, true, false, true, true]);
  assert.equal(out[0].content[1].text, overflow.OLDER_IMAGE_TEXT);
  assert.equal(out[4].output[0].text, overflow.OLDER_IMAGE_TEXT);
  assert.equal(out[1], items[1], 'untouched items are the same objects');
});

test('shortenText: first 3 KB, last 1 KB, sizes in KB; small results unchanged; never splits a character', () => {
  assert.equal(overflow.shortenText('small'), 'small');
  const exact = 'y'.repeat(overflow.GIANT_TOOL_RESULT_BYTES);
  assert.equal(overflow.shortenText(exact), exact);
  const wide = 'é'.repeat(20 * 1024); // 2 bytes each, 40 KB
  const out = overflow.shortenText(wide);
  assert.ok(!out.includes('�'));
  const [head, marker, tail] = out.split('\n');
  assert.equal(Buffer.byteLength(head), 3072);
  assert.equal(Buffer.byteLength(tail), 1024);
  assert.equal(marker, '[shortened: 36 KB]');
  // A current-turn result with text parts is shortened part by part; older turns keep theirs.
  const big = 'z'.repeat(40 * 1024);
  const items = [
    { role: 'user', content: 'old' }, { type: 'function_call', call_id: 'o', name: 'shell', arguments: '{}' }, { type: 'function_call_output', call_id: 'o', output: big },
    { role: 'user', content: 'now' }, { type: 'function_call', call_id: 'n', name: 'shell', arguments: '{}' }, { type: 'function_call_output', call_id: 'n', output: [{ type: 'input_text', text: big }] },
  ];
  const shrunk = overflow.shrinkForRetry(items);
  assert.equal(shrunk[2].output, big, 'an older turn is left to compaction');
  assert.match(shrunk[5].output[0].text, /\[shortened: 36 KB\]/);
});

// ================= Plan CLI path =================
test('plan CLI: the bridge marks a too-long prompt; the message stays generic', async () => {
  const { runGeneration } = await import('../companion/cli-bridge.mjs');
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'parity', 'fixtures');
  const fake = path.join(dir, 'fake-cli.mjs'), conf = path.join(dir, 'fake-cli.case.json');
  const seen: Record<string, { message: string; overflow: unknown }> = {};
  try {
    for (const c of ['too_long', 'today']) for (const kind of ['claude', 'codex']) {
      fs.writeFileSync(conf, JSON.stringify({ case: c }));
      try { await runGeneration({ provider: kind, prompt: 'hi', schema: { type: 'object' }, timeoutMs: 20000 }, { [`${kind}Path`]: fake, env: { HOME: temp, PATH: process.env.PATH } }); assert.fail('expected a failure'); }
      catch (e: any) { seen[`${kind}/${c}`] = { message: e.message, overflow: e.contextOverflow }; }
    }
  } finally { fs.rmSync(conf, { force: true }); }
  assert.deepEqual(seen['claude/too_long'], { message: 'Claude CLI exited unsuccessfully.', overflow: true });
  assert.deepEqual(seen['codex/too_long'], { message: 'Codex CLI exited unsuccessfully.', overflow: true });
  assert.equal(seen['claude/today'].overflow, undefined, 'a plan limit is not an overflow');
  assert.equal(seen['codex/today'].overflow, undefined);
  // Over the computer bridge the mark travels as a flag; the server error carries it with the same message.
  const relayed = bridgeError('Claude generation failed.', undefined, true) as any;
  assert.equal(relayed.message, 'Claude generation failed.');
  assert.equal(relayed.contextOverflow, true);
  assert.equal((bridgeError('Claude generation failed.') as any).contextOverflow, undefined);
  assert.equal(overflow.isContextOverflow(relayed, { provider: 'claude', billing: 'plan' }), true);
  assert.equal(overflow.isContextOverflow(new Error('Claude generation failed.'), { provider: 'claude', billing: 'plan' }), false);
});

test('plan CLI: a conversation over the bridge limit is an overflow with today\'s message', () => {
  const huge = 'q'.repeat(9 * 1024 * 1024);
  let error: any;
  try { prepareCliRequest({ input: [{ role: 'user', content: huge }], tools: [] }); } catch (e) { error = e; }
  assert.equal(error?.message, 'Conversation is too large for the CLI bridge. Compact this Bot’s history first.');
  assert.equal(error.contextOverflow, true);
  assert.equal(overflow.isContextOverflow(error, { provider: 'claude', billing: 'plan' }), true);
});

test('plan CLI: a marked CLI error forces one compaction of the stored history and asks for one retry', async () => {
  mode('on');
  const id = bot();
  seed(id);
  model.use(byCall(() => ({ output: [msg('unused')] })));
  const activity: string[] = [];
  let shrunk = 0;
  const hook = overflow.overflowRecovery({ userId: user.id, botId: id, signal: new AbortController().signal, provider: 'claude', billing: 'plan',
    onRecover: d => activity.push(d), shrink: () => { shrunk++; }, modelName: () => 'Claude Opus' });
  const cliError = bridgeError('Claude generation failed.', undefined, true);
  const before = loadHistory(id).length;
  assert.equal(await hook(cliError, { toolCall: false, streamedText: false }), true);
  assert.deepEqual(activity, [B131]);
  assert.equal(shrunk, 1);
  assert.equal(view(id).compactions, 1);
  assert.ok(loadHistory(id).length < before, 'stored history used for the CLI prompt was compacted');
  // Still too large after the retry: B13.2 with the model name.
  await assert.rejects(hook(cliError, { toolCall: false, streamedText: false }), (e: any) =>
    e.message === 'This chat is too long for Claude Opus, even after summarizing. Start a new chat, or switch this bot to a model with a larger context window.' && e.kind === 'overflow');
  assert.equal(view(id).compactions, 1, 'compaction is forced once');
});
