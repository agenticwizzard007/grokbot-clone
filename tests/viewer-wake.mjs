// Built-UI regression check: opening or watching the computer never wakes it (only a Bot using it
// does), and the viewer follows the computer's status events as a Bot wakes it. No VM, provider,
// or live account is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { ByteQueue, browserHandshake, serverInit } from '../server/dist/computers/rfb.js';

const port = await new Promise(resolve => {
  const server = http.createServer().listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: new URL('../web', import.meta.url), stdio: 'pipe',
});
let logs = '', browser, desktop;
vite.stdout.on('data', d => { logs += d; });
vite.stderr.on('data', d => { logs += d; });
const origin = `http://127.0.0.1:${port}`;
async function until(fn) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out: ${logs}`);
}
const bot = { id: 'wake-bot', name: 'Quinn', label: 'Your primary bot', description: '', instructions: '', avatarShape: 'blob', avatarColor: 'blue', mode: 'personal', isPrimary: true, pinned: true, effort: 'medium', model: null, voice: 'ara', voiceSpeed: 1, voiceLanguage: 'auto', generation: 1, unread: 0, lastPreview: '', lastActivityAt: Date.now(), createdAt: Date.now() };
try {
  await until(() => fetch(origin).then(r => r.ok, () => false));
  desktop = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => desktop.once('listening', resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const scenario of [
    { provider: 'cloudvm', status: 'suspended' },
    { provider: 'cloudvm', status: 'suspended', backgroundWake: true },
    { provider: 'orgo', status: 'stopped', intermediate: true },
    { provider: 'cloudvm', status: 'absent', fail: true },
    { provider: 'local', status: 'absent' },
    { provider: 'cloudvm', status: 'running', visibility: true },
    { provider: 'cloudvm', status: 'running', visibility: true, control: true },
    { provider: 'cloudvm', status: 'running', preparing: true },
    { provider: 'cloudvm', status: 'running', browserClosed: true },
  ]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
    await page.addInitScript(socketURL => {
      window.testVisibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.testVisibility });
      // Keep native WebSocket properties (noVNC validates them), but use the local test desktop.
      window.WebSocket = new Proxy(window.WebSocket, {
        construct(Target, args) {
          if (String(args[0]).includes('/screen?')) args[0] = socketURL;
          return Reflect.construct(Target, args);
        },
      });
      window.EventSource = class {
        static CLOSED = 2;
        readyState = 1;
        constructor() { window.testEvents = this; queueMicrotask(() => this.onopen?.()); }
        close() { this.readyState = 2; }
      };
    }, `ws://127.0.0.1:${desktop.address().port}`);
    // Complete the real RFB handshake without a VM or a frame encoder.
    let opened = 0, closed = 0;
    const screenReady = [];
    const connect = socket => {
      opened++;
      const queue = new ByteQueue();
      socket.on('message', data => queue.push(Buffer.from(data)));
      socket.on('close', () => { closed++; queue.close(new Error('closed')); });
      const ready = () => browserHandshake(queue, data => socket.send(data), serverInit(1920, 1080, 'Test desktop')).catch(() => {});
      if (scenario.preparing) screenReady.push(ready); else ready();
    };
    desktop.on('connection', connect);
    let requests = 0, screenshots = 0;
    const pending = [];
    // The Bot's own browser is open on the VM, except where it closed while idle.
    const computer = { provider: scenario.provider, status: scenario.status, screens: scenario.browserClosed ? [] : [{ botId: bot.id, screenId: 'browser' }], error: null };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      if (path === '/api/auth/me') body = { user: { id: 'wake-user', name: 'Alex', email: 'wake@example.com' } };
      else if (path === '/api/bots') body = { bots: [bot], live: [] };
      else if (path.endsWith('/rows')) body = { generation: 1, rows: [] };
      else if (path.endsWith('/coworker-setups')) body = { setups: [] };
      else if (path.endsWith('/routines')) body = { routines: [] };
      else if (path.endsWith('/tasks')) body = { tasks: [] };
      else if (path === '/api/voice/options') body = { voices: [], languages: [], speeds: [], configured: false };
      else if (path === '/api/computer') body = { computer };
      else if (path.endsWith('/screenshot')) { screenshots++; return route.fulfill({ status: 204 }); }
      else if (path === '/api/computer/ensure') {
        requests++;
        return new Promise(resolve => pending.push(async (body, status = 200) => {
          await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
          resolve();
        }));
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(origin);
    if (scenario.visibility) {
      // The chat no longer shows a computer thumbnail: an unattended screen is never captured at all.
      await page.locator('.composer__input').waitFor();
      await page.waitForTimeout(4300);
      assert.equal(screenshots, 0, 'an unattended screen is never captured');
    }
    // Paper v3: Open computer lives in the chat header's Bot menu.
    await page.locator('.chat__pill').click();
    await page.getByRole('menuitem', { name: 'Open computer', exact: true }).click();
    const viewer = page.getByRole('dialog', { name: "Quinn's computer" });
    await viewer.waitFor();
    // R2F-011: the viewer header links to Computer settings for every provider and state.
    assert.equal(await viewer.getByRole('button', { name: 'Computer settings', exact: true }).count(), 1, `${scenario.provider}/${scenario.status}: one Computer settings button`);
    if (scenario.preparing) {
      await until(() => screenReady.length === 1);
      await viewer.getByRole('status').getByText('Starting the computer', { exact: true }).waitFor();
      await viewer.getByText('Getting Chrome ready…', { exact: true }).waitFor();
      assert.equal(await viewer.getByRole('button', { name: 'Take control' }).count(), 0, 'controls wait for browser readiness');
      const orbit = viewer.locator('.viewer__wake-orbit');
      assert.equal(await orbit.evaluate(el => getComputedStyle(el, '::before').animationName), 'viewer-wake-spin');
      if (process.env.WAKE_SCREENSHOT) await page.screenshot({ path: process.env.WAKE_SCREENSHOT, animations: 'disabled' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await orbit.evaluate(el => getComputedStyle(el, '::before').animationName), 'none');
      void screenReady.shift()();
      await viewer.locator('.viewer__overlay').waitFor({ state: 'hidden' });
      await viewer.getByRole('button', { name: 'Take control' }).waitFor();
      assert.equal(requests, 0, 'an awake VM only needs browser preparation');
    } else if (scenario.visibility) {
      await until(() => opened === 1);
      await viewer.locator('.viewer__overlay').waitFor({ state: 'hidden' });
      let connectionsBeforeHide = 1;
      if (scenario.control) {
        await viewer.getByRole('button', { name: 'Take control' }).click();
        connectionsBeforeHide++;
        await until(() => opened === connectionsBeforeHide && closed === 1);
        await viewer.locator('.viewer__overlay').waitFor({ state: 'hidden' });
      }
      const visibility = state => page.evaluate(state => {
        window.testVisibility = state;
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
      await visibility('hidden');
      await until(() => closed === connectionsBeforeHide);
      assert.equal(screenshots, 0, 'a hidden viewer must not fall back to thumbnail capture');
      computer.status = 'suspended';
      await page.evaluate(state => window.testEvents.onmessage({ data: JSON.stringify({ type: 'computer', state }) }), computer);
      assert.equal(requests, 0, 'a background viewer must not wake an idle VM');
      await visibility('visible');
      await viewer.getByText('The computer is asleep. It wakes when Quinn uses it.', { exact: true }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(requests, 0, 'returning to a sleeping VM does not wake it');
      // A Bot wakes it: the viewer reconnects on the status event.
      computer.status = 'running';
      await page.evaluate(state => window.testEvents.onmessage({ data: JSON.stringify({ type: 'computer', state }) }), computer);
      await until(() => opened === connectionsBeforeHide + 1);
      await viewer.locator('.viewer__overlay').waitFor({ state: 'hidden' });
      await viewer.getByRole('button', { name: 'Close computer' }).click();
      await until(() => closed === connectionsBeforeHide + 1);
      assert.equal(screenshots, 0, 'closing the viewer does not start thumbnail capture');
      assert.equal(requests, 0, 'the viewer never wakes the computer');
    } else if (scenario.browserClosed) {
      // An awake VM whose Bot browser closed while idle: say so; watching never opens it.
      await viewer.getByText("Quinn's browser is closed to save memory. It opens again when Quinn uses it, with its logins kept.", { exact: true }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(opened, 0, 'no screen connection for a closed browser');
      assert.equal(requests, 0, 'no wake request');
    } else if (scenario.provider === 'local') {
      await viewer.getByRole('button', { name: 'Connect your PC' }).waitFor();
      assert.equal(requests, 0, 'local companions cannot be woken as cloud VMs');
      await viewer.getByRole('button', { name: 'Computer settings', exact: true }).click();
      await viewer.waitFor({ state: 'detached' });
      await page.waitForFunction(() => location.hash === '#settings/computer');
    } else {
      // Opening a sleeping computer does not wake it: only a Bot using it does.
      if (scenario.fail) {
        await page.evaluate(state => window.testEvents.onmessage({ data: JSON.stringify({ type: 'computer', state }) }), { ...computer, error: 'Temporary wake failure' });
        await viewer.getByText('Temporary wake failure', { exact: true }).waitFor();
      }
      await viewer.getByText('The computer is asleep. It wakes when Quinn uses it.', { exact: true }).waitFor();
      assert.equal(await viewer.getByRole('button', { name: 'Wake computer' }).count(), 0, 'the viewer offers no wake button');
      await page.waitForTimeout(300);
      assert.equal(requests, 0, 'opening the viewer never calls /api/computer/ensure');
      // A Bot starts using it: the viewer shows the wake progress, then the screen.
      await page.evaluate(state => window.testEvents.onmessage({ data: JSON.stringify({ type: 'computer', state }) }), { ...computer, error: null, status: scenario.intermediate ? 'resuming' : 'starting' });
      await page.locator('.viewer__status').filter({ hasText: "Waking Quinn's computer..." }).waitFor();
      assert.equal(opened, 0, 'the screen waits for the VM readiness event');
      await page.evaluate(state => window.testEvents.onmessage({ data: JSON.stringify({ type: 'computer', state }) }), { ...computer, error: null, status: 'running' });
      await page.locator('.viewer__status').filter({ hasText: 'Awake' }).waitFor();
      await viewer.getByRole('button', { name: 'Take control' }).waitFor();
      assert.equal(requests, 0);
      assert.equal(await viewer.locator('.viewer__err').count(), 0);
    }
    assert.deepEqual(errors, []);
    await page.close();
    desktop.off('connection', connect);
    console.log(`PASS viewer wake: ${scenario.provider}/${scenario.status}${scenario.intermediate ? ', intermediate status' : ''}${scenario.fail ? ', error shown' : ''}${scenario.browserClosed ? ', browser closed while idle' : ''}${scenario.visibility ? `, ${scenario.control ? 'control' : 'watch'} hidden-tab pause/resume and no thumbnail polling` : ''}`);
  }
} finally {
  await browser?.close();
  if (desktop) { for (const socket of desktop.clients) socket.terminate(); desktop.close(); }
  vite.kill();
}
