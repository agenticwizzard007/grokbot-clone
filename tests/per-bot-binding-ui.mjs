// S16 web check (PAR-59 web part): Bot settings "Runs on" at 390 and 1280 wide, light and dark, on the seeded 'plan'
// parity scenario (tests/fixtures/parity-scenarios/plan.mts). Checks the exact copy (B11.1, B11.2), that nothing
// overflows the window, the clicks ("Switch AI" moves to the choices, choosing API saves, clears the blocked copy and
// stays after a reload), and that with the flag off ('smoke' scenario) Bot settings has no "Runs on".
//   npm run build -w web && node tests/per-bot-binding-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/per-bot-binding-ui');
fs.mkdirSync(evidence, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

async function startServer(scenario) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-binding-ui-'));
  const infoFile = path.join(temp, 'info.json');
  const logs = [];
  const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', infoFile, '--scenario', scenario],
    { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => logs.push(String(d)));
  const stop = async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(temp, { recursive: true, force: true }); };
  for (let i = 0; i < 1200 && !fs.existsSync(infoFile) && child.exitCode === null; i++) await sleep(100);
  if (!fs.existsSync(infoFile)) { await stop(); throw new Error(`Demo server did not start:\n${logs.join('').slice(-4000)}`); }
  return { ...JSON.parse(fs.readFileSync(infoFile, 'utf8')), stop };
}

const OPTIONS = ['Account default (Claude plan)', 'Claude plan', 'Codex plan', 'API (OpenRouter)'];
const DETAIL = 'Model: Claude Code default. Effort: High.';
const BLOCKED = 'Scout runs on your Claude plan, which is signed out. Sign in again, or switch Scout to another AI.';

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
async function open(info, width, theme, fragment = info.fragment) {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: info.session, url: info.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${info.base}/#${fragment}`, { waitUntil: 'domcontentloaded' });
  return { context, page, errors };
}
const box = async locator => (await locator.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };

const plan = await startServer('plan');
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const view = `${width}-${theme}`;
    const { context, page, errors } = await open(plan, width, theme);
    try {
      const section = page.getByTestId('bot-runs-on');
      await section.waitFor({ timeout: 20000 });
      await page.getByTestId('bot-runs-on-blocked').waitFor({ timeout: 10000 });
      if ((await section.locator('.cfg-field__label').innerText()).trim() !== 'Runs on') failures.push(`${view}: label`);
      const labels = (await section.locator('[role="radio"]').allInnerTexts()).map(t => t.trim());
      if (JSON.stringify(labels) !== JSON.stringify(OPTIONS)) failures.push(`${view}: options ${JSON.stringify(labels)}`);
      const checked = await section.locator('[role="radio"][aria-checked="true"]').innerText();
      if (checked.trim() !== 'Claude plan') failures.push(`${view}: checked ${JSON.stringify(checked)}`);
      const detail = (await page.getByTestId('bot-runs-on-detail').innerText()).trim();
      if (detail !== DETAIL) failures.push(`${view}: detail ${JSON.stringify(detail)}`);
      const blocked = (await section.locator('.bot-runs-on__blocked-text').innerText()).trim();
      if (blocked !== BLOCKED) failures.push(`${view}: blocked ${JSON.stringify(blocked)}`);
      for (const name of ['Sign in', 'Switch AI']) {
        const button = section.getByRole('button', { name, exact: true });
        await button.scrollIntoViewIfNeeded();
        if (!(await button.isVisible())) failures.push(`${view}: ${name} not visible`);
        const b = await box(button);
        if (b.height < 32) failures.push(`${view}: ${name} is shorter than 32px`);
        if (b.x < 0 || b.x + b.width > width + 1) failures.push(`${view}: ${name} leaves the window`);
      }
      for (const option of await section.locator('[role="radio"]').all()) {
        const b = await box(option);
        if (b.height < 44) failures.push(`${view}: an option is shorter than 44px`);
        if (b.x < 0 || b.x + b.width > width + 1) failures.push(`${view}: an option leaves the window`);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 1) failures.push(`${view}: page overflows by ${overflow}px`);
      const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
      if (dark !== (theme === 'dark')) failures.push(`${view}: color scheme is not ${theme}`);
      if (errors.length) failures.push(`${view}: page errors ${errors.join('; ')}`);
      await section.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(evidence, `plan-${view}.png`) });
      console.log(`ok ${view}: copy, buttons and layout`);
    } finally { await context.close(); }
  }

  // Clicks at phone width: Switch AI moves focus to the choices; choosing API saves and clears the blocked copy.
  {
    const { context, page } = await open(plan, 390, 'light');
    try {
      const section = page.getByTestId('bot-runs-on');
      await page.getByTestId('bot-runs-on-blocked').waitFor({ timeout: 20000 });
      await section.getByRole('button', { name: 'Switch AI', exact: true }).click();
      const focused = await page.evaluate(() => document.activeElement?.getAttribute('role') === 'radio' ? document.activeElement.textContent : null);
      if (focused !== 'Codex plan') failures.push(`switch: focus on ${JSON.stringify(focused)}`);
      await section.getByRole('radio', { name: 'API (OpenRouter)' }).click();
      await page.getByTestId('bot-runs-on-blocked').waitFor({ state: 'detached', timeout: 10000 });
      assert.equal(await section.getByRole('radio', { name: 'API (OpenRouter)' }).getAttribute('aria-checked'), 'true');
      const detail = (await page.getByTestId('bot-runs-on-detail').innerText()).trim();
      if (!/^Model: .+\. Effort: High\.$/.test(detail) || detail === DETAIL) failures.push(`api: detail ${JSON.stringify(detail)}`);
      await page.screenshot({ path: path.join(evidence, 'plan-390-light-api.png') });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await section.waitFor({ timeout: 20000 });
      await page.waitForFunction(() => document.querySelector('[data-testid="bot-runs-on"] [role="radio"][aria-checked="true"]')?.textContent === 'API (OpenRouter)', null, { timeout: 10000 });
      if (await page.getByTestId('bot-runs-on-blocked').count()) failures.push('api: blocked copy came back after a reload');
      // Back to the account default: the Claude plan is still signed out, so B11.2 shows again.
      await section.getByRole('radio', { name: 'Account default (Claude plan)' }).click();
      await page.getByTestId('bot-runs-on-blocked').waitFor({ timeout: 10000 });
      console.log('ok clicks: Switch AI, choose API, reload, account default');
    } finally { await context.close(); }
  }
} finally { await plan.stop(); }

// Flag off (the smoke scenario does not turn it on): Bot settings has no "Runs on".
const smoke = await startServer('smoke');
try {
  const fragment = `${smoke.fragment}/settings/general`;
  for (const width of [390, 1280]) {
    const { context, page } = await open(smoke, width, 'light', fragment);
    try {
      await page.locator('#cfg-name').waitFor({ timeout: 20000 });
      await sleep(500);
      if (await page.getByTestId('bot-runs-on').count()) failures.push(`flag off ${width}: Runs on is shown`);
      if (await page.getByText('Runs on', { exact: true }).count()) failures.push(`flag off ${width}: Runs on text is shown`);
      console.log(`ok flag off ${width}: no Runs on`);
    } finally { await context.close(); }
  }
} finally { await smoke.stop(); await browser.close(); }

if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`Per-bot binding UI check passed. Screenshots: ${path.relative(root, evidence)}`);
