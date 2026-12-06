// LR-WEB: isolated test account, no provider calls or live data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ seed: 'tests/fixtures/launch-web.seed.mts' });
const db = new Database(server.dbPath);
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const evidence = '.context/launch-web';
fs.mkdirSync(evidence, { recursive: true });
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: theme });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(15000);
    const shot = name => page.screenshot({ path: `${evidence}/${name}-${width}-${theme}.png`, fullPage: true });

    // web-8: use the production document handler, not Vite's development fallback.
    const missing = await page.goto(`${server.api}/not-a-page`);
    assert.equal(missing.status(), 404);
    await page.getByRole('heading', { name: 'Page not found', exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Return to Swarm' }).getAttribute('href'), '/');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await shot('not-found');

    // web-2: empty tasks lead, but a saved workflow and a failed load remain accessible.
    await page.goto(`${server.base}/#tasks`);
    await page.getByRole('heading', { name: 'No tasks yet', exact: true }).waitFor();
    assert.equal(await page.locator('.agent-workflow').isVisible(), false);
    assert.ok((await page.locator('.tasks-empty').boundingBox()).y < 450, 'task empty state leads the phone page');
    await shot('empty-tasks');
    const setupPath = `**/api/bots/${server.fixture.bot.id}/setup`;
    await page.route(setupPath, route => route.fulfill({ json: { manifest: { brief: { workflows: [
      { name: 'Saved workflow', trigger: 'Each morning', steps: ['Read updates'], output: 'Daily summary' },
    ] } } } }));
    await page.reload();
    await page.locator('.workflow-plans__name').getByText('Saved workflow', { exact: true }).waitFor();
    assert.equal(await page.locator('.agent-workflow').isVisible(), true);
    await page.unroute(setupPath);
    await page.route(setupPath, route => route.fulfill({ status: 503, json: { error: 'Unavailable' } }));
    await page.reload();
    await page.getByRole('button', { name: 'Retry workflow', exact: true }).waitFor();
    await page.unroute(setupPath);

    // An empty selected Bot must not hide the selector for another Bot's saved work.
    await page.route('**/api/bots', async route => {
      const response = await route.fetch(), data = await response.json();
      await route.fulfill({ response, json: { ...data, bots: [...data.bots,
        { ...data.bots[0], id: 'empty-bot', name: 'Empty Bot', isPrimary: false },
      ] } });
    });
    await page.route('**/api/bots/empty-bot/setup', route => route.fulfill({ status: 404, json: { error: 'Not found' } }));
    await page.route(setupPath, route => route.fulfill({ json: { manifest: { brief: { workflows: [
      { name: 'Saved workflow', trigger: 'Each morning', steps: ['Read updates'], output: 'Daily summary' },
    ] } } } }));
    await page.reload();
    await page.getByRole('heading', { name: 'No tasks yet', exact: true }).waitFor();
    assert.equal(await page.locator('.workflow-plans').isVisible(), false);
    await page.getByLabel('Workflow for', { exact: true }).selectOption(server.fixture.bot.id);
    await page.locator('.workflow-plans__name').getByText('Saved workflow', { exact: true }).waitFor();
    await page.unroute('**/api/bots');
    await page.unroute('**/api/bots/empty-bot/setup');
    await page.unroute(setupPath);

    // web-3: ordinary users receive actionable copy, with no administrator setup controls.
    await page.goto(`${server.base}/#settings/messaging`);
    await page.getByText('Texting is not available yet. You can chat with your Bots here.', { exact: true }).waitFor();
    await page.locator('summary').filter({ hasText: /^Learn more$/ }).click();
    assert.doesNotMatch(await page.locator('.access-messaging').innerText(), /administrator|server owner|Composio project key|platform admin/);
    await shot('messaging');
    await page.goto(`${server.base}/#settings/keys`);
    await page.getByRole('heading', { name: 'Providers', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Add key', exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('.app-settings__main').innerText(), /Only the server owner|Server defaults/);
    await shot('keys');
    await page.goto(`${server.base}/#settings/vault`);
    await page.getByText('Vault is not available yet', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('.vault-settings').innerText(), /VAULT_MASTER_KEY|administrator|server/);
    await shot('vault');

    // web-4: selection survives hover elsewhere; Diagnostics uses a regular Settings row.
    await page.goto(`${server.base}/#settings/general`);
    const diagnostics = page.getByRole('button', { name: 'Diagnostics', exact: true });
    await diagnostics.waitFor();
    assert.equal(await page.locator('.layout-card').filter({ has: diagnostics }).count(), 1);
    assert.ok((await diagnostics.boundingBox()).height >= 44);
    await diagnostics.click();
    assert.equal(await diagnostics.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('#general-diagnostics').isVisible(), true);
    await diagnostics.click();
    if (width === 1280) {
      const mcp = page.locator('.settings-nav__item').filter({ hasText: 'MCP servers' });
      await mcp.hover();
      const selected = page.locator('.settings-nav__item[aria-current="page"]');
      assert.equal(await selected.innerText(), 'General');
      assert.notEqual(await selected.evaluate(el => getComputedStyle(el).boxShadow), 'none');
      assert.equal(await mcp.evaluate(el => getComputedStyle(el).boxShadow), 'none');
    }
    await shot('general');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log(`PASS web-2, web-3, web-4, web-8: ${width} ${theme}`);
    await context.close();
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  const page = await context.newPage();
  // web-1: exercise the real API and visible board, not just the query helper.
  const put = db.prepare('INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  put.run('waiting', server.fixture.bot.id, 'Review the first task', 'needs_input', '', 1, 1);
  for (let i = 0; i < 205; i++) put.run(`done-${i}`, server.fixture.bot.id, `Finished ${i}`, 'done', '', 2, 2 + i);
  await page.goto(`${server.base}/#tasks`);
  await page.getByText('1 task needs your input', { exact: true }).waitFor();
  await page.locator('.task-filters .is-needs_input').click();
  await page.getByText('Review the first task', { exact: true }).waitFor();
  assert.equal(await page.locator('.sidebar-island__count').innerText(), '1');
  await page.screenshot({ path: `${evidence}/waiting-task.png` });
  console.log('PASS web-1: real badge and board agree beyond 200 completed tasks');

  // Existing owner metadata gates setup guidance without changing auth or permissions.
  db.prepare("INSERT INTO account_roles(user_id,role) VALUES(?,'admin')").run(server.fixture.userId);
  await page.goto(`${server.base}/#settings/vault`);
  await page.getByText('Set VAULT_MASTER_KEY on the server to enable saved logins, cards and notes.', { exact: true }).waitFor();
  await page.goto(`${server.base}/#settings/keys`);
  await page.locator('summary').filter({ hasText: /^Server defaults$/ }).waitFor();
  await page.goto(`${server.base}/#settings/messaging`);
  await page.getByText('Texting is not set up on this server yet. Configure the texting line below.', { exact: true }).waitFor();
  console.log('PASS web-3: owner retains setup guidance and server settings');
  await context.close();
} finally { db.close(); await browser.close(); await server.close(); }
