// node --import tsx --test --test-concurrency=1 tests/takeover-done.test.mts
// Chat fixes v2 (t208u): "I'm done" on the takeover card or in the viewer hands control back to the agent.
// Authenticated, scoped to the user's own Bot, idempotent; a live wait resumes at once, an ended turn continues by reply.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takeover-done-'));
Object.assign(process.env, {
  SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(root, 'db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'fixture',
  APP_URL: 'https://swarm-app.example.test', SERVER_URL: 'https://swarm-app.example.test', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  INKBOX_TUNNEL: '0', DIRECT_API_KEY: 'unused-fixture-key', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct',
  BROWSER_ACCESS_WAIT_MIN: '1', CAPTCHA_AUTOPASS_SEC: '0', CAPTCHA_WAIT_MIN: '1',
});
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === 'registry.npmjs.org') return Response.json({ version: '0.28.0' });
  throw new Error(`No external requests allowed: ${url.hostname}`);
});
const { db } = await import('../server/src/db.js');
const { initSubagents } = await import('../server/src/agent/subagents.js');
const { initRooms } = await import('../server/src/agent/rooms.js');
initSubagents(); initRooms();
const { createBot } = await import('../server/src/bots.js');
const { TOOLS } = await import('../server/src/agent/tools.js');
const { listRows, getRow } = await import('../server/src/store.js');
const { computers } = await import('../server/src/computers/index.js');
const { llmClient } = await import('../server/src/lib/llm.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { handOffCaptcha, captchaOutcome } = await import('../server/src/agent/captcha.js');
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
const http = new Hono().route('/api', api);

for (const id of ['owner', 'stranger']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Fixture account', Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,authenticated_at) VALUES(session_hash(?),?,?,?,?)').run(id, id, Date.now(), Date.now() + 3600000, Date.now());
}
const bot = (name: string) => createBot('owner', { name, isPrimary: false });
const tool = (name: string) => TOOLS.find(t => t.name === name)!;
const ctx = (botId: string) => ({ userId: 'owner', botId, depth: 0, enqueueBotMessage() {} });
const takeovers = (botId: string) => listRows(botId).map(row => ({ seq: row.seq, ...(row.body as any) })).filter(body => body.type === 'card' && body.card === 'takeover');
const done = (botId: string, body?: unknown, user: string | null = 'owner') => http.request(`/api/bots/${botId}/takeover/done`, {
  method: 'POST', headers: { ...(user ? { cookie: `swarm_session=${user}` } : {}), 'content-type': 'application/json', origin: 'https://swarm-app.example.test' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function until<T>(check: () => T | undefined, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const value = check(); if (value) return value; if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); }
}
// Continuations run the loop: answer locally so nothing reaches a provider.
mock.method(llmClient(360_000).responses, 'create', async () => (async function* () {
  yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continuing.' }] }] } };
})());
after(async () => { await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const login = { content: [{ type: 'text', text: '### Page\n- Page URL: https://accounts.example/login\n- Page Title: Sign in\n### Snapshot\n```yaml\n- heading "Sign in" [level=1]\n- textbox "Email"\n- textbox "Password"\n- button "Sign in"\n```' }] };

test('the endpoint is authenticated and scoped to the user\'s own Bot', async () => {
  const b = bot('Fixture Scoped');
  await tool('request_takeover').impl({ reason: 'Sign in on my screen.' }, ctx(b.id));
  assert.equal((await done(b.id, {}, null)).status, 401);
  assert.equal((await done(b.id, {}, 'stranger')).status, 404);
  assert.equal((await done(b.id, { seq: -1 })).status, 400);
  assert.equal((await done(b.id, { seq: 'x' })).status, 400);
  assert.equal(takeovers(b.id)[0].status, 'waiting', 'nothing changed');
});

test('takeover cards retain the computer recorded at creation after selection changes', async () => {
  const { selectLocalComputer } = await import('../server/src/computers/local-access.js');
  const b = bot('Pinned takeover');
  selectLocalComputer('owner', true);
  await tool('request_takeover').impl({ reason: 'Review my Mac screen.' }, ctx(b.id));
  selectLocalComputer('owner', false);
  await tool('request_takeover').impl({ reason: 'Review my cloud screen.' }, ctx(b.id));
  assert.deepEqual(takeovers(b.id).map(c => c.computer), ['mac', 'cloud']);
  selectLocalComputer('owner', true);
  assert.deepEqual(takeovers(b.id).map(c => c.computer), ['mac', 'cloud']);
  selectLocalComputer('owner', false);
});

test('a live wait_for_browser_access resumes at once on I\'m done, and a second click changes nothing', async t => {
  const b = bot('Fixture Waiting');
  const screen = mock.method(computers, 'screen', async () => ({ browser: async () => login }) as any);
  t.after(() => screen.mock.restore());
  const started = Date.now();
  const waiting = tool('wait_for_browser_access').impl({ reason: 'Please sign in to the reports site.', checkpoint: 'Next download the November report.' }, ctx(b.id));
  const card = await until(() => takeovers(b.id).find(c => c.status === 'waiting'), 'the takeover card');
  // Two clicks at once (a double tap, or the card and the viewer): exactly one claims the card.
  const [first, second] = await Promise.all([done(b.id, { seq: card.seq }), done(b.id, { seq: card.seq })]);
  const results = [await first.json(), await second.json()] as any[];
  assert.deepEqual(results.map(r => r.resolved.length).sort(), [0, 1]);
  assert.ok(results.some(r => r.continued === 'wait'));
  const result = await waiting;
  assert.ok(Date.now() - started < 3000, 'resumed at once instead of waiting a minute');
  assert.match(String(result.output), /tapped "I'm done".*Checkpoint: Next download the November report/s);
  assert.equal(result.endTurn, undefined);
  assert.equal(takeovers(b.id)[0].status, 'done');
  const again = await (await done(b.id, { seq: card.seq })).json() as any;
  assert.deepEqual([again.resolved, again.continued], [[], 'none']);
  assert.equal(listRows(b.id).filter(r => (r.body as any).role === 'user').length, 0, 'a live wait adds no chat message');
});

test('a CAPTCHA handoff ends at once on I\'m done and checks the page once more', async () => {
  const b = bot('Fixture Captcha');
  let present = true;
  const handoff = handOffCaptcha(b.id, { captcha: async () => (present ? { kind: 'reCAPTCHA', url: 'https://site.example/' } : null) } as any, { kind: 'reCAPTCHA', url: 'https://site.example/' });
  const card = await until(() => takeovers(b.id).find(c => c.status === 'waiting'), 'the CAPTCHA takeover card');
  await done(b.id, { seq: card.seq });
  const still = await handoff;
  assert.deepEqual([still.solved, still.byUser, still.userDone], [false, true, true]);
  assert.match(captchaOutcome({ kind: 'reCAPTCHA', url: 'https://site.example/' }, still, ''), /tapped "I'm done", but the reCAPTCHA on site\.example is still showing/);
  // Solved by the user: the same tap reports it solved.
  const c = bot('Fixture Captcha Solved');
  const solvedHandoff = handOffCaptcha(c.id, { captcha: async () => (present ? { kind: 'reCAPTCHA', url: 'https://site.example/' } : null) } as any, { kind: 'reCAPTCHA', url: 'https://site.example/' });
  const solvedCard = await until(() => takeovers(c.id).find(x => x.status === 'waiting'), 'the second CAPTCHA card');
  present = false;
  await done(c.id, { seq: solvedCard.seq });
  assert.equal((await solvedHandoff).solved, true);
  assert.equal(takeovers(c.id)[0].status, 'done');
});

test('after request_takeover ended the turn, I\'m done continues the agent once, like a reply', async () => {
  const b = bot('Fixture Ended');
  await tool('request_takeover').impl({ reason: 'Approve the login on my screen.', checkpoint: 'Next open the billing page.' }, ctx(b.id));
  const [card] = takeovers(b.id);
  const response = await (await done(b.id, { seq: card.seq })).json() as any;
  assert.deepEqual([response.resolved, response.continued], [[card.seq], 'reply']);
  assert.equal((getRow(b.id, card.seq)!.body as any).status, 'done');
  const triggers = (db.prepare('SELECT trigger FROM agent_jobs WHERE bot_id=?').all(b.id) as { trigger: string }[]).map(row => JSON.parse(row.trigger));
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].text, "I'm done", 'the agent gets exactly what the chat shows');
  await settleAgentJobs();
  const userRows = listRows(b.id).filter(r => r.body.type === 'message' && (r.body as any).role === 'user');
  assert.deepEqual(userRows.map(r => (r.body as any).text), ["I'm done"]);
  // Idempotent: a second click neither re-runs the agent nor adds another message.
  const again = await (await done(b.id, { seq: card.seq })).json() as any;
  assert.deepEqual([again.resolved, again.continued], [[], 'none']);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM agent_jobs WHERE bot_id=?').get(b.id) as { n: number }).n, 1);
});

test('without a card id (the viewer), I\'m done resolves every waiting takeover of that Bot only', async () => {
  const b = bot('Fixture Viewer'), other = bot('Fixture Other');
  await tool('request_takeover').impl({ reason: 'First step.' }, ctx(b.id));
  await tool('request_takeover').impl({ reason: 'Second step.' }, ctx(b.id));
  await tool('request_takeover').impl({ reason: 'Not this one.' }, ctx(other.id));
  const response = await (await done(b.id)).json() as any;
  assert.equal(response.resolved.length, 2);
  assert.deepEqual(takeovers(b.id).map(c => c.status), ['done', 'done']);
  assert.deepEqual(takeovers(other.id).map(c => c.status), ['waiting']);
  assert.equal(listRows(b.id).filter(r => (r.body as any).role === 'user').length, 1, 'one continuation for both cards');
  await settleAgentJobs();
});
