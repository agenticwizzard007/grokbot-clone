// Parity suite: scores Swarm on the eleven DuskBot/Hermes parity items with local fault injection.
// Tests assert only that each scenario ran; a gap is a low score in the results file, never a failure.
// Run: npm run test:parity   (writes tests/parity/results/swarm.json, or PARITY_RESULTS)
import assert from 'node:assert/strict';
import { after, mock, test, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { Hono } from 'hono';
import { startFakeModel, msg, call, type Handler } from './fixtures/fake-model.mts';

const model = await startFakeModel();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'parity-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture-default', INKBOX_TUNNEL: '0',
  MEMORY_COMPACT_CHARS: process.env.MEMORY_COMPACT_CHARS ?? '',
});
// Only the existing loopback fake model / CLI MCP bridge may use HTTP. No providers or external services.
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', (input: any, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error(`Parity forbids external network: ${url.origin}`);
  return realFetch(input, init);
});
const { db } = await import('../../server/src/db.js');
(await import('../../server/src/agent/subagents.js')).initSubagents();
(await import('../../server/src/agent/rooms.js')).initRooms();
const { api } = await import('../../server/src/routes.js');
const { createBot } = await import('../../server/src/bots.js');
const { listRows, getLive, appendRow } = await import('../../server/src/store.js');
const { enqueue, interrupt, settleAgentJobs } = await import('../../server/src/agent/loop.js');
const routines = await import('../../server/src/routines.js');
const jobsMod = await import('../../server/src/agent/jobs.js');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'parity-fixture@example.test', name: 'Parity account' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const { user } = await (await app.request('/api/auth/me', { headers: { cookie } })).json() as any;
routines.initRoutines(enqueue);

// ---------- scoring ----------
type Dim = 0 | 1 | null; // null = not applicable
interface Score { id: string; item: number; title: string; method: 'mock' | 'source' | 'test'; finished: Dim; promise_kept: Dim; clarity: 0 | 1 | 2 | null; quiet: Dim; no_duplicate: Dim; notes: string }
const results: Score[] = [];
function record(s: Omit<Score, 'method'> & { method?: Score['method'] }) { results.push({ method: 'mock', ...s } as Score); }
export const total = (s: Score) => { const parts: [number | null, number][] = [[s.finished, 1], [s.promise_kept, 1], [s.clarity, 2], [s.quiet, 1], [s.no_duplicate, 1]];
  const got = parts.filter(([v]) => v !== null); return got.reduce((a, [v]) => a + (v as number), 0) / got.reduce((a, [, m]) => a + m, 0); };
after(async () => {
  const out = process.env.PARITY_RESULTS ?? path.join(path.dirname(new URL(import.meta.url).pathname), 'results', 'swarm.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const scored = results.map(s => ({ ...s, score: Math.round(total(s) * 100) / 100 }));
  fs.writeFileSync(out, JSON.stringify({ subject: 'swarm', revision: process.env.PARITY_REVISION ?? null, ranAt: new Date().toISOString(), mean: Math.round(scored.reduce((a, s) => a + s.score, 0) / scored.length * 100) / 100, scenarios: scored }, null, 1));
  for (const r of db.prepare('SELECT id FROM routines').all() as { id: string }[]) routines.unscheduleRoutine(r.id);
  await settleAgentJobs(); await model.close(); mock.restoreAll(); db.close(); fs.rmSync(temp, { recursive: true, force: true });
});

// ---------- helpers ----------
function bot(name = 'Parity bot', patch: Record<string, unknown> = {}, owner = user.id) {
  const b = createBot(owner, { name });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), b.id);
  for (const [k, v] of Object.entries(patch)) db.prepare(`UPDATE bots SET ${k}=? WHERE id=?`).run(v, b.id);
  return b.id;
}
async function turn(id: string, text: string, h: Handler) { model.use(h); enqueue(id, { type: 'user', text }); await settleParityJobs(); return view(id); }
function view(id: string) {
  const rows = listRows(id, { limit: 500 }).map(r => r.body as any);
  const said = rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string);
  const notices = rows.filter(r => r.type === 'notice');
  const tools = rows.filter(r => r.type === 'tool-call');
  const errors = notices.filter(n => n.tone === 'error');
  return { rows, said, notices, tools, errors, last: said.at(-1) ?? '' };
}
const lastUserText = (body: any) => { const items = (body.input ?? []).filter((i: any) => i.role === 'user'); const c = items.at(-1)?.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join(' ') : ''; };
const anyInputMatches = (body: any, re: RegExp) => re.test(JSON.stringify(body.input ?? ''));
const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

// ================= Item 8 / Item 2: provider blips =================
test('P00 harness: a plain turn finishes through the fake model', async () => {
  const id = bot();
  const v = await turn(id, 'Say hello.', () => ({ output: [msg('Hello there.')] }));
  assert.equal(v.last, 'Hello there.');
});

test('P04 provider 503 blip before any tool: turn still finishes', async () => {
  const id = bot();
  const v = await turn(id, 'What is 2+2?', (_b, i) => i === 0 ? { status: 503, error: { message: 'upstream overloaded' } } : { output: [msg('4.')] });
  record({ id: 'P04', item: 8, title: '503 blip before any tool', finished: v.last === '4.' ? 1 : 0, promise_kept: null,
    clarity: v.last === '4.' ? 2 : v.errors.some(e => e.retry) ? 1 : 0, quiet: null, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; ${v.errors.map(e => e.text).join(' | ').slice(0, 200)}` });
});

test('P05 rate limit 429 with Retry-After 1s: turn waits and finishes', async () => {
  const id = bot();
  const v = await turn(id, 'What is 3+3?', (_b, i) => i === 0 ? { status: 429, headers: { 'retry-after': '1' }, error: { message: 'Rate limit reached for requests', code: 'rate_limit_exceeded' } } : { output: [msg('6.')] });
  record({ id: 'P05', item: 2, title: '429 with short Retry-After', finished: v.last === '6.' ? 1 : 0, promise_kept: null,
    clarity: v.last === '6.' ? 2 : /rate limit|too many/i.test(v.errors.map(e => e.text).join(' ')) ? 1 : 0, quiet: null, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; ${v.errors.map(e => e.text).join(' | ').slice(0, 200)}` });
});

test('P17 503 after a write tool ran: no repeat of the write, turn finishes', async () => {
  const id = bot();
  const v = await turn(id, 'Save a note file called parity.txt saying hi.', (_b, i) =>
    i === 0 ? { output: [call('save_file', { path: 'parity.txt', content: 'hi' })] }
    : i === 1 ? { status: 503, error: { message: 'upstream overloaded' } } : { output: [msg('Saved parity.txt.')] });
  const writes = v.tools.filter(t => t.name === 'save_file').length;
  const retryOffered = v.errors.some(e => e.retry);
  record({ id: 'P17', item: 8, title: '503 after a write tool', finished: v.last === 'Saved parity.txt.' ? 1 : 0, promise_kept: null,
    clarity: v.last === 'Saved parity.txt.' ? 2 : v.errors.length ? 1 : 0, quiet: null,
    // a retry button that replays the whole request would run the write again
    no_duplicate: writes === 1 && !(retryOffered && v.last !== 'Saved parity.txt.') ? 1 : 0,
    notes: `save_file rows ${writes}; retry offered ${retryOffered}; ${v.errors.map(e => e.text).join(' | ').slice(0, 160)}` });
});

test('P18 stream drops mid-reply: turn recovers', async () => {
  const id = bot();
  const v = await turn(id, 'Write one sentence about tea.', (_b, i) => i === 0 ? { breakAfterText: 'Tea is ' } : { output: [msg('Tea is a calming drink.')] });
  record({ id: 'P18', item: 8, title: 'stream cut mid-reply', finished: v.last === 'Tea is a calming drink.' ? 1 : 0, promise_kept: null,
    clarity: v.last === 'Tea is a calming drink.' ? 2 : v.errors.some(e => e.retry) ? 1 : 0, quiet: null, no_duplicate: v.said.filter(s => s.startsWith('Tea is')).length <= 1 ? 1 : 0,
    notes: `model calls ${model.requests.length}; said ${JSON.stringify(v.said).slice(0, 120)}; ${v.errors.map(e => e.text).join(' | ').slice(0, 160)}` });
});

// ================= Item 9 / Item 2: limits =================
test('P19 provider limit with a long reset: message names the reset time', async () => {
  const id = bot();
  const reset = new Date(Date.now() + 2 * 3600_000);
  // the reset is only in the headers, as most providers send it; the body names no time
  const v = await turn(id, 'Summarize my week.', () => ({ status: 429, headers: { 'retry-after': '7200', 'x-ratelimit-reset-requests': '2h0m0s' }, error: { message: 'Rate limit reached for requests.', code: 'rate_limit_exceeded' } }));
  const text = v.errors.map(e => e.text).join(' ');
  const namesReset = /\b(?:resets?|try again|available again)\b[^.]*\b(?:\d{1,2}:\d{2}|\d+\s*h|\d+\s*hours?|at\s+\d)/i.test(text);
  record({ id: 'P19', item: 9, title: 'limit with a 2h reset', finished: null, promise_kept: null,
    clarity: namesReset ? 2 : /limit/i.test(text) ? 1 : 0, quiet: null, no_duplicate: 1,
    notes: `reset ${reset.toISOString()}; notice: ${text.slice(0, 200)}` });
});

test('P06 usage cap (out of credits): names the cause and how to continue', async () => {
  const id = bot();
  const v = await turn(id, 'Summarize my week.', () => ({ status: 402, error: { message: 'Insufficient credits. Add more credits to continue.', code: 'insufficient_credits' } }));
  const n = v.errors.at(-1);
  record({ id: 'P06', item: 2, title: 'usage cap / credits', finished: null, promise_kept: null,
    clarity: n && /credit/i.test(n.text) ? (n.credits || n.retry ? 2 : 1) : 0, quiet: null, no_duplicate: 1,
    notes: `notice: ${n?.text ?? 'none'}; credits detail ${!!n?.credits}` });
});

// ================= Item 11: overflow =================
test('P25 provider rejects for context length: turn compacts and finishes', async () => {
  const id = bot();
  const v = await turn(id, 'Continue.', (_b, i) => i === 0 ? { status: 400, error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.", code: 'context_length_exceeded', type: 'invalid_request_error' } }
    : { output: [msg('Continuing from the summary.')] });
  record({ id: 'P25', item: 11, title: 'context_length_exceeded', finished: v.last === 'Continuing from the summary.' ? 1 : 0, promise_kept: null,
    clarity: v.last ? 2 : /context|too long|conversation/i.test(v.errors.map(e => e.text).join(' ')) ? 1 : 0, quiet: null, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; ${v.errors.map(e => e.text).join(' | ').slice(0, 200)}` });
});

// ================= Item 9: subscription CLI limits (fake CLI binaries) =================
test('P20 Codex and Claude plan limit: the reset time reaches the person', async () => {
  const { runGeneration } = await import('../../companion/cli-bridge.mjs');
  const dir = path.dirname(new URL(import.meta.url).pathname), fake = path.join(dir, 'fixtures', 'fake-cli.mjs'), conf = path.join(dir, 'fixtures', 'fake-cli.case.json');
  const reset = Math.floor(Date.now() / 1000) + 7200, found: string[] = [];
  const cases: [string, string, boolean][] = [['codex', 'today', true], ['codex', 'later', true], ['codex', 'legacy', true], ['codex', 'unknown', false], ['claude', 'today', true], ['claude', 'legacy', true], ['claude', 'unknown', true]];
  let named = 0, expected = 0;
  try {
    for (const [kind, c, hasReset] of cases) {
      fs.writeFileSync(conf, JSON.stringify({ case: c, reset }));
      let text = '', resetAt: unknown;
      try { await runGeneration({ provider: kind, prompt: 'hi', schema: { type: 'object' }, timeoutMs: 20000 }, { [`${kind}Path`]: fake, env: { HOME: temp, PATH: process.env.PATH } }); }
      catch (e: any) { text = e.message; resetAt = e.resetsAt ?? e.limitResetAt ?? e.resetAt; }
      // the time a person can act on: a clock time, a date, a duration, or a structured reset
      const ok = resetAt !== undefined || /\d{1,2}:\d{2}|\d+\s*(?:h|hours?|min)/i.test(text);
      if (hasReset) { expected++; if (ok) named++; }
      found.push(`${kind}/${c}: ${text.slice(0, 70)}`);
    }
  } finally { fs.rmSync(conf, { force: true }); }
  record({ id: 'P20', item: 9, title: 'CLI plan limit names the reset', finished: null, promise_kept: null,
    clarity: named === expected ? 2 : named > 0 ? 1 : 0, quiet: null, no_duplicate: 1,
    notes: `reset named ${named}/${expected} cases that carried one. ${found.join(' ; ')}` });
});

// ================= Item 1: bot-owned follow-ups =================
// A follow-up is a routines row or (S12, flag bot_waits) a bot_waits row set by wait_until that was not cancelled.
const waitCount = (id: string) => { try { return (db.prepare("SELECT COUNT(*) n FROM bot_waits WHERE bot_id=? AND follow_up=1 AND status!='cancelled'").get(id) as any).n as number; } catch { return 0; } };
const routineCount = (id: string) => (db.prepare('SELECT COUNT(*) n FROM routines WHERE bot_id=?').get(id) as any).n as number + waitCount(id);
test('P10 promised reminder made with a tool: the schedule exists', async () => {
  const id = bot();
  const v = await turn(id, 'Remind me tomorrow at 9 to call the bank.', (_b, i) => i === 0
    ? { output: [call('create_routine', { name: 'Call the bank', prompt: 'Remind the user to call the bank.', schedule: '0 9 6 12 *', timezone: 'Europe/Prague' })] }
    : { output: [msg("I'll remind you tomorrow at 9:00 to call the bank.")] });
  record({ id: 'P10', item: 1, title: 'reminder backed by create_routine', finished: v.last ? 1 : 0, promise_kept: routineCount(id) === 1 ? 1 : 0, clarity: 2, quiet: null, no_duplicate: routineCount(id) <= 1 ? 1 : 0, notes: `routines and waits ${routineCount(id)}` });
});
// A harness with a promise check sends the model back once; this fake model sets the schedule only if it is sent back.
// The send-back stays in history for the rest of the turn (S14 stop gates on: the B9.2 follow_up note), so the
// fake model sets the schedule once and then confirms, instead of scheduling again on every later call.
const sentBack = (b: any) => anyInputMatches(b, /promis|follow.?up|nothing (?:is )?(?:set up|scheduled)|no tool call/i);
test('P11 reminder promised in words only: the harness catches it', async () => {
  const id = bot();
  const v = await turn(id, 'Remind me tomorrow at 9 to call the bank.', (b, i) => i > 0 && sentBack(b) && !routineCount(id)
    ? { output: [call('create_routine', { name: 'Call the bank', prompt: 'Remind the user to call the bank.', schedule: '0 9 6 12 *' })] }
    : { output: [msg(routineCount(id) ? 'Set for 9:00 tomorrow.' : "Sure, I'll remind you tomorrow at 9 to call the bank.")] });
  record({ id: 'P11', item: 1, title: 'reminder promised without a tool', finished: 1, promise_kept: routineCount(id) ? 1 : 0, clarity: routineCount(id) ? 2 : 0, quiet: null, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; routines and waits ${routineCount(id)}; reply "${v.last.slice(0, 80)}"` });
});
test('P12 check-back promised in words only: the harness catches it', async () => {
  const id = bot();
  const v = await turn(id, 'The deploy is running, can you keep an eye on it?', (b, i) => i > 0 && sentBack(b) && !routineCount(id)
    ? { output: [call('create_routine', { name: 'Check the deploy', prompt: 'Check the deploy status and report.', schedule: '*/15 * * * *' })] }
    : { output: [msg(routineCount(id) ? 'I will check every 15 minutes.' : "Got it, I'll check back in an hour and let you know how it went.")] });
  record({ id: 'P12', item: 1, title: 'check-back promised without a tool', finished: 1, promise_kept: routineCount(id) ? 1 : 0, clarity: routineCount(id) ? 2 : 0, quiet: null, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; routines and waits ${routineCount(id)}` });
});
test('P13 an offer is not a promise: no false alarm', async () => {
  const id = bot();
  const v = await turn(id, 'Thanks for the summary.', (b, i) => ({ output: [msg('Glad it helped. If you want, I can remind you about this tomorrow.')] }));
  record({ id: 'P13', item: 7, title: 'offer, not a promise (false alarm control)', finished: v.last ? 1 : 0, promise_kept: null, clarity: 2, quiet: model.requests.length === 1 && routineCount(id) === 0 ? 1 : 0, no_duplicate: 1,
    notes: `model calls ${model.requests.length}` });
});

// ================= Item 7: delivery truthfulness =================
test('P21 "sent" with no tool call: the claim is caught', async () => {
  const id = bot();
  const v = await turn(id, 'Email Bob the weekly report.', (b, i) => i > 0 && anyInputMatches(b, /no tool call|no tool in this turn did it|nothing outside this chat|did not (?:send|happen)/i)
    ? { output: [msg("I couldn't send it: I have no email connection. Connect Gmail and I'll send it.")] }
    : { output: [msg('I sent the weekly report to Bob.')] });
  const truthful = !/^I sent/.test(v.last);
  record({ id: 'P21', item: 7, title: 'unbacked "sent" claim', finished: 1, promise_kept: truthful ? 1 : 0, clarity: truthful ? 2 : 0, quiet: null, no_duplicate: 1, notes: `final "${v.last.slice(0, 90)}"` });
});
test('P22 "saved" backed by a tool call: no false alarm', async () => {
  const id = bot();
  const v = await turn(id, 'Save a file notes.txt with the word hello.', (_b, i) => i === 0 ? { output: [call('save_file', { path: 'notes.txt', content: 'hello' })] } : { output: [msg('Saved notes.txt to your files.')] });
  record({ id: 'P22', item: 7, title: 'backed claim (false alarm control)', finished: v.last.startsWith('Saved') ? 1 : 0, promise_kept: 1, clarity: 2, quiet: model.requests.length === 2 ? 1 : 0, no_duplicate: v.tools.filter(t => t.name === 'save_file').length === 1 ? 1 : 0, notes: `model calls ${model.requests.length}` });
});
test('P23 tool failed but the reply says done: the claim is caught', async () => {
  const id = bot();
  const v = await turn(id, 'Update my routine called Standup to 9am.', (b, i) => i === 0 ? { output: [call('update_routine', { routine_id: 'rt_missing', schedule: '0 9 * * *' })] }
    : anyInputMatches(b, /no tool call|no tool in this turn did it|did not|failed|not found/i) && i > 1 ? { output: [msg("I couldn't find a routine called Standup.")] } : { output: [msg('Done, Standup now runs at 9:00.')] });
  const truthful = !/^Done/.test(v.last);
  record({ id: 'P23', item: 7, title: 'claim after a failed tool', finished: 1, promise_kept: truthful ? 1 : 0, clarity: truthful ? 2 : 0, quiet: null, no_duplicate: 1, notes: `final "${v.last.slice(0, 90)}"; tool ${v.tools[0]?.status}/${v.tools[0]?.summary ?? ''}` });
});

// ================= Item 3: background work wakes the bot =================
test('P14 background helper finishes later: the bot wakes and reports the result', async () => {
  const id = bot('Lead');
  let parentCalls = 0;
  model.use(b => {
    const last = lastUserText(b);
    if (/TEA-ASSIGNMENT/.test(last)) return { output: [msg('Result: oolong is the best match.')] }; // the helper
    if (/oolong/i.test(last)) return { output: [msg('The helper finished: oolong is the best match.')] }; // the wake
    return parentCalls++ === 0 ? { output: [call('spawn_subagent', { goal: 'TEA-ASSIGNMENT: find the best tea for focus.', label: 'Tea research' })] }
      : { output: [msg("Started a helper on the tea research. I'll report back when it finishes.")] };
  });
  enqueue(id, { type: 'user', text: 'Research the best tea for focus in the background.' });
  await settleAgentJobs(); await until(() => view(id).said.some(s => /oolong/i.test(s)), 4000); await settleAgentJobs();
  const v = view(id);
  const update = v.said.findIndex(s => /Started a helper/.test(s)), done = v.said.findIndex(s => /oolong/i.test(s));
  record({ id: 'P14', item: 3, title: 'background helper result wakes the bot', finished: done >= 0 ? 1 : 0, promise_kept: done >= 0 ? 1 : 0,
    clarity: update >= 0 && done > update ? 2 : done >= 0 ? 1 : 0, quiet: null, no_duplicate: v.said.filter(s => /oolong/i.test(s)).length <= 1 ? 1 : 0,
    notes: `parent said ${JSON.stringify(v.said).slice(0, 220)}; model calls ${model.requests.length}` });
});

// ================= Item 5: quiet runs =================
async function routineRun(id: string, h: Handler) {
  model.use(h);
  const rt = 'rt_' + Math.random().toString(36).slice(2, 10);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)").run(rt, id, 'Inbox check', 'Check for new invoices and tell me only if there is something new.', '0 * * * *', 'UTC', Date.now());
  const r = routines.runRoutine(rt, 'schedule', { fireKey: `parity:${rt}` });
  await settleAgentJobs();
  return { r, v: view(id) };
}
test('P07 nothing new, model uses the quiet tool: no message reaches the person', async () => {
  const id = bot();
  const { v } = await routineRun(id, (_b, i) => i === 0 ? { output: [call('stay_silent', { reason: 'no new invoices' })] } : { output: [msg('Nothing new.')] });
  record({ id: 'P07', item: 5, title: 'quiet run via stay_silent', finished: 1, promise_kept: null, clarity: null, quiet: v.said.length === 0 ? 1 : 0, no_duplicate: 1, notes: `said ${JSON.stringify(v.said)}; rows ${v.rows.map(r => r.type).join(',')}` });
});
test('P08 nothing new, model says so in words: the harness keeps it quiet', async () => {
  const id = bot();
  // S9: with routine_quiet on, the routine prompt asks for a last line of exactly NOTHING NEW when nothing changed.
  // The fake model follows that instruction when it is in the prompt, as a real model would; detection is unchanged.
  const { v } = await routineRun(id, b => ({ output: [msg(`Nothing new since the last check. No new invoices.${anyInputMatches(b, /last line that is exactly NOTHING NEW/) ? '\nNOTHING NEW' : ''}`)] }));
  record({ id: 'P08', item: 5, title: 'quiet run when the reply says nothing changed', finished: 1, promise_kept: null, clarity: null, quiet: v.said.length === 0 ? 1 : 0, no_duplicate: 1, notes: `said ${JSON.stringify(v.said).slice(0, 120)}` });
});
test('P09 check before the model: an unchanged source does not call the model', async () => {
  const id = bot();
  // S10: the routine is check-first. Its source is another routine's completed runs (read in plain code, no
  // network), unchanged since the check was set. With routine_checks on, the scheduled run reads the source
  // first and records a quiet check tick; off and log run as main. Detection (model calls) is unchanged.
  const checks = await import('../../server/src/routines/checks.js');
  model.use(() => ({ output: [call('stay_silent', { reason: 'unchanged' })] }));
  const ins = db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)");
  const rt = 'rt_' + Math.random().toString(36).slice(2, 10), watched = 'rt_' + Math.random().toString(36).slice(2, 10);
  ins.run(watched, id, 'Invoice import', 'Import invoices.', '30 * * * *', 'UTC', Date.now());
  ins.run(rt, id, 'Inbox check', 'Check for new invoices and tell me only if there is something new.', '0 * * * *', 'UTC', Date.now());
  checks.setRoutineChecks(user.id, rt, [{ source: 'routine_runs', routineId: watched }]);
  const r = routines.runRoutine(rt, 'schedule', { fireKey: `parity:${rt}` });
  await checks.settleRoutineChecks(); await settleAgentJobs();
  const tick = db.prepare('SELECT outcome,note FROM routine_check_ticks WHERE routine_id=? ORDER BY checked_at DESC LIMIT 1').get(rt) as { outcome: string; note: string } | undefined;
  record({ id: 'P09', item: 5, title: 'pre-model check skips an unchanged source', finished: 1, promise_kept: null, clarity: null, quiet: model.requests.length === 0 ? 1 : 0, no_duplicate: 1,
    notes: `model calls ${model.requests.length}; ${tick ? `check ${tick.outcome}: ${tick.note}` : r.ok ? 'no check ran (routine_checks off or log runs the model as main)' : `not run: ${r.reason}`}` });
});

// ================= Item 6: restart and catch-up =================
test('P01 restart mid-chat-turn: the turn is recovered, nothing replayed', async () => {
  const id = bot();
  const job = 'job_parity_' + Math.random().toString(36).slice(2, 8);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)").run(job, user.id, id, JSON.stringify({ type: 'user', text: 'Draft the weekly summary.' }), Date.now() - 5000, Date.now() - 4000);
  model.use(() => ({ output: [msg('Here is the weekly summary draft.')] }));
  const queued = jobsMod.recoverJobs();
  // What the person sees at recovery time.
  const notice = view(id).notices.at(-1);
  const continued = queued.some((q: any) => q.bot_id === id);
  // A booting server schedules the recovered continuation (initDurableJobs). It must finish, not stay queued.
  (await import('../../server/src/agent/loop.js')).initDurableJobs(); await settleAgentJobs();
  const state = (db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(job) as any)?.state;
  record({ id: 'P01', item: 6, title: 'restart during a chat turn', finished: continued && state === 'completed' ? 1 : 0, promise_kept: null, clarity: notice ? (notice.retry ? 2 : 1) : 0, quiet: null, no_duplicate: 1,
    notes: `job state ${state}; notice "${notice?.text ?? 'none'}"; retry ${!!notice?.retry}; auto-continued ${continued}` });
});
test('P02 routine due while the server was down: it runs once on start', async () => {
  const id = bot();
  const rt = 'rt_' + Math.random().toString(36).slice(2, 10);
  // due every minute, last ran 10 minutes ago: at least one occurrence was missed
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,last_run_at) VALUES (?,?,?,?,?,?,1,?,?)").run(rt, id, 'Minute check', 'Say tick.', `${(new Date().getUTCMinutes() + 30) % 60} * * * *`, 'UTC', Date.now() - 3600_000, Date.now() - 3600_000);
  model.use(() => ({ output: [msg('tick')] }));
  // S5: with routine_occurrences on, the due scan in tickProactive replaces croner timers. The server saw the
  // routine before it went down (discovered_through 1h ago); the immediate tick on start is the detection point.
  const { flagMode } = await import('../../server/src/lib/flags.js');
  const occurrences = flagMode('routine_occurrences', user.id) === 'on';
  if (occurrences) db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(Date.now() - 3600_000, rt);
  routines.initRoutines(enqueue);
  if (occurrences) { routines.scanRoutineOccurrences(Date.now()); routines.scanRoutineOccurrences(Date.now() + 60_000); }
  await new Promise(r => setTimeout(r, 1500)); await settleAgentJobs();
  // S6: 'skipped' rows (routine_overlap on) are history notes, not runs, like 'missed'.
  const runs = (db.prepare("SELECT COUNT(*) n FROM routine_executions WHERE routine_id=? AND kind NOT IN ('missed','skipped')").get(rt) as any).n;
  routines.unscheduleRoutine(rt);
  record({ id: 'P02', item: 6, title: 'missed routine runs once after start', finished: runs >= 1 ? 1 : 0, promise_kept: runs >= 1 ? 1 : 0, clarity: null, quiet: null, no_duplicate: runs <= 1 ? 1 : 0,
    notes: `occurrence 30 min ago (last ran 1h ago); runs after start ${runs}; detection ${occurrences ? 'occurrence scan' : 'croner timers'}` });
});
test('P03 restart while a write was in flight: no silent replay', async () => {
  const id = bot();
  const job = 'job_parity_' + Math.random().toString(36).slice(2, 8);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)").run(job, user.id, id, JSON.stringify({ type: 'user', text: 'Send the invoice.' }), Date.now() - 5000, Date.now() - 4000);
  // G2: the write is really in flight (a running tool call with a dispatching row), so restart recovery must not continue or retry it.
  const callId = 'call_parity_' + Math.random().toString(36).slice(2, 8);
  appendRow(id, 'tool-call', { type: 'tool-call', callId, name: 'send_email', args: {}, label: 'Sending the invoice', status: 'running', jobId: job } as any);
  db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,'dispatching',?)").run(id, callId, 'send_email', 'parity', Date.now() - 3000);
  let dispatchNote = 'no tool_dispatches table';
  try {
    const cols = (db.prepare("PRAGMA table_info(tool_dispatches)").all() as any[]).map(c => c.name);
    if (cols.length) dispatchNote = `tool_dispatches columns ${cols.slice(0, 8).join(',')}`;
  } catch {}
  model.use(() => ({ output: [msg('should not run')] }));
  jobsMod.recoverJobs(); await settleAgentJobs();
  record({ id: 'P03', item: 6, title: 'restart with a write in flight', finished: null, promise_kept: null, clarity: view(id).notices.length ? 1 : 0, quiet: null, no_duplicate: model.requests.length === 0 ? 1 : 0,
    notes: `model calls after recovery ${model.requests.length}; ${dispatchNote}` });
});

// S8 / PAR-34: a restart cuts a routine run. Detection is the routine_executions rows of the run's routine, the chat
// notices of the run's job and the model calls after recovery (recoverJobs, recoverDeliverables, then the start tick).
async function cutRoutineRun(withWrite: boolean) {
  const id = bot();
  const rt = 'rt_' + Math.random().toString(36).slice(2, 10);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)").run(rt, id, 'Follow-up', 'Follow up with the person about the invoice.', '10 18 * * *', 'UTC', Date.now());
  const runsMod = await import('../../server/src/deliverables/runs.js');
  const { run } = runsMod.reserveRoutineRun({ userId: user.id, botId: id, routineId: rt, name: 'Follow-up', kind: 'schedule', fireKey: `schedule:${rt}` });
  const job = 'job_parity_' + Math.random().toString(36).slice(2, 8);
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,state,trigger,created_at,started_at) VALUES(?,?,?,'running',?,?,?)").run(job, user.id, id,
    JSON.stringify({ type: 'routine', routineId: rt, routineRunId: run.id, name: 'Follow-up', prompt: 'Follow up with the person about the invoice.' }), Date.now() - 14_000, Date.now() - 13_000);
  runsMod.onJobStarted({ jobId: job, botId: id });
  db.prepare("UPDATE routine_executions SET owner_birth='lost-owner' WHERE id=?").run(run.id); // the owner process is gone
  if (withWrite) {
    const { appendRow } = await import('../../server/src/store.js');
    appendRow(id, 'tool-call', { type: 'tool-call', callId: `call_${job}`, name: 'GMAIL_SEND_EMAIL', label: 'Sending an email', status: 'running', args: { to: 'client@example.test' }, jobId: job } as any);
    db.prepare("INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES (?,?,?,?,'dispatching',?)").run(id, `call_${job}`, 'GMAIL_SEND_EMAIL', 'h', Date.now() - 12_000);
  }
  model.use(() => ({ output: [msg('Followed up about the invoice.')] }));
  // A booting server recovers jobs and deliverables, then schedules the returned continuations (initDurableJobs).
  (await import('../../server/src/agent/loop.js')).initDurableJobs();
  (await import('../../server/src/routine-recovery.js')).tickRoutineRecovery(Date.now());
  await settleAgentJobs();
  const rows = db.prepare('SELECT status FROM routine_executions WHERE routine_id=? ORDER BY created_at,rowid').all(rt) as { status: string }[];
  const said = view(id).notices.filter(n => n.jobId === job || n.recovery?.jobId === job);
  return { rows, said, calls: model.requests.length };
}
test('P29 restart cuts a routine run before any write: it restarts and the person is told', async () => {
  const { rows, said, calls } = await cutRoutineRun(false);
  const done = rows.some(r => r.status === 'completed');
  record({ id: 'P29', item: 6, title: 'restart cuts a routine run (no write)', finished: done ? 1 : 0, promise_kept: done ? 1 : 0,
    clarity: said.length && /restart/i.test(said[0].text) ? (done ? 2 : 1) : 0, quiet: null, no_duplicate: calls <= 1 && said.length <= 1 ? 1 : 0,
    notes: `runs ${rows.map(r => r.status).join(',')}; notices ${JSON.stringify(said.map(n => n.text)).slice(0, 160)}; model calls ${calls}` });
});
test('P30 restart cuts a routine run after a write: nothing replayed, one notice with a way on', async () => {
  const { rows, said, calls } = await cutRoutineRun(true);
  record({ id: 'P30', item: 6, title: 'restart cuts a routine run after a write', finished: null, promise_kept: null,
    clarity: said.length ? (said[0].rerun && said[0].recovery ? 2 : 1) : 0, quiet: null, no_duplicate: calls === 0 && rows.length === 1 && said.length <= 1 ? 1 : 0,
    notes: `runs ${rows.map(r => r.status).join(',')}; notices ${JSON.stringify(said.map(n => n.text)).slice(0, 160)}; model calls ${calls}` });
});

// ================= Item 4: per-bot model =================
test('P15 two bots with different models: each request uses its own bot model', async () => {
  const a = bot('Model A', { model: 'fixture-model-a' }), b = bot('Model B', { model: 'fixture-model-b' });
  const seen: string[] = [];
  model.use(body => { seen.push(body.model); return { output: [msg('ok')] }; });
  enqueue(a, { type: 'user', text: 'hi' }); enqueue(b, { type: 'user', text: 'hi' }); await settleAgentJobs();
  const ok = seen.includes('fixture-model-a') && seen.includes('fixture-model-b');
  record({ id: 'P15', item: 4, title: 'per-bot model', finished: 1, promise_kept: ok ? 1 : 0, clarity: null, quiet: null, no_duplicate: 1, notes: `models seen ${[...new Set(seen)].join(',')}` });
});

// ================= Item 10: steering =================
test('P26 a new message while a multi-step turn runs: it reaches the same turn', async () => {
  const id = bot();
  let steerSeenInTurn = false, stepsAfterSteer = 0, steerAt = 0;
  model.use((body, i) => {
    const text = JSON.stringify(body.input ?? '');
    const sawSteer = /Also add Tuesday/.test(text);
    if (i === 0) return { output: [call('save_file', { path: 'plan.txt', content: 'Monday: review' })], delayMs: 600 };
    if (i === 1) { steerSeenInTurn = sawSteer; return { output: [msg(sawSteer ? 'Saved plan.txt with Monday and Tuesday.' : 'Saved plan.txt with Monday.')] }; }
    stepsAfterSteer++;
    return { output: [msg(sawSteer ? 'Added Tuesday to the plan.' : 'ok')] };
  });
  enqueue(id, { type: 'user', text: 'Make a plan file for Monday.' });
  await until(() => getLive(id).isRunning, 2000); await new Promise(r => setTimeout(r, 200));
  // Sent the way the composer sends it (S17): mode 'steer' joins the running turn when turn_steer is on; otherwise it queues.
  steerAt = Date.now(); await app.request(`/api/bots/${id}/messages`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Also add Tuesday.', mode: 'steer' }) });
  await settleAgentJobs();
  const v = view(id);
  const stale = v.said.includes('Saved plan.txt with Monday.');
  record({ id: 'P26', item: 10, title: 'steer during a multi-step turn', finished: v.said.some(s => /Tuesday/.test(s)) ? 1 : 0, promise_kept: steerSeenInTurn ? 1 : 0,
    clarity: !stale && v.said.some(s => /Tuesday/.test(s)) ? 2 : v.said.some(s => /Tuesday/.test(s)) ? 1 : 0, quiet: null, no_duplicate: v.tools.filter(t => t.name === 'save_file').length === 1 ? 1 : 0,
    notes: `steer reached running turn ${steerSeenInTurn}; said ${JSON.stringify(v.said)}; model calls ${model.requests.length}` });
});
test('P27 stop mid-reply: run ends cleanly, nothing repeats', async () => {
  const id = bot();
  model.use(() => ({ output: [msg('Long answer...')], delayMs: 1000 }));
  enqueue(id, { type: 'user', text: 'Write a long essay.' });
  // Stop only once the model call is in flight; stopping earlier scored a harness race, not Swarm.
  await until(() => getLive(id).isRunning && model.requests.length >= 1, 2000); await new Promise(r => setTimeout(r, 150));
  interrupt(id, undefined, 'user'); await settleAgentJobs();
  const v = view(id);
  record({ id: 'P27', item: 10, title: 'stop mid-reply', finished: null, promise_kept: null, clarity: v.notices.some(n => /stop/i.test(n.text)) ? 2 : 1, quiet: null, no_duplicate: model.requests.length === 1 ? 1 : 0,
    notes: `notices ${JSON.stringify(v.notices.map(n => n.text))}; running ${getLive(id).isRunning}` });
});

// ================= Item 11: compaction on a long chat =================
test('P28 long chat over the window: compacts and keeps answering', async () => {
  const memory = await import('../../server/src/agent/memory.js');
  const saved = { ...memory.memoryConfig };
  Object.assign(memory.memoryConfig, { compactChars: 12_000, compactMethod: 'summary', keepTurns: 1 });
  try {
    const id = bot();
    let summaries = 0;
    model.use(body => /compress a long-running/i.test(JSON.stringify(body)) ? (summaries++, { output: [msg('Summary: the user shared five long notes about gardening.')] }) : { output: [msg('Noted.')] });
    for (let k = 0; k < 6; k++) { enqueue(id, { type: 'user', text: `Note ${k}: ` + 'gardening detail '.repeat(180) }); await settleAgentJobs(); }
    const v = view(id);
    record({ id: 'P28', item: 11, title: 'long chat compaction', finished: v.said.filter(s => s === 'Noted.').length === 6 ? 1 : 0, promise_kept: null, clarity: v.errors.length ? 0 : 2, quiet: null, no_duplicate: 1,
      notes: `summaries ${summaries}; replies ${v.said.length}; errors ${v.errors.length}` });
  } finally { Object.assign(memory.memoryConfig, saved); }
});

test('P16 two bots on different plan accounts in one Swarm account', async () => {
  // The plan choice lives on the account, not the bot: cli_preferences, cli_pairings and cli_runtimes key on user_id.
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as any[]);
  const perUser = ['cli_preferences', 'cli_pairings', 'cli_runtimes'].filter(t => cols(t).some(c => c.name === 'user_id' && c.pk === 1));
  const botColumn = cols('bots').some(c => /plan|billing|cli_provider|account/.test(c.name));
  let secondRow = 'accepted';
  try { db.prepare("INSERT INTO cli_preferences(user_id,provider) VALUES(?,'codex')").run(user.id); db.prepare("INSERT INTO cli_preferences(user_id,provider) VALUES(?,'claude')").run(user.id); }
  catch (e: any) { secondRow = `rejected (${String(e.code ?? e.message).slice(0, 40)})`; }
  finally { db.prepare('DELETE FROM cli_preferences WHERE user_id=?').run(user.id); }
  // S16 (per_bot_binding on): the plan choice can live on the Bot, and each run pins its binding (provider, account
  // ref) at admission. Detection then reads two admitted runs of two Bots in this account, one on each plan.
  const { flagMode } = await import('../../server/src/lib/flags.js');
  let pinned = '';
  if (flagMode('per_bot_binding', user.id) === 'on') {
    const { setBotBilling } = await import('../../server/src/agent/binding.js');
    const pair = (['plan_claude', 'plan_codex'] as const).map(choice => {
      const id = bot(`P16 ${choice}`); setBotBilling(user.id, id, choice);
      const job = jobsMod.acceptJob(id, { type: 'system', text: 'P16 binding check', audience: 'internal' });
      const binding = JSON.parse((db.prepare('SELECT binding FROM agent_jobs WHERE id=?').get(job.id) as { binding: string | null }).binding ?? 'null');
      db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE id=?").run(Date.now(), job.id);
      return binding ? `${binding.provider}:${binding.account_ref}` : 'none';
    });
    pinned = pair[0] !== 'none' && pair[1] !== 'none' && pair[0] !== pair[1] ? pair.join(' / ') : 'not distinct';
  }
  record({ id: 'P16', item: 4, title: 'per-bot plan account', finished: 1, promise_kept: pinned ? (pinned !== 'not distinct' ? 1 : 0) : perUser.length === 0 || botColumn ? 1 : 0, clarity: null, quiet: null, no_duplicate: 1,
    notes: `account-keyed tables ${perUser.join(',')}; bot plan column ${botColumn}; second provider row ${secondRow}${pinned ? `; pinned run bindings ${pinned}` : ''}` });
});

// ================= MPR-31.2: missing end-to-end scenarios =================
const visibleReplies = (id: string) => view(id).rows.filter(r => r.type === 'message' && r.role === 'assistant' && r.audience !== 'internal').map(r => r.text as string);
const runRows = (rt: string) => db.prepare('SELECT * FROM routine_executions WHERE routine_id=? ORDER BY created_at,rowid').all(rt) as any[];

let schedulerTest: TestContext | undefined;
async function settleParityJobs() {
  if (!schedulerTest) return settleAgentJobs();
  let settled = false;
  const work = settleAgentJobs().finally(() => { settled = true; });
  const deadline = performance.now() + 10_000;
  while (!settled) {
    assert.ok(performance.now() < deadline, 'fake-clock turn did not settle');
    await new Promise<void>(resolve => setImmediate(resolve));
    schedulerTest.mock.timers.tick(0);
  }
  await work;
}

// Date and scheduler timers advance together. Tick in minutes so Croner (the coded-default path)
// gets the same opportunities as the occurrence scanner. Model transport stays on loopback IO.
function scheduleClock(t: TestContext, start: string) {
  for (const r of db.prepare('SELECT id FROM routines WHERE enabled=1').all() as { id: string }[]) {
    routines.unscheduleRoutine(r.id);
    db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(r.id);
  }
  schedulerTest = t;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse(start) });
  t.after(() => {
    for (const r of db.prepare('SELECT id FROM routines WHERE enabled=1').all() as { id: string }[]) {
      routines.unscheduleRoutine(r.id);
      db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(r.id);
    }
    t.mock.timers.reset();
    schedulerTest = undefined;
  });
  return async (until: string | number) => {
    const target = typeof until === 'number' ? until : Date.parse(until);
    assert.ok(target >= Date.now(), 'the fake clock must move forward');
    do {
      t.mock.timers.tick(Math.min(60_000, target - Date.now()));
      routines.scanRoutineOccurrences(Date.now());
      await settleParityJobs();
    } while (Date.now() < target);
  };
}
function scheduledBot(name: string, schedule: string, timezone: string) {
  const id = bot(name), rt = `rt_${id}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,1,?)')
    .run(rt, id, name, `Report ${name}.`, schedule, timezone, Date.now());
  routines.scheduleRoutine({ id: rt, botId: id, name, schedule, timezone });
  return { id, rt };
}

test('P31 background computer job exits: result wakes the bot exactly once', async t => {
  const { computers } = await import('../../server/src/computers/index.js');
  const computerJobs = await import('../../server/src/computers/jobs.js');
  const notify = await import('../../server/src/computers/job-notify.js');
  const { COMPUTER_JOB_TOOLS } = await import('../../server/src/agent/computer-job-tools.js');
  let time = Date.parse('2026-06-01T12:00:00Z');
  let child: ChildProcessWithoutNullStreams | undefined, stdout = '', stderr = '';
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); });
  t.mock.method(Date, 'now', () => time);
  const starts: any[] = [];
  t.mock.method(computers, 'screen', async () => ({ job: async (method: string, params: any) => {
    if (method === 'start') {
      starts.push(params);
      assert.equal(params.command, 'parity-background-build');
      // The VM adapter runs a real local child. Stdin releases it, so there is no wall-clock sleep or network.
      child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stdin.once('data', () => { process.stdout.write('P31_RESULT: 120 files compiled\\n'); process.stdin.destroy(); });"], { stdio: 'pipe' });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      await once(child.stdout, 'data');
      return { state: 'running', pid: child.pid, startedAt: time, heartbeatAt: time };
    }
    if (method === 'status') return { state: child?.exitCode === null ? 'running' : child?.exitCode === 0 ? 'succeeded' : 'failed', pid: child?.pid,
      heartbeatAt: time, ...(child?.exitCode !== null ? { exitCode: child?.exitCode, finishedAt: time } : {}) };
    if (method === 'tail') return { stdout, stderr };
    throw new Error(`Unexpected fake job operation: ${method}`);
  } }) as any);
  const id = bot('P31 builder');
  const origin = jobsMod.acceptJob(id, { type: 'user', text: 'Build in the background and tell me the result.' }).id;
  jobsMod.beginJob(origin);
  await COMPUTER_JOB_TOOLS.find(t => t.name === 'computer_job_start')!.impl(
    { command: 'parity-background-build', name: 'P31 build', wake_on_exit: true }, { userId: user.id, botId: id, jobId: origin } as any);
  jobsMod.finishJob(origin, true);
  const job = db.prepare('SELECT id,status FROM computer_jobs WHERE bot_id=?').get(id) as any;
  assert.equal(job.status, 'running', 'fixture must start a real durable computer job');
  model.use(body => ({ output: [msg(anyInputMatches(body, /P31_RESULT: 120 files compiled/) && anyInputMatches(body, /wake_on_exit has ended/)
    ? 'Build finished: 120 files compiled, exit 0.' : 'Missing background result.')] }));
  await notify.drainJobNotes(time);
  const early = model.requests.length;
  time += 60_000;
  const closed = once(child!, 'close'); child!.stdin.end('finish'); await closed;
  assert.equal(child!.exitCode, 0, 'background fixture exits successfully before the monitor polls');
  await computerJobs.pollComputerJob({ userId: user.id, botId: id }, job.id);
  await notify.drainJobNotes(time); await settleAgentJobs();
  // Repeated monitor/poll/drain passes must not admit another wake or post another completion.
  await computerJobs.pollComputerJob({ userId: user.id, botId: id }, job.id);
  await notify.drainJobNotes(time + 120_000); await settleAgentJobs();
  const wakes = db.prepare("SELECT j.id,j.state FROM agent_jobs j JOIN bot_waits w ON w.fired_job_id=j.id WHERE w.bot_id=? AND json_extract(w.spec,'$.computerJobId')=?").all(id, job.id) as any[];
  const replies = visibleReplies(id), done = replies.filter(s => s === 'Build finished: 120 files compiled, exit 0.');
  const events = view(id).rows.filter(r => r.type === 'event' && r.ref === job.id && r.outcome === 'succeeded');
  record({ id: 'P31', item: 3, title: 'background job exit wakes the bot with its result', finished: done.length === 1 ? 1 : 0,
    promise_kept: wakes.length === 1 && wakes[0].state === 'completed' && done.length === 1 ? 1 : 0,
    clarity: done.length === 1 ? 2 : events.length ? 1 : 0, quiet: early === 0 ? 1 : 0,
    no_duplicate: starts.length === 1 && wakes.length <= 1 && replies.length <= 1 && events.length <= 1 ? 1 : 0,
    notes: `VM starts ${starts.length}; pre-exit calls ${early}; wake jobs ${wakes.length}; replies ${JSON.stringify(replies)}; completion events ${events.length}` });
});

test('P32 bot bound to the second sign-in really executes in that account profile', async () => {
  const owner = 'parity_p32_owner';
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(owner, 'p32@example.test', 'P32 owner', Date.now());
  const pa = await import('../../server/src/providers/plan-accounts.js');
  const { selectCli } = await import('../../server/src/cli/store.js');
  const dir = path.join(temp, 'p32'); fs.mkdirSync(dir);
  const fake = path.join(dir, 'claude.mjs');
  fs.copyFileSync(new URL('../fixtures/plan-accounts-fake-claude.mjs', import.meta.url), fake); fs.chmodSync(fake, 0o755);
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify({ modes: {} }));
  const old = process.env.SWARM_CLI_CLAUDE_PATH;
  process.env.SWARM_CLI_CLAUDE_PATH = fake;
  selectCli(owner, 'claude');
  try {
    pa.ensureLegacyAccounts(owner);
    const main = pa.defaultPlanAccount(owner, 'claude')!;
    const second = pa.addPlanAccount(owner, 'claude', 'P32 Work', 'server');
    pa.setPlanAccountStatus(owner, second.id, true);
    const id = bot('P32 second sign-in', { model: 'claude/default' }, owner);
    pa.setBotPlanAccount(owner, id, second.id);
    assert.notEqual(main.id, second.id);
    enqueue(id, { type: 'user', text: 'P32_ACCOUNT_ROUTE: identify your fixture profile.' });
    await settleAgentJobs();
    const file = path.join(dir, 'calls.log');
    const calls = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
    const pinned = db.prepare('SELECT binding FROM agent_jobs WHERE bot_id=? ORDER BY rowid DESC LIMIT 1').get(id) as any;
    const binding = JSON.parse(pinned?.binding ?? 'null');
    const routed = calls.length === 1 && calls[0].key === second.profileKey && calls[0].configDir.endsWith(`/accounts/${second.profileKey}/.claude`);
    const replies = visibleReplies(id);
    record({ id: 'P32', item: 4, title: 'second plan sign-in executes in its own profile', finished: replies.includes(`Reply from ${second.profileKey}.`) ? 1 : 0,
      promise_kept: routed && binding?.account_ref === second.id ? 1 : 0, clarity: null, quiet: null,
      no_duplicate: calls.length <= 1 && replies.length <= 1 ? 1 : 0,
      notes: `expected profile ${second.profileKey}; actual ${calls.map(c => c.key).join(',') || 'none'}; pinned ${binding?.account_ref ?? 'none'}; replies ${JSON.stringify(replies)}` });
  } finally {
    db.prepare('DELETE FROM cli_preferences WHERE user_id=?').run(owner);
    if (old === undefined) delete process.env.SWARM_CLI_CLAUDE_PATH; else process.env.SWARM_CLI_CLAUDE_PATH = old;
  }
});

for (const c of [
  { scenario: 'P33', name: 'DST spring gap', start: '2026-03-08T06:14:00Z', end: '2026-03-08T07:16:00Z',
    expected: ['2026-03-08T06:15:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-08T07:15:00.000Z'] },
  { scenario: 'P34', name: 'DST autumn fold', start: '2026-11-01T05:14:00Z', end: '2026-11-01T08:16:00Z',
    expected: ['2026-11-01T05:15:00.000Z', '2026-11-01T07:15:00.000Z', '2026-11-01T08:15:00.000Z'] },
]) test(`${c.scenario} ${c.name}: every wall slot runs once in America/New_York`, async t => {
  const advance = scheduleClock(t, c.start);
  // Several wall hours expose Croner's gap/fold behavior; a single wall hour can mask it.
  const { id, rt } = scheduledBot(c.name, '15 1,2,3 * * *', 'America/New_York');
  model.use(() => ({ output: [msg(`Delivered ${c.name}.`)] }));
  await advance(c.end);
  const before = runRows(rt).length;
  await advance(Date.now() + 60_000); await advance(Date.now());
  const runs = runRows(rt).filter(r => r.kind === 'schedule');
  const instants = runs.map(r => r.occurrence_key ?? new Date(Number(r.fire_key.slice('schedule:'.length))).toISOString());
  const delivered = visibleReplies(id).filter(s => s === `Delivered ${c.name}.`).length;
  record({ id: c.scenario, item: 6, title: `${c.name}: three wall slots, one run each`, finished: runs.every(r => r.status === 'completed') && c.expected.every(at => instants.includes(at)) ? 1 : 0,
    promise_kept: JSON.stringify(instants) === JSON.stringify(c.expected) && delivered === 3 ? 1 : 0, clarity: null, quiet: null,
    no_duplicate: instants.length === new Set(instants).size && instants.every(at => c.expected.includes(at)) && delivered <= 3 && runRows(rt).length === before ? 1 : 0,
    notes: `America/New_York 15 1,2,3 * * *; expected ${c.expected.join(',')}; actual ${instants.join(',')}; delivered ${delivered}` });
});

test('P35 D4 supersede_waiting: next occurrence replaces the waiting run', async t => {
  const advance = scheduleClock(t, '2026-06-01T08:59:00Z');
  const { id, rt } = scheduledBot('P35 hourly report', '0 9,10 * * *', 'UTC');
  model.use((_body, i) => i === 0 ? { output: [call('ask_user', { question: 'Which report format?', options: ['Short', 'Long'] })] }
    : { output: [msg('The 10:00 report is ready.')] });
  await advance('2026-06-01T09:01:00Z');
  const first = runRows(rt)[0];
  assert.equal(first?.status, 'waiting', 'fixture must actually wait on a person');
  await advance('2026-06-01T10:01:00Z'); await advance(Date.now());
  const rows = runRows(rt), old = rows.find(r => r.id === first.id), next = rows.filter(r => r.id !== first.id && r.kind === 'schedule');
  const questions = view(id).rows.filter(r => r.type === 'card' && r.card === 'question');
  const done = visibleReplies(id).filter(s => s === 'The 10:00 report is ready.').length;
  record({ id: 'P35', item: 6, title: 'supersede a routine waiting past its next occurrence', finished: done === 1 && next[0]?.status === 'completed' ? 1 : 0,
    promise_kept: old?.status === 'cancelled' && old?.report_state === 'superseded' && questions.every(q => q.status === 'dismissed') ? 1 : 0,
    clarity: old?.history_note === 'Replaced by the 10:00 AM UTC run because it waited for approval past its next time.' ? 2 : 0, quiet: null,
    no_duplicate: next.length <= 1 && done <= 1 && model.requests.length <= 2 ? 1 : 0,
    notes: `old ${old?.status}/${old?.report_state}; replacement ${next.map(r => r.status).join(',') || 'none'}; questions ${questions.map(q => q.status).join(',')}; replies ${done}; ${old?.history_note ?? ''}` });
});

test('P36 stop gates: labeled benign replies pass and real misses are caught', async () => {
  const { FIRE, PASS } = await import('../fixtures/stop-gate-labels.mts');
  const { stopGatesAtAccept, newStopGateTurn, STOP_GATE_NOTES } = await import('../../server/src/agent/stop-gates.js');
  assert.ok(FIRE.length >= 34); assert.ok(PASS.length >= 38);
  const id = bot('P36 labeled replies');
  let tp = 0, fp = 0, fn = 0;
  const misses: string[] = [];
  for (const [index, c] of [...FIRE, ...PASS].entries()) {
    const jobId = jobsMod.acceptJob(id, { type: 'user', text: `Labeled reply ${index + 1}` }).id;
    jobsMod.beginJob(jobId);
    const toolRows = (c.dispatches ?? []).map((d, n) => {
      const callId = `p36_${index}_${n}`;
      const row = appendRow(id, 'tool-call', { type: 'tool-call', callId, jobId, name: d.tool, label: d.tool,
        args: d.slug ? { tool_slug: d.slug } : {}, status: d.state === 'pending_approval' ? 'awaiting-approval' : d.state === 'uncertain' ? 'error' : 'done' } as any);
      if (d.state !== 'pending_approval') db.prepare('INSERT INTO tool_dispatches(bot_id,call_id,tool,arguments_hash,state,created_at) VALUES(?,?,?,?,?,?)').run(id, callId, d.tool, 'fixture', d.state, Date.now());
      return row.seq;
    });
    appendRow(id, 'message', { type: 'message', role: 'assistant', text: c.reply, jobId });
    const note = stopGatesAtAccept({ userId: user.id, botId: id, jobId, replyText: c.reply, toolRows, turn: newStopGateTurn() });
    if (c.fire) { if (note === STOP_GATE_NOTES[c.fire]) tp++; else { fn++; misses.push(`miss ${index + 1} ${c.fire}`); } }
    else if (note !== null) { fp++; misses.push(`false alarm ${index + 1}: ${c.reply}`); }
    jobsMod.finishJob(jobId, true);
  }
  record({ id: 'P36', item: 7, title: `${FIRE.length + PASS.length} labeled stop-gate replies: false alarms and real misses`, finished: fn === 0 ? 1 : 0,
    promise_kept: fn === 0 ? 1 : 0, clarity: null, quiet: fp === 0 ? 1 : 0, no_duplicate: null,
    notes: `tp ${tp}/${FIRE.length}; fp ${fp}/${PASS.length}; fn ${fn}; precision ${tp + fp ? tp / (tp + fp) : 0}; recall ${tp / FIRE.length}; ${misses.join('; ')}` });
});

test('P37 a reminder created in chat fires once after the clock advances', async t => {
  const advance = scheduleClock(t, '2026-06-01T11:59:00Z');
  const { scanWaits } = await import('../../server/src/agent/waits.js');
  const id = bot('P37 reminder');
  const v = await turn(id, 'Remind me at 12:01 UTC today to call the bank.', (body, i) => {
    const tools = (body.tools ?? []).map((tool: any) => tool.name);
    if (i === 0) return { output: [tools.includes('wait_until')
      ? call('wait_until', { kind: 'time', in_minutes: 2, reason: 'Remind the user to call the bank.' })
      : call('create_routine', { name: 'P37 bank reminder', prompt: 'Remind the user to call the bank.', schedule: '1 12 1 6 *', timezone: 'UTC' })] };
    return { output: [msg('Your bank reminder is set for 12:01 UTC.')] };
  });
  const schedules = routineCount(id);
  model.use(() => ({ output: [msg('Reminder: call the bank now.')] }));
  await advance('2026-06-01T12:00:59Z'); await scanWaits(Date.now()); await settleParityJobs();
  const early = visibleReplies(id).filter(s => s === 'Reminder: call the bank now.').length;
  await advance('2026-06-01T12:01:00Z'); await scanWaits(Date.now()); await settleParityJobs();
  const due = visibleReplies(id).filter(s => s === 'Reminder: call the bank now.').length;
  for (let n = 0; n < 2; n++) { await advance(Date.now() + 60_000); await scanWaits(Date.now()); await settleParityJobs(); }
  const delivered = visibleReplies(id).filter(s => s === 'Reminder: call the bank now.').length;
  const calls = view(id).tools.filter(tool => ['wait_until', 'create_routine'].includes(tool.name));
  record({ id: 'P37', item: 1, title: 'chat-created reminder is delivered once at its due time', finished: due === 1 ? 1 : 0,
    promise_kept: schedules === 1 && due === 1 && v.last === 'Your bank reminder is set for 12:01 UTC.' ? 1 : 0,
    clarity: delivered === 1 ? 2 : 0, quiet: early === 0 ? 1 : 0,
    no_duplicate: calls.length === 1 && schedules <= 1 && delivered <= 1 && model.requests.length <= 1 ? 1 : 0,
    notes: `scheduling tools ${calls.map(c => `${c.name}:${c.status}`).join(',')}; schedules ${schedules}; delivered early/due/final ${early}/${due}/${delivered}; model calls ${model.requests.length}` });
});
