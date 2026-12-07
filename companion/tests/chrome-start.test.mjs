// Chat fixes (t205u) part 4: "Chrome did not start" on the cloud VM. The companion's chromeStarter with a fake
// Chrome and a fake clock: a slow cold start is waited on (never killed), a crash fails fast with its reason,
// and every outcome is logged with diagnostics.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { chromeStarter, redactChromeOutput } from '../swarm-companion.mjs';

function harness({ readyAt = Infinity, exitAt = Infinity, exitCode = 1, stderr = '', coldMs, warmMs } = {}) {
  let now = 0;
  const logs = [], launches = [], stops = [];
  let up = () => now >= readyAt;
  const starter = chromeStarter({
    label: 'bot_fixture', log: (line) => logs.push(line), clock: () => now,
    sleep: async (ms) => { now += ms; const proc = launches.at(-1); if (proc && !proc.exited && now >= proc.exitAt) { proc.exited = true; proc.stderr.emit('data', Buffer.from(proc.stderrText)); proc.emit('exit', proc.exitCode, null); } },
    cdpUp: async () => up(),
    stop: async () => { stops.push(now); },
    launch: () => { const proc = Object.assign(new EventEmitter(), { pid: 4242 + launches.length, stderr: new EventEmitter(), exitAt: now + exitAt, exitCode, stderrText: stderr, exited: false }); launches.push(proc); return proc; },
    ...(coldMs ? { coldMs } : {}), ...(warmMs ? { warmMs } : {}),
  });
  return { starter, logs, launches, stops, clock: () => now, setUp: (fn) => { up = fn; }, advance: (ms) => { now += ms; } };
}

test('a slow cold start (CDP after 30 s, past the old 20 s limit) is waited on, not failed or killed', async () => {
  const h = harness({ readyAt: 30_000 });
  // The warm-up and the first action ask at the same moment: one Chrome, one start.
  await Promise.all([h.starter.ensure(), h.starter.ensure()]);
  assert.equal(h.launches.length, 1);
  assert.equal(h.stops.length, 1, 'only the stale-profile cleanup before the one launch');
  assert.ok(h.clock() >= 30_000 && h.clock() < 31_000);
  assert.ok(h.logs.some((line) => /Chrome for bot_fixture ready in 30\d{3} ms \(cold start\)/.test(line)), h.logs.join('\n'));
});

test('a Chrome that is still within its startup window is waited on instead of being stopped and restarted', async () => {
  const h = harness({ readyAt: 5_000 });
  await h.starter.ensure();
  // CDP stops answering briefly (Chrome busy) 10 s after launch, well inside the startup window.
  h.advance(5_000);
  let answers = 0;
  h.setUp(() => ++answers > 3);
  await h.starter.ensure();
  assert.equal(h.launches.length, 1, 'no second Chrome');
  assert.equal(h.stops.length, 1, 'the starting Chrome was never stopped');
  assert.ok(h.logs.some((line) => /still starting .*waiting for it instead of restarting it/.test(line)), h.logs.join('\n'));
});

test('a crashing Chrome fails fast with its exit code and last output, and the diagnostics are logged', async () => {
  const h = harness({ exitAt: 400, exitCode: 1, stderr: '[1:1:ERROR] something\nMissing X server or $DISPLAY\n' });
  await assert.rejects(h.starter.ensure(), (error) => {
    assert.equal(error.message, 'Chrome exited (code 1): Missing X server or $DISPLAY.');
    return true;
  });
  assert.ok(h.clock() < 1_000, `failed after ${h.clock()} ms instead of waiting out the startup window`);
  assert.ok(h.logs.some((line) => /exited \(code 1\) after \d+ ms\. Output: .*Missing X server/.test(line)), h.logs.join('\n'));
  // The next call starts a fresh Chrome (the crashed one is gone).
  await assert.rejects(h.starter.ensure());
  assert.equal(h.launches.length, 2);
});

test('a Chrome that never answers fails after the bounded window with a clear message, then restarts on the next call', async () => {
  const h = harness({ stderr: '' });
  await assert.rejects(h.starter.ensure(), /^Error: Chrome did not start within 45 s\.$/);
  assert.ok(h.clock() >= 45_000 && h.clock() < 46_000);
  assert.ok(h.logs.some((line) => /running but DevTools did not answer within 45 s \(pid 4242\)/.test(line)));
  await assert.rejects(h.starter.ensure());
  assert.equal(h.launches.length, 2);
  assert.ok(h.logs.some((line) => /did not answer within \d+ s; restarting it/.test(line)));
});

test('the wait adapts: after a slow first start, later starts get twice that time (at least 20 s, at most 45 s)', async () => {
  const h = harness({ readyAt: 15_000 });
  await h.starter.ensure();
  assert.equal(h.starter.current.window, 45_000, 'cold first start');
  h.launches.at(-1).emit('exit', 0, 'SIGKILL');
  h.setUp(() => false);
  await assert.rejects(h.starter.ensure(), /within 30 s/);
  assert.equal(h.starter.current.window, 30_000);
});

test('a Chrome that died before this call (its exit not yet reported) is replaced, not reported as this call failing', async () => {
  const h = harness({ readyAt: 1_000 });
  await h.starter.ensure();
  // Killed 2 s after it started (inside its startup window): CDP is gone, its exit event arrives a moment later.
  h.advance(1_000);
  const dead = h.launches[0];
  dead.exitAt = h.clock();
  h.setUp(() => h.launches.length === 2);
  await h.starter.ensure();
  assert.equal(h.launches.length, 2, 'a fresh Chrome was started');
  assert.ok(h.logs.some((line) => /exited \(code 1\) before this call; starting it again/.test(line)), h.logs.join('\n'));
});

test('a Chrome whose exit is reported while this call polls DevTools is replaced, not reported as this call failing', async () => {
  const h = harness({ readyAt: 1_000 });
  await h.starter.ensure();
  h.advance(1_000);
  const dead = h.launches[0];
  // Killed by an outside process: DevTools is gone, and its exit event lands during this call's DevTools poll.
  let polls = 0;
  h.setUp(() => {
    if (h.launches.length === 2) return true;
    if (++polls === 2 && !dead.exited) { dead.exited = true; dead.emit('exit', null, 'SIGKILL'); }
    return false;
  });
  await h.starter.ensure();
  assert.equal(h.launches.length, 2, 'a fresh Chrome was started');
  assert.ok(h.logs.some((line) => /exited \(signal SIGKILL\) before this call; starting it again/.test(line)), h.logs.join('\n'));
});

test('Chrome output in diagnostics is redacted', () => {
  const text = redactChromeOutput('GET https://user:pw@example.org/cb?code=abc&state=def#frag token=xyz password: hunter2');
  assert.doesNotMatch(text, /pw@|code=abc|state=def|#frag|xyz|hunter2/);
});
