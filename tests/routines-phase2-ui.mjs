import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const evidence = path.resolve('.context/routines-ui');
fs.mkdirSync(evidence, { recursive: true });
const server = await layoutServer({ seed: 'tests/fixtures/routines-ui.seed.mts', server: 'tests/fixtures/routines-ui-server.mts', allFlags: true });
const db = new Database(server.dbPath);
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const { bot, userId, helper } = server.fixture;
const schedule = () => db.prepare('SELECT schedule,enabled,last_run_at FROM routines WHERE id=?').get('routine-ui');
const before = schedule();
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: 'reduce', colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
    const page = await context.newPage(); page.setDefaultTimeout(20000);
    const errors = [], mutations = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/routines/')) mutations.push(new URL(request.url()).pathname); });
    await page.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.continue() : route.abort());
    const hash = async expected => page.waitForFunction(expected => location.hash === expected, expected);
    try {
      // rout-11: a cold alias resolves to the primary Bot and Back always has a destination.
      await page.goto(`${server.base}/#routines`);
      const tab = page.getByRole('navigation', { name: 'Bot settings sections' }).getByRole('button', { name: 'Routines', exact: true });
      await tab.waitFor(); assert.equal(await tab.getAttribute('aria-current'), 'true');
      const canonical = new URL(page.url()).hash;
      assert.match(canonical, /\/settings\/routines$/);
      assert.equal(await page.title(), `${bot.name} · Routines · Swarm`);
      await page.locator('.shell-back').click();
      await hash(canonical.replace('/settings/routines', ''));
      await page.goto(`${server.base}/#loops`);
      await page.getByRole('heading', { name: 'Loops', exact: true }).waitFor();
      await page.evaluate(() => { location.hash = '#routines'; });
      await tab.waitFor(); await hash(canonical);
      if (width === 1280) assert.equal(await page.locator('.shell-back').getAttribute('aria-label'), 'Back to Loops');
      await page.reload(); await tab.waitFor();
      await page.locator('.shell-back').click(); await hash('#loops');
      await page.goForward(); await hash(canonical); await tab.waitFor();
      await page.keyboard.press('Escape'); await hash('#loops');
      await page.goForward(); await tab.waitFor();

      // rout-12: the first click and keyboard activation toggle a visible chevron and native disclosure.
      const history = page.locator('.routine-history-disclosure'), summary = history.locator(':scope > summary');
      assert.equal(await history.getAttribute('open'), null);
      assert.equal(await summary.locator('svg').isVisible(), true);
      const closedTransform = await summary.locator('svg').evaluate(el => getComputedStyle(el).transform);
      await summary.click();
      assert.equal(await history.getAttribute('open'), '');
      assert.notEqual(await summary.locator('svg').evaluate(el => getComputedStyle(el).transform), closedTransform);
      const rows = history.locator('.work-row'); await rows.first().waitFor();
      const times = await rows.locator('time').evaluateAll(els => els.map(el => ({ text: el.textContent, date: el.dateTime, title: el.title })));
      assert.ok(times.some(time => time.text === '19h ago'));
      assert.ok(times.every(time => time.date && time.title));
      assert.ok(times.every(time => /^(Just now|\d+[mh] ago|Yesterday \d{2}:\d{2}|[A-Z][a-z]{2} \d{1,2}, \d{4} \d{2}:\d{2})$/.test(time.text)));
      assert.equal(await page.locator('.cfg-item--routine details[open]').count(), 0, 'History does not open Manage');
      await summary.focus(); await page.keyboard.press('Space'); assert.equal(await history.getAttribute('open'), null);
      await page.keyboard.press('Enter'); assert.equal(await history.getAttribute('open'), '');
      await page.screenshot({ path: path.join(evidence, `history-${width}-${theme}.png`), fullPage: true });
      await summary.click();

      // rout-14: the real local POST creates kind=test and the fake model's write is retained as a draft.
      const routine = page.locator('.cfg-item--routine').filter({ hasText: 'Daily preview' });
      await routine.getByText('Manage', { exact: true }).click();
      const preview = routine.getByRole('region', { name: 'Daily preview test run' });
      await preview.getByRole('button', { name: 'Test run', exact: true }).waitFor();
      assert.equal(await page.locator('.cfg-item--routine').filter({ hasText: 'Event preview' }).getByRole('button', { name: 'Test run', exact: true }).count(), 0);
      // A refused start remains actionable and never falls through to Run now.
      await page.route('**/api/routines/routine-ui/test-run', route => route.fulfill({ status: 429, json: { error: 'Not run: a run is already active.' } }), { times: 1 });
      await preview.getByRole('button', { name: 'Test run', exact: true }).click();
      await preview.getByRole('alert').filter({ hasText: 'a run is already active' }).waitFor();
      const accepted = page.waitForResponse(response => response.url().endsWith('/routines/routine-ui/test-run') && response.status() === 200);
      await page.route('**/api/deliverables/runs/*', route => route.fulfill({ status: 503, json: { error: 'Test results temporarily unavailable.' } }), { times: 1 });
      await preview.getByRole('button', { name: 'Test run', exact: true }).click();
      const { runId } = await (await accepted).json();
      await preview.getByRole('alert').filter({ hasText: 'temporarily unavailable' }).waitFor();
      await preview.getByRole('button', { name: 'Retry test results' }).click();
      await preview.getByText('Test run: Completed', { exact: true }).waitFor();
      await preview.getByText('Test run: 1 actions were saved as drafts, nothing was sent.', { exact: true }).waitFor();
      await preview.getByText('Draft: send_to_bot', { exact: true }).click();
      await preview.getByText(/Review the local fixture\./).waitFor();
      const detail = await (await context.request.get(`${server.base}/api/deliverables/runs/${runId}`)).json();
      assert.equal(detail.run.kind, 'test'); assert.equal(detail.testDrafts.length, 1);
      assert.deepEqual(schedule(), before, 'test run leaves schedule, enabled and last scheduled run unchanged');
      assert.equal(db.prepare('SELECT count(*) n FROM agent_jobs WHERE bot_id=?').get(helper.id).n, 0, 'no helper request was dispatched');
      assert.ok(mutations.every(url => url === '/api/routines/routine-ui/test-run'), 'never calls Run now');
      await page.screenshot({ path: path.join(evidence, `test-run-${width}-${theme}.png`), fullPage: true });
      // Saved drafts can be reopened from History after leaving Manage.
      await page.reload(); await tab.waitFor(); await page.locator('.routine-history-disclosure > summary').click();
      const testRow = page.locator('.routine-history .work-row').filter({ hasText: 'Test run: 1 actions' }).first();
      await testRow.getByRole('button', { name: 'Run details' }).click();
      await testRow.getByText('Draft: send_to_bot', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      console.log(`PASS rout-11, rout-12, rout-14: ${width} ${theme}`);
    } catch (error) {
      await page.screenshot({ path: path.join(evidence, `failed-${width}-${theme}.png`), fullPage: true });
      throw error;
    } finally { await context.close(); }
  }
  // Off and log omit the capability and results and refuse starts, including persisted test runs.
  const context = await browser.newContext();
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  const runId = db.prepare("SELECT id FROM routine_executions WHERE kind='test' LIMIT 1").get().id;
  for (const mode of ['off', 'log']) {
    db.prepare('INSERT OR REPLACE INTO feature_overrides(user_id,flag,mode,updated_at) VALUES(?,?,?,?)').run(userId, 'routine_test_run', mode, Date.now());
    const settings = await (await context.request.get(`${server.base}/api/bots/${bot.id}/settings`)).json();
    assert.equal(Object.hasOwn(settings, 'routineTestRun'), false);
    assert.equal((await context.request.post(`${server.base}/api/routines/routine-ui/test-run`)).status(), 404);
    const result = await (await context.request.get(`${server.base}/api/deliverables/runs/${runId}`)).json();
    assert.equal(Object.hasOwn(result, 'testDrafts'), false);
    const page = await context.newPage(); await page.goto(`${server.base}/#routines`);
    await page.getByText('Manage', { exact: true }).first().waitFor();
    await page.getByText('Manage', { exact: true }).first().click();
    assert.equal(await page.getByRole('button', { name: 'Test run', exact: true }).count(), 0);
    await page.close(); console.log(`PASS rout-14 flag ${mode}: no Test run control, capability or draft fields`);
  }
  await context.close();
} finally { await browser.close(); db.close(); await server.close(); }
