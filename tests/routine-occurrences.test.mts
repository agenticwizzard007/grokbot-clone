// S5 durable routine occurrences (server/src/routines.ts scanRoutineOccurrences): isolated database,
// fake clock (every scan gets an explicit time), fake enqueue. No model, VM or real timers fire.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Cron } from 'croner';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-routine-occurrences-'));
const dbPath = path.join(root, 'test.db');
const baseEnv = {
  DB_PATH: dbPath, FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'test-only-secret', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
  // Guardrails read the real clock; the fake clock jumps days, so they are off here (routine-limits tests cover them).
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
};
Object.assign(process.env, baseEnv);
delete process.env.SWARM_FLAG_ROUTINE_OCCURRENCES;
const cwd = new URL('..', import.meta.url).pathname;

const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const routines = await import('../server/src/routines.js');
const { tickProactive } = await import('../server/src/proactive.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { listRoutineRuns } = await import('../server/src/deliverables/runs.js');

const enqueued: { botId: string; t: any }[] = [];
let jobN = 0;
function enqueue(botId: string, t: any) {
  const id = `job_occ_${++jobN}`;
  const user = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any).user_id;
  db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'queued',?)").run(id, user, botId, JSON.stringify(t), Date.now());
  enqueued.push({ botId, t });
  return id;
}
routines.initRoutines(enqueue);

// Monday 2 March 2026, New York (EST, UTC-5).
const TZ = 'America/New_York';
const at = (day: 'Mon' | 'Tue' | 'Wed', hm: string) => Date.parse(`2026-03-0${{ Mon: 2, Tue: 3, Wed: 4 }[day]}T${hm}-05:00`);

let n = 0;
function account(mode: 'off' | 'log' | 'on') {
  const user = `u_occ_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.com`, user, Date.now());
  const bot = createBot(user, { name: `Bot ${n}`, isPrimary: true });
  if (mode !== 'off') setOverride(user, 'routine_occurrences', mode);
  return { user, bot: bot.id };
}
function routine(botId: string, schedule = '0 9 * * *', extra: { catchUp?: number; tz?: string } = {}) {
  const id = `rt_occ_${++n}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, botId, `Routine ${n}`, 'do it', schedule, extra.tz ?? TZ, Date.now());
  if (extra.catchUp !== undefined) db.prepare('UPDATE routines SET catch_up_minutes=? WHERE id=?').run(extra.catchUp, id);
  return id;
}
const runs = (id: string) => db.prepare("SELECT * FROM routine_executions WHERE routine_id=? AND kind='schedule' ORDER BY created_at,id").all(id) as any[];
const missedRows = (id: string) => db.prepare("SELECT * FROM routine_executions WHERE routine_id=? AND kind='missed' ORDER BY created_at,id").all(id) as any[];
const occurrences = (id: string) => db.prepare('SELECT * FROM routine_occurrences WHERE routine_id=? ORDER BY scheduled_at').all(id) as any[];
const row = (id: string) => db.prepare('SELECT * FROM routines WHERE id=?').get(id) as any;
const finishRuns = () => db.prepare("UPDATE routine_executions SET status='completed',finished_at=? WHERE status IN ('queued','running','waiting')").run(Date.now());
const scan = routines.scanRoutineOccurrences;

test('B1.1: offline 8:55 to 9:12, the start tick admits one catch-up run with the exact history copy', () => {
  const a = account('on'), id = routine(a.bot);
  tickProactive(at('Mon', '08:55:00'));
  assert.equal(row(id).discovered_through, at('Mon', '08:55:00'), 'first sight starts discovery now');
  assert.equal(runs(id).length, 0);
  tickProactive(at('Mon', '09:12:00')); // the immediate tick on start
  const r = runs(id);
  assert.equal(r.length, 1);
  assert.equal(r[0].fire_key, 'schedule:2026-03-02T14:00:00.000Z');
  assert.equal(r[0].occurrence_key, '2026-03-02T14:00:00.000Z');
  assert.equal(r[0].definition_rev, 1);
  assert.equal(r[0].report_state, 'catch_up');
  assert.equal(r[0].history_note, 'Ran at 9:12 AM to catch up on the 9:00 AM run.');
  assert.equal(missedRows(id).length, 0);
  const o = occurrences(id);
  assert.equal(o.length, 1);
  assert.equal(o[0].status, 'admitted');
  assert.equal(o[0].run_id, r[0].id);
  // Shown where run history is shown today.
  const listed = listRoutineRuns(a.user, a.bot, id);
  assert.equal(listed[0].note, 'Ran at 9:12 AM to catch up on the 9:00 AM run.');
  tickProactive(at('Mon', '09:13:00'));
  assert.equal(runs(id).length, 1, 'later ticks never admit it again');
  finishRuns();
});

test('an on-time slot has no catch-up copy and the run response shape is unchanged', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:59:30'));
  scan(at('Mon', '09:00:20'));
  const r = runs(id);
  assert.equal(r.length, 1);
  assert.equal(r[0].history_note, null);
  assert.equal(r[0].report_state, null);
  assert.equal('note' in listRoutineRuns(a.user, a.bot, id)[0], false);
  finishRuns();
});

test('B1.2: offline Monday 8:00 to Wednesday 9:30 runs once for Wednesday and coalesces the two older misses', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:00:00'));
  scan(at('Wed', '09:30:00'));
  const r = runs(id);
  assert.equal(r.length, 1);
  assert.equal(r[0].occurrence_key, '2026-03-04T14:00:00.000Z');
  assert.equal(r[0].history_note, 'Ran at 9:30 AM to catch up on the 9:00 AM run.');
  const m = missedRows(id);
  assert.equal(m.length, 1);
  assert.equal(m[0].history_note, 'Missed 2 runs while Swarm was offline (Mon 9:00 AM to Tue 9:00 AM). Ran once to catch up.');
  assert.equal(m[0].status, 'cancelled');
  assert.equal(m[0].job_id, null);
  const missed = occurrences(id).filter(o => o.status === 'missed');
  assert.equal(missed.length, 1);
  assert.equal(missed[0].coalesced, 2);
  assert.equal(missed[0].first_key, '2026-03-02T14:00:00.000Z');
  assert.equal(missed[0].occurrence_key, '2026-03-03T14:00:00.000Z');
  assert.equal(enqueued.filter(e => e.t.routineId === id).length, 1);
  finishRuns();
});

test('B1.2: exactly one older miss', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Tue', '08:00:00'));
  scan(at('Wed', '09:30:00'));
  assert.equal(runs(id).length, 1);
  assert.deepEqual(missedRows(id).map(m => m.history_note), ['Missed the 9:00 AM run while Swarm was offline.']);
  finishRuns();
});

test('B1.3: the newest missed time is beyond the 12 hour window, nothing runs', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:55:00'));
  scan(at('Mon', '21:30:00'));
  assert.equal(runs(id).length, 0);
  assert.deepEqual(missedRows(id).map(m => m.history_note), ['Missed the 9:00 AM run while Swarm was offline. It was more than 12 hours late, so it was not run.']);
  assert.equal(enqueued.filter(e => e.t.routineId === id).length, 0);
});

test('B1.4: a one-time reminder runs once at 5:14 PM; at 5:16 PM it is missed and retired', () => {
  const a = account('on'), b = account('on');
  const early = routine(a.bot, '2026-03-02T17:00:00'), late = routine(b.bot, '2026-03-02T17:00:00');
  scan(at('Mon', '16:50:00'));
  scan(at('Mon', '17:14:00'));
  assert.equal(runs(early).length, 1);
  assert.equal(runs(early)[0].history_note, 'Ran at 5:14 PM to catch up on the 5:00 PM reminder.');
  assert.equal(row(early).enabled, 1);
  finishRuns();
  // The second account was offline from 4:50 PM to 5:16 PM.
  db.prepare('DELETE FROM routine_occurrences WHERE routine_id=?').run(late);
  db.prepare('DELETE FROM routine_executions WHERE routine_id=?').run(late);
  db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(at('Mon', '16:50:00'), late);
  scan(at('Mon', '17:16:00'));
  assert.equal(runs(late).length, 0);
  assert.deepEqual(missedRows(late).map(m => m.history_note), ['Missed the 5:00 PM reminder while Swarm was offline. It was more than 15 minutes late, so it was not run.']);
  assert.equal(row(late).enabled, 0, 'retired');
  scan(at('Mon', '17:30:00'));
  assert.equal(runs(early).length, 1, 'a one-time schedule never runs twice');
});

test('B1.5: catch-up window 0 records every missed slot and runs none; an on-time slot still runs', () => {
  const a = account('on'), id = routine(a.bot, '0 9 * * *', { catchUp: 0 });
  scan(at('Mon', '08:00:00'));
  scan(at('Wed', '09:30:00'));
  assert.equal(runs(id).length, 0);
  const missed = occurrences(id).filter(o => o.status === 'missed');
  assert.equal(missed.length, 1);
  assert.equal(missed[0].coalesced, 3, 'Mon, Tue and Wed are all recorded');
  assert.equal(missed[0].reason, 'catch_up_off');
  assert.deepEqual(missedRows(id).map(m => m.history_note), ['Missed 3 runs while Swarm was offline (Mon 9:00 AM to Wed 9:00 AM). Catch-up is off for this routine, so none were run.']);
  const ontime = routine(a.bot, '0 10 * * *', { catchUp: 0 });
  scan(at('Wed', '09:59:30'));
  scan(at('Wed', '10:00:40'));
  assert.equal(runs(ontime).length, 1);
  finishRuns();
});

test('two concurrent scanner processes admit the occurrence once', async () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:55:00'));
  const startAt = Date.now() + 2500;
  const child = () => new Promise<string>((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      const { db } = await import('./server/src/db.ts');
      const routines = await import('./server/src/routines.ts');
      routines.initRoutines((botId, t) => {
        const id = 'job_child_' + process.pid;
        const user = db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId).user_id;
        db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,?,'queued',?)").run(id, user, botId, JSON.stringify(t), Date.now());
        console.log('ENQUEUED');
        return id;
      });
      while (Date.now() < ${startAt}) await new Promise(r => setTimeout(r, 5));
      routines.scanRoutineOccurrences(${at('Mon', '09:01:00')});
      console.log('SCANNED');
      process.exit(0);
    `], { cwd, env: { ...process.env, ...baseEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', c => { out += c; }); p.stderr.on('data', c => { out += c; });
    p.on('exit', code => code === 0 ? resolve(out) : reject(new Error(out)));
  });
  const outs = await Promise.all([child(), child()]);
  assert.ok(outs.every(o => o.includes('SCANNED')), outs.join('\n'));
  assert.equal(outs.join('').split('ENQUEUED').length - 1, 1, 'one enqueue across both processes');
  assert.equal(runs(id).length, 1);
  assert.equal(occurrences(id).filter(o => o.status === 'admitted').length, 1);
  finishRuns();
});

test('a throw inside the transaction rolls back discovery; the next tick admits once', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:55:00'));
  let thrown = 0;
  routines.occurrenceTestHooks.beforeAdmit = (rid) => { if (rid === id && !thrown++) throw new Error('injected'); };
  try {
    scan(at('Mon', '09:00:30'));
    assert.equal(thrown, 1);
    assert.equal(runs(id).length, 0);
    assert.equal(occurrences(id).length, 0, 'discovery rolled back with the failed admission');
    assert.equal(row(id).discovered_through, at('Mon', '08:55:00'));
    scan(at('Mon', '09:01:30'));
    scan(at('Mon', '09:02:30'));
  } finally { routines.occurrenceTestHooks.beforeAdmit = undefined; }
  assert.equal(runs(id).length, 1);
  assert.equal(enqueued.filter(e => e.t.routineId === id).length, 1);
  finishRuns();
});

test('herd control: 30 due routines in one account take 3 ticks, each admitted once', () => {
  const a = account('on');
  const ids = Array.from({ length: 30 }, () => routine(a.bot));
  scan(at('Tue', '08:59:00'));
  const admitted = () => ids.filter(id => runs(id).length === 1).length;
  scan(at('Tue', '09:00:10'));
  assert.equal(admitted(), 10);
  assert.equal(ids.reduce((s, id) => s + occurrences(id).filter(o => o.status === 'pending').length, 0), 20, 'the rest stay pending');
  scan(at('Tue', '09:01:10'));
  assert.equal(admitted(), 20);
  scan(at('Tue', '09:02:10'));
  assert.equal(admitted(), 30);
  scan(at('Tue', '09:03:10'));
  assert.ok(ids.every(id => runs(id).length === 1));
  assert.ok(ids.every(id => runs(id)[0].history_note === null), 'herd delay is not a catch-up');
  finishRuns();
});

test('an edit bumps the revision and restarts discovery; a running run keeps its revision', async () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:55:00'));
  scan(at('Mon', '09:00:30'));
  const run = runs(id)[0];
  assert.equal(run.status, 'queued');
  const out = await toolMap.get('update_routine')!.impl({ routine_id: id, prompt: 'do it differently' }, { userId: a.user, botId: a.bot } as any);
  assert.match(String(out.output), /Updated the routine/);
  assert.equal(row(id).revision, 2);
  assert.ok(row(id).discovered_through >= Date.now() - 60_000, 'discovery restarts at the edit');
  assert.equal(runs(id)[0].definition_rev, 1, 'the run keeps the old revision');
  // A name-only edit is not a definition change.
  await toolMap.get('update_routine')!.impl({ routine_id: id, name: 'Renamed' }, { userId: a.user, botId: a.bot } as any);
  assert.equal(row(id).revision, 2);
  finishRuns();

  // Changing the schedule never invents misses for the old one.
  const b = account('on'), other = routine(b.bot);
  scan(at('Mon', '08:00:00'));
  db.prepare("UPDATE routines SET schedule='0 10 * * *' WHERE id=?").run(other);
  assert.equal(row(other).revision, 2);
  assert.equal(row(other).discovered_through, null);
  scan(at('Wed', '09:30:00'));
  assert.equal(occurrences(other).length, 0);
  assert.equal(missedRows(other).length, 0);
  scan(at('Wed', '10:00:30'));
  assert.equal(runs(other).length, 1);
  assert.equal(runs(other)[0].definition_rev, 2);
  finishRuns();
});

test('turning the flag off after on forgets discovery, so turning it on again never back-fills', () => {
  const a = account('on'), id = routine(a.bot);
  scan(at('Mon', '08:00:00'));
  setOverride(a.user, 'routine_occurrences', 'off');
  scan(at('Mon', '08:01:00'));
  assert.equal(row(id).discovered_through, null);
  setOverride(a.user, 'routine_occurrences', 'on');
  scan(at('Wed', '09:30:00'));
  assert.equal(row(id).discovered_through, at('Wed', '09:30:00'));
  assert.equal(occurrences(id).length, 0);
  assert.equal(runs(id).length, 0);
});

test('on mode arms no croner timer; off and log arm exactly as main', async () => {
  const on = account('on'), log = account('log'), off = account('off');
  const ids = { on: routine(on.bot), log: routine(log.bot), off: routine(off.bot) };
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES ('rt_occ_event',?,'Ev','x','event:GMAIL_NEW_GMAIL_MESSAGE','UTC',0,?)").run(off.bot, Date.now());
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES ('rt_occ_bad',?,'Bad','x','not a cron','UTC',1,?)").run(off.bot, Date.now());
  routines.initRoutines(enqueue);
  const armed = new Set(routines.armedRoutineIds());
  assert.equal(armed.has(ids.on), false);
  assert.equal(armed.has(ids.log), true);
  assert.equal(armed.has(ids.off), true);
  assert.equal(armed.has('rt_occ_bad'), false);
  assert.equal(armed.has('rt_occ_event'), false);
  // Main arms one timer per enabled clock routine with a valid schedule.
  const expected = (db.prepare("SELECT r.id,r.schedule,b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.enabled=1 AND r.schedule NOT LIKE 'event:%'").all() as any[])
    .filter(r => { try { new Cron(r.schedule, { paused: true }); return true; } catch { return false; } })
    .filter(r => (db.prepare("SELECT mode FROM feature_overrides WHERE user_id=? AND flag='routine_occurrences'").get(r.user_id) as any)?.mode !== 'on')
    .map(r => r.id).sort();
  assert.deepEqual([...armed].sort(), expected);
  // Off writes nothing to the new table and leaves discovery unset.
  scan(at('Tue', '09:00:30'));
  assert.equal(occurrences(ids.off).length, 0);
  assert.equal(row(ids.off).discovered_through, null);
  // The flag flips without a restart: on stops the timer, off arms it again.
  setOverride(log.user, 'routine_occurrences', 'on'); scan(at('Tue', '09:01:30'));
  assert.equal(routines.armedRoutineIds().includes(ids.log), false);
  setOverride(log.user, 'routine_occurrences', 'off'); scan(at('Tue', '09:02:30'));
  assert.equal(routines.armedRoutineIds().includes(ids.log), true);
  for (const id of routines.armedRoutineIds()) routines.unscheduleRoutine(id);
  db.prepare("DELETE FROM routines WHERE id IN ('rt_occ_event','rt_occ_bad')").run();
});

test('log mode admits nothing and the diff script shows parity on a fixture', () => {
  const a = account('log'), id = routine(a.bot, '0 9 * * *', { tz: 'UTC' });
  routines.scheduleRoutine({ id, botId: a.bot, name: 'x', prompt: 'do it', schedule: '0 9 * * *', timezone: 'UTC' });
  assert.ok(routines.armedRoutineIds().includes(id), 'croner still fires in log mode');
  routines.unscheduleRoutine(id); // the fixture stands in for real fires
  db.prepare('UPDATE routines SET discovered_through=? WHERE id=?').run(Date.parse('2026-03-02T08:59:00Z'), id);
  const before = enqueued.length;
  for (const day of ['02', '03', '04']) {
    const slot = Date.parse(`2026-03-${day}T09:00:00Z`);
    // Croner's fire: a routine_executions row with fire_key schedule:<ms>, made at the slot.
    db.prepare("INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,finished_at) VALUES(?,?,?,?,?,?,'schedule','completed',?,?)")
      .run(`run_fixture_${day}`, a.user, a.bot, id, 'x', `schedule:${slot + 3}`, slot + 3, slot + 1000);
    scan(slot + 25_000);
    scan(slot + 85_000);
  }
  assert.equal(enqueued.length, before, 'log mode never enqueues');
  assert.equal(runs(id).every(r => r.occurrence_key === null), true, 'no run was made by the scan');
  const o = occurrences(id);
  assert.equal(o.length, 3);
  assert.ok(o.every(x => x.status === 'admitted' && x.reason === 'log' && x.run_id === null));
  assert.equal(missedRows(id).length, 0, 'no history copy outside on mode');
  const diff = (...extra: string[]) => spawnSync(process.execPath, ['scripts/occurrence-diff.mjs', '--db', dbPath, '--since', '2026-03-01', '--until', '2026-03-05', '--user', a.user, ...extra], { cwd, encoding: 'utf8' });
  const ok = diff();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /No differences/);
  const json = JSON.parse(diff('--json').stdout);
  assert.deepEqual(json.differences, []);
  // A fire croner made without a would-admit row, and a would-admit row croner never fired, are both reported.
  db.prepare("INSERT INTO routine_executions(id,user_id,bot_id,routine_id,routine_name,fire_key,kind,status,created_at,finished_at) VALUES('run_fixture_extra',?,?,?,'x','schedule:1','schedule','completed',?,?)")
    .run(a.user, a.bot, id, Date.parse('2026-03-04T12:00:00Z'), Date.parse('2026-03-04T12:00:01Z'));
  db.prepare("DELETE FROM routine_executions WHERE id='run_fixture_03'").run();
  const bad = diff('--json');
  assert.equal(bad.status, 1);
  const d = JSON.parse(bad.stdout).differences;
  assert.equal(d.length, 1);
  assert.deepEqual(d[0].extra, ['2026-03-04T12:00:00.000Z']);
  assert.deepEqual(d[0].missing, ['2026-03-03T09:00:00.000Z']);
});
