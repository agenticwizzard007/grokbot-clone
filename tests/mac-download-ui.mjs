// mac-3/mac-4: both real download surfaces follow release metadata, including outages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const api = 'https://api.github.com/repos/agenticwizzard007/grokbot-clone/releases/tags/mac-latest';
const out = '.context/mac-download-ui';
fs.mkdirSync(out, { recursive: true });
let passed = 0;
try {
  for (const kind of ['unsigned', 'signed', 'unknown']) for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.route(api, async route => {
      assert.equal(route.request().headers().cookie, undefined, 'release request must not include a session');
      if (kind === 'unknown') return route.fulfill({ status: 503, json: {} });
      await route.fulfill({ json: { tag_name: 'mac-latest', draft: false,
        name: `Swarm for Mac 1.0.0 (88)${kind === 'unsigned' ? ', unsigned fallback' : ''}`,
        assets: ['Swarm-macOS.dmg', 'release-manifest.json', ...(kind === 'signed' ? ['appcast.xml'] : [])].map(name => ({ name, state: 'uploaded' })),
      } });
    });
    const page = await context.newPage();
    for (const surface of ['link', 'computer']) {
      if (surface === 'computer') await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await page.goto(`${server.base}/${surface === 'link' ? 'link' : '#settings/computer'}`);
      const guidance = page.locator(`[data-mac-release="${kind}"]`).first();
      await guidance.waitFor({ state: 'attached' });
      const disclosure = guidance.locator('xpath=ancestor::details');
      if (await disclosure.count() && await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
      await guidance.waitFor();
      const copy = await guidance.innerText();
      assert.match(copy, /macOS 14 or later/);
      assert.match(copy, /drag Swarm into Applications/);
      if (kind === 'unsigned') {
        assert.match(copy, /Control-click Swarm and choose Open/);
        assert.match(copy, /macOS 15 or later/);
        assert.match(copy, /Privacy & Security > Open Anyway/);
      } else assert.doesNotMatch(copy, /unsigned|Control-click|Open Anyway/);
      assert.equal(await guidance.getByRole('link', { name: 'Installation details' }).getAttribute('href'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/tag/mac-latest');
      const download = surface === 'link' ? page.getByTestId('link-mac-app') : page.locator('[data-swarm-mac-download] > a').first();
      assert.equal(await download.getAttribute('href'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg');
      await guidance.scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
      await page.screenshot({ path: `${out}/${surface}-${kind}-${width}.png` });
      passed++;
    }
    await context.close();
  }
  console.log(`Mac download UI: ${passed} passed, 0 failed`);
} finally { await browser.close(); await server.close(); }
