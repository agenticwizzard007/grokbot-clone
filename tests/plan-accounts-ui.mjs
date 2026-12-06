// S22 web check (PAR-44, PAR-59 web part): the Bot's "Plan account" picker and the Settings, Models plan account list
// at 390 and 1280 wide, on the seeded 'plan-accounts' parity scenario. Checks the exact option copy, that nothing
// leaves the window, that choosing an account saves and stays after a reload, and that with the flag off ('plan'
// scenario) Bot settings has no picker. Screenshots go to .context/plan-accounts-ui.
//   npm run build -w web && node tests/plan-accounts-ui.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/plan-accounts-ui');
fs.mkdirSync(evidence, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

async function startServer(scenario) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-plan-accounts-ui-'));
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

const OPTIONS = ['Default (Claude plan: Main)', 'Claude plan: Main', 'Claude plan: Work'];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
async function open(info, width, fragment = info.fragment) {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: 'light', reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: info.session, url: info.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${info.base}/#${fragment}`, { waitUntil: 'domcontentloaded' });
  return { context, page, errors };
}
const box = async locator => (await locator.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
const inside = (b, width) => b.x >= 0 && b.x + b.width <= width + 1;

const server = await startServer('plan-accounts');
try {
  for (const width of [390, 1280]) {
    const view = `${width}`;
    const { context, page, errors } = await open(server, width);
    try {
      const picker = page.getByTestId('bot-plan-account');
      await picker.waitFor({ timeout: 20000 });
      if ((await picker.locator('label').innerText()).trim() !== 'Plan account') failures.push(`${view}: label`);
      const select = picker.locator('select');
      await select.scrollIntoViewIfNeeded();
      const labels = (await select.locator('option').allInnerTexts()).map(t => t.trim());
      if (JSON.stringify(labels) !== JSON.stringify(OPTIONS)) failures.push(`${view}: options ${JSON.stringify(labels)}`);
      const chosen = await select.evaluate(el => el.options[el.selectedIndex].text);
      if (chosen !== 'Claude plan: Work') failures.push(`${view}: selected ${JSON.stringify(chosen)}`);
      const b = await box(select);
      if (b.height < 44) failures.push(`${view}: picker shorter than 44px`);
      if (!inside(b, width)) failures.push(`${view}: picker leaves the window`);
      await page.screenshot({ path: path.join(evidence, `bot-${view}.png`) });
      // Choosing Main saves, and stays after a reload.
      const saved = page.waitForResponse(r => r.url().includes('/api/cli/accounts/bots/') && r.request().method() === 'PUT');
      await select.selectOption({ label: 'Claude plan: Main' });
      if (!(await saved).ok()) failures.push(`${view}: save failed`);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await picker.waitFor({ timeout: 20000 });
      const after = await picker.locator('select').evaluate(el => el.options[el.selectedIndex].text);
      if (after !== 'Claude plan: Main') failures.push(`${view}: after reload ${JSON.stringify(after)}`);
      await picker.locator('select').selectOption({ label: 'Claude plan: Work' });
      await sleep(300);
      if (errors.length) failures.push(`${view}: page errors ${errors.join(' | ')}`);
    } finally { await context.close(); }

    const settings = await open(server, width, 'settings/subscriptions');
    try {
      const list = settings.page.getByTestId('plan-accounts-claude');
      await list.waitFor({ timeout: 20000 });
      const text = await list.innerText();
      for (const expected of ['Main', 'Work', 'Default', 'Connected', 'Add account']) if (!text.includes(expected)) failures.push(`${view}: settings list lacks ${expected}`);
      const add = list.getByRole('button', { name: 'Add Claude account' });
      await add.scrollIntoViewIfNeeded();
      const a = await box(add);
      if (!(await add.isVisible()) || !inside(a, width)) failures.push(`${view}: Add account not reachable`);
      for (const manage of await list.getByRole('button', { name: /^Manage Claude account/ }).all()) {
        const m = await box(manage);
        if (!inside(m, width)) failures.push(`${view}: Manage leaves the window`);
      }
      await list.scrollIntoViewIfNeeded();
      await settings.page.screenshot({ path: path.join(evidence, `settings-${view}.png`) });
      if (settings.errors.length) failures.push(`${view}: settings page errors ${settings.errors.join(' | ')}`);
    } finally { await settings.context.close(); }
  }
} finally { await server.stop(); }

// Flag off: Bot settings has no picker (the S16 'plan' scenario has one Claude sign-in and the flag off).
const off = await startServer('plan');
try {
  const { context, page } = await open(off, 390);
  try {
    await page.getByTestId('bot-runs-on').waitFor({ timeout: 20000 });
    await sleep(500);
    if (await page.getByTestId('bot-plan-account').count()) failures.push('flag off: picker shown');
  } finally { await context.close(); }
} finally { await off.stop(); }
await browser.close();
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log('plan accounts UI: 390 and 1280 pass; flag off shows no picker');
