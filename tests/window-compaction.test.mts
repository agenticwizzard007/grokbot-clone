// S20: window-based compaction, old result shortening, summary anchors (flag window_compaction).
// MPR-35.4, MPR-35.5. Run: npm run test:window-compaction
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { startFakeModel, msg } from './parity/fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'window-compaction-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'window-compaction-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
});
for (const key of ['SWARM_FLAG_WINDOW_COMPACTION', 'SWARM_COMPACT_TOKENS', 'SWARM_COMPACT_CHARS', 'SWARM_COMPACT_KEEP_TURNS', 'SWARM_COMPACT_METHOD']) delete process.env[key];
const { db } = await import('../server/src/db.js');
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { appendHistory, loadHistory } = await import('../server/src/store.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { withUsage } = await import('../server/src/usage-context.js');
const memory = await import('../server/src/agent/memory.js');
const { maybeCompact, memoryConfig, windowTriggerTokens, windowLimitChars, shortenOldResults, shortenOldText, summaryPrompt, latestAsk, withActiveTask } = memory;
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'window@example.test', name: 'Window account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
const savedConfig = { ...memoryConfig };
after(async () => { await model.close(); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });
beforeEach(() => { Object.assign(memoryConfig, savedConfig); setOverride(user.id, 'window_compaction', null); });

const mode = (m: 'off' | 'log' | 'on') => setOverride(user.id, 'window_compaction', m === 'off' ? null : m);
const bot = () => createBot(user.id, { name: 'Window bot' }).id;
const KB = 1024;
const big = (label: string, kb: number) => `${label} `.padEnd(kb * KB, 'x');
const observations = (id: string) => db.prepare("SELECT kind,mode,decision,detail FROM gate_observations WHERE bot_id=? AND flag='window_compaction' ORDER BY rowid").all(id) as { kind: string; mode: string; decision: string; detail: string | null }[];
const compactions = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM compactions WHERE bot_id=?').get(id) as { n: number }).n;

/** n turns: a user ask, one tool call and its result (giant in the given turns), and a short reply. */
function history(turns: number, giant: number[], kb = 60) {
  const items: any[] = [];
  for (let k = 0; k < turns; k++) {
    items.push({ role: 'user', content: `Ask ${k}: check the garden log ${k}.` });
    items.push({ type: 'function_call', call_id: `c${k}`, name: 'read_file', arguments: JSON.stringify({ path: `log-${k}.txt` }) });
    items.push({ type: 'function_call_output', call_id: `c${k}`, output: giant.includes(k) ? big(`result-${k}`, kb) : `small result ${k}` });
    items.push(msg(`Done ${k}.`));
  }
  return items;
}

const OLD_PROMPT = `You compress a long-running AI assistant conversation so it can continue with less context.
Write a dense summary for the assistant itself (not for the user). Keep:
- who the user is, their goals, preferences and standing instructions
- decisions made, facts learned, names, numbers, URLs, file paths, IDs and account details (never passwords or secrets)
- what was done with which tools and the outcomes, including failures and what not to retry
- open tasks, promises made, and anything the assistant is waiting on
Drop pleasantries and step-by-step narration. Use short bullet points grouped under a few headings. Stay under 1,500 words.`;

// ---------------------------------------------------------------- MPR-35.4 trigger math
test('MPR-35.4: trigger is 50 percent of the window, clamped 24k..150k; 75k when unknown', () => {
  const none = {};
  assert.deepEqual(windowTriggerTokens(32_000, none), { tokens: 24_000, source: 'window' }); // 16k clamped up
  assert.deepEqual(windowTriggerTokens(128_000, none), { tokens: 64_000, source: 'window' });
  assert.deepEqual(windowTriggerTokens(200_000, none), { tokens: 100_000, source: 'window' });
  assert.deepEqual(windowTriggerTokens(1_000_000, none), { tokens: 150_000, source: 'window' }); // 500k clamped down
  for (const unknown of [undefined, null, 0, -5, Number.NaN]) assert.deepEqual(windowTriggerTokens(unknown, none), { tokens: 75_000, source: 'unknown' });
});

test('MPR-35.4: SWARM_COMPACT_TOKENS overrides every window; a blank or invalid value does not', () => {
  for (const w of [32_000, 128_000, 200_000, 1_000_000, undefined]) assert.deepEqual(windowTriggerTokens(w, { SWARM_COMPACT_TOKENS: '40000' }), { tokens: 40_000, source: 'env' });
  assert.equal(windowTriggerTokens(128_000, { SWARM_COMPACT_TOKENS: '' }).tokens, 64_000);
  assert.equal(windowTriggerTokens(128_000, { SWARM_COMPACT_TOKENS: 'lots' }).tokens, 64_000);
  assert.equal(windowTriggerTokens(undefined, { SWARM_COMPACT_TOKENS: '0' }).tokens, 75_000);
});

test('MPR-35.4: limit in chars is 4 per token; an explicit compactChars still wins', () => {
  assert.equal(windowLimitChars(32_000).chars, 96_000);
  assert.equal(windowLimitChars(1_000_000).chars, 600_000);
  assert.equal(windowLimitChars(undefined).chars, 300_000);
  memoryConfig.compactChars = 12_000;
  assert.deepEqual(windowLimitChars(1_000_000), { chars: 12_000, trigger: { tokens: 3_000, source: 'env' } });
});

// ---------------------------------------------------------------- MPR-35.5 shortening
test('MPR-35.5: results over 48 KB before the last 3 turns keep their first 3 KB plus "[shortened: <n> KB]"', () => {
  const items = history(6, [0, 2, 3, 5]);
  items[6] = { ...items[6], output: big('result-1', 40) }; // turn 1: under 48 KB, kept
  const frozen = JSON.stringify(items);
  const { items: out, shortened } = shortenOldResults(items);
  assert.equal(shortened, 2); // turns 0 and 2; turns 3..5 are the last 3
  assert.equal(JSON.stringify(items), frozen, 'input is not modified');
  assert.equal(out.length, items.length);
  const head = big('result-0', 60).slice(0, 3 * KB);
  assert.equal(out[2].output, `${head}\n[shortened: 57 KB]`);
  assert.ok(out[10].output.endsWith('\n[shortened: 57 KB]'));
  assert.equal(out[6], items[6]);
  for (const i of [14, 22]) assert.equal(out[i], items[i], 'last 3 turns are never shortened');
  assert.equal(out[0], items[0]);
});

test('MPR-35.5: shortening handles input_text parts, 48 KB exactly, multibyte text, and short histories', () => {
  assert.equal(shortenOldText('a'.repeat(48 * KB)), 'a'.repeat(48 * KB));
  const emoji = '\u{1F331}'.repeat(20 * KB); // 4 bytes each: 80 KB
  const cut = shortenOldText(emoji);
  assert.ok(!cut.includes('�'));
  assert.equal(cut, `${'\u{1F331}'.repeat(768)}\n[shortened: 77 KB]`);
  const items = history(4, []);
  items[2] = { ...items[2], output: [{ type: 'input_text', text: big('part', 50) }, { type: 'input_image', image_url: 'data:x' }] };
  const out = shortenOldResults(items).items;
  assert.match(out[2].output[0].text, /\n\[shortened: 47 KB\]$/);
  assert.equal(out[2].output[1], items[2].output[1]);
  const two = history(2, [0, 1]);
  assert.equal(shortenOldResults(two).items, two, 'fewer than 3 turns: nothing is old');
});

// ---------------------------------------------------------------- MPR-35.5 summary anchors
test('MPR-35.5: summary prompt anchors (snapshot); off keeps today\'s prompt', () => {
  assert.equal(summaryPrompt(false), OLD_PROMPT);
  assert.equal(summaryPrompt(true), `${OLD_PROMPT}

Start the summary with these two sections, in this order:
## Active task
The person's latest request, copied word for word from LATEST REQUEST below the transcript. Do not paraphrase it.
## Pending asks
Every earlier request that is not finished yet, one bullet each, or "- None".
Then the other headings. The latest message wins: when a newer message changes, replaces or cancels an earlier ask, follow the newer one and update or drop the older ask.`);
});

test('MPR-35.5: Active task is the latest ask verbatim, whatever the summarizer wrote', () => {
  const items = [{ role: 'user', content: '[Automatic summary of the earlier conversation, made to save space.] old' }, { role: 'user', content: [{ type: 'input_text', text: 'Book the 9am  train, not the 10am.' }] }, msg('ok'), { type: 'function_call_output', call_id: 'x', output: 'r' }];
  const ask = latestAsk(items);
  assert.equal(ask, 'Book the 9am  train, not the 10am.');
  assert.equal(latestAsk([{ role: 'user', content: '[Automatic summary of the earlier conversation] x' }]), '');
  assert.equal(withActiveTask('## Pending asks\n- None', ask), `## Active task\n${ask}\n\n## Pending asks\n- None`);
  assert.equal(withActiveTask(`## Active task\n${ask}\n## Pending asks\n- None`, ask), `## Active task\n${ask}\n## Pending asks\n- None`);
  assert.equal(withActiveTask('## Active task\nBook a train.\n\n## Pending asks\n- None', ask), `## Active task\n${ask}\n\n## Pending asks\n- None`);
  assert.equal(withActiveTask('anything', ''), 'anything');
});

// ---------------------------------------------------------------- maybeCompact by flag mode
/** 8 turns with four 60 KB results (turns 0, 1, 2, 4): ~250k chars. Over a 32k window's 96k limit, under today's 300k. */
function seeded() {
  const id = bot();
  const items = history(8, [0, 1, 2, 4]);
  appendHistory(id, items);
  return { id, items };
}
const summarizer = () => { model.use(() => ({ output: [msg('## Pending asks\n- None\n## Facts\n- Garden logs 0 to 7 were read.')] })); };
const compact = (id: string, items: any[], opts: { contextWindow?: number; force?: boolean } = {}) =>
  withUsage({ userId: user.id, botId: id }, () => maybeCompact(id, items, opts));

test('flag off: equals main (fixed 300k chars rule, no window lookup, no observations)', async () => {
  memoryConfig.compactMethod = 'summary';
  summarizer();
  const { id, items } = seeded();
  assert.equal(await compact(id, items, { contextWindow: 32_000 }), items);
  assert.equal(compactions(id), 0);
  assert.equal(model.requests.length, 0);
  assert.deepEqual(observations(id), []);
  // A forced compaction sends today's prompt and stores today's note, with results unshortened.
  const next = await compact(id, items, { contextWindow: 32_000, force: true });
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0].input[0].content, OLD_PROMPT);
  assert.doesNotMatch(model.requests[0].input[1].content, /LATEST REQUEST/);
  assert.match(next[0].content, /^\[Automatic summary of the earlier conversation, made to save space\. Treat it as your own notes\.\]\n## Pending asks/);
  assert.ok(!JSON.stringify(next).includes('[shortened:'));
  assert.deepEqual(observations(id), []);
});

test('flag log: today\'s rule decides; the would-trigger point is observed once', async () => {
  memoryConfig.compactMethod = 'summary';
  summarizer();
  mode('log');
  const { id, items } = seeded();
  assert.equal(await compact(id, items, { contextWindow: 32_000 }), items);
  assert.equal(await compact(id, items, { contextWindow: 32_000 }), items);
  assert.equal(compactions(id), 0);
  assert.equal(model.requests.length, 0);
  const rows = observations(id);
  assert.equal(rows.length, 1);
  assert.deepEqual({ kind: rows[0].kind, mode: rows[0].mode, decision: rows[0].decision }, { kind: 'trigger', mode: 'log', decision: 'would_compact' });
  const detail = JSON.parse(rows[0].detail!);
  assert.deepEqual({ w: detail.contextWindow, s: detail.source, t: detail.windowTriggerTokens, f: detail.fixedTriggerTokens }, { w: 32_000, s: 'window', t: 24_000, f: 75_000 });
  // A large window would wait where today's rule compacts: today's rule still compacts, and the
  // forced path records what would have been shortened, but shortens nothing.
  const next = await compact(id, items, { contextWindow: 1_000_000, force: true });
  assert.equal(compactions(id), 1);
  assert.ok(!JSON.stringify(next).includes('[shortened:'));
  assert.equal(model.requests[0].input[0].content, OLD_PROMPT);
  assert.deepEqual(observations(id).map(r => r.decision), ['would_compact', 'would_shorten']);
});

test('flag on: compacts at the window, shortens old results, and the summary carries the anchors', async () => {
  memoryConfig.compactMethod = 'summary';
  summarizer();
  mode('on');
  const { id, items } = seeded();
  const next = await compact(id, items, { contextWindow: 32_000 });
  assert.equal(compactions(id), 1);
  assert.equal(model.requests.length, 1);
  const [system, transcript] = model.requests[0].input;
  assert.equal(system.content, summaryPrompt(true));
  assert.ok(transcript.content.endsWith('\n\nLATEST REQUEST:\nAsk 7: check the garden log 7.'));
  const note = next[0].content as string;
  assert.ok(note.startsWith('[Automatic summary of the earlier conversation, made to save space. Treat it as your own notes. The latest message wins: if a later message conflicts with this summary, follow the later message.]\n## Active task\nAsk 7: check the garden log 7.\n\n## Pending asks\n- None'));
  // Kept turns (the last 4) are verbatim, except turn 4's 60 KB result, which is before the last 3.
  assert.deepEqual(next.slice(1).filter((it: any) => it.role === 'user').map((it: any) => it.content), ['Ask 4: check the garden log 4.', 'Ask 5: check the garden log 5.', 'Ask 6: check the garden log 6.', 'Ask 7: check the garden log 7.']);
  const kept4 = next.find((it: any) => it.type === 'function_call_output' && it.call_id === 'c4');
  assert.equal(kept4.output, `${big('result-4', 60).slice(0, 3 * KB)}\n[shortened: 57 KB]`);
  assert.deepEqual(loadHistory(id), next, 'stored history is the compacted history');
  assert.deepEqual(observations(id).map(r => [r.kind, r.decision]), [['shorten', 'shortened']]);
});

test('flag on: an unknown window keeps the 75k trigger; a 1M window waits until 150k', async () => {
  memoryConfig.compactMethod = 'summary';
  summarizer();
  mode('on');
  const a = seeded();
  assert.equal(await compact(a.id, a.items), a.items); // direct provider reports no window: 75k tokens
  assert.equal(compactions(a.id), 0);
  const b = bot();
  const items = history(8, [0, 1, 2, 3, 4, 5], 60); // ~370k chars: over 75k tokens, under 150k
  appendHistory(b, items);
  assert.equal(await compact(b, items, { contextWindow: 1_000_000 }), items);
  assert.equal(compactions(b), 0);
  assert.notEqual(await compact(b, items, { contextWindow: 128_000 }), items);
  assert.equal(compactions(b), 1);
});
