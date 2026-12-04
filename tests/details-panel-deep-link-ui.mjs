// Bot details deep links: every #bot/<id>/details and #bot/<id>/details/<tab> route opens the
// details panel on that tab after a direct load, a reload, browser Back and Forward, and the
// in-app click that leads to it. Phone (390) and desktop (1280). Local seeded server and test
// Bots only (tests/layout-fixture.mjs, DEV_LOGIN session); every non-local request is blocked.
// Run: node --import tsx tests/details-panel-deep-link-ui.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { botSlug } from '../server/src/lib/user-routes.ts';

const root = process.cwd();
const shots = path.join(root, 'docs/design/model-picker');
fs.mkdirSync(shots, { recursive: true });
const widths = (process.env.DETAILS_SIZES || '390,1280').split(',').map(Number);
const DAY = 86400_000;

// In-app steps. Each one clicks a real control in the open panel.
const tabButton = name => page => page.locator('#bot-details').getByRole('navigation', { name: 'Conversation details sections', exact: true }).getByRole('button', { name, exact: true });
const setupTab = name => page => page.getByRole('tablist', { name: 'Bot configuration sections', exact: true }).getByRole('tab', { name, exact: true });
const reportsEntry = page => page.locator('#bot-details .pb-entry-card__open');

// New Bot (Coordinator, created by the seed just now): Flow is its landing tab.
// `canonical` is the hash the route settles on; `steps` is the in-app path from Show details.
const botRoutes = [
  { slug: 'flow', tab: 'Flow', steps: [tabButton('Activity'), tabButton('Flow')] },
  { slug: 'activity', tab: 'Activity', steps: [tabButton('Activity')] },
  { slug: 'tasks', tab: 'Tasks', steps: [tabButton('Tasks')] },
  { slug: 'files', tab: 'Artifacts', reports: false, steps: [tabButton('Artifacts')] },
  { slug: 'files/reports', tab: 'Artifacts', reports: true, steps: [tabButton('Artifacts'), reportsEntry] },
  { slug: 'setup', tab: 'Setup', setup: 'Responsibilities', steps: [tabButton('Setup')] },
  { slug: 'setup/responsibilities', tab: 'Setup', setup: 'Responsibilities', clicked: 'setup', steps: [tabButton('Setup'), setupTab('Harness'), setupTab('Responsibilities')] },
  { slug: 'setup/harness', tab: 'Setup', setup: 'Harness', steps: [tabButton('Setup'), setupTab('Harness')] },
  { slug: 'setup/files', tab: 'Setup', setup: 'Files', steps: [tabButton('Setup'), setupTab('Files')] },
  { slug: 'setup/history', tab: 'Setup', setup: 'History', steps: [tabButton('Setup'), setupTab('History')] },
  // No tab, or a tab this build does not know: the panel opens on its default tab.
  { slug: '', tab: 'Flow', canonical: 'flow', steps: [] },
  { slug: 'nope', tab: 'Flow', canonical: 'flow', steps: [] },
  { slug: 'activity/nope', tab: 'Activity', canonical: 'activity', steps: [tabButton('Activity')] },
];
// Established Bot with runs (Research, patched below): Activity is its landing tab.
const establishedRoutes = [
  { slug: '', tab: 'Activity', canonical: 'activity', steps: [] },
  { slug: 'nope', tab: 'Activity', canonical: 'activity', steps: [] },
  { slug: 'activity', tab: 'Activity', steps: [tabButton('Tasks'), tabButton('Activity')] },
  { slug: 'flow', tab: 'Flow', steps: [tabButton('Flow')] },
];
// Rooms have no Flow or Setup tab.
const roomRoutes = [
  { slug: '', tab: 'Activity', canonical: 'activity', steps: [] },
  { slug: 'activity', tab: 'Activity', steps: [tabButton('Tasks'), tabButton('Activity')] },
  { slug: 'tasks', tab: 'Tasks', steps: [tabButton('Tasks')] },
  { slug: 'files', tab: 'Artifacts', reports: false, steps: [tabButton('Artifacts')] },
];

const server = await layoutServer({ root });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const results = [];
let checks = 0;
try {
  const { bot: coordinator } = server.fixture;
  for (const width of widths) {
    const context = await browser.newContext({ viewport: { width, height: width > 760 ? 900 : 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(() => { try { localStorage.setItem('swarm.theme', 'light'); } catch { /* storage can be unavailable */ } });
    const errors = [];
    const bots = {};
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== server.base) { errors.push(`External request: ${url.origin}`); return route.abort(); }
      // Research is an established Bot with runs, so its landing tab is Activity.
      if (url.pathname === '/api/bots' && route.request().method() === 'GET') {
        const response = await route.fetch(), json = await response.json();
        for (const bot of json.bots ?? []) {
          bots[bot.name] = bot;
          if (bot.name === 'Research') Object.assign(bot, { createdAt: Date.now() - 30 * DAY, lastActivityAt: Date.now() - DAY });
        }
        return route.fulfill({ response, json });
      }
      const flow = url.pathname.match(/^\/api\/bots\/([^/]+)\/flow$/);
      if (flow && decodeURIComponent(flow[1]) === bots.Research?.id) {
        const response = await route.fetch();
        return route.fulfill({ response, headers: { ...response.headers(), 'x-flow-has-runs': '1' } });
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(`${page.url()}: ${error.message}`));

    const hash = () => page.evaluate(() => location.hash);
    const waitHash = async (want, label) => {
      try { await page.waitForFunction(value => location.hash === value, want); }
      catch { assert.fail(`${label}: expected ${want}, at ${await hash()}`); }
    };
    // The panel is shown, inside the viewport, on the expected tab, with one Back control.
    const expectPanel = async (bot, route, label, canonical = route.canonical ?? route.slug) => {
      await waitHash(`#bot/${botSlug(bot)}/details${canonical ? `/${canonical}` : ''}`, label);
      const panel = page.locator('#bot-details');
      await panel.waitFor({ state: 'visible' });
      try {
        await page.waitForFunction(tab => {
          const current = [...document.querySelectorAll('#bot-details nav [aria-current="true"]')];
          return current.length === 1 && current[0].textContent.trim() === tab;
        }, route.tab);
      } catch {
        const current = await page.locator('#bot-details nav [aria-current="true"]').allTextContents();
        assert.fail(`${label}: expected the ${route.tab} tab selected, found ${JSON.stringify(current)}`);
      }
      const box = await panel.boundingBox();
      assert.ok(box && box.width > 200 && box.x >= 0 && box.x + box.width <= width + 1, `${label}: panel lies inside the viewport`);
      assert.equal(await page.locator('.main-pane.has-bot-details').count(), 1, `${label}: the main pane shows the details panel`);
      if (width <= 760) assert.equal(await page.locator('.chat-pane').isVisible(), false, `${label}: the phone details view replaces the chat`);
      if (route.setup) {
        const selected = page.getByRole('tablist', { name: 'Bot configuration sections', exact: true }).locator('[role="tab"][aria-selected="true"]');
        await page.waitForFunction(name => document.querySelector('[aria-label="Bot configuration sections"] [role="tab"][aria-selected="true"]')?.textContent.trim() === name, route.setup)
          .catch(async () => assert.fail(`${label}: expected setup section ${route.setup}, found ${await selected.allTextContents()}`));
      }
      if (route.reports === true) await page.locator('#bot-details .pb-entry-card__open').waitFor({ state: 'detached' });
      if (route.reports === false) await page.locator('#bot-details .pb-entry-card__open').waitFor();
      // BUILD-SPEC 0c and 0d item 9: exactly one Back control on the screen.
      const backs = await page.getByRole('button', { name: /^Back(?: |$)/ }).evaluateAll(nodes => nodes.filter(node => node.getClientRects().length && !node.closest('[hidden], [inert]')).length);
      assert.equal(backs, 1, `${label}: one Back control`);
      checks++;
    };
    const expectAway = async label => {
      await waitHash('#bots', label);
      await page.locator('#bot-details').waitFor({ state: 'detached' });
    };

    // The teammate and the room are known after the first roster load.
    await page.goto(`${server.base}/#bots`);
    await page.locator('.shell-header').waitFor();
    for (let attempt = 0; !(bots.Research && bots['Project room']) && attempt < 50; attempt++) await page.waitForTimeout(100);
    assert.ok(bots.Research && bots['Project room'], 'fixture roster includes the Research Bot and the room');
    const room = bots['Project room'];
    const suites = [[coordinator, botRoutes], [bots.Research, establishedRoutes], [room, roomRoutes]];

    for (const [bot, routes] of suites) {
      for (const route of routes) {
        const name = `${width} ${bot.name} details${route.slug ? `/${route.slug}` : ''}`;
        // (a) Direct load.
        await page.goto('about:blank');
        await page.goto(`${server.base}/#bot/${encodeURIComponent(bot.id)}/details${route.slug ? `/${route.slug}` : ''}`);
        await expectPanel(bot, route, `${name} direct load`);
        if (bot === coordinator && route.slug === 'activity') await page.screenshot({ path: path.join(shots, `details-activity-${width}.png`) });
        // (b) Reload.
        await page.reload();
        await expectPanel(bot, route, `${name} reload`);
        // (c) Navigate away, then browser Back and Forward.
        await page.evaluate(() => { location.hash = '#bots'; });
        await expectAway(`${name} away`);
        await page.goBack();
        await expectPanel(bot, route, `${name} Back`);
        await page.goForward();
        await expectAway(`${name} Forward`);
        await page.goBack();
        await expectPanel(bot, route, `${name} Back again`);
        // (d) In-app: from the chat, Show details, then the tab (and section) controls.
        await page.goto('about:blank');
        await page.goto(`${server.base}/#bot/${encodeURIComponent(bot.id)}`);
        await page.locator('.chat__bot-details').click();
        const opened = routes.find(other => other.slug === '');
        await expectPanel(bot, opened, `${name} Show details`);
        for (const [index, step] of route.steps.entries()) {
          const last = index === route.steps.length - 1;
          const before = await hash();
          await step(page).click();
          if (last) await expectPanel(bot, route, `${name} click`, route.clicked ?? route.canonical ?? route.slug);
          else await page.waitForFunction(value => location.hash !== value, before);
          if (last && route.steps.length) {
            // Back and Forward after a click restore the panel tab each entry named.
            await page.goBack();
            if (index === 0) await expectPanel(bot, opened, `${name} click then Back`);
            else {
              await waitHash(before, `${name} click then Back`);
              await page.locator('#bot-details nav [aria-current="true"]').waitFor();
            }
            await page.goForward();
            await expectPanel(bot, route, `${name} click then Forward`, route.clicked ?? route.canonical ?? route.slug);
          }
        }
        results.push(name);
      }
    }
    // An Activity link clicked inside the app (a plain anchor, like chat and dashboard links).
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${encodeURIComponent(coordinator.id)}`);
    await page.locator('.chat__bot-details').waitFor();
    await page.evaluate(target => {
      const anchor = document.createElement('a');
      anchor.href = target; anchor.textContent = 'Open fixture activity'; anchor.dataset.testid = 'fixture-activity-link';
      anchor.style.cssText = 'position:fixed;top:120px;left:120px;z-index:99999;background:#fff;padding:8px';
      document.body.append(anchor);
    }, `#bot/${botSlug(coordinator)}/details/activity`);
    await page.getByTestId('fixture-activity-link').click();
    await expectPanel(coordinator, botRoutes[1], `${width} Coordinator Activity link click`);
    await page.getByTestId('fixture-activity-link').evaluate(node => node.remove());
    await page.goBack();
    await waitHash(`#bot/${botSlug(coordinator)}`, `${width} Activity link then Back`);
    await page.locator('#bot-details').waitFor({ state: 'detached' });
    results.push(`${width} Activity anchor click`);

    assert.deepEqual(errors, [], `${width}: no page errors or external requests`);
    await context.close();
    console.log(`PASS ${width}: ${results.filter(name => name.startsWith(`${width} `)).length} details routes`);
  }
  console.log(`PASS details panel deep links: ${results.length} routes, ${checks} panel checks; screenshots in ${path.relative(root, shots)}`);
} finally {
  await browser.close();
  await server.close();
}
