// LR waits-1: real account preference, native payload, search and pending-items link, with all flags on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
const evidence = path.resolve('.context/notification-preferences-ui');
fs.mkdirSync(evidence, { recursive: true });
async function server(mode = 'on') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-notification-ui-'));
  const infoFile = path.join(temp, 'info.json');
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', NODE_OPTIONS: '' };
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/notification-preferences-server.mts', infoFile, mode], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(String(data)));
  const stop = async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
    fs.rmSync(temp, { recursive: true, force: true });
  };
  for (let i = 0; i < 600 && !fs.existsSync(infoFile) && child.exitCode === null; i++) await new Promise(resolve => setTimeout(resolve, 100));
  if (!fs.existsSync(infoFile)) { await stop(); throw new Error(`Fixture failed: ${logs.join('').slice(-2000)}`); }
  return { ...JSON.parse(fs.readFileSync(infoFile, 'utf8')), stop };
}
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const on = await server();
let views = 0;
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: on.session, url: on.base }]);
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(String(error)));
    // Each view starts from the same saved account choice, through the real API.
    assert.equal((await context.request.patch(`${on.base}/api/account/preferences`, { data: { needsYouNotifications: true } })).status(), 200);
    await page.goto(`${on.base}/#settings`);
    await page.getByRole('searchbox', { name: 'Search settings' }).fill('notif');
    await page.getByRole('button', { name: 'General', exact: true }).click();
    const toggle = page.getByRole('switch', { name: 'Needs-you notifications' });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Needs-you notifications"]')?.getAttribute('aria-checked') === 'false');
    let needs = await (await context.request.get(`${on.base}/api/needs-you`)).json();
    assert.equal(needs.nativeNotifications, 'off'); assert.equal(needs.items.length, 1);
    await page.reload(); await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'preference survives reload');
    await page.screenshot({ path: path.join(evidence, `settings-${width}-${theme}.png`), fullPage: true });
    const box = await toggle.boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= width);
    if (width === 390 && theme === 'light') {
      await page.route('**/api/account/preferences', async route => route.request().method() === 'PATCH'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"test save failure"}' }) : route.continue());
      await toggle.click(); await page.getByRole('alert').filter({ hasText: 'Could not save notification settings' }).waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'failed save preserves the saved choice');
      await page.unroute('**/api/account/preferences');
    }
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Needs-you notifications"]')?.getAttribute('aria-checked') === 'true');
    needs = await (await context.request.get(`${on.base}/api/needs-you`)).json(); assert.equal(needs.nativeNotifications, 'on');
    await page.getByRole('button', { name: 'View items needing you' }).click();
    await page.getByText('Review this pending question?', { exact: true }).waitFor();
    assert.equal(await page.locator('.task-filter.is-needs_input').getAttribute('aria-pressed'), 'true');
    await page.screenshot({ path: path.join(evidence, `needs-input-${width}-${theme}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await context.close(); views++; console.log(`PASS notifications ${width}-${theme}: search, toggle, persistence, native response, Needs input`);
  }
  const off = await server('off');
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addCookies([{ name: 'swarm_session', value: off.session, url: off.base }]);
    const page = await context.newPage();
    await page.goto(`${off.base}/#settings/general`);
    await page.getByRole('searchbox', { name: 'Search settings' }).fill('notif');
    await page.getByText('No settings match', { exact: false }).waitFor();
    assert.equal(await page.getByRole('switch', { name: 'Needs-you notifications' }).count(), 0);
    const needs = await (await context.request.get(`${off.base}/api/needs-you`)).json();
    assert.ok(!('nativeNotifications' in needs));
    await context.close(); console.log('PASS notifications flag-off: unchanged search and needs-you payload');
  } finally { await off.stop(); }
} finally { await browser.close(); await on.stop(); }
assert.equal(views, 4);
