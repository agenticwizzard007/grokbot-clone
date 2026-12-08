// Chat fixes (t205u) part 4: "Chrome did not start" on the cloud VM. The companion's chromeStarter with a fake
// Chrome and a fake clock: a slow cold start is waited on (never killed), a crash fails fast with its reason,
// and every outcome is logged with diagnostics.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { chromeStarter, redactChromeOutput, restoredTab } from '../swarm-companion.mjs';

function harness({ readyAt = Infinity, exitAt = Infinity, exitCode = 1, stderr = '', banner = '', coldMs, warmMs, closing } = {}) {
  let now = 0;
  const logs = [], launches = [], stops = [];
  let up = () => now >= readyAt;
  const starter = chromeStarter({
    label: 'bot_fixture', log: (line) => logs.push(line), clock: () => now,
    sleep: async (ms) => { now += ms; const proc = launches.at(-1); if (proc && !proc.exited && now >= proc.exitAt) { proc.exited = true; proc.stderr.emit('data', Buffer.from(proc.stderrText)); proc.emit('exit', proc.exitCode, null); } },
    cdpUp: async (run) => up(run),
    stop: async () => { stops.push(now); },
    launch: () => {
      const proc = Object.assign(new EventEmitter(), { pid: 4242 + launches.length, stderr: new EventEmitter(), exitAt: now + exitAt, exitCode, stderrText: stderr, exited: false, signals: [] });
      // Stopping by pid: the fake exits at the next tick of the fake clock.
      proc.kill = (signal) => { proc.signals.push(signal); proc.exitAt = Math.min(proc.exitAt, now); };
      if (banner) queueMicrotask(() => proc.stderr.emit('data', Buffer.from(banner)));
      launches.push(proc);
      return proc;
    },
    ...(coldMs ? { coldMs } : {}), ...(warmMs ? { warmMs } : {}), ...(closing ? { closing } : {}),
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
  // It answered at 5 s, so it is a running Chrome that is busy, not one still starting: waited on all the same.
  assert.ok(h.logs.some((line) => /running but not answering \(busy\?\); waiting up to \d+ s for it instead of restarting it/.test(line)), h.logs.join('\n'));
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

test('a running Chrome that stops answering for a while (a busy machine) is waited on, not killed', async () => {
  const h = harness({ readyAt: 1_000 });
  await h.starter.ensure();
  // A minute later, long past its startup window, DevTools is slow for about 2 s (the host is overloaded).
  h.advance(60_000);
  let answers = 0;
  h.setUp(() => ++answers > 8);
  await h.starter.ensure();
  assert.equal(h.launches.length, 1, 'no second Chrome: every tab is kept');
  assert.deepEqual(h.launches[0].signals, [], 'the working Chrome was never signalled');
  assert.equal(h.stops.length, 1, 'only the stale-profile cleanup before the one launch');
  assert.ok(h.logs.some((line) => /running but not answering \(busy\?\); waiting up to 20 s for it instead of restarting it/.test(line)), h.logs.join('\n'));
  assert.ok(h.logs.some((line) => /answers again after \d+ ms/.test(line)), h.logs.join('\n'));
  assert.ok(!h.logs.some((line) => /ready in \d+ ms/.test(line) && h.logs.indexOf(line) > 0), 'a stall is not reported as a new start');
});

test('a running Chrome that stays unreachable for a whole window is stopped by its pid and replaced by that call', async () => {
  const h = harness({ readyAt: 1_000 });
  await h.starter.ensure();
  h.advance(60_000);
  const stalled = h.clock();
  h.setUp(() => h.launches.length === 2);
  await h.starter.ensure();
  assert.equal(h.launches.length, 2, 'a fresh Chrome was started');
  assert.equal(h.launches[0].signals[0], 'SIGTERM', 'the old Chrome was stopped by its own pid before the new one started');
  assert.ok(h.clock() - stalled >= 20_000, `waited a full window first (${h.clock() - stalled} ms)`);
  assert.ok(h.logs.some((line) => /did not answer within 20 s; restarting it/.test(line)), h.logs.join('\n'));
});

test('the DevTools port and browser id come from the Chrome\'s own output', async () => {
  const seen = [];
  const h = harness({ readyAt: 500, banner: '[1:1:ERROR] noise\nDevTools listening on ws://127.0.0.1:41234/devtools/browser/0f1e-2d3c\n' });
  h.setUp((run) => { seen.push(run?.port ?? null); return run?.port === 41234 && h.clock() >= 500; });
  await h.starter.ensure();
  assert.equal(h.starter.port, 41234);
  assert.equal(h.starter.current.browserPath, '/devtools/browser/0f1e-2d3c');
  assert.ok(seen.includes(41234), 'cdpUp was asked about the Chrome it launched');
  assert.ok(h.logs.some((line) => /ready in \d+ ms \(cold start\) \(DevTools port 41234\)/.test(line)), h.logs.join('\n'));
  h.launches[0].emit('exit', null, 'SIGKILL');
  assert.equal(h.starter.port, null, 'no port once that Chrome exited');
});

test('a working Chrome that exits is logged at once, with its exit and last output', async () => {
  const h = harness({ readyAt: 1_000 });
  await h.starter.ensure();
  h.launches[0].stderr.emit('data', Buffer.from('[9:9:FATAL] something broke\n'));
  h.launches[0].emit('exit', 0, null);
  assert.ok(h.logs.some((line) => /exited \(code 0\) while running \(pid 4242\)\. Output: .*something broke/.test(line)), h.logs.join('\n'));
});

test('Chrome output in diagnostics is redacted', () => {
  const text = redactChromeOutput('GET https://user:pw@example.org/cb?code=abc&state=def#frag token=xyz password: hunter2');
  assert.doesNotMatch(text, /pw@|code=abc|state=def|#frag|xyz|hunter2/);
});

test('a Chrome that exits because its screen is being closed is not reported as exiting unexpectedly', async () => {
  let closingNow = false;
  const h = harness({ readyAt: 1_000, closing: () => closingNow });
  await h.starter.ensure();
  closingNow = true;
  h.launches[0].emit('exit', 0, null);
  assert.ok(!h.logs.some((line) => /while running/.test(line)), h.logs.join('\n'));
});

test('after a restart, the restored tab with the Bot\'s last page is chosen over the blank startup tab', () => {
  const list = '- 0: (current) [](about:blank)\n- 1: [Form fixture](http://127.0.0.1:4000/form?ms=4000)\n- 2: [Help](http://127.0.0.1:4000/links)';
  // The page the form was sent from (same origin and path), when the submitted URL itself was not restored.
  assert.deepEqual(restoredTab(list, 'http://127.0.0.1:4000/form?ms=1'), { index: 1, url: 'http://127.0.0.1:4000/form?ms=4000' });
  assert.deepEqual(restoredTab(list, 'http://127.0.0.1:4000/links'), { index: 2, url: 'http://127.0.0.1:4000/links' });
  // Nothing matches: the last restored tab.
  assert.deepEqual(restoredTab(list, 'http://example.org/'), { index: 2, url: 'http://127.0.0.1:4000/links' });
  // The current tab already shows a page, or nothing was restored: keep the current tab.
  assert.equal(restoredTab('- 0: [Help](http://127.0.0.1:4000/links)\n- 1: (current) [Form](http://127.0.0.1:4000/form)', 'http://127.0.0.1:4000/links'), null);
  assert.equal(restoredTab('- 0: (current) [](about:blank)', 'http://127.0.0.1:4000/links'), null);
});
