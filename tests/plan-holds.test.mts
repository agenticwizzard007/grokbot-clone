// Plan limit holds (server/src/providers/plan-holds.ts, PRD MPR-03.3, MPR-03.11, MPR-03.12): isolated database, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-plan-holds-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'plan-holds-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const { setOverride } = await import('../server/src/lib/flags.js');
const holds = await import('../server/src/providers/plan-holds.js');
const { recordPlanLimit, clearPlanHold, planHoldFor, recheckPlanHolds, PLAN_HOLD_RECHECK_MS } = holds;
const { saveUsageObservation, forgetUsageObservationCache } = await import('../server/src/cli/usage-history.js');
const { cliRuntime } = await import('../server/src/cli/store.js');
const { bridgeError } = await import('../server/src/cli/bridge.js');
const { tickProactive, settleProactive } = await import('../server/src/proactive.js');

mock.method(console, 'warn', () => {});
const T0 = Date.UTC(2026, 11, 6, 12, 0);
const HOUR = 3600_000;
let counter = 0;
function account(mode: 'off' | 'log' | 'on' | null = 'log') {
  const user = `usr_hold_${++counter}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(user, `${user}@example.test`, user, T0);
  for (const bot of ['a', 'b']) db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${user}_bot_${bot}`, user, `Bot ${bot}`, T0, T0);
  if (mode) setOverride(user, 'plan_limit_hold', mode);
  return { user, botA: `${user}_bot_a`, botB: `${user}_bot_b` };
}
/** What the CLI bridge raises (and, since this slice, carries over the computer bridge) for a plan limit. */
const bridgeLimit = (fields: Record<string, unknown> = {}) => Object.assign(new Error('Claude subscription rate limit reached. Try again later.'), { name: 'RunnerError', code: 'rate_limit', limitKind: 'usage', ...fields });
const rows = (user: string) => db.prepare('SELECT * FROM plan_limit_holds WHERE user_id=? ORDER BY window').all(user) as any[];
const observations = (user: string) => db.prepare("SELECT kind,decision,mode,bot_id,detail FROM gate_observations WHERE user_id=? AND flag='plan_limit_hold' ORDER BY created_at,rowid").all(user) as any[];
const reading = (user: string, provider: 'claude' | 'codex', checkedAt: number, windows: { label: string; usedPercent: number; resetsAt: number | null; kind?: 'session' | 'weekly' }[]) => {
  saveUsageObservation(user, cliRuntime(user), provider, { checkedAt, plan: null, windows });
};

test('lifecycle: a structured reset holds, rechecks at the reset, and clears when a later status read shows room', () => {
  const { user, botA } = account('log');
  const resetsAt = T0 + 2 * HOUR;
  const hold = recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt, resetApprox: false }), botId: botA, jobId: 'job_1', now: T0 });
  assert.ok(hold);
  assert.equal(hold.window, 'five_hour');
  assert.equal(hold.source, 'cli_error');
  assert.equal(hold.resetsAt, resetsAt);
  assert.equal(hold.resetApprox, false);
  assert.equal(hold.nextCheckAt, resetsAt, 'a known reset is rechecked at the reset');
  assert.deepEqual(planHoldFor(user, 'claude'), hold);
  assert.equal(planHoldFor(user, 'codex'), null);
  assert.deepEqual(observations(user).map(o => [o.kind, o.decision, o.mode, o.bot_id]), [['five_hour', 'hold', 'log', botA]]);

  // Before the reset nothing is due.
  assert.equal(recheckPlanHolds(T0 + HOUR), 0);
  assert.equal(rows(user)[0].next_check_at, resetsAt);
  // At the reset with no newer reading the hold stays, and is rechecked in 15 minutes.
  assert.equal(recheckPlanHolds(resetsAt), 0);
  assert.equal(rows(user)[0].cleared_at, null);
  assert.equal(rows(user)[0].next_check_at, resetsAt + PLAN_HOLD_RECHECK_MS);
  // A reading taken before the reset never clears it, even with room.
  reading(user, 'claude', T0 + HOUR, [{ label: 'Session limit', kind: 'session', usedPercent: 10, resetsAt }]);
  assert.equal(recheckPlanHolds(resetsAt + PLAN_HOLD_RECHECK_MS), 0);
  // A reading after the reset that shows room clears it.
  reading(user, 'claude', resetsAt + 60_000, [{ label: 'Session limit', kind: 'session', usedPercent: 3, resetsAt: resetsAt + 5 * HOUR }]);
  assert.equal(recheckPlanHolds(resetsAt + 2 * PLAN_HOLD_RECHECK_MS), 1);
  assert.equal(planHoldFor(user, 'claude'), null);
  assert.equal(rows(user)[0].cleared_at, resetsAt + 2 * PLAN_HOLD_RECHECK_MS);
  assert.deepEqual(observations(user).map(o => o.decision), ['hold', 'clear']);
  assert.equal(JSON.parse(observations(user)[1].detail).reason, 'status_read');

  // A new limit on the same window reopens the same row.
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt: resetsAt + 6 * HOUR }), now: resetsAt + 3 * HOUR });
  assert.equal(rows(user).length, 1);
  assert.equal(rows(user)[0].cleared_at, null);
});

test('two bots on one plan see one hold; a new event without a reset keeps the known reset', () => {
  const { user, botA, botB } = account('log');
  const resetsAt = T0 + 3 * HOUR;
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt }), botId: botA, now: T0 });
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h' }), botId: botB, now: T0 + 60_000 });
  assert.equal(rows(user).length, 1, 'one hold per (user, provider, account_ref, window)');
  assert.equal(rows(user)[0].account_ref, 'default');
  assert.equal(rows(user)[0].resets_at, resetsAt);
  const seen = planHoldFor(user, 'claude-cli');
  assert.equal(seen?.resetsAt, resetsAt);
  assert.deepEqual(planHoldFor(user, 'claude'), seen, 'both bots read the same account hold');
  // Another account on its own plan is unaffected.
  const other = account('log');
  assert.equal(planHoldFor(other.user, 'claude'), null);
});

test('a successful call on the provider clears its holds; other providers and API calls do not', () => {
  const { user, botA } = account('log');
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt: T0 + HOUR }), now: T0 });
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: 'weekly', resetsAt: T0 + 48 * HOUR }), now: T0 });
  recordPlanLimit({ userId: user, provider: 'codex-cli', error: Object.assign(bridgeLimit({ window: 'weekly', resetsAt: T0 + 24 * HOUR }), { message: 'Codex subscription rate limit reached. Try again later.' }), now: T0 });
  assert.equal(rows(user).length, 3);
  assert.equal(planHoldFor(user, 'claude')?.window, 'weekly', 'the longest hold is returned');
  assert.equal(clearPlanHold(user, 'openai', { now: T0 + 1 }), 0);
  assert.equal(clearPlanHold(user, 'codex-cli', { botId: botA, now: T0 + 2 }), 1);
  assert.ok(planHoldFor(user, 'claude'));
  assert.equal(planHoldFor(user, 'codex'), null);
  assert.equal(clearPlanHold(user, 'claude-cli', { botId: botA, jobId: 'job_ok', now: T0 + 3 }), 2);
  assert.equal(planHoldFor(user, 'claude'), null);
  assert.equal(clearPlanHold(user, 'claude-cli', { now: T0 + 4 }), 0, 'nothing left to clear');
  const clears = observations(user).filter(o => o.decision === 'clear');
  assert.equal(clears.length, 3);
  assert.ok(clears.every(o => JSON.parse(o.detail).reason === 'success'));
});

test('with no known reset: parse_failed, then a 15 minute recheck on a fake clock until a stored reading names the reset', () => {
  const { user, botA } = account('log');
  const hold = recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit(), botId: botA, now: T0 });
  assert.ok(hold);
  assert.equal(hold.resetsAt, null);
  assert.equal(hold.window, 'unknown');
  assert.equal(hold.nextCheckAt, T0 + PLAN_HOLD_RECHECK_MS);
  assert.deepEqual(observations(user).map(o => [o.kind, o.decision]), [['unknown', 'parse_failed'], ['unknown', 'hold']]);
  assert.equal(JSON.parse(observations(user)[0].detail).fallback, 'none');

  recheckPlanHolds(T0 + PLAN_HOLD_RECHECK_MS - 1);
  assert.equal(rows(user)[0].next_check_at, T0 + PLAN_HOLD_RECHECK_MS, 'not due one millisecond early');
  recheckPlanHolds(T0 + PLAN_HOLD_RECHECK_MS);
  assert.equal(rows(user)[0].next_check_at, T0 + 2 * PLAN_HOLD_RECHECK_MS);
  recheckPlanHolds(T0 + 2 * PLAN_HOLD_RECHECK_MS);
  assert.equal(rows(user)[0].next_check_at, T0 + 3 * PLAN_HOLD_RECHECK_MS);
  assert.equal(rows(user)[0].cleared_at, null);

  // The stored reading now shows a full window with its reset: the hold learns it.
  const resetsAt = T0 + 4 * HOUR;
  reading(user, 'claude', T0 + 40 * 60_000, [{ label: 'Session limit', kind: 'session', usedPercent: 100, resetsAt }, { label: 'Weekly limit', kind: 'weekly', usedPercent: 40, resetsAt: T0 + 90 * HOUR }]);
  recheckPlanHolds(T0 + 3 * PLAN_HOLD_RECHECK_MS);
  const row = rows(user)[0];
  assert.equal(row.cleared_at, null, 'a full window is not room');
  assert.equal(row.next_check_at, T0 + 4 * PLAN_HOLD_RECHECK_MS, 'an unknown window keeps its 15 minute recheck');

  // A five hour hold with no structured reset takes it from the stored reading instead (source plan_usage).
  const second = account('log');
  reading(second.user, 'claude', T0 - 60_000, [{ label: 'Session limit', kind: 'session', usedPercent: 100, resetsAt }]);
  const learned = recordPlanLimit({ userId: second.user, provider: 'claude-cli', error: bridgeLimit({ window: '5h' }), now: T0 });
  assert.equal(learned?.source, 'plan_usage');
  assert.equal(learned?.resetsAt, resetsAt);
  assert.deepEqual(observations(second.user).map(o => o.decision), ['hold'], 'a structured stored reset is a parse success');
  // An unknown-window hold that later sees a full session window in a reading learns window and reset at the next record.
  const third = account('log');
  reading(third.user, 'claude', T0 - 60_000, [{ label: 'Weekly limit · Opus', kind: 'weekly', usedPercent: 100, resetsAt: T0 + 30 * HOUR }]);
  const scoped = recordPlanLimit({ userId: third.user, provider: 'claude-cli', error: bridgeLimit(), now: T0 });
  assert.equal(scoped?.window, 'model:opus');
  assert.equal(scoped?.source, 'plan_usage');
});

test('reset time precedence: structured bridge field, then stored windows, then message text (approximate)', () => {
  // The computer bridge now carries the structured fields with its message.
  const carried = bridgeError('Claude subscription rate limit reached. Try again later.', { window: 'weekly', resetsAt: T0 + 50 * HOUR, resetApprox: false, limitKind: 'usage' });
  assert.equal(carried.message, 'Claude subscription rate limit reached. Try again later.');
  const a = account('log');
  const fromBridge = recordPlanLimit({ userId: a.user, provider: 'claude-cli', error: carried, now: T0 });
  assert.equal(fromBridge?.window, 'weekly');
  assert.equal(fromBridge?.resetsAt, T0 + 50 * HOUR);
  assert.equal(fromBridge?.source, 'cli_error');
  // An older bridge sends only the message: a plain Error with no fields.
  const plain = bridgeError('Claude subscription rate limit reached. Try again later.');
  assert.equal(Object.keys(plain).length, 0);
  assert.equal(bridgeError('x', { window: 'bogus', resetsAt: 'soon', limitKind: 'other' }).hasOwnProperty('resetsAt'), false);

  // A raw Claude rate_limit_event on the error is structured too.
  const b = account('log');
  const event = Object.assign(new Error('Claude usage limit reached'), { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor((T0 + 2 * HOUR) / 1000) } });
  const fromEvent = recordPlanLimit({ userId: b.user, provider: 'claude', error: event, now: T0 });
  assert.equal(fromEvent?.source, 'cli_error');
  assert.equal(fromEvent?.resetsAt, T0 + 2 * HOUR);

  // Text only: last resort, approximate, and counted as a parse failure.
  const c = account('log');
  const fromText = recordPlanLimit({ userId: c.user, provider: 'claude-cli', error: new Error("You've reached your 5-hour limit. Try again in 2 hours."), now: T0 });
  assert.equal(fromText?.source, 'cli_error_text');
  assert.equal(fromText?.resetApprox, true);
  assert.equal(fromText?.window, 'five_hour');
  assert.equal(fromText?.resetsAt, T0 + 2 * HOUR);
  assert.deepEqual(observations(c.user).map(o => o.decision), ['parse_failed', 'hold']);
  assert.equal(JSON.parse(observations(c.user)[0].detail).fallback, 'text');
});

test('only plan limits hold: a short request rate without a reset, other failures and API providers record nothing', () => {
  const { user } = account('log');
  assert.equal(recordPlanLimit({ userId: user, provider: 'claude-cli', error: new Error('Rate limit: too many requests per minute'), now: T0 }), null);
  assert.equal(recordPlanLimit({ userId: user, provider: 'claude-cli', error: new Error('Claude subscription authentication failed. Sign in again using the official CLI.'), now: T0 }), null);
  assert.equal(recordPlanLimit({ userId: user, provider: 'openai', error: bridgeLimit({ window: '5h', resetsAt: T0 + HOUR }), now: T0 }), null);
  assert.equal(recordPlanLimit({ userId: user, provider: 'openrouter', error: Object.assign(new Error('429 rate limit'), { status: 429 }), now: T0 }), null);
  // A short-term rate limit with a structured reset does hold.
  const rate = recordPlanLimit({ userId: user, provider: 'codex-cli', error: Object.assign(new Error('Rate limit: too many requests per minute'), { resetsAt: T0 + 60_000 }), now: T0 });
  assert.equal(rate?.provider, 'codex');
  assert.equal(rows(user).length, 1);
  // Never throws, even for hostile input.
  const hostile = { get message() { throw new Error('boom'); } };
  assert.doesNotThrow(() => recordPlanLimit({ userId: user, provider: 'claude-cli', error: hostile, now: T0 }));
});

test('off mode writes nothing and reads nothing', () => {
  const { user, botA } = account(null);
  assert.equal(recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt: T0 + HOUR }), botId: botA, now: T0 }), null);
  assert.equal(recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit(), now: T0 }), null);
  assert.equal(rows(user).length, 0);
  assert.equal(observations(user).length, 0);
  assert.equal(clearPlanHold(user, 'claude-cli', { now: T0 }), 0);
  // A hold left from a log period is invisible and untouched once the flag is off again.
  setOverride(user, 'plan_limit_hold', 'log');
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit(), now: T0 });
  const before = { rows: rows(user), observations: observations(user).length };
  setOverride(user, 'plan_limit_hold', 'off');
  assert.equal(planHoldFor(user, 'claude'), null);
  assert.equal(clearPlanHold(user, 'claude-cli', { now: T0 + 1 }), 0);
  recheckPlanHolds(T0 + 10 * PLAN_HOLD_RECHECK_MS);
  assert.deepEqual(rows(user), before.rows);
  assert.equal(observations(user).length, before.observations);
});

test('the env flag drives the server default; on mode records like log', () => {
  const { user } = account(null);
  process.env.SWARM_FLAG_PLAN_LIMIT_HOLD = 'on';
  try {
    const hold = recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt: T0 + HOUR }), now: T0 });
    assert.ok(hold);
    assert.deepEqual(observations(user).map(o => [o.decision, o.mode]), [['hold', 'on']]);
    assert.ok(planHoldFor(user, 'claude'));
  } finally { delete process.env.SWARM_FLAG_PLAN_LIMIT_HOLD; }
});

test('tickProactive rechecks due holds (no timer of its own) and recording starts no work and no model call', async () => {
  const { user } = account('log');
  const jobsBefore = (db.prepare('SELECT count(*) n FROM agent_jobs').get() as any).n;
  const usageEvents = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'").get() ? (db.prepare('SELECT count(*) n FROM usage_events').get() as any).n : 0;
  const usageBefore = usageEvents();
  recordPlanLimit({ userId: user, provider: 'claude-cli', error: bridgeLimit({ window: '5h', resetsAt: T0 + HOUR }), now: T0 });
  forgetUsageObservationCache();
  reading(user, 'claude', T0 + HOUR + 1000, [{ label: 'Session limit', kind: 'session', usedPercent: 0, resetsAt: T0 + 6 * HOUR }]);
  tickProactive(T0 + HOUR + 2000);
  await settleProactive();
  assert.equal(planHoldFor(user, 'claude'), null);
  assert.equal((db.prepare('SELECT count(*) n FROM agent_jobs').get() as any).n, jobsBefore);
  assert.equal(usageEvents(), usageBefore, 'no metered model call');
  assert.equal((db.prepare('SELECT count(*) n FROM tool_dispatches').get() as any).n, 0);
});
