import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const policy = 'https://example.test/privacy';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
fs.mkdirSync('.context/privacy-policy', { recursive: true });
let views = 0;
try {
  for (const configured of [false, true]) {
    const server = await layoutServer({ privacyPolicyUrl: configured ? policy : '' });
    try {
      const metadata = await (await fetch(`${server.api}/api/version`)).json();
      assert.equal(metadata.privacyPolicyUrl, configured ? policy : undefined);
      for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme: theme });
        const page = await context.newPage();
        await page.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.continue() : route.abort());
        const check = async (surface) => {
          await page.waitForResponse(r => new URL(r.url()).pathname === '/api/version');
          await page.locator(surface === 'signed-out' ? '.signin:visible' : '.app-settings:visible').waitFor();
          await page.waitForTimeout(150);
          const links = page.getByRole('link', { name: 'Privacy policy', exact: true });
          if (configured) {
            await links.first().waitFor({ state: 'visible' });
            assert.equal(await links.first().getAttribute('href'), policy);
            assert.equal(await links.first().getAttribute('rel'), 'noopener noreferrer');
            await links.first().scrollIntoViewIfNeeded();
            assert.ok(await links.first().isVisible());
          } else assert.equal(await links.count(), 0);
          await page.screenshot({ path: `.context/privacy-policy/${surface}-${configured}-${width}-${theme}.png` });
          views++;
        };
        const signedOut = check('signed-out');
        await page.goto(server.base); await signedOut;
        if (configured) {
          const input = page.locator('input[type=tel]');
          await input.fill('+15555550123');
          assert.equal(await input.inputValue(), '+15555550123', 'Loading public policy metadata preserves the phone form');
        }
        await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
        await page.goto('about:blank');
        const settings = check('settings');
        await page.goto(`${server.base}/#settings`); await settings;
        await context.close();
      }
    } finally { await server.close(); }
  }
} finally { await browser.close(); }
console.log(`Privacy policy: ${views} views passed (configured and unset, phone and desktop, light and dark).`);
