// Feature flags and gate observations (server/src/lib/flags.ts): isolated database, no model or VM needed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-feature-flags-'));
for (const key of Object.keys(process.env)) if (key.startsWith('SWARM_FLAG_')) delete process.env[key];
Object.assign(process.env, {
  NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(root, 'app.db'), FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'feature-flags-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '',
});
const { db } = await import('../server/src/db.js');
await import('../server/src/db-config.js');
const flags = await import('../server/src/lib/flags.js');
const { flagMode, isOn, isLogOrOn, setOverride, observe, pruneObservations, FLAGS } = flags;
const { tickProactive, settleProactive } = await import('../server/src/proactive.js');
const boot = await import('../server/src/lib/boot-reason.js');

const DAY = 24 * 3600_000;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const id of ['u1', 'u2']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, Date.now());
const observations = () => db.prepare('SELECT * FROM gate_observations ORDER BY created_at').all() as any[];
const withEnv = (key: string, value: string | undefined, fn: () => void) => {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { fn(); } finally { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; }
};

test('registry lists every slice flag; all default to off except boot recording', () => {
  assert.equal(FLAGS.boot, 'on');
  assert.equal(flagMode('boot'), 'on');
  const expected = ['turn_retry', 'plan_limit_hold', 'bot_waits', 'routine_occurrences', 'routine_overlap', 'routine_strip', 'routine_recovery', 'chat_restart_recovery',
    'limit_schedules', 'routine_quiet', 'routine_checks', 'routine_followups', 'stop_gates', 'job_notify', 'per_bot_binding', 'turn_steer', 'enter_steers',
    'overflow_recovery', 'window_compaction', 'routine_test_run', 'dst_unified', 'backup_plan', 'multi_plan_accounts', 'tenant_stream', 'native_notifications', 'native_connect_prompt', 'remote_push'];
  assert.deepEqual(Object.keys(FLAGS).sort(), [...expected, 'boot'].sort());
  for (const name of expected) {
    assert.equal(flagMode(name as any), 'off', name);
    assert.equal(flagMode(name as any, 'u1'), 'off', name);
    assert.equal(isOn(name as any, 'u1'), false);
    assert.equal(isLogOrOn(name as any, 'u1'), false);
  }
});

test('resolution table: default, env, override over env, invalid env, override removal', () => {
  const warn = mock.method(console, 'warn', () => {});
  try {
    const cases: { name: string; env?: string; override?: 'off' | 'log' | 'on'; expect: string }[] = [
      { name: 'default', expect: 'off' },
      { name: 'env log', env: 'log', expect: 'log' },
      { name: 'env on', env: 'on', expect: 'on' },
      { name: 'env off', env: 'off', expect: 'off' },
      { name: 'env mixed case', env: ' On ', expect: 'on' },
      { name: 'override over env', env: 'on', override: 'log', expect: 'log' },
      { name: 'override off over env on', env: 'on', override: 'off', expect: 'off' },
      { name: 'override without env', override: 'on', expect: 'on' },
      { name: 'invalid env ignored', env: 'yes', expect: 'off' },
    ];
    for (const c of cases) {
      withEnv('SWARM_FLAG_TURN_RETRY', c.env, () => {
        setOverride('u1', 'turn_retry', c.override ?? null);
        assert.equal(flagMode('turn_retry', 'u1'), c.expect, c.name);
        // Overrides are per account: u2 sees only env or default.
        const envOnly = c.env && ['off', 'log', 'on'].includes(c.env.trim().toLowerCase()) ? c.env.trim().toLowerCase() : 'off';
        assert.equal(flagMode('turn_retry', 'u2'), envOnly, `${c.name} (other account)`);
        assert.equal(flagMode('turn_retry'), envOnly, `${c.name} (no account)`);
      });
    }
    // Override removal falls back to env, then to default.
    withEnv('SWARM_FLAG_TURN_RETRY', 'log', () => {
      setOverride('u1', 'turn_retry', 'on');
      assert.equal(flagMode('turn_retry', 'u1'), 'on');
      setOverride('u1', 'turn_retry', null);
      assert.equal(flagMode('turn_retry', 'u1'), 'log');
    });
    assert.equal(flagMode('turn_retry', 'u1'), 'off');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feature_overrides').get().n, 0);
    // The invalid value warns once, however often it is read.
    withEnv('SWARM_FLAG_BOT_WAITS', 'maybe', () => { flagMode('bot_waits'); flagMode('bot_waits', 'u1'); flagMode('bot_waits'); });
    const invalid = warn.mock.calls.filter(call => String(call.arguments[0]).includes('SWARM_FLAG_BOT_WAITS'));
    assert.equal(invalid.length, 1);
    assert.doesNotMatch(String(invalid[0].arguments[0]), /maybe/, 'warning does not echo the raw value');
  } finally {
    warn.mock.restore();
  }
});

test('override flips take effect on the very next call', () => {
  assert.equal(isOn('job_notify', 'u1'), false);
  setOverride('u1', 'job_notify', 'on');
  assert.equal(isOn('job_notify', 'u1'), true);
  setOverride('u1', 'job_notify', 'log');
  assert.equal(isOn('job_notify', 'u1'), false);
  assert.equal(isLogOrOn('job_notify', 'u1'), true);
  setOverride('u1', 'job_notify', 'off');
  assert.equal(isLogOrOn('job_notify', 'u1'), false);
  setOverride('u1', 'job_notify', null);
  assert.equal(flagMode('job_notify', 'u1'), 'off');
});

test('per-kind stop gates resolve the same way and fall back to stop_gates', () => {
  assert.equal(flagMode('stop_gates_unverified_claim', 'u1'), 'off');
  withEnv('SWARM_FLAG_STOP_GATES', 'log', () => {
    assert.equal(flagMode('stop_gates_unverified_claim', 'u1'), 'log');
    withEnv('SWARM_FLAG_STOP_GATES_UNVERIFIED_CLAIM', 'on', () => assert.equal(flagMode('stop_gates_unverified_claim', 'u1'), 'on'));
    setOverride('u1', 'stop_gates', 'off');
    assert.equal(flagMode('stop_gates_unverified_claim', 'u1'), 'off');
    setOverride('u1', 'stop_gates_unverified_claim', 'on');
    assert.equal(flagMode('stop_gates_unverified_claim', 'u1'), 'on');
    assert.equal(flagMode('stop_gates_other', 'u1'), 'off');
    setOverride('u1', 'stop_gates', null);
    setOverride('u1', 'stop_gates_unverified_claim', null);
  });
});

test('unknown flag names throw outside production and invalid modes are refused', () => {
  assert.throws(() => flagMode('nope' as any), /Unknown feature flag/);
  assert.throws(() => flagMode('stop_gates_' as any), /Unknown feature flag/);
  assert.throws(() => flagMode('stop_gates_Bad Kind' as any), /Unknown feature flag/);
  assert.throws(() => setOverride('u1', 'nope' as any, 'on'), /Unknown feature flag/);
  assert.throws(() => setOverride('u1', 'turn_retry', 'enabled' as any), /Invalid flag mode/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feature_overrides').get().n, 0);
});

test('unknown flag names resolve to off in production', async () => {
  const script = `
    process.env.NODE_ENV='production';
    const f = await import(${JSON.stringify(path.join(repo, 'server/src/lib/flags.ts'))});
    console.log(JSON.stringify([f.flagMode('nope'), f.isOn('nope'), f.flagMode('turn_retry')]));`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-feature-flags-prod-'));
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', SWARM_ROLE: 'standalone', DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), DEV_LOGIN: '' },
  });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()!), ['off', false, 'off']);
});

test('feature_overrides cascade when the account is deleted', () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('gone', 'gone@example.test', 'gone', Date.now());
  setOverride('gone', 'turn_steer', 'on');
  assert.equal(flagMode('turn_steer', 'gone'), 'on');
  db.prepare('DELETE FROM users WHERE id=?').run('gone');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM feature_overrides WHERE user_id='gone'").get().n, 0);
  assert.equal(flagMode('turn_steer', 'gone'), 'off');
});

test('observe writes exactly one redacted, capped row with the resolved mode', () => {
  db.prepare('DELETE FROM gate_observations').run();
  setOverride('u1', 'stop_gates', 'log');
  const id = observe({ flag: 'stop_gates', kind: 'unverified_claim', decision: 'would_block', userId: 'u1', botId: 'bot_1', jobId: 'job_1',
    detail: { note: 'Authorization: Bearer abcdefghijklmnop', apiKey: 'sk-live-0123456789abcdef', nested: { password: 'hunter2' } } });
  setOverride('u1', 'stop_gates', null);
  const rows = observations();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, id);
  assert.deepEqual([row.user_id, row.bot_id, row.job_id, row.flag, row.kind, row.mode, row.decision], ['u1', 'bot_1', 'job_1', 'stop_gates', 'unverified_claim', 'log', 'would_block']);
  assert.doesNotMatch(row.detail, /abcdefghijklmnop|sk-live|hunter2/);
  assert.match(row.detail, /\[redacted\]/);
  assert.ok(Math.abs(row.created_at - Date.now()) < 60_000);

  db.prepare('DELETE FROM gate_observations').run();
  observe({ flag: 'turn_retry', kind: 'retry', decision: 'skip', userId: 'u2', detail: 'token=ghp_abcdefghijklmnopqrstuvwxyz012345 ' + 'é'.repeat(5000) });
  const [big] = observations();
  assert.equal(big.mode, 'off');
  assert.equal(big.bot_id, null);
  assert.ok(Buffer.byteLength(big.detail, 'utf8') <= 4096, `detail is ${Buffer.byteLength(big.detail, 'utf8')} bytes`);
  assert.doesNotMatch(big.detail, /ghp_/);
  assert.doesNotMatch(big.detail, /�/);
  assert.match(big.detail, /\[truncated\]$/);

  db.prepare('DELETE FROM gate_observations').run();
  observe({ flag: 'turn_retry', kind: 'retry', decision: 'skip', userId: 'u2' });
  assert.equal(observations()[0].detail, null);
});

test('observe never throws, even for a bad flag', () => {
  db.prepare('DELETE FROM gate_observations').run();
  const warn = mock.method(console, 'warn', () => {});
  try {
    assert.equal(observe({ flag: 'nope' as any, kind: 'x', decision: 'y', userId: 'u1' }), null);
    assert.equal(warn.mock.callCount(), 1);
  } finally { warn.mock.restore(); }
  assert.equal(observations().length, 0);
});

test('prune deletes only rows older than 30 days', () => {
  db.prepare('DELETE FROM gate_observations').run();
  const t = Date.UTC(2026, 11, 5);
  const put = db.prepare("INSERT INTO gate_observations(id,user_id,flag,kind,mode,decision,created_at) VALUES (?,?,'turn_retry','k','log','d',?)");
  put.run('old', 'u1', t - 30 * DAY - 1);
  put.run('edge', 'u1', t - 30 * DAY);
  put.run('new', 'u1', t - DAY);
  assert.equal(pruneObservations(t), 1);
  assert.deepEqual(observations().map(r => r.id).sort(), ['edge', 'new']);
});

test('tickProactive prunes at most once per 24 h and a failing prune never breaks the tick', async () => {
  db.prepare('DELETE FROM gate_observations').run();
  const put = db.prepare("INSERT INTO gate_observations(id,user_id,flag,kind,mode,decision,created_at) VALUES (?,?,'turn_retry','k','log','d',?)");
  const start = Date.now() + 365 * DAY; // later than any earlier prune in this process
  put.run('a', 'u1', start - 31 * DAY);
  tickProactive(start);
  assert.equal(observations().length, 0, 'first tick prunes');
  put.run('b', 'u1', start - 31 * DAY);
  tickProactive(start + 60_000);
  tickProactive(start + 23 * 3600_000);
  assert.equal(observations().length, 1, 'no second prune inside 24 h');
  tickProactive(start + DAY);
  assert.equal(observations().length, 0, 'prunes again after 24 h');

  // A broken table makes the prune throw; the tick still completes.
  const warn = mock.method(console, 'warn', () => {});
  db.exec('ALTER TABLE gate_observations RENAME TO gate_observations_hidden');
  try {
    assert.doesNotThrow(() => tickProactive(start + 3 * DAY));
    assert.ok(warn.mock.calls.some(c => String(c.arguments[0]).includes('[flags]')));
  } finally {
    db.exec('ALTER TABLE gate_observations_hidden RENAME TO gate_observations');
    warn.mock.restore();
  }
  await settleProactive();
});

test('gate-report prints counts per flag, kind, mode and decision from a fixture db', async () => {
  const { default: Database } = await import('better-sqlite3');
  const fixture = path.join(root, 'fixture.db');
  const f = new Database(fixture);
  f.exec(`CREATE TABLE gate_observations (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bot_id TEXT, job_id TEXT, flag TEXT NOT NULL, kind TEXT NOT NULL,
    mode TEXT NOT NULL, decision TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL)`);
  const put = f.prepare('INSERT INTO gate_observations(id,user_id,flag,kind,mode,decision,created_at) VALUES (?,?,?,?,?,?,?)');
  let n = 0;
  const add = (count: number, flag: string, kind: string, mode: string, decision: string, day: string) => {
    for (let i = 0; i < count; i++) put.run(`o${++n}`, 'u1', flag, kind, mode, decision, Date.parse(`${day}T12:00:00Z`));
  };
  add(3, 'stop_gates', 'unverified_claim', 'log', 'would_block', '2026-11-02');
  add(2, 'stop_gates', 'unverified_claim', 'log', 'allow', '2026-11-03');
  add(1, 'stop_gates', 'empty_reply', 'on', 'block', '2026-11-04');
  add(4, 'turn_retry', 'retry', 'log', 'would_retry', '2026-11-01');
  f.close();
  const before = fs.readFileSync(fixture);
  const report = (...args: string[]) => execFileSync(process.execPath, [path.join(repo, 'scripts/gate-report.mjs'), '--db', fixture, ...args], { encoding: 'utf8' });
  const parse = (out: string) => out.trim().split('\n').slice(2, -1).map(l => l.trim().split(/\s+/).join(' '));

  const all = report();
  assert.deepEqual(parse(all), [
    'stop_gates empty_reply on block 1',
    'stop_gates unverified_claim log allow 2',
    'stop_gates unverified_claim log would_block 3',
    'turn_retry retry log would_retry 4',
  ]);
  assert.match(all, /^flag\s+kind\s+mode\s+decision\s+count$/m);
  assert.match(all, /total 10\s*$/);
  assert.deepEqual(parse(report('--flag', 'turn_retry')), ['turn_retry retry log would_retry 4']);
  assert.deepEqual(parse(report('--since', '2026-11-03', '--until', '2026-11-03')), ['stop_gates unverified_claim log allow 2']);
  assert.deepEqual(parse(report('--since', '2026-11-02', '--flag', 'stop_gates')), [
    'stop_gates empty_reply on block 1', 'stop_gates unverified_claim log allow 2', 'stop_gates unverified_claim log would_block 3',
  ]);
  assert.match(report('--flag', 'nothing'), /No gate observations match/);
  assert.throws(() => execFileSync(process.execPath, [path.join(repo, 'scripts/gate-report.mjs'), '--db', fixture, '--since', '11/03/2026'], { stdio: 'pipe' }));
  assert.ok(before.equals(fs.readFileSync(fixture)), 'report is read only');
  assert.ok(!fs.existsSync(`${fixture}-wal`), 'report opens the db read only');
});

const REV_A = 'a'.repeat(40), REV_B = 'b'.repeat(40);
const bootRows = () => db.prepare("SELECT * FROM gate_observations WHERE flag='boot' ORDER BY rowid").all() as any[];
const heartbeatRow = () => db.prepare('SELECT * FROM boot_heartbeats WHERE singleton=1').get() as any;
function quietBoot(opts: Parameters<typeof boot.recordBoot>[0]) {
  const log = mock.method(console, 'log', () => {});
  try { return { result: boot.recordBoot({ listen: false, uptimeSec: 10 * 365 * 86400, ...opts }), lines: log.mock.calls.map(c => String(c.arguments[0])) }; }
  finally { log.mock.restore(); }
}

test('boot reason: simulated crash and clean stop write different reasons', () => {
  db.prepare('DELETE FROM boot_heartbeats').run();
  db.prepare('DELETE FROM gate_observations').run();
  const t0 = Date.UTC(2026, 11, 5, 18, 0);
  const first = quietBoot({ now: t0, revision: REV_A });
  assert.equal(first.result?.reason, 'unknown');
  assert.deepEqual(first.lines, ['[boot] reason=unknown previous_revision=none heartbeat_age_s=none']);

  // Crash: the process vanished without a marker 30 s after its last heartbeat.
  const crashed = quietBoot({ now: t0 + 30_000, revision: REV_A });
  assert.equal(crashed.result?.reason, 'crash_or_kill');
  assert.deepEqual(crashed.lines, [`[boot] reason=crash_or_kill previous_revision=${REV_A} heartbeat_age_s=30`]);

  // Clean stop: the shutdown handler noted SIGTERM and the process exited 0.
  boot.noteStopSignal('SIGTERM');
  boot.markExit(0, t0 + 40_000);
  assert.deepEqual([heartbeatRow().stop_kind, heartbeatRow().stop_code, heartbeatRow().stop_signal], ['clean', 0, 'SIGTERM']);
  const clean = quietBoot({ now: t0 + 50_000, revision: REV_A });
  assert.equal(clean.result?.reason, 'clean_stop');
  assert.equal(heartbeatRow().stop_kind, null, 'a new boot clears the marker');

  // Clean stop onto a new revision is a deploy.
  boot.markExit(0, t0 + 60_000);
  assert.equal(quietBoot({ now: t0 + 70_000, revision: REV_B }).result?.reason, 'deploy');
  // Non-zero exit is a crash.
  boot.markExit(1, t0 + 80_000);
  assert.equal(quietBoot({ now: t0 + 90_000, revision: REV_B }).result?.reason, 'crash');

  const rows = bootRows();
  assert.deepEqual(rows.map(r => r.decision), ['unknown', 'crash_or_kill', 'clean_stop', 'deploy', 'crash']);
  for (const r of rows) assert.deepEqual([r.user_id, r.kind, r.mode], [flags.SYSTEM_USER_ID, 'boot', 'on']);
  const detail = JSON.parse(rows[2].detail);
  assert.equal(detail.previous.signal, 'SIGTERM');
  assert.equal(detail.previous.revision, REV_A);
  assert.equal(JSON.parse(rows[4].detail).previous.exitCode, 1);
});

test('boot reason: memory near the limit, machine restart and stale heartbeat', () => {
  const t0 = Date.UTC(2026, 11, 6);
  const setPrev = (heartbeatAt: number, memory: object) => db.prepare('UPDATE boot_heartbeats SET heartbeat_at=?,info=?,stop_kind=NULL WHERE singleton=1').run(heartbeatAt, JSON.stringify({ memory }));
  quietBoot({ now: t0, revision: REV_A });
  setPrev(t0 + 10_000, { rss: 900e6, sysTotal: 1e9, sysFree: 0.05e9 });
  assert.equal(quietBoot({ now: t0 + 40_000, revision: REV_A }).result?.reason, 'oom_suspected');
  setPrev(t0 + 50_000, { cgroupCurrent: 95, cgroupMax: 100, sysTotal: 1e9, sysFree: 0.5e9 });
  assert.equal(quietBoot({ now: t0 + 60_000, revision: REV_A }).result?.reason, 'oom_suspected');
  setPrev(t0 + 60_000, { sysTotal: 1e9, sysFree: 0.5e9 });
  assert.equal(quietBoot({ now: t0 + 90_000, revision: REV_A }).result?.reason, 'crash_or_kill');
  // Ten minutes of silence, and the machine booted 60 s ago: a machine restart.
  setPrev(t0, { sysTotal: 1e9, sysFree: 0.5e9 });
  assert.equal(quietBoot({ now: t0 + 600_000, revision: REV_A, uptimeSec: 60 }).result?.reason, 'machine_restart');
  // Ten minutes of silence on a machine that kept running: unknown.
  setPrev(t0, { sysTotal: 1e9, sysFree: 0.5e9 });
  const unknown = quietBoot({ now: t0 + 600_000, revision: REV_A });
  assert.equal(unknown.result?.reason, 'unknown');
  assert.deepEqual(unknown.lines, [`[boot] reason=unknown previous_revision=${REV_A} heartbeat_age_s=600`]);
});

test('boot heartbeat refreshes from tickProactive at most once per 60 s', async () => {
  const start = Date.now() + 2 * 365 * DAY;
  quietBoot({ now: start, revision: REV_A });
  assert.equal(heartbeatRow().heartbeat_at, start);
  tickProactive(start + 30_000);
  assert.equal(heartbeatRow().heartbeat_at, start, 'not inside 60 s');
  tickProactive(start + 61_000);
  assert.equal(heartbeatRow().heartbeat_at, start + 61_000);
  const info = JSON.parse(heartbeatRow().info);
  assert.ok(info.memory.rss > 0 && info.memory.sysTotal > 0);
  tickProactive(start + 100_000);
  assert.equal(heartbeatRow().heartbeat_at, start + 61_000);
  await settleProactive();
});

test('boot recording is skipped entirely when the boot flag is off', () => {
  const before = heartbeatRow();
  const count = bootRows().length;
  withEnv('SWARM_FLAG_BOOT', 'off', () => assert.equal(quietBoot({ revision: REV_A }).result, null));
  assert.deepEqual(heartbeatRow(), before);
  assert.equal(bootRows().length, count);
});

test('boot reason from real processes: SIGKILL, SIGTERM through the shutdown handler, unhandled rejection, deploy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-boot-reason-'));
  const script = `
    const { recordBoot } = await import(${JSON.stringify(path.join(repo, 'server/src/lib/boot-reason.ts'))});
    recordBoot({ revision: process.env.BOOT_REV });
    const action = process.env.BOOT_ACTION;
    if (action === 'kill') process.kill(process.pid, 'SIGKILL');
    if (action === 'sigterm') { const { installShutdown, registerShutdown } = await import(${JSON.stringify(path.join(repo, 'server/src/lifecycle/shutdown.ts'))}); installShutdown(); registerShutdown({ drain: () => new Promise(() => {}) }); await import(${JSON.stringify(path.join(repo, 'server/src/computers/this-computer.ts'))}); process.kill(process.pid, 'SIGTERM'); await new Promise(r => setTimeout(r, 5000)); }
    if (action === 'reject') Promise.reject(new Error('rejected with Bearer abcdefghijklmnopqrstuvwxyz'));`;
  const run = (action: string, rev: string) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, BOOT_ACTION: action, BOOT_REV: rev, DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), SWARM_FLAG_BOOT: '', SWARM_DRAIN_TIMEOUT_MS: '100' },
  });
  const steps = [
    run('kill', REV_A), run('sigterm', REV_A), run('reject', REV_A), run('none', REV_A), run('none', REV_B),
  ];
  assert.equal(steps[0].signal, 'SIGKILL');
  assert.equal(steps[1].status, 0, steps[1].stderr);
  assert.match(steps[1].stdout, /\[shutdown\] drain start/);
  assert.match(steps[1].stdout, /\[shutdown\] drained in \d+ ms/);
  assert.doesNotMatch(steps[1].stderr, /checkpoint flush failed/);
  assert.equal(steps[2].status, 1);
  const lines = steps.map(s => s.stdout.split('\n').find(l => l.startsWith('[boot] ')));
  assert.deepEqual(lines.map(l => /reason=(\S+)/.exec(l ?? '')?.[1]), ['unknown', 'crash_or_kill', 'clean_stop', 'crash', 'deploy']);
  assert.match(lines[4]!, new RegExp(`^\\[boot\\] reason=deploy previous_revision=${REV_A} heartbeat_age_s=\\d+$`));

  const Database = require('better-sqlite3');
  const child = new Database(path.join(dir, 'app.db'), { readonly: true });
  const rows = child.prepare("SELECT * FROM gate_observations WHERE flag='boot' ORDER BY rowid").all() as any[];
  child.close();
  assert.deepEqual(rows.map(r => r.decision), ['unknown', 'crash_or_kill', 'clean_stop', 'crash', 'deploy']);
  assert.equal(JSON.parse(rows[2].detail).previous.signal, 'SIGTERM');
  const crashed = JSON.parse(rows[3].detail).previous;
  assert.equal(crashed.exitCode, 1);
  assert.equal(crashed.error.origin, 'unhandledRejection');
  assert.doesNotMatch(rows[3].detail, /abcdefghijklmnop/);

  // gate-report lists the boot rows.
  const report = execFileSync(process.execPath, [path.join(repo, 'scripts/gate-report.mjs'), '--db', path.join(dir, 'app.db'), '--flag', 'boot'], { encoding: 'utf8' });
  const table = report.trim().split('\n').slice(2, -1).map(l => l.trim().split(/\s+/).join(' '));
  assert.deepEqual(table, ['boot boot on clean_stop 1', 'boot boot on crash 1', 'boot boot on crash_or_kill 1', 'boot boot on deploy 1', 'boot boot on unknown 1']);
});

test('neutral inventory includes explicit stop kinds and diagnostics preserve precedence', async () => {
  const { ACTIVATION_FLAG_NAMES, FLAG_METADATA } = await import('../server/src/lib/flag-metadata.js');
  assert.equal(FLAG_METADATA.productFlags.length, 27);
  assert.deepEqual(FLAG_METADATA.stopGateKinds.map(row => row.feature).sort(), ['stop_gates_follow_up', 'stop_gates_unbacked_claim', 'stop_gates_announced_action', 'stop_gates_open_checklist'].sort());
  assert.equal(ACTIVATION_FLAG_NAMES.length, 32);
  for (const row of FLAG_METADATA.productFlags) { assert.ok(row.owner); assert.ok(row.probe); assert.equal(row.desired, 'on'); }
  withEnv('SWARM_FLAG_STOP_GATES', 'on', () => withEnv('SWARM_FLAG_STOP_GATES_FOLLOW_UP', 'log', () => {
    setOverride('u1', 'stop_gates_follow_up', 'off');
    const first = flags.flagState('stop_gates_follow_up', 'u1');
    assert.equal(first.resolvedFrom, 'account_override'); assert.equal(first.effective, 'off');
    assert.equal(first.environment, 'log');
    assert.equal(flags.flagState('stop_gates_follow_up', 'u2').effective, 'log');
    setOverride('u1', 'stop_gates_follow_up', null);
  }));
});

// Must stay last: it closes the shared database.
test('observe never throws when the db is closed, and flags fall back to env and default', () => {
  const warn = mock.method(console, 'warn', () => {});
  try {
    db.close();
    assert.doesNotThrow(() => observe({ flag: 'turn_retry', kind: 'k', decision: 'd', userId: 'u1', detail: { a: 1 } }));
    assert.equal(observe({ flag: 'turn_retry', kind: 'k', decision: 'd', userId: 'u1' }), null);
    assert.equal(flagMode('turn_retry', 'u1'), 'off');
    withEnv('SWARM_FLAG_TURN_RETRY', 'log', () => assert.equal(flagMode('turn_retry', 'u1'), 'log'));
    assert.doesNotThrow(() => tickProactive(Date.now() + 10 * 365 * DAY));
  } finally { warn.mock.restore(); }
});
