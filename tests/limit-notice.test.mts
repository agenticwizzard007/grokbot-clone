// S4: plan limit notice with the reset time, and continue after the reset (MPR-03.4, MPR-03.8 to 03.10, B5.1 to B5.6).
// Real agent loop, real hosted CLI runner and bridge, with a fake Claude binary (tests/fixtures/limit-fake-claude.mjs)
// that fails with Claude's 5-hour rate_limit_event or replies. Waits fire on a fake clock through scanWaits(time).
// Run: npm run test:limit-notice
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { FLAG_METADATA } from '../server/src/lib/flag-metadata.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-limit-notice-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
// These cases isolate their named gates; account overrides below enable each tested feature.
for (const { feature } of FLAG_METADATA.productFlags) process.env[`SWARM_FLAG_${feature.toUpperCase()}`] = 'off';
const fake = path.join(root, 'claude.mjs');
fs.copyFileSync(new URL('./fixtures/limit-fake-claude.mjs', import.meta.url), fake);
fs.chmodSync(fake, 0o755);
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'),
  CLI_PROFILES_DIR: path.join(root, 'profiles'), SESSION_SECRET: 'limit-notice-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0', SWARM_CLI_CLAUDE_PATH: fake,
});
mock.method(globalThis, 'fetch', async (input: unknown) => { throw new Error(`No external requests in limit notice tests: ${String(input)}`); });
mock.method(console, 'warn', () => {});

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const { createBot } = await import('../server/src/bots.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { scanWaits } = await import('../server/src/agent/waits.js');
const { listRows } = await import('../server/src/store.js');
const { savePrivateKey } = await import('../server/src/providers/private-keys.js');
const limit = await import('../server/src/agent/limit-notice.js');
const app = new Hono().route('/api', api);
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

// ---------- copy snapshots (B5.1 to B5.5) ----------
const NY = 'America/New_York';
// Monday 2026-12-07 10:00 in New York (15:00 UTC).
const MON_10AM = Date.UTC(2026, 11, 7, 15, 0);
const at = (days: number, h: number, m: number) => Date.UTC(2026, 11, 7 + days, h + 5, m);
const copy = (o: Partial<Parameters<typeof limit.limitNoticeText>[0]>) => limit.limitNoticeText({ provider: 'claude', window: 'five_hour', resetsAt: null, hasApiKey: false, timeZone: NY, now: MON_10AM, ...o });

test('B5.1 today: the 5-hour notice names the reset time only', () => {
  assert.equal(copy({ resetsAt: at(0, 15, 40) }), 'Your Claude plan has reached its 5-hour usage limit. It resets at 3:40 PM.');
});

test('B5.1 tomorrow: the reset says tomorrow', () => {
  assert.equal(copy({ provider: 'codex', window: 'weekly', resetsAt: at(1, 9, 0) }), 'Your Codex plan has reached its weekly usage limit. It resets tomorrow 9:00 AM.');
  // Just after midnight in the account zone is tomorrow too, even when it is still today in UTC.
  assert.equal(copy({ resetsAt: Date.UTC(2026, 11, 8, 5, 30) }), 'Your Claude plan has reached its 5-hour usage limit. It resets tomorrow 12:30 AM.');
});

test('B5.1 next week: weekly and per-model weekly limits name the weekday', () => {
  // From Tuesday, the next Monday is six days ahead.
  const tuesday = MON_10AM + 86_400_000;
  assert.equal(copy({ provider: 'codex', window: 'weekly', resetsAt: at(7, 9, 0), now: tuesday }), 'Your Codex plan has reached its weekly usage limit. It resets Monday 9:00 AM.');
  assert.equal(copy({ window: 'model:opus', modelName: 'Opus', resetsAt: at(7, 9, 0), now: tuesday }), 'Your Claude plan has reached its weekly limit for Opus. It resets Monday 9:00 AM.');
  assert.equal(copy({ window: 'model:claude-opus-4.5', resetsAt: at(7, 9, 0), now: tuesday }), 'Your Claude plan has reached its weekly limit for Claude Opus 4.5. It resets Monday 9:00 AM.');
  // A week or more ahead names the date.
  assert.equal(copy({ provider: 'codex', window: 'weekly', resetsAt: at(7, 9, 0) }), 'Your Codex plan has reached its weekly usage limit. It resets December 14 9:00 AM.');
});

test('B5.2 unknown reset, and B5.3 with an API key', () => {
  assert.equal(copy({ resetsAt: null }), "Your Claude plan has reached a usage limit and didn't say when it resets. Swarm checks again every 15 minutes.");
  assert.equal(copy({ resetsAt: at(0, 15, 40), hasApiKey: true }), 'Your Claude plan has reached its 5-hour usage limit. It resets at 3:40 PM. No API fallback was used.');
  assert.equal(copy({ resetsAt: null, hasApiKey: true }), "Your Claude plan has reached a usage limit and didn't say when it resets. Swarm checks again every 15 minutes. No API fallback was used.");
});

test('B5.4 and B5.5 event and composer copy', () => {
  assert.equal(limit.carryOnText('Scout', 'claude', at(0, 15, 40), NY, MON_10AM), 'Scout will carry on at 3:40 PM, when your Claude limit resets.');
  assert.equal(limit.carryOnText('Scout', 'claude', at(1, 9, 0), NY, MON_10AM), 'Scout will carry on tomorrow 9:00 AM, when your Claude limit resets.');
  assert.equal(limit.carryOnText('Scout', 'codex', null, NY, MON_10AM), 'Scout will carry on when your Codex limit resets.');
  assert.equal(limit.resetDoneText('claude'), 'Your Claude limit has reset. Carrying on.');
  assert.equal(limit.pausedText('claude', at(0, 15, 40), NY, MON_10AM), 'Claude is paused until 3:40 PM. Your message will be sent then.');
  assert.equal(limit.pausedText('claude', at(1, 9, 0), NY, MON_10AM), 'Claude is paused until tomorrow 9:00 AM. Your message will be sent then.');
});

test('times are in the account zone, not the server zone', () => {
  const reset = Date.UTC(2026, 11, 7, 20, 40);
  assert.equal(copy({ resetsAt: reset, timeZone: 'Asia/Dubai', now: Date.UTC(2026, 11, 7, 15, 0) }), 'Your Claude plan has reached its 5-hour usage limit. It resets tomorrow 12:40 AM.');
  assert.equal(copy({ resetsAt: reset, timeZone: NY, now: Date.UTC(2026, 11, 7, 15, 0) }), 'Your Claude plan has reached its 5-hour usage limit. It resets at 3:40 PM.');
});

// ---------- integration ----------
type Mode = 'limit' | 'ok';
let counter = 0;
function setCase(mode: Mode, resetMs?: number) {
  fs.writeFileSync(path.join(root, 'case.json'), JSON.stringify({ mode, ...(resetMs ? { reset: Math.floor(resetMs / 1000) } : {}) }));
}
function calls(): { mode: Mode; input: string }[] {
  const file = path.join(root, 'calls.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}
function account(o: { plan?: 'on' | 'log' | 'off'; waits?: 'on' | 'off'; apiKey?: boolean } = {}) {
  const userId = `usr_limit_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at,timezone) VALUES(?,?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture account', Date.now(), NY);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(userId, userId, Date.now(), Date.now() + 3600_000, Date.now());
  selectCli(userId, 'claude');
  const bot = createBot(userId, { name: 'Scout', isPrimary: true });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
  db.prepare('UPDATE bots SET model=? WHERE id=?').run('claude/default', bot.id);
  if (o.plan !== undefined) setOverride(userId, 'plan_limit_hold', o.plan);
  else setOverride(userId, 'plan_limit_hold', 'on');
  setOverride(userId, 'bot_waits', o.waits ?? 'on');
  if (o.apiKey) savePrivateKey(userId, 'direct', 'sk-fixture-not-a-real-key');
  const request = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(`/api${url}`, { method, headers: { cookie: `swarm_session=${userId}`, 'content-type': 'application/json', origin: 'http://localhost:5173' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const send = async (text: string) => { const r = await request('POST', `/bots/${bot.id}/messages`, { text }); assert.equal(r.status, 200, JSON.stringify(r.body)); await settleAgentJobs(); };
  const rows = () => listRows(bot.id, { limit: 500 }).map(r => ({ seq: r.seq, ...(r.body as any) }));
  const waits = (status?: string) => db.prepare(`SELECT * FROM bot_waits WHERE user_id=? AND (? IS NULL OR status=?) ORDER BY created_at,rowid`).all(userId, status ?? null, status ?? null) as any[];
  const apiMeter = () => (db.prepare("SELECT count(*) n FROM usage_events WHERE user_id=? AND provider NOT LIKE '%-cli'").get(userId) as { n: number }).n;
  return { userId, bot, request, send, rows, waits, apiMeter };
}
const limitNotices = (rows: any[]) => rows.filter(r => r.type === 'notice' && r.limit);
const events = (rows: any[]) => rows.filter(r => r.type === 'event' && r.event === 'limit').map(r => r.text as string);
const replies = (rows: any[]) => rows.filter(r => r.type === 'message' && r.role === 'assistant').map(r => r.text as string);
const okCallsWith = (text: string) => calls().filter(c => c.mode === 'ok' && c.input.includes(text)).length;
async function fireAt(time: number) { const result = await scanWaits(time); await settleAgentJobs(); return result; }

test('with the flag off or log, the limit notice is today\'s copy exactly', async () => {
  for (const plan of ['off', 'log'] as const) {
    const a = account({ plan });
    setCase('limit', Date.now() + 2 * 3600_000);
    await a.send('Summarize the pricing pages.');
    const notice = a.rows().find(r => r.type === 'notice');
    assert.ok(notice, plan);
    assert.equal(notice.limit, undefined);
    assert.equal(notice.tone, 'error');
    assert.match(notice.text, /^Something went wrong: /);
    assert.deepEqual(notice.retry, { text: 'Summarize the pricing pages.' });
    assert.equal((await a.request('GET', `/bots/${a.bot.id}/limit`)).body.paused, false);
    assert.equal(a.waits().length, 0);
  }
});

test('a plan limit shows B5.1 with the reset in the account zone, and Continue starts exactly one turn after the reset', async () => {
  const a = account();
  const reset = Date.now() + 2 * 3600_000;
  setCase('limit', reset);
  await a.send('Summarize the pricing pages.');
  const [notice] = limitNotices(a.rows());
  const expected = limit.limitNoticeText({ provider: 'claude', window: 'five_hour', resetsAt: Math.floor(reset / 1000) * 1000, hasApiKey: false, timeZone: NY, now: Date.now() });
  assert.equal(notice.text, expected);
  assert.match(notice.text, /^Your Claude plan has reached its 5-hour usage limit\. It resets (at |tomorrow )\d{1,2}:\d{2} [AP]M\.$/);
  assert.equal(notice.retry, undefined, 'Continue replaces Retry');
  assert.equal(notice.limit.actions, true);

  const first = await a.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/continue`);
  const again = await a.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/continue`);
  assert.equal(first.status, 200);
  assert.equal(again.body.waitId, first.body.waitId);
  assert.equal(again.body.replayed, true);
  assert.equal(a.waits().length, 1, 'exactly one limit_reset wait');
  assert.equal(a.waits()[0].kind, 'limit_reset');
  assert.deepEqual(events(a.rows()), [limit.carryOnText('Scout', 'claude', Math.floor(reset / 1000) * 1000, NY, Date.now())]);
  assert.match(events(a.rows())[0], /^Scout will carry on (at |tomorrow )\d{1,2}:\d{2} [AP]M, when your Claude limit resets\.$/);

  setCase('ok');
  assert.equal((await fireAt(reset - 1000)).fired.length, 0, 'nothing before the reset');
  assert.equal(okCallsWith('Summarize the pricing pages.'), 0);
  assert.equal((await fireAt(reset + 1000)).fired.length, 1);
  assert.equal((await fireAt(reset + 120_000)).fired.length, 0, 'a later tick does not fire again');
  assert.equal(okCallsWith('Summarize the pricing pages.'), 1, 'the original request ran once');
  assert.deepEqual(events(a.rows()).slice(1), ['Your Claude limit has reset. Carrying on.']);
  assert.deepEqual(replies(a.rows()), ['Done.']);
  assert.equal(a.rows().filter(r => r.type === 'message' && r.role === 'user').length, 1, 'no second message row');
  assert.equal(a.apiMeter(), 0);
});

test('a message sent during the hold is held, shows B5.5, makes no model call and is sent once at the reset', async () => {
  const a = account();
  const reset = Date.now() + 3 * 3600_000;
  setCase('limit', reset);
  await a.send('Draft the weekly update.');
  const before = calls().length;
  await a.send('Also check the FAQ page.');
  assert.equal(calls().length, before, 'no model call during the hold');
  assert.equal(a.apiMeter(), 0, 'no API meter rows during the hold');
  const held = a.waits('waiting');
  assert.equal(held.length, 1);
  assert.deepEqual(JSON.parse(held[0].spec), { provider: 'claude', held: true });
  const paused = (await a.request('GET', `/bots/${a.bot.id}/limit`)).body;
  assert.equal(paused.paused, true);
  assert.equal(paused.held, 1);
  assert.equal(paused.text, limit.pausedText('claude', Math.floor(reset / 1000) * 1000, NY, Date.now()));
  assert.match(paused.text, /^Claude is paused until (tomorrow )?\d{1,2}:\d{2} [AP]M\. Your message will be sent then\.$/);
  assert.equal(limitNotices(a.rows()).length, 1, 'the held message adds no notice');

  setCase('ok');
  assert.equal((await fireAt(reset + 1000)).fired.length, 1);
  assert.equal((await fireAt(reset + 60_000)).fired.length, 0);
  assert.equal(okCallsWith('Also check the FAQ page.'), 1, 'the held message was sent exactly once');
  assert.deepEqual(replies(a.rows()), ['Done.']);
  assert.equal(a.apiMeter(), 0);
});

test('Send anyway sends each held message once, now, and the reset sends nothing more', async () => {
  const a = account();
  const reset = Date.now() + 3 * 3600_000;
  setCase('limit', reset);
  await a.send('First request.');
  await a.send('Send this one anyway.');
  assert.equal(a.waits('waiting').length, 1);
  setCase('ok');
  const [one, two] = await Promise.all([a.request('POST', `/bots/${a.bot.id}/limit/send-anyway`), a.request('POST', `/bots/${a.bot.id}/limit/send-anyway`)]);
  assert.equal(one.body.jobIds.length + two.body.jobIds.length, 1, 'one send across double presses');
  await settleAgentJobs();
  assert.equal(okCallsWith('Send this one anyway.'), 1);
  assert.equal(a.waits('waiting').length, 0);
  assert.equal((await fireAt(reset + 1000)).fired.length, 0);
  assert.equal(okCallsWith('Send this one anyway.'), 1);
});

test('B5.6: still limited after the reset, the wait re-arms once, then the notice shows again without auto-continue', async () => {
  const a = account({ apiKey: true });
  const reset = Date.now() + 2 * 3600_000, reset2 = reset + 5 * 3600_000, reset3 = reset2 + 5 * 3600_000;
  setCase('limit', reset);
  await a.send('Compile the board report.');
  const [notice] = limitNotices(a.rows());
  assert.match(notice.text, / No API fallback was used\.$/, 'B5.3 with an API key');
  await a.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/continue`);

  setCase('limit', reset2);
  assert.equal((await fireAt(reset + 1000)).fired.length, 1);
  assert.equal(limitNotices(a.rows()).length, 1, 'the first failure after the reset re-arms instead of a notice');
  const rearmed = a.waits('waiting');
  assert.equal(rearmed.length, 1);
  assert.deepEqual(JSON.parse(rearmed[0].spec), { provider: 'claude', attempt: 2 });
  assert.equal((db.prepare("SELECT resets_at FROM plan_limit_holds WHERE user_id=?").get(a.userId) as any).resets_at, Math.floor(reset2 / 1000) * 1000, 'the hold updated');
  assert.equal(events(a.rows()).at(-1), limit.carryOnText('Scout', 'claude', Math.floor(reset2 / 1000) * 1000, NY, Date.now()));

  setCase('limit', reset3);
  assert.equal((await fireAt(reset2 + 1000)).fired.length, 1);
  const notices = limitNotices(a.rows());
  assert.equal(notices.length, 2, 'the notice shows again');
  assert.match(notices[1].text, /^Your Claude plan has reached its 5-hour usage limit\. It resets .+\. No API fallback was used\.$/);
  assert.equal(notices[1].limit.actions, true, 'the person can choose to continue again');
  assert.equal(notices[1].limit.status, undefined);
  assert.equal(a.waits('waiting').length, 0, 'no auto-continue');
  assert.equal((await fireAt(reset3 + 1000)).fired.length, 0);
  assert.equal(calls().filter(c => c.input.includes('Compile the board report.')).length, 3, 'one try, one per reset, never more');
  assert.equal(a.apiMeter(), 0);
});

test('Not now removes the buttons and saves nothing; the routes are the account\'s own Bot only', async () => {
  const a = account(), b = account();
  setCase('limit', Date.now() + 2 * 3600_000);
  await a.send('Plan the offsite.');
  const [notice] = limitNotices(a.rows());
  assert.equal((await b.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/continue`)).status, 404);
  assert.equal((await b.request('GET', `/bots/${a.bot.id}/limit`)).status, 404);
  assert.equal((await b.request('POST', `/bots/${a.bot.id}/limit/send-anyway`)).status, 404);
  assert.equal((await a.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/not-now`)).status, 200);
  assert.equal(limitNotices(a.rows())[0].limit.status, 'dismissed');
  assert.equal(a.waits().length, 0);
  // A notice that is not there cannot continue.
  assert.equal((await a.request('POST', `/bots/${a.bot.id}/limit/999999/continue`)).status, 404);
});

test('with bot_waits off the notice copy shows without buttons and messages are not held', async () => {
  const a = account({ waits: 'off' });
  setCase('limit', Date.now() + 2 * 3600_000);
  await a.send('Review the contract.');
  const [notice] = limitNotices(a.rows());
  assert.match(notice.text, /^Your Claude plan has reached its 5-hour usage limit\./);
  assert.equal(notice.limit.actions, false);
  assert.equal((await a.request('POST', `/bots/${a.bot.id}/limit/${notice.seq}/continue`)).status, 409);
  assert.equal((await a.request('GET', `/bots/${a.bot.id}/limit`)).body.paused, false);
});
