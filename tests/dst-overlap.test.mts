// S6: one DST rule (lib/schedule-time.ts), overlap policy and test runs. Isolated database, fake clock
// (every scan gets an explicit time), fake enqueue. No model, VM, network or real timers.
// Run: npm run test:dst-overlap
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { Cron } from 'croner';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-dst-overlap-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'test-only-secret', COMPUTER_PROVIDER: 'local',
  COMPOSIO_API_KEY: 'test-key-not-real', NODE_ENV: 'test', SWARM_ROLE: 'standalone', INKBOX_TUNNEL: '0', SERVER_URL: 'http://localhost:1', APP_URL: 'http://localhost:1',
  // Guardrails read the real clock; the fake clock jumps days. The min interval is switched on per test.
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
});
for (const name of ['ROUTINE_OCCURRENCES', 'ROUTINE_OVERLAP', 'DST_UNIFIED', 'ROUTINE_TEST_RUN']) delete process.env[`SWARM_FLAG_${name}`];
// Zero outbound calls: any network attempt is counted and refused.
let outbound = 0;
mock.method(globalThis, 'fetch', async () => { outbound++; throw new Error('dst-overlap tests forbid network access'); });

const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
(await import('../server/src/agent/subagents.js')).initSubagents();
(await import('../server/src/agent/rooms.js')).initRooms();
const { createBot } = await import('../server/src/bots.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const st = await import('../server/src/lib/schedule-time.js');
const routines = await import('../server/src/routines.js');
const { routineLimits } = await import('../server/src/routine-limits.js');
const { toolMap, runComposioTool } = await import('../server/src/agent/tools.js');
const { runMcpTool } = await import('../server/src/mcp/client.js');
const { listRoutineRuns } = await import('../server/src/deliverables/runs.js');
const testRun = await import('../server/src/routines/test-run.js');
const overlap = await import('../server/src/routines/overlap.js');
const p = await import('../server/src/proactive.js');
await import('../server/src/agent/loop.js');
await new Promise(resolve => setImmediate(resolve)); // overlap.ts preloads the loop module for superseding

let jobN = 0;
const enqueued: { botId: string; t: any; id: string }[] = [];
function enqueue(botId: string, t: any) {
  const id = `job_s6_${++jobN}`;
  const user = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any).user_id;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'queued',?)").run(id, user, botId, JSON.stringify(t), Date.now());
  enqueued.push({ botId, t, id });
  return id;
}
routines.initRoutines(enqueue);

type Flags = Partial<Record<'routine_occurrences' | 'routine_overlap' | 'dst_unified' | 'routine_test_run' | 'routine_strip', 'off' | 'log' | 'on'>>;
let n = 0;
function account(flags: Flags = {}) {
  const user = `u_s6_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.com`, user, Date.now());
  const bot = createBot(user, { name: `Bot ${n}`, isPrimary: true });
  for (const [flag, mode] of Object.entries(flags)) setOverride(user, flag as any, mode!);
  return { user, bot: bot.id };
}
function routine(botId: string, schedule: string, tz: string, extra: { policy?: string } = {}) {
  const id = `rt_s6_${++n}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, botId, `Routine ${n}`, 'do it', schedule, tz, Date.now());
  if (extra.policy) db.prepare('UPDATE routines SET overlap_policy=? WHERE id=?').run(extra.policy, id);
  return id;
}
const allRuns = (id: string) => db.prepare('SELECT * FROM routine_executions WHERE routine_id=? ORDER BY created_at,id').all(id) as any[];
const runsOf = (id: string, kind: string) => allRuns(id).filter(r => r.kind === kind);
const occurrences = (id: string) => db.prepare('SELECT * FROM routine_occurrences WHERE routine_id=? ORDER BY scheduled_at').all(id) as any[];
const finish = (runId: string) => db.prepare("UPDATE routine_executions SET status='completed',finished_at=? WHERE id=?").run(Date.now(), runId);
const scan = routines.scanRoutineOccurrences;
const Z = (s: string) => Date.parse(s);

// ---------- the rule itself ----------

test('D5 mapping: spring gap goes to the first valid minute, autumn fold to the first instance (Prague, New York)', () => {
  const wall = (s: string) => Date.parse(`${s}Z`);
  assert.deepEqual(st.wallToInstant(wall('2026-03-29T02:30:00'), 'Europe/Prague'), { instant: Z('2026-03-29T01:00:00Z'), gap: true });
  assert.deepEqual(st.wallToInstant(wall('2026-10-25T02:30:00'), 'Europe/Prague'), { instant: Z('2026-10-25T00:30:00Z'), gap: false });
  assert.deepEqual(st.wallToInstant(wall('2026-03-08T02:30:00'), 'America/New_York'), { instant: Z('2026-03-08T07:00:00Z'), gap: true });
  assert.deepEqual(st.wallToInstant(wall('2026-11-01T01:30:00'), 'America/New_York'), { instant: Z('2026-11-01T05:30:00Z'), gap: false });
  assert.deepEqual(st.wallToInstant(wall('2026-07-01T09:00:00'), 'America/New_York'), { instant: Z('2026-07-01T13:00:00Z'), gap: false });
});

test('scheduleSlotsBetween equals croner where croner already follows D5 (one wall hour, elapsed schedules, zones without DST)', () => {
  const windows = [['2026-03-01T00:00:00Z', '2026-04-05T00:00:00Z'], ['2026-10-20T00:00:00Z', '2026-11-08T00:00:00Z']];
  const cases = [
    ...['30 2 * * *', '0 9 * * 1-5', '0 0 1 * *', '*/20 8-18 * * *', '0 * * * *', '*/15 * * * *'].flatMap(schedule => windows.map(w => ({ schedule, w }))),
    ...['30 2 * * *', '0 9 * * 1-5', '0 0 1 * *'].map(schedule => ({ schedule, w: ['2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'] })),
  ];
  for (const tz of ['Europe/Prague', 'America/New_York', 'UTC', 'Asia/Kolkata']) {
    for (const { schedule, w } of cases) {
      const from = Z(w[0]), to = Z(w[1]);
      const cron = new Cron(schedule, { timezone: tz, paused: true });
      let count = 0, first = 0, last = 0, prev = 0;
      for (let d = cron.nextRun(new Date(from)); d && d.getTime() <= to; d = cron.nextRun(d)) { count++; prev = last; last = d.getTime(); if (count === 1) first = last; }
      assert.deepEqual(st.scheduleSlotsBetween(schedule, tz, from, to), { count, first, last, prev }, `${schedule} in ${tz}`);
    }
  }
});

test('D5 corrects croner for schedules with several wall hours: the gap slot runs at 03:00, a fold slot runs once', () => {
  const list = (from: string, to: string) => {
    const out: string[] = [];
    let t = Z(from);
    for (let r = st.scheduleSlotsBetween('15 1,2,3 * * *', 'Europe/Prague', t, Z(to)); r; r = st.scheduleSlotsBetween('15 1,2,3 * * *', 'Europe/Prague', t, Z(to))) { out.push(new Date(r.first).toISOString()); t = r.first; }
    return out;
  };
  // Croner skips 02:15 on the spring night and runs 02:15 twice on the autumn night.
  assert.deepEqual(list('2026-03-28T23:00:00Z', '2026-03-29T03:00:00Z'), ['2026-03-29T00:15:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:15:00.000Z']);
  assert.deepEqual(list('2026-10-24T22:00:00Z', '2026-10-25T03:00:00Z'), ['2026-10-24T23:15:00.000Z', '2026-10-25T00:15:00.000Z', '2026-10-25T02:15:00.000Z']);
  assert.equal(st.gapRunNote('15 1,2,3 * * *', 'Europe/Prague', Z('2026-03-29T01:00:00Z')), 'Ran at 3:00 AM: 2:15 AM did not exist on this night because of the clock change.');
  assert.equal(st.gapRunNote('15 1,2,3 * * *', 'Europe/Prague', Z('2026-03-29T01:15:00Z')), undefined);
});

// ---------- routines under the rule ----------

const B33 = 'Ran at 3:00 AM: 2:30 AM did not exist on this night because of the clock change.';

for (const c of [
  { tz: 'Europe/Prague', before: '2026-03-29T00:50:00Z', after: '2026-03-29T01:00:30Z', key: '2026-03-29T01:00:00.000Z' },
  { tz: 'America/New_York', before: '2026-03-08T06:50:00Z', after: '2026-03-08T07:00:30Z', key: '2026-03-08T07:00:00.000Z' },
]) {
  test(`B3.3 spring gap, routine 02:30 in ${c.tz}: runs once at 3:00 AM with the exact copy`, () => {
    const a = account({ routine_occurrences: 'on', dst_unified: 'on' }), id = routine(a.bot, '30 2 * * *', c.tz);
    scan(Z(c.before));
    assert.equal(runsOf(id, 'schedule').length, 0);
    scan(Z(c.after));
    const r = runsOf(id, 'schedule');
    assert.equal(r.length, 1);
    assert.equal(r[0].occurrence_key, c.key);
    assert.equal(r[0].history_note, B33);
    assert.equal(listRoutineRuns(a.user, a.bot, id)[0].note, B33);
    scan(Z(c.after) + 120_000);
    assert.equal(runsOf(id, 'schedule').length, 1, 'later ticks never admit it again');
    assert.equal(runsOf(id, 'missed').length, 0);
    finish(r[0].id);
  });
}

test('B3.3 copy is only written with dst_unified on', () => {
  const a = account({ routine_occurrences: 'on', dst_unified: 'off' }), id = routine(a.bot, '30 2 * * *', 'Europe/Prague');
  scan(Z('2026-03-29T00:50:00Z'));
  scan(Z('2026-03-29T01:00:30Z'));
  const r = runsOf(id, 'schedule');
  assert.equal(r.length, 1);
  assert.equal(r[0].history_note, null);
  finish(r[0].id);
});

for (const c of [
  { tz: 'Europe/Prague', schedule: '30 2 * * *', start: '2026-10-25T00:20:00Z', first: '2026-10-25T00:30:30Z', second: ['2026-10-25T01:20:00Z', '2026-10-25T01:30:30Z', '2026-10-25T01:45:00Z'], key: '2026-10-25T00:30:00.000Z', next: '2026-10-26T01:30:30Z' },
  { tz: 'America/New_York', schedule: '30 1 * * *', start: '2026-11-01T05:20:00Z', first: '2026-11-01T05:30:30Z', second: ['2026-11-01T06:20:00Z', '2026-11-01T06:30:30Z', '2026-11-01T06:45:00Z'], key: '2026-11-01T05:30:00.000Z', next: '2026-11-02T06:30:30Z' },
]) {
  test(`autumn fold in ${c.tz}: runs once at the first instance, nothing is written for the second`, () => {
    const a = account({ routine_occurrences: 'on', dst_unified: 'on' }), id = routine(a.bot, c.schedule, c.tz);
    scan(Z(c.start));
    scan(Z(c.first));
    let r = runsOf(id, 'schedule');
    assert.equal(r.length, 1);
    assert.equal(r[0].occurrence_key, c.key);
    assert.equal(r[0].history_note, null);
    finish(r[0].id);
    const rowsBefore = allRuns(id).length, occBefore = occurrences(id).length;
    for (const t of c.second) scan(Z(t));
    assert.equal(allRuns(id).length, rowsBefore, 'no run, missed or skipped row for the second instance');
    assert.equal(occurrences(id).length, occBefore);
    scan(Z(c.next));
    r = runsOf(id, 'schedule');
    assert.equal(r.length, 2, 'the next day runs normally');
    finish(r[1].id);
  });
}

test('offline across the spring night: the coalesced count treats the gap slot as one run', () => {
  const a = account({ routine_occurrences: 'on', dst_unified: 'on' }), id = routine(a.bot, '30 2 * * *', 'Europe/Prague');
  scan(Z('2026-03-27T12:00:00Z'));
  scan(Z('2026-03-30T00:31:00Z')); // 02:31 CEST on the 30th
  const r = runsOf(id, 'schedule');
  assert.equal(r.length, 1);
  assert.equal(r[0].occurrence_key, '2026-03-30T00:30:00.000Z');
  assert.equal(runsOf(id, 'missed')[0].history_note, 'Missed 2 runs while Swarm was offline (Sat 2:30 AM to Sun 3:00 AM). Ran once to catch up.');
  finish(r[0].id);
});

// ---------- check-ins under the rule (same slots as today's local calendar arithmetic) ----------

function checkinSlots(user: string) {
  return db.prepare('SELECT slot_key,first_slot,slot_count,status FROM proactive_due_slots WHERE user_id=? ORDER BY slot_key').all(user) as any[];
}
for (const c of [
  { tz: 'Europe/Prague', time: '02:30', set: '2026-03-28T12:00:00Z', ticks: ['2026-03-29T00:59:00Z', '2026-03-29T01:00:30Z', '2026-03-29T01:10:00Z'], dueAt: 1, slot: '2026-03-29 02:30' },
  { tz: 'America/New_York', time: '02:30', set: '2026-03-07T17:00:00Z', ticks: ['2026-03-08T06:59:00Z', '2026-03-08T07:00:30Z', '2026-03-08T07:10:00Z'], dueAt: 1, slot: '2026-03-08 02:30' },
  { tz: 'Europe/Prague', time: '02:30', set: '2026-10-24T12:00:00Z', ticks: ['2026-10-25T00:29:00Z', '2026-10-25T00:30:30Z', '2026-10-25T01:29:00Z', '2026-10-25T01:30:30Z', '2026-10-25T01:45:00Z'], dueAt: 1, slot: '2026-10-25 02:30' },
  { tz: 'America/New_York', time: '01:30', set: '2026-10-31T16:00:00Z', ticks: ['2026-11-01T05:29:00Z', '2026-11-01T05:30:30Z', '2026-11-01T06:29:00Z', '2026-11-01T06:30:30Z', '2026-11-01T06:45:00Z'], dueAt: 1, slot: '2026-11-01 01:30' },
]) {
  test(`check-ins ${c.time} in ${c.tz} on the ${c.slot.slice(5, 10)} night: one slot at the D5 time, same with dst_unified off and on`, () => {
    const off = account({ dst_unified: 'off' }), on = account({ dst_unified: 'on' });
    const result: Record<string, any[][]> = {};
    for (const a of [off, on]) {
      p.setCheckins(a.user, { enabled: true, times: [c.time], timezone: c.tz }, Z(c.set));
      result[a.user] = c.ticks.map(t => { p.tickProactive(Z(t)); return checkinSlots(a.user); });
    }
    assert.deepEqual(result[on.user], result[off.user], 'unchanged under the recommended rule');
    const seen = result[on.user];
    assert.equal(seen[0].length, 0, 'not due before its D5 instant');
    assert.equal(seen[c.dueAt].length, 1);
    assert.equal(seen[c.dueAt][0].slot_key, c.slot);
    assert.equal(seen.at(-1)!.length, 1, 'the fold second instance adds nothing');
    assert.equal(seen.at(-1)![0].slot_count, 1);
  });
}

test('check-ins: a long offline span coalesces the same way with dst_unified off and on', () => {
  const off = account({ dst_unified: 'off' }), on = account({ dst_unified: 'on' });
  for (const a of [off, on]) {
    p.setCheckins(a.user, { enabled: true, times: ['01:30', '02:30', '09:00'], timezone: 'Europe/Prague', quietHours: [{ start: '00:00', end: '23:59' }] }, Z('2026-01-10T12:00:00Z'));
    p.tickProactive(Z('2026-11-20T12:00:00Z'));
  }
  assert.deepEqual(checkinSlots(on.user), checkinSlots(off.user));
  assert.equal(checkinSlots(on.user)[0].slot_count, 314 * 3 + 0);
});

// ---------- overlap policy ----------

const B31 = 'Skipped the 10:00 AM run: the 9:00 AM run is waiting for your approval.';
const B32 = 'Replaced by the 10:00 AM run because it waited for approval past its next time.';
const NY = 'America/New_York';
const ny = (hm: string) => Date.parse(`2026-03-02T${hm}-05:00`);

/** A 9:00 run admitted by the scan, then left waiting on an approval (pending turn) or a question card. */
function nineOClockWaiting(flags: Flags, policy?: string, wait: 'approval' | 'question' | 'running' | 'descendant' = 'approval') {
  const a = account({ routine_occurrences: 'on', ...flags }), id = routine(a.bot, '0 9,10 * * *', NY, { policy });
  scan(ny('08:59:00'));
  scan(ny('09:00:20'));
  const nine = runsOf(id, 'schedule')[0];
  assert.ok(nine?.job_id);
  db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(nine.job_id);
  if (wait === 'running') db.prepare("UPDATE routine_executions SET status='running' WHERE id=?").run(nine.id);
  else db.prepare("UPDATE routine_executions SET status='waiting' WHERE id=?").run(nine.id);
  if (wait === 'approval') db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(a.bot, JSON.stringify({ jobId: nine.job_id, calls: [], outputs: [], approvalId: '', depth: 0 }));
  let questionSeq: number | undefined;
  if (wait === 'question') {
    const row = (await_append(a.bot, { type: 'card', card: 'question', jobId: nine.job_id, question: 'Which list?', options: ['A', 'B'], status: 'pending' }));
    questionSeq = row.seq;
  }
  return { a, id, nine, questionSeq };
}
const { appendRow, getRow } = await import('../server/src/store.js');
const await_append = (botId: string, body: any) => appendRow(botId, 'card', body);

test('B3.1: policy skip, the 10:00 occurrence is skipped with the exact copy while 9:00 waits for approval', () => {
  const { a, id, nine } = nineOClockWaiting({ routine_overlap: 'on' }, 'skip');
  scan(ny('10:00:20'));
  assert.equal(runsOf(id, 'schedule').length, 1, 'no 10:00 run');
  const skipped = runsOf(id, 'skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].history_note, B31);
  assert.equal(skipped[0].status, 'cancelled');
  assert.equal(skipped[0].job_id, null);
  assert.equal(listRoutineRuns(a.user, a.bot, id).find(r => r.kind === 'skipped')?.note, B31);
  const ten = occurrences(id).find(o => o.occurrence_key === '2026-03-02T15:00:00.000Z');
  assert.equal(ten.status, 'skipped');
  assert.equal(ten.reason, B31);
  assert.equal(ten.run_id, skipped[0].id, 'the occurrence points at its history row');
  assert.equal(allRuns(id).find(r => r.id === nine.id).status, 'waiting', 'the waiting run is untouched');
  finish(nine.id);
});

test('B3.1 with S7 routine_strip on: the run list shows the skipped occurrence once, with the B3.1 copy', () => {
  const { a, id, nine } = nineOClockWaiting({ routine_overlap: 'on', routine_strip: 'on' }, 'skip');
  scan(ny('10:00:20'));
  const listed = listRoutineRuns(a.user, a.bot, id).filter(r => r.kind === 'skipped' || (r as any).occurrence);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].note, B31);
  finish(nine.id);
});

test('B3.2: default supersede_waiting cancels the 9:00 run waiting for approval and starts the 10:00 run', () => {
  const { a, id, nine } = nineOClockWaiting({ routine_overlap: 'on' });
  assert.equal(db.prepare('SELECT overlap_policy FROM routines WHERE id=?').get(id)!['overlap_policy' as never], 'supersede_waiting');
  scan(ny('10:00:20'));
  const old = allRuns(id).find(r => r.id === nine.id);
  assert.equal(old.status, 'cancelled');
  assert.equal(old.history_note, B32);
  assert.equal(listRoutineRuns(a.user, a.bot, id).find(r => r.id === nine.id)?.note, B32);
  const scheduled = runsOf(id, 'schedule');
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].occurrence_key, '2026-03-02T15:00:00.000Z');
  assert.equal(scheduled[1].status, 'queued');
  assert.ok(scheduled[1].job_id, 'the 10:00 run is enqueued');
  assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(a.bot), undefined, 'the old approval no longer holds the Bot');
  assert.equal(runsOf(id, 'skipped').length, 0);
  finish(scheduled[1].id);
});

test('B3.2: a run waiting on a question card is superseded and the card is dismissed', () => {
  const { a, id, nine, questionSeq } = nineOClockWaiting({ routine_overlap: 'on' }, undefined, 'question');
  scan(ny('10:00:20'));
  assert.equal(allRuns(id).find(r => r.id === nine.id).history_note, B32);
  assert.equal((getRow(a.bot, questionSeq!)!.body as any).status, 'dismissed');
  const scheduled = runsOf(id, 'schedule');
  assert.equal(scheduled.length, 2);
  finish(scheduled[1].id);
});

for (const wait of ['running', 'descendant'] as const) {
  test(`a run that is ${wait === 'running' ? 'running' : 'waiting on its own work, not a person,'} is never superseded: the new occurrence is skipped with B3.1`, () => {
    const { id, nine } = nineOClockWaiting({ routine_overlap: 'on' }, undefined, wait);
    scan(ny('10:00:20'));
    assert.equal(allRuns(id).find(r => r.id === nine.id).status, wait === 'running' ? 'running' : 'waiting');
    assert.equal(runsOf(id, 'schedule').length, 1);
    assert.deepEqual(runsOf(id, 'skipped').map(r => r.history_note), [B31]);
    finish(nine.id);
  });
}

test('queue_one: the 10:00 occurrence waits and runs once the 9:00 run finishes', () => {
  const { id, nine } = nineOClockWaiting({ routine_overlap: 'on' }, 'queue_one');
  scan(ny('10:00:20'));
  assert.equal(runsOf(id, 'schedule').length, 1);
  assert.equal(occurrences(id).find(o => o.occurrence_key === '2026-03-02T15:00:00.000Z').status, 'pending');
  scan(ny('10:01:20'));
  assert.equal(runsOf(id, 'schedule').length, 1, 'still waiting');
  finish(nine.id);
  scan(ny('10:02:20'));
  const scheduled = runsOf(id, 'schedule');
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].occurrence_key, '2026-03-02T15:00:00.000Z');
  assert.equal(occurrences(id).find(o => o.occurrence_key === '2026-03-02T15:00:00.000Z').status, 'admitted');
  finish(scheduled[1].id);
});

test('flag off: main behavior (the occurrence is skipped by the reservation, no new rows, nothing cancelled)', () => {
  const { a, id, nine } = nineOClockWaiting({ routine_overlap: 'off' });
  scan(ny('10:00:20'));
  assert.equal(allRuns(id).find(r => r.id === nine.id).status, 'waiting');
  assert.equal(runsOf(id, 'schedule').length, 1);
  assert.equal(runsOf(id, 'skipped').length, 0);
  assert.equal(occurrences(id).find(o => o.occurrence_key === '2026-03-02T15:00:00.000Z').reason, 'its previous run is still going');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(a.bot));
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(a.bot);
  finish(nine.id);
});

test('flag log: records the would-be decision and keeps main behavior', async () => {
  const { a, id, nine } = nineOClockWaiting({ routine_overlap: 'log' });
  scan(ny('10:00:20'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(allRuns(id).find(r => r.id === nine.id).status, 'waiting');
  assert.equal(runsOf(id, 'skipped').length, 0);
  const o = db.prepare("SELECT * FROM gate_observations WHERE user_id=? AND flag='routine_overlap'").all(a.user) as any[];
  assert.equal(o.length, 1);
  assert.equal(o[0].decision, 'supersede');
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(a.bot);
  finish(nine.id);
});

// ---------- B3.4: Run now while an occurrence is pending ----------

test('B3.4: Run now just before 10:00, both run in turn and the manual run never marks the occurrence done', () => {
  const a = account({ routine_occurrences: 'on', routine_overlap: 'on' }), id = routine(a.bot, '0 10 * * *', NY);
  const saved = routineLimits.minIntervalMin;
  routineLimits.minIntervalMin = 15; // a "Run now" must not count against the scheduled run's interval
  try {
    scan(ny('09:55:00'));
    const manual = routines.runRoutine(id, 'manual');
    assert.equal(manual.ok, true);
    const m = runsOf(id, 'manual');
    assert.equal(m.length, 1);
    assert.match(m[0].fire_key, /^manual_/);
    assert.equal(m[0].occurrence_key, null);
    scan(ny('10:00:20'));
    assert.equal(runsOf(id, 'schedule').length, 0, 'the scheduled run waits for the manual run');
    const occ = occurrences(id);
    assert.equal(occ.length, 1);
    assert.equal(occ[0].status, 'pending', 'not marked done by the manual run');
    assert.equal(runsOf(id, 'skipped').length, 0);
    finish(m[0].id);
    scan(ny('10:01:20'));
    const s = runsOf(id, 'schedule');
    assert.equal(s.length, 1, 'both recorded');
    assert.equal(s[0].fire_key, 'schedule:2026-03-02T15:00:00.000Z');
    assert.equal(occurrences(id)[0].status, 'admitted');
    assert.equal(occurrences(id)[0].run_id, s[0].id);
    finish(s[0].id);
  } finally { routineLimits.minIntervalMin = saved; }
});

test('B3.4 with routine_overlap off: main behavior, the occurrence is lost to the manual run', () => {
  const a = account({ routine_occurrences: 'on', routine_overlap: 'off' }), id = routine(a.bot, '0 10 * * *', NY);
  scan(ny('09:55:00'));
  routines.runRoutine(id, 'manual');
  scan(ny('10:00:20'));
  assert.equal(occurrences(id)[0].status, 'skipped');
  finish(runsOf(id, 'manual')[0].id);
});

// ---------- test runs ----------

const B141 = (k: number) => `Test run: ${k} actions were saved as drafts, nothing was sent.`;

test('B14.1: a test run turns every outbound action into a draft, makes zero outbound calls and never consumes an occurrence', async () => {
  const a = account({ routine_occurrences: 'on', routine_overlap: 'on', routine_test_run: 'on' }), id = routine(a.bot, '0 10 * * *', NY);
  const other = createBot(a.user, { name: `Helper ${n}` });
  scan(ny('09:50:00'));
  const lastRunBefore = (db.prepare('SELECT last_run_at FROM routines WHERE id=?').get(id) as any).last_run_at;
  const started = routines.testRunRoutine(id);
  assert.equal(started.ok, true);
  const run = allRuns(id).find(r => r.id === started.runId);
  assert.equal(run.kind, 'test');
  assert.match(run.fire_key, /^test:/);
  assert.equal(run.occurrence_key, null);
  assert.equal(run.history_note, B141(0));
  assert.equal((db.prepare('SELECT last_run_at FROM routines WHERE id=?').get(id) as any).last_run_at, lastRunBefore);

  const ctx = { userId: a.user, botId: a.bot, jobId: run.job_id, depth: 0, enqueueBotMessage: () => { outbound++; return 'req'; } };
  const fetchesBefore = outbound;
  // A Bot message, a connected app send and an MCP tool: all become drafts.
  const sent = await toolMap.get('send_to_bot')!.impl({ bot_id: other.id, message: 'hello' }, { ...ctx, toolCallId: 'call_1' });
  assert.equal(sent.summary, 'Saved as a draft (test run)');
  const app = await runComposioTool(ctx, 'SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL', arguments: { to: 'x@example.com' } });
  assert.equal(app.summary, 'Saved as a draft (test run)');
  const { withUsage } = await import('../server/src/usage-context.js');
  const mcp = await withUsage({ userId: a.user, botId: a.bot, jobId: run.job_id }, () => runMcpTool(a.user, a.bot, 'mcp_abc_send', { text: 'hi' }));
  assert.equal(mcp.summary, 'Saved as a draft (test run)');
  // A read passes through.
  const read = await toolMap.get('routine_history')!.impl({}, ctx);
  assert.notEqual(read.summary, 'Saved as a draft (test run)');
  assert.ok(String(read.output).includes(run.id));
  assert.equal(outbound, fetchesBefore, 'zero outbound calls');

  const after = allRuns(id).find(r => r.id === started.runId);
  assert.equal(after.history_note, B141(3));
  assert.equal(listRoutineRuns(a.user, a.bot, id).find(r => r.id === started.runId)?.note, B141(3));
  const drafts = testRun.listTestRunDrafts(a.user, started.runId!);
  assert.deepEqual(drafts.map(d => d.tool).sort(), ['SWARM_APPS_EXECUTE', 'mcp_abc_send', 'send_to_bot']);

  // The scheduled 10:00 occurrence is not consumed: it waits for the test run, then runs.
  scan(ny('10:00:20'));
  assert.equal(occurrences(id)[0].status, 'pending');
  finish(started.runId!);
  scan(ny('10:01:20'));
  const s = runsOf(id, 'schedule');
  assert.equal(s.length, 1);
  assert.equal(occurrences(id)[0].run_id, s[0].id);
  // The scheduled run's own calls are not drafted.
  assert.equal(testRun.testRunDraft({ userId: a.user, botId: a.bot, jobId: s[0].job_id }, 'send_to_bot', {}, toolMap.get('send_to_bot')), null);
  finish(s[0].id);
});

test('outbound classification uses S13 effect classes: untagged and unknown tools are writes', () => {
  assert.equal(testRun.isOutbound('anything', {}, { name: 'anything', effect: 'read' }), false);
  assert.equal(testRun.isOutbound('anything', {}, { name: 'anything', effect: 'local' }), false);
  for (const e of ['write', 'write_queryable', 'write_idempotent']) assert.equal(testRun.isOutbound('anything', {}, { name: 'anything', effect: e }), true);
  assert.equal(testRun.isOutbound('save_file', {}, { name: 'save_file' }), true);
  assert.equal(testRun.isOutbound('computer_screenshot', {}, toolMap.get('computer_screenshot')), false);
  assert.equal(testRun.isOutbound('routine_history', {}, toolMap.get('routine_history')), false);
  assert.equal(testRun.isOutbound('send_to_bot', {}, toolMap.get('send_to_bot')), true);
  assert.equal(testRun.isOutbound('SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_LIST_MESSAGES' }), false);
  assert.equal(testRun.isOutbound('SWARM_APPS_EXECUTE', { tool_slug: 'GMAIL_SEND_EMAIL' }), true);
  assert.equal(testRun.isOutbound('SWARM_APPS_EXECUTE', {}), true);
  assert.equal(testRun.isOutbound('mcp_server_list_things', {}), true);
  assert.equal(testRun.isOutbound('SWARM_APPS_SEARCH', {}), false);
});

test('test runs and Run now have their own fire keys; overlap copy helpers produce the exact strings', () => {
  assert.match(overlap.personFireKey('test'), /^test:/);
  assert.match(overlap.personFireKey('manual'), /^manual_/);
  assert.equal(overlap.skippedNote(ny('10:00:00'), ny('09:00:00'), NY), B31);
  assert.equal(overlap.supersededNote(ny('10:00:00'), NY), B32);
  assert.equal(overlap.policyOf('nonsense'), 'supersede_waiting');
});
