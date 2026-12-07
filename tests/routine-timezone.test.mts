// Real API -> loop -> tool -> isolated SQLite. Scripted local provider, no live account writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { Hono } from 'hono';
import { startFakeModel, msg, call } from './parity/fixtures/fake-model.mts';
const model = await startFakeModel();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-zone-'));
Object.assign(process.env, { NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), SESSION_SECRET: 'routine-zone-fixture', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: 'fixture', OPENROUTER_API_KEY: '', LLM_PROVIDER: 'direct', DIRECT_BASE_URL: model.url, DIRECT_MODEL: 'fixture', INKBOX_TUNNEL: '0' });
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  if (String(input?.url ?? input).startsWith(model.url)) return realFetch(input, init);
  throw new Error('External requests forbidden');
});
const { db } = await import('../server/src/db.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const { appendRow } = await import('../server/src/store.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { api } = await import('../server/src/routes.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { catchUpNote, missedNote } = await import('../server/src/routines.js');
const { clockAt, clockOfWall, gapRunNote } = await import('../server/src/lib/schedule-time.js');
const { skippedNote, supersededNote } = await import('../server/src/routines/overlap.js');
const app = new Hono().route('/api', api);
let serial = 0;
async function fixture() {
  const userId = `zone-fixture-${++serial}`, token = `zone-session-${serial}`, now = Date.now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, `${userId}@example.test`, 'Fixture', now);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(token, userId, now, now + 600_000);
  const bot = createBot(userId, { name: 'Test Bot' });
  db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(now, bot.id);
  const headers = { cookie: `swarm_session=${token}`, 'content-type': 'application/json' };
  assert.equal((await app.request('/api/account/timezone', { method: 'POST', headers, body: JSON.stringify({ timezone: 'Asia/Dubai', expectedUserId: userId }) })).status, 200);
  return { userId, bot, headers };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const args = { name: 'Daily check', prompt: 'Check saved notes', schedule: '0 9 * * *' };
const routine = (f: Fixture) => db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at DESC').get(f.bot.id) as any;
async function run(f: Fixture, text: string, name: string, arguments_: object) {
  model.use((_body, index) => ({ output: index ? [msg('The schedule is saved.')] : [call(name, arguments_)] }));
  const response = await app.request(`/api/bots/${f.bot.id}/messages`, { method: 'POST', headers: f.headers, body: JSON.stringify({ text }) });
  assert.equal(response.status, 200, await response.text());
  await settleAgentJobs();
  const job = db.prepare('SELECT state FROM agent_jobs WHERE bot_id=? ORDER BY created_at DESC LIMIT 1').get(f.bot.id) as any;
  assert.equal(job.state, 'completed');
}
after(async () => { await settleAgentJobs(); await model.close(); mock.restoreAll(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('create: ungrounded model London is ignored in favor of captured Dubai, with no account overwrite or text logging', async () => {
  const f = await fixture();
  await run(f, 'Check my private saved notes daily at 9.', 'create_routine', { ...args, timezone: 'Europe/London' });
  assert.equal(routine(f).timezone, 'Asia/Dubai');
  assert.deepEqual(db.prepare('SELECT timezone FROM users WHERE id=?').get(f.userId), { timezone: 'Asia/Dubai' });
  const observations = db.prepare("SELECT decision,detail FROM gate_observations WHERE user_id=? AND kind='routine_timezone'").all(f.userId) as any[];
  assert.equal(observations.length, 1);
  assert.equal(observations[0].decision, 'ignored_unstated_zone');
  assert.deepEqual(JSON.parse(observations[0].detail), { operation: 'create_routine', suppliedZone: 'Europe/London', effectiveZone: 'Asia/Dubai' });
  assert.ok(!JSON.stringify(observations).includes('private saved notes'));
});

test('update: an ungrounded model zone and an omitted zone both preserve the stored routine zone', async () => {
  const f = await fixture();
  await run(f, 'Check my notes at 9 daily.', 'create_routine', args);
  db.prepare('UPDATE routines SET timezone=? WHERE id=?').run('Asia/Tokyo', routine(f).id);
  await run(f, 'Change the schedule to 10.', 'update_routine', { routine_id: routine(f).id, schedule: '0 10 * * *', timezone: 'Europe/London' });
  assert.equal(routine(f).timezone, 'Asia/Tokyo');
  db.prepare('UPDATE routines SET timezone=? WHERE id=?').run('Asia/Tokyo', routine(f).id);
  await run(f, 'Rename the routine to Morning.', 'update_routine', { routine_id: routine(f).id, name: 'Morning' });
  assert.equal(routine(f).timezone, 'Asia/Tokyo');
});

test('human London choice is retained for create/update, across later messages and unrelated model guesses', async () => {
  const f = await fixture();
  await run(f, 'Check my notes daily at 9; use London time.', 'create_routine', { ...args, timezone: 'Europe/London' });
  assert.equal(routine(f).timezone, 'Europe/London');
  await run(f, 'Change the daily check to 10.', 'update_routine', { routine_id: routine(f).id, schedule: '0 10 * * *', timezone: 'Asia/Tokyo' });
  assert.equal(routine(f).timezone, 'Europe/London', 'an unrelated unsupported guess cannot erase a human choice');
  await run(f, 'Use Tokyo time for this routine.', 'update_routine', { routine_id: routine(f).id, timezone: 'Asia/Tokyo' });
  assert.equal(routine(f).timezone, 'Asia/Tokyo');
  assert.deepEqual(db.prepare('SELECT timezone FROM users WHERE id=?').get(f.userId), { timezone: 'Asia/Dubai' });
});

test('a later human rejection revokes an earlier named zone', async () => {
  const f = await fixture();
  await run(f, 'Check my notes daily at 9; use London time.', 'create_routine', { ...args, timezone: 'Europe/London' });
  assert.equal(routine(f).timezone, 'Europe/London');
  await run(f, "Don't use London time for the new routine.", 'create_routine', { ...args, name: 'New routine', timezone: 'Europe/London' });
  assert.equal(routine(f).timezone, 'Asia/Dubai');
});

for (const origin of ['assistant', 'internal', 'bot', 'streaming', 'tool', 'other-chat', 'other-account', 'archived']) test(`a ${origin} London mention cannot authorize the model zone`, async () => {
  const f = await fixture();
  let botId = f.bot.id;
  if (origin === 'other-chat') botId = createBot(f.userId, { name: 'Other' }).id;
  if (origin === 'other-account') botId = (await fixture()).bot.id;
  if (origin === 'tool') appendRow(botId, 'tool-call', { type: 'tool-call', callId: 'fixture', name: 'fetch_url', status: 'done', summary: 'Use London time', args: {} });
  else appendRow(botId, 'message', { type: 'message', role: origin === 'assistant' ? 'assistant' : 'user', text: 'Use London time.',
    ...(origin === 'internal' ? { audience: 'internal' as const } : {}), ...(origin === 'streaming' ? { streaming: true } : {}),
    ...(origin === 'bot' ? { from: { kind: 'bot' as const, id: 'other', name: 'Other Bot' } } : {}) });
  if (origin === 'archived') db.prepare('UPDATE bots SET generation=generation+1 WHERE id=?').run(botId);
  await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id } as any);
  assert.equal(routine(f).timezone, 'Asia/Dubai');
});

test('timezone vocabulary matches the proposed zone, not arbitrary place mentions or offsets', async () => {
  const { namesTimezone } = await import('../server/src/routines/timezone.js');
  for (const [text, zone] of [
    ['Use London time', 'Europe/London'], ['I live in the United Arab Emirates', 'Asia/Dubai'],
    ['My time zone is America/New_York; at 9 please.', 'US/Eastern'], ['Use Asia/Kolkata at 9.', 'Asia/Calcutta'],
    ['Use New York time', 'America/New_York'], ['Use Japan time', 'Asia/Tokyo'], ['Use UTC', 'Etc/UTC'],
  ]) assert.equal(namesTimezone(text, zone), true, text);
  for (const [text, zone] of [
    ['No zone specified', 'Europe/London'], ['Use Dubai time', 'Europe/London'], ['Use UTC', 'Europe/London'],
    ['Londoner report', 'Europe/London'], ["Don't use London time", 'Europe/London'], ['Don’t use London time', 'Europe/London'],
    ['For example Europe/London', 'Europe/London'], ['> Use London time', 'Europe/London'],
    ['```Use London time```', 'Europe/London'], ['Use Australia time', 'Australia/Sydney'], ['Use CST', 'Asia/Shanghai'],
  ]) assert.equal(namesTimezone(text, zone), false, text);
});

test('zone enforcement is account scoped, independent of flag mode, and never logs an invalid raw argument', async () => {
  const f = await fixture();
  const { routineTimezone } = await import('../server/src/routines/timezone.js');
  const { setOverride } = await import('../server/src/lib/flags.js');
  setOverride(f.userId, 'routine_occurrences', 'off');
  assert.equal(routineTimezone({ userId: f.userId, botId: f.bot.id, operation: 'create_routine', supplied: 'Europe/London private argument' }), 'Asia/Dubai');
  const observation = db.prepare("SELECT detail FROM gate_observations WHERE user_id=? AND kind='routine_timezone'").get(f.userId) as any;
  assert.deepEqual(JSON.parse(observation.detail), { operation: 'create_routine', suppliedZone: null, effectiveZone: 'Asia/Dubai' });
  assert.throws(() => routineTimezone({ userId: 'foreign-account', botId: f.bot.id, operation: 'create_routine', supplied: 'Europe/London' }), /Bot not found/);
});

test('routine catch-up, missed and overlap clocks use Dubai time and label UTC fallbacks', () => {
  const at = Date.parse('2030-06-03T09:00:00Z'), later = at + 3600_000;
  assert.equal(catchUpNote(later, at, 'Asia/Dubai'), 'Ran at 2:00 PM to catch up on the 1:00 PM run.');
  assert.equal(skippedNote(later, at, 'Asia/Dubai'), 'Skipped the 2:00 PM run: the 1:00 PM run is waiting for your approval.');
  assert.equal(supersededNote(later, 'Asia/Dubai'), 'Replaced by the 2:00 PM run because it waited for approval past its next time.');
  for (const tz of ['UTC', 'Etc/UTC', 'invalid']) {
    assert.equal(catchUpNote(later, at, tz), 'Ran at 10:00 AM UTC to catch up on the 9:00 AM UTC run.');
    assert.match(skippedNote(later, at, tz), /10:00 AM UTC run: the 9:00 AM UTC run/);
    assert.match(supersededNote(later, tz), /10:00 AM UTC run/);
    for (const count of [1, 2]) for (const ranNewer of [false, true]) for (const oneTime of [false, true]) {
      const note = missedNote({ count, first: at, last: later, tz, ranNewer, oneTime, windowMinutes: 60 });
      assert.match(note, /10:00 AM UTC/);
      assert.ok(!/\d:\d\d [AP]M(?! UTC)/.test(note));
    }
  }
  assert.match(missedNote({ count: 2, first: at, last: later, tz: 'Asia/Dubai', ranNewer: false, oneTime: false, windowMinutes: 60 }), /Mon 1:00 PM to Mon 2:00 PM/);
  assert.equal(clockAt(at, undefined), '9:00 AM UTC');
  assert.equal(clockOfWall(at), '9:00 AM', 'the internal UTC frame is not a UTC schedule');
  assert.equal(gapRunNote('30 2 * * *', 'Europe/Prague', Date.parse('2026-03-29T01:00:00Z')), 'Ran at 3:00 AM: 2:30 AM did not exist on this night because of the clock change.');
});

for (const [text, zone, expected] of [
  ['Remind me daily at 9 to call my mum in London', 'Europe/London', false],
  ["I'm flying to London next week", 'Europe/London', false],
  ['Send me the Paris office report', 'Europe/Paris', false],
  ['Remind me before Christmas', 'Indian/Christmas', false],
  ['Use London time, not Dubai time', 'Europe/London', true],
  ['Use London time, not Dubai time', 'Asia/Dubai', false],
  ["Use London time and don't forget the attachments", 'Europe/London', true],
  ['Use London time, no matter what', 'Europe/London', true],
  ['Use London time but never use Dubai time', 'Europe/London', true],
  ['Use London time but never use Dubai time', 'Asia/Dubai', false],
  ['My time zone is London', 'Europe/London', true],
  ["I'm based in London", 'Europe/London', true],
  ['I am based in London', 'Europe/London', true],
  ['I live in the United Kingdom', 'Europe/London', true],
  ['Use the London timezone', 'Europe/London', true],
  ['Use London tz', 'Europe/London', true],
  ["Don't use the London timezone", 'Europe/London', false],
  ['Use Dubai time instead of London time', 'Europe/London', false],
  ["I don't want London time", 'Europe/London', false],
  ['Never mind London time', 'Europe/London', false],
  ['Stop using London time', 'Europe/London', false],
  ['forget London time', 'Europe/London', false],
  ['not in London', 'Europe/London', false],
  ["What's London time right now?", 'Europe/London', false],
  ['what time is it in London?', 'Europe/London', false],
  ['How about London time?', 'Europe/London', true],
  ['What about London time?', 'Europe/London', true],
] as const) test(`zone cue: ${text} / ${zone}`, async () => {
  const f = await fixture();
  const { namesTimezone } = await import('../server/src/routines/timezone.js');
  assert.equal(namesTimezone(text, zone), expected);
  appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text });
  await toolMap.get('create_routine')!.impl({ ...args, timezone: zone }, { userId: f.userId, botId: f.bot.id } as any);
  assert.equal(routine(f).timezone, expected ? zone : 'Asia/Dubai');
});

for (const [city, zone] of [
  ['Kyiv', 'Europe/Kyiv'], ['Ho Chi Minh', 'Asia/Ho_Chi_Minh'], ['São Paulo', 'America/Sao_Paulo'],
  ['Mumbai', 'Asia/Kolkata'], ['Delhi', 'Asia/Kolkata'], ['San Francisco', 'America/Los_Angeles'],
] as const) test(`modern city alias: ${city}`, async () => {
  const f = await fixture();
  appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text: `Use ${city} time.` });
  await toolMap.get('create_routine')!.impl({ ...args, timezone: zone }, { userId: f.userId, botId: f.bot.id } as any);
  assert.equal(routine(f).timezone, zone);
});

test('evidence is capped at five human messages and one hour, not an entire conversation', async () => {
  for (const stale of ['age', 'count', 'recent']) {
    const f = await fixture();
    const row = appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text: 'Use London time.' });
    if (stale === 'age') db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND seq=?').run(Date.now() - 61 * 60_000, f.bot.id, row.seq);
    for (let i = 0; i < (stale === 'count' ? 5 : 4); i++) appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text: `Notes request ${i}` });
    for (let i = 0; i < 6; i++) appendRow(f.bot.id, 'message', { type: 'message', role: 'assistant', text: 'Use Tokyo time.' });
    await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id } as any);
    assert.equal(routine(f).timezone, stale === 'recent' ? 'Europe/London' : 'Asia/Dubai', stale);
  }
});

test('same-zone updates preserve paused and imported routines, including IANA aliases', async () => {
  for (const [stored, supplied] of [['Europe/London', 'Europe/London'], ['Europe/London', 'Europe/London'], ['US/Eastern', 'America/New_York']]) {
    const f = await fixture();
    await toolMap.get('create_routine')!.impl(args, { userId: f.userId, botId: f.bot.id } as any);
    const id = routine(f).id;
    db.prepare('UPDATE routines SET timezone=?,enabled=0 WHERE id=?').run(stored, id);
    await run(f, 'Rename the paused routine, preserving its schedule.', 'update_routine', { routine_id: id, name: 'Renamed', timezone: supplied });
    assert.equal(routine(f).timezone, stored);
    assert.equal(routine(f).enabled, 0);
    assert.equal(routine(f).schedule, args.schedule);
    assert.equal((db.prepare("SELECT count(*) n FROM gate_observations WHERE user_id=? AND kind='routine_timezone'").get(f.userId) as any).n, 0);
  }
});

test('supplying the effective account zone does not log an ignored choice', async () => {
  const f = await fixture();
  await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Asia/Dubai' }, { userId: f.userId, botId: f.bot.id } as any);
  assert.equal(routine(f).timezone, 'Asia/Dubai');
  assert.equal((db.prepare("SELECT count(*) n FROM gate_observations WHERE user_id=? AND kind='routine_timezone'").get(f.userId) as any).n, 0);
});

test('room-origin turns use owned member-room human rows, without expanding group tool permissions', async () => {
  const { createRoom } = await import('../server/src/agent/rooms.js');
  const { allowedInGroupTurn } = await import('../server/src/agent/tools.js');
  assert.equal(allowedInGroupTurn('create_routine'), false);
  for (const source of ['human', 'assistant', 'foreign', 'nonmember', 'no-room-turn']) {
    const f = await fixture();
    const owner = source === 'foreign' ? (await fixture()).userId : f.userId;
    const room = createRoom(owner, 'Fixture room', source === 'nonmember' ? [] : [f.bot.id]);
    appendRow(room, 'message', { type: 'message', role: source === 'assistant' ? 'assistant' : 'user', text: 'Use London time.' });
    await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, ...(source === 'no-room-turn' ? {} : { roomId: room }) } as any);
    assert.equal(routine(f).timezone, source === 'human' ? 'Europe/London' : 'Asia/Dubai', source);
  }
});

test('ungrounded update to Tokyo or the account zone preserves a paused London routine and records the ignored zone', async () => {
  for (const supplied of ['Asia/Tokyo', 'Asia/Dubai']) {
    const f = await fixture();
    await toolMap.get('create_routine')!.impl(args, { userId: f.userId, botId: f.bot.id } as any);
    const id = routine(f).id;
    db.prepare("UPDATE routines SET timezone='Europe/London',enabled=0 WHERE id=?").run(id);
    await run(f, 'Change the schedule to 10.', 'update_routine', { routine_id: id, schedule: '0 10 * * *', timezone: supplied });
    assert.equal(routine(f).timezone, 'Europe/London');
    assert.equal(routine(f).enabled, 0);
    assert.equal(routine(f).schedule, '0 10 * * *');
    assert.equal((db.prepare('SELECT timezone FROM users WHERE id=?').get(f.userId) as any).timezone, 'Asia/Dubai');
    const observations = db.prepare("SELECT decision,detail FROM gate_observations WHERE user_id=? AND kind='routine_timezone'").all(f.userId) as any[];
    assert.equal(observations.length, 1);
    assert.equal(observations[0].decision, 'ignored_unstated_zone');
    assert.deepEqual(JSON.parse(observations[0].detail), { operation: 'update_routine', suppliedZone: supplied, effectiveZone: 'Europe/London' });
  }
});

for (const correction of ['none', 'rejected', 'rejected-before-many-messages', 'chosen-again', 'held-30-hours']) test(`held replay uses the latest human zone evidence: ${correction}`, async () => {
  const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
  const { createWait, scanWaits } = await import('../server/src/agent/waits.js');
  const f = await fixture(), old = Date.now() - (correction === 'held-30-hours' ? 30 : 3) * 3600_000;
  const text = 'Check my notes daily at 9, use London time.';
  const row = appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text });
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND seq=?').run(old, f.bot.id, row.seq);
  const original = acceptJob(f.bot.id, { type: 'user', text });
  db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(old, original.id);
  beginJob(original.id); finishJob(original.id, true);
  const humanRows = () => (db.prepare("SELECT count(*) n FROM rows WHERE bot_id=? AND kind='message' AND json_extract(body,'$.role')='user'").get(f.bot.id) as any).n;
  const addHuman = (text: string, age: number) => {
    const row = appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text });
    db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND seq=?').run(Date.now() - age, f.bot.id, row.seq);
  };
  if (correction.startsWith('rejected') || correction === 'chosen-again') addHuman("Actually don't use London time.", 2 * 3600_000);
  if (correction === 'rejected-before-many-messages') for (let i = 0; i < 8; i++) addHuman(`Unrelated note ${i}.`, 30 * 60_000 - i);
  if (correction === 'chosen-again') addHuman('Use London time after all.', 90 * 60_000);
  const beforeRows = humanRows();
  const wait = createWait({ userId: f.userId, botId: f.bot.id, kind: 'limit_reset', spec: { provider: 'claude', held: true }, originJobId: original.id, now: old });
  model.use((_body, index) => ({ output: index ? [msg('The schedule is saved.')] : [call('create_routine', { ...args, timezone: 'Europe/London' })] }));
  const fired = await scanWaits(Date.now());
  assert.equal(fired.fired.length, 1);
  assert.equal(fired.fired[0].waitId, wait.id);
  await settleAgentJobs();
  const job = db.prepare('SELECT state,trigger FROM agent_jobs WHERE id=?').get(fired.fired[0].jobId) as any;
  assert.equal(job.state, 'completed');
  assert.equal(JSON.parse(job.trigger).type, 'wait');
  assert.equal(routine(f).timezone, correction.startsWith('rejected') ? 'Asia/Dubai' : 'Europe/London');
  assert.equal(humanRows(), beforeRows, 'the replay did not append a new human row');
  assert.equal((await scanWaits(Date.now() + 60_000)).fired.length, 0);
});

for (const pending of [true, false]) test(`messages route ignores a four-day-old question parent zone (pending=${pending})`, async () => {
  const f = await fixture(), now = Date.now(), old = now - 4 * 86400_000;
  // The setup must predate the unanswered work card, or repairActiveSetup would dismiss it
  // before admission and silently turn the pending-card repro into the no-card control.
  db.prepare('UPDATE bots SET created_at=? WHERE id=?').run(now - 10 * 86400_000, f.bot.id);
  db.prepare('UPDATE bot_setups SET confirmed_at=? WHERE bot_id=?').run(now - 10 * 86400_000, f.bot.id);
  await run(f, 'Remind me at 3pm London time to call mum.', 'ask_user', { question: 'Which number should I call?', options: ['Home', 'Mobile'] });
  const card = db.prepare("SELECT seq,body FROM rows WHERE bot_id=? AND kind='card' AND json_extract(body,'$.card')='question' ORDER BY seq DESC LIMIT 1").get(f.bot.id) as any;
  assert.ok(card, 'the real ask_user call must create a question card');
  const body = JSON.parse(card.body), originalId = body.jobId;
  assert.ok(originalId);
  assert.equal(body.status, 'pending');
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=?').run(old, f.bot.id);
  db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(old, originalId);
  if (!pending) db.prepare('UPDATE rows SET body=? WHERE bot_id=? AND seq=?').run(JSON.stringify({ ...body, status: 'dismissed' }), f.bot.id, card.seq);

  await run(f, 'Create a daily notes check at 9.', 'create_routine', { ...args, timezone: 'Europe/London' });
  const job = db.prepare('SELECT id,trigger FROM agent_jobs WHERE bot_id=? ORDER BY created_at DESC LIMIT 1').get(f.bot.id) as any;
  const savedCard = JSON.parse((db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(f.bot.id, card.seq) as any).body);
  assert.equal(JSON.parse(job.trigger).parentJobId, pending ? originalId : undefined, 'exercise actual question lineage admission');
  assert.equal(savedCard.answerJobId, pending ? job.id : undefined);
  assert.equal(savedCard.status, pending ? 'answered' : 'dismissed');
  assert.equal(routine(f).timezone, 'Asia/Dubai');
});

test('context links stay age-limited even across later replay links, while recent question context still qualifies', async () => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  for (const ageHours of [23, 25]) for (const type of ['user', 'system', 'nested-resume', 'ancestor-restart']) {
    const f = await fixture();
    const original = acceptJob(f.bot.id, { type: 'user', text: 'Use London time.' });
    db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(Date.now() - ageHours * 3600_000, original.id);
    let parentJobId = original.id;
    if (type === 'ancestor-restart') parentJobId = acceptJob(f.bot.id, { type: 'system', text: 'Continue.', restartOfJobId: original.id }).id;
    const context = acceptJob(f.bot.id, { type: type === 'system' ? 'system' : 'user', text: 'Create a daily notes check at 9.', parentJobId });
    const jobId = type === 'nested-resume' ? acceptJob(f.bot.id, { type: 'resume', parentJobId: context.id }).id : context.id;
    await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, jobId } as any);
    assert.equal(routine(f).timezone, ageHours === 23 ? 'Europe/London' : 'Asia/Dubai', `${type} ${ageHours}h`);
  }
});

test('restart recovery executes the same explicit request older than 24 hours', async () => {
  const { acceptJob, beginJob, finishJob } = await import('../server/src/agent/jobs.js');
  const { enqueue } = await import('../server/src/agent/loop.js');
  const f = await fixture();
  const original = acceptJob(f.bot.id, { type: 'user', text: 'Check my notes daily at 9, use London time.' });
  db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(Date.now() - 30 * 3600_000, original.id);
  beginJob(original.id); finishJob(original.id, true);
  model.use((_body, index) => ({ output: index ? [msg('The schedule is saved.')] : [call('create_routine', { ...args, timezone: 'Europe/London' })] }));
  const jobId = enqueue(f.bot.id, { type: 'system', text: 'Continue the interrupted request.', parentJobId: original.id, restartOfJobId: original.id });
  await settleAgentJobs();
  assert.equal((db.prepare('SELECT state FROM agent_jobs WHERE id=?').get(jobId) as any).state, 'completed');
  assert.equal(routine(f).timezone, 'Europe/London');
});

for (const [question, answer, supplied, expected] of [
  ['Should I use London time for this routine?', 'No', 'Europe/London', 'Asia/Tokyo'],
  ['Which zone: London time or Dubai time?', 'Dubai', 'Europe/London', 'Asia/Tokyo'],
  ['Should I use "London time"?\nChoose a zone.', 'No', 'Europe/London', 'Asia/Tokyo'],
  ['Which zone: London time or Dubai time?', 'Use Dubai time.', 'Asia/Dubai', 'Asia/Dubai'],
] as const) test(`answer route uses only the human answer: ${JSON.stringify(question)} -> ${answer}`, async () => {
  const f = await fixture();
  db.prepare("UPDATE users SET timezone='Asia/Tokyo' WHERE id=?").run(f.userId);
  await run(f, 'Check my notes daily at 9.', 'ask_user', { question, options: ['No', 'Dubai'] });
  const row = db.prepare("SELECT seq,body FROM rows WHERE bot_id=? AND kind='card' AND json_extract(body,'$.card')='question' ORDER BY seq DESC LIMIT 1").get(f.bot.id) as any;
  assert.ok(JSON.parse(row.body).jobId, 'the real question has parent job lineage');
  model.use((_body, index) => ({ output: index ? [msg('The schedule is saved.')] : [call('create_routine', { ...args, timezone: supplied })] }));
  const response = await app.request(`/api/bots/${f.bot.id}/cards/${row.seq}/answer`, { method: 'POST', headers: f.headers, body: JSON.stringify({ answer }) });
  assert.equal(response.status, 200);
  const { jobId } = await response.json() as any;
  await settleAgentJobs();
  const job = db.prepare('SELECT state,trigger FROM agent_jobs WHERE id=?').get(jobId) as any;
  assert.equal(job.state, 'completed');
  assert.equal(JSON.parse(job.trigger).text, `[Answer to "${question}"] ${answer}`);
  const saved = JSON.parse((db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(f.bot.id, row.seq) as any).body);
  assert.equal(saved.answerJobId, jobId);
  assert.equal(saved.answer, answer);
  assert.equal(routine(f).timezone, expected);
});

test('legacy answer triggers without a linked card cannot turn a quoted question into a choice', async () => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  for (const text of [
    '[Answer to "Should I use London time?"] No',
    '[Answer to "Which zone: London time or Dubai time?"] Dubai',
    '[Answer to "Use the text "] London time?\nWhich zone?"] No',
    '[Answer to "Should I use London time?',
  ]) {
    const f = await fixture();
    const { id: jobId } = acceptJob(f.bot.id, { type: 'user', text });
    await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, jobId } as any);
    assert.equal(routine(f).timezone, 'Asia/Dubai', text);
  }
});

test('durable current and resumed user triggers count even without a recent transcript row', async () => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  for (const kind of ['user', 'resume', 'restart', 'system', 'bot', 'foreign', 'other-bot', 'cycle', 'newer-rejection']) {
    const f = await fixture();
    const sourceBot = kind === 'foreign' ? (await fixture()).bot : kind === 'other-bot' ? createBot(f.userId, { name: 'Other' }) : f.bot;
    const original = acceptJob(sourceBot.id, { type: kind === 'system' ? 'system' : kind === 'bot' ? 'bot' : 'user', text: 'Use London time.' });
    db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(Date.now() - 30 * 3600_000, original.id);
    let jobId = original.id;
    if (['resume', 'foreign', 'other-bot'].includes(kind)) jobId = acceptJob(f.bot.id, { type: 'resume', parentJobId: original.id }).id;
    if (kind === 'restart') jobId = acceptJob(f.bot.id, { type: 'system', text: 'Continue the interrupted request.', restartOfJobId: original.id }).id;
    if (kind === 'cycle') db.prepare('UPDATE agent_jobs SET trigger=? WHERE id=?').run(JSON.stringify({ type: 'resume', parentJobId: original.id }), original.id);
    if (kind === 'newer-rejection') appendRow(f.bot.id, 'message', { type: 'message', role: 'user', text: "I don't want London time." });
    await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, jobId } as any);
    assert.equal(routine(f).timezone, ['user', 'resume', 'restart'].includes(kind) ? 'Europe/London' : 'Asia/Dubai', kind);
  }
});

// Bulk fixtures use the actual rows schema without 20,000 unrelated activity publications.
function seedHumanRows(f: Fixture, count: number, entry: (index: number) => { text: string; at: number }) {
  db.transaction(() => {
    const b = db.prepare('SELECT generation,next_seq FROM bots WHERE id=?').get(f.bot.id) as any;
    const insert = db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,?,?,?,'message',?,?)");
    for (let i = 0; i < count; i++) {
      const { text, at } = entry(i), seq = b.next_seq + i;
      insert.run(f.bot.id, b.generation, seq, seq, JSON.stringify({ type: 'message', role: 'user', text }), at);
    }
    db.prepare('UPDATE bots SET next_seq=next_seq+? WHERE id=?').run(count, f.bot.id);
  })();
}

test('a linked four-day-old job cannot pull an unrelated three-day-old London statement into the zone choice', async () => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  const f = await fixture(), now = Date.now();
  const original = acceptJob(f.bot.id, { type: 'user', text: 'Check my notes daily at 9.' });
  db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(now - 4 * 86400_000, original.id);
  seedHumanRows(f, 1, () => ({ text: 'Remind me at 3pm London time to call mum.', at: now - 3 * 86400_000 }));
  const resumed = acceptJob(f.bot.id, { type: 'resume', parentJobId: original.id });
  await toolMap.get('create_routine')!.impl({ ...args, timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, jobId: resumed.id } as any);
  assert.equal(routine(f).timezone, 'Asia/Dubai');
  const fresh = acceptJob(f.bot.id, { type: 'user', text: 'Check my notes daily at 9.' });
  await toolMap.get('create_routine')!.impl({ ...args, name: 'Fresh check', timezone: 'Europe/London' }, { userId: f.userId, botId: f.bot.id, jobId: fresh.id } as any);
  assert.equal(routine(f).timezone, 'Asia/Dubai', 'linked and unlinked turns use the same safe fallback');
});

test('20,000-row history reads at most 201 transcript rows and completes each zone check within 500 ms', async t => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  const { routineTimezone } = await import('../server/src/routines/timezone.js');
  const f = await fixture(), now = Date.now();
  const original = acceptJob(f.bot.id, { type: 'user', text: 'Check my notes daily at 9.' });
  db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(now - 10 * 86400_000, original.id);
  const resumed = acceptJob(f.bot.id, { type: 'resume', parentJobId: original.id });
  // All rows are within 24h, so the age cutoff alone cannot make this benchmark pass.
  seedHumanRows(f, 20_000, i => ({ text: `Neutral note ${i}. More detail follows. This is unrelated to scheduling. Keep the existing record. No location preference.`, at: now - (20_000 - i) * 1000 }));
  let read = 0;
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    if (/SELECT r\.body,r\.created_at FROM rows r/.test(sql)) {
      const iterate = statement.iterate.bind(statement);
      statement.iterate = function* (...params: any[]) { for (const row of iterate(...params)) { read++; yield row; } } as any;
    }
    return statement;
  });
  const milliseconds: number[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    read = 0;
    const start = performance.now();
    assert.equal(routineTimezone({ userId: f.userId, botId: f.bot.id, jobId: resumed.id, operation: 'create_routine', supplied: 'Europe/London' }), 'Asia/Dubai');
    const elapsed = performance.now() - start;
    milliseconds.push(Math.round(elapsed * 100) / 100);
    t.diagnostic(JSON.stringify({ attempt, transcriptRowsRead: read, milliseconds: milliseconds.at(-1) }));
    assert.ok(read <= 201, `read ${read} rows; only 200 evidence rows plus one overflow marker are allowed`);
    assert.equal(read, 201, 'the test exercises a full page and its overflow marker');
    assert.ok(elapsed < 500, `zone evaluation blocked for ${elapsed.toFixed(1)} ms`);
  }
  t.diagnostic(JSON.stringify({ conversationRows: 20_000, transcriptRowsRead: read, evaluatedRowLimit: 200, milliseconds, limitMs: 500 }));
});

test('the row cap cannot revive an older job choice across an uninspected correction, but keeps newer job evidence', async () => {
  const { acceptJob } = await import('../server/src/agent/jobs.js');
  const { routineTimezone } = await import('../server/src/routines/timezone.js');
  for (const count of [200, 201]) {
    const f = await fixture(), now = Date.now();
    const original = acceptJob(f.bot.id, { type: 'user', text: 'Use London time.' });
    db.prepare('UPDATE agent_jobs SET created_at=? WHERE id=?').run(now - 3 * 3600_000, original.id);
    const resumed = acceptJob(f.bot.id, { type: 'resume', parentJobId: original.id });
    seedHumanRows(f, count, i => ({ text: count === 201 && i === 0 ? "Actually don't use London time." : `Unrelated note ${i}.`, at: now - 30 * 60_000 + i }));
    const input = { userId: f.userId, botId: f.bot.id, jobId: resumed.id, operation: 'create_routine' as const, supplied: 'Europe/London' };
    assert.equal(routineTimezone(input), count === 200 ? 'Europe/London' : 'Asia/Dubai');
    const renewed = acceptJob(f.bot.id, { type: 'user', text: 'OK go back to London time.' });
    assert.equal(routineTimezone({ ...input, jobId: renewed.id }), 'Europe/London', 'the current job input is retained separately from the transcript cap');
  }
});
