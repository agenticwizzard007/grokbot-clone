// S4 web check (PAR-51 web part): the plan limit notice and the paused composer notice at 390 and 1280 wide, light
// and dark, on the seeded 'limit' parity scenario (tests/fixtures/parity-scenarios/limit.mts). Checks the exact copy,
// that nothing overflows or covers the thread or the composer, and the clicks: "Continue when it resets" writes the
// B5.4 row and removes the buttons (durably), and "Send anyway" clears the held state while typing keeps B5.5.
//   npm run build -w web && node tests/limit-notice-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/limit-notice-ui');
fs.mkdirSync(evidence, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-limit-ui-'));
const infoFile = path.join(temp, 'info.json');
const logs = [];
const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', infoFile, '--scenario', 'limit'],
  { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [child.stdout, child.stderr]) s.on('data', d => logs.push(String(d)));
const stop = async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(temp, { recursive: true, force: true }); };
for (let i = 0; i < 1200 && !fs.existsSync(infoFile) && child.exitCode === null; i++) await sleep(100);
if (!fs.existsSync(infoFile)) { await stop(); throw new Error(`Demo server did not start:\n${logs.join('').slice(-4000)}`); }
const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
const url = `${info.base}/#${info.fragment}`;

const NOTICE = /^Your Claude plan has reached its 5-hour usage limit\. It resets (at |tomorrow )\d{1,2}:\d{2} [AP]M\.$/;
const PAUSED = /^Claude is paused until (tomorrow )?\d{1,2}:\d{2} [AP]M\. Your message will be sent then\.$/;
const CARRY_ON = /^Scout will carry on (at |tomorrow )\d{1,2}:\d{2} [AP]M, when your Claude limit resets\.$/;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
async function open(width, theme) {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: info.session, url: info.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('limit-notice').waitFor({ timeout: 20000 });
  await page.getByTestId('limit-paused').waitFor({ timeout: 20000 });
  return { context, page, errors };
}
const box = async locator => (await locator.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const view = `${width}-${theme}`;
    const { context, page, errors } = await open(width, theme);
    try {
      const notice = page.getByTestId('limit-notice'), paused = page.getByTestId('limit-paused');
      const text = (await notice.locator('.limit-notice__text').innerText()).trim();
      if (!NOTICE.test(text)) failures.push(`${view}: notice copy ${JSON.stringify(text)}`);
      for (const [id, label] of [['limit-continue', 'Continue when it resets'], ['limit-not-now', 'Not now'], ['limit-send-anyway', 'Send anyway']]) {
        const button = page.getByTestId(id);
        if (!(await button.isVisible())) failures.push(`${view}: ${label} not visible`);
        else if ((await button.innerText()).trim() !== label) failures.push(`${view}: ${id} reads ${JSON.stringify(await button.innerText())}`);
        const b = await box(button);
        if (b.height < 32) failures.push(`${view}: ${label} is shorter than 32px`);
      }
      const pausedText = (await paused.locator('.limit-paused__text').innerText()).trim();
      if (!PAUSED.test(pausedText)) failures.push(`${view}: paused copy ${JSON.stringify(pausedText)}`);
      // Nothing covers the composer or the latest message, and nothing overflows the window.
      const composer = await box(page.locator('.composer').first()), pausedBox = await box(paused);
      const lastBubble = await box(page.locator('.bubble').filter({ hasText: 'Also check the FAQ page.' }).first());
      if (overlaps(pausedBox, composer)) failures.push(`${view}: paused notice covers the composer`);
      if (overlaps(pausedBox, lastBubble)) failures.push(`${view}: paused notice covers the latest message`);
      if (pausedBox.y + pausedBox.height > composer.y + 1) failures.push(`${view}: paused notice is not above the composer`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 1) failures.push(`${view}: page overflows by ${overflow}px`);
      for (const locator of [notice, paused]) {
        const b = await box(locator);
        if (b.x < 0 || b.x + b.width > width + 1) failures.push(`${view}: ${await locator.getAttribute('data-testid')} leaves the window`);
      }
      const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
      if (dark !== (theme === 'dark')) failures.push(`${view}: color scheme is not ${theme}`);
      if (errors.length) failures.push(`${view}: page errors ${errors.join('; ')}`);
      await page.screenshot({ path: path.join(evidence, `limit-${view}.png`) });
      console.log(`ok ${view}: copy, buttons and layout`);
    } finally { await context.close(); }
  }

  // Clicks, at phone width: Send anyway (the server's send is answered locally so no CLI starts), typing, Continue.
  {
    const { context, page } = await open(390, 'light');
    try {
      let sent = 0;
      await page.route('**/api/bots/*/limit/send-anyway', route => { sent++; return route.fulfill({ json: { jobIds: ['job_ui_fixture'] } }); });
      await page.route('**/api/bots/*/limit', async route => {
        const response = await route.fetch();
        const body = await response.json();
        return route.fulfill({ response, json: sent && body.paused ? { ...body, held: 0 } : body });
      });
      await page.getByTestId('limit-send-anyway').click();
      await page.getByTestId('limit-paused').waitFor({ state: 'detached', timeout: 10000 });
      assert.equal(sent, 1, 'one Send anyway request');
      // B5.5 while typing: the paused text shows again, without Send anyway (nothing is held now).
      await page.locator('.composer__input').fill('One more thing.');
      await page.getByTestId('limit-paused').waitFor({ timeout: 10000 });
      if (!PAUSED.test((await page.locator('.limit-paused__text').innerText()).trim())) failures.push('typing: paused copy');
      if (await page.getByTestId('limit-send-anyway').count()) failures.push('typing: Send anyway shown with nothing held');
      await page.locator('.composer__input').fill('');
      await page.unroute('**/api/bots/*/limit');

      await page.getByTestId('limit-continue').click();
      await page.getByTestId('limit-continue').waitFor({ state: 'detached', timeout: 10000 });
      const event = page.locator('.system-event').filter({ hasText: 'will carry on' }).first();
      await event.waitFor({ timeout: 10000 });
      const eventText = (await event.innerText()).trim();
      if (!CARRY_ON.test(eventText)) failures.push(`continue: event row ${JSON.stringify(eventText)}`);
      if (await page.getByTestId('limit-not-now').count()) failures.push('continue: Not now still shown');
      await page.screenshot({ path: path.join(evidence, 'limit-390-light-continued.png') });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('limit-notice').waitFor({ timeout: 20000 });
      await page.locator('.system-event').filter({ hasText: 'will carry on' }).first().waitFor({ timeout: 10000 });
      if (await page.getByTestId('limit-continue').count()) failures.push('continue: buttons came back after a reload');
      assert.equal(await page.locator('.system-event').filter({ hasText: 'will carry on' }).count(), 1, 'one B5.4 row');
      console.log('ok clicks: Send anyway, typing, Continue when it resets');
    } finally { await context.close(); }
  }
} finally { await browser.close(); await stop(); }
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`Limit notice UI check passed. Screenshots: ${path.relative(root, evidence)}`);
