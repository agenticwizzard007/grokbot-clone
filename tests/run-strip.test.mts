// S7 run outcome strip and truthful run rows (server/src/routines/strip.ts, flag routine_strip).
// Pure builder: one test per outcome (MPR-13.1). Integration: an isolated database, a delivery stub
// that fails (MPR-12.1, B2.3), skipped occurrences merged into run rows, the running row's last step
// (MPR-13.2), and flag off equal to main. No model, VM, network or real timers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-run-strip-'));
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'run-strip-test-only', COMPUTER_PROVIDER: 'local',
  COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0',
  ROUTINE_MIN_INTERVAL_MIN: '0', ROUTINE_MAX_RUNS_PER_DAY: '0', ROUTINE_PAUSE_IF_USER_IDLE_DAYS: '0',
});
delete process.env.SWARM_FLAG_ROUTINE_STRIP;

const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { createBot } = await import('../server/src/bots.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const { acceptJob, beginJob } = await import('../server/src/agent/jobs.js');
const d = await import('../server/src/deliverables/index.js');
const { initRoutines, runRoutine, unscheduleRoutine } = await import('../server/src/routines.js');
const { listRoutines } = await import('../server/src/store.js');
const strip = await import('../server/src/routines/strip.js');
const { Hono } = await import('hono');
const { api } = await import('../server/src/routes.js');
import type { DeliveryTransport } from '../server/src/deliverables/delivery.js';
import type { StripRun } from '../server/src/routines/strip.js';

const app = new Hono().route('/api', api);
const created: string[] = [];
after(() => { for (const id of created) unscheduleRoutine(id); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
initRoutines((botId, trigger) => acceptJob(botId, trigger).id);

const H = 3600_000, DAY = 24 * H;
// Monday 2 March 2026 12:00 in New York (EST, UTC-5).
const T = Date.parse('2026-03-02T12:00:00-05:00');
const TZ = 'America/New_York';
const run = (p: Partial<StripRun> & { id: string }): StripRun => ({ kind: 'schedule', status: 'completed', error: null, reportState: null,
  createdAt: T - H, startedAt: T - H, finishedAt: T - H + 60_000, delivery: 'none', ...p });
const one = (r: StripRun) => strip.buildStrip({ runs: [r], time: T, tz: TZ });

// ---------- pure builder, one per outcome (B2.1) ----------

test('ran: a completed run with no report to deliver, or a delivered one, is "Ran" and counts', () => {
  for (const delivery of ['none', 'delivered'] as const) {
    const s = one(run({ id: `r_${delivery}`, delivery }));
    assert.deepEqual(s.strip.map(o => [o.kind, o.label]), [['ran', 'Ran']]);
    assert.deepEqual(s.week, { ok: 1, total: 1 });
  }
});

test('quiet: report_state quiet is "Quiet: nothing new" and counts as ran', () => {
  const s = one(run({ id: 'q', reportState: strip.QUIET_REPORT_STATE }));
  assert.deepEqual(s.strip.map(o => o.label), ['Quiet: nothing new']);
  assert.deepEqual(s.week, { ok: 1, total: 1 });
  // S9 marks a quiet run's held phone delivery failed (holdQuietDelivery); the run is still quiet, not undelivered.
  const held = one(run({ id: 'q_held', reportState: strip.QUIET_REPORT_STATE, delivery: 'failed' }));
  assert.deepEqual(held.strip.map(o => o.label), ['Quiet: nothing new']);
  assert.deepEqual(held.week, { ok: 1, total: 1 });
});

test('failed: the short reason from the run error; unknown runs say why', () => {
  assert.equal(one(run({ id: 'f1', status: 'failed', error: 'Provider returned 503. Try again later.' })).strip[0].label, 'Failed: provider returned 503');
  assert.equal(one(run({ id: 'f2', status: 'unknown', error: 'Execution owner was lost; work was not replayed.' })).strip[0].label, 'Failed: Swarm restarted during the run');
  assert.equal(one(run({ id: 'f3', status: 'unknown' })).strip[0].label, 'Failed: it stopped before finishing');
  assert.equal(one(run({ id: 'f4', status: 'failed' })).strip[0].label, 'Failed: the run hit an error');
  assert.equal(one(run({ id: 'f5', status: 'failed', error: 'API key missing' })).strip[0].label, 'Failed: API key missing');
  const long = one(run({ id: 'f6', status: 'failed', error: 'x '.repeat(80) })).strip[0].label;
  assert.ok(long.length <= 'Failed: '.length + 60, long);
  assert.deepEqual(one(run({ id: 'f7', status: 'failed', error: 'boom' })).week, { ok: 0, total: 1 });
  assert.equal(one(run({ id: 'f8', status: 'failed', error: 'Gmail \u2014 rate limited' })).strip[0].label, 'Failed: gmail, rate limited');
});

test('B2.3: a report that failed to deliver is "Failed: couldn\'t deliver the report" and never counts toward ran', () => {
  const s = one(run({ id: 'undelivered', delivery: 'failed' }));
  assert.deepEqual(s.strip.map(o => [o.kind, o.label]), [['failed', "Failed: couldn't deliver the report"]]);
  assert.deepEqual(s.week, { ok: 0, total: 1 });
});

test('missed: "Missed: Swarm was offline"; a coalesced row counts every slot it stands for', () => {
  const s = one(run({ id: 'm', kind: 'missed', status: 'cancelled', reportState: 'missed', coalesced: 3 }));
  assert.deepEqual(s.strip.map(o => [o.kind, o.label]), [['missed', 'Missed: Swarm was offline']]);
  assert.deepEqual(s.week, { ok: 0, total: 3 });
  const occ = strip.buildStrip({ runs: [], occurrences: [{ key: 'k', status: 'missed', reason: 'offline', at: T - H }], time: T, tz: TZ });
  assert.equal(occ.strip[0].label, 'Missed: Swarm was offline');
});

test('skipped: "Skipped: <reason>" from the occurrence; bookkeeping reasons are hidden', () => {
  const s = strip.buildStrip({ runs: [], time: T, tz: TZ, occurrences: [
    { key: 'a', status: 'skipped', reason: 'its previous run is still going', at: T - 3 * H },
    { key: 'b', status: 'skipped', reason: 'paused', at: T - 2 * H },
    { key: 'c', status: 'skipped', reason: 'flag off', at: T - H },
    { key: 'd', status: 'skipped', reason: 'log', at: T - H },
  ] });
  assert.deepEqual(s.strip.map(o => o.label), ['Skipped: its previous run is still going', 'Skipped: the routine was paused']);
  assert.deepEqual(s.week, { ok: 0, total: 2 });
  assert.equal(one(run({ id: 'stopped', status: 'cancelled' })).strip[0].label, 'Skipped: it was stopped');
});

test('checked: "Checked <time>" in the routine zone, sets checkedAt, and is not a run', () => {
  const s = strip.buildStrip({ runs: [], checks: [Date.parse('2026-03-02T09:30:00-05:00')], time: T, tz: TZ });
  assert.deepEqual(s.strip.map(o => [o.kind, o.label]), [['checked', 'Checked 9:30 AM']]);
  assert.equal(s.checkedAt, Date.parse('2026-03-02T09:30:00-05:00'));
  assert.deepEqual(s.week, { ok: 0, total: 0 });
});

test('in progress has no dot: queued, running, waiting, or a delivery still sending', () => {
  for (const status of ['queued', 'running', 'waiting']) assert.equal(strip.runOutcome(run({ id: status, status })), null);
  assert.equal(strip.runOutcome(run({ id: 'sending', delivery: 'pending' })), null);
});

test('strip: at most 7, oldest first; week is the last 7 days', () => {
  const runs = Array.from({ length: 10 }, (_, i) => run({ id: `w${i}`, createdAt: T - (10 - i) * DAY + H, status: i === 9 ? 'failed' : 'completed', error: 'boom' }));
  const s = strip.buildStrip({ runs: [...runs].reverse(), time: T, tz: TZ });
  assert.equal(s.strip.length, 7);
  assert.deepEqual(s.strip.map(o => o.runId), ['w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9']);
  assert.equal(s.strip.at(-1)!.label, 'Failed: boom');
  // w3 is 7 days minus an hour old: inside the week. w0 to w2 are older.
  assert.deepEqual(s.week, { ok: 6, total: 7 });
  assert.ok(s.strip.every(o => !/[\u2013\u2014]/.test(o.label)));
});

test('nextLabel: "Next: Today 6:00 PM", Tomorrow, a weekday, then a date, in the routine zone', () => {
  assert.equal(strip.nextLabel(Date.parse('2026-03-02T18:00:00-05:00'), TZ, T), 'Next: Today 6:00 PM');
  assert.equal(strip.nextLabel(Date.parse('2026-03-03T09:00:00-05:00'), TZ, T), 'Next: Tomorrow 9:00 AM');
  assert.equal(strip.nextLabel(Date.parse('2026-03-05T09:00:00-05:00'), TZ, T), 'Next: Thu 9:00 AM');
  assert.equal(strip.nextLabel(Date.parse('2026-03-14T09:00:00-04:00'), TZ, T), 'Next: Mar 14 9:00 AM');
  assert.equal(strip.nextLabel(null, TZ, T), null);
  // 23:30 New York is already tomorrow in UTC; the day follows the routine zone.
  assert.equal(strip.nextLabel(Date.parse('2026-03-02T23:30:00-05:00'), TZ, T), 'Next: Today 11:30 PM');
});

// ---------- integration ----------

let n = 0;
function account(mode: 'off' | 'log' | 'on') {
  const user = `u_strip_${++n}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.com`, user, Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (session_hash(?),?,?,?)').run(`${user}-s`, user, Date.now(), Date.now() + 600_000);
  const bot = createBot(user, { name: `Strip ${n}`, isPrimary: true });
  if (mode !== 'off') setOverride(user, 'routine_strip', mode);
  const id = `rt_strip_${n}`;
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,'Make report','0 18 * * *',?,1,?)").run(id, bot.id, `Report ${n}`, TZ, Date.now());
  created.push(id);
  return { user, bot: bot.id, routine: id, get: (p: string) => app.request(`/api${p}`, { headers: { cookie: `swarm_session=${user}-s` } }) };
}

/** One finished routine run whose report artifact is delivered through the given transport. */
async function runWithReport(a: ReturnType<typeof account>, adapter: DeliveryTransport | null) {
  const r = runRoutine(a.routine, 'manual');
  assert.equal(r.ok, true, JSON.stringify(r));
  beginJob(r.jobId!);
  d.onJobStarted({ jobId: r.jobId!, botId: a.bot });
  if (adapter) {
    const artifact = d.recordArtifact({ userId: a.user, botId: a.bot, jobId: r.jobId!, filename: `report-${r.runId}.md`, content: 'Findings' });
    assert.equal(artifact.runId, r.runId);
    const delivery = await d.requestDelivery({ userId: a.user, artifactId: artifact.id, channel: 'imessage' }, adapter);
    await d.sendDelivery(a.user, delivery.id, adapter);
  }
  db.prepare("UPDATE agent_jobs SET state='completed' WHERE id=?").run(r.jobId!);
  d.onJobFinished({ jobId: r.jobId!, botId: a.bot, status: 'completed' });
  return r.runId!;
}
const transport = (send: DeliveryTransport['send']): DeliveryTransport => ({ prepare: async (_u, channel) => ({ channel, transport: 'test', phone: '15550001000', chatRef: 'c' }), send });
const failing = transport(async () => { throw new d.DeliveryNotSentError('channel offline'); });
const working = transport(async () => 'external-receipt-1');
const routinesOf = async (a: ReturnType<typeof account>) => (await (await a.get(`/bots/${a.bot}/routines`)).json()).routines as any[];

test('MPR-12.1 integration: delivery stub fails -> the strip shows the failed dot and ran this week stays 0', async () => {
  const a = account('on');
  const runId = await runWithReport(a, failing);
  const [r] = await routinesOf(a);
  assert.deepEqual(r.strip.map((o: any) => [o.kind, o.label, o.runId]), [['failed', "Failed: couldn't deliver the report", runId]]);
  assert.deepEqual(r.week, { ok: 0, total: 1 });
  assert.match(r.nextLabel, /^Next: (Today|Tomorrow) 6:00 PM$/);
  assert.equal(r.nextAt, r.nextRunAt);
  assert.equal(r.checkedAt, null);
  // The run row says the same.
  const runs = (await (await a.get(`/routines/${a.routine}/runs`)).json()).runs as any[];
  assert.equal(runs.find(x => x.id === runId).outcome.label, "Failed: couldn't deliver the report");
  // A run whose report is delivered with a receipt is Ran and counts.
  const ok = await runWithReport(a, working);
  const [after] = await routinesOf(a);
  assert.deepEqual(after.strip.map((o: any) => [o.label, o.runId]), [["Failed: couldn't deliver the report", runId], ['Ran', ok]]);
  assert.deepEqual(after.week, { ok: 1, total: 2 });
  // The receipt hook recorded which way each delivery counts.
  const obs = db.prepare("SELECT decision FROM gate_observations WHERE user_id=? AND flag='routine_strip' AND kind='report_delivery' ORDER BY created_at,rowid").all(a.user) as any[];
  assert.deepEqual(obs.map(o => o.decision), ['failed_delivery', 'counts_ran']);
});

test('an uncertain send (provider called, no acknowledgement) is also a failed dot', async () => {
  const a = account('on');
  await runWithReport(a, transport(async () => { throw new Error('socket closed'); }));
  const [r] = await routinesOf(a);
  assert.equal(r.strip[0].label, "Failed: couldn't deliver the report");
  assert.deepEqual(r.week, { ok: 0, total: 1 });
});

test('skipped occurrences merge into the run rows and the strip; synthetic rows have no job', async () => {
  const a = account('on');
  await runWithReport(a, null);
  await new Promise(resolve => setTimeout(resolve, 5));
  const at = Date.now();
  db.prepare("INSERT INTO routine_occurrences(user_id,routine_id,occurrence_key,scheduled_at,definition_rev,status,reason,created_at,decided_at) VALUES(?,?,?,?,1,'skipped',?,?,?)")
    .run(a.user, a.routine, new Date(at).toISOString(), at, 'its previous run is still going', at, at);
  db.prepare("INSERT INTO routine_occurrences(user_id,routine_id,occurrence_key,scheduled_at,definition_rev,status,reason,created_at,decided_at) VALUES(?,?,?,?,1,'skipped','flag off',?,?)")
    .run(a.user, a.routine, 'hidden', at, at, at);
  const runs = (await (await a.get(`/routines/${a.routine}/runs`)).json()).runs as any[];
  assert.equal(runs.length, 2);
  assert.deepEqual([runs[0].kind, runs[0].outcome.label, runs[0].occurrence, runs[0].jobId], ['skipped', 'Skipped: its previous run is still going', true, null]);
  assert.equal(runs[1].outcome.label, 'Ran');
  const viaBot = d.listRoutineRuns(a.user, a.bot);
  assert.deepEqual(viaBot.map(r => r.outcome?.label), ['Skipped: its previous run is still going', 'Ran']);
  const [r] = await routinesOf(a);
  assert.deepEqual(r.strip.map((o: any) => o.label), ['Ran', 'Skipped: its previous run is still going']);
  assert.deepEqual(r.week, { ok: 1, total: 2 });
});

test('MPR-13.2: a running row carries its age and the last step from the activity log; none without a step', () => {
  const a = account('on');
  const r = runRoutine(a.routine, 'manual');
  beginJob(r.jobId!);
  d.onJobStarted({ jobId: r.jobId!, botId: a.bot });
  let [row] = d.listRoutineRuns(a.user, a.bot, a.routine);
  assert.equal(row.status, 'running');
  assert.deepEqual(row.progress, { startedAt: row.startedAt, step: null });
  assert.equal(row.outcome, undefined);
  const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get(a.bot) as any).generation;
  const stepAt = row.startedAt! + 6000;
  const event = { key: `${a.bot}:${gen}:1`, botId: a.bot, generation: gen, seq: 1, callId: 'c1', runId: r.jobId, audience: 'user', tool: 'web_search',
    app: 'Web', appSlug: null, source: 'web', action: 'Search', args: '', argsDetail: null, stepText: 'Searching the web: competitor prices', status: 'done',
    startedAt: stepAt - 5000, completedAt: stepAt, durationMs: 5000, summary: null, result: null, resultTruncated: false, createdAt: stepAt - 5000, updatedAt: stepAt };
  // A step from before this run started (an earlier turn of the same bot) is not this run's.
  db.prepare('INSERT INTO activity_events(user_id,bot_id,generation,seq,data,created_at) VALUES(?,?,?,?,?,?)').run(a.user, a.bot, gen, 1, JSON.stringify({ ...event, id: 1 }), stepAt - 5000);
  [row] = d.listRoutineRuns(a.user, a.bot, a.routine);
  assert.deepEqual(row.progress, { startedAt: row.startedAt, step: { label: 'Searching the web: competitor prices', at: stepAt } });
  // Another bot's or another run's steps never show.
  db.prepare("UPDATE activity_events SET data=json_set(data,'$.runId','job_other') WHERE bot_id=?").run(a.bot);
  [row] = d.listRoutineRuns(a.user, a.bot, a.routine);
  assert.equal(row.progress!.step, null);
});

test('flag off: routine and run responses equal main, the new route is not found, no observation is written', async () => {
  const a = account('off');
  await runWithReport(a, failing);
  const body = await (await a.get(`/bots/${a.bot}/routines`)).json();
  assert.deepEqual(body, JSON.parse(JSON.stringify({ routines: listRoutines(a.bot) })));
  assert.equal('strip' in body.routines[0], false);
  const runs = d.listRoutineRuns(a.user, a.bot, a.routine);
  assert.ok(runs.every(r => !('outcome' in r) && !('progress' in r) && !('occurrence' in r)));
  assert.equal((await a.get(`/routines/${a.routine}/runs`)).status, 404);
  assert.equal((db.prepare("SELECT count(*) n FROM gate_observations WHERE user_id=? AND flag='routine_strip'").get(a.user) as any).n, 0);
});

test('flag log: responses equal main, the delivery outcome is only observed', async () => {
  const a = account('log');
  await runWithReport(a, failing);
  const body = await (await a.get(`/bots/${a.bot}/routines`)).json();
  assert.equal('strip' in body.routines[0], false);
  assert.equal((await a.get(`/routines/${a.routine}/runs`)).status, 404);
  const obs = db.prepare("SELECT mode,decision FROM gate_observations WHERE user_id=? AND flag='routine_strip'").all(a.user) as any[];
  assert.deepEqual(obs.map(o => [o.mode, o.decision]), [['log', 'failed_delivery']]);
});

test('another account cannot read a routine\'s runs', async () => {
  const a = account('on'), b = account('on');
  assert.equal((await b.get(`/routines/${a.routine}/runs`)).status, 404);
});
