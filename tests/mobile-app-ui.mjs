// Phone app fixes on the seeded local layout fixture (Test Bots only, no live accounts, no network):
// - M5: the composer "More actions" (+) menu keeps every label and hint on one line at 390 px,
//   stays inside the screen, keeps 44 px rows, and is unchanged on desktop.
// - M6: Settings > Computer for a cloud computer (mocked) shows "Screens in use" with a Watch button
//   per Bot under the Cloud computer card on phones; desktop keeps it inside Learn more.
//
//   node tests/mobile-app-ui.mjs
//   MOBILE_APP_REPORT=1 node tests/mobile-app-ui.mjs   # screenshots and findings only, never fails
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const report = process.env.MOBILE_APP_REPORT === '1';
const shots = path.resolve(process.env.MOBILE_APP_SHOTS || '.context/mobile-app');
fs.mkdirSync(shots, { recursive: true });
// layoutServer serves the checkout it is run from, so the same test can capture another checkout.
const server = await layoutServer({ root: process.cwd(), customization: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

/** Lines a piece of text occupies, from the distinct tops of its line boxes. */
function lines(el) {
  const range = document.createRange(); range.selectNodeContents(el);
  return new Set([...range.getClientRects()].filter(r => r.width > 0).map(r => Math.round(r.top))).size;
}

async function open(width, hash, setup) {
  const phone = width <= 760;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone, deviceScaleFactor: 2,
    reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  await context.addInitScript(() => { if (location.origin !== 'null') localStorage.setItem('swarm.theme', 'light'); });
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  if (setup) await setup(page);
  await page.goto(`${server.base}/${hash}`);
  await page.locator('.shell-header:visible, .app-settings:visible').first().waitFor();
  return { context, page };
}

try {
  // M5: the composer + menu.
  for (const width of [390, 1280]) {
    const view = `composer-plus-${width}`;
    const { context, page } = await open(width, `#bot/${server.fixture.bot.id}`);
    try {
      await page.locator('.composer__input:not([disabled])').waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      const menu = page.locator('.composer__plus-anchor .menu');
      await menu.waitFor();
      await page.waitForTimeout(300);
      const measured = await menu.evaluate((el, linesSource) => {
        const count = new Function(`return ${linesSource}`)();
        const box = el.getBoundingClientRect();
        const items = [...el.querySelectorAll('[role=menuitem]')].map(item => {
          const r = item.getBoundingClientRect(), label = item.querySelector('.menu__label'), hint = item.querySelector('.menu__hint');
          return { label: label.textContent, hint: hint?.textContent ?? null, labelLines: count(label), hintLines: hint ? count(hint) : 0,
            height: r.height, width: r.width, left: r.left, right: r.right };
        });
        return { left: box.left, right: box.right, width: box.width, items };
      }, lines.toString());
      await page.screenshot({ path: path.join(shots, `${view}.png`) });
      const labels = measured.items.map(item => item.label);
      check(labels.includes('Attach files') && labels.includes('Dictate a message'), `${view}: menu shows ${labels.join(', ')}`);
      if (width <= 760) {
        for (const item of measured.items) {
          check(item.labelLines === 1, `${view}: "${item.label}" label wraps onto ${item.labelLines} lines`);
          if (item.hint) check(item.hintLines === 1, `${view}: "${item.label}" hint "${item.hint}" wraps onto ${item.hintLines} lines`);
          check(item.height >= 44, `${view}: "${item.label}" row is ${Math.round(item.height)} px tall, under 44`);
        }
        check(measured.left >= 0 && measured.right <= width - 16, `${view}: menu ${Math.round(measured.left)}..${Math.round(measured.right)} leaves the ${width} px screen margin`);
      } else {
        // Desktop is deliberately unchanged here: the 220 px icon menu.
        check(Math.round(measured.width) === 220, `${view}: desktop menu is ${Math.round(measured.width)} px wide, expected 220 (unchanged)`);
      }
      console.log(`${view}: menu ${Math.round(measured.width)} px wide; ${measured.items.map(item => `${item.label}${item.hint ? ` (${item.hint})` : ''} ${Math.round(item.height)} px, ${item.labelLines}+${item.hintLines} lines`).join('; ')}`);
    } finally { await context.close(); }
  }

  // M6: Settings > Computer for a cloud computer, mocked: running, two Bot screens.
  for (const width of [390, 1280]) {
    const view = `settings-computer-cloud-${width}`;
    // The fixture's two Bots, read before the page loads so the mocked screens never race the roster.
    const roster = await fetch(`${server.api}/api/bots`, { headers: { cookie: 'swarm_session=layout-test-token' } }).then(response => response.json());
    const bots = (Array.isArray(roster) ? roster : roster.bots ?? []).filter(bot => bot.kind !== 'room').slice(0, 2);
    const { context, page } = await open(width, '#settings/computer', async page => {
      const state = () => ({ status: 'running', orgoId: null, error: null, provider: 'cloudvm', screens: bots.map((bot, i) => ({ botId: bot.id, screenId: `screen-${99 + i}` })) });
      await page.route('**/api/computer', route => route.fulfill({ json: { computer: state() } }));
      await page.route('**/api/computer/details', route => route.fulfill({ json: { computer: state(), screens: state().screens.map((screen, i) => ({ ...screen, lastUsedAt: Date.now() - (i + 1) * 120_000 })),
        hibernation: { idleMinutes: 10, viewers: 0, dryRun: false }, pairing: null, thisComputer: null } }));
    });
    try {
      await page.getByText('Cloud computer', { exact: false }).first().waitFor();
      await page.waitForFunction(() => !document.querySelector('.settings-page-loading, [role=status][aria-busy=true]'));
      await page.evaluate(() => document.fonts.ready);
      check(bots.length === 2, `${view}: fixture offered ${bots.length} Bots`);
      // CSS, not role: on main the buttons sit in a closed <details>, outside the accessibility tree.
      const watch = page.locator(`button[aria-label^="Watch "][aria-label$="'s browser"]`);
      if (width <= 760) {
        await page.getByText('Screens in use', { exact: true }).first().waitFor({ state: 'attached' });
        await watch.first().waitFor({ state: 'attached' });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(shots, `${view}.png`), fullPage: true });
        const found = await watch.evaluateAll(buttons => buttons.map(button => {
          const r = button.getBoundingClientRect();
          return { name: button.getAttribute('aria-label'), visible: button.checkVisibility(), inDisclosure: !!button.closest('details'), enabled: !button.disabled, width: r.width, height: r.height, right: r.right };
        }));
        check(found.length === bots.length, `${view}: ${found.length} Watch buttons for ${bots.length} Bots`);
        for (const bot of bots) check(found.some(button => button.name === `Watch ${bot.name}'s browser`), `${view}: no Watch button for ${bot.name}`);
        for (const button of found) {
          check(button.visible && !button.inDisclosure, `${view}: "${button.name}" is inside the collapsed Learn more`);
          check(button.enabled, `${view}: "${button.name}" is disabled while the computer runs`);
          check(button.width >= 44 && button.height >= 44, `${view}: "${button.name}" is ${Math.round(button.width)}x${Math.round(button.height)}, under 44x44`);
          check(button.right <= width, `${view}: "${button.name}" leaves the screen`);
        }
        // Screens in use sits right after the Cloud computer card, before Learn more.
        const order = await page.evaluate(() => {
          const card = [...document.querySelectorAll('section, .cfg-section, [data-section]')].find(el => /Cloud computer/.test(el.textContent) && !/Screens in use/.test(el.textContent));
          const screens = [...document.querySelectorAll('h2, h3, .cfg-section__title')].find(el => el.textContent.trim() === 'Screens in use');
          const more = [...document.querySelectorAll('summary')].find(el => el.textContent.trim() === 'Learn more');
          if (!card || !screens || !more) return 'missing';
          const y = el => el.getBoundingClientRect().top;
          return y(card) < y(screens) && y(screens) < y(more) ? 'ok' : `card ${y(card)}, screens ${y(screens)}, learn more ${y(more)}`;
        });
        check(order === 'ok', `${view}: Screens in use is not between the Cloud computer card and Learn more (${order})`);
        // Watch opens that Bot's chat with its screen in the viewer.
        if (found[0]?.visible) {
          await watch.first().click();
          await page.waitForFunction(async () => (await import('/src/store.ts')).useStore.getState().viewerOpen === true, null, { timeout: 5000 }).catch(() => failures.push(`${view}: Watch did not open the viewer`));
        }
      } else {
        await page.locator('summary', { hasText: 'Learn more' }).waitFor();
        await watch.first().waitFor({ state: 'attached' });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(shots, `${view}.png`), fullPage: true });
        const inside = await watch.evaluateAll(buttons => buttons.map(button => !!button.closest('details:not([open])')));
        check(inside.length === bots.length && inside.every(Boolean), `${view}: desktop Watch buttons ${JSON.stringify(inside)} should stay inside the collapsed Learn more`);
      }
      console.log(`${view}: checked`);
    } finally { await context.close(); }
  }
} finally {
  await browser.close();
  await server.close();
}

if (failures.length) console.log(failures.map(line => `FAIL ${line}`).join('\n'));
console.log(`Screenshots in ${shots}`);
if (!report) assert.deepEqual(failures, []);
console.log(report ? 'Report only' : 'PASS phone composer menu and cloud computer Watch');
