// Real noVNC in the built app, with local RFB and HTTP fixtures only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { ByteQueue, browserHandshake, serverInit } from '../server/dist/computers/rfb.js';

const port = await new Promise(resolve => {
  const server = http.createServer().listen(0, '127.0.0.1', () => {
    const assigned = server.address().port;
    server.close(() => resolve(assigned));
  });
});
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port)], { cwd: new URL('../web', import.meta.url), stdio: 'pipe' });
let logs = '';
vite.stdout.on('data', d => { logs += d; }); vite.stderr.on('data', d => { logs += d; });
const origin = `http://127.0.0.1:${port}`;
async function until(fn) {
  const end = Date.now() + 12000;
  while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error(`Timed out: ${logs}`);
}
const bot = { id: 'reconnect-bot', name: 'Quinn', label: 'Your primary bot', description: '', instructions: '', avatarShape: 'blob', avatarColor: 'blue', mode: 'personal', isPrimary: true, pinned: true, effort: 'medium', model: null, voice: 'ara', voiceSpeed: 1, voiceLanguage: 'auto', generation: 1, unread: 0, lastPreview: '', lastActivityAt: Date.now(), createdAt: Date.now() };
const pixels = Buffer.alloc(320 * 200 * 4);
for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 40; pixels[i + 1] = 90; pixels[i + 2] = 180; }
const head = Buffer.alloc(16); head.writeUInt16BE(1, 2); head.writeUInt16BE(320, 8); head.writeUInt16BE(200, 10);
const frame = Buffer.concat([head, pixels]);
let browser, desktop;
try {
  await until(() => fetch(origin).then(r => r.ok, () => false));
  desktop = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => desktop.once('listening', resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const scenario of [
    { name: 'web transient and prolonged outage', terminal: null },
    { name: 'web sleep and wake', terminal: 4404 },
    { name: 'web expired session', terminal: 4401 },
    { name: 'Mac native resume', native: 'macOS', terminal: null },
    { name: 'iOS desktop remote off', native: 'iOS', mac: true, terminal: 4403 },
    { name: 'Mac desktop transient', native: 'macOS', mac: true, terminal: null },
    { name: 'web app restart', appRestart: true, terminal: null },
    { name: 'iOS app restart', appRestart: true, native: 'iOS', terminal: null },
    { name: 'web app restart, computer asleep after', appRestart: true, asleepAfter: true, terminal: null },
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ...(scenario.native ? { userAgent: `Mozilla/5.0 AppleWebKit/605.1.15 SwarmNative/1.0 (${scenario.native})` } : {}) });
    page.setDefaultTimeout(12000);
    if (!scenario.native && !scenario.terminal) await page.clock.install();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(socketURL => {
      window.testVisibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.testVisibility });
      window.WebSocket = new Proxy(window.WebSocket, { construct(Target, args) {
        if (String(args[0]).includes('/screen?')) args[0] = socketURL;
        return Reflect.construct(Target, args);
      } });
      // testAppDown: the app server is restarting, so every new stream is refused.
      window.EventSource = class {
        static CLOSED = 2; readyState = 1;
        constructor() { window.testEvents = this; queueMicrotask(() => (window.testAppDown ? this.onerror?.() : this.onopen?.())); }
        close() { this.readyState = 2; }
      };
    }, `ws://127.0.0.1:${desktop.address().port}`);
    let opened = 0, reject = false, stall = false, statusError = false, current;
    const connect = socket => {
      opened++; current = socket;
      if (reject) { socket.close(1013, 'Server restarting'); return; }
      if (stall) return;
      const queue = new ByteQueue();
      socket.on('message', data => queue.push(Buffer.from(data)));
      socket.on('close', () => queue.close(new Error('closed')));
      void browserHandshake(queue, data => socket.send(data), serverInit(320, 200, 'Fixture')).then(() => socket.send(frame)).catch(() => {});
    };
    desktop.on('connection', connect);
    const computer = { provider: 'cloudvm', status: 'running', screens: [{ botId: bot.id, screenId: 'browser' }], error: null };
    const mac = { linked: true, device: { id: 'fixture', name: 'Phone', kind: 'phone', current: true }, mac: { selected: true, paired: true, online: true, name: 'Fixture Mac', stopped: null, controller: null, activity: [] }, cli: { onMac: false, connected: false }, offlinePolicy: 'wait' };
    let wakes = 0, statusReads = 0, holdStatus = null;
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path === '/api/auth/me') body = { user: { id: 'fixture-user', name: 'Alex', email: 'fixture@example.test' } };
      else if (path === '/api/bots') body = { bots: [bot], live: [] };
      else if (path.endsWith('/rows')) body = { generation: 1, rows: [] };
      else if (path.endsWith('/coworker-setups')) body = { setups: [] };
      else if (path.endsWith('/routines')) body = { routines: [] };
      else if (path.endsWith('/tasks')) body = { tasks: [] };
      else if (path === '/api/voice/options') body = { voices: [], languages: [], speeds: [], configured: false };
      else if (path === '/api/mac/status') body = mac;
      else if (path === '/api/mac/runs') body = { bots: [] };
      else if (path === '/api/mac/apps') body = { running: [], installed: [] };
      else if (path === '/api/mac/audit') body = { entries: [] };
      else if (path === '/api/computer') {
        statusReads++;
        if (holdStatus) {
          // A read that is answered late with what was true when it started: the VM was off.
          const held = holdStatus; holdStatus = null; held.started = true;
          await held.promise;
          return route.fulfill({ json: { computer: { ...computer, status: 'suspended' } } });
        }
        if (statusError) return route.fulfill({ status: 503, json: { error: 'Restarting' } });
        body = { computer };
      } else if (path === '/api/computer/ensure') wakes++;
      await route.fulfill({ json: body });
    });
    await page.goto(`${origin}${scenario.mac ? '/#settings/mac' : ''}`);
    if (!scenario.mac) {
      await page.locator('.chat__pill').click();
      await page.getByRole('menuitem', { name: 'Open computer', exact: true }).click();
    }
    const viewer = page.locator(scenario.mac ? '.mac-screen' : '.viewer');
    const liveCanvas = viewer.locator('.live-screen__live canvas');
    const readPixel = locator => locator.evaluate(c => [...c.getContext('2d').getImageData(0, 0, 1, 1).data]);
    await until(async () => await liveCanvas.count() === 1 && (await readPixel(liveCanvas))[0] === 40);
    assert.equal(opened, 1);
    if (scenario.appRestart) {
      // CB-C2 F2: the app server restarts. The viewer keeps the frame with Reconnecting... and never
      // shows the asleep or browser closed panel, even while the computer has not reported yet.
      await page.evaluate(() => {
        window.__panels = 0;
        window.__panelTimer = setInterval(() => { if (document.querySelector('.viewer__overlay')) window.__panels++; }, 25);
      });
      reject = true; statusError = true;
      await page.evaluate(() => { window.testAppDown = true; window.testEvents.onerror?.(); });
      current.close(1012, 'Server restart');
      const frozen = viewer.locator('.live-screen__frame canvas');
      const chip = viewer.locator('.live-screen__chip', { hasText: 'Reconnecting...' });
      await chip.waitFor();
      await frozen.waitFor();
      assert.deepEqual(await readPixel(frozen), [40, 90, 180, 255], 'last frame kept during the restart');
      await page.waitForTimeout(2500);
      if (scenario.asleepAfter) {
        // CB-C2 Minor 5: the VM went to sleep during the restart. The first status after the reconnect
        // says so: the hold ends at once instead of showing the old frame with an asleep chip for 30 s.
        computer.status = 'suspended'; computer.screens = []; statusError = false;
        const upAt = Date.now();
        await page.evaluate(() => { window.testAppDown = false; });
        await viewer.locator('.viewer__overlay--asleep').waitFor();
        const shownAfter = Date.now() - upAt;
        await until(async () => await frozen.count() === 0);
        assert.ok(shownAfter < 12_000, `asleep panel within the reconnect backoff, not the 30 s hold (${shownAfter} ms)`);
        assert.equal(await chip.count(), 0, 'no Reconnecting... chip over the asleep panel');
        assert.equal(await viewer.locator('.live-screen__chip').count(), 0, 'no chip at all');
        await page.evaluate(() => clearInterval(window.__panelTimer));
        assert.equal(wakes, 0);
        assert.deepEqual(errors, []);
        await page.close(); desktop.off('connection', connect);
        console.log(`PASS ${scenario.name}: asleep panel ${shownAfter} ms after the app is back, old frame dropped`);
        continue;
      }
      // Back up, but the computer's companion has not reported its open browsers yet.
      computer.screens = []; statusError = false;
      await page.evaluate(() => { window.testAppDown = false; });
      await page.waitForTimeout(4000);
      assert.equal(await chip.count(), 1, 'still Reconnecting... while the computer reports');
      assert.deepEqual(await readPixel(frozen), [40, 90, 180, 255], 'frame kept while the computer reports');
      // The companion reports: the screen comes back on its own.
      computer.screens = [{ botId: bot.id, screenId: 'browser' }]; reject = false;
      await page.evaluate(state => window.testEvents.onmessage?.({ data: JSON.stringify({ type: 'computer', state }) }), computer);
      await until(async () => await liveCanvas.count() === 1 && await frozen.count() === 0 && (await readPixel(liveCanvas))[0] === 40);
      assert.equal(await chip.count(), 0, 'Reconnecting... clears on reconnect');
      assert.equal(await page.evaluate(() => { clearInterval(window.__panelTimer); return window.__panels; }), 0, 'no asleep, closed or loading panel at any point');
      assert.equal(wakes, 0);
      assert.deepEqual(errors, []);
      await page.close(); desktop.off('connection', connect);
      console.log(`PASS ${scenario.name}: frame and Reconnecting... through an app restart, no asleep panel, live again on its own`);
      continue;
    }
    reject = true;
    if (scenario.terminal === 4401) statusError = true;
    if (scenario.terminal === 4404) computer.status = 'suspended';
    if (scenario.terminal === 4403) mac.mac.stopped = { by: 'mac', at: Date.now() };
    current.close(scenario.terminal ?? 1012, 'Fixture drop');
    const frozen = viewer.locator('.live-screen__frame canvas');
    if (scenario.terminal === 4404) {
      // Asleep: the stale frame goes, and the asleep panel is opaque over the stage.
      await viewer.locator('.viewer__overlay--asleep').waitFor();
      await until(async () => await frozen.count() === 0);
      assert.notEqual(await viewer.locator('.viewer__overlay--asleep').evaluate(e => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)');
    } else {
      await frozen.waitFor();
      assert.deepEqual(await readPixel(frozen), [40, 90, 180, 255], 'last frame pixels retained');
    }
    assert.equal(await viewer.getByRole('button', { name: 'Reconnect', exact: true }).count(), 0, 'no immediate manual button');
    if (scenario.terminal) {
      const message = scenario.terminal === 4404 ? 'The computer is asleep. It wakes when Quinn uses it.' : scenario.terminal === 4403 ? 'Remote control is off. Connect this Mac to see the screen.' : 'Sign in again to see the screen.';
      await viewer.getByText(message, { exact: true }).waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('swarm:resume')));
      await page.waitForTimeout(1100);
      assert.equal(opened, 1, 'terminal close waits without opening more sockets');
      reject = false; statusError = false; computer.status = 'running'; mac.mac.stopped = null;
      // Status polling alone recovers without a click or a focus event.
      await until(() => opened >= 2);
    } else {
      await viewer.getByText('Reconnecting...', { exact: true }).waitFor();
      await until(() => opened >= 3);
      assert.deepEqual(await readPixel(frozen), [40, 90, 180, 255], 'failed attempts do not replace the last frame');
      if (!scenario.native) {
        await page.clock.fastForward(61000);
        await viewer.getByRole('button', { name: 'Reconnect', exact: true }).waitFor();
        const before = opened;
        await page.clock.runFor(11000);
        await until(() => opened > before);
        assert.ok(opened > before, 'background retries continue after the button appears');
      }
      reject = false;
      if (scenario.native) await page.evaluate(() => window.dispatchEvent(new Event('swarm:resume')));
      else {
        // The attempt that just failed set the next one 8 to 10 s out: focus and online wait for it.
        const beforeFocus = opened;
        await page.evaluate(() => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online')); });
        await page.waitForTimeout(500);
        assert.equal(opened, beforeFocus, 'focus and online respect the backoff');
        // Coming back to the tab is a user return and skips it.
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      }
    }
    await until(async () => await liveCanvas.count() === 1 && (await readPixel(liveCanvas))[0] === 40);
    assert.equal(await frozen.count(), 0, 'successful connection replaces the frozen frame');
    assert.equal(await viewer.getByRole('button', { name: 'Reconnect', exact: true }).count(), 0);
    const connectedLive = async () => until(async () => await liveCanvas.count() === 1 && await frozen.count() === 0 && (await readPixel(liveCanvas))[0] === 40);
    const returnNow = () => page.evaluate(native => native ? window.dispatchEvent(new Event('swarm:resume')) : document.dispatchEvent(new Event('visibilitychange')), !!scenario.native);
    if (scenario.terminal) {
      const beforeCleanClose = opened;
      const droppedAt = Date.now();
      current.close(1000, 'Clean transient drop');
      await until(() => opened > beforeCleanClose);
      assert.ok(Date.now() - droppedAt < 1500, 'a fresh ready status after a terminal close starts the backoff over');
    } else {
      // A server that accepts and then closes at once must not reset the backoff.
      const beforeQuickDrop = opened;
      current.close(1011, 'Accepted then failed');
      await page.waitForTimeout(1000);
      assert.equal(opened, beforeQuickDrop, 'a drop right after connecting keeps the backoff');
      await returnNow();
      await connectedLive();
    }
    if (!scenario.native && !scenario.terminal) {
      const readsWhileLive = statusReads;
      await page.clock.runFor(11000);
      assert.equal(statusReads, readsWhileLive, 'no status polling while the screen is live');
      const beforeCleanClose = opened;
      const droppedAt = Date.now();
      current.close(1000, 'Clean transient drop');
      await until(() => opened > beforeCleanClose);
      assert.ok(Date.now() - droppedAt < 1500, 'ten connected seconds reset the backoff');
      await connectedLive();

      // A status read that started before a reconnect must not end the healthy session.
      let release;
      holdStatus = { promise: new Promise(resolve => { release = resolve; }), started: false };
      const held = holdStatus;
      current.close(1012, 'Drop while a read starts');
      await until(() => held.started);
      await returnNow();
      await connectedLive();
      const afterReconnect = opened;
      release();
      await page.waitForTimeout(400);
      assert.equal(await liveCanvas.count(), 1, 'stale status read ignored');
      assert.equal(await viewer.locator('.viewer__overlay--asleep').count(), 0, 'stale status was not written to the store');
      assert.equal(await viewer.getByText('Reconnecting...', { exact: true }).count(), 0);
      assert.equal(opened, afterReconnect);

      // Take control reconnects in the other mode and keeps the frame on screen meanwhile.
      stall = true;
      const beforeControl = opened;
      await viewer.getByRole('button', { name: 'Take control', exact: true }).click();
      await until(() => opened > beforeControl);
      await frozen.waitFor();
      assert.deepEqual(await readPixel(frozen), [40, 90, 180, 255], 'mode switch keeps the last frame');
      assert.equal(await viewer.locator('.viewer__overlay').count(), 0, 'no loading panel over the kept frame');
      await viewer.getByText('Connecting...', { exact: true }).waitFor();
      stall = false;
      current.close(1012, 'Unstall');
      await returnNow();
      await connectedLive();
      await viewer.getByText("You're in control").waitFor();
    }
    assert.equal(wakes, 0);
    assert.deepEqual(errors, []);
    await page.close(); desktop.off('connection', connect);
    console.log(`PASS ${scenario.name}: automatic recovery, frame retention, terminal policy and cleanup`);
  }
} finally {
  await browser?.close();
  if (desktop) { for (const socket of desktop.clients) socket.terminate(); desktop.close(); }
  vite.kill();
}
