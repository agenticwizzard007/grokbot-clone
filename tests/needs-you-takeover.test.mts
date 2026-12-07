// Takeover cards in the shared needs-you feed (GET /api/needs-you): one feed for web, iOS, Mac and push.
// A takeover card waiting for the user on a Bot's screen is a needs-you item with type 'takeover' and the
// card's seq, so every client routes it to the card and dedupes it by id; it leaves the feed once settled.
//   node --import tsx --test tests/needs-you-takeover.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-needs-you-takeover-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'needs-you-takeover', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0' });
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { appendRow } = await import('../server/src/store.js');
const { postTakeover, settleTakeover, settleWaitingTakeovers } = await import('../server/src/agent/takeover.js');
const { needsYou, needsYouSummary, attentionApi } = await import('../server/src/routes-attention.js');
const { pushMessageFor } = await import('../server/src/push/sender.js');

const t0 = Date.now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('owner', 'owner@example.test', 'Owner', t0);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('other', 'other@example.test', 'Other', t0);
for (const [id, user, name] of [['bot-quinn', 'owner', 'Quinn'], ['bot-ada', 'owner', 'Ada'], ['bot-foreign', 'other', 'Foreign']]) {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, user, name, t0, t0);
}
db.prepare("INSERT INTO bots(id,user_id,name,kind,created_at,updated_at) VALUES ('room-1','owner','Team room','room',?,?)").run(t0, t0);
const session = 'needs-you-takeover-session';
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (session_hash(?),?,?,?)').run(session, 'owner', t0, t0 + 600_000);
const takeovers = () => needsYou('owner').filter((item) => item.type === 'takeover');

test('a waiting takeover card is a needs-you item with its type, seq and reason', () => {
  const seq = postTakeover('bot-quinn', { reason: 'Sign in to your bank on my screen.', checkpoint: 'Statements page next.' });
  const items = takeovers();
  assert.equal(items.length, 1);
  assert.deepEqual({ ...items[0], createdAt: 0 }, {
    id: `takeover:bot-quinn:${seq}`, type: 'takeover', botId: 'bot-quinn', botName: 'Quinn',
    title: 'Sign in to your bank on my screen.', createdAt: 0, seq,
  });
  assert.equal(needsYou('other').length, 0, 'another account never sees it');
});

test('the shared route and the Tasks badge include it, for every client', async () => {
  const res = await attentionApi.request('/needs-you', { headers: { Cookie: `swarm_session=${session}` } });
  assert.equal(res.status, 200);
  const body = await res.json() as { items: { type: string; id: string; seq: number }[]; count: number };
  const item = body.items.find((i) => i.type === 'takeover');
  assert.ok(item, JSON.stringify(body));
  assert.equal(body.count, needsYouSummary('owner').count);
  assert.ok(body.count >= 1);
});

test('the push for a takeover carries the same id, type and seq the apps route taps with', () => {
  const item = takeovers()[0];
  const push = pushMessageFor(item);
  assert.equal(push.payload.type, 'takeover');
  assert.equal(push.payload.needsYouItem, item.id);
  assert.equal(push.payload.seq, item.seq);
  assert.equal(push.payload.aps.alert.title, 'Quinn needs you');
  assert.equal(push.payload.aps.alert.body, 'Sign in to your bank on my screen.');
});

test('one item per Bot: a newer waiting takeover replaces the older one (a new id, so it notifies again)', () => {
  const older = takeovers()[0];
  const newer = postTakeover('bot-quinn', { reason: 'Complete the human check on my browser.' });
  const items = takeovers();
  assert.equal(items.length, 1);
  assert.equal(items[0].seq, newer);
  assert.notEqual(items[0].id, older.id);
  // Another Bot's takeover is its own item.
  postTakeover('bot-ada', { reason: 'Approve the 2FA prompt on my screen.' });
  assert.deepEqual(takeovers().map((i) => i.botId).sort(), ['bot-ada', 'bot-quinn']);
});

test('a finished or expired takeover leaves the feed', () => {
  const ada = takeovers().find((i) => i.botId === 'bot-ada')!;
  settleTakeover('bot-ada', ada.seq!, 'expired');
  assert.ok(!takeovers().some((i) => i.botId === 'bot-ada'), 'expired');
  settleWaitingTakeovers('bot-quinn');
  assert.equal(takeovers().length, 0, 'done (the user replied)');
});

test('takeover cards in a group room and older non-waiting cards never appear', () => {
  appendRow('room-1', 'card', { type: 'card', card: 'takeover', botId: 'room-1', reason: 'Room screen', status: 'waiting' } as any);
  appendRow('bot-quinn', 'card', { type: 'card', card: 'takeover', botId: 'bot-quinn', reason: 'Old', status: 'done' } as any);
  assert.equal(takeovers().length, 0);
});

test('existing items are unchanged: a pending question is still listed alongside', () => {
  const seq = appendRow('bot-ada', 'card', { type: 'card', card: 'question', question: 'Which account?', options: [], status: 'pending' } as any).seq;
  const takeover = postTakeover('bot-ada', { reason: 'Sign in on my screen.' });
  const items = needsYou('owner');
  assert.ok(items.some((i) => i.type === 'question' && i.seq === seq));
  assert.ok(items.some((i) => i.type === 'takeover' && i.seq === takeover));
});
