import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { dashboardLaunchServer } from './fixtures/dashboard-launch.mjs';
import { inspectAlignment } from '../layout-alignment-ui.mjs';
import { inspectDashboardPolish } from './dashboard-polish-guards.mjs';

export async function runDashboardLaunch({ output = path.resolve('.context/ui-custom/fix-dash-3-launch/after'), views = [[320,'light'],[390,'light'],[500,'light'],[1280,'light'],[390,'dark'],[1280,'dark']], before = false, root = process.cwd() } = {}) {
  fs.mkdirSync(output, { recursive: true });
  const server = await dashboardLaunchServer({ root }), checks = [], screenshots = [], axe = [];
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const check = label => { checks.push(label); console.log(`PASS ${label}`); };
  let page;
  try {
    for (const [width, theme] of views) {
      const { context, request } = await server.context(browser, width, theme), height = width <= 760 ? 844 : 720;
      const tag = `${width}x${height}-${theme}`;
      page = await context.newPage(); page.setDefaultTimeout(15000);
      const manager = async () => { await page.goto(`${server.base}/#dashboards`); await page.locator('.dashboards-manager').waitFor(); };
      const capture = async (state, selector = '.dashboard-page', audit = true) => {
        await page.evaluate(() => document.fonts.ready);
        const file = path.join(output, `${state}-${tag}.png`); await page.screenshot({ path: file, animations: 'disabled' }); screenshots.push(file);
        if (before || !audit) return;
        assert.doesNotMatch(await page.locator('body').innerText(), /mock|Fixture|PRIVATE|QA-|undefined|null|\[object|[\u2013\u2014]/i, `${state}: clean visible text`);
        assert.deepEqual(await page.evaluate(inspectAlignment, { selector, requirePage: !selector.includes('sidebar') }), [], `${state}: alignment`);
        assert.deepEqual(await page.evaluate(inspectDashboardPolish), [], `${state}: polish`);
        const typography = await page.locator(selector).evaluateAll(roots => roots.flatMap(root => [...root.querySelectorAll('p,label,button,input,textarea,[role=radio]')]
          .filter(el => el.checkVisibility() && el.textContent.trim() && !el.closest('.sr-only, .dashboard-sr-only'))
          .filter(el => parseFloat(getComputedStyle(el).fontSize) < (el.closest('.dashboard-builder') ? 13 : 14)).map(el => el.textContent)));
        assert.deepEqual(typography, [], `${state}: body type is at least 14px, with a 13px floor in the builder`);
        const scan = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
        axe.push({ state, tag, violations: scan.violations }); assert.deepEqual(scan.violations, [], `${state}: axe`);
        if (width <= 760 && selector === 'dialog[open]') {
          assert.equal(await page.getByRole('button', { name: 'Back', exact: true }).count(), 1);
          assert.equal(await page.getByRole('button', { name: 'Close', exact: true }).count(), 0);
        }
        check(`${state} ${tag}: layout, readable copy and zero axe violations`);
      };
      if (before) {
        await manager(); await page.waitForTimeout(500); await capture('manager-unavailable');
        assert.equal((await request('GET', '/ui/config')).status, 404);
        assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).isDisabled(), true);
        assert.doesNotMatch(await page.locator('.dashboards-manager').innerText(), /not available|Could not load|Retry/);
        if (width <= 760) await page.getByRole('button', { name: 'Open navigation', exact: true }).click(); await capture('sidebar-unavailable');
        assert.equal(await page.locator('.sidebar__dashboards').getByRole('button', { name: 'Dashboards', exact: true }).count(), 1);
        check(`baseline reproduces config 404, unexplained disabled Create and plain Dashboards link ${tag}`);
        await context.close(); continue;
      }
      let config = await request('GET', '/ui/config'); assert.equal(config.status, 200); assert.equal(config.body.doc.dashboards.length, 0);
      const primary = (await request('GET', '/bots')).body.bots.find(bot => bot.isPrimary);
      const created = await request('POST', '/bots', { name: 'Research' }); assert.equal(created.status, 200, JSON.stringify(created)); const other = created.body.bot;
      assert.equal((await request('POST', `/bots/${other.id}/setup/skip`, {})).status, 200);
      await manager(); await page.getByRole('button', { name: 'Create', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).isEnabled(), true);
      await capture('manager-enabled');
      if (width <= 760) await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
      const disclosure = page.locator('.sidebar__disclosure');
      if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
      assert.equal(await page.locator('.sidebar__dashboards .sidebar-island').count(), 1);
      assert.equal(await page.locator('.sidebar__dashboards [aria-current=page]').getAttribute('aria-label'), 'All dashboards');
      assert.equal(await page.locator('.sidebar .bot-row.is-selected, .sidebar .pinned__tile.is-selected').count(), 0);
      await capture('sidebar-expanded', '.sidebar', false);
      await disclosure.press('Enter'); assert.equal(await disclosure.getAttribute('aria-expanded'), 'false'); await capture('sidebar-collapsed', '.sidebar', false);
      await disclosure.press('Space'); assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
      if (width <= 760) await page.locator('.sidebar__dashboards').getByRole('button', { name: 'All dashboards', exact: true }).click();
      check(`zero dashboards retain the accessible group, keyboard disclosure and All dashboards ${tag}`);
      const builder = () => page.getByRole('dialog', { name: 'Create dashboard', exact: true });
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      const dialog = builder();
      await dialog.getByLabel('Dashboard goal', { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).isEnabled(), true);
      await capture('create-dialog', 'dialog[open]');
      await dialog.getByRole('button', { name: 'Start blank', exact: true }).click();
      await dialog.getByLabel('Name', { exact: true }).fill(' ');
      assert.equal(await dialog.getByRole('button', { name: 'Create dashboard', exact: true }).isDisabled(), true);
      await capture('empty-name', 'dialog[open]');
      await dialog.getByLabel('Name', { exact: true }).fill('Daily summary');
      let release; const hold = new Promise(resolve => { release = resolve; });
      const delaySave = async route => { if (route.request().method() === 'PATCH') await hold; await route.continue(); };
      await page.route('**/api/ui/config', delaySave);
      try {
        await dialog.getByRole('button', { name: 'Create dashboard', exact: true }).click();
        const creating = dialog.getByRole('button', { name: 'Creating...', exact: true });
        await creating.waitFor(); assert.equal(await creating.isDisabled(), true);
      } finally { release(); }
      await page.getByRole('button', { name: 'Add widget', exact: true }).waitFor();
      await page.unroute('**/api/ui/config', delaySave);
      assert.match(page.url(), /#dash\/daily-summary-/); check(`blank creation requires a name and shows its pending save ${tag}`);
      await capture('empty-dashboard');
      server.scripts.set('Suggest improvements to the “Daily summary” dashboard.', `mock: clarify_dashboard ${JSON.stringify({ message: 'What would help you review the day?', questions: [{ id: 'focus', prompt: 'Which work should come first?' }], limitations: [] })}`);
      config = await request('GET', '/ui/config');
      await page.getByRole('button', { name: 'Plan with your agent', exact: true }).click();
      const assistant = page.getByRole('dialog', { name: 'Customize dashboard', exact: true });
      await assistant.getByRole('textbox', { name: 'Answer: Which work should come first?', exact: true }).waitFor();
      await assistant.getByRole('button', { name: width <= 760 ? 'Back' : 'Close', exact: true }).click();
      assert.equal((await request('GET', '/ui/config')).body.revision, config.body.revision);

      await manager(); await page.getByRole('button', { name: 'Create', exact: true }).click();
      await dialog.getByLabel('Dashboard goal', { exact: true }).fill('Track tasks for the launch.');
      await capture('suggest-team', 'dialog[open]');
      await dialog.getByRole('button', { name: 'Suggest dashboard', exact: true }).click();
      await dialog.getByText('Choose what to showcase', { exact: true }).waitFor();
      assert.equal((await request('GET', '/ui/config')).body.revision, config.body.revision);
      await capture('suggest-preview', 'dialog[open]');
      await dialog.getByLabel('Name', { exact: true }).fill('Launch overview');
      await dialog.getByRole('button', { name: 'Create dashboard', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Edit layout', exact: true }).waitFor();
      config = await request('GET', '/ui/config');
      assert.equal(config.body.doc.dashboards.length, 2);
      assert.equal(config.body.doc.dashboards[1].context.leadBotId, primary.id);
      assert.equal(config.body.doc.dashboards[1].context.goal, 'Track tasks for the launch.');
      check(`quick suggestions preserve the selected goal and save only after Create dashboard ${tag}`);

      await manager();
      const sends = [], turns = [];
      const observe = req => {
        if (req.method() !== 'POST') return;
        const pathname = new URL(req.url()).pathname;
        if (pathname.endsWith('/messages')) sends.push(req.url());
        if (pathname === '/api/ui/dashboard-guide/turn') turns.push(req.postDataJSON());
      };
      page.on('request', observe);
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      const leadPicker = dialog.getByRole('group', { name: 'Lead agent', exact: true });
      await leadPicker.getByRole('radio', { name: primary.name, exact: true }).waitFor();
      assert.equal(await leadPicker.getByRole('radio').count(), 2);
      assert.equal(await leadPicker.getByRole('radio', { name: primary.name, exact: true }).isChecked(), true);
      await leadPicker.getByRole('radio', { name: other.name, exact: true }).check();
      await dialog.getByRole('checkbox', { name: `Include ${primary.name}`, exact: true }).check();
      const prompt = 'Make me a dashboard for my daily summary';
      const question = { id: 'range', prompt: 'Which date window?', options: ['Today', 'This week'] };
      const proposal = { name: 'Team summary', widgets: [{ type: 'list', title: 'Current assignments', span: 6, rows: 4, source: { id: 'tasks.list', params: { state: 'working', limit: 5 } }, options: { limit: 5, fields: ['title', 'botName'] } }] };
      server.scripts.set(prompt, `mock: clarify_dashboard ${JSON.stringify({ message: 'Choose the window for your summary.', questions: [question], limitations: [] })}`);
      server.scripts.set(`${question.prompt}\nToday`, `mock: submit_dashboard ${JSON.stringify({ message: 'Here is a summary of current assignments.', questions: [], limitations: [], proposal })}`);
      await dialog.getByLabel('Dashboard goal', { exact: true }).fill(prompt);
      await capture('agent-sheet-picker', 'dialog[open]');
      assert.deepEqual(turns, []);
      await dialog.getByRole('button', { name: 'Plan with agent', exact: true }).click();
      await dialog.getByRole('heading', { name: `Plan with ${other.name}`, exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Today', exact: true }).click();
      await dialog.getByRole('button', { name: 'Send answers', exact: true }).click();
      await dialog.getByRole('button', { name: 'Review dashboard', exact: true }).click();
      assert.equal((await request('GET', '/ui/config')).body.revision, config.body.revision);
      assert.equal(turns.length, 2);
      assert.ok(turns.every(turn => turn.leadBotId === other.id && turn.goal === prompt));
      assert.deepEqual(turns[1].botIds, [other.id, primary.id]);
      assert.deepEqual(turns[1].messages.at(-1), { role: 'user', content: `${question.prompt}\nToday` });
      assert.deepEqual(sends, []);
      await dialog.getByRole('button', { name: 'Create dashboard', exact: true }).click();
      await page.getByRole('region', { name: 'Current assignments', exact: true }).waitFor(); assert.match(page.url(), /#dash\/team-summary-/);
      const saved = (await request('GET', '/ui/config')).body.doc.dashboards;
      assert.equal(saved.length, 3);
      assert.deepEqual(saved[2].context.botIds, [other.id, primary.id]);
      page.off('request', observe); check(`planning uses the selected lead and team, asks a question, and waits for explicit creation ${tag}`);
      const settings = page.getByRole('region', { name: 'Settings', exact: true });
      const shellHeader = page.locator('.shell-header');
      const settingsBack = width <= 760
        ? shellHeader.getByRole('button', { name: 'Back', exact: true })
        : settings.locator('.app-settings__nav').getByRole('button', { name: 'Back to chat', exact: true });
      for (const route of ['/settings?section=dashboards', '/#settings/dashboards', '/#settings/appearance/dashboards']) {
        await page.goto(`${server.base}${route}`); await settings.locator('#appearance-dashboards').waitFor();
        await page.waitForFunction(async () => { const { navigation } = await import('/src/configStore.ts'); return navigation.screen?.kind === 'settings' && navigation.screen.section === 'appearance' && navigation.screen.dashboards; });
        assert.equal(await page.locator('.sidebar, .shell-menu, .phone-drawer').count(), 0, `${route}: Settings hides app navigation`);
        assert.ok(await settings.evaluate(el => {
          const { left, right } = el.getBoundingClientRect();
          return Math.abs(left) <= 1 && Math.abs(right - innerWidth) <= 1;
        }), `${route}: Settings spans the viewport`);
        assert.equal(await shellHeader.isVisible(), width <= 760, `${route}: only phone Settings uses the shared header`);
        await settingsBack.waitFor();
        if (route === '/#settings/dashboards') await capture('settings-dashboards', '.app-settings', false);
      }
      await settingsBack.click();
      if (width <= 760) {
        await page.waitForURL('**/#settings');
        await page.getByRole('navigation', { name: 'App navigation', exact: true }).getByRole('button', { name: 'Settings', exact: true }).waitFor();
      } else {
        await page.locator('.composer__input').waitFor();
        await page.locator('.sidebar').waitFor();
      }
      check(`every dashboard Settings alias opens full-screen Settings with the expected Back path ${tag}`);
      await manager();
      let loaded; const loading = new Promise(resolve => { loaded = resolve; });
      const delayConfig = async route => { await loading; await route.continue(); };
      await page.route('**/api/ui/config', delayConfig); await page.reload();
      await page.getByText('Loading dashboards...', { exact: true }).waitFor();
      assert.equal(await page.locator('.sidebar__dashboards').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).count(), 0);
      loaded(); await page.getByRole('button', { name: 'Create', exact: true }).waitFor(); await page.unroute('**/api/ui/config', delayConfig);
      check(`loading has a visible status and hides the group until config is ready ${tag}`);
      for (const state of ['disabled', 'unauthorized', 'network']) {
        const failure = route => state === 'network' ? route.abort('failed') : route.fulfill({ status: state === 'disabled' ? 404 : 401, contentType: 'text/plain', body: 'Unavailable' });
        await page.route('**/api/ui/config', failure); await page.reload();
        await page.getByText(state === 'disabled' ? 'Dashboards are not available for your account yet.' : 'Could not load your dashboards.', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).count(), 0);
        if (width <= 760) { await page.getByRole('button', { name: 'Open navigation', exact: true }).click(); assert.equal(await page.locator('.sidebar__dashboards').count(), 0); await page.getByRole('dialog', { name: 'App navigation' }).press('Escape'); }
        else assert.equal(await page.locator('.sidebar__dashboards').count(), 0);
        const gap = await page.locator('.dashboards-manager .layout-card').evaluate(card => card.querySelector('.layout-button-group').getBoundingClientRect().top - card.querySelector('p').getBoundingClientRect().bottom);
        assert.ok(Math.abs(gap - 16) <= 1, 'Unavailable reason and Retry use the shared 16px stack gap');
        await capture(`config-${state}`);
        await page.unroute('**/api/ui/config', failure); await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await page.getByRole('button', { name: 'Create', exact: true }).waitFor(); assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).isEnabled(), true);
      }
      check(`404, 401 and network failures explain availability, hide group and Retry recovers ${tag}`);
      config = await request('GET', '/ui/config');
      const full = Array.from({ length: 12 }, (_, i) => ({ id: `$new${i + 1}`, name: `Weekly review ${i + 1}`, icon: 'layout-dashboard', widgets: [] }));
      const filled = await request('PATCH', '/ui/config', [{ op: 'replace', path: '/dashboards', value: full }], config.body.revision); assert.equal(filled.status, 200, JSON.stringify(filled));
      await page.reload(); await page.getByText('You have 12 dashboards, the maximum. Delete one to create another.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Create', exact: true }).isDisabled(), true);
      assert.doesNotMatch(await page.locator('.dashboards-manager').innerText(), /0 widgets/);
      assert.equal(await page.getByText('Empty dashboards are ready for widgets. Open one and tap Add widget.', { exact: true }).count(), 1);
      await capture('dashboard-limit'); check(`dashboard limit explains disabled Create and empty rows share one hint ${tag}`);
      await context.close();
    }
  } catch (error) { if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'failure.png') }); throw error; }
  finally { await browser.close(); fs.writeFileSync(path.join(output, 'server.log'), server.logs.join('')); await server.close(); fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ passed: checks.length, checks, axe, screenshots }, null, 2)); }
  console.log(`FIX-DASH-3 LAUNCH: ${checks.length} passed; ${axe.length} axe scans, zero violations. ${output}/results.json`);
  return { checks, screenshots, axe };
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) await runDashboardLaunch({ ...(process.env.LAUNCH_ROOT ? { root: process.env.LAUNCH_ROOT } : {}), ...(process.argv.includes('--before') ? { before: true, output: path.resolve('.context/ui-custom/fix-dash-3-launch/before') } : {}), ...(process.env.LAUNCH_QUICK ? { views: [[390,'light']] } : {}) });
